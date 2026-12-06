import { randomUUID } from 'node:crypto';
import { projectFor, sessionFor, withResourceLocks, type Context } from '../../context.js';
import { HttpError, type Session, type User } from '../../models.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { ReportDelivery } from '../reports.js';
import { projectChecks } from '../review/checks.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import {
  coderCompletedBoostRound, ensureBoostCoder, reconstructBoostReworkFeedback,
  resolveBoostDiagnosis, runBoostChallengeRound, runBoostChecksWithFix, setBoostPhase,
} from './phases.js';
import {
  boostFinalMessage, boostImplementPrompt, boostResumeImplementPrompt,
  formatReworkFeedback, parseBoostVerdict,
} from './prompts.js';
import {
  boostBranchOf, findBoostRoundReviewer, latestCompletedChildReport, postBoostSystemMessage,
  runAndReadBoostChild, stopBoostChildren, waitForBoostChild, type BoostRunnerDeps,
} from './runner.js';
import {
  appendBoostEvent, getBoostRow, latestBoostRow, resolveBoostPhase, runningBoostRow, toBoostView,
  type BoostRunRow, type BoostRunView, type BoostStatus,
} from './store.js';

export type { BoostEvent, BoostPhase, BoostRunView, BoostStatus } from './store.js';

interface BoostAgents {
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
  publish(masterId: string): void;
}

interface ActiveBoost {
  id: string;
  masterId: string;
  userId: string;
  controller: AbortController;
  childIds: Set<string>;
  done?: Promise<void>;
}

/**
 * Hub-hosted `/boost` deep-reasoning & adversarial verification pipeline:
 * explorer (root-cause investigation) -> coder (isolated worktree) -> parallel verifier + challenger (falsification),
 * with automatic rework rounds and checkpoint resume across timeouts/failures/restarts.
 */
export class BoostService {
  private readonly active = new Map<string, ActiveBoost>();

  constructor(
    private readonly context: Context,
    private readonly tasks: AgentTasks,
    private readonly reports: ReportDelivery,
    private readonly roster: AgentRoster,
    private readonly agents: BoostAgents,
  ) {}

  view(masterId: string): BoostRunView | null {
    const row = latestBoostRow(this.context, masterId);
    return row ? toBoostView(this.context, row) : null;
  }

  private runnerDeps(): BoostRunnerDeps {
    return {
      context: this.context,
      tasks: this.tasks,
      reports: this.reports,
      roster: this.roster,
      dispatch: this.agents.dispatch.bind(this.agents),
      stopChild: this.agents.stopChild.bind(this.agents),
      publish: this.agents.publish.bind(this.agents),
    };
  }

  async start(user: User, master: Session, input: { problem: string; maxRounds?: number }): Promise<BoostRunView> {
    if (this.context.maintenance.isEnabled()) {
      throw new HttpError(503, `系统正在维护中，暂不支持启动 /boost：${this.context.maintenance.blockMessage()}`);
    }
    if (master.parent_session_id) throw new HttpError(400, '子智能体对话不能启动 /boost');
    if (master.archived_at) throw new HttpError(409, '对话已归档，请先恢复后再使用 /boost');
    if (master.agent_mode === 'plan') throw new HttpError(409, '请先切换到 Normal 模式，再使用 /boost');
    const problem = input.problem.trim();
    if (!problem) throw new HttpError(400, '请提供要深度攻关的问题描述');
    const maxRounds = Math.min(3, Math.max(1, Math.trunc(input.maxRounds ?? 2)));

    return withResourceLocks(this.context, [`boost-start:${master.id}`], async () => {
      if (runningBoostRow(this.context, master.id)) {
        throw new HttpError(409, '当前对话已有进行中的 /boost 攻关，请等待结束或先停止');
      }
      const id = randomUUID();
      const userMsgId = randomUUID();
      this.context.store.transaction(() => {
        this.context.store.run(
          "INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'user',?)",
          userMsgId, master.id, `/boost${maxRounds !== 2 ? ` [rounds=${maxRounds}]` : ''} ${problem}`,
        );
        this.context.store.run(
          `INSERT INTO boost_runs(id,master_session_id,problem,status,phase,round,max_rounds)
           VALUES(?,?,?,'running','investigating',1,?)`,
          id, master.id, problem, maxRounds,
        );
      });
      this.context.events.emit(user.id, {
        type: 'message',
        sessionId: master.id,
        payload: this.context.store.get('SELECT * FROM messages WHERE id=?', userMsgId),
      });
      appendBoostEvent(this.context, id, {
        phase: 'investigating',
        role: 'system',
        round: 1,
        message: `启动深度攻关（最多 ${maxRounds} 轮反证返工）`,
      });
      const row = getBoostRow(this.context, id)!;
      this.launch(user, master, row, false);
      this.agents.publish(master.id);
      return toBoostView(this.context, getBoostRow(this.context, id)!);
    });
  }

  async resume(user: User, masterId: string, boostId: string): Promise<BoostRunView> {
    if (this.context.maintenance.isEnabled()) {
      throw new HttpError(503, `系统正在维护中，暂不支持重试 /boost：${this.context.maintenance.blockMessage()}`);
    }
    return withResourceLocks(this.context, [`boost-start:${masterId}`], async () => {
      const row = getBoostRow(this.context, boostId);
      if (!row || row.master_session_id !== masterId) throw new HttpError(404, '未找到对应的 /boost 攻关记录');
      if (row.status === 'running' || this.active.has(boostId)) throw new HttpError(409, '当前 /boost 攻关仍在运行中');
      if (row.status === 'completed') throw new HttpError(409, '该 /boost 攻关已通过验收，无需重试');
      if (row.status === 'escalated') throw new HttpError(409, '该 /boost 攻关已达最大轮次待人工裁决，可直接合并或重新发起');
      if (runningBoostRow(this.context, masterId)) {
        throw new HttpError(409, '当前对话已有进行中的 /boost 攻关，请等待结束或先停止');
      }
      const master = sessionFor(this.context, masterId, user.id);
      if (master.parent_session_id) throw new HttpError(400, '子智能体对话不能启动 /boost');
      if (master.archived_at) throw new HttpError(409, '对话已归档，请先恢复后再重试 /boost');
      if (master.agent_mode === 'plan') throw new HttpError(409, '请先切换到 Normal 模式，再重试 /boost');

      const resumePhase = resolveBoostPhase(this.context, row);
      const resumeRound = Math.max(1, Math.min(row.max_rounds, row.round || 1));
      this.context.store.run(
        `UPDATE boost_runs SET status='running',phase=?,round=?,detail=NULL,finished_at=NULL,updated_at=datetime('now') WHERE id=?`,
        resumePhase, resumeRound, boostId,
      );
      appendBoostEvent(this.context, boostId, {
        phase: resumePhase,
        role: 'system',
        round: resumeRound,
        message: '从断点恢复 /boost 攻关，自动检查并复用已完成阶段成果',
      });
      const refreshed = getBoostRow(this.context, boostId)!;
      this.launch(user, master, refreshed, true);
      this.agents.publish(masterId);
      return toBoostView(this.context, getBoostRow(this.context, boostId)!);
    });
  }

  async stop(user: User, masterId: string, boostId: string, reason = '用户已停止 /boost 攻关；可点击「断点重试」继续'): Promise<BoostRunView> {
    const row = getBoostRow(this.context, boostId);
    if (!row || row.master_session_id !== masterId) throw new HttpError(404, '未找到对应的 /boost 攻关记录');
    if (row.status !== 'running') return toBoostView(this.context, row);
    const entry = this.active.get(boostId);
    if (entry) {
      entry.controller.abort();
      await stopBoostChildren(this.runnerDeps(), user, entry.childIds);
      await entry.done?.catch(() => undefined);
    } else {
      this.finishRow(boostId, 'stopped', reason);
      this.agents.publish(masterId);
    }
    return toBoostView(this.context, getBoostRow(this.context, boostId)!);
  }

  async stopAllForMaster(user: User, masterId: string): Promise<void> {
    const row = runningBoostRow(this.context, masterId);
    if (row) await this.stop(user, masterId, row.id, '已随「全部停止」中止 /boost 攻关；可点击「断点重试」继续');
  }

  sessionDeleted(id: string): void {
    for (const entry of this.active.values()) {
      if (entry.masterId === id) entry.controller.abort();
    }
  }

  private launch(user: User, master: Session, row: BoostRunRow, isResume: boolean): void {
    const entry: ActiveBoost = { id: row.id, masterId: master.id, userId: user.id, controller: new AbortController(), childIds: new Set() };
    this.active.set(row.id, entry);
    entry.done = this.run(user, master, entry, row, isResume).finally(() => {
      this.active.delete(row.id);
    });
  }

  private async run(user: User, master: Session, entry: ActiveBoost, initialRow: BoostRunRow, isResume: boolean): Promise<void> {
    const deps = this.runnerDeps();
    const { id, controller, childIds } = entry;
    const signal = controller.signal;
    const tag = id.slice(0, 6);
    const problem = initialRow.problem;
    const maxRounds = initialRow.max_rounds;
    const startRound = isResume ? Math.max(1, Math.min(maxRounds, initialRow.round || 1)) : 1;
    const main = projectFor(this.context, master.project_id, user.id);
    const checksCommand = projectChecks(this.context, main);

    try {
      const diagnosis = await resolveBoostDiagnosis(deps, {
        user, master, main, boostId: id, childIds, initialRow, tag, isResume, signal,
      });
      if (signal.aborted) throw new Error('已取消');

      const { coder, reused: reusedCoder } = await ensureBoostCoder(deps, {
        user, master, main, boostId: id, childIds, initialRow, tag,
      });
      let reworkFeedback: string | undefined;
      let lastCoderReport = latestCompletedChildReport(this.context, this.tasks, coder.id).report;

      for (let round = startRound; round <= maxRounds; round++) {
        if (signal.aborted) throw new Error('已取消');
        const resumingRound = isResume && reusedCoder && round === startRound;
        const existingVerifier = resumingRound
          ? findBoostRoundReviewer(this.context, master.id, tag, 'ver', round, initialRow.verifier_session_id)
          : undefined;
        const existingChallenger = resumingRound
          ? findBoostRoundReviewer(this.context, master.id, tag, 'chal', round, initialRow.challenger_session_id)
          : undefined;
        const alreadyInChallenge = !!(existingVerifier || existingChallenger);
        const coderDoneForRound = resumingRound && (alreadyInChallenge || coderCompletedBoostRound(deps, coder, master.id, tag, round));

        let checksNote: string | undefined;
        if (coderDoneForRound) {
          if (alreadyInChallenge) {
            appendBoostEvent(this.context, id, {
              phase: 'challenging',
              role: 'coder',
              round,
              message: `第 ${round} 轮编码已完成，跳过重复实施直接恢复审查与反证`,
            });
          } else {
            appendBoostEvent(this.context, id, {
              phase: 'implementing',
              role: 'coder',
              round,
              message: `第 ${round} 轮编码子对话已完成，直接进入交付检查与审查`,
            });
            checksNote = await runBoostChecksWithFix(deps, {
              user, master, coder, boostId: id, round, checksCommand, signal,
              onReport: report => { lastCoderReport = report; },
            });
          }
          this.agents.publish(master.id);
        } else {
          if (isResume && round === startRound && round > 1 && !reworkFeedback) {
            reworkFeedback = reconstructBoostReworkFeedback(deps, master.id, tag, round - 1);
          }
          setBoostPhase(this.context, id, 'implementing', round);
          const liveCoderTask = this.tasks.running(coder.id)[0];
          if (resumingRound && liveCoderTask && this.context.agents.isBusy(coder.id)) {
            appendBoostEvent(this.context, id, {
              phase: 'implementing',
              role: 'coder',
              round,
              message: `第 ${round} 轮：接入仍在运行的 ${coder.agent_name} 继续等待完成`,
            });
            this.agents.publish(master.id);
            lastCoderReport = await waitForBoostChild(deps, user, coder, liveCoderTask.id, signal);
          } else {
            if (liveCoderTask || this.context.agents.isBusy(coder.id)) {
              await this.agents.stopChild(user, coder).catch(() => undefined);
            }
            const continuingExisting = resumingRound && !!this.tasks.latest(coder.id);
            appendBoostEvent(this.context, id, {
              phase: 'implementing',
              role: 'coder',
              round,
              message: continuingExisting
                ? `第 ${round} 轮：在原隔离工作区继续推进 ${coder.agent_name}`
                : round === 1
                  ? `第 1 轮：${coder.agent_name} 在隔离工作区实施修复`
                  : `第 ${round} 轮：根据审查与反证发现交回 ${coder.agent_name} 返工`,
            });
            this.agents.publish(master.id);
            const prompt = continuingExisting
              ? boostResumeImplementPrompt(problem, diagnosis, round, reworkFeedback)
              : boostImplementPrompt(problem, diagnosis, round, reworkFeedback);
            lastCoderReport = await runAndReadBoostChild(deps, user, master, coder, prompt, signal);
          }
          if (signal.aborted) throw new Error('已取消');
          checksNote = await runBoostChecksWithFix(deps, {
            user, master, coder, boostId: id, round, checksCommand, signal,
            onReport: report => { lastCoderReport = report; },
          });
        }

        if (signal.aborted) throw new Error('已取消');
        setBoostPhase(this.context, id, 'challenging', round);
        const branchInfo = boostBranchOf(this.context, coder);
        const { verifierText, challengerText } = await runBoostChallengeRound(deps, {
          user, master, main, childIds, boostId: id, tag, problem, diagnosis, round,
          branch: branchInfo.branch, base: branchInfo.base, checksNote,
          existingVerifier, existingChallenger, signal,
        });
        if (signal.aborted) throw new Error('已取消');

        const verifierVerdict = parseBoostVerdict(verifierText);
        const challengerVerdict = parseBoostVerdict(challengerText);
        const passed = verifierVerdict.verdict === 'PASS' && challengerVerdict.verdict === 'PASS';
        if (passed || round >= maxRounds) {
          const finalStatus: 'completed' | 'escalated' = passed ? 'completed' : 'escalated';
          const summary = passed
            ? `第 ${round} 轮通过常规验收与对抗反证${branchInfo.branch ? `（分支 ${branchInfo.branch} 待合并）` : ''}`
            : `已达最大 ${maxRounds} 轮仍存在未决阻断项，请人工裁决`;
          this.finishRow(id, finalStatus, summary, summary);
          postBoostSystemMessage(this.context, user.id, master.id, boostFinalMessage({
            status: finalStatus,
            problem,
            round,
            maxRounds,
            branch: branchInfo.branch,
            coderName: coder.agent_name,
            coderReport: lastCoderReport,
            verifier: verifierVerdict,
            challenger: challengerVerdict,
          }));
          this.agents.publish(master.id);
          return;
        }
        reworkFeedback = formatReworkFeedback(verifierVerdict, challengerVerdict, verifierText, challengerText);
      }
    } catch (error) {
      const current = getBoostRow(this.context, id);
      const currentPhase = current?.phase ?? 'investigating';
      const currentRound = current?.round ?? startRound;
      if (signal.aborted) {
        this.finishRow(id, 'stopped', '已中止 /boost 攻关；可点击「断点重试」继续');
      } else {
        const message = error instanceof Error ? error.message : String(error);
        appendBoostEvent(this.context, id, { phase: currentPhase, role: 'system', round: currentRound, message: `攻关异常：${message}` });
        this.finishRow(id, 'error', message);
        postBoostSystemMessage(this.context, user.id, master.id, `### /boost 深度攻关失败\n\n原因：${message}\n\n可在上方「攻关」面板点击「断点重试」从当前阶段继续。`);
      }
      this.agents.publish(master.id);
    }
  }

  private finishRow(id: string, status: BoostStatus, detail: string, summary?: string): void {
    const keepPhase = status === 'error' || status === 'stopped';
    this.context.store.run(
      keepPhase
        ? `UPDATE boost_runs SET status=?,detail=?,summary=COALESCE(?,summary),
           updated_at=datetime('now'),finished_at=datetime('now') WHERE id=? AND status='running'`
        : `UPDATE boost_runs SET status=?,phase='finished',detail=?,summary=COALESCE(?,summary),
           updated_at=datetime('now'),finished_at=datetime('now') WHERE id=? AND status='running'`,
      status, detail, summary ?? null, id,
    );
  }
}
