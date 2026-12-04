import type { Context } from '../../context.js';
import { HttpError, type Session } from '../../models.js';
import type { WorkBoard } from '../board.js';
import type { AgentTasks } from '../tasks.js';
import type { MonitorProbeMode } from './prompts.js';

export type MonitorStatus = 'running' | 'completed' | 'stopped' | 'error';
export type MonitorLastStatus = 'pending' | 'ok' | 'alert' | 'done' | 'error';

export interface MonitorRow {
  id: string;
  master_session_id: string;
  monitor_session_id: string | null;
  name: string;
  goal: string;
  probe: string | null;
  probe_mode: MonitorProbeMode;
  interval_seconds: number;
  max_checks: number;
  checks_run: number;
  ai_checks_run: number;
  alert_count: number;
  stop_on_alert: 0 | 1;
  directory: string | null;
  profile_spec: string | null;
  status: MonitorStatus;
  last_status: MonitorLastStatus;
  last_summary: string | null;
  last_probe_hash: string | null;
  last_alert_summary: string | null;
  detail: string | null;
  created_at: string;
  last_checked_at: string | null;
  next_check_at: string | null;
  finished_at: string | null;
}

export interface MonitorView {
  id: string;
  name: string;
  goal: string;
  probe: string | null;
  probeMode: MonitorProbeMode;
  intervalSeconds: number;
  maxChecks: number;
  checksRun: number;
  aiChecksRun: number;
  alertCount: number;
  stopOnAlert: boolean;
  directory: string | null;
  status: MonitorStatus;
  lastStatus: MonitorLastStatus;
  lastSummary: string | null;
  detail: string | null;
  monitorSessionId: string | null;
  monitorAgent: string | null;
  checking: boolean;
  createdAt: string;
  lastCheckedAt: string | null;
  nextCheckAt: string | null;
  finishedAt: string | null;
}

export function listMonitorRows(context: Context, masterId: string): MonitorRow[] {
  return context.store.all<MonitorRow>(
    'SELECT * FROM agent_monitors WHERE master_session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 30',
    masterId,
  );
}

export function getMonitorRow(context: Context, id: string): MonitorRow | undefined {
  return context.store.get<MonitorRow>('SELECT * FROM agent_monitors WHERE id=?', id);
}

export function findMonitorRow(context: Context, masterId: string, reference: string): MonitorRow {
  const all = listMonitorRows(context, masterId);
  const runningMatch = all.find(row => row.status === 'running' && (row.id === reference || row.name === reference));
  const latestMatch = all.find(row => row.id === reference || row.name === reference);
  const match = runningMatch ?? latestMatch;
  if (!match) throw new HttpError(404, `本对话没有名为 ${reference} 的巡检任务`);
  return match;
}

export function toMonitorView(context: Context, row: MonitorRow, checking: boolean): MonitorView {
  const child = row.monitor_session_id
    ? context.store.get<Pick<Session, 'agent_name'>>('SELECT agent_name FROM sessions WHERE id=?', row.monitor_session_id)
    : undefined;
  return {
    id: row.id,
    name: row.name,
    goal: row.goal,
    probe: row.probe,
    probeMode: row.probe_mode,
    intervalSeconds: row.interval_seconds,
    maxChecks: row.max_checks,
    checksRun: row.checks_run,
    aiChecksRun: row.ai_checks_run,
    alertCount: row.alert_count,
    stopOnAlert: row.stop_on_alert === 1,
    directory: row.directory,
    status: row.status,
    lastStatus: row.last_status,
    lastSummary: row.last_summary,
    detail: row.detail,
    monitorSessionId: row.monitor_session_id,
    monitorAgent: child?.agent_name ?? null,
    checking,
    createdAt: row.created_at,
    lastCheckedAt: row.last_checked_at,
    nextCheckAt: row.status === 'running' ? row.next_check_at : null,
    finishedAt: row.finished_at,
  };
}

/** Builds a compact live snapshot of sibling children, project jobs and task board for monitor stall/health checks. */
export function buildMonitorOrchestrationSnapshot(
  context: Context,
  tasks: AgentTasks,
  board: WorkBoard,
  masterId: string,
  projectId: string,
  selfChildId: string,
): string[] {
  const lines: string[] = [];
  const siblings = tasks.children(masterId)
    .filter(child => child.id !== selfChildId && !child.archived_at && !child.discussion_id)
    .slice(-10);
  if (siblings.length) {
    lines.push('- Active sibling child agents:');
    for (const child of siblings) {
      const running = tasks.running(child.id).length > 0;
      const latest = tasks.latest(child.id);
      const pendingApprovals = context.store.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM approvals WHERE session_id=? AND status='pending'",
        child.id,
      )?.count ?? 0;
      const extras = [
        running ? 'running' : child.status,
        latest ? `lastTask:${latest.status}` : null,
        pendingApprovals > 0 ? `waiting_approval:${pendingApprovals}` : null,
      ].filter(Boolean).join(', ');
      lines.push(`  - \`${child.agent_name}\` [${child.engine}, ${child.agent_access}, ${extras}]`);
    }
  }
  const jobs = context.store.all<{ name: string; status: string; exit_code: number | null; started_at: string }>(
    'SELECT name,status,exit_code,started_at FROM project_jobs WHERE project_id=? ORDER BY started_at DESC LIMIT 8',
    projectId,
  );
  if (jobs.length) {
    lines.push('- Project background jobs (`clinavat-job`):');
    for (const job of jobs) {
      lines.push(`  - \`${job.name}\` [${job.status}${job.exit_code !== null ? `, exit=${job.exit_code}` : ''}, started=${job.started_at}]`);
    }
  }
  const boardLines = board.briefingLines(masterId);
  if (boardLines.length) lines.push(...boardLines);
  return lines;
}
