import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '../context.js';
import type { Session, User } from '../models.js';
import { orchestrationConstants } from './limits.js';
import type { ReportDelivery } from './reports.js';
import type { AgentTask, AgentTasks } from './tasks.js';

export interface ChildWaitDeps {
  context: Context;
  tasks: AgentTasks;
  reports: ReportDelivery;
  stopChild(user: User, child: Session): Promise<void>;
}

export interface ChildWaitOptions {
  user: User;
  child: Session;
  taskId: string;
  signal: AbortSignal;
  hardTimeoutMs: number;
  inactivityTimeoutMs?: number;
  retryHint?: string;
}

export interface ChildActivitySnapshot {
  fingerprint: string;
  waitingForExternal: boolean;
  live: boolean;
  resident: boolean;
}

/** Captures a child's live activity fingerprint so active tool/text/background work renews timeout deadlines. */
export function childActivityState(context: Context, childId: string): ChildActivitySnapshot {
  const runtime = context.agents.view(childId);
  const turn = context.turns.latest(childId);
  let totalTextLen = 0;
  let totalOutputLen = 0;
  let statusHash = '';
  for (const item of turn?.items ?? []) {
    totalTextLen += item.text?.length ?? 0;
    totalOutputLen += item.tool?.output?.length ?? 0;
    if (item.tool?.status) statusHash += item.tool.status[0];
  }
  const lastItem = turn?.items.at(-1);
  const taskDigest = runtime.tasks.map(task => `${task.id}:${task.status ?? ''}`).join(',');
  const fingerprint = [
    turn?.id ?? 'none',
    turn?.status ?? 'idle',
    turn?.items.length ?? 0,
    lastItem?.id ?? 'none',
    totalTextLen,
    totalOutputLen,
    statusHash,
    runtime.tasks.length,
    taskDigest,
    runtime.queue.length,
    runtime.switching ? `sw:${runtime.switching.attempt}` : '',
  ].join('|');
  const pendingApproval = !!context.store.get(
    "SELECT 1 FROM approvals WHERE session_id=? AND status='pending' LIMIT 1",
    childId,
  );
  const pendingQuestion = context.agents.questions.list(childId).length > 0;
  const activeBackground = runtime.resident && (runtime.tasks.length > 0 || context.agents.hasBackgroundWork(childId));
  const finishingTurn = (turn?.status === 'running' || turn?.status === 'pausing' || turn?.status === 'paused')
    && context.agents.isBusy(childId);
  const waitingForExternal = turn?.status === 'paused' || !!runtime.switching || pendingApproval || pendingQuestion || activeBackground;
  const live = runtime.turnActive || activeBackground || !!runtime.switching || runtime.queue.length > 0 || finishingTurn;
  return { fingerprint, waitingForExternal, live, resident: runtime.resident };
}

export function latestAssistantMessage(context: Context, sessionId: string): string {
  return context.store.get<{ content: string }>(
    "SELECT content FROM messages WHERE session_id=? AND role='assistant' AND trim(content)<>'' ORDER BY rowid DESC LIMIT 1",
    sessionId,
  )?.content ?? '';
}

function formatTimeoutReason(hardRemaining: number, hardTimeoutMs: number, inactivityTimeoutMs: number): string {
  return hardRemaining <= 0
    ? `超过单阶段最长运行上限（${Math.max(1, Math.round(hardTimeoutMs / 3_600_000))} 小时）`
    : `连续 ${Math.max(1, Math.round(inactivityTimeoutMs / 60_000))} 分钟无新活动进展`;
}

/**
 * Waits for a dispatched child task with activity-based timeout renewal: active tool/text/reasoning progress,
 * live CLI background tasks, or pending user interaction extend the deadline up to `hardTimeoutMs`.
 */
export async function waitForChildActivity(deps: ChildWaitDeps, options: ChildWaitOptions): Promise<string> {
  const { user, child, taskId, signal, hardTimeoutMs } = options;
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? orchestrationConstants.childInactivityTimeoutMs;
  const sliceMs = orchestrationConstants.childActivityCheckSliceMs;
  const retrySuffix = options.retryHint ? `，${options.retryHint}` : '';
  const startedAt = Date.now();
  let lastActiveAt = startedAt;
  let lastFingerprint = childActivityState(deps.context, child.id).fingerprint;

  while (true) {
    if (signal.aborted) throw new Error('已取消');
    const now = Date.now();
    const hardRemaining = startedAt + hardTimeoutMs - now;
    const idleRemaining = lastActiveAt + inactivityTimeoutMs - now;
    if (hardRemaining <= 0 || idleRemaining <= 0) {
      await deps.stopChild(user, child).catch(() => undefined);
      const reason = formatTimeoutReason(hardRemaining, hardTimeoutMs, inactivityTimeoutMs);
      throw new Error(`子智能体 ${child.agent_name} 执行超时（${reason}）${retrySuffix}`);
    }
    const slice = Math.min(sliceMs, hardRemaining, idleRemaining);
    const done = await deps.reports.wait([child.id], slice, signal);
    if (signal.aborted) throw new Error('已取消');
    if (done) break;

    const state = childActivityState(deps.context, child.id);
    if (state.waitingForExternal || state.fingerprint !== lastFingerprint) {
      lastFingerprint = state.fingerprint;
      lastActiveAt = Date.now();
    }
  }

  const latest = deps.tasks.latest(child.id);
  const current = latest?.id === taskId
    ? latest
    : deps.context.store.get<AgentTask>('SELECT * FROM agent_tasks WHERE id=?', taskId);
  if (!current || current.status !== 'completed') {
    throw new Error(`子智能体 ${child.agent_name} 未正常完成（${current?.status || 'unknown'}）：${current?.report || ''}`);
  }
  return current.report?.trim() || latestAssistantMessage(deps.context, child.id);
}

/**
 * Attaches to a child that is still actively running (e.g. an autonomous background turn after a prior task settled)
 * and waits until its turns and background work settle cleanly, verifying non-error completion before returning.
 */
export async function waitForLiveChildIdle(
  deps: ChildWaitDeps,
  options: Omit<ChildWaitOptions, 'taskId'>,
): Promise<string> {
  const { user, child, signal, hardTimeoutMs } = options;
  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? orchestrationConstants.childInactivityTimeoutMs;
  const retrySuffix = options.retryHint ? `，${options.retryHint}` : '';
  const startedAt = Date.now();
  let lastActiveAt = startedAt;
  let lastFingerprint = childActivityState(deps.context, child.id).fingerprint;

  while (true) {
    if (signal.aborted) throw new Error('已取消');
    const state = childActivityState(deps.context, child.id);
    if (!state.live) {
      if (state.resident) {
        // Give the CLI a brief grace window to start its autonomous wrap-up turn after background commands exit.
        await delay(orchestrationConstants.deferredIdleGraceMs, undefined, { signal }).catch(() => undefined);
        if (signal.aborted) throw new Error('已取消');
        if (childActivityState(deps.context, child.id).live) continue;
      }
      break;
    }
    if (state.waitingForExternal || state.fingerprint !== lastFingerprint) {
      lastFingerprint = state.fingerprint;
      lastActiveAt = Date.now();
    }
    const now = Date.now();
    const hardRemaining = startedAt + hardTimeoutMs - now;
    const idleRemaining = lastActiveAt + inactivityTimeoutMs - now;
    if (hardRemaining <= 0 || idleRemaining <= 0) {
      await deps.stopChild(user, child).catch(() => undefined);
      const reason = formatTimeoutReason(hardRemaining, hardTimeoutMs, inactivityTimeoutMs);
      throw new Error(`子智能体 ${child.agent_name} 执行超时（${reason}）${retrySuffix}`);
    }
    await delay(Math.min(5_000, hardRemaining, idleRemaining), undefined, { signal }).catch(() => undefined);
  }
  if (signal.aborted) throw new Error('已取消');

  const session = deps.context.store.get<Pick<Session, 'status'>>('SELECT status FROM sessions WHERE id=?', child.id);
  const latestTurn = deps.context.turns.latest(child.id);
  const badStatus = !session
    ? 'deleted'
    : (session.status === 'error' || session.status === 'interrupted')
      ? session.status
      : (latestTurn && latestTurn.status !== 'completed')
        ? latestTurn.status
        : null;
  if (badStatus) {
    throw new Error(`子智能体 ${child.agent_name} 未正常完成（${badStatus}）${retrySuffix}`);
  }
  return latestAssistantMessage(deps.context, child.id);
}
