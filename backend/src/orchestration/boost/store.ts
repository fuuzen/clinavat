import type { Context } from '../../context.js';
import type { Project, Session } from '../../models.js';

export type BoostStatus = 'running' | 'completed' | 'escalated' | 'stopped' | 'error';
export type BoostPhase = 'investigating' | 'implementing' | 'challenging' | 'finished';

export interface BoostEvent {
  at: string;
  phase: BoostPhase;
  role?: 'explorer' | 'coder' | 'verifier' | 'challenger' | 'checks' | 'system';
  round: number;
  message: string;
}

export interface BoostRunRow {
  id: string;
  master_session_id: string;
  problem: string;
  status: BoostStatus;
  phase: BoostPhase;
  round: number;
  max_rounds: number;
  explorer_session_id: string | null;
  coder_session_id: string | null;
  verifier_session_id: string | null;
  challenger_session_id: string | null;
  summary: string | null;
  detail: string | null;
  events: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface BoostRunView {
  id: string;
  problem: string;
  status: BoostStatus;
  phase: BoostPhase;
  round: number;
  maxRounds: number;
  explorerSessionId: string | null;
  coderSessionId: string | null;
  verifierSessionId: string | null;
  challengerSessionId: string | null;
  coderBranch: string | null;
  coderWorktreeState: string | null;
  summary: string | null;
  detail: string | null;
  events: BoostEvent[];
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

const maxStoredEvents = 40;

export function parseBoostEvents(raw: string | null | undefined): BoostEvent[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as BoostEvent[] : [];
  } catch {
    return [];
  }
}

export function getBoostRow(context: Context, id: string): BoostRunRow | undefined {
  return context.store.get<BoostRunRow>('SELECT * FROM boost_runs WHERE id=?', id);
}

export function latestBoostRow(context: Context, masterId: string): BoostRunRow | undefined {
  return context.store.get<BoostRunRow>(
    'SELECT * FROM boost_runs WHERE master_session_id=? ORDER BY rowid DESC LIMIT 1',
    masterId,
  );
}

export function runningBoostRow(context: Context, masterId: string): BoostRunRow | undefined {
  return context.store.get<BoostRunRow>(
    "SELECT * FROM boost_runs WHERE master_session_id=? AND status='running' ORDER BY rowid DESC LIMIT 1",
    masterId,
  );
}

export function appendBoostEvent(context: Context, id: string, event: Omit<BoostEvent, 'at'>): void {
  const row = getBoostRow(context, id);
  if (!row) return;
  const events = [...parseBoostEvents(row.events), { ...event, at: new Date().toISOString() }].slice(-maxStoredEvents);
  context.store.run(
    "UPDATE boost_runs SET events=?,updated_at=datetime('now') WHERE id=?",
    JSON.stringify(events),
    id,
  );
}

export function matchesBoostRound(agentName: string | null | undefined, round: number): boolean {
  if (!agentName) return false;
  return new RegExp(`-r${round}(?:$|-)`).test(agentName);
}

/** Recovers the active phase for historical failed/stopped rows whose phase had been overwritten to `finished`. */
export function resolveBoostPhase(context: Context, row: BoostRunRow): BoostPhase {
  if (row.phase !== 'finished' || row.status === 'completed' || row.status === 'escalated') {
    return row.phase;
  }
  const hasRoundReviewer = (sessionId: string | null) => {
    if (!sessionId) return false;
    const child = context.store.get<Pick<Session, 'agent_name'>>('SELECT agent_name FROM sessions WHERE id=?', sessionId);
    return matchesBoostRound(child?.agent_name, Math.max(1, row.round));
  };
  if (hasRoundReviewer(row.verifier_session_id) || hasRoundReviewer(row.challenger_session_id)) {
    return 'challenging';
  }
  if (row.coder_session_id) return 'implementing';
  return 'investigating';
}

export function toBoostView(context: Context, row: BoostRunRow): BoostRunView {
  let coderBranch: string | null = null;
  let coderWorktreeState: string | null = null;
  if (row.coder_session_id) {
    const coder = context.store.get<Pick<Session, 'project_id' | 'agent_isolation'>>(
      'SELECT project_id,agent_isolation FROM sessions WHERE id=?',
      row.coder_session_id,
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
    id: row.id,
    problem: row.problem,
    status: row.status,
    phase: resolveBoostPhase(context, row),
    round: row.round,
    maxRounds: row.max_rounds,
    explorerSessionId: row.explorer_session_id,
    coderSessionId: row.coder_session_id,
    verifierSessionId: row.verifier_session_id,
    challengerSessionId: row.challenger_session_id,
    coderBranch,
    coderWorktreeState,
    summary: row.summary,
    detail: row.detail,
    events: parseBoostEvents(row.events),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}
