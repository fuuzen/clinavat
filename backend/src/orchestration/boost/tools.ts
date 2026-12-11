import { orchestrationModeOf } from '../../agent/orchestration-tools.js';
import type { Context } from '../../context.js';
import { HttpError, type Session, type User } from '../../models.js';
import { messageInput, sendSessionMessage } from '../../routes/session-messages.js';
import { orchestrationConstants } from '../limits.js';
import type { AgentTasks } from '../tasks.js';
import { formatAuditRework } from '../teamwork/prompts.js';
import {
  activeTeamworkStatuses, getTeamworkRow, latestTeamworkRow, listTeamworkMilestones,
  parseAuditReport, toTeamworkView,
} from '../teamwork/store.js';
import type { TeamworkService } from '../teamwork/service.js';
import { parseBoostVerdict, type BoostVerdict } from './prompts.js';
import {
  boostBranchOf, findBoostRoundReviewer, getBoostChildSession, latestCompletedChildReport, postBoostSystemMessage,
} from './runner.js';
import {
  getBoostRow, latestBoostRow, parseBoostEvents, resolveBoostPhase, toBoostView, type BoostRunRow,
} from './store.js';

export type BoostIncludeSection = 'problem' | 'events' | 'verdicts' | 'children';

export interface BoostReadInput {
  run: string;
  include?: BoostIncludeSection[];
  round?: number;
  eventsLimit: number;
  eventsOffset: number;
  charOffset: number;
  maxChars: number;
}

export interface BoostFromTeamworkInput {
  run?: string;
  milestone?: number;
  pauseTeamwork: boolean;
  includeAuditFindings: boolean;
}

export interface BoostManageInput {
  action: 'start' | 'resume' | 'stop';
  run?: string;
  problem?: string;
  maxRounds?: number;
  extraRounds?: number;
  guidance?: string;
  fromTeamwork?: BoostFromTeamworkInput;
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

function compactVerdict(role: 'verifier' | 'challenger', child: Session | undefined, report: string, completed: boolean, budget: number) {
  if (!child) return null;
  if (!completed) {
    return { role, agent: child.agent_name, sessionId: child.id, status: child.status, completed: false };
  }
  const parsed: BoostVerdict = parseBoostVerdict(report);
  const sectionBudget = Math.max(240, Math.floor(budget / 3));
  const blockers = clipList(parsed.blockers, sectionBudget);
  const highs = clipList(parsed.highs, sectionBudget);
  const mediums = clipList(parsed.mediums, Math.max(180, Math.floor(budget / 5)));
  const lows = clipList(parsed.lows, Math.max(120, Math.floor(budget / 6)));
  return {
    role,
    agent: child.agent_name,
    sessionId: child.id,
    completed: true,
    verdict: parsed.verdict,
    parsed: parsed.parsed,
    summary: preview(parsed.summary, 320),
    blockers: blockers.items,
    highs: highs.items,
    mediums: mediums.items,
    lows: lows.items,
    ...(blockers.omitted + highs.omitted + mediums.omitted + lows.omitted > 0
      ? { omittedFindings: blockers.omitted + highs.omitted + mediums.omitted + lows.omitted }
      : {}),
  };
}

export function resolveBoostRunRow(context: Context, masterId: string, ref?: string): BoostRunRow {
  const row = !ref || ref === 'latest'
    ? latestBoostRow(context, masterId)
    : getBoostRow(context, ref);
  if (!row || row.master_session_id !== masterId) {
    throw new HttpError(404, ref && ref !== 'latest' ? `未找到 /boost 攻关记录：${ref}` : '当前对话尚无 /boost 攻关记录');
  }
  return row;
}

export function readBoostForAgent(context: Context, tasks: AgentTasks, masterId: string, input: BoostReadInput): Record<string, unknown> {
  if (input.run === 'list') {
    const rows = context.store.all<BoostRunRow>(
      'SELECT * FROM boost_runs WHERE master_session_id=? ORDER BY rowid DESC LIMIT 10',
      masterId,
    );
    return {
      runs: rows.map(row => ({
        id: row.id,
        status: row.status,
        phase: resolveBoostPhase(context, row),
        round: row.round,
        maxRounds: row.max_rounds,
        problemPreview: preview(row.problem, 120),
        summary: row.summary ? preview(row.summary, 160) : null,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
      })),
    };
  }

  const row = resolveBoostRunRow(context, masterId, input.run);
  const view = toBoostView(context, row);
  const include = new Set<BoostIncludeSection>(input.include ?? []);
  const coder = getBoostChildSession(context, row.coder_session_id);
  const allEvents = parseBoostEvents(row.events);

  const result: Record<string, unknown> = {
    id: row.id,
    status: row.status,
    phase: view.phase,
    round: row.round,
    maxRounds: row.max_rounds,
    canAddRounds: Math.max(0, orchestrationConstants.maxBoostTotalRounds - row.max_rounds),
    problemPreview: preview(row.problem, 200),
    problemChars: row.problem.length,
    summary: row.summary ? preview(row.summary, 300) : null,
    detail: row.detail ? preview(row.detail, 300) : null,
    coder: coder ? {
      agent: coder.agent_name,
      sessionId: coder.id,
      status: coder.status,
      branch: view.coderBranch,
      worktreeState: view.coderWorktreeState,
    } : null,
    eventsTotal: allEvents.length,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };

  if (include.size === 0) {
    result.hint = 'Compact overview. Pass include=["verdicts"|"events"|"children"|"problem"] (with optional round, eventsLimit, charOffset, maxChars) to inspect specific details on demand, or read_agent(agent=...) for full child replies.';
    return result;
  }

  if (include.has('problem')) {
    result.problem = paginateText(row.problem, input.charOffset, input.maxChars);
  }

  if (include.has('events')) {
    const filtered = input.round !== undefined ? allEvents.filter(e => e.round === input.round) : allEvents;
    const reversed = [...filtered].reverse();
    const slice = reversed.slice(input.eventsOffset, input.eventsOffset + input.eventsLimit);
    const items: typeof slice = [];
    let used = 0;
    for (const ev of slice) {
      const msg = ev.message.length > 400 ? `${ev.message.slice(0, 399)}…` : ev.message;
      if (used + msg.length > input.maxChars && items.length > 0) break;
      items.push({ ...ev, message: msg });
      used += msg.length;
    }
    result.events = {
      total: filtered.length,
      offset: input.eventsOffset,
      returned: items.length,
      hasMore: input.eventsOffset + items.length < filtered.length,
      items: items.reverse(),
    };
  }

  if (include.has('verdicts')) {
    const targetRound = input.round ?? Math.max(1, row.round || 1);
    const tag = row.id.slice(0, 6);
    const verChild = findBoostRoundReviewer(context, masterId, tag, 'ver', targetRound, row.verifier_session_id);
    const chalChild = findBoostRoundReviewer(context, masterId, tag, 'chal', targetRound, row.challenger_session_id);
    const verReport = latestCompletedChildReport(context, tasks, verChild?.id ?? null);
    const chalReport = latestCompletedChildReport(context, tasks, chalChild?.id ?? null);
    const perSideBudget = Math.max(400, Math.floor(input.maxChars / 2));
    result.verdicts = {
      round: targetRound,
      verifier: compactVerdict('verifier', verChild, verReport.report, verReport.completed, perSideBudget),
      challenger: compactVerdict('challenger', chalChild, chalReport.report, chalReport.completed, perSideBudget),
    };
  }

  if (include.has('children')) {
    const tag = row.id.slice(0, 6);
    const targetRound = input.round ?? Math.max(1, row.round || 1);
    const entries: Array<{ role: string; session: Session | undefined }> = [
      { role: 'explorer', session: getBoostChildSession(context, row.explorer_session_id) },
      { role: 'coder', session: coder },
      { role: `verifier(r${targetRound})`, session: findBoostRoundReviewer(context, masterId, tag, 'ver', targetRound, row.verifier_session_id) },
      { role: `challenger(r${targetRound})`, session: findBoostRoundReviewer(context, masterId, tag, 'chal', targetRound, row.challenger_session_id) },
    ];
    const perChildPreview = Math.max(160, Math.min(400, Math.floor(input.maxChars / 4)));
    result.children = entries
      .filter((entry): entry is { role: string; session: Session } => !!entry.session)
      .map(({ role, session }) => {
        const latest = latestCompletedChildReport(context, tasks, session.id);
        const branch = role === 'coder' ? boostBranchOf(context, session).branch : null;
        return {
          role,
          agent: session.agent_name,
          sessionId: session.id,
          engine: session.engine,
          status: session.status,
          archived: !!session.archived_at,
          ...(branch ? { branch } : {}),
          reportChars: latest.report.length,
          reportPreview: latest.report ? preview(latest.report, perChildPreview) : null,
        };
      });
  }

  return result;
}

export async function buildTeamworkHandoff(
  context: Context,
  teamwork: TeamworkService,
  user: User,
  master: Session,
  handoff: BoostFromTeamworkInput,
  focusProblem?: string,
): Promise<{
  problem: string;
  meta: { teamworkId: string; milestoneSeq: number; milestoneTitle: string; milestoneBranch: string | null; teamworkPaused: boolean };
}> {
  const twRow = !handoff.run || handoff.run === 'latest'
    ? latestTeamworkRow(context, master.id)
    : getTeamworkRow(context, handoff.run);
  if (!twRow || twRow.master_session_id !== master.id) {
    throw new HttpError(404, '未找到可接力的 /teamwork 任务');
  }
  const milestones = listTeamworkMilestones(context, twRow.id);
  const milestone = handoff.milestone !== undefined
    ? milestones.find(item => item.seq === handoff.milestone)
    : (milestones.find(item => item.status === 'failed')
      ?? (twRow.current_milestone_seq ? milestones.find(item => item.seq === twRow.current_milestone_seq) : undefined)
      ?? milestones.find(item => item.status !== 'passed' && item.status !== 'skipped'));
  if (!milestone) {
    throw new HttpError(404, handoff.milestone !== undefined ? `未找到 /teamwork 里程碑 M${handoff.milestone}` : '当前 /teamwork 没有未完成的里程碑可接力');
  }

  let teamworkPaused = false;
  if (handoff.pauseTeamwork && activeTeamworkStatuses.has(twRow.status) && twRow.status !== 'paused') {
    await teamwork.pause(user, master.id, twRow.id, `已暂停以交由 /boost 专项攻关里程碑 M${milestone.seq}`);
    teamworkPaused = true;
  }

  const view = toTeamworkView(context, getTeamworkRow(context, twRow.id) ?? twRow);
  const milestoneView = view.milestones.find(item => item.seq === milestone.seq);
  const auditReport = parseAuditReport(milestone.audit_report);

  const sections: string[] = [];
  if (focusProblem?.trim()) {
    sections.push(focusProblem.trim(), '');
  }
  sections.push(
    `## Handoff from /teamwork (${twRow.id.slice(0, 8)}) — Milestone M${milestone.seq}: ${milestone.title}`,
    `- **Overall Objective**: ${preview(twRow.objective, 600)}`,
    `- **Milestone Scope**: ${milestone.scope.slice(0, 2000)}`,
    `- **Acceptance Criteria**: ${milestone.acceptance.slice(0, 1500)}`,
    ...(milestone.checks ? [`- **Checks**: \`${milestone.checks}\``] : []),
    ...(milestoneView?.coderBranch
      ? [`- **Existing Milestone Branch (read-only reference)**: \`${milestoneView.coderBranch}\` (you work in your own fresh worktree; inspect diffs if helpful, do not modify that branch)`]
      : []),
  );
  if (handoff.includeAuditFindings && auditReport && !auditReport.passed) {
    sections.push(
      '',
      '## Latest Blocking Audit Findings (Critic / Challenger / Auditor)',
      formatAuditRework(auditReport).slice(0, 5000),
    );
  }

  return {
    problem: sections.join('\n').slice(0, 16_000),
    meta: {
      teamworkId: twRow.id,
      milestoneSeq: milestone.seq,
      milestoneTitle: milestone.title,
      milestoneBranch: milestoneView?.coderBranch ?? null,
      teamworkPaused,
    },
  };
}

/**
 * Posts the human-readable outcome and, when the master session runs in Hybrid/Super orchestration mode,
 * wakes the master agent with a compact `<clinavat_workflow_report>` so it can decide next steps autonomously.
 */
export async function deliverBoostOutcome(
  context: Context,
  user: User,
  masterId: string,
  displayMessage: string,
  workflowReport: string,
): Promise<void> {
  const master = context.store.get<Session>('SELECT * FROM sessions WHERE id=? AND user_id=?', masterId, user.id);
  if (!master || orchestrationModeOf(master) === 'off' || master.archived_at) {
    postBoostSystemMessage(context, user.id, masterId, displayMessage);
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
    postBoostSystemMessage(context, user.id, masterId, displayMessage);
  }
}

export interface BoostManageHost {
  start(user: User, master: Session, input: { problem: string; maxRounds?: number; recordUserMessage?: boolean }): Promise<import('./store.js').BoostRunView>;
  resume(user: User, masterId: string, boostId: string, options?: { guidance?: string; extraRounds?: number; byOrchestrator?: boolean }): Promise<import('./store.js').BoostRunView>;
  stop(user: User, masterId: string, boostId: string, reason?: string): Promise<import('./store.js').BoostRunView>;
}

export async function manageBoostForAgent(
  context: Context,
  host: BoostManageHost,
  teamwork: TeamworkService,
  user: User,
  master: Session,
  input: BoostManageInput,
  planning: boolean,
): Promise<Record<string, unknown>> {
  if (input.action === 'start') {
    if (planning) throw new HttpError(409, 'Plan 模式下不能启动 /boost 攻关');
    let problem = input.problem?.trim() ?? '';
    let handoffFrom: { teamworkId: string; milestoneSeq: number; milestoneTitle: string; milestoneBranch: string | null; teamworkPaused: boolean } | undefined;
    if (input.fromTeamwork) {
      const handoff = await buildTeamworkHandoff(context, teamwork, user, master, input.fromTeamwork, problem);
      problem = handoff.problem;
      handoffFrom = handoff.meta;
    }
    if (!problem) throw new HttpError(400, '启动 /boost 时必须提供 problem 或 fromTeamwork');
    const started = await host.start(user, master, { problem, maxRounds: input.maxRounds, recordUserMessage: false });
    return {
      boostId: started.id,
      status: started.status,
      phase: started.phase,
      round: started.round,
      maxRounds: started.maxRounds,
      ...(handoffFrom ? { handoffFrom } : {}),
      note: 'Hub runs /boost asynchronously. End the turn or continue independent work; a compact <clinavat_workflow_report> will arrive when it completes, escalates, or errors. Use boost_read on demand for details.',
    };
  }

  const row = resolveBoostRunRow(context, master.id, input.run);
  if (input.action === 'stop') {
    const stopped = await host.stop(user, master.id, row.id, input.reason?.trim() || '已由编排器停止 /boost 攻关；可调用 boost_manage(action="resume") 继续');
    return { boostId: stopped.id, status: stopped.status, phase: stopped.phase, round: stopped.round, maxRounds: stopped.maxRounds };
  }

  if (planning) throw new HttpError(409, 'Plan 模式下不能恢复 /boost 攻关');
  const resumed = await host.resume(user, master.id, row.id, {
    guidance: input.guidance,
    extraRounds: input.extraRounds,
    byOrchestrator: true,
  });
  return {
    boostId: resumed.id,
    status: resumed.status,
    phase: resumed.phase,
    round: resumed.round,
    maxRounds: resumed.maxRounds,
    canAddRounds: Math.max(0, orchestrationConstants.maxBoostTotalRounds - resumed.maxRounds),
    note: 'Hub resumed /boost asynchronously with your guidance. A compact <clinavat_workflow_report> will arrive when this run finishes, escalates, or errors.',
  };
}
