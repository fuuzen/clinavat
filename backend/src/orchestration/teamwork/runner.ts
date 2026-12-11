import { randomUUID } from 'node:crypto';
import { projectFor, withResourceLocks, type Context } from '../../context.js';
import type { Project, Session, User } from '../../models.js';
import { setSessionArchived } from '../../routes/sessions.js';
import { boostChecksFailedPrompt } from '../boost/prompts.js';
import { assertChildRoom, availableEngines, createChild, type Placement } from '../children.js';
import {
  childActivityState, latestAssistantMessage, waitForChildActivity, waitForLiveChildIdle,
} from '../child-wait.js';
import { orchestrationConstants } from '../limits.js';
import type { AgentRoster } from '../profiles/roster.js';
import { interimBackgroundReportNote, type ReportDelivery } from '../reports.js';
import { runDeliveryChecks } from '../review/checks.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { toolInputs } from '../tools.js';
import { teamworkMilestonePrompt, teamworkResumeMilestonePrompt } from './prompts.js';
import type { MilestoneAuditReport, TeamworkMilestoneRow, TeamworkRunRow } from './store.js';

export interface TeamworkRunnerDeps {
  context: Context;
  tasks: AgentTasks;
  reports: ReportDelivery;
  roster: AgentRoster;
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
}

const teamworkRetryHint = '可点击「断点继续」恢复';
const maxCheckRetries = 2;

export async function ensureMilestoneCoder(
  deps: TeamworkRunnerDeps,
  user: User,
  master: Session,
  main: Project,
  run: TeamworkRunRow,
  milestone: TeamworkMilestoneRow,
): Promise<{ coder: Session; reused: boolean }> {
  if (milestone.coder_session_id) {
    const existing = deps.context.store.get<Session>('SELECT * FROM sessions WHERE id=? AND archived_at IS NULL', milestone.coder_session_id);
    if (existing) return { coder: existing, reused: true };
  }
  const name = `tw-m${milestone.seq}-${run.id.slice(0, 6)}-${randomUUID().slice(0, 4)}`.slice(0, 32);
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
  return { coder: child, reused: false };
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
  return waitForChildActivity(deps, {
    user,
    child,
    taskId: task.id,
    signal,
    hardTimeoutMs: orchestrationConstants.teamworkHardTimeoutMs,
    inactivityTimeoutMs: orchestrationConstants.childInactivityTimeoutMs,
    retryHint: teamworkRetryHint,
  });
}

function latestFailedAuditTimestamp(context: Context, previousAudit: MilestoneAuditReport | null): string | null {
  if (!previousAudit || previousAudit.passed) return null;
  const ids = previousAudit.entries.map(entry => entry.sessionId).filter((id): id is string => !!id);
  if (!ids.length) return '';
  const placeholders = ids.map(() => '?').join(',');
  const taskFinished = context.store.get<{ latest: string | null }>(
    `SELECT MAX(COALESCE(finished_at, created_at)) AS latest FROM agent_tasks WHERE child_session_id IN (${placeholders})`,
    ...ids,
  )?.latest;
  if (taskFinished) return taskFinished;
  const sessionCreated = context.store.get<{ latest: string | null }>(
    `SELECT MAX(created_at) AS latest FROM sessions WHERE id IN (${placeholders})`,
    ...ids,
  )?.latest;
  return sessionCreated ?? '';
}

function canReuseCompletedCoderTask(
  context: Context,
  coder: Session,
  task: AgentTask | undefined,
  previousAudit: MilestoneAuditReport | null,
): task is AgentTask {
  if (!task || task.status !== 'completed') return false;
  if (task.report?.includes(interimBackgroundReportNote)) return false;
  if (coder.status === 'error' || coder.status === 'interrupted') return false;
  const latestTurn = context.turns.latest(coder.id);
  if (latestTurn && latestTurn.status !== 'completed') return false;
  const failedAuditAt = latestFailedAuditTimestamp(context, previousAudit);
  if (failedAuditAt !== null) {
    // Only reuse a completed coder task if it actually started after the failed audit finished.
    if (!failedAuditAt || !task.finished_at || task.created_at <= failedAuditAt) return false;
  }
  const newerUserMsg = context.store.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM messages WHERE session_id=? AND role='user' AND created_at > ?",
    task.child_session_id, task.finished_at ?? task.created_at,
  )?.count ?? 0;
  return newerUserMsg === 0;
}

/**
 * Executes or resumes one milestone coder turn with three-state checkpoint recovery:
 * 1) attach if the coder is still actively running (turn or background command),
 * 2) reuse an unambiguously completed post-audit task without re-running coding,
 * 3) send a concise continuation/rework prompt to an existing coder (never re-dumping the full initial prompt), or
 * 4) send the full milestone prompt to a fresh coder.
 */
export async function resolveMilestoneCoderTurn(
  deps: TeamworkRunnerDeps,
  options: {
    user: User;
    master: Session;
    run: TeamworkRunRow;
    milestone: TeamworkMilestoneRow;
    coder: Session;
    resumingRound: boolean;
    round: number;
    maxRounds: number;
    priorSummaries: string[];
    previousAudit: MilestoneAuditReport | null;
    reworkFeedback?: string;
    guidance?: string;
    signal: AbortSignal;
    onDetail: (detail: string) => void;
  },
): Promise<string> {
  const {
    user, master, run, milestone, coder, resumingRound, round, maxRounds,
    priorSummaries, previousAudit, reworkFeedback, guidance, signal, onDetail,
  } = options;

  if (resumingRound) {
    const liveTask = deps.tasks.running(coder.id)[0];
    const activity = childActivityState(deps.context, coder.id);
    if (liveTask && activity.live) {
      onDetail(`M${milestone.seq} 第 ${round}/${maxRounds} 轮：接入仍在运行的 ${coder.agent_name} 继续等待完成…`);
      return waitForChildActivity(deps, {
        user, child: coder, taskId: liveTask.id, signal,
        hardTimeoutMs: orchestrationConstants.teamworkHardTimeoutMs,
        inactivityTimeoutMs: orchestrationConstants.childInactivityTimeoutMs,
        retryHint: teamworkRetryHint,
      });
    }
    if (activity.live) {
      onDetail(`M${milestone.seq} 第 ${round}/${maxRounds} 轮：接入仍在运行的 ${coder.agent_name} 等待后台任务结束…`);
      const report = await waitForLiveChildIdle(deps, {
        user, child: coder, signal,
        hardTimeoutMs: orchestrationConstants.teamworkHardTimeoutMs,
        inactivityTimeoutMs: orchestrationConstants.childInactivityTimeoutMs,
        retryHint: teamworkRetryHint,
      });
      await deps.reports.settle(coder, report);
      return report;
    }
    const latestTask = deps.tasks.latest(coder.id);
    if (!guidance && canReuseCompletedCoderTask(deps.context, coder, latestTask, previousAudit)) {
      onDetail(`M${milestone.seq} 第 ${round}/${maxRounds} 轮：复用 ${coder.agent_name} 已完成的实施结果，进入检查与审计…`);
      return latestTask.report?.trim() || latestAssistantMessage(deps.context, coder.id);
    }
    if (liveTask) {
      await deps.stopChild(user, coder).catch(() => undefined);
    }
  }

  const hasHistory = !!deps.tasks.latest(coder.id)
    || !!deps.context.store.get('SELECT 1 FROM messages WHERE session_id=? LIMIT 1', coder.id);
  const prompt = hasHistory
    ? teamworkResumeMilestonePrompt(milestone, round, reworkFeedback, resumingRound, guidance)
    : teamworkMilestonePrompt(run, milestone, priorSummaries, reworkFeedback, guidance);
  if (hasHistory) {
    onDetail(
      !resumingRound && reworkFeedback
        ? `M${milestone.seq} 第 ${round}/${maxRounds} 轮：根据三方审计发现交回 ${coder.agent_name} 返工…`
        : `M${milestone.seq} 第 ${round}/${maxRounds} 轮：从断点续接 ${coder.agent_name}（保留已有进度，不重跑已完成步骤）…`,
    );
  }
  return runTeamworkChildTurn(deps, user, master, coder, prompt, signal);
}

/** Runs milestone delivery checks, returning failures to the coder up to `maxCheckRetries` times. */
export async function runMilestoneChecksWithFix(
  deps: TeamworkRunnerDeps,
  options: {
    user: User;
    master: Session;
    coder: Session;
    checksCommand: string | null;
    signal: AbortSignal;
    onReport: (report: string) => void;
  },
): Promise<string | undefined> {
  const { user, master, coder, checksCommand, signal, onReport } = options;
  if (!checksCommand) return undefined;
  const coderProject = projectFor(deps.context, coder.project_id, user.id);
  for (let attempt = 0; attempt <= maxCheckRetries; attempt++) {
    const outcome = await runDeliveryChecks(deps.context, coderProject, checksCommand, signal);
    if (signal.aborted) return undefined;
    if (outcome.ok) return `Passed \`${checksCommand}\` in ${outcome.seconds}s.`;
    if (attempt >= maxCheckRetries) return `Failed \`${checksCommand}\` (exit ${outcome.exitCode}):\n${outcome.output.slice(-2000)}`;
    onReport(await runTeamworkChildTurn(deps, user, master, coder, boostChecksFailedPrompt(checksCommand, outcome), signal));
  }
  return undefined;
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
