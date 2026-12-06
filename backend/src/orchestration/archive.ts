import { withResourceLocks, type Context } from '../context.js';
import { HttpError, type Session, type User } from '../models.js';
import { setSessionArchived } from '../routes/sessions.js';
import { worktreeView } from './children.js';
import type { MonitorService } from './monitors/service.js';
import type { AgentTasks } from './tasks.js';

const isActive = (status: string) => ['running', 'waiting', 'pausing', 'paused'].includes(status);

export interface ChildArchiveDeps {
  context: Context;
  tasks: AgentTasks;
  monitors: MonitorService;
}

/** Validates that a child conversation is idle, not bound to a running monitor, and has no dirty worktree before archiving. */
export async function archiveChildSession(deps: ChildArchiveDeps, user: User, masterId: string, child: Session): Promise<void> {
  if (deps.tasks.running(child.id).length || isActive(child.status)) {
    throw new HttpError(409, `子智能体 ${child.agent_name} 仍在运行，请等待完成或先停止后再归档`);
  }
  const activeMonitor = deps.monitors.view(masterId).find(monitor => monitor.status === 'running' && monitor.monitorSessionId === child.id);
  if (activeMonitor) {
    throw new HttpError(409, `子智能体 ${child.agent_name} 正在执行后台巡检「${activeMonitor.name}」，请先停止巡检后再归档`);
  }
  if (child.swarm_id) {
    const activeSwarmMember = deps.context.store.get<{ state: string }>(
      `SELECT m.state FROM swarm_members m JOIN swarms s ON s.id=m.swarm_id
       WHERE m.session_id=? AND s.status='running' AND m.state<>'killed' LIMIT 1`,
      child.id,
    );
    if (activeSwarmMember) {
      throw new HttpError(409, `子智能体 ${child.agent_name} 属于进行中的蜂群，请先结束蜂群或终止该成员后再归档`);
    }
  }
  if (deps.tasks.pending(masterId, [child.id]).length) {
    throw new HttpError(409, `子智能体 ${child.agent_name} 仍有未送达的汇报，请等待送达后再归档`);
  }
  if (child.agent_isolation === 'worktree') {
    const worktree = worktreeView(deps.context, child);
    if (worktree && worktree.state !== 'clean') {
      throw new HttpError(409, `子智能体 ${child.agent_name} 仍有待处理的 worktree 分支修改（${worktree.state}），请先 merge_agent 或 discard_agent`);
    }
  }
  await withResourceLocks(deps.context, [`session:${child.id}`], () => setSessionArchived(deps.context, user.id, child.id, true));
}

export async function tryArchiveChildSession(deps: ChildArchiveDeps, user: User, masterId: string, childId: string): Promise<boolean> {
  const fresh = deps.context.store.get<Session>('SELECT * FROM sessions WHERE id=? AND user_id=?', childId, user.id);
  if (!fresh || fresh.archived_at) return false;
  return archiveChildSession(deps, user, masterId, fresh).then(() => true, () => false);
}

/** Automatically archives an ephemeral non-worktree child shortly after its final report is delivered or its runtime settles. */
export async function retireEphemeralChild(deps: ChildArchiveDeps, user: User, masterId: string, childId: string): Promise<void> {
  const child = deps.context.store.get<Session>('SELECT * FROM sessions WHERE id=? AND user_id=?', childId, user.id);
  if (!child || child.archived_at || child.agent_ephemeral !== 1 || child.agent_isolation === 'worktree') return;
  await new Promise<void>(resolve => setTimeout(resolve, 400).unref());
  await tryArchiveChildSession(deps, user, masterId, childId);
}

/** Archives every settled, idle non-archived child of a master (skips running children, active monitors and dirty worktrees). */
export async function archiveCompletedChildren(deps: ChildArchiveDeps, user: User, masterId: string): Promise<string[]> {
  const archived: string[] = [];
  for (const child of deps.tasks.children(masterId)) {
    if (child.archived_at || child.discussion_id) continue;
    if (await tryArchiveChildSession(deps, user, masterId, child.id)) {
      archived.push(child.agent_name ?? child.id);
    }
  }
  return archived;
}
