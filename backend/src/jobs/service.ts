import type { Context } from '../context.js';
import { hostFor, projectFor } from '../context.js';
import { HttpError, type Project, type Session, type User } from '../models.js';
import type { AgentContext } from '../agent/types.js';
import { remoteCommand } from '../runtime/remote-paths.js';
import { childEnvironment, runCommand } from '../runtime/process.js';
import { assertSshHost, shellQuote } from '../runtime/types.js';
import { messageInput, sendSessionMessage } from '../routes/session-messages.js';
import { projectJobsFunction } from './script.js';

export type JobStatus = 'running' | 'exited' | 'stopped' | 'lost';

interface TargetJob {
  meta: { id: string; name: string; command: string; cwd?: string; session?: string; startedAt: string };
  status: JobStatus; exitCode: number | null; finishedAt: string | null;
}
interface JobRow {
  project_id: string; instance: string; user_id: string; name: string; command: string; cwd: string | null;
  session_id: string | null; status: JobStatus; exit_code: number | null; started_at: string; finished_at: string | null;
  notified_at: string | null;
}
export interface ProjectJobView {
  name: string; command: string; cwd: string | null; sessionId: string | null; status: JobStatus;
  exitCode: number | null; startedAt: string; finishedAt: string | null;
}

// A start command prints this once the job runs; mentions of the command in a conversation make the Hub look sooner.
const mention = 'clinavat-job';
const DISCOVERY_DELAY_MS = 3_000;
const POLL_INTERVAL_MS = 60_000;
const TARGET_TIMEOUT_MS = 30_000;
const NOTICE_LOG_LINES = 30;
const NOTICE_LOG_CHARS = 4_000;

/**
 * Follows the project jobs agents start, and tells the conversation that started one when it ends. The machine that
 * runs a job is the record of its state: the Hub reads it there after an agent mentions a job, and every minute while
 * one runs.
 */
export class ProjectJobs {
  private readonly discoveries = new Map<string, NodeJS.Timeout>();
  private readonly syncs = new Map<string, Promise<void>>();
  private poller?: NodeJS.Timeout;

  constructor(private readonly context: Context) {}

  start(): void {
    this.poller = setInterval(() => { void this.pollRunning(); }, POLL_INTERVAL_MS);
    this.poller.unref();
  }

  close(): void {
    clearInterval(this.poller);
    for (const timer of this.discoveries.values()) clearTimeout(timer);
    this.discoveries.clear();
  }

  /** Called with every tool event of a conversation. */
  observe(agent: AgentContext, payload: unknown): void {
    if (!payload || typeof payload !== 'object' || agent.host?.kind === 'client') return;
    const { input, output } = payload as { input?: unknown; output?: unknown };
    const mentioned = (typeof output === 'string' && output.includes(mention))
      || (input !== undefined && JSON.stringify(input).includes(mention));
    if (!mentioned) return;
    const projectId = agent.project.id;
    clearTimeout(this.discoveries.get(projectId));
    const timer = setTimeout(() => {
      this.discoveries.delete(projectId);
      void this.syncProject(projectId).catch(() => undefined);
    }, DISCOVERY_DELAY_MS);
    timer.unref();
    this.discoveries.set(projectId, timer);
  }

  async list(userId: string, projectId: string): Promise<ProjectJobView[]> {
    projectFor(this.context, projectId, userId);
    await this.syncProject(projectId);
    return this.context.store.all<JobRow>('SELECT * FROM project_jobs WHERE project_id=? ORDER BY started_at DESC', projectId)
      .map(row => ({ name: row.name, command: row.command, cwd: row.cwd, sessionId: row.session_id, status: row.status,
        exitCode: row.exit_code, startedAt: row.started_at, finishedAt: row.finished_at }));
  }

  async logs(userId: string, projectId: string, name: string, lines: number): Promise<string> {
    const project = projectFor(this.context, projectId, userId);
    const result = await this.target(project, ['logs', name, String(lines)]);
    if (result.code !== 0) throw new HttpError(result.code === 66 ? 404 : 502, result.stderr.trim() || '无法读取作业日志');
    return result.stdout;
  }

  async stop(userId: string, projectId: string, name: string): Promise<void> {
    const project = projectFor(this.context, projectId, userId);
    const result = await this.target(project, ['stop', name], 20_000);
    if (result.code !== 0) throw new HttpError(result.code === 66 ? 409 : 502, result.stderr.trim() || '无法停止作业');
    await this.syncProject(projectId);
  }

  private async pollRunning(): Promise<void> {
    const projects = this.context.store.all<{ project_id: string }>("SELECT DISTINCT project_id FROM project_jobs WHERE status='running'");
    for (const { project_id: projectId } of projects) await this.syncProject(projectId).catch(() => undefined);
  }

  /** One read of a project's jobs at a time, so an ending is noticed, and notified, once. */
  private syncProject(projectId: string): Promise<void> {
    const previous = this.syncs.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.readProject(projectId));
    this.syncs.set(projectId, next);
    void next.finally(() => { if (this.syncs.get(projectId) === next) this.syncs.delete(projectId); }).catch(() => undefined);
    return next;
  }

  private async readProject(projectId: string): Promise<void> {
    const { store } = this.context;
    const project = store.get<Project>('SELECT * FROM projects WHERE id=?', projectId);
    if (!project) return;
    const result = await this.target(project, ['list', '--json']);
    if (result.code !== 0) throw new HttpError(502, result.stderr.trim() || '无法读取项目作业');
    const seen = new Set<string>();
    const ended: JobRow[] = [];
    let changed = false;
    for (const line of result.stdout.split('\n')) {
      const job = parseTargetJob(line);
      if (!job) continue;
      seen.add(job.meta.id);
      const previous = store.get<JobRow>('SELECT * FROM project_jobs WHERE project_id=? AND instance=?', projectId, job.meta.id);
      const sessionId = previous ? previous.session_id : this.owningSession(project, job.meta.session);
      changed ||= previous?.status !== job.status;
      store.run(`INSERT INTO project_jobs(project_id,instance,user_id,name,command,cwd,session_id,status,exit_code,started_at,finished_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,instance) DO UPDATE SET status=excluded.status,
        exit_code=excluded.exit_code,finished_at=excluded.finished_at`, projectId, job.meta.id, project.user_id, job.meta.name,
      job.meta.command, job.meta.cwd ?? null, sessionId, job.status, job.exitCode, job.meta.startedAt, job.finishedAt);
      const row = store.get<JobRow>('SELECT * FROM project_jobs WHERE project_id=? AND instance=?', projectId, job.meta.id)!;
      if (row.status !== 'running' && !row.notified_at) ended.push(row);
    }
    // A job the machine no longer lists was removed with its record, by a newer job of the same name or by pruning.
    for (const row of store.all<JobRow>("SELECT * FROM project_jobs WHERE project_id=? AND status='running'", projectId)) {
      if (seen.has(row.instance)) continue;
      store.run("UPDATE project_jobs SET status='lost' WHERE project_id=? AND instance=?", projectId, row.instance);
      changed = true;
      ended.push({ ...row, status: 'lost' });
    }
    if (changed) this.context.events.broadcast(project.user_id, { type: 'project-jobs', payload: { projectId } });
    for (const row of ended) await this.notify(project, row);
  }

  /** A job records the conversation its command came from; it counts only when that conversation is in the project. */
  private owningSession(project: Project, sessionId: string | undefined): string | null {
    if (!sessionId) return null;
    const session = this.context.store.get<{ id: string }>('SELECT id FROM sessions WHERE id=? AND project_id=? AND user_id=?',
      sessionId, project.id, project.user_id);
    return session?.id ?? null;
  }

  private async notify(project: Project, row: JobRow): Promise<void> {
    const { store, events } = this.context;
    store.run("UPDATE project_jobs SET notified_at=datetime('now') WHERE project_id=? AND instance=?", project.id, row.instance);
    const session = row.session_id ? store.get<Session>('SELECT * FROM sessions WHERE id=?', row.session_id) : undefined;
    const user = store.get<User>('SELECT * FROM users WHERE id=?', project.user_id);
    if (!session || !user || session.archived_at) return;
    const tail = row.status === 'lost' ? '' : await this.target(project, ['logs', row.name, String(NOTICE_LOG_LINES)])
      .then(result => result.code === 0 ? result.stdout.slice(-NOTICE_LOG_CHARS) : '', () => '');
    try {
      await sendSessionMessage(this.context, user, session.id, messageInput.parse({ content: jobNotice(row, tail), mode: 'queue' }),
        { source: 'report', prompt: content => content });
    } catch (error) {
      events.emit(user.id, { type: 'error', sessionId: session.id, payload: {
        message: `后台作业「${row.name}」已结束，但通知未能送达对话：${error instanceof Error ? error.message : String(error)}` } });
    }
  }

  /** Runs clinavat-job where the project's commands run: the Hub's own machine, or the development host over SSH. */
  private async target(project: Project, args: string[], timeout = TARGET_TIMEOUT_MS) {
    const host = hostFor(this.context, project.dev_host_id, project.user_id);
    if (project.execution_mode === 'local' && host.kind === 'local') {
      return runCommand('/bin/bash', ['-c', `${projectJobsFunction}\nclinavat-job "$@"`, 'clinavat-job', ...args], {
        cwd: project.local_path, env: childEnvironment({ HOME: process.env.HOME, CLINAVAT_PROJECT_ROOT: project.local_path }), timeout,
      });
    }
    if (host.kind !== 'ssh' || !project.execution_mode || project.execution_mode === 'local') {
      throw new HttpError(409, '该项目不支持后台作业：仅开发机与本机项目可用');
    }
    assertSshHost(host);
    return this.context.ssh.exec(project.user_id, host, remoteCommand(project, `clinavat-job ${args.map(shellQuote).join(' ')}`), timeout);
  }
}

function parseTargetJob(line: string): TargetJob | undefined {
  if (!line.trim()) return undefined;
  try {
    const job = JSON.parse(line) as TargetJob;
    const valid = typeof job.meta?.id === 'string' && typeof job.meta.name === 'string' && typeof job.meta.command === 'string'
      && typeof job.meta.startedAt === 'string' && ['running', 'exited', 'stopped', 'lost'].includes(job.status);
    return valid ? job : undefined;
  } catch { return undefined; }
}

function jobNotice(row: JobRow, tail: string): string {
  const outcome = row.status === 'exited' ? `已结束，退出码 ${row.exit_code}`
    : row.status === 'stopped' ? '已被停止'
      : '已丢失：进程已不在，也没有退出记录（例如机器重启过）';
  const lines = [`后台作业「${row.name}」${outcome}。`, `命令：${row.command}`, `开始：${row.started_at}${row.finished_at ? `，结束：${row.finished_at}` : ''}`];
  if (tail.trim()) lines.push(`日志末尾：\n\`\`\`\n${tail.trimEnd()}\n\`\`\``);
  lines.push(`查看完整输出：clinavat-job logs ${row.name}`);
  return lines.join('\n');
}
