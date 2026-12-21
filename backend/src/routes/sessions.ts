import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { agentHostInfo, type Context, hostFor, projectFor, sessionFor, withResourceLocks } from '../context.js';
import { codexNativeToolsState } from '../agent/codex/goal.js';
import { HttpError, type Project, type Session, type Slot, type User } from '../models.js';
import { publicUser } from '../auth.js';
import { validateAgentSelection } from '../agent/model-catalog.js';
import { defaultPermissionModeFor, isUnsafeClientPermission, permissionModes, validatePermissionMode } from '../agent/permissions.js';
import { ensureLocalHost } from '../local-host.js';
import { listVisibleHosts } from './hosts.js';
import { availableSlots, serializeUserSlot, slotForUser } from '../accounts/access.js';
import { isUserApiSlotId } from '../accounts/user-api.js';
import { sessionMessageRoutes, selectedSlotId, selectionFields } from './session-messages.js';
import { sessionGoalRoutes } from './session-goals.js';
import { sessionQuestionRoutes } from './session-questions.js';
import { archivedSessionRoutes } from './archived-sessions.js';
import { agentModes, questionModes, rolePresets, validateSessionSettings } from '../agent/session-settings.js';
import { questionTimeout } from '../question-defaults.js';
import { agentEngines, engineProfiles } from '../agent/engines.js';
import { orchestrationModeOf, orchestrationModes, superReadModeOf, superReadModes, type OrchestrationMode } from '../agent/orchestration-tools.js';
import { assertAutomaticSlot } from '../accounts/selection.js';
import { AgentRoster } from '../orchestration/profiles/roster.js';

const identifier = z.object({ id: z.uuid() });

/** Ends an idle conversation's resident CLI and slot state; fails while it still runs. */
async function releaseSession(context: Context, id: string, userId: string): Promise<void> {
  const current = sessionFor(context, id, userId);
  await context.agents.reclaim(id);
  if (context.agents.isBusy(id) || ['running', 'waiting', 'pausing', 'paused'].includes(current.status)) {
    throw new HttpError(409, '请等待会话结束并完成状态回收，或先停止会话');
  }
  await context.config.credentials.retrySessionRelease(id);
  if (context.config.credentials.isSessionBusy(id)) throw new HttpError(409, '会话状态尚未回收，请先停止会话后重试');
}

interface RolloverOptions {
  note?: string;
  automatic?: boolean;
  contextTokens?: number;
  canRollover?: (current: Session) => boolean;
}

export async function rolloverSession(context: Context, userId: string, id: string, options: RolloverOptions = {}): Promise<Session | null> {
  const { store, turns, events } = context;
  const eligible = (current: Session) => !current.archived_at && !!current.native_session_id && !!options.canRollover?.(current);
  try {
    return await withResourceLocks(context, [`session:${id}`], async () => {
      let current = sessionFor(context, id, userId);
      if (options.automatic) {
        if (!eligible(current)) return null;
      } else {
        if (current.archived_at) throw new HttpError(409, '对话已归档，请先恢复后再操作');
        if (!current.native_session_id && !store.get('SELECT id FROM messages WHERE session_id=? LIMIT 1', id)) {
          throw new HttpError(409, '当前对话尚未开始，无需续接上下文');
        }
      }
      await releaseSession(context, id, userId);
      if (options.automatic) {
        // Releasing the resident process can take long enough for a child report to arrive.
        current = sessionFor(context, id, userId);
        if (!eligible(current)) return null;
      }
      const tokens = current.last_context_tokens || options.contextTokens || 0;
      const note = !options.automatic && options.note?.trim();
      const introduction = options.automatic
        ? `已自动执行无感上下文续接（单次请求上下文约 ${Math.round(tokens / 1000)}k tokens）：下一条消息或子智能体汇报`
        : '已执行无感上下文续接：下一条消息';
      const marker = `${introduction}将启动全新底层会话，自动继承持久记忆、任务看板、子智能体状态与近期对话脉络。${note ? `\n保留重点：${note}` : ''}`;
      const messageId = randomUUID();
      store.transaction(() => {
        turns.clearNativeSession(id);
        store.run("INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'system',?)", messageId, id, marker);
      });
      context.config.orchestration?.clearInspectCache(id);
      const updated = sessionFor(context, id, userId);
      events.emit(userId, { type: 'message', sessionId: id, payload: store.get('SELECT * FROM messages WHERE id=?', messageId) });
      events.emit(userId, { type: 'session', sessionId: id, payload: updated });
      return updated;
    });
  } catch (error) {
    if (options.automatic && error instanceof HttpError && (error.statusCode === 404 || error.statusCode === 409)) return null;
    throw error;
  }
}

export const sessionInput = z.object({ projectId: z.uuid(), engine: z.enum(agentEngines), slotId: selectedSlotId.optional(),
  slotMode: z.enum(['manual', 'auto']).default('manual'),
  title: z.string().trim().min(1).max(200).default('新对话'), orchestration: z.boolean().default(false),
  orchestrationMode: z.enum(orchestrationModes).optional(), superReadMode: z.enum(superReadModes).optional(), ...selectionFields });

/** A child conversation's place under its master. */
export interface ChildAgent {
  parentSessionId: string; name: string; access: 'read' | 'write';
  /** Relative to the child's project root; null for the root. */
  directory: string | null;
  isolation: 'shared' | 'worktree';
  ephemeral?: boolean;
  profile?: string;
  /** The role from the child's roster profile. */
  instructions: string | null;
}

/** Only a conversation the user started may direct others, and Codex fixes its tools when the thread starts. */
export function assertOrchestration(session: Pick<Session, 'engine' | 'parent_session_id' | 'native_session_id'>, enable: boolean) {
  if (!enable) return;
  if (!engineProfiles[session.engine].orchestration) throw new HttpError(400, `${engineProfiles[session.engine].label} 暂不能作为主智能体`);
  if (session.parent_session_id) throw new HttpError(400, '子智能体不能再派生子智能体');
  if (session.engine === 'codex' && session.native_session_id) throw new HttpError(409, 'Codex 对话只能在发送第一条消息之前开启编排');
}

export async function createSession(context: Context, user: User, input: z.infer<typeof sessionInput>, child?: ChildAgent): Promise<Session> {
  const { store } = context;
  return withResourceLocks(context, [], async () => {
    const project = projectFor(context, input.projectId, user.id);
    if (input.slotMode === 'manual' && !input.slotId) throw new HttpError(400, '请选择固定账号');
    if (input.slotMode === 'auto' && input.slotId) throw new HttpError(400, '自动选择时请勿指定固定账号');
    const orchestrationMode: OrchestrationMode = input.orchestrationMode ?? (input.orchestration ? 'hybrid' : 'off');
    assertOrchestration({ engine: input.engine, parent_session_id: child?.parentSessionId ?? null, native_session_id: null }, orchestrationMode !== 'off');
    // Unsandboxed client hosts never inherit YOLO/full-access from user defaults; explicit opt-in stays allowed.
    const host = hostFor(context, project.dev_host_id, user.id);
    const fallbackPermission = context.agentDefaults.forUser(user.id, input.engine).permissionMode;
    const defaultPermission = host.kind === 'client' && isUnsafeClientPermission(fallbackPermission)
      ? defaultPermissionModeFor(input.engine)
      : (fallbackPermission ?? defaultPermissionModeFor(input.engine));
    const permissionMode = validatePermissionMode(input.engine, input.permissionMode ?? defaultPermission);
    const { agentMode, rolePreset } = validateSessionSettings(input.engine, input.agentMode ?? 'normal', input.rolePreset ?? 'default');
    const id = randomUUID();
    const validate = (slot: Slot) => validateAgentSelection(context.config, { user, slot, session: { engine: input.engine } }, input);
    const slot = input.slotMode === 'auto'
      ? await context.slots.select({ userId: user.id, engine: input.engine, model: input.model }, validate)
      : slotForUser(store, input.slotId!, user.id, input.engine);
    if (input.slotMode === 'manual') await validate(slot);
    slotForUser(store, slot.id, user.id, input.engine);
    const systemPromptId = context.userSystemPrompts.validateBinding(user.id, input.systemPromptId);
    if (systemPromptId !== null && !isUserApiSlotId(slot.id)) {
      throw new HttpError(400, '自定义 System Prompt 仅适用于自定义 API 引擎');
    }
    store.run(`INSERT INTO sessions(id,project_id,user_id,engine,slot_id,slot_mode,title,model,reasoning_effort,service_tier,permission_mode,agent_mode,role_preset,system_prompt_id,
      orchestration,orchestration_mode,super_read_mode,parent_session_id,agent_name,agent_access,agent_directory,agent_isolation,agent_ephemeral,agent_instructions,agent_profile)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, input.projectId, user.id, input.engine, slot.id, input.slotMode, input.title, input.model ?? null, input.reasoningEffort ?? null, input.serviceTier ?? null,
    permissionMode, agentMode, rolePreset, systemPromptId, orchestrationMode !== 'off' ? 1 : 0, orchestrationMode, input.superReadMode ?? 'overview',
    child?.parentSessionId ?? null, child?.name ?? null, child?.access ?? null, child?.directory ?? null, child?.isolation ?? null,
    child?.ephemeral ? 1 : 0, child?.instructions ?? null, child?.profile ?? null);
    const created = sessionFor(context, id, user.id);
    context.events.emit(user.id, { type: 'session', sessionId: id, payload: created });
    return created;
  }, [`project:${input.projectId}`]);
}

/** Archives or restores a conversation after reclaiming its idle resident CLI; caller holds `session:${id}` when needed. */
export async function setSessionArchived(context: Context, userId: string, id: string, archive: boolean): Promise<Session> {
  if (archive) {
    const activeMonitor = context.store.get<{ name: string }>(
      "SELECT name FROM agent_monitors WHERE monitor_session_id=? AND status='running' LIMIT 1",
      id,
    );
    if (activeMonitor) {
      throw new HttpError(409, `该子对话正在执行后台巡检「${activeMonitor.name}」，请先停止巡检后再归档`);
    }
    context.btw?.cancelSession(id);
    await releaseSession(context, id, userId);
  }
  context.store.run(archive ? "UPDATE sessions SET archived_at=COALESCE(archived_at,datetime('now')) WHERE id=?"
    : 'UPDATE sessions SET archived_at=NULL WHERE id=?', id);
  const updated = sessionFor(context, id, userId);
  context.events.emit(userId, { type: 'session', sessionId: id, payload: updated });
  if (updated.parent_session_id) context.config.orchestration?.publish?.(updated.parent_session_id);
  return updated;
}

/** Stops a conversation's CLI and hands its slot state back; the conversation itself stays. */
export async function stopSession(context: Context, userId: string, id: string): Promise<void> {
  const { events, agents, turns, store } = context;
  sessionFor(context, id, userId);
  await withResourceLocks(context, [`session:${id}`], async () => {
    events.cancelSession(userId, id);
    context.btw?.cancelSession(id);
    try { await agents.stop(id); }
    catch (error) {
      if (agents.isBusy(id)) throw error;
      await context.config.credentials.retrySessionRelease(id);
      if (context.config.credentials.isSessionBusy(id)) throw error;
    }
    if (agents.isBusy(id)) throw new HttpError(409, '会话尚未停止，请稍后重试');
    await context.config.credentials.retrySessionRelease(id);
    if (context.config.credentials.isSessionBusy(id)) throw new HttpError(409, '会话状态尚未回收，请稍后重试');
    if (!agents.isBusy(id)) turns.finish(id, 'interrupted');
    const current = sessionFor(context, id, userId);
    const status = current.status === 'error' ? 'error' : 'interrupted';
    store.run("UPDATE sessions SET status=?,updated_at=datetime('now') WHERE id=?", status, id);
    events.emit(userId, { type: 'session', sessionId: id, payload: { id, status } });
  });
}

export function sessionRoutes(app: FastifyInstance, context: Context) {
  const { store, events, agents, ssh, turns, questionDefaults } = context;
  app.get('/api/overview', async request => {
    const key = await ssh.ensureUserKey(request.user.id);
    if (request.user.role === 'admin') ensureLocalHost(store, request.user.id);
    const sessions = store.all<{ id: string }>(`SELECT sessions.* FROM sessions JOIN projects ON projects.id=sessions.project_id
      JOIN dev_hosts ON dev_hosts.id=projects.dev_host_id WHERE sessions.user_id=? AND sessions.archived_at IS NULL
      AND (dev_hosts.kind IN ('ssh','client') OR ?='admin') ORDER BY sessions.updated_at DESC`, request.user.id, request.user.role);
    const visibleSessionIds = new Set(sessions.map(session => session.id));
    const activityMap = new Map<string, { monitors: number; tasks: number }>();
    const bump = (sessionId: string | null, field: 'monitors' | 'tasks', delta: number) => {
      if (!sessionId || delta <= 0 || !visibleSessionIds.has(sessionId)) return;
      const entry = activityMap.get(sessionId) ?? { monitors: 0, tasks: 0 };
      entry[field] += delta;
      activityMap.set(sessionId, entry);
    };
    const runningMonitors = store.all<{ master_session_id: string; monitor_session_id: string | null }>(
      `SELECT agent_monitors.master_session_id, agent_monitors.monitor_session_id
       FROM agent_monitors JOIN sessions ON sessions.id=agent_monitors.master_session_id
       WHERE sessions.user_id=? AND agent_monitors.status='running' AND sessions.archived_at IS NULL`,
      request.user.id,
    );
    for (const item of runningMonitors) {
      bump(item.master_session_id, 'monitors', 1);
      bump(item.monitor_session_id, 'monitors', 1);
    }
    for (const [sessionId, count] of agents.backgroundTaskCounts(request.user.id)) {
      bump(sessionId, 'tasks', count);
    }
    return {
      user: publicUser(request.user, key.publicKey),
      slots: availableSlots(store, request.user.id).map(slot => serializeUserSlot(context, slot, request.user.id)),
      hosts: listVisibleHosts(context, request.user.id, request.user.role),
      projects: store.all(`SELECT projects.* FROM projects JOIN dev_hosts ON dev_hosts.id=projects.dev_host_id
        WHERE projects.user_id=? AND (dev_hosts.kind IN ('ssh','client') OR ?='admin') ORDER BY projects.created_at`, request.user.id, request.user.role),
      sessions,
      archivedSessionsCount: store.get<{ count: number }>(`SELECT COUNT(*) AS count FROM sessions
        JOIN projects ON projects.id=sessions.project_id JOIN dev_hosts ON dev_hosts.id=projects.dev_host_id
        WHERE sessions.user_id=? AND sessions.archived_at IS NOT NULL
        AND (dev_hosts.kind IN ('ssh','client') OR ?='admin')`, request.user.id, request.user.role)?.count ?? 0,
      questionDefaults: questionDefaults.forUser(request.user.id),
      agentDefaults: context.agentDefaults.user(request.user.id),
      agentProfiles: new AgentRoster(store).list(request.user.id),
      systemPrompts: context.userSystemPrompts.list(request.user.id),
      // Conversations that wait for the user to answer a question asked while nobody was there.
      deferredQuestions: store.all<{ session_id: string; count: number }>(`SELECT deferred_questions.session_id,COUNT(*) AS count
        FROM deferred_questions JOIN sessions ON sessions.id=deferred_questions.session_id
        WHERE sessions.user_id=? AND sessions.archived_at IS NULL GROUP BY deferred_questions.session_id`, request.user.id),
      backgroundActivity: [...activityMap.entries()].map(([session_id, counts]) => ({ session_id, ...counts })),
      maintenance: context.maintenance.getState(),
    };
  });
  app.post('/api/sessions', async (request, reply) =>
    reply.code(201).send(await createSession(context, request.user, sessionInput.parse(request.body))));
  archivedSessionRoutes(app, context);
  app.post('/api/sessions/:id/fork', async (request, reply) => {
    const { id } = identifier.parse(request.params);
    const { turnId } = z.object({ turnId: z.uuid() }).strict().parse(request.body);
    const source = sessionFor(context, id, request.user.id);
    // The source may keep running: only finished turns, whose native history no longer changes, can be branched from.
    return withResourceLocks(context, [], async () => {
      const turn = store.get<{ status: string; native_ref: string | null; native_session_id: string | null; native_inspect_tools: number }>(
        'SELECT status,native_ref,native_session_id,native_inspect_tools FROM session_turns WHERE id=? AND session_id=?', turnId, id);
      if (!turn) throw new HttpError(404, '轮次不存在');
      if (!['completed', 'interrupted', 'error'].includes(turn.status)) throw new HttpError(409, '请等这一轮结束后再从这里分支');
      if (!turn.native_ref || !turn.native_session_id) throw new HttpError(409, '这一轮没有记录原生会话位置，无法从这里分支');
      const forkId = randomUUID();
      // Codex forks inherit the saved tool list. A new branch starts as a non-orchestrating conversation.
      const project = projectFor(context, source.project_id, request.user.id);
      const host = agentHostInfo(context, project.dev_host_id, request.user.id);
      const expectedForkTools = source.engine === 'codex'
        ? codexNativeToolsState({ engine: 'codex', orchestration: 0, orchestration_mode: 'off', parent_session_id: null, agent_access: null }, project, host)
        : 0;
      const forkNative = turn.native_inspect_tools === expectedForkTools;
      store.transaction(() => {
        store.run(`INSERT INTO sessions(id,project_id,user_id,engine,slot_id,slot_mode,title,model,reasoning_effort,service_tier,permission_mode,
          agent_mode,role_preset,system_prompt_id,question_mode,question_timeout_ms,forked_from_session_id,forked_from_turn_id,fork_native_id,fork_native_anchor,native_inspect_tools)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        forkId, source.project_id, request.user.id, source.engine, source.slot_id, source.slot_mode,
        `${source.title.slice(0, 190)} · 分支`, source.model, source.reasoning_effort, source.service_tier, source.permission_mode, source.agent_mode,
        source.role_preset, source.system_prompt_id ?? null, source.question_mode, source.question_timeout_ms, id, turnId,
        forkNative ? turn.native_session_id : null, forkNative ? turn.native_ref : null,
        forkNative ? turn.native_inspect_tools : 0);
        turns.copyHistory(id, forkId, turnId);
      });
      const created = sessionFor(context, forkId, request.user.id);
      events.emit(request.user.id, { type: 'session', sessionId: forkId, payload: created });
      return reply.code(201).send(created);
    }, [`project:${source.project_id}`]);
  });
  app.patch('/api/sessions/:id', async request => {
    const { id } = identifier.parse(request.params);
    sessionFor(context, id, request.user.id);
    const input = z.object({
      title: z.string().trim().min(1).max(200).optional(),
      permissionMode: z.enum(permissionModes).optional(),
      agentMode: z.enum(agentModes).optional(),
      rolePreset: z.enum(rolePresets).optional(),
      systemPromptId: selectionFields.systemPromptId,
      slotId: selectedSlotId.nullable().optional(),
      slotMode: z.enum(['manual', 'auto']).optional(),
      serviceTier: selectionFields.serviceTier,
      // Read for each question, so these change without restarting the conversation's CLI.
      questionMode: z.enum(questionModes).nullable().optional(),
      questionTimeoutMs: questionTimeout.nullable().optional(),
      orchestration: z.boolean().optional(),
      orchestrationMode: z.enum(orchestrationModes).optional(),
      superReadMode: z.enum(superReadModes).optional(),
      // Roster profiles this master may start; null for the whole roster.
      agentProfiles: z.array(z.uuid()).max(100).nullable().optional(),
    }).strict().refine(value => Object.values(value).some(item => item !== undefined), {
      message: '请提供要修改的对话设置',
    }).parse(request.body);
    return withResourceLocks(context, [`session:${id}`], async () => {
      const current = sessionFor(context, id, request.user.id);
      const permissionMode = validatePermissionMode(current.engine, input.permissionMode ?? current.permission_mode);
      const { agentMode, rolePreset } = validateSessionSettings(current.engine,
        input.agentMode ?? current.agent_mode, input.rolePreset ?? current.role_preset);
      const slotMode = input.slotMode ?? (input.slotId !== undefined ? 'manual' : current.slot_mode);
      if (slotMode === 'auto') assertAutomaticSlot(current.engine);
      if (slotMode === 'auto' && input.slotId !== undefined) throw new HttpError(400, '自动选择时请勿指定固定账号');
      const changedSlot = input.slotId !== undefined && input.slotId !== current.slot_id;
      const changedMode = slotMode !== current.slot_mode;
      const currentMode = orchestrationModeOf(current);
      const nextMode: OrchestrationMode = input.orchestrationMode
        ?? (input.orchestration !== undefined ? (input.orchestration ? (currentMode === 'super' ? 'super' : 'hybrid') : 'off') : currentMode);
      const changedOrchestration = nextMode !== currentMode;
      const nextReadMode = input.superReadMode ?? superReadModeOf(current);
      const changedReadMode = nextReadMode !== superReadModeOf(current);
      if (changedOrchestration) {
        const toggled = (currentMode === 'off') !== (nextMode === 'off');
        if (toggled) {
          assertOrchestration(current, nextMode !== 'off');
          if (current.engine === 'codex' && current.native_session_id) throw new HttpError(409, 'Codex 对话在发送第一条消息后不能开启或关闭编排');
        } else if (nextMode !== 'off') {
          if (!engineProfiles[current.engine].orchestration) throw new HttpError(400, `${engineProfiles[current.engine].label} 暂不能作为主智能体`);
          if (current.parent_session_id) throw new HttpError(400, '子智能体不能再派生子智能体');
        }
      }
      const slotId = input.slotId === undefined ? current.slot_id : input.slotId;
      const targetIsCustomSlot = isUserApiSlotId(slotId);
      const nextSystemPromptId = input.systemPromptId !== undefined
        ? context.userSystemPrompts.validateBinding(request.user.id, input.systemPromptId)
        : (changedSlot && !targetIsCustomSlot ? null : (current.system_prompt_id ?? null));
      if (nextSystemPromptId !== null && !targetIsCustomSlot) {
        throw new HttpError(400, '自定义 System Prompt 仅适用于自定义 API 引擎');
      }
      const changedSystemPrompt = nextSystemPromptId !== (current.system_prompt_id ?? null);
      if (changedSlot || changedMode || changedOrchestration || changedReadMode || changedSystemPrompt || permissionMode !== current.permission_mode || agentMode !== current.agent_mode
        || rolePreset !== current.role_preset) {
        await agents.reclaim(id);
        if (agents.isBusy(id) || ['running', 'waiting', 'pausing', 'paused'].includes(current.status)
          || context.config.credentials.isSessionBusy(id)) {
          throw new HttpError(409, '对话仍在运行或回收状态，请等待结束或先停止后修改');
        }
      }
      if (changedSlot && input.slotId) slotForUser(store, input.slotId, request.user.id, current.engine);
      // Like the model and reasoning effort, the tier belongs to the slot's catalog and resets with the slot.
      const serviceTier = input.serviceTier !== undefined ? input.serviceTier : changedSlot ? null : current.service_tier;
      if (input.serviceTier && current.engine !== 'codex') throw new HttpError(400, '速度档位仅适用于 Codex');
      if (input.serviceTier && slotId) {
        await validateAgentSelection(context.config, { user: request.user, slot: slotForUser(store, slotId, request.user.id, current.engine),
          session: { engine: current.engine } }, { model: changedSlot ? null : current.model, serviceTier: input.serviceTier });
      }
      if (input.agentProfiles) {
        const owned = new Set(new AgentRoster(store).list(request.user.id).map(row => row.id));
        if (input.agentProfiles.some(profile => !owned.has(profile))) throw new HttpError(400, '名册中没有所选的智能体');
      }
      store.run(`UPDATE sessions SET title=?,permission_mode=?,slot_id=?,slot_mode=?,model=?,reasoning_effort=?,service_tier=?,agent_mode=?,role_preset=?,system_prompt_id=?,
        question_mode=?,question_timeout_ms=?,orchestration=?,orchestration_mode=?,super_read_mode=?,agent_profiles=?,updated_at=datetime('now') WHERE id=?`,
        input.title ?? current.title, permissionMode, slotId, slotMode,
        changedSlot ? null : current.model, changedSlot ? null : current.reasoning_effort, serviceTier, agentMode, rolePreset, nextSystemPromptId,
        input.questionMode === undefined ? current.question_mode : input.questionMode,
        input.questionTimeoutMs === undefined ? current.question_timeout_ms : input.questionTimeoutMs, nextMode !== 'off' ? 1 : 0, nextMode, nextReadMode,
        input.agentProfiles === undefined ? current.agent_profiles : input.agentProfiles && JSON.stringify(input.agentProfiles), id);
      const updated = sessionFor(context, id, request.user.id);
      events.emit(request.user.id, { type: 'session', sessionId: id, payload: updated });
      return updated;
    });
  });
  app.delete('/api/sessions/:id', async request => {
    const { id } = identifier.parse(request.params);
    const session = sessionFor(context, id, request.user.id);
    return withResourceLocks(context, [`project:${session.project_id}`, `session:${id}`], async () => {
      context.btw?.cancelSession(id);
      await releaseSession(context, id, request.user.id);
      store.run('DELETE FROM sessions WHERE id=?', id);
      context.config.orchestration?.sessionDeleted(id, session.parent_session_id);
      // A child agent's worktree project serves only its conversation.
      const project = store.get<Project>('SELECT * FROM projects WHERE id=?', session.project_id);
      if (project?.parent_project_id && !store.get('SELECT id FROM sessions WHERE project_id=?', project.id)) {
        await context.worktrees?.release(project);
        store.run('DELETE FROM projects WHERE id=?', project.id);
        events.emit(request.user.id, { type: 'project', payload: { id: project.id, deleted: true } });
      }
      return { ok: true };
    });
  });
  for (const action of ['archive', 'unarchive'] as const) {
    app.post(`/api/sessions/:id/${action}`, async request => {
      const { id } = identifier.parse(request.params);
      sessionFor(context, id, request.user.id);
      z.object({}).strict().parse(request.body ?? {});
      return withResourceLocks(context, [`session:${id}`], () =>
        setSessionArchived(context, request.user.id, id, action === 'archive'));
    });
  }
  app.post('/api/sessions/:id/rollover', async request => {
    const { id } = identifier.parse(request.params);
    const { note } = z.object({ note: z.string().trim().max(2000).optional() }).strict().parse(request.body ?? {});
    sessionFor(context, id, request.user.id);
    return rolloverSession(context, request.user.id, id, { note });
  });
  app.get('/api/sessions/:id/messages', async request => {
    const { id } = identifier.parse(request.params);
    sessionFor(context, id, request.user.id);
    return store.all('SELECT * FROM messages WHERE session_id=? ORDER BY rowid', id);
  });
  app.get('/api/sessions/:id/turns', async request => {
    const { id } = identifier.parse(request.params);
    const { full } = z.object({ full: z.enum(['1', 'true']).optional() }).parse(request.query ?? {});
    sessionFor(context, id, request.user.id);
    return full ? turns.list(id) : turns.listSummaries(id);
  });
  app.get('/api/sessions/:id/turns/:turnId', async request => {
    const { id, turnId } = z.object({ id: z.uuid(), turnId: z.uuid() }).parse(request.params);
    sessionFor(context, id, request.user.id);
    const turn = turns.get(id, turnId);
    if (!turn) throw new HttpError(404, '轮次不存在');
    return turn;
  });
  app.get('/api/sessions/:id/runtime', async request => {
    const { id } = identifier.parse(request.params);
    sessionFor(context, id, request.user.id);
    return agents.view(id);
  });
  app.get('/api/sessions/:id/usage', async request => {
    const { id } = identifier.parse(request.params);
    sessionFor(context, id, request.user.id);
    return context.tokenUsage.sessionSummary(id);
  });
  app.delete('/api/sessions/:id/queue/:inputId', async request => {
    const { id, inputId } = z.object({ id: z.uuid(), inputId: z.uuid() }).parse(request.params);
    sessionFor(context, id, request.user.id);
    agents.cancelQueued(id, inputId);
    return { ok: true };
  });
  app.get('/api/sessions/:id/runtime/tasks/:taskId', async request => {
    const { id, taskId } = z.object({ id: z.uuid(), taskId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/) }).parse(request.params);
    sessionFor(context, id, request.user.id);
    return agents.getTaskDetail(id, taskId);
  });
  app.post('/api/sessions/:id/tasks/:taskId/stop', async request => {
    const { id, taskId } = z.object({ id: z.uuid(), taskId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/) }).parse(request.params);
    sessionFor(context, id, request.user.id);
    await agents.stopTask(id, taskId);
    return { ok: true };
  });
  sessionMessageRoutes(app, context);
  sessionGoalRoutes(app, context);
  sessionQuestionRoutes(app, context);
  app.post('/api/sessions/:id/stop', async request => {
    const { id } = identifier.parse(request.params);
    await stopSession(context, request.user.id, id);
    return { ok: true };
  });
  for (const action of ['pause', 'resume'] as const) {
    app.post(`/api/sessions/:id/${action}`, async request => {
      const { id } = identifier.parse(request.params);
      sessionFor(context, id, request.user.id);
      z.object({}).strict().parse(request.body ?? {});
      const { operation } = await withResourceLocks(context, [`session:${id}`], () => ({ operation: agents[action](id) }));
      return { status: await operation };
    });
  }
  app.get('/api/approvals', async request => store.all<Record<string, unknown> & { input: string }>(
    "SELECT * FROM approvals WHERE user_id=? AND status='pending' ORDER BY created_at", request.user.id,
  ).map(approval => ({ ...approval, input: JSON.parse(approval.input) })));
  app.post('/api/approvals/:id', async request => {
    const { id } = identifier.parse(request.params);
    const input = z.object({ decision: z.enum(['allow', 'deny']), reason: z.string().max(2000).optional() }).parse(request.body);
    events.resolveApproval(request.user.id, id, input);
    return { ok: true };
  });
}
