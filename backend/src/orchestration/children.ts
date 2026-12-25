import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { sessionFor, withResourceLocks, type Context } from '../context.js';
import { HttpError, type Project, type Session, type Slot, type User } from '../models.js';
import { normalizeRelativePath } from '../client-host/path-utils.js';
import type { WorkspaceManager } from '../runtime/workspace.js';
import { workspacePath } from '../agent/environment.js';
import { agentEngines, engineProfiles, type AgentEngine } from '../agent/engines.js';
import { validateAgentSelection } from '../agent/model-catalog.js';
import { getPermissionMode, permissionModes, type PermissionMode } from '../agent/permissions.js';
import { availableSlots, slotForUser } from '../accounts/access.js';
import { assertAutomaticSlot } from '../accounts/selection.js';
import { selectedSlotId } from '../routes/session-messages.js';
import { createSession, sessionInput, stopSession, type ChildAgent } from '../routes/sessions.js';
import type { WorkBoard } from './board.js';
import { orchestrationConstants } from './limits.js';
import type { ProjectMemory } from './memory.js';
import type { ReportDelivery } from './reports.js';
import type { AgentRoster } from './profiles/roster.js';
import type { MonitorView } from './monitors/service.js';
import type { BoostRunView } from './boost/service.js';
import type { SwarmView } from './swarm/service.js';
import type { TeamworkRunView } from './teamwork/service.js';
import type { LoopView } from './review/loops.js';
import { buildEngineSlotSummaries, type EngineSlotFilter, type SlotUsageRefreshResult } from './slot-usage.js';
import type { toolInputs } from './tools.js';
import type { AgentTasks } from './tasks.js';

/** The child's mode never grants more than the master's; an engine without that mode gets the next stricter one. */
export function childPermissionMode(master: Pick<Session, 'permission_mode'>, engine: AgentEngine): PermissionMode {
  const ceiling = permissionModes.indexOf(getPermissionMode(master));
  const allowed = engineProfiles[engine].permissionModes;
  return [...permissionModes].slice(0, ceiling + 1).reverse().find(mode => allowed.includes(mode)) ?? 'manual';
}

/** The slots the user may run the engine on, as list_agents shows them and start_agent picks from. */
export function engineSlots(context: Context, userId: string, engine: AgentEngine) {
  return availableSlots(context.store, userId).filter(slot => slot.engine === engine).map(slot => {
    const user = context.config.credentials.activeUserId(slot.id);
    return { slot, usable: slot.status === 'IDLE' && (!user || user === userId), inUseByOther: !!user && user !== userId };
  });
}

/** Engines with at least one usable slot for the user, falling back to any configured engine. */
export function availableEngines(context: Context, userId: string): AgentEngine[] {
  const usable = agentEngines.filter(engine => engineSlots(context, userId, engine).some(entry => entry.usable));
  if (usable.length) return usable;
  return agentEngines.filter(engine => engineSlots(context, userId, engine).length > 0);
}

export function engineAvailabilitySummary(context: Context, userId: string): string[] {
  return agentEngines.map(engine => {
    const slots = engineSlots(context, userId, engine);
    if (!slots.length) return null;
    const usable = slots.filter(entry => entry.usable).length;
    return `${engine} (${usable}/${slots.length} usable)`;
  }).filter((entry): entry is string => !!entry);
}

function rankManualSlots(
  context: Context,
  user: User,
  engine: AgentEngine,
  candidates: Slot[],
  model?: string | null,
  enforcePinned = false,
): Slot[] {
  if (!candidates.length) return [];
  const effectiveModel = model ?? context.agentDefaults.forUser(user.id, engine).model;
  const supportsModel = effectiveModel
    ? (slotId: string) => {
        const catalog = context.config.catalogs.read(slotId);
        return !catalog || catalog.models.some(item => item.id === effectiveModel);
      }
    : undefined;
  const ranked = context.slots.rankSlots(candidates, engine, effectiveModel, supportsModel);
  const pinnedSlotId = context.config.credentials.activeSlotForUser(user.id, engine);
  if (!pinnedSlotId) return ranked;
  const pinned = ranked.find(slot => slot.id === pinnedSlotId);
  if (pinned) return enforcePinned ? [pinned] : [pinned, ...ranked.filter(slot => slot.id !== pinnedSlotId)];
  return enforcePinned ? [] : ranked;
}

/** Where a child runs when the master named no slot: keep auto for automatic-slot engines when any non-token slot can participate, else rank usable slots. */
export function slotChoice(context: Context, user: User, engine: AgentEngine, slotId?: string, model?: string) {
  if (slotId) return { slotMode: 'manual' as const, slotId };
  const slots = engineSlots(context, user.id, engine);
  const usable = slots.filter(entry => entry.usable);
  if (engineProfiles[engine].automaticSlot) {
    // Do not require a 60s-fresh cached reading here: SlotSelector.select() refreshes and ranks eligible slots and enables runtime failover.
    const hasAutoSlot = usable.some(({ slot }) => slot.auth_method !== 'token' && !context.slots.isBlocked(slot, model));
    if (hasAutoSlot) return { slotMode: 'auto' as const };
  }
  // Respect VM single-machine SQLite exclusivity first, then pick the healthiest non-limited slot.
  const free = rankManualSlots(context, user, engine, usable.map(entry => entry.slot), model)[0];
  if (free) return { slotMode: 'manual' as const, slotId: free.id };
  throw new HttpError(409, slots.length
    ? `没有可用的 ${engineProfiles[engine].label} 槽位：${slots.map(({ slot, inUseByOther }) => `${slot.id}（${inUseByOther ? '其他用户正在使用' : slot.status}）`).join('、')}`
    : `当前用户没有 ${engineProfiles[engine].label} 槽位`);
}

export function assertNewName(context: Context, master: Session, name: string): void {
  if (context.store.get('SELECT id FROM sessions WHERE parent_session_id=? AND agent_name=?', master.id, name)) {
    throw new HttpError(409, `已有名为 ${name} 的子智能体，请用 message_agent 继续与它对话，或换一个名字`);
  }
}

/** A project-relative directory that exists in the project; null for the root. */
export async function childDirectory(project: Project, requested?: string, workspaces?: WorkspaceManager): Promise<string | null> {
  const value = requested?.trim().replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!value || value === '.') return null;
  if (path.posix.isAbsolute(value) || value.split('/').includes('..')) throw new HttpError(400, 'directory 必须是项目内的相对路径');
  if (workspaces?.isClientHost(project.dev_host_id)) {
    let normalized: string;
    try {
      normalized = normalizeRelativePath(value, { platform: workspaces.clientPlatform(project.dev_host_id) });
    } catch (error) {
      throw new HttpError(400, `目录 ${value} 不可用：${error instanceof Error ? error.message : String(error)}`);
    }
    const meta = await workspaces.stat(project, normalized).catch((error: unknown) => {
      throw new HttpError(400, `无法验证目录 ${normalized}：${error instanceof Error ? error.message : String(error)}`);
    });
    if (!meta.exists || meta.kind !== 'directory' || meta.isSymlink) throw new HttpError(400, `项目中没有目录 ${normalized}`);
    return normalized;
  }
  const full = await workspacePath(project.local_path, value).catch((error: unknown) => {
    throw new HttpError(400, `目录 ${value} 不可用：${error instanceof Error ? error.message : String(error)}`);
  });
  if (!(await stat(full).catch(() => undefined))?.isDirectory()) throw new HttpError(400, `项目中没有目录 ${value}`);
  return path.posix.normalize(value);
}

/** Where a child works: its project (the master's, or its own worktree project), directory and isolation. */
export interface Placement { project: Project; directory: string | null; isolation: 'shared' | 'worktree' }

/** A start_agent request whose roster profile has been applied. */
export type ChildRequest = z.infer<typeof toolInputs.start_agent> & {
  engine: AgentEngine;
  access: 'read' | 'write';
  instructions: string | null;
  mcpServersJson?: string | null;
};

/** Writers sharing a checkout must keep their directories from overlapping. */
export function assertChildRoom(context: Context, tasks: AgentTasks, user: User, master: Session,
  child: { access: 'read' | 'write'; isolation: 'shared' | 'worktree'; directory: string | null }): void {
  const limits = context.orchestrationSettings.view();
  const busy = tasks.busyChildren({ masterId: master.id });
  if (busy.length >= limits.runningPerMaster) throw new HttpError(409, `本对话已有 ${busy.length} 个子智能体在运行，上限为 ${limits.runningPerMaster}；请等待或停止其中一个`);
  if (tasks.busyChildren({ userId: user.id }).length >= limits.runningPerUser) throw new HttpError(409, `你的子智能体同时运行数已达上限 ${limits.runningPerUser}`);
  if (child.access !== 'write') return;
  const writers = busy.filter(item => item.agent_access === 'write' && (item.agent_isolation ?? 'shared') === child.isolation);
  if (child.isolation === 'worktree') {
    if (writers.length >= limits.worktreeWritersPerMaster) throw new HttpError(409, `已有 ${writers.length} 个使用 worktree 的可写子智能体在运行，上限为 ${limits.worktreeWritersPerMaster}`);
    return;
  }
  if (writers.length >= limits.sharedWritersPerMaster) {
    throw new HttpError(409, `共用项目目录的可写子智能体 ${writers.map(item => item.agent_name).join('、') || ''} 已达上限 ${limits.sharedWritersPerMaster}；请等待，或改用 worktree 隔离`);
  }
  const contains = (outer: string | null, inner: string | null) => !outer || outer === inner || !!inner?.startsWith(`${outer}/`);
  const overlapping = writers.filter(item => contains(item.agent_directory, child.directory) || contains(child.directory, item.agent_directory));
  if (overlapping.length) {
    throw new HttpError(409, `可写子智能体 ${overlapping.map(item => `${item.agent_name}（${item.agent_directory ?? '项目根目录'}）`).join('、')} 正在共用目录中修改与 ${child.directory ?? '项目根目录'} 重叠的位置；请换一个不重叠的目录，或改用 worktree 隔离`);
  }
}

type SessionWithoutSlot = Omit<z.input<typeof sessionInput>, 'slotMode' | 'slotId'>;

/** Creates a session via slotChoice; when auto selection fails with 409, retries across all usable non-cooldown slots ranked by SlotSelector. */
export async function createSessionWithSlotFallback(
  context: Context,
  user: User,
  base: SessionWithoutSlot,
  requestedSlotId?: string,
  child?: ChildAgent,
): Promise<Session> {
  const model = base.model ?? undefined;
  const choice = slotChoice(context, user, base.engine, requestedSlotId, model);
  try {
    return await createSession(context, user, sessionInput.parse({ ...base, ...choice }), child);
  } catch (error) {
    if (choice.slotMode !== 'auto' || !(error instanceof HttpError) || error.statusCode !== 409) throw error;
    const fallbackPool = engineSlots(context, user.id, base.engine)
      .filter(entry => entry.usable && !context.slots.isBlocked(entry.slot, model))
      .map(entry => entry.slot);
    const candidates = rankManualSlots(context, user, base.engine, fallbackPool, model, true);
    if (!candidates.length) throw error;
    let lastError: unknown = error;
    for (const candidate of candidates) {
      try {
        return await createSession(context, user, sessionInput.parse({ ...base, slotMode: 'manual', slotId: candidate.id }), child);
      } catch (candidateError) {
        if (candidateError instanceof HttpError && [400, 403, 409, 502].includes(candidateError.statusCode)) {
          lastError = candidateError;
          continue;
        }
        throw candidateError;
      }
    }
    throw lastError;
  }
}

export async function createChild(context: Context, user: User, master: Session, input: ChildRequest, placement: Placement): Promise<Session> {
  assertNewName(context, master, input.name);
  const title = `${input.name} · ${input.prompt.replace(/\s+/g, ' ').slice(0, 60)}`;
  const base = {
    projectId: placement.project.id, engine: input.engine, title, orchestration: false,
    model: input.model ?? null, reasoningEffort: input.effort ?? null, serviceTier: input.serviceTier ?? null,
    permissionMode: childPermissionMode(master, input.engine), agentMode: 'normal' as const, rolePreset: 'default' as const,
  };
  const childMeta: ChildAgent = {
    parentSessionId: master.id, name: input.name, access: input.access, directory: placement.directory,
    isolation: placement.isolation, ephemeral: input.ephemeral, instructions: input.instructions, profile: input.profile,
  };
  const created = await createSessionWithSlotFallback(context, user, base, input.slot, childMeta);
  if (typeof input.mcpServersJson === 'string' && input.mcpServersJson.trim().length > 0) {
    context.store.run('UPDATE sessions SET mcp_servers_json=? WHERE id=?', input.mcpServersJson, created.id);
    const updated = sessionFor(context, created.id, user.id);
    context.events.emit(user.id, { type: 'session', sessionId: created.id, payload: updated });
    return updated;
  }
  return created;
}

export interface ChildReconfigureInput {
  slot?: string;
  model?: string;
  effort?: string;
  serviceTier?: string | null;
  mode: 'queue' | 'steer' | 'interrupt';
}

interface ValidatedReconfigure {
  targetSlot: Slot;
  nextSlotMode: 'auto' | 'manual';
  nextModel: string | null;
  nextEffort: string | null;
  nextServiceTier: string | null;
}

function isPinnedByOther(context: Context, userId: string, current: Session, pinnedSlotId: string): boolean {
  if (current.slot_id !== pinnedSlotId || !context.config.credentials.isSessionBusy(current.id)) return true;
  const others = context.store.all<{ id: string }>(
    'SELECT id FROM sessions WHERE user_id=? AND engine=? AND slot_id=? AND id<>?',
    userId, current.engine, pinnedSlotId, current.id,
  );
  return others.some(session => context.config.credentials.isSessionBusy(session.id) || context.agents.isBusy(session.id));
}

/** Read-only validation of target slot access, engine/IDLE state, occupant, VM single-machine exclusivity, and model/effort compatibility. */
async function validateReconfigure(
  context: Context,
  user: User,
  current: Session,
  input: ChildReconfigureInput,
  preflight: boolean,
): Promise<ValidatedReconfigure> {
  const wantsAuto = input.slot === 'auto';
  const wantsSlot = input.slot !== undefined && !wantsAuto;
  const nextSlotMode = wantsAuto ? 'auto' as const : wantsSlot ? 'manual' as const : current.slot_mode;
  let nextModel = input.model !== undefined ? input.model : current.model;
  const modelSwitched = input.model !== undefined && input.model !== current.model;
  let nextEffort = input.effort !== undefined ? input.effort : modelSwitched ? null : current.reasoning_effort;
  let nextServiceTier = input.serviceTier !== undefined ? input.serviceTier : modelSwitched ? null : current.service_tier;

  if (nextSlotMode === 'auto') {
    assertAutomaticSlot(current.engine);
    const targetSlot = await context.slots.select(
      { userId: user.id, engine: current.engine, model: nextModel, preferredSlotId: wantsAuto ? undefined : current.slot_id },
      candidate => validateAgentSelection(context.config, { user, slot: candidate, session: { engine: current.engine } },
        { model: nextModel, reasoningEffort: nextEffort, serviceTier: nextServiceTier }),
    );
    return { targetSlot, nextSlotMode, nextModel, nextEffort, nextServiceTier };
  }

  if (wantsSlot && !selectedSlotId.safeParse(input.slot).success) throw new HttpError(400, '槽位 ID 格式无效');
  const targetSlotId = wantsSlot ? input.slot! : current.slot_id;
  if (!targetSlotId) throw new HttpError(409, '子智能体尚未绑定授权槽位，请指定 slot');
  const targetSlot = slotForUser(context.store, targetSlotId, user.id, current.engine);
  const occupant = context.config.credentials.activeUserId(targetSlot.id);
  if (occupant && occupant !== user.id) throw new HttpError(409, `槽位 ${targetSlot.id} 正由其他用户使用，请换其他可用槽位`);
  const pinnedSlotId = context.config.credentials.activeSlotForUser(user.id, current.engine);
  const pinnedConflict = !!pinnedSlotId && pinnedSlotId !== targetSlot.id
    && (!preflight || isPinnedByOther(context, user.id, current, pinnedSlotId));
  if (pinnedConflict) {
    const label = context.store.get<{ label: string }>('SELECT label FROM account_slots WHERE id=?', pinnedSlotId)?.label ?? pinnedSlotId;
    throw new HttpError(409, `你的 ${engineProfiles[current.engine].label} 正在槽位 ${label} 上运行，它的会话数据库不能同时在两台槽位虚拟机中使用；请改用槽位 ${label}，或等那里的对话结束后再试`);
  }
  // When only this running child holds a VM single-machine slot, probing an uncached catalog on another slot would hit assertOneMachine before stopSession;
  // cached catalogs still validate in preflight, and full validation runs again inside the lock after stopSession.
  const deferUncachedProbe = preflight && !!pinnedSlotId && pinnedSlotId !== targetSlot.id && !context.config.catalogs.read(targetSlot.id);
  if (!deferUncachedProbe) {
    try {
      await validateAgentSelection(context.config, { user, slot: targetSlot, session: { engine: current.engine } },
        { model: nextModel, reasoningEffort: nextEffort, serviceTier: nextServiceTier });
    } catch (error) {
      // When switching slots without explicitly naming model/effort/tier, fall back to the new slot's default if the previous model is unavailable.
      if (wantsSlot && targetSlot.id !== current.slot_id && input.model === undefined && input.effort === undefined
        && input.serviceTier === undefined && error instanceof HttpError && error.statusCode === 400) {
        nextModel = null;
        nextEffort = null;
        nextServiceTier = null;
        await validateAgentSelection(context.config, { user, slot: targetSlot, session: { engine: current.engine } },
          { model: null, reasoningEffort: null, serviceTier: null });
      } else {
        throw error;
      }
    }
  }
  return { targetSlot, nextSlotMode, nextModel, nextEffort, nextServiceTier };
}

/** Safely validates and applies optional slot/model/effort changes on a child before sending a continuation message. */
export async function reconfigureChild(
  context: Context,
  user: User,
  tasks: AgentTasks,
  child: Session,
  input: ChildReconfigureInput,
): Promise<{ child: Session; notes: string[] }> {
  const wantsAuto = input.slot === 'auto';
  const wantsSlot = input.slot !== undefined && !wantsAuto;
  const slotChanging = (wantsAuto && child.slot_mode !== 'auto')
    || (wantsSlot && (child.slot_mode !== 'manual' || child.slot_id !== input.slot));
  const modelChanging = input.model !== undefined && input.model !== child.model;
  const effortChanging = input.effort !== undefined && input.effort !== child.reasoning_effort;
  const tierChanging = input.serviceTier !== undefined && input.serviceTier !== child.service_tier;
  if (!slotChanging && !modelChanging && !effortChanging && !tierChanging) return { child, notes: [] };

  const runtime = context.agents.view(child.id);
  const activelyRunning = tasks.running(child.id).length > 0 || runtime.turnActive || !!runtime.switching || !!runtime.settling
    || runtime.queue.length > 0 || context.agents.hasBackgroundWork(child.id)
    || ['running', 'waiting', 'pausing', 'paused'].includes(child.status);
  if (activelyRunning) {
    if (input.mode !== 'interrupt') {
      throw new HttpError(409, `子智能体 ${child.agent_name} 正在运行，切换 slot/model/effort 需等待当前轮次结束，或将 mode 设为 "interrupt" 先中断再切换`);
    }
    // Run full read-only validation before interrupting so invalid slot/VM/model requests never abort a running turn.
    await validateReconfigure(context, user, child, input, true);
    await stopSession(context, user.id, child.id);
    const runningIds = tasks.running(child.id).map(task => task.id);
    if (runningIds.length) {
      const ended = tasks.finish(child.id, 'interrupted', '主智能体已中断当前轮次以切换槽位或模型。', runningIds);
      tasks.delivered(ended.map(task => task.id));
    }
  }

  return withResourceLocks(context, [`session:${child.id}`], async () => {
    const current = sessionFor(context, child.id, user.id);
    await context.agents.reclaim(current.id);
    if (context.agents.isBusy(current.id) || ['running', 'waiting', 'pausing', 'paused'].includes(current.status)
      || context.config.credentials.isSessionBusy(current.id)) {
      throw new HttpError(409, '子智能体仍在运行或回收状态，请等待结束或先停止后再切换槽位/模型');
    }
    const { targetSlot, nextSlotMode, nextModel, nextEffort, nextServiceTier } = await validateReconfigure(context, user, current, input, false);

    context.store.run(
      "UPDATE sessions SET slot_id=?,slot_mode=?,model=?,reasoning_effort=?,service_tier=?,updated_at=datetime('now') WHERE id=?",
      targetSlot.id, nextSlotMode, nextModel, nextEffort, nextServiceTier, current.id,
    );
    const updated = sessionFor(context, current.id, user.id);
    context.events.emit(user.id, { type: 'session', sessionId: current.id, payload: updated });
    const changes: string[] = [];
    if (updated.slot_id !== current.slot_id || updated.slot_mode !== current.slot_mode) {
      changes.push(`slot=${updated.slot_id} (${updated.slot_mode})`);
    }
    if (updated.model !== current.model) changes.push(`model=${updated.model ?? 'default'}`);
    if (updated.reasoning_effort !== current.reasoning_effort) changes.push(`effort=${updated.reasoning_effort ?? 'default'}`);
    if (updated.service_tier !== current.service_tier) changes.push(`serviceTier=${updated.service_tier ?? 'model default'}`);
    return { child: updated, notes: changes.length ? [`Updated child runtime settings before continuing: ${changes.join(', ')}.`] : [] };
  });
}

export function worktreeView(context: Context, child: Session) {
  const project = context.store.get<Project>('SELECT * FROM projects WHERE id=?', child.project_id);
  if (!project?.parent_project_id) return null;
  return {
    branch: project.sync_status === 'DORMANT' ? null : project.worktree_branch ?? null,
    state: project.sync_status === 'DORMANT' ? 'clean' : project.worktree_state ?? 'working',
    conflicts: project.worktree_conflicts ? JSON.parse(project.worktree_conflicts) as string[] : [],
  };
}

export interface OrchestratorViewDeps<TDiscussions> {
  context: Context;
  tasks: AgentTasks;
  board: WorkBoard;
  memory: ProjectMemory;
  reports: ReportDelivery;
  discussions: { view(masterId: string): TDiscussions };
  loops: { view(masterId: string): Map<string, LoopView> };
  monitors: { view(masterId: string): MonitorView[] };
  boost?: { view(masterId: string): BoostRunView | null };
  swarm?: { view(masterId: string): SwarmView | null };
  teamwork?: { view(masterId: string): TeamworkRunView | null };
}

export function buildOrchestratorView<TDiscussions>(deps: OrchestratorViewDeps<TDiscussions>, masterId: string) {
  const master = deps.context.store.get<Pick<Session, 'project_id'>>('SELECT project_id FROM sessions WHERE id=?', masterId);
  const pending = deps.tasks.pending(masterId);
  const loops = deps.loops.view(masterId);
  const monitors = deps.monitors.view(masterId);
  return {
    // Participants of discussions show in their discussion's card.
    agents: deps.tasks.children(masterId).filter(child => !child.discussion_id).map(child => {
      const latest = deps.tasks.latest(child.id);
      return {
        sessionId: child.id, name: child.agent_name ?? child.title, engine: child.engine, model: child.model, slotId: child.slot_id,
        access: child.agent_access ?? 'write', status: child.status, archived: !!child.archived_at, ephemeral: child.agent_ephemeral === 1,
        running: deps.tasks.running(child.id).length > 0, directory: child.agent_directory, isolation: child.agent_isolation ?? 'shared',
        worktree: child.agent_isolation === 'worktree' ? worktreeView(deps.context, child) : null,
        lastTask: latest ? { status: latest.status, finishedAt: latest.finished_at } : null,
        pendingReports: pending.filter(task => task.child_session_id === child.id).length,
        review: loops.get(child.id) ?? null,
      };
    }),
    ...deps.board.list(masterId),
    memories: master ? deps.memory.view(master.project_id) : [],
    discussions: deps.discussions.view(masterId),
    monitors,
    boost: deps.boost?.view(masterId) ?? null,
    swarm: deps.swarm?.view(masterId) ?? null,
    teamwork: deps.teamwork?.view(masterId) ?? null,
    pendingReports: pending.length,
    reportsPaused: pending.length > 0 && deps.reports.atQuota(masterId),
  };
}

export function buildAgentListResult<TDiscussions>(
  deps: OrchestratorViewDeps<TDiscussions> & { roster: AgentRoster },
  user: User,
  master: Session,
  refreshResult?: SlotUsageRefreshResult,
  filter?: EngineSlotFilter,
) {
  const view = buildOrchestratorView(deps, master.id);
  const board = deps.board.list(master.id);
  const counts: Record<string, number> = {};
  for (const item of board.tasks) counts[item.status] = (counts[item.status] ?? 0) + 1;
  const openTasks = board.tasks
    .filter(item => item.status !== 'completed' && item.status !== 'cancelled')
    .slice(0, 20)
    .map(({ code, status, title, assignedAgent }) => ({
      code, status, title: title.slice(0, 100), ...(assignedAgent ? { assignedAgent } : {}),
    }));
  return {
    engines: buildEngineSlotSummaries(deps.context, user.id, Date.now(), filter),
    ...(refreshResult ? { refreshResult } : {}),
    // Start one with start_agent's profile; the master may still override any field.
    roster: deps.roster.effective(master, availableEngines(deps.context, user.id)),
    children: view.agents.filter(child => !child.archived)
      .map(({ name, engine, slotId, model, access, status, running, ephemeral, pendingReports, worktree, review }) => ({
        name, engine, slotId, model, access, status, running, ...(ephemeral ? { ephemeral: true } : {}),
        ...(pendingReports > 0 ? { pendingReports } : {}),
        ...(worktree && worktree.state !== 'clean' ? { worktree: worktree.state } : {}),
        ...(review?.status === 'running' ? { review: `${review.level}: ${review.phase}${review.rounds ? `, round ${review.round}/${review.rounds}` : ''}` } : {}),
      })),
    archivedChildren: view.agents.filter(child => child.archived).length,
    ...(view.pendingReports > 0 ? {
      pendingReports: view.pendingReports,
      ...(view.reportsPaused ? { reportsPaused: true } : {}),
      pendingHint: 'Some finished children have undelivered reports; call read_agent(agent="...") to inspect their reply directly.',
    } : {}),
    monitors: view.monitors.filter(monitor => monitor.status === 'running')
      .map(({ id, name, intervalSeconds, checksRun, maxChecks, alertCount, lastStatus, lastSummary, monitorAgent, nextCheckAt }) => ({
        id, name, intervalSeconds, checksRun, maxChecks, alertCount, lastStatus, lastSummary, monitorAgent, nextCheckAt,
      })),
    taskBoard: {
      currentStage: board.currentStage,
      activeTotal: board.tasks.length,
      archivedCount: board.archivedCount,
      counts,
      open: openTasks,
      hint: 'Use task_board(action="list") or task_board(action="get", task="T1") for full task details.',
    },
    limits: {
      ...deps.context.orchestrationSettings.view(),
      waitSeconds: orchestrationConstants.waitSeconds,
      maxMonitorsPerMaster: orchestrationConstants.maxMonitorsPerMaster,
    },
  };
}
