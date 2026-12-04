import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { openContained } from '../../runtime/contained-files.js';
import { atomicWrite } from '../../runtime/process.js';
import type { RunTask } from '../types.js';
import type { AcpToolCall } from './updates.js';

export { taskRunnerProgram, unwrapTaskRunnerCommand } from './task-runner-program.js';

const DETAIL_LOG_BYTES = 32 * 1024;
const FALLBACK_TASK_ID = 'agy-background';
const SYNC_GRACE_MS = 1_500;
const DEFAULT_WAIT_MS = 10_000;
// A runner refreshes its pid file every few seconds; a kill it cannot catch leaves the file without an exit record.
const RUNNER_HEARTBEAT_STALE_MS = 30_000;
// One-shot timers emit no completion event over ACP; drop them shortly after their deadline or once an autonomous turn starts.
const TIMER_EXPIRE_GRACE_MS = 15_000;
const TIMER_WAKE_LEAD_MS = 5_000;

interface ProcessTaskMeta {
  id: string;
  toolCallId?: string;
  command: string;
  description: string;
  cwd?: string;
  isDaemon?: boolean;
  waitMs?: number;
  startedAt: string;
}

interface TrackedProcessTask {
  meta: ProcessTaskMeta;
  startedAtMs: number;
  stopping: boolean;
  toolCallCompleted: boolean;
  outputFallback?: string;
}

interface TrackedAcpTask {
  id: string;
  type: string;
  description: string;
  command?: string;
  startedAt: string;
  status: 'running' | 'stopping';
  output?: string;
  scheduleKind?: 'timer' | 'cron';
  expiresAtMs?: number;
  timerCondition?: string;
  internalTaskId?: string;
}

function extractInternalTaskId(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const match = /\b(?:task[_\s-]?id|id)\s*[:=]\s*["'`]?([A-Za-z0-9._:-]{4,80})["'`]?/i.exec(output)
    ?? /\b((?:sched|schedule|timer|cron|task|bg)[_-][A-Za-z0-9_-]{3,64})\b/i.exec(output);
  return match?.[1];
}

interface CommandToolState {
  status: string;
  output?: string;
}

function fileExists(filePath: string): Promise<boolean> {
  return lstat(filePath).then(entry => entry.isFile(), () => false);
}

/** Tracks Antigravity background commands (via task runner files) and ACP-managed timers/workflows. */
export class AntigravityTaskTracker {
  private processTasks = new Map<string, TrackedProcessTask>();
  private acpTasks = new Map<string, TrackedAcpTask>();
  private commandTools = new Map<string, CommandToolState>();
  private turnActive = true;
  private fullyIdle = true;
  private fallbackStopping = false;
  private lastSnapshot = '[]';

  constructor(private taskDir: string | null) {}

  setTurnActive(active: boolean): boolean {
    if (this.turnActive === active) return false;
    this.turnActive = active;
    return this.snapshotChanged();
  }

  observeStop(fullyIdle: boolean): boolean {
    this.fullyIdle = fullyIdle;
    if (fullyIdle) {
      this.acpTasks.clear();
      this.fallbackStopping = false;
    } else {
      this.pruneExpiredTimers(Date.now(), TIMER_EXPIRE_GRACE_MS);
    }
    return this.snapshotChanged();
  }

  /** Called when Antigravity wakes up on its own (timer fired or background work completed). */
  observeAutonomousTurn(): boolean {
    this.pruneExpiredTimers(Date.now(), -TIMER_WAKE_LEAD_MS);
    return this.snapshotChanged();
  }

  /** Called when a user/master message starts a new turn; cancels one-shot timers configured with TimerCondition="any". */
  observeUserTurn(): boolean {
    const now = Date.now();
    for (const [key, entry] of this.acpTasks) {
      if (entry.type === 'schedule' && entry.scheduleKind === 'timer' && entry.timerCondition === 'any') {
        this.acpTasks.delete(key);
      }
    }
    this.pruneExpiredTimers(now, TIMER_EXPIRE_GRACE_MS);
    return this.snapshotChanged();
  }

  private pruneExpiredTimers(now: number, graceMs: number): void {
    for (const [key, entry] of this.acpTasks) {
      if (entry.type === 'schedule' && entry.scheduleKind === 'timer' && entry.expiresAtMs !== undefined
        && now >= entry.expiresAtMs + graceMs) {
        this.acpTasks.delete(key);
      }
    }
  }

  observeTool(call: AcpToolCall, status: string, output?: string): boolean {
    const id = call.toolCallId;
    if (!id) return false;
    const args = call.rawInput ?? {};

    if (call.name === 'run_command') {
      this.commandTools.set(id, { status, ...(output !== undefined ? { output } : {}) });
      for (const task of this.processTasks.values()) {
        if (task.meta.toolCallId === id) {
          if (status === 'completed') task.toolCallCompleted = true;
          if (output) task.outputFallback = output;
        }
      }
      return this.snapshotChanged();
    }

    if (call.name === 'schedule') {
      const taskId = `schedule:${id}`;
      const cron = typeof args.CronExpression === 'string' ? args.CronExpression : '';
      const durationSec = typeof args.DurationSeconds === 'number' && Number.isFinite(args.DurationSeconds) && args.DurationSeconds > 0
        ? args.DurationSeconds : undefined;
      const duration = durationSec !== undefined ? `${durationSec}s` : '';
      const timerCondition = typeof args.TimerCondition === 'string' ? args.TimerCondition : undefined;
      const prompt = typeof args.Prompt === 'string' ? args.Prompt.trim() : '';
      const label = cron ? `[定时 ${cron}] ${prompt}` : duration ? `[延时 ${duration}] ${prompt}` : (prompt || '定时任务');
      if (status === 'failed') {
        this.acpTasks.delete(taskId);
      } else {
        const existing = this.acpTasks.get(taskId);
        const now = Date.now();
        const startedAt = existing?.startedAt ?? new Date(now).toISOString();
        const startedAtMs = existing?.expiresAtMs && durationSec !== undefined
          ? existing.expiresAtMs - durationSec * 1000
          : Date.parse(startedAt) || now;
        const scheduleKind = cron ? 'cron' : durationSec !== undefined ? 'timer' : existing?.scheduleKind;
        const expiresAtMs = scheduleKind === 'timer' && durationSec !== undefined
          ? startedAtMs + durationSec * 1000 : existing?.expiresAtMs;
        this.acpTasks.set(taskId, {
          id: taskId,
          type: 'schedule',
          description: label.slice(0, 200),
          command: cron ? `cron: ${cron}` : duration ? `timer: ${duration}` : undefined,
          startedAt,
          status: existing?.status ?? 'running',
          output: output ?? existing?.output,
          scheduleKind,
          expiresAtMs,
          timerCondition: timerCondition ?? existing?.timerCondition,
          internalTaskId: extractInternalTaskId(output) ?? existing?.internalTaskId,
        });
      }
      return this.snapshotChanged();
    }

    if (call.name === 'run_workflow') {
      const taskId = `workflow:${id}`;
      const desc = typeof args.Description === 'string' && args.Description.trim()
        ? args.Description.trim()
        : (typeof args.ScriptPath === 'string' ? path.basename(args.ScriptPath) : '工作流任务');
      if (status === 'failed') {
        this.acpTasks.delete(taskId);
      } else if (status === 'running' || (status === 'completed' && output && /background|running|task/i.test(output))) {
        const existing = this.acpTasks.get(taskId);
        this.acpTasks.set(taskId, {
          id: taskId,
          type: 'workflow',
          description: desc.slice(0, 200),
          startedAt: existing?.startedAt ?? new Date().toISOString(),
          status: existing?.status ?? 'running',
          output: output ?? existing?.output,
          internalTaskId: extractInternalTaskId(output) ?? existing?.internalTaskId,
        });
      } else if (status === 'completed') {
        this.acpTasks.delete(taskId);
      }
      return this.snapshotChanged();
    }

    if (call.name === 'manage_task' && status === 'completed') {
      const action = typeof args.Action === 'string' ? args.Action : '';
      const target = typeof args.TaskId === 'string' ? args.TaskId : '';
      if (action === 'kill' && target) {
        for (const [key, entry] of this.acpTasks) {
          if (key === target || entry.internalTaskId === target || entry.output?.includes(target) || key.endsWith(`:${target}`)) {
            this.acpTasks.delete(key);
          }
        }
      } else if (action === 'list' && typeof output === 'string') {
        if (/no (?:running|active) (?:background )?tasks|\[\s*\]/i.test(output)) {
          this.acpTasks.clear();
        } else {
          for (const [key, entry] of this.acpTasks) {
            if (entry.internalTaskId && !output.includes(entry.internalTaskId)) {
              this.acpTasks.delete(key);
            }
          }
        }
      }
      return this.snapshotChanged();
    }

    return false;
  }

  /** Scans `taskDir` for live runner processes; returns true when the published task list changed. */
  async sync(): Promise<boolean> {
    this.pruneExpiredTimers(Date.now(), TIMER_EXPIRE_GRACE_MS);
    if (!this.taskDir) return this.snapshotChanged();
    const entries = await readdir(this.taskDir).catch(() => [] as string[]);
    const fileSet = new Set(entries);
    const activeIds = new Set<string>();

    for (const name of entries) {
      if (!name.endsWith('.meta.json')) continue;
      const token = name.slice(0, -'.meta.json'.length);
      const hasPid = fileSet.has(`${token}.pid`);
      const hasExit = fileSet.has(`${token}.exit`);
      if (!hasPid || hasExit || !await this.runnerAlive(token)) {
        this.processTasks.delete(token);
        continue;
      }
      activeIds.add(token);
      let tracked = this.processTasks.get(token);
      if (!tracked) {
        const raw = await readFile(path.join(this.taskDir, name), 'utf8').catch(() => '');
        if (!raw) continue;
        let meta: ProcessTaskMeta;
        try { meta = JSON.parse(raw) as ProcessTaskMeta; } catch { continue; }
        const parsedMs = Date.parse(meta.startedAt);
        const toolState = meta.toolCallId ? this.commandTools.get(meta.toolCallId) : undefined;
        tracked = {
          meta,
          startedAtMs: Number.isNaN(parsedMs) ? Date.now() : parsedMs,
          stopping: fileSet.has(`${token}.stop`),
          toolCallCompleted: toolState?.status === 'completed',
          outputFallback: toolState?.output,
        };
        this.processTasks.set(token, tracked);
      } else {
        if (fileSet.has(`${token}.stop`)) tracked.stopping = true;
        if (tracked.meta.toolCallId) {
          const toolState = this.commandTools.get(tracked.meta.toolCallId);
          if (toolState?.status === 'completed') tracked.toolCallCompleted = true;
          if (toolState?.output) tracked.outputFallback = toolState.output;
        }
      }
    }

    for (const id of [...this.processTasks.keys()]) {
      if (!activeIds.has(id)) this.processTasks.delete(id);
    }
    return this.snapshotChanged();
  }

  private async runnerAlive(token: string): Promise<boolean> {
    const entry = await lstat(path.join(this.taskDir!, `${token}.pid`)).catch(() => undefined);
    return !!entry?.isFile() && Date.now() - entry.mtimeMs < RUNNER_HEARTBEAT_STALE_MS;
  }

  hasActiveTasks(): boolean {
    return this.processTasks.size > 0 || this.acpTasks.size > 0;
  }

  private isVisibleProcessTask(task: TrackedProcessTask): boolean {
    if (task.meta.isDaemon || task.toolCallCompleted || !this.turnActive || task.stopping) return true;
    const waitMs = typeof task.meta.waitMs === 'number' && Number.isFinite(task.meta.waitMs)
      ? Math.max(task.meta.waitMs, 3_000)
      : DEFAULT_WAIT_MS;
    return Date.now() - task.startedAtMs >= waitMs + SYNC_GRACE_MS;
  }

  list(): RunTask[] {
    const items: RunTask[] = [];
    for (const task of this.processTasks.values()) {
      if (!this.isVisibleProcessTask(task)) continue;
      items.push({
        id: task.meta.id,
        description: task.meta.description || task.meta.command,
        type: task.meta.isDaemon ? 'daemon' : 'command',
        status: task.stopping ? 'stopping' : 'running',
        command: task.meta.command,
        cwd: task.meta.cwd,
        startedAt: task.meta.startedAt,
        canStop: true,
      });
    }
    for (const task of this.acpTasks.values()) {
      items.push({
        id: task.id,
        description: task.description,
        type: task.type,
        status: task.status,
        ...(task.command ? { command: task.command } : {}),
        startedAt: task.startedAt,
        canStop: true,
      });
    }
    if (!items.length && !this.fullyIdle) {
      items.push({
        id: FALLBACK_TASK_ID,
        description: 'Antigravity 仍有运行中的后台任务',
        type: 'background',
        status: this.fallbackStopping ? 'stopping' : 'running',
        canStop: true,
      });
    }
    return items;
  }

  async detail(taskId: string): Promise<RunTask | null> {
    await this.sync();
    const proc = this.processTasks.get(taskId);
    if (proc) {
      const log = await this.readLogTail(taskId);
      return {
        id: proc.meta.id,
        description: proc.meta.description || proc.meta.command,
        type: proc.meta.isDaemon ? 'daemon' : 'command',
        status: proc.stopping ? 'stopping' : 'running',
        command: proc.meta.command,
        cwd: proc.meta.cwd,
        startedAt: proc.meta.startedAt,
        output: log ?? proc.outputFallback ?? '',
        canStop: true,
      };
    }
    const acp = this.acpTasks.get(taskId);
    if (acp) {
      return {
        id: acp.id,
        description: acp.description,
        type: acp.type,
        status: acp.status,
        ...(acp.command ? { command: acp.command } : {}),
        startedAt: acp.startedAt,
        output: acp.output ?? '',
        canStop: true,
      };
    }
    if (taskId === FALLBACK_TASK_ID && !this.fullyIdle) {
      return {
        id: FALLBACK_TASK_ID,
        description: 'Antigravity 仍有运行中的后台任务',
        type: 'background',
        status: this.fallbackStopping ? 'stopping' : 'running',
        output: '该后台任务由 Antigravity 内部管理（例如定时器或工作流）。点击“停止任务”将请求 Antigravity 终止它。',
        canStop: true,
      };
    }
    return null;
  }

  async stop(taskId: string, stopAcpTask: (task: RunTask) => Promise<void>): Promise<void> {
    const proc = this.processTasks.get(taskId);
    if (proc && this.taskDir) {
      proc.stopping = true;
      await atomicWrite(path.join(this.taskDir, `${taskId}.stop`), '1');
      this.snapshotChanged();
      return;
    }
    const acp = this.acpTasks.get(taskId);
    if (acp) {
      acp.status = 'stopping';
      this.snapshotChanged();
      await stopAcpTask({
        id: acp.id,
        description: acp.description,
        type: acp.type,
        status: acp.status,
        command: acp.command,
        startedAt: acp.startedAt,
        canStop: true,
      });
      return;
    }
    if (taskId === FALLBACK_TASK_ID && !this.fullyIdle) {
      this.fallbackStopping = true;
      this.snapshotChanged();
      await stopAcpTask({
        id: FALLBACK_TASK_ID,
        description: 'Antigravity 后台任务',
        type: 'background',
        status: 'stopping',
        canStop: true,
      });
      return;
    }
    // Re-check disk in case the task finished just before the click.
    if (this.taskDir && await fileExists(path.join(this.taskDir, `${taskId}.pid`))) {
      await atomicWrite(path.join(this.taskDir, `${taskId}.stop`), '1');
      return;
    }
    throw new Error('后台任务已结束或不存在');
  }

  async abortAll(): Promise<void> {
    if (!this.taskDir) return;
    await atomicWrite(path.join(this.taskDir, '.abort'), '1').catch(() => undefined);
  }

  private async readLogTail(token: string): Promise<string | null> {
    if (!this.taskDir) return null;
    const opened = await openContained(this.taskDir, `${token}.log`).catch(() => undefined);
    if (!opened) return null;
    try {
      const length = Math.min(opened.size, DETAIL_LOG_BYTES);
      if (length <= 0) return '';
      const offset = Math.max(0, opened.size - length);
      const buffer = Buffer.alloc(length);
      await opened.handle.read(buffer, 0, length, offset);
      const text = buffer.toString('utf8');
      return offset > 0 ? `…（仅展示最后 ${Math.round(DETAIL_LOG_BYTES / 1024)} KB 输出）\n${text}` : text;
    } finally {
      await opened.handle.close();
    }
  }

  private snapshotChanged(): boolean {
    const next = JSON.stringify(this.list());
    if (next === this.lastSnapshot) return false;
    this.lastSnapshot = next;
    return true;
  }
}
