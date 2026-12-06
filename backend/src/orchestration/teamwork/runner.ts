import { randomUUID } from 'node:crypto';
import { withResourceLocks, type Context } from '../../context.js';
import type { Project, Session, User } from '../../models.js';
import { setSessionArchived } from '../../routes/sessions.js';
import { assertChildRoom, availableEngines, createChild, type Placement } from '../children.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { ReportDelivery } from '../reports.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { toolInputs } from '../tools.js';
import type { TeamworkMilestoneRow, TeamworkRunRow } from './store.js';

export interface TeamworkRunnerDeps {
  context: Context;
  tasks: AgentTasks;
  reports: ReportDelivery;
  roster: AgentRoster;
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
}

const phaseTimeoutMs = 45 * 60_000;

export async function ensureMilestoneCoder(
  deps: TeamworkRunnerDeps,
  user: User,
  master: Session,
  main: Project,
  run: TeamworkRunRow,
  milestone: TeamworkMilestoneRow,
): Promise<Session> {
  if (milestone.coder_session_id) {
    const existing = deps.context.store.get<Session>('SELECT * FROM sessions WHERE id=? AND archived_at IS NULL', milestone.coder_session_id);
    if (existing) return existing;
  }
  const name = `tw-m${milestone.seq}-${run.id.slice(0, 6)}-${Date.now().toString(36).slice(-3)}`.slice(0, 32);
  const engines = availableEngines(deps.context, user.id);
  const resolved = deps.roster.resolve(master, toolInputs.start_agent.parse({
    name, profile: 'coder', access: 'write', isolation: 'worktree', prompt: milestone.title, notify: false,
  }), engines);
  assertChildRoom(deps.context, deps.tasks, user, master, { access: 'write', isolation: 'worktree', directory: null });
  let placement: Placement = { project: main, directory: null, isolation: 'shared' };
  if (deps.context.worktrees) {
    const worktree = await deps.context.worktrees.create(main, master, resolved.name, null);
    if (worktree) placement = { project: worktree.project, directory: worktree.directory, isolation: 'worktree' };
    else assertChildRoom(deps.context, deps.tasks, user, master, { access: 'write', isolation: 'shared', directory: null });
  }
  const child = await createChild(deps.context, user, master, { ...resolved, access: 'write' }, placement).catch(async (error: unknown) => {
    if (placement.isolation === 'worktree' && deps.context.worktrees) {
      await deps.context.worktrees.release(placement.project).catch(() => undefined);
      deps.context.store.run('DELETE FROM projects WHERE id=?', placement.project.id);
    }
    throw error;
  });
  deps.context.store.run("UPDATE teamwork_milestones SET coder_session_id=?,updated_at=datetime('now') WHERE id=?", child.id, milestone.id);
  return child;
}

export async function spawnTeamworkReadChild(
  deps: TeamworkRunnerDeps,
  user: User,
  master: Session,
  main: Project,
  name: string,
  profile: string,
  prompt: string,
): Promise<Session> {
  const engines = availableEngines(deps.context, user.id);
  const resolved = deps.roster.resolve(master, toolInputs.start_agent.parse({
    name, profile, access: 'read', isolation: 'shared', ephemeral: true, prompt, notify: false,
  }), engines);
  assertChildRoom(deps.context, deps.tasks, user, master, { access: 'read', isolation: 'shared', directory: null });
  return createChild(deps.context, user, master, { ...resolved, access: 'read' }, { project: main, directory: null, isolation: 'shared' });
}

export async function runTeamworkChildTurn(
  deps: TeamworkRunnerDeps,
  user: User,
  master: Session,
  child: Session,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  const { task } = await deps.dispatch(user, master, child, prompt, 'queue', false);
  const done = await deps.reports.wait([child.id], phaseTimeoutMs, signal);
  if (signal.aborted) throw new Error('已取消');
  if (!done) throw new Error(`子智能体 ${child.agent_name} 执行超时`);
  const current = deps.context.store.get<AgentTask>('SELECT * FROM agent_tasks WHERE id=?', task.id);
  if (!current || current.status !== 'completed') {
    throw new Error(`子智能体 ${child.agent_name} 未正常完成：${current?.report || current?.status || 'unknown'}`);
  }
  return current.report ?? '';
}

export function teamworkBranchOf(context: Context, coder: Session): { branch: string | null; base: string | null } {
  if (coder.agent_isolation !== 'worktree') return { branch: null, base: null };
  const worktree = context.store.get<Pick<Project, 'worktree_branch' | 'worktree_base'>>(
    'SELECT worktree_branch,worktree_base FROM projects WHERE id=?', coder.project_id,
  );
  return { branch: worktree?.worktree_branch ?? null, base: worktree?.worktree_base ?? null };
}

export function retireTeamworkReadChild(context: Context, user: User, childId: string): void {
  void context.agents.reclaim(childId)
    .then(() => withResourceLocks(context, [`session:${childId}`], () => setSessionArchived(context, user.id, childId, true)))
    .catch(() => undefined);
}

export async function stopTeamworkChildren(deps: TeamworkRunnerDeps, user: User, childIds: Iterable<string>): Promise<void> {
  for (const childId of childIds) {
    const child = deps.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', childId);
    if (child && (deps.tasks.running(child.id).length || deps.context.agents.isBusy(child.id))) {
      await deps.stopChild(user, child).catch(() => undefined);
    }
  }
}

export function postTeamworkSystemMessage(context: Context, userId: string, sessionId: string, content: string): void {
  const id = randomUUID();
  context.store.run("INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'system',?)", id, sessionId, content);
  context.events.emit(userId, {
    type: 'message', sessionId, payload: context.store.get('SELECT * FROM messages WHERE id=?', id),
  });
}
