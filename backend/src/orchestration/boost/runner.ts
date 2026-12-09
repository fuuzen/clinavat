import { randomUUID } from 'node:crypto';
import { withResourceLocks, type Context } from '../../context.js';
import type { Project, Session, User } from '../../models.js';
import { setSessionArchived } from '../../routes/sessions.js';
import { assertChildRoom, availableEngines, createChild, type Placement } from '../children.js';
import { waitForChildActivity } from '../child-wait.js';
import { orchestrationConstants } from '../limits.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { ReportDelivery } from '../reports.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { toolInputs } from '../tools.js';
import { matchesBoostRound } from './store.js';

export interface BoostRunnerDeps {
  context: Context;
  tasks: AgentTasks;
  reports: ReportDelivery;
  roster: AgentRoster;
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
  publish(masterId: string): void;
}

export function uniqueBoostChildName(context: Context, masterId: string, base: string): string {
  const cleanBase = base.slice(0, 32);
  const exists = (name: string) =>
    !!context.store.get('SELECT id FROM sessions WHERE parent_session_id=? AND agent_name=?', masterId, name);
  if (!exists(cleanBase)) return cleanBase;
  for (let suffix = 2; suffix < 100; suffix++) {
    const tail = `-${suffix}`;
    const candidate = `${cleanBase.slice(0, 32 - tail.length)}${tail}`;
    if (!exists(candidate)) return candidate;
  }
  return `${cleanBase.slice(0, 25)}-${Date.now().toString(36).slice(-6)}`;
}

export async function spawnBoostChild(
  deps: BoostRunnerDeps,
  user: User,
  master: Session,
  main: Project,
  options: { name: string; profile: string; access: 'read' | 'write'; isolation: 'shared' | 'worktree'; ephemeral: boolean; prompt: string },
): Promise<Session> {
  const uniqueName = uniqueBoostChildName(deps.context, master.id, options.name);
  const engines = availableEngines(deps.context, user.id);
  const resolved = deps.roster.resolve(master, toolInputs.start_agent.parse({
    name: uniqueName,
    profile: options.profile,
    access: options.access,
    isolation: options.isolation,
    ephemeral: options.ephemeral,
    prompt: options.prompt,
    notify: false,
  }), engines);
  assertChildRoom(deps.context, deps.tasks, user, master, {
    access: resolved.access,
    isolation: options.isolation,
    directory: null,
  });
  let placement: Placement = { project: main, directory: null, isolation: 'shared' };
  if (options.isolation === 'worktree' && deps.context.worktrees) {
    const worktree = await deps.context.worktrees.create(main, master, resolved.name, null);
    if (worktree) {
      placement = { project: worktree.project, directory: worktree.directory, isolation: 'worktree' };
    } else {
      assertChildRoom(deps.context, deps.tasks, user, master, { access: resolved.access, isolation: 'shared', directory: null });
    }
  }
  try {
    return await createChild(deps.context, user, master, { ...resolved, access: options.access }, placement);
  } catch (error) {
    if (placement.isolation === 'worktree' && deps.context.worktrees) {
      await deps.context.worktrees.release(placement.project).catch(() => undefined);
      deps.context.store.run('DELETE FROM projects WHERE id=?', placement.project.id);
    }
    throw error;
  }
}

export function getBoostChildSession(context: Context, sessionId: string | null): Session | undefined {
  if (!sessionId) return undefined;
  return context.store.get<Session>('SELECT * FROM sessions WHERE id=?', sessionId);
}

export async function ensureChildUnarchived(context: Context, user: User, child: Session): Promise<Session> {
  if (!child.archived_at) return child;
  return withResourceLocks(context, [`session:${child.id}`], () => setSessionArchived(context, user.id, child.id, false));
}

export function latestCompletedChildReport(context: Context, tasks: AgentTasks, childId: string | null): { completed: boolean; report: string; task?: AgentTask } {
  if (!childId) return { completed: false, report: '' };
  const latest = tasks.latest(childId);
  if (!latest) return { completed: false, report: '' };
  if (latest.status !== 'completed') return { completed: false, report: latest.report ?? '', task: latest };
  const text = latest.report?.trim()
    || context.store.get<{ content: string }>(
      "SELECT content FROM messages WHERE session_id=? AND role='assistant' AND trim(content)<>'' ORDER BY rowid DESC LIMIT 1",
      childId,
    )?.content
    || '';
  return { completed: true, report: text, task: latest };
}

export function findBoostRoundReviewer(
  context: Context,
  masterId: string,
  tag: string,
  kind: 'ver' | 'chal',
  round: number,
  preferredSessionId: string | null,
): Session | undefined {
  const preferred = getBoostChildSession(context, preferredSessionId);
  if (preferred && matchesBoostRound(preferred.agent_name, round)) return preferred;
  const rows = context.store.all<Session>(
    'SELECT * FROM sessions WHERE parent_session_id=? AND agent_name LIKE ? ORDER BY rowid DESC',
    masterId,
    `boost-${kind}-${tag}-r${round}%`,
  );
  return rows.find(session => matchesBoostRound(session.agent_name, round));
}

/**
 * Waits for a child task with activity-based timeout renewal: active tool/text/reasoning progress, live background
 * commands, or pending user interaction extend the deadline up to `boostHardTimeoutMs`.
 */
export async function waitForBoostChild(
  deps: BoostRunnerDeps,
  user: User,
  child: Session,
  taskId: string,
  signal: AbortSignal,
): Promise<string> {
  return waitForChildActivity(deps, {
    user,
    child,
    taskId,
    signal,
    hardTimeoutMs: orchestrationConstants.boostHardTimeoutMs,
    inactivityTimeoutMs: orchestrationConstants.childInactivityTimeoutMs,
    retryHint: '可点击「断点重试」继续',
  });
}

export async function runAndReadBoostChild(
  deps: BoostRunnerDeps,
  user: User,
  master: Session,
  child: Session,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  const { task } = await deps.dispatch(user, master, child, prompt, 'queue', false);
  return waitForBoostChild(deps, user, child, task.id, signal);
}

export function boostBranchOf(context: Context, coder: Session): { branch: string | null; base: string | null } {
  if (coder.agent_isolation !== 'worktree') return { branch: null, base: null };
  const worktree = context.store.get<Pick<Project, 'worktree_branch' | 'worktree_base'>>(
    'SELECT worktree_branch,worktree_base FROM projects WHERE id=?',
    coder.project_id,
  );
  return { branch: worktree?.worktree_branch ?? null, base: worktree?.worktree_base ?? null };
}

export function retireBoostReadChild(context: Context, user: User, childId: string): void {
  void context.agents.reclaim(childId)
    .then(() => withResourceLocks(context, [`session:${childId}`], () => setSessionArchived(context, user.id, childId, true)))
    .catch(() => undefined);
}

export async function stopBoostChildren(deps: BoostRunnerDeps, user: User, childIds: Iterable<string>): Promise<void> {
  for (const childId of childIds) {
    const child = deps.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', childId);
    if (child && (deps.tasks.running(child.id).length || deps.context.agents.isBusy(child.id))) {
      await deps.stopChild(user, child).catch(() => undefined);
    }
  }
}

export function postBoostSystemMessage(context: Context, userId: string, sessionId: string, content: string): void {
  const id = randomUUID();
  context.store.run("INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'system',?)", id, sessionId, content);
  context.events.emit(userId, {
    type: 'message',
    sessionId,
    payload: context.store.get('SELECT * FROM messages WHERE id=?', id),
  });
}
