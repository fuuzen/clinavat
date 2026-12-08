import { randomUUID } from 'node:crypto';
import { projectFor, sessionFor, withResourceLocks, type Context } from '../../context.js';
import { HttpError, type Project, type Session, type User } from '../../models.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { ReportDelivery } from '../reports.js';
import { projectChecks, runDeliveryChecks } from '../review/checks.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { boostChecksFailedPrompt } from '../boost/prompts.js';
import { runMilestoneAudit } from './audit.js';
import {
  formatAuditRework, parseInterviewQuestions, parseTeamworkPlan,
  teamworkInterviewPrompt, teamworkMilestonePrompt, teamworkPlanPrompt,
} from './prompts.js';
import {
  ensureMilestoneCoder, postTeamworkSystemMessage, retireTeamworkReadChild, runTeamworkChildTurn,
  spawnTeamworkReadChild, stopTeamworkChildren, teamworkBranchOf, type TeamworkRunnerDeps,
} from './runner.js';
import {
  activeTeamworkRow, activeTeamworkStatuses, getTeamworkRow, latestTeamworkRow,
  listTeamworkMilestones, parseAuditReport, resetInFlightMilestones, toTeamworkView,
  type InterviewQuestion, type TeamworkMilestoneRow, type TeamworkRunRow, type TeamworkRunView, type TeamworkStatus,
} from './store.js';

export type {
  InterviewQuestion, MilestoneAuditEntry, MilestoneAuditReport, MilestoneStatus,
  TeamworkAuditRole, TeamworkMilestoneView, TeamworkRunView, TeamworkStatus,
} from './store.js';

interface TeamworkAgents {
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
  merge(child: Session, mode: 'merge' | 'squash', onConflict: 'abort' | 'leave', commitMessage?: string): Promise<{ status: string; detail?: string; files?: string[] }>;
  publish(masterId: string): void;
}

interface ActiveTeamwork {
  id: string;
  masterId: string;
  userId: string;
  controller: AbortController;
  childIds: Set<string>;
  pausing?: boolean;
  done?: Promise<void>;
}

const maxCheckRetries = 2;

/**
 * Hub-hosted `/teamwork` milestone-driven engineering team:
 * scoping interview -> formal spec & milestone approval gate -> isolated per-milestone execution ->
 * three-gate independent audit (`critic` + `challenger` + `auditor`) -> merge & advance, with restart-safe resume.
 */
export class TeamworkService {
  private readonly active = new Map<string, ActiveTeamwork>();

  constructor(
    private readonly context: Context,
    private readonly tasks: AgentTasks,
    private readonly reports: ReportDelivery,
    private readonly roster: AgentRoster,
    private readonly agents: TeamworkAgents,
  ) {}

  view(masterId: string): TeamworkRunView | null {
    const row = latestTeamworkRow(this.context, masterId);
    return row ? toTeamworkView(this.context, row) : null;
  }

  private runnerDeps(): TeamworkRunnerDeps {
    return {
      context: this.context,
      tasks: this.tasks,
      reports: this.reports,
      roster: this.roster,
      dispatch: this.agents.dispatch.bind(this.agents),
      stopChild: this.agents.stopChild.bind(this.agents),
    };
  }

  async start(user: User, master: Session, input: { objective: string; skipInterview?: boolean }): Promise<TeamworkRunView> {
    if (this.context.maintenance.isEnabled()) {
      throw new HttpError(503, `系统正在维护中，暂不支持启动 /teamwork：${this.context.maintenance.blockMessage()}`);
    }
    if (master.parent_session_id) throw new HttpError(400, '子智能体对话不能启动 /teamwork');
    if (master.archived_at) throw new HttpError(409, '对话已归档，请先恢复后再使用 /teamwork');
    if (master.agent_mode === 'plan') throw new HttpError(409, '请先切换到 Normal 模式，再使用 /teamwork');
    const objective = input.objective.trim();
    if (!objective) throw new HttpError(400, '请提供团队任务目标');
    const skipInterview = !!input.skipInterview;

    return withResourceLocks(this.context, [`teamwork-start:${master.id}`], async () => {
      if (activeTeamworkRow(this.context, master.id)) {
        throw new HttpError(409, '当前对话已有进行中或待审批/暂停的 /teamwork 任务，请先完成、继续或停止它');
      }
      const id = randomUUID();
      const userMsgId = randomUUID();
      const initialStatus: TeamworkStatus = skipInterview ? 'planning' : 'interviewing';
      this.context.store.transaction(() => {
        this.context.store.run(
          "INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'user',?)",
          userMsgId, master.id, `/teamwork${skipInterview ? ' [skip-interview]' : ''} ${objective}`,
        );
        this.context.store.run(
          `INSERT INTO teamwork_runs(id,master_session_id,objective,skip_interview,status,detail)
           VALUES(?,?,?,?,?,?)`,
          id, master.id, objective, skipInterview ? 1 : 0, initialStatus,
          skipInterview ? '正在扫描项目并起草规格书与里程碑规划…' : '正在分析项目并生成范围访谈问题…',
        );
      });
      this.context.events.emit(user.id, {
        type: 'message', sessionId: master.id,
        payload: this.context.store.get('SELECT * FROM messages WHERE id=?', userMsgId),
      });
      this.launch(user, master, id, entry =>
        skipInterview ? this.runPlanning(user, master, entry) : this.runInterview(user, master, entry));
      this.agents.publish(master.id);
      return toTeamworkView(this.context, getTeamworkRow(this.context, id)!);
    });
  }

  async submitInterview(user: User, masterId: string, runId: string, answers: Record<string, string>): Promise<TeamworkRunView> {
    if (this.context.maintenance.isEnabled()) throw new HttpError(503, '系统正在维护中，暂不支持提交访谈');
    return withResourceLocks(this.context, [`teamwork:${runId}`], async () => {
      const row = this.requireRun(masterId, runId);
      if (row.status !== 'interviewing') throw new HttpError(409, '当前任务不在范围访谈阶段');
      if (this.active.has(runId)) throw new HttpError(409, '访谈问题仍在生成中，请稍候');
      const master = sessionFor(this.context, masterId, user.id);
      this.context.store.run(
        `UPDATE teamwork_runs SET interview_answers=?,status='planning',detail='已收到访谈答复，正在生成正式规格书与里程碑规划…',updated_at=datetime('now') WHERE id=?`,
        JSON.stringify(answers), runId,
      );
      this.launch(user, master, runId, entry => this.runPlanning(user, master, entry));
      this.agents.publish(masterId);
      return toTeamworkView(this.context, getTeamworkRow(this.context, runId)!);
    });
  }

  async reviewPlan(
    user: User,
    masterId: string,
    runId: string,
    input: { action: 'approve' | 'revise'; feedback?: string; specMarkdown?: string },
  ): Promise<TeamworkRunView> {
    if (this.context.maintenance.isEnabled()) throw new HttpError(503, '系统正在维护中，暂不支持操作规划');
    return withResourceLocks(this.context, [`teamwork:${runId}`], async () => {
      const row = this.requireRun(masterId, runId);
      if (row.status !== 'awaiting_approval') throw new HttpError(409, '当前任务不在规划审批阶段');
      if (this.active.has(runId)) throw new HttpError(409, '当前任务正在处理中');
      const master = sessionFor(this.context, masterId, user.id);
      if (input.action === 'revise') {
        const feedback = input.feedback?.trim();
        if (!feedback) throw new HttpError(400, '请填写规划修改意见');
        this.context.store.run(
          `UPDATE teamwork_runs SET status='planning',detail='正在按修改意见修订规格书与里程碑…',updated_at=datetime('now') WHERE id=?`,
          runId,
        );
        this.launch(user, master, runId, entry => this.runPlanning(user, master, entry, feedback));
      } else {
        const milestones = listTeamworkMilestones(this.context, runId);
        if (!milestones.length) throw new HttpError(409, '规划尚未包含可执行里程碑，请先要求修订');
        this.context.store.run(
          `UPDATE teamwork_runs SET spec_markdown=COALESCE(?,spec_markdown),status='executing',detail='规划已批准，开始按里程碑自治推进…',updated_at=datetime('now') WHERE id=?`,
          input.specMarkdown?.trim() || null, runId,
        );
        this.launch(user, master, runId, entry => this.runMilestones(user, master, entry));
      }
      this.agents.publish(masterId);
      return toTeamworkView(this.context, getTeamworkRow(this.context, runId)!);
    });
  }

  async pause(user: User, masterId: string, runId: string): Promise<TeamworkRunView> {
    return withResourceLocks(this.context, [`teamwork:${runId}`], async () => {
      const row = this.requireRun(masterId, runId);
      if (!activeTeamworkStatuses.has(row.status) || row.status === 'paused') return toTeamworkView(this.context, row);
      const entry = this.active.get(runId);
      if (entry) {
        entry.pausing = true;
        entry.controller.abort();
        await stopTeamworkChildren(this.runnerDeps(), user, entry.childIds);
        await entry.done?.catch(() => undefined);
      }
      this.context.store.run(
        `UPDATE teamwork_runs SET status='paused',detail='已手动暂停；点击「断点继续」可从当前里程碑无缝恢复',updated_at=datetime('now') WHERE id=? AND status NOT IN ('completed','stopped')`,
        runId,
      );
      resetInFlightMilestones(this.context, runId);
      this.agents.publish(masterId);
      return toTeamworkView(this.context, getTeamworkRow(this.context, runId)!);
    });
  }

  async resume(user: User, masterId: string, runId: string): Promise<TeamworkRunView> {
    if (this.context.maintenance.isEnabled()) throw new HttpError(503, '系统正在维护中，暂不支持恢复 /teamwork');
    return withResourceLocks(this.context, [`teamwork:${runId}`], async () => {
      const row = this.requireRun(masterId, runId);
      if (row.status !== 'paused') throw new HttpError(409, '只有处于暂停状态的 /teamwork 才能断点继续');
      if (this.active.has(runId)) throw new HttpError(409, '当前任务正在运行中');
      const master = sessionFor(this.context, masterId, user.id);
      const milestones = listTeamworkMilestones(this.context, runId);
      if (!row.skip_interview && !row.interview_questions) {
        this.context.store.run(`UPDATE teamwork_runs SET status='interviewing',detail='恢复生成范围访谈问题…',updated_at=datetime('now') WHERE id=?`, runId);
        this.launch(user, master, runId, entry => this.runInterview(user, master, entry));
      } else if (!row.spec_markdown || !milestones.length) {
        this.context.store.run(`UPDATE teamwork_runs SET status='planning',detail='恢复生成规格书与里程碑规划…',updated_at=datetime('now') WHERE id=?`, runId);
        this.launch(user, master, runId, entry => this.runPlanning(user, master, entry));
      } else {
        this.context.store.run(
          `UPDATE teamwork_milestones SET status='pending',audit_round=0,updated_at=datetime('now')
           WHERE run_id=? AND (status='failed' OR (status NOT IN ('passed','skipped') AND audit_round >= max_audit_rounds))`,
          runId,
        );
        resetInFlightMilestones(this.context, runId);
        this.context.store.run(`UPDATE teamwork_runs SET status='executing',detail='从断点恢复里程碑执行…',updated_at=datetime('now') WHERE id=?`, runId);
        this.launch(user, master, runId, entry => this.runMilestones(user, master, entry));
      }
      this.agents.publish(masterId);
      return toTeamworkView(this.context, getTeamworkRow(this.context, runId)!);
    });
  }

  async stop(user: User, masterId: string, runId: string, reason = '用户已停止 /teamwork 任务'): Promise<TeamworkRunView> {
    return withResourceLocks(this.context, [`teamwork:${runId}`], async () => {
      const row = this.requireRun(masterId, runId);
      if (!activeTeamworkStatuses.has(row.status)) return toTeamworkView(this.context, row);
      const entry = this.active.get(runId);
      if (entry) {
        entry.controller.abort();
        await stopTeamworkChildren(this.runnerDeps(), user, entry.childIds);
        await entry.done?.catch(() => undefined);
      }
      this.context.store.run(
        `UPDATE teamwork_runs SET status='stopped',detail=?,updated_at=datetime('now'),finished_at=datetime('now') WHERE id=?`,
        reason, runId,
      );
      this.agents.publish(masterId);
      return toTeamworkView(this.context, getTeamworkRow(this.context, runId)!);
    });
  }

  async stopAllForMaster(user: User, masterId: string): Promise<void> {
    const active = activeTeamworkRow(this.context, masterId);
    if (active && this.active.has(active.id)) {
      await this.stop(user, masterId, active.id, '已随「全部停止」中止 /teamwork 任务');
    }
  }

  sessionDeleted(id: string): void {
    for (const entry of this.active.values()) {
      if (entry.masterId === id) entry.controller.abort();
    }
  }

  private requireRun(masterId: string, runId: string): TeamworkRunRow {
    const row = getTeamworkRow(this.context, runId);
    if (!row || row.master_session_id !== masterId) throw new HttpError(404, '未找到对应的 /teamwork 任务');
    return row;
  }

  private launch(user: User, master: Session, id: string, task: (entry: ActiveTeamwork) => Promise<void>): void {
    const entry: ActiveTeamwork = { id, masterId: master.id, userId: user.id, controller: new AbortController(), childIds: new Set() };
    this.active.set(id, entry);
    entry.done = task(entry).catch((error: unknown) => {
      if (entry.controller.signal.aborted) {
        if (!entry.pausing) {
          this.context.store.run(
            `UPDATE teamwork_runs SET status='stopped',detail='已中止 /teamwork 任务',updated_at=datetime('now'),finished_at=datetime('now') WHERE id=? AND status NOT IN ('paused','completed')`,
            id,
          );
        }
      } else {
        const message = error instanceof Error ? error.message : String(error);
        this.context.store.run(
          `UPDATE teamwork_runs SET status='paused',detail=?,updated_at=datetime('now') WHERE id=? AND status NOT IN ('stopped','completed')`,
          `阶段异常已自动暂停（可点击「断点继续」重试）：${message}`, id,
        );
        resetInFlightMilestones(this.context, id);
        postTeamworkSystemMessage(this.context, user.id, master.id, `### /teamwork 阶段异常（已暂停保存断点）\n\n原因：${message}`);
      }
      this.agents.publish(master.id);
    }).finally(() => {
      this.active.delete(id);
    });
  }

  private async runInterview(user: User, master: Session, entry: ActiveTeamwork): Promise<void> {
    const deps = this.runnerDeps();
    const row = getTeamworkRow(this.context, entry.id)!;
    const main = projectFor(this.context, master.project_id, user.id);
    const prompt = teamworkInterviewPrompt(row.objective);
    const child = await spawnTeamworkReadChild(deps, user, master, main, `tw-int-${entry.id.slice(0, 6)}-${randomUUID().slice(0, 4)}`.slice(0, 32), 'explorer', prompt);
    entry.childIds.add(child.id);
    try {
      const output = await runTeamworkChildTurn(deps, user, master, child, prompt, entry.controller.signal);
      const questions = parseInterviewQuestions(output);
      this.context.store.run(
        `UPDATE teamwork_runs SET interview_questions=?,status='interviewing',detail='请在「团队」面板回答范围访谈问题，以生成正式规划',updated_at=datetime('now') WHERE id=?`,
        JSON.stringify(questions), entry.id,
      );
      this.agents.publish(master.id);
    } finally {
      retireTeamworkReadChild(this.context, user, child.id);
    }
  }

  private async runPlanning(user: User, master: Session, entry: ActiveTeamwork, revisionFeedback?: string): Promise<void> {
    const deps = this.runnerDeps();
    const row = getTeamworkRow(this.context, entry.id)!;
    const main = projectFor(this.context, master.project_id, user.id);
    const questions = row.interview_questions ? JSON.parse(row.interview_questions) as InterviewQuestion[] : [];
    const answers = row.interview_answers ? JSON.parse(row.interview_answers) as Record<string, string> : {};
    const prompt = teamworkPlanPrompt(row.objective, questions, answers, revisionFeedback, row.spec_markdown);
    const child = await spawnTeamworkReadChild(deps, user, master, main, `tw-plan-${entry.id.slice(0, 6)}-${randomUUID().slice(0, 4)}`.slice(0, 32), 'explorer', prompt);
    entry.childIds.add(child.id);
    try {
      const output = await runTeamworkChildTurn(deps, user, master, child, prompt, entry.controller.signal);
      const plan = parseTeamworkPlan(output, row.objective);
      this.context.store.transaction(() => {
        this.context.store.run('DELETE FROM teamwork_milestones WHERE run_id=?', entry.id);
        plan.milestones.forEach((milestone, index) => {
          this.context.store.run(
            `INSERT INTO teamwork_milestones(id,run_id,seq,title,scope,acceptance,checks,status)
             VALUES(?,?,?,?,?,?,?,'pending')`,
            randomUUID(), entry.id, index + 1, milestone.title, milestone.scope, milestone.acceptance, milestone.checks ?? null,
          );
        });
        this.context.store.run(
          `UPDATE teamwork_runs SET spec_markdown=?,status='awaiting_approval',detail='规格书与里程碑规划已就绪，请在「团队」面板审批后启动执行',updated_at=datetime('now') WHERE id=?`,
          plan.specMarkdown, entry.id,
        );
      });
      this.agents.publish(master.id);
    } finally {
      retireTeamworkReadChild(this.context, user, child.id);
    }
  }

  private async runMilestones(user: User, master: Session, entry: ActiveTeamwork): Promise<void> {
    const signal = entry.controller.signal;
    const main = projectFor(this.context, master.project_id, user.id);
    const defaultChecks = projectChecks(this.context, main);

    while (!signal.aborted) {
      const run = getTeamworkRow(this.context, entry.id)!;
      const milestones = listTeamworkMilestones(this.context, entry.id);
      const next = milestones.find(item => item.status !== 'passed' && item.status !== 'skipped');
      if (!next) {
        const summary = `全部 ${milestones.length} 个里程碑已通过三方独立审计并完成交付。`;
        this.context.store.run(
          `UPDATE teamwork_runs SET status='completed',current_milestone_seq=NULL,summary=?,detail=?,updated_at=datetime('now'),finished_at=datetime('now') WHERE id=?`,
          summary, summary, entry.id,
        );
        postTeamworkSystemMessage(this.context, user.id, master.id, [
          `### /teamwork 全部里程碑已验收完成（${milestones.length}/${milestones.length}）`,
          '',
          `**目标**：${run.objective}`,
          '',
          ...milestones.map(item => `- **M${item.seq} ${item.title}**：${item.summary || '已通过 Critic / Challenger / Auditor 三方审计'}`),
        ].join('\n'));
        this.agents.publish(master.id);
        return;
      }

      const priorSummaries = milestones
        .filter(item => item.status === 'passed')
        .map(item => `- M${item.seq} (${item.title}): ${item.summary || 'Completed & verified'}`);
      const ok = await this.executeOneMilestone(user, master, main, run, next, priorSummaries, defaultChecks, entry);
      if (!ok) return;
    }
  }

  private async executeOneMilestone(
    user: User,
    master: Session,
    main: Project,
    run: TeamworkRunRow,
    milestone: TeamworkMilestoneRow,
    priorSummaries: string[],
    defaultChecks: string | null,
    entry: ActiveTeamwork,
  ): Promise<boolean> {
    const deps = this.runnerDeps();
    const signal = entry.controller.signal;
    const checksCommand = milestone.checks?.trim() || defaultChecks;
    this.context.store.run(
      `UPDATE teamwork_runs SET status='executing',current_milestone_seq=?,detail=?,updated_at=datetime('now') WHERE id=?`,
      milestone.seq, `正在执行里程碑 M${milestone.seq}：${milestone.title}`, run.id,
    );
    this.agents.publish(master.id);

    const coder = await ensureMilestoneCoder(deps, user, master, main, run, milestone);
    entry.childIds.add(coder.id);
    const previousAudit = parseAuditReport(milestone.audit_report);
    let reworkFeedback: string | undefined = previousAudit && !previousAudit.passed ? formatAuditRework(previousAudit) : undefined;
    let lastCoderReport = '';
    const maxRounds = Math.max(1, milestone.max_audit_rounds);
    const startRound = milestone.audit_round >= maxRounds ? 1 : Math.max(1, milestone.audit_round + 1);

    for (let round = startRound; round <= maxRounds; round++) {
      if (signal.aborted) return false;
      this.context.store.run(`UPDATE teamwork_runs SET status='executing',detail=?,updated_at=datetime('now') WHERE id=?`,
        `M${milestone.seq} 第 ${round}/${maxRounds} 轮编码实施中…`, run.id);
      this.context.store.run(`UPDATE teamwork_milestones SET status='executing',audit_round=?,updated_at=datetime('now') WHERE id=?`, round, milestone.id);
      this.agents.publish(master.id);

      lastCoderReport = await runTeamworkChildTurn(
        deps, user, master, coder, teamworkMilestonePrompt(run, milestone, priorSummaries, reworkFeedback), signal,
      );
      if (signal.aborted) return false;

      let checksNote: string | undefined;
      if (checksCommand) {
        const coderProject = projectFor(this.context, coder.project_id, user.id);
        for (let attempt = 0; attempt <= maxCheckRetries; attempt++) {
          const outcome = await runDeliveryChecks(this.context, coderProject, checksCommand, signal);
          if (signal.aborted) return false;
          if (outcome.ok) {
            checksNote = `Passed \`${checksCommand}\` in ${outcome.seconds}s.`;
            break;
          }
          if (attempt >= maxCheckRetries) {
            checksNote = `Failed \`${checksCommand}\` (exit ${outcome.exitCode}):\n${outcome.output.slice(-2000)}`;
            break;
          }
          lastCoderReport = await runTeamworkChildTurn(deps, user, master, coder, boostChecksFailedPrompt(checksCommand, outcome), signal);
        }
      }

      if (signal.aborted) return false;
      this.context.store.run(`UPDATE teamwork_runs SET status='auditing',detail=?,updated_at=datetime('now') WHERE id=?`,
        `M${milestone.seq} 第 ${round}/${maxRounds} 轮独立审计中（Critic / Challenger / Auditor）…`, run.id);
      this.context.store.run(`UPDATE teamwork_milestones SET status='auditing',updated_at=datetime('now') WHERE id=?`, milestone.id);
      this.agents.publish(master.id);

      const branchInfo = teamworkBranchOf(this.context, coder);
      const auditReport = await runMilestoneAudit(
        {
          context: this.context,
          tasks: this.tasks,
          spawnReadChild: (u, m, p, name, profile, prompt) => spawnTeamworkReadChild(deps, u, m, p, name, profile, prompt),
          runAndRead: (u, m, child, prompt, sig) => runTeamworkChildTurn(deps, u, m, child, prompt, sig),
          retireReadChild: (u, childId) => retireTeamworkReadChild(this.context, u, childId),
          trackChild: childId => entry.childIds.add(childId),
        },
        { user, master, main, run, milestone, round, branch: branchInfo.branch, base: branchInfo.base, checksNote, signal },
      );
      if (signal.aborted) return false;
      this.context.store.run(
        `UPDATE teamwork_milestones SET audit_report=?,updated_at=datetime('now') WHERE id=?`,
        JSON.stringify(auditReport), milestone.id,
      );

      if (auditReport.passed) {
        let mergeNote = '已通过三方审计';
        if (coder.agent_isolation === 'worktree') {
          const merged = await this.agents.merge(coder, 'merge', 'abort', `feat(teamwork): complete M${milestone.seq} ${milestone.title}`);
          if (merged.status !== 'merged') {
            resetInFlightMilestones(this.context, run.id);
            this.context.store.run(
              `UPDATE teamwork_runs SET status='paused',detail=?,updated_at=datetime('now') WHERE id=?`,
              `里程碑 M${milestone.seq} 审计已通过但合并存在冲突（${merged.files?.join('、') || merged.detail || ''}），请处理后点击「断点继续」`, run.id,
            );
            this.agents.publish(master.id);
            return false;
          }
          mergeNote = '已通过三方审计并合并入主干';
        }
        const shortSummary = `${mergeNote}（第 ${round} 轮）· ${lastCoderReport.replace(/\s+/g, ' ').slice(0, 140)}`;
        this.context.store.run(`UPDATE teamwork_milestones SET status='passed',summary=?,updated_at=datetime('now') WHERE id=?`, shortSummary, milestone.id);
        postTeamworkSystemMessage(this.context, user.id, master.id, `**[/teamwork M${milestone.seq} 已验收通过]** ${milestone.title} — ${mergeNote}。`);
        this.agents.publish(master.id);
        return true;
      }

      if (round >= maxRounds) {
        this.context.store.run(`UPDATE teamwork_milestones SET status='failed',updated_at=datetime('now') WHERE id=?`, milestone.id);
        this.context.store.run(
          `UPDATE teamwork_runs SET status='paused',detail=?,updated_at=datetime('now') WHERE id=?`,
          `里程碑 M${milestone.seq} 经 ${maxRounds} 轮三方审计仍有阻断项，已暂停待人工核查`, run.id,
        );
        postTeamworkSystemMessage(this.context, user.id, master.id, [
          `### /teamwork 里程碑 M${milestone.seq} 审计未通过（已暂停保存断点）`,
          '',
          formatAuditRework(auditReport),
        ].join('\n'));
        this.agents.publish(master.id);
        return false;
      }
      reworkFeedback = formatAuditRework(auditReport);
    }
    if (!signal.aborted) {
      throw new Error(`里程碑 M${milestone.seq} 未能启动执行轮次（round=${startRound}/${maxRounds}）`);
    }
    return false;
  }
}
