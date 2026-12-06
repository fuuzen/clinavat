import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { projectFor, withResourceLocks, type Context } from '../../context.js';
import { HttpError, type Session, type User } from '../../models.js';
import { messageInput, sendSessionMessage } from '../../routes/session-messages.js';
import { rolloverSession, setSessionArchived } from '../../routes/sessions.js';
import type { WorkBoard } from '../board.js';
import { availableEngines, childDirectory, childPermissionMode, createChild } from '../children.js';
import { orchestrationConstants } from '../limits.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { ReportDelivery } from '../reports.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { toolInputs } from '../tools.js';
import { runMonitorProbe, summarizeProbeOutput, type MonitorProbeOutcome } from './probe.js';
import { monitorCheckPrompt, monitorMasterReport, parseMonitorVerdict, type MonitorProbeMode } from './prompts.js';
import {
  buildMonitorOrchestrationSnapshot, findMonitorRow, getMonitorRow, listMonitorRows, toMonitorView,
  type MonitorRow, type MonitorStatus, type MonitorView,
} from './store.js';

export type { MonitorLastStatus, MonitorStatus, MonitorView } from './store.js';
export type MonitorStartInput = z.infer<typeof toolInputs.start_monitor>;

interface ActiveMonitor {
  id: string;
  userId: string;
  masterId: string;
  monitorSessionId: string;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  checking: boolean;
  consecutiveErrors: number;
  inFlight?: Promise<void>;
}

interface MonitorAgents {
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
  publish(masterId: string): void;
}

/**
 * Hub-hosted periodic monitor loops. Runs timers on the Hub instead of inside CLI processes so slots stay free
 * between checks, supports zero-token shell probes, keeps healthy checks silent, and wakes the master only on alerts or completion.
 */
export class MonitorService {
  private readonly active = new Map<string, ActiveMonitor>();

  constructor(
    private readonly context: Context,
    private readonly tasks: AgentTasks,
    private readonly reports: ReportDelivery,
    private readonly board: WorkBoard,
    private readonly roster: AgentRoster,
    private readonly agents: MonitorAgents,
  ) {}

  async start(user: User, master: Session, input: MonitorStartInput): Promise<MonitorView> {
    if (this.context.maintenance.isEnabled()) {
      throw new HttpError(503, `系统正在维护中，暂不支持启动巡检：${this.context.maintenance.blockMessage()}`);
    }
    return withResourceLocks(this.context, [`monitor-start:${master.id}`], async () => {
      const running = listMonitorRows(this.context, master.id).filter(row => row.status === 'running');
      if (running.length >= orchestrationConstants.maxMonitorsPerMaster) {
        throw new HttpError(409, `当前对话已有 ${running.length} 个进行中的巡检，上限为 ${orchestrationConstants.maxMonitorsPerMaster}；请先停止不再需要的巡检`);
      }
      if (running.some(row => row.name === input.name)) {
        throw new HttpError(409, `已有名为 ${input.name} 的巡检正在运行，请先 stop_monitor 或换一个名字`);
      }
      const project = projectFor(this.context, master.project_id, user.id);
      const directory = await childDirectory(project, input.directory, this.context.workspaces);
      const probe = input.probe?.trim() || null;
      const probeMode: MonitorProbeMode = probe ? (input.probeMode ?? 'always') : 'always';
      const child = await this.ensureMonitorChild(user, master, project.id, input, directory);
      const id = randomUUID();
      const delayMs = input.immediate ? 500 : input.intervalSeconds * 1000;
      const nextCheckAt = new Date(Date.now() + delayMs).toISOString();
      const spec = JSON.stringify({
        profile: input.profile ?? 'monitor',
        engine: input.engine, model: input.model, effort: input.effort, serviceTier: input.serviceTier, slot: input.slot,
      });
      this.context.store.run(
        `INSERT INTO agent_monitors(
          id,master_session_id,monitor_session_id,name,goal,probe,probe_mode,interval_seconds,max_checks,
          stop_on_alert,directory,profile_spec,status,last_status,next_check_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'running','pending',?)`,
        id, master.id, child.id, input.name, input.goal, probe, probeMode, input.intervalSeconds,
        input.maxChecks, input.stopOnAlert ? 1 : 0, directory, spec, nextCheckAt,
      );
      const runtime: ActiveMonitor = {
        id, userId: user.id, masterId: master.id, monitorSessionId: child.id,
        controller: new AbortController(), checking: false, consecutiveErrors: 0,
      };
      this.active.set(id, runtime);
      this.scheduleNext(runtime, delayMs);
      this.agents.publish(master.id);
      return toMonitorView(this.context, getMonitorRow(this.context, id)!, false);
    });
  }

  async stop(user: User, masterId: string, reference: string, reason = '巡检已停止'): Promise<MonitorView> {
    const row = findMonitorRow(this.context, masterId, reference);
    const runtime = this.active.get(row.id);
    if (runtime) {
      this.active.delete(row.id);
      clearTimeout(runtime.timer);
      runtime.controller.abort();
      const child = this.session(runtime.monitorSessionId);
      if (child && (this.tasks.running(child.id).length || this.context.agents.isBusy(child.id))) {
        await this.agents.stopChild(user, child).catch(() => undefined);
      }
      await runtime.inFlight?.catch(() => undefined);
    }
    this.context.store.run(
      `UPDATE agent_monitors SET status='stopped',next_check_at=NULL,finished_at=datetime('now'),detail=? WHERE id=? AND status='running'`,
      reason, row.id,
    );
    if (row.monitor_session_id) {
      this.clearChildPendingTasks(masterId, row.monitor_session_id);
      await this.retireChild(user, masterId, row.monitor_session_id);
    }
    this.agents.publish(masterId);
    return toMonitorView(this.context, getMonitorRow(this.context, row.id)!, false);
  }

  async checkNow(user: User, masterId: string, reference: string): Promise<{ monitor: MonitorView; triggered: boolean }> {
    const row = findMonitorRow(this.context, masterId, reference);
    const runtime = this.active.get(row.id);
    if (row.status !== 'running' || !runtime) {
      throw new HttpError(409, `巡检 ${row.name} 当前未在运行`);
    }
    if (runtime.checking) return { monitor: toMonitorView(this.context, row, true), triggered: false };
    clearTimeout(runtime.timer);
    runtime.timer = undefined;
    this.launchTick(runtime);
    return { monitor: toMonitorView(this.context, getMonitorRow(this.context, row.id)!, true), triggered: true };
  }

  async stopAllForMaster(user: User, masterId: string): Promise<void> {
    const running = [...this.active.values()].filter(entry => entry.masterId === masterId);
    for (const entry of running) {
      await this.stop(user, masterId, entry.id, '主对话已停止全部子智能体和巡检').catch(() => undefined);
    }
  }

  sessionDeleted(sessionId: string): void {
    for (const runtime of [...this.active.values()]) {
      if (runtime.masterId === sessionId || runtime.monitorSessionId === sessionId) {
        this.active.delete(runtime.id);
        clearTimeout(runtime.timer);
        runtime.controller.abort();
        this.clearChildPendingTasks(runtime.masterId, runtime.monitorSessionId);
        if (runtime.monitorSessionId === sessionId && runtime.masterId !== sessionId) {
          this.context.store.run(
            `UPDATE agent_monitors SET status='stopped',next_check_at=NULL,finished_at=datetime('now'),detail='巡检子对话已被删除' WHERE id=? AND status='running'`,
            runtime.id,
          );
          this.agents.publish(runtime.masterId);
        }
      }
    }
  }

  close(): void {
    for (const runtime of this.active.values()) {
      clearTimeout(runtime.timer);
      runtime.controller.abort();
    }
    this.active.clear();
  }

  view(masterId: string): MonitorView[] {
    return listMonitorRows(this.context, masterId).map(row => toMonitorView(this.context, row, !!this.active.get(row.id)?.checking));
  }

  private session(id: string | null | undefined): Session | undefined {
    return id ? this.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', id) : undefined;
  }

  private scheduleNext(runtime: ActiveMonitor, delayMs: number): void {
    if (!this.active.has(runtime.id) || runtime.controller.signal.aborted) return;
    clearTimeout(runtime.timer);
    const nextAt = new Date(Date.now() + delayMs).toISOString();
    this.context.store.run("UPDATE agent_monitors SET next_check_at=? WHERE id=? AND status='running'", nextAt, runtime.id);
    runtime.timer = setTimeout(() => {
      runtime.timer = undefined;
      this.launchTick(runtime);
    }, delayMs);
    runtime.timer.unref();
  }

  private launchTick(runtime: ActiveMonitor): void {
    if (!this.active.has(runtime.id) || runtime.controller.signal.aborted || runtime.checking) return;
    runtime.checking = true;
    this.agents.publish(runtime.masterId);
    const work = this.runTick(runtime)
      .catch(async (error: unknown) => {
        if (runtime.controller.signal.aborted || !this.active.has(runtime.id)) return;
        const row = getMonitorRow(this.context, runtime.id);
        const user = this.context.store.get<User>('SELECT * FROM users WHERE id=?', runtime.userId);
        const message = error instanceof Error ? error.message : String(error);
        if (row) {
          await this.finishMonitor(user, runtime, row, 'error', `巡检异常终止：${message.slice(0, 600)}`, message).catch(() => undefined);
        } else {
          this.active.delete(runtime.id);
        }
      })
      .finally(() => {
        runtime.checking = false;
        if (runtime.inFlight === work) runtime.inFlight = undefined;
        this.agents.publish(runtime.masterId);
      });
    runtime.inFlight = work;
  }

  private async ensureMonitorChild(
    user: User,
    master: Session,
    projectId: string,
    input: MonitorStartInput,
    directory: string | null,
  ): Promise<Session> {
    const project = projectFor(this.context, projectId, user.id);
    const rawBase = input.name.startsWith('monitor') ? input.name : `monitor-${input.name}`;
    const base = rawBase.slice(0, 28);
    const profileName = input.profile ?? 'monitor';
    const resolved = this.roster.resolve(master, toolInputs.start_agent.parse({
      name: base,
      profile: profileName,
      engine: input.engine,
      model: input.model,
      effort: input.effort,
      serviceTier: input.serviceTier,
      slot: input.slot,
      directory: directory ?? undefined,
      access: 'read',
      prompt: `Background monitor: ${input.name}`,
      notify: false,
      ephemeral: false,
    }), availableEngines(this.context, user.id));
    const expectedPermission = childPermissionMode(master, resolved.engine);
    const activeChildren = new Set([...this.active.values()].map(entry => entry.monitorSessionId));
    const reusable = (child: Session) => child.agent_access === 'read' && !child.discussion_id
      && child.agent_isolation !== 'worktree' && !activeChildren.has(child.id)
      && (child.agent_profile ?? null) === profileName
      && (child.agent_directory ?? null) === directory
      && child.engine === resolved.engine
      && child.permission_mode === expectedPermission
      && (child.model ?? null) === (resolved.model ?? null)
      && (child.reasoning_effort ?? null) === (resolved.effort ?? null)
      && (child.service_tier ?? null) === (resolved.serviceTier ?? null)
      && (!resolved.slot || child.slot_id === resolved.slot)
      && (child.agent_instructions ?? null) === (resolved.instructions ?? null)
      && !this.tasks.running(child.id).length && !this.context.agents.isBusy(child.id);
    let candidateName = base;
    let existingReusable: Session | undefined;
    for (let attempt = 2; attempt <= 99; attempt++) {
      const existing = this.context.store.get<Session>(
        'SELECT * FROM sessions WHERE parent_session_id=? AND agent_name=?',
        master.id, candidateName,
      );
      if (!existing) break;
      if (reusable(existing)) { existingReusable = existing; break; }
      candidateName = `${base.slice(0, 25)}-${attempt}`;
    }
    if (existingReusable) {
      if (existingReusable.archived_at) {
        await withResourceLocks(this.context, [`session:${existingReusable.id}`],
          () => setSessionArchived(this.context, user.id, existingReusable.id, false));
      }
      return this.session(existingReusable.id)!;
    }
    return createChild(this.context, user, master, { ...resolved, name: candidateName, access: 'read' }, { project, directory, isolation: 'shared' });
  }

  private async runTick(runtime: ActiveMonitor): Promise<void> {
    const signal = runtime.controller.signal;
    const row = getMonitorRow(this.context, runtime.id);
    if (!row || row.status !== 'running' || signal.aborted) return;
    const user = this.context.store.get<User>('SELECT * FROM users WHERE id=?', runtime.userId);
    const master = this.session(runtime.masterId);
    const child = this.session(runtime.monitorSessionId);
    if (!user || !master || master.archived_at || !child) {
      await this.finishMonitor(user, runtime, row, 'stopped', '主对话或巡检子对话已归档或删除');
      return;
    }
    if (this.context.maintenance.isEnabled()) {
      this.scheduleNext(runtime, row.interval_seconds * 1000);
      return;
    }
    const checkNumber = row.checks_run + 1;
    const checkedAt = new Date().toISOString();

    try {
      const project = projectFor(this.context, master.project_id, user.id);
      let probeResult: MonitorProbeOutcome | undefined;
      if (row.probe) {
        probeResult = await runMonitorProbe(this.context, project, row.directory, row.probe, signal);
        if (signal.aborted || !this.active.has(runtime.id)) return;
        const silentFailureSkip = row.probe_mode === 'on_failure' && probeResult.ok;
        const silentUnchangedSkip = row.probe_mode === 'on_change' && row.checks_run > 0 && probeResult.signature === row.last_probe_hash;
        if (silentFailureSkip || silentUnchangedSkip) {
          const preview = summarizeProbeOutput(probeResult.output);
          const summary = (silentFailureSkip
            ? `探针通过（退出码 0，${probeResult.seconds}s），跳过模型研判。`
            : `探针输出无变化（退出码 ${probeResult.exitCode}，${probeResult.seconds}s），跳过模型研判。`)
            + (preview ? ` 输出：${preview}` : '');
          runtime.consecutiveErrors = 0;
          this.context.store.run(
            `UPDATE agent_monitors SET checks_run=?,last_status='ok',last_summary=?,last_probe_hash=?,last_checked_at=? WHERE id=?`,
            checkNumber, summary, probeResult.signature, checkedAt, row.id,
          );
          if (checkNumber >= row.max_checks) {
            await this.finishMonitor(user, runtime, getMonitorRow(this.context, row.id)!, 'completed', `已达到最大巡检次数（${row.max_checks} 次）`, summary);
            return;
          }
          this.scheduleNext(runtime, row.interval_seconds * 1000);
          return;
        }
      }

      await this.maybeRolloverChild(user, child, row.ai_checks_run);
      const freshChild = this.session(child.id);
      if (!freshChild || signal.aborted || !this.active.has(runtime.id)) return;
      const prompt = monitorCheckPrompt({
        name: row.name,
        goal: row.goal,
        checkNumber,
        maxChecks: row.max_checks,
        intervalSeconds: row.interval_seconds,
        probeCommand: row.probe,
        probeResult,
        previousSummary: row.last_summary,
        lastAlertSummary: row.last_alert_summary,
        orchestrationSnapshot: buildMonitorOrchestrationSnapshot(this.context, this.tasks, this.board, master.id, project.id, freshChild.id),
      });
      const { task } = await this.agents.dispatch(user, master, freshChild, prompt, 'queue', false);
      const finished = await this.reports.wait([freshChild.id], orchestrationConstants.monitorCheckTimeoutMs, signal);
      this.clearChildPendingTasks(master.id, freshChild.id);
      if (signal.aborted || !this.active.has(runtime.id)) return;
      const completed = this.context.store.get<AgentTask>('SELECT * FROM agent_tasks WHERE id=?', task.id);
      if (!finished || !completed || completed.status === 'running') {
        await this.agents.stopChild(user, freshChild).catch(() => undefined);
        this.clearChildPendingTasks(master.id, freshChild.id);
        throw new Error(`第 ${checkNumber} 次巡检超时（超过 ${Math.round(orchestrationConstants.monitorCheckTimeoutMs / 60_000)} 分钟）`);
      }
      if (completed.status !== 'completed') {
        throw new Error(completed.report?.slice(0, 600) || `巡检子智能体${completed.status === 'error' ? '出错' : '被中断'}`);
      }
      const rawReport = completed.report ?? '';
      const verdict = parseMonitorVerdict(rawReport) ?? {
        status: 'ok' as const,
        summary: rawReport.trim().slice(0, 400) || '巡检完成（未附带结构化结论块）',
      };
      const aiChecksRun = row.ai_checks_run + 1;
      const alertCount = verdict.status === 'alert' ? row.alert_count + 1 : row.alert_count;
      const nextAlertSummary = verdict.status === 'alert' ? verdict.summary : row.last_alert_summary;
      runtime.consecutiveErrors = 0;
      this.context.store.run(
        `UPDATE agent_monitors SET checks_run=?,ai_checks_run=?,alert_count=?,last_status=?,last_summary=?,
         last_probe_hash=COALESCE(?,last_probe_hash),last_alert_summary=?,last_checked_at=? WHERE id=?`,
        checkNumber, aiChecksRun, alertCount, verdict.status, verdict.summary,
        probeResult?.signature ?? null, nextAlertSummary, checkedAt, row.id,
      );
      const updated = getMonitorRow(this.context, row.id)!;
      if (verdict.status === 'done') {
        await this.finishMonitor(user, runtime, updated, 'completed', '巡检目标已完成', verdict.summary, verdict.action, rawReport);
        return;
      }
      if (verdict.status === 'alert') {
        await this.notifyMaster(user, master, updated, freshChild.agent_name, 'alert', verdict.summary, verdict.action, undefined, rawReport);
        if (updated.stop_on_alert === 1) {
          await this.finishMonitor(user, runtime, updated, 'completed', '触发告警并按配置停止巡检');
          return;
        }
      }
      if (checkNumber >= row.max_checks) {
        await this.finishMonitor(user, runtime, updated, 'completed', `已达到最大巡检次数（${row.max_checks} 次）`, verdict.summary);
        return;
      }
      this.scheduleNext(runtime, row.interval_seconds * 1000);
    } catch (error) {
      if (signal.aborted || !this.active.has(runtime.id)) return;
      const message = error instanceof Error ? error.message : String(error);
      runtime.consecutiveErrors += 1;
      this.context.store.run(
        `UPDATE agent_monitors SET checks_run=?,last_status='error',last_summary=?,last_checked_at=?,detail=? WHERE id=?`,
        checkNumber, message.slice(0, 1000), checkedAt, message.slice(0, 1000), row.id,
      );
      const updated = getMonitorRow(this.context, row.id)!;
      if (runtime.consecutiveErrors >= orchestrationConstants.monitorMaxConsecutiveErrors || checkNumber >= row.max_checks) {
        await this.finishMonitor(
          user, runtime, updated, 'error',
          `连续 ${runtime.consecutiveErrors} 次巡检失败，已自动停止`,
          message, '请检查巡检目标、槽位额度或开发机连通性后按需重新 start_monitor。',
        );
        return;
      }
      this.scheduleNext(runtime, row.interval_seconds * 1000);
    }
  }

  private async maybeRolloverChild(user: User, child: Session, aiChecksRun: number): Promise<void> {
    if (!child.native_session_id) return;
    const hitTokens = child.last_context_tokens >= orchestrationConstants.monitorRolloverTokens;
    const hitInterval = aiChecksRun > 0 && aiChecksRun % orchestrationConstants.monitorRolloverChecks === 0;
    if (!hitTokens && !hitInterval) return;
    await rolloverSession(this.context, user.id, child.id, {
      automatic: true,
      contextTokens: child.last_context_tokens,
      canRollover: current => !current.archived_at && !this.tasks.running(child.id).length,
    }).catch(() => undefined);
  }

  private async finishMonitor(
    user: User | undefined,
    runtime: ActiveMonitor,
    row: MonitorRow,
    status: Exclude<MonitorStatus, 'running'>,
    detail: string,
    reportSummary?: string,
    action?: string,
    rawReport?: string,
  ): Promise<void> {
    this.active.delete(runtime.id);
    clearTimeout(runtime.timer);
    this.context.store.run(
      `UPDATE agent_monitors SET status=?,next_check_at=NULL,finished_at=datetime('now'),detail=? WHERE id=?`,
      status, detail, row.id,
    );
    const updated = getMonitorRow(this.context, row.id) ?? row;
    const master = this.session(runtime.masterId);
    const child = this.session(runtime.monitorSessionId);
    if (user && master && !master.archived_at && reportSummary) {
      const reportKind = status === 'error' ? 'error' : 'done';
      await this.notifyMaster(user, master, updated, child?.agent_name ?? null, reportKind, reportSummary, action, detail, rawReport);
    }
    if (user && row.monitor_session_id) {
      this.clearChildPendingTasks(runtime.masterId, row.monitor_session_id);
      await this.retireChild(user, runtime.masterId, row.monitor_session_id);
    }
    this.agents.publish(runtime.masterId);
  }

  /** Monitor child rounds belong only to MonitorService and must never linger in master's pendingReports queue. */
  private clearChildPendingTasks(masterId: string, childId: string): void {
    const pending = this.tasks.pending(masterId, [childId]).map(task => task.id);
    if (pending.length) this.tasks.delivered(pending);
  }

  private async notifyMaster(
    user: User,
    master: Session,
    row: MonitorRow,
    monitorAgent: string | null,
    status: 'alert' | 'done' | 'error',
    summary: string,
    action?: string,
    detail?: string,
    rawReport?: string,
  ): Promise<void> {
    const content = monitorMasterReport({
      name: row.name,
      monitorAgent,
      status,
      checksRun: row.checks_run,
      maxChecks: row.max_checks,
      alertCount: row.alert_count,
      summary,
      action,
      detail,
      rawReport,
    });
    await sendSessionMessage(this.context, user, master.id, messageInput.parse({ content, mode: 'queue' }), {
      source: 'report',
      prompt: text => text,
    }).catch((error: unknown) => {
      this.context.events.emit(user.id, {
        type: 'error',
        sessionId: master.id,
        payload: { message: `巡检「${row.name}」的告警未能送达主智能体：${error instanceof Error ? error.message : String(error)}` },
      });
    });
  }

  private async retireChild(user: User, masterId: string, childId: string): Promise<void> {
    const child = this.session(childId);
    if (!child || child.archived_at || this.tasks.running(childId).length || this.tasks.pending(masterId, [childId]).length) return;
    await withResourceLocks(this.context, [`session:${childId}`],
      () => setSessionArchived(this.context, user.id, childId, true)).catch(() => undefined);
  }
}
