import type { Context } from '../../context.js';
import type { Project, Session } from '../../models.js';

export type TeamworkStatus =
  | 'interviewing'
  | 'planning'
  | 'awaiting_approval'
  | 'executing'
  | 'auditing'
  | 'paused'
  | 'completed'
  | 'stopped'
  | 'error';

export type MilestoneStatus = 'pending' | 'executing' | 'auditing' | 'passed' | 'failed' | 'skipped';
export type TeamworkAuditRole = 'critic' | 'challenger' | 'auditor';

export interface InterviewQuestion {
  id: string;
  question: string;
  hint?: string;
  defaultAnswer?: string;
}

export interface MilestoneAuditEntry {
  role: TeamworkAuditRole;
  sessionId: string | null;
  verdict: 'PASS' | 'NEEDS FIX';
  summary: string;
  blockers: string[];
  highs: string[];
  mediums: string[];
}

export interface MilestoneAuditReport {
  round: number;
  passed: boolean;
  entries: MilestoneAuditEntry[];
}

export interface TeamworkRunRow {
  id: string;
  master_session_id: string;
  objective: string;
  skip_interview: 0 | 1;
  status: TeamworkStatus;
  interview_questions: string | null;
  interview_answers: string | null;
  spec_markdown: string | null;
  current_milestone_seq: number | null;
  summary: string | null;
  detail: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface TeamworkMilestoneRow {
  id: string;
  run_id: string;
  seq: number;
  title: string;
  scope: string;
  acceptance: string;
  checks: string | null;
  status: MilestoneStatus;
  coder_session_id: string | null;
  audit_round: number;
  max_audit_rounds: number;
  audit_report: string | null;
  summary: string | null;
  updated_at: string;
}

export interface TeamworkMilestoneView {
  id: string;
  seq: number;
  title: string;
  scope: string;
  acceptance: string;
  checks: string | null;
  status: MilestoneStatus;
  coderSessionId: string | null;
  coderBranch: string | null;
  coderWorktreeState: string | null;
  auditRound: number;
  maxAuditRounds: number;
  auditReport: MilestoneAuditReport | null;
  summary: string | null;
  updatedAt: string;
}

export interface TeamworkRunView {
  id: string;
  objective: string;
  skipInterview: boolean;
  status: TeamworkStatus;
  interviewQuestions: InterviewQuestion[];
  interviewAnswers: Record<string, string>;
  specMarkdown: string | null;
  currentMilestoneSeq: number | null;
  milestones: TeamworkMilestoneView[];
  summary: string | null;
  detail: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export const activeTeamworkStatuses = new Set<TeamworkStatus>([
  'interviewing', 'planning', 'awaiting_approval', 'executing', 'auditing', 'paused',
]);

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseAuditReport(raw: string | null | undefined): MilestoneAuditReport | null {
  const parsed = parseJson<MilestoneAuditReport | null>(raw, null);
  return parsed && typeof parsed === 'object' && Array.isArray(parsed.entries) ? parsed : null;
}

/** Rolls back interrupted in-flight milestones so resuming replays the interrupted round instead of skipping it. */
export function resetInFlightMilestones(context: Context, runId: string): void {
  context.store.run(
    `UPDATE teamwork_milestones
     SET status='pending',audit_round=CASE WHEN audit_round > 0 THEN audit_round - 1 ELSE 0 END,updated_at=datetime('now')
     WHERE run_id=? AND status IN ('executing','auditing')`,
    runId,
  );
}

export function getTeamworkRow(context: Context, id: string): TeamworkRunRow | undefined {
  return context.store.get<TeamworkRunRow>('SELECT * FROM teamwork_runs WHERE id=?', id);
}

export function latestTeamworkRow(context: Context, masterId: string): TeamworkRunRow | undefined {
  return context.store.get<TeamworkRunRow>(
    'SELECT * FROM teamwork_runs WHERE master_session_id=? ORDER BY rowid DESC LIMIT 1',
    masterId,
  );
}

export function activeTeamworkRow(context: Context, masterId: string): TeamworkRunRow | undefined {
  return context.store.get<TeamworkRunRow>(
    `SELECT * FROM teamwork_runs WHERE master_session_id=?
     AND status IN ('interviewing','planning','awaiting_approval','executing','auditing','paused')
     ORDER BY rowid DESC LIMIT 1`,
    masterId,
  );
}

export function listTeamworkMilestones(context: Context, runId: string): TeamworkMilestoneRow[] {
  return context.store.all<TeamworkMilestoneRow>(
    'SELECT * FROM teamwork_milestones WHERE run_id=? ORDER BY seq ASC',
    runId,
  );
}

export function toTeamworkView(context: Context, row: TeamworkRunRow): TeamworkRunView {
  const milestones: TeamworkMilestoneView[] = listTeamworkMilestones(context, row.id).map(item => {
    let coderBranch: string | null = null;
    let coderWorktreeState: string | null = null;
    if (item.coder_session_id) {
      const coder = context.store.get<Pick<Session, 'project_id' | 'agent_isolation'>>(
        'SELECT project_id,agent_isolation FROM sessions WHERE id=?',
        item.coder_session_id,
      );
      if (coder?.agent_isolation === 'worktree') {
        const worktree = context.store.get<Pick<Project, 'sync_status' | 'worktree_branch' | 'worktree_state'>>(
          'SELECT sync_status,worktree_branch,worktree_state FROM projects WHERE id=?',
          coder.project_id,
        );
        if (worktree) {
          coderBranch = worktree.sync_status === 'DORMANT' ? null : worktree.worktree_branch ?? null;
          coderWorktreeState = worktree.sync_status === 'DORMANT' ? 'clean' : worktree.worktree_state ?? 'working';
        }
      }
    }
    return {
      id: item.id,
      seq: item.seq,
      title: item.title,
      scope: item.scope,
      acceptance: item.acceptance,
      checks: item.checks,
      status: item.status,
      coderSessionId: item.coder_session_id,
      coderBranch,
      coderWorktreeState,
      auditRound: item.audit_round,
      maxAuditRounds: item.max_audit_rounds,
      auditReport: parseAuditReport(item.audit_report),
      summary: item.summary,
      updatedAt: item.updated_at,
    };
  });
  return {
    id: row.id,
    objective: row.objective,
    skipInterview: row.skip_interview === 1,
    status: row.status,
    interviewQuestions: parseJson<InterviewQuestion[]>(row.interview_questions, []),
    interviewAnswers: parseJson<Record<string, string>>(row.interview_answers, {}),
    specMarkdown: row.spec_markdown,
    currentMilestoneSeq: row.current_milestone_seq,
    milestones,
    summary: row.summary,
    detail: row.detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}
