import { randomUUID } from 'node:crypto';
import { projectFor, withResourceLocks, type Context } from '../../context.js';
import { HttpError, type Project, type Session, type User } from '../../models.js';
import { setSessionArchived } from '../../routes/sessions.js';
import { assertChildRoom, availableEngines, createChild, type Placement } from '../children.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { ReportDelivery } from '../reports.js';
import { projectChecks, runDeliveryChecks } from '../review/checks.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { toolInputs } from '../tools.js';
import {
  boostChallengePrompt, boostChecksFailedPrompt, boostFinalMessage, boostImplementPrompt,
  boostInvestigatePrompt, boostVerifyPrompt, formatReworkFeedback, parseBoostVerdict,
} from './prompts.js';
import {
  appendBoostEvent, getBoostRow, latestBoostRow, runningBoostRow, toBoostView,
  type BoostPhase, type BoostRunView, type BoostStatus,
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

const phaseTimeoutMs = 45 * 60_000;
const maxCheckRetries = 2;

/**
 * Hub-hosted `/boost` deep-reasoning & adversarial verification pipeline:
 * explorer (root-cause investigation) -> coder (isolated worktree) -> parallel verifier + challenger (falsification),
 * with automatic rework rounds on Blocker/High findings.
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
          userMsgId,
          master.id,
          `/boost${maxRounds !== 2 ? ` [rounds=${maxRounds}]` : ''} ${problem}`,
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
      const entry: ActiveBoost = { id, masterId: master.id, userId: user.id, controller: new AbortController(), childIds: new Set() };
      this.active.set(id, entry);
      entry.done = this.run(user, master, entry, problem, maxRounds).finally(() => {
        this.active.delete(id);
      });
      this.agents.publish(master.id);
      return toBoostView(this.context, getBoostRow(this.context, id)!);
    });
  }

  async stop(user: User, masterId: string, boostId: string, reason = '用户已停止 /boost 攻关'): Promise<BoostRunView> {
    const row = getBoostRow(this.context, boostId);
    if (!row || row.master_session_id !== masterId) throw new HttpError(404, '未找到对应的 /boost 攻关记录');
    if (row.status !== 'running') return toBoostView(this.context, row);
    const entry = this.active.get(boostId);
    if (entry) {
      entry.controller.abort();
      await this.stopChildren(user, entry);
      await entry.done?.catch(() => undefined);
    } else {
      this.finishRow(boostId, 'stopped', reason);
      this.agents.publish(masterId);
    }
    return toBoostView(this.context, getBoostRow(this.context, boostId)!);
  }

  async stopAllForMaster(user: User, masterId: string): Promise<void> {
    const row = runningBoostRow(this.context, masterId);
    if (row) await this.stop(user, masterId, row.id, '已随「全部停止」中止 /boost 攻关');
  }

  sessionDeleted(id: string): void {
    for (const entry of this.active.values()) {
      if (entry.masterId === id) entry.controller.abort();
    }
  }

  private async run(user: User, master: Session, entry: ActiveBoost, problem: string, maxRounds: number): Promise<void> {
    const { id, controller } = entry;
    const signal = controller.signal;
    const tag = id.slice(0, 6);
    const main = projectFor(this.context, master.project_id, user.id);
    const checksCommand = projectChecks(this.context, main);

    try {
      // Phase 1: Deep investigation with read-only explorer.
      const explorer = await this.spawnChild(user, master, main, {
        name: `boost-exp-${tag}`,
        profile: 'explorer',
        access: 'read',
        isolation: 'shared',
        ephemeral: true,
        prompt: problem,
      });
      entry.childIds.add(explorer.id);
      this.context.store.run("UPDATE boost_runs SET explorer_session_id=?,updated_at=datetime('now') WHERE id=?", explorer.id, id);
      appendBoostEvent(this.context, id, { phase: 'investigating', role: 'explorer', round: 1, message: `已派发 ${explorer.agent_name} 深度取证` });
      this.agents.publish(master.id);

      const diagnosis = await this.runAndRead(user, master, explorer, boostInvestigatePrompt(problem), signal);
      this.retireReadChild(user, explorer.id);
      if (signal.aborted) throw new Error('已取消');
      appendBoostEvent(this.context, id, { phase: 'investigating', role: 'explorer', round: 1, message: '根因取证完成，进入隔离实施阶段' });

      // Phase 2 & 3: Implementation -> Checks -> Parallel Verifier + Challenger loop.
      const coder = await this.spawnChild(user, master, main, {
        name: `boost-code-${tag}`,
        profile: 'coder',
        access: 'write',
        isolation: 'worktree',
        ephemeral: false,
        prompt: problem,
      });
      entry.childIds.add(coder.id);
      this.context.store.run("UPDATE boost_runs SET coder_session_id=?,updated_at=datetime('now') WHERE id=?", coder.id, id);

      let reworkFeedback: string | undefined;
      let lastCoderReport = '';
      for (let round = 1; round <= maxRounds; round++) {
        if (signal.aborted) throw new Error('已取消');
        this.setPhase(id, 'implementing', round);
        appendBoostEvent(this.context, id, {
          phase: 'implementing',
          role: 'coder',
          round,
          message: round === 1 ? `第 1 轮：${coder.agent_name} 在隔离工作区实施修复` : `第 ${round} 轮：根据审查与反证发现交回 ${coder.agent_name} 返工`,
        });
        this.agents.publish(master.id);

        lastCoderReport = await this.runAndRead(user, master, coder, boostImplementPrompt(problem, diagnosis, round, reworkFeedback), signal);
        if (signal.aborted) throw new Error('已取消');

        // Run configured delivery checks on coder's checkout before independent verification.
        let checksNote: string | undefined;
        if (checksCommand) {
          const coderProject = projectFor(this.context, coder.project_id, user.id);
          for (let attempt = 0; attempt <= maxCheckRetries; attempt++) {
            appendBoostEvent(this.context, id, {
              phase: 'implementing',
              role: 'checks',
              round,
              message: `执行交付检查：${checksCommand}`,
            });
            this.agents.publish(master.id);
            const outcome = await runDeliveryChecks(this.context, coderProject, checksCommand, signal);
            if (signal.aborted) throw new Error('已取消');
            if (outcome.ok) {
              checksNote = `Passed \`${checksCommand}\` in ${outcome.seconds}s.`;
              appendBoostEvent(this.context, id, { phase: 'implementing', role: 'checks', round, message: `交付检查通过（${outcome.seconds}s）` });
              break;
            }
            appendBoostEvent(this.context, id, {
              phase: 'implementing',
              role: 'checks',
              round,
              message: `交付检查失败（exit ${outcome.exitCode}）${attempt < maxCheckRetries ? '，退回编码返工' : ''}`,
            });
            this.agents.publish(master.id);
            if (attempt >= maxCheckRetries) {
              checksNote = `Failed \`${checksCommand}\` (exit ${outcome.exitCode}):\n${outcome.output.slice(-2000)}`;
              break;
            }
            lastCoderReport = await this.runAndRead(user, master, coder, boostChecksFailedPrompt(checksCommand, outcome), signal);
          }
        }

        if (signal.aborted) throw new Error('已取消');
        this.setPhase(id, 'challenging', round);
        const branchInfo = this.branchOf(coder);
        const verifier = await this.spawnChild(user, master, main, {
          name: `boost-ver-${tag}-r${round}`.slice(0, 32),
          profile: 'verifier',
          access: 'read',
          isolation: 'shared',
          ephemeral: true,
          prompt: problem,
        });
        const challenger = await this.spawnChild(user, master, main, {
          name: `boost-chal-${tag}-r${round}`.slice(0, 32),
          profile: 'challenger',
          access: 'read',
          isolation: 'shared',
          ephemeral: true,
          prompt: problem,
        });
        entry.childIds.add(verifier.id);
        entry.childIds.add(challenger.id);
        this.context.store.run(
          "UPDATE boost_runs SET verifier_session_id=?,challenger_session_id=?,updated_at=datetime('now') WHERE id=?",
          verifier.id, challenger.id, id,
        );
        appendBoostEvent(this.context, id, {
          phase: 'challenging',
          role: 'challenger',
          round,
          message: `并行启动独立验收（${verifier.agent_name}）与对抗反证（${challenger.agent_name}）`,
        });
        this.agents.publish(master.id);

        const [verifierText, challengerText] = await Promise.all([
          this.runAndRead(user, master, verifier, boostVerifyPrompt(problem, branchInfo.branch, branchInfo.base, checksNote), signal),
          this.runAndRead(user, master, challenger, boostChallengePrompt(problem, branchInfo.branch, branchInfo.base, diagnosis), signal),
        ]);
        this.retireReadChild(user, verifier.id);
        this.retireReadChild(user, challenger.id);
        if (signal.aborted) throw new Error('已取消');

        const verifierVerdict = parseBoostVerdict(verifierText);
        const challengerVerdict = parseBoostVerdict(challengerText);
        appendBoostEvent(this.context, id, {
          phase: 'challenging',
          role: 'verifier',
          round,
          message: `Verifier：${verifierVerdict.verdict} — ${verifierVerdict.summary}`,
        });
        appendBoostEvent(this.context, id, {
          phase: 'challenging',
          role: 'challenger',
          round,
          message: `Challenger：${challengerVerdict.verdict} — ${challengerVerdict.summary}`,
        });

        const passed = verifierVerdict.verdict === 'PASS' && challengerVerdict.verdict === 'PASS';
        if (passed || round >= maxRounds) {
          const finalStatus: 'completed' | 'escalated' = passed ? 'completed' : 'escalated';
          const summary = passed
            ? `第 ${round} 轮通过常规验收与对抗反证${branchInfo.branch ? `（分支 ${branchInfo.branch} 待合并）` : ''}`
            : `已达最大 ${maxRounds} 轮仍存在未决阻断项，请人工裁决`;
          this.finishRow(id, finalStatus, summary, summary);
          this.postSystemMessage(user.id, master.id, boostFinalMessage({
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
      if (signal.aborted) {
        this.finishRow(id, 'stopped', '已中止 /boost 攻关');
      } else {
        const message = error instanceof Error ? error.message : String(error);
        appendBoostEvent(this.context, id, { phase: 'finished', role: 'system', round: getBoostRow(this.context, id)?.round ?? 1, message: `攻关异常：${message}` });
        this.finishRow(id, 'error', message);
        this.postSystemMessage(user.id, master.id, `### /boost 深度攻关失败\n\n原因：${message}`);
      }
      this.agents.publish(master.id);
    }
  }

  private async spawnChild(
    user: User,
    master: Session,
    main: Project,
    options: { name: string; profile: string; access: 'read' | 'write'; isolation: 'shared' | 'worktree'; ephemeral: boolean; prompt: string },
  ): Promise<Session> {
    const engines = availableEngines(this.context, user.id);
    const resolved = this.roster.resolve(master, toolInputs.start_agent.parse({
      name: options.name,
      profile: options.profile,
      access: options.access,
      isolation: options.isolation,
      ephemeral: options.ephemeral,
      prompt: options.prompt,
      notify: false,
    }), engines);
    assertChildRoom(this.context, this.tasks, user, master, {
      access: resolved.access,
      isolation: options.isolation,
      directory: null,
    });
    let placement: Placement = { project: main, directory: null, isolation: 'shared' };
    if (options.isolation === 'worktree' && this.context.worktrees) {
      const worktree = await this.context.worktrees.create(main, master, resolved.name, null);
      if (worktree) {
        placement = { project: worktree.project, directory: worktree.directory, isolation: 'worktree' };
      } else {
        assertChildRoom(this.context, this.tasks, user, master, { access: resolved.access, isolation: 'shared', directory: null });
      }
    }
    try {
      return await createChild(this.context, user, master, { ...resolved, access: options.access }, placement);
    } catch (error) {
      if (placement.isolation === 'worktree' && this.context.worktrees) {
        await this.context.worktrees.release(placement.project).catch(() => undefined);
        this.context.store.run('DELETE FROM projects WHERE id=?', placement.project.id);
      }
      throw error;
    }
  }

  private async runAndRead(user: User, master: Session, child: Session, prompt: string, signal: AbortSignal): Promise<string> {
    const { task } = await this.agents.dispatch(user, master, child, prompt, 'queue', false);
    const done = await this.reports.wait([child.id], phaseTimeoutMs, signal);
    if (signal.aborted) throw new Error('已取消');
    if (!done) throw new Error(`子智能体 ${child.agent_name} 执行超时`);
    const latest = this.tasks.latest(child.id);
    if (!latest || latest.id !== task.id) {
      const current = this.context.store.get<AgentTask>('SELECT * FROM agent_tasks WHERE id=?', task.id);
      if (!current || current.status !== 'completed') {
        throw new Error(`子智能体 ${child.agent_name} 未正常完成：${current?.report || current?.status || 'unknown'}`);
      }
      return current.report ?? '';
    }
    if (latest.status !== 'completed') {
      throw new Error(`子智能体 ${child.agent_name} 未正常完成（${latest.status}）：${latest.report || ''}`);
    }
    return latest.report ?? '';
  }

  private branchOf(coder: Session): { branch: string | null; base: string | null } {
    if (coder.agent_isolation !== 'worktree') return { branch: null, base: null };
    const worktree = this.context.store.get<Pick<Project, 'worktree_branch' | 'worktree_base'>>(
      'SELECT worktree_branch,worktree_base FROM projects WHERE id=?',
      coder.project_id,
    );
    return { branch: worktree?.worktree_branch ?? null, base: worktree?.worktree_base ?? null };
  }

  private setPhase(id: string, phase: BoostPhase, round: number): void {
    this.context.store.run(
      "UPDATE boost_runs SET phase=?,round=?,updated_at=datetime('now') WHERE id=?",
      phase, round, id,
    );
  }

  private finishRow(id: string, status: BoostStatus, detail: string, summary?: string): void {
    this.context.store.run(
      `UPDATE boost_runs SET status=?,phase='finished',detail=?,summary=COALESCE(?,summary),
       updated_at=datetime('now'),finished_at=datetime('now') WHERE id=? AND status='running'`,
      status, detail, summary ?? null, id,
    );
  }

  private retireReadChild(user: User, childId: string): void {
    void this.context.agents.reclaim(childId)
      .then(() => withResourceLocks(this.context, [`session:${childId}`], () => setSessionArchived(this.context, user.id, childId, true)))
      .catch(() => undefined);
  }

  private async stopChildren(user: User, entry: ActiveBoost): Promise<void> {
    for (const childId of entry.childIds) {
      const child = this.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', childId);
      if (child && (this.tasks.running(child.id).length || this.context.agents.isBusy(child.id))) {
        await this.agents.stopChild(user, child).catch(() => undefined);
      }
    }
  }

  private postSystemMessage(userId: string, sessionId: string, content: string): void {
    const id = randomUUID();
    this.context.store.run("INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'system',?)", id, sessionId, content);
    this.context.events.emit(userId, {
      type: 'message',
      sessionId,
      payload: this.context.store.get('SELECT * FROM messages WHERE id=?', id),
    });
  }
}
