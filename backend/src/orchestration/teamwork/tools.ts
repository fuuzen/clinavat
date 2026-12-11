import { orchestrationModeOf } from '../../agent/orchestration-tools.js';
import type { Context } from '../../context.js';
import { HttpError, type Session, type User } from '../../models.js';
import { messageInput, sendSessionMessage } from '../../routes/session-messages.js';
import { orchestrationConstants } from '../limits.js';
import { postTeamworkSystemMessage } from './runner.js';
import {
  getTeamworkRow, latestTeamworkRow, listTeamworkMilestones, toTeamworkView,
  type MilestoneAuditEntry, type TeamworkMilestoneView, type TeamworkRunRow,
} from './store.js';

export type TeamworkIncludeSection = 'spec' | 'interview' | 'scope' | 'audit';

export interface TeamworkReadInput {
  run: string;
  milestone?: number;
  include?: TeamworkIncludeSection[];
  charOffset: number;
  maxChars: number;
}

export interface TeamworkManageInput {
  action: 'start' | 'pause' | 'resume' | 'stop' | 'revise_plan';
  run?: string;
  objective?: string;
  skipInterview?: boolean;
  guidance?: string;
  feedback?: string;
  reason?: string;
}

const preview = (text: string, limit: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
};

function paginateText(text: string, charOffset: number, maxChars: number) {
  const start = Math.min(charOffset, text.length);
  const slice = text.slice(start, start + maxChars);
  const end = start + slice.length;
  return {
    text: slice,
    totalChars: text.length,
    charOffset: start,
    truncated: end < text.length,
    ...(end < text.length ? { nextOffset: end } : {}),
  };
}

function clipList(items: string[], budget: number): { items: string[]; omitted: number } {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (used + item.length > budget && kept.length > 0) {
      return { items: kept, omitted: items.length - i };
    }
    const piece = item.length > budget ? `${item.slice(0, Math.max(80, budget - 16))}…` : item;
    kept.push(piece);
    used += piece.length;
  }
  return { items: kept, omitted: 0 };
}

function agentNameOf(context: Context, sessionId: string | null): string | null {
  if (!sessionId) return null;
  return context.store.get<Pick<Session, 'agent_name'>>('SELECT agent_name FROM sessions WHERE id=?', sessionId)?.agent_name ?? null;
}

export function resolveTeamworkRunRow(context: Context, masterId: string, ref?: string): TeamworkRunRow {
  const row = !ref || ref === 'latest'
    ? latestTeamworkRow(context, masterId)
    : getTeamworkRow(context, ref);
  if (!row || row.master_session_id !== masterId) {
    throw new HttpError(404, ref && ref !== 'latest' ? `未找到 /teamwork 任务：${ref}` : '当前对话尚无 /teamwork 任务');
  }
  return row;
}

function compactAuditEntry(context: Context, entry: MilestoneAuditEntry, budget: number) {
  const sectionBudget = Math.max(200, Math.floor(budget / 3));
  const blockers = clipList(entry.blockers, sectionBudget);
  const highs = clipList(entry.highs, sectionBudget);
  const mediums = clipList(entry.mediums, Math.max(140, Math.floor(budget / 5)));
  const omitted = blockers.omitted + highs.omitted + mediums.omitted;
  return {
    role: entry.role,
    agent: agentNameOf(context, entry.sessionId),
    sessionId: entry.sessionId,
    verdict: entry.verdict,
    summary: preview(entry.summary, 300),
    blockers: blockers.items,
    highs: highs.items,
    mediums: mediums.items,
    ...(omitted > 0 ? { omittedFindings: omitted } : {}),
  };
}

function selectAuditMilestone(milestones: TeamworkMilestoneView[], seq: number | undefined, currentSeq: number | null): TeamworkMilestoneView | undefined {
  if (seq !== undefined) return milestones.find(item => item.seq === seq);
  return milestones.find(item => item.status === 'failed')
    ?? (currentSeq ? milestones.find(item => item.seq === currentSeq) : undefined)
    ?? [...milestones].reverse().find(item => !!item.auditReport)
    ?? milestones[0];
}

export function readTeamworkForAgent(
  context: Context,
  masterId: string,
  input: TeamworkReadInput,
  autoResumesUsed: (runId: string, milestoneId: string) => number,
): Record<string, unknown> {
  if (input.run === 'list') {
    const rows = context.store.all<TeamworkRunRow>(
      'SELECT * FROM teamwork_runs WHERE master_session_id=? ORDER BY rowid DESC LIMIT 10',
      masterId,
    );
    return {
      runs: rows.map(row => {
        const milestones = listTeamworkMilestones(context, row.id);
        return {
          id: row.id,
          status: row.status,
          objectivePreview: preview(row.objective, 120),
          currentMilestoneSeq: row.current_milestone_seq,
          milestoneCount: milestones.length,
          passedCount: milestones.filter(m => m.status === 'passed').length,
          createdAt: row.created_at,
          finishedAt: row.finished_at,
        };
      }),
    };
  }

  const row = resolveTeamworkRunRow(context, masterId, input.run);
  const view = toTeamworkView(context, row);
  const include = new Set<TeamworkIncludeSection>(input.include ?? []);

  const milestoneRows = view.milestones.map(m => {
    const blockers = m.auditReport ? m.auditReport.entries.reduce((sum, e) => sum + e.blockers.length, 0) : 0;
    const highs = m.auditReport ? m.auditReport.entries.reduce((sum, e) => sum + e.highs.length, 0) : 0;
    const used = autoResumesUsed(row.id, m.id);
    return {
      seq: m.seq,
      title: m.title,
      status: m.status,
      auditRound: m.auditRound,
      maxAuditRounds: m.maxAuditRounds,
      autoResumesRemaining: Math.max(0, orchestrationConstants.maxTeamworkAutoResumesPerMilestone - used),
      coderAgent: agentNameOf(context, m.coderSessionId),
      coderBranch: m.coderBranch,
      coderWorktreeState: m.coderWorktreeState,
      auditPassed: m.auditReport ? m.auditReport.passed : null,
      auditBlockers: blockers,
      auditHighs: highs,
      summaryPreview: m.summary ? preview(m.summary, 160) : null,
    };
  });

  const result: Record<string, unknown> = {
    id: view.id,
    status: view.status,
    skipInterview: view.skipInterview,
    objectivePreview: preview(view.objective, 200),
    currentMilestoneSeq: view.currentMilestoneSeq,
    specChars: view.specMarkdown?.length ?? 0,
    interviewQuestionCount: view.interviewQuestions.length,
    summary: view.summary ? preview(view.summary, 300) : null,
    detail: view.detail ? preview(view.detail, 300) : null,
    milestones: milestoneRows,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    finishedAt: view.finishedAt,
  };

  if (include.size === 0) {
    result.hint = 'Compact overview. Pass milestone=<seq> with include=["scope","audit"] or include=["spec"|"interview"] (with charOffset/maxChars) to inspect details on demand, or read_agent(agent=...) for full child replies.';
    return result;
  }

  if (include.has('spec')) {
    result.spec = view.specMarkdown
      ? paginateText(view.specMarkdown, input.charOffset, input.maxChars)
      : null;
  }

  if (include.has('interview')) {
    const qaBudget = Math.max(300, Math.floor(input.maxChars / Math.max(1, view.interviewQuestions.length)));
    result.interview = {
      questions: view.interviewQuestions.map(q => ({
        id: q.id,
        question: preview(q.question, Math.min(300, qaBudget)),
        ...(q.hint ? { hint: preview(q.hint, 160) } : {}),
        ...(q.defaultAnswer ? { defaultAnswer: preview(q.defaultAnswer, 160) } : {}),
        answer: view.interviewAnswers[q.id] ? preview(view.interviewAnswers[q.id]!, Math.min(400, qaBudget)) : null,
      })),
    };
  }

  if (include.has('scope')) {
    const targets = input.milestone !== undefined
      ? view.milestones.filter(m => m.seq === input.milestone)
      : view.milestones;
    const perItemBudget = Math.max(300, Math.floor(input.maxChars / Math.max(1, targets.length)));
    const scopeBudget = Math.max(160, Math.floor(perItemBudget * 0.55));
    const acceptanceBudget = Math.max(120, Math.floor(perItemBudget * 0.45));
    result.scope = targets.map(m => ({
      seq: m.seq,
      title: m.title,
      status: m.status,
      scope: m.scope.length <= scopeBudget ? m.scope : `${m.scope.slice(0, scopeBudget - 1)}… (truncated, use milestone=${m.seq} with larger maxChars)`,
      acceptance: m.acceptance.length <= acceptanceBudget ? m.acceptance : `${m.acceptance.slice(0, acceptanceBudget - 1)}…`,
      checks: m.checks,
      summary: m.summary,
    }));
  }

  if (include.has('audit')) {
    const target = selectAuditMilestone(view.milestones, input.milestone, view.currentMilestoneSeq);
    if (!target) {
      result.audit = null;
    } else if (!target.auditReport) {
      result.audit = { seq: target.seq, title: target.title, status: target.status, auditReport: null };
    } else {
      const perEntryBudget = Math.max(320, Math.floor(input.maxChars / Math.max(1, target.auditReport.entries.length)));
      result.audit = {
        seq: target.seq,
        title: target.title,
        status: target.status,
        auditRound: target.auditRound,
        maxAuditRounds: target.maxAuditRounds,
        coderAgent: agentNameOf(context, target.coderSessionId),
        coderBranch: target.coderBranch,
        auditReport: {
          round: target.auditReport.round,
          passed: target.auditReport.passed,
          entries: target.auditReport.entries.map(entry => compactAuditEntry(context, entry, perEntryBudget)),
        },
      };
    }
  }

  return result;
}

/**
 * Posts the human-readable milestone/run outcome and, when the master session runs in Hybrid/Super mode,
 * wakes the master agent with a compact `<clinavat_workflow_report>` so it can inspect and act autonomously.
 */
export async function deliverTeamworkOutcome(
  context: Context,
  user: User,
  masterId: string,
  displayMessage: string,
  workflowReport: string,
): Promise<void> {
  const master = context.store.get<Session>('SELECT * FROM sessions WHERE id=? AND user_id=?', masterId, user.id);
  if (!master || orchestrationModeOf(master) === 'off' || master.archived_at) {
    postTeamworkSystemMessage(context, user.id, masterId, displayMessage);
    return;
  }
  try {
    await sendSessionMessage(
      context,
      user,
      master.id,
      messageInput.parse({ content: displayMessage, mode: 'queue' }),
      { source: 'report', prompt: () => workflowReport },
    );
  } catch {
    postTeamworkSystemMessage(context, user.id, masterId, displayMessage);
  }
}

export interface TeamworkManageHost {
  start(user: User, master: Session, input: { objective: string; skipInterview?: boolean; recordUserMessage?: boolean }): Promise<import('./store.js').TeamworkRunView>;
  pause(user: User, masterId: string, runId: string, reason?: string): Promise<import('./store.js').TeamworkRunView>;
  resume(user: User, masterId: string, runId: string, options?: { guidance?: string; byOrchestrator?: boolean }): Promise<import('./store.js').TeamworkRunView>;
  stop(user: User, masterId: string, runId: string, reason?: string): Promise<import('./store.js').TeamworkRunView>;
  reviewPlan(user: User, masterId: string, runId: string, input: { action: 'approve' | 'revise'; feedback?: string; specMarkdown?: string }): Promise<import('./store.js').TeamworkRunView>;
}

export async function manageTeamworkForAgent(
  context: Context,
  host: TeamworkManageHost,
  user: User,
  master: Session,
  input: TeamworkManageInput,
  planning: boolean,
): Promise<Record<string, unknown>> {
  if (input.action === 'start') {
    if (planning) throw new HttpError(409, 'Plan 模式下不能启动 /teamwork 任务');
    const objective = input.objective?.trim();
    if (!objective) throw new HttpError(400, '启动 /teamwork 时必须提供 objective');
    const started = await host.start(user, master, {
      objective,
      skipInterview: input.skipInterview,
      recordUserMessage: false,
    });
    return {
      runId: started.id,
      status: started.status,
      skipInterview: started.skipInterview,
      note: started.skipInterview
        ? 'Hub is drafting the specification and milestones. Human approval in the Teamwork panel is still required before execution starts.'
        : 'Hub is generating scoping interview questions for the user to answer in the Teamwork panel (human gate).',
    };
  }

  const row = resolveTeamworkRunRow(context, master.id, input.run);
  if (input.action === 'pause') {
    const paused = await host.pause(user, master.id, row.id, input.reason);
    return { runId: paused.id, status: paused.status, currentMilestoneSeq: paused.currentMilestoneSeq, detail: paused.detail };
  }
  if (input.action === 'stop') {
    const stopped = await host.stop(user, master.id, row.id, input.reason?.trim() || '已由编排器停止 /teamwork 任务');
    return { runId: stopped.id, status: stopped.status, detail: stopped.detail };
  }
  if (input.action === 'revise_plan') {
    if (planning) throw new HttpError(409, 'Plan 模式下不能修订 /teamwork 规划');
    const revised = await host.reviewPlan(user, master.id, row.id, { action: 'revise', feedback: input.feedback });
    return {
      runId: revised.id,
      status: revised.status,
      note: 'Hub is revising the specification and milestones. The user still reviews and approves the updated plan in the Teamwork panel.',
    };
  }

  if (planning) throw new HttpError(409, 'Plan 模式下不能恢复 /teamwork 任务');
  const resumed = await host.resume(user, master.id, row.id, { guidance: input.guidance, byOrchestrator: true });
  return {
    runId: resumed.id,
    status: resumed.status,
    currentMilestoneSeq: resumed.currentMilestoneSeq,
    note: 'Hub resumed /teamwork asynchronously. A compact <clinavat_workflow_report> will arrive if it completes, pauses on audit/merge issues, or encounters an error.',
  };
}
