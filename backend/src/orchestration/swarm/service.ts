import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { withResourceLocks, type Context } from '../../context.js';
import { HttpError, type Session, type User } from '../../models.js';
import { orchestrationModeOf } from '../../agent/orchestration-tools.js';
import type { AgentContext, AgentEvent } from '../../agent/types.js';
import { messageInput, sendSessionMessage } from '../../routes/session-messages.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { toolInputs } from '../tools.js';
import { addSwarmMembers, killSwarmMember } from './members.js';
import { parseSwarmMentions } from './mentions.js';
import { swarmCoordinatorKickoffPrompt, swarmCoordinatorWakePrompt, swarmMemberWakePrompt } from './prompts.js';
import {
  countSwarmPosts, findMemberBySession, getSwarmRow, insertSwarmPost, latestSwarmRow,
  listSwarmMembers, listSwarmPosts, parseSwarmOverview, runningSwarmRow, toSwarmView,
  type SwarmOverview, type SwarmRow, type SwarmView,
} from './store.js';

export type { SwarmMemberState, SwarmMemberView, SwarmOverview, SwarmPostView, SwarmStatus, SwarmThreadView, SwarmView } from './store.js';
export type SwarmManageInput = z.infer<typeof toolInputs.swarm_manage>;
export type SwarmPostInput = z.infer<typeof toolInputs.swarm_post>;
export type SwarmReadInput = z.infer<typeof toolInputs.swarm_read>;

interface SwarmAgents {
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
  publish(masterId: string): void;
}

const maxPostsPerSwarm = 200;
const maxWakeupsPerPost = 4;
const stallCheckIntervalMs = 60_000;
const stallQuietThresholdMs = 90_000;

/**
 * Shared message-board multi-agent coordination (`/swarm`):
 * coordinator spawns named workers (each isolated by worktree when writable), members sleep at zero tokens
 * until `@mentioned`, and a lightweight Hub watchdog alerts `@coordinator` if the whole swarm stalls.
 */
export class SwarmService {
  private readonly stallAlertedSeq = new Map<string, number>();
  private readonly watchdog: NodeJS.Timeout;

  constructor(
    private readonly context: Context,
    private readonly tasks: AgentTasks,
    private readonly roster: AgentRoster,
    private readonly agents: SwarmAgents,
  ) {
    this.watchdog = setInterval(() => { void this.checkStalls(); }, stallCheckIntervalMs);
    this.watchdog.unref();
  }

  close(): void {
    clearInterval(this.watchdog);
  }

  view(masterId: string): SwarmView | null {
    const row = latestSwarmRow(this.context, masterId);
    return row ? toSwarmView(this.context, row) : null;
  }

  /** User-facing entry point for `/swarm <goal>`: enables orchestration if needed, initializes board, and wakes coordinator. */
  async startFromUser(user: User, master: Session, input: { goal: string; title?: string }): Promise<SwarmView> {
    if (this.context.maintenance.isEnabled()) {
      throw new HttpError(503, `系统正在维护中，暂不支持启动 /swarm：${this.context.maintenance.blockMessage()}`);
    }
    if (master.parent_session_id) throw new HttpError(400, '子智能体对话不能启动 /swarm');
    if (master.archived_at) throw new HttpError(409, '对话已归档，请先恢复后再使用 /swarm');
    if (master.agent_mode === 'plan') throw new HttpError(409, '请先切换到 Normal 模式，再使用 /swarm');
    const goal = input.goal.trim();
    if (!goal) throw new HttpError(400, '请输入蜂群任务目标');
    if (orchestrationModeOf(master) === 'off') {
      if (master.engine === 'codex' && master.native_session_id) {
        throw new HttpError(409, 'Codex 对话在发送第一条消息后无法追加编排工具；请先执行 /rollover 或新建对话后再启动 /swarm');
      }
      this.context.store.run(
        "UPDATE sessions SET orchestration=1,orchestration_mode='super',updated_at=datetime('now') WHERE id=?",
        master.id,
      );
      this.context.events.emit(user.id, {
        type: 'session',
        sessionId: master.id,
        payload: this.context.store.get('SELECT * FROM sessions WHERE id=?', master.id),
      });
    }

    const swarm = await withResourceLocks(this.context, [`swarm-init:${master.id}`], async () => {
      if (runningSwarmRow(this.context, master.id)) {
        throw new HttpError(409, '当前对话已有进行中的 /swarm 蜂群，请在蜂群看板发帖协作或先结束当前蜂群');
      }
      const id = randomUUID();
      const title = input.title?.trim() || goal.replace(/\s+/g, ' ').slice(0, 48);
      this.context.store.run(
        `INSERT INTO swarms(id,master_session_id,title,goal,status,overview_json)
         VALUES(?,?,?,?,'running','{"done":0,"total":0,"blocked":0,"threads":[]}')`,
        id, master.id, title, goal,
      );
      insertSwarmPost(this.context, id, 'user', ['coordinator'], `@coordinator 启动蜂群目标：${goal}`);
      return getSwarmRow(this.context, id)!;
    });

    this.agents.publish(master.id);
    try {
      await sendSessionMessage(
        this.context,
        user,
        master.id,
        messageInput.parse({ content: `/swarm ${goal}`, mode: 'queue' }),
        { prompt: () => swarmCoordinatorKickoffPrompt(swarm) },
      );
    } catch (error) {
      this.context.store.run("UPDATE swarms SET status='stopped',finished_at=datetime('now'),updated_at=datetime('now') WHERE id=?", swarm.id);
      this.agents.publish(master.id);
      throw error;
    }
    return toSwarmView(this.context, getSwarmRow(this.context, swarm.id)!);
  }

  /** Coordinator tool handler (`swarm_manage`). */
  async manage(user: User, master: Session, input: SwarmManageInput, planning: boolean): Promise<unknown> {
    const memberDeps = {
      context: this.context,
      tasks: this.tasks,
      roster: this.roster,
      dispatch: this.agents.dispatch.bind(this.agents),
      stopChild: this.agents.stopChild.bind(this.agents),
      publish: this.agents.publish.bind(this.agents),
    };
    switch (input.action) {
      case 'init': {
        if (this.context.maintenance.isEnabled()) throw new HttpError(503, '系统正在维护中，暂不支持初始化蜂群');
        if (planning) throw new HttpError(409, 'Plan 模式下不能启动蜂群');
        const existing = runningSwarmRow(this.context, master.id);
        if (existing) {
          if (input.title || input.goal) {
            this.context.store.run(
              "UPDATE swarms SET title=COALESCE(?,title),goal=COALESCE(?,goal),updated_at=datetime('now') WHERE id=?",
              input.title?.trim() || null, input.goal?.trim() || null, existing.id,
            );
            this.agents.publish(master.id);
          }
          return { swarmId: existing.id, status: existing.status, view: toSwarmView(this.context, getSwarmRow(this.context, existing.id)!) };
        }
        const goal = input.goal?.trim();
        if (!goal) throw new HttpError(400, 'swarm_manage(action="init") 需要提供 goal');
        const id = randomUUID();
        const title = input.title?.trim() || goal.replace(/\s+/g, ' ').slice(0, 48);
        this.context.store.run(
          `INSERT INTO swarms(id,master_session_id,title,goal,status,overview_json)
           VALUES(?,?,?,?,'running','{"done":0,"total":0,"blocked":0,"threads":[]}')`,
          id, master.id, title, goal,
        );
        this.agents.publish(master.id);
        return { swarmId: id, title, goal, status: 'running' };
      }

      case 'status': {
        const swarm = latestSwarmRow(this.context, master.id);
        if (!swarm) return { active: false, note: '当前对话尚未创建蜂群，可用 swarm_manage(action="init", goal="...") 初始化。' };
        const view = toSwarmView(this.context, swarm);
        return {
          swarmId: view.id, title: view.title, goal: view.goal, status: view.status, overview: view.overview,
          members: view.members.map(({ name, role, state, engine, model, access, branch, worktreeState }) =>
            ({ name, role, state, engine, model, access, ...(branch ? { branch, worktreeState } : {}) })),
          totalPosts: view.totalPosts,
          latestPosts: view.posts.slice(-6).map(({ seq, author, mentions, content }) =>
            ({ seq, author, mentions, content: content.slice(0, 400) })),
        };
      }

      case 'update_overview': {
        const swarm = this.requireRunningSwarm(master.id);
        if (!input.overview) throw new HttpError(400, 'update_overview 需要提供 overview 对象');
        const current = parseSwarmOverview(swarm.overview_json);
        const next: SwarmOverview = {
          done: input.overview.done ?? current.done,
          total: input.overview.total ?? (input.overview.threads?.length ?? current.total),
          blocked: input.overview.blocked ?? current.blocked,
          threads: (input.overview.threads ?? current.threads).slice(0, 6).map((item, idx) => ({
            id: item.id?.trim() || `t-${idx + 1}`,
            title: item.title.trim().slice(0, 120),
            owner: item.owner?.trim() || null,
            status: item.status,
            summary: item.summary?.trim().slice(0, 200) || null,
          })),
        };
        this.context.store.run("UPDATE swarms SET overview_json=?,updated_at=datetime('now') WHERE id=?", JSON.stringify(next), swarm.id);
        this.agents.publish(master.id);
        return { swarmId: swarm.id, overview: next };
      }

      case 'add': {
        if (this.context.maintenance.isEnabled()) throw new HttpError(503, '系统正在维护中，暂不支持添加蜂群成员');
        return addSwarmMembers(memberDeps, user, master, this.requireRunningSwarm(master.id), input, planning);
      }

      case 'kill':
        return killSwarmMember(memberDeps, user, master, this.requireRunningSwarm(master.id), input.name);

      case 'finish': {
        const swarm = this.requireRunningSwarm(master.id);
        const summary = input.summary?.trim() || '蜂群协作已完成';
        this.context.store.run("UPDATE swarms SET status='completed',finished_at=datetime('now'),updated_at=datetime('now') WHERE id=?", swarm.id);
        this.context.store.run("UPDATE swarm_members SET state='waiting',updated_at=datetime('now') WHERE swarm_id=? AND state='working'", swarm.id);
        insertSwarmPost(this.context, swarm.id, 'coordinator', [], `蜂群结项：${summary}`);
        this.stallAlertedSeq.delete(swarm.id);
        this.agents.publish(master.id);
        return { swarmId: swarm.id, status: 'completed', summary };
      }
    }
  }

  async postFromCoordinator(user: User, master: Session, input: SwarmPostInput) {
    return this.publishPost(user, master, this.requireRunningSwarm(master.id), 'coordinator', input.content, true);
  }

  async postFromUser(user: User, master: Session, swarmId: string, content: string): Promise<SwarmView> {
    const swarm = getSwarmRow(this.context, swarmId);
    if (!swarm || swarm.master_session_id !== master.id) throw new HttpError(404, '未找到对应的蜂群');
    if (swarm.status !== 'running') throw new HttpError(409, '该蜂群已结束，不能继续发帖');
    await this.publishPost(user, master, swarm, 'user', content, true);
    return toSwarmView(this.context, getSwarmRow(this.context, swarm.id)!);
  }

  async readForCoordinator(master: Session, input: SwarmReadInput) {
    const swarm = latestSwarmRow(this.context, master.id);
    if (!swarm) throw new HttpError(404, '当前对话没有蜂群消息板');
    const posts = listSwarmPosts(this.context, swarm.id, input);
    return { swarmId: swarm.id, status: swarm.status, totalPosts: countSwarmPosts(this.context, swarm.id), posts };
  }

  async memberCall(agent: AgentContext, tool: 'swarm_post' | 'swarm_read', args: unknown): Promise<{ text: string; isError?: boolean }> {
    const member = findMemberBySession(this.context, agent.session.id);
    if (!member) return { text: '当前子对话未加入任何蜂群', isError: true };
    const swarm = getSwarmRow(this.context, member.swarm_id);
    if (!swarm) return { text: '对应的蜂群不存在', isError: true };
    const user = this.context.store.get<User>('SELECT * FROM users WHERE id=?', agent.user.id);
    const master = this.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', swarm.master_session_id);
    if (!user || !master) return { text: '主对话或用户不存在', isError: true };

    try {
      if (tool === 'swarm_read') {
        const input = toolInputs.swarm_read.parse(args ?? {});
        const sinceSeq = input.sinceSeq ?? member.last_read_seq;
        const posts = listSwarmPosts(this.context, swarm.id, { sinceSeq, member: input.member, limit: input.limit });
        const maxSeq = posts.at(-1)?.seq;
        if (maxSeq && maxSeq > member.last_read_seq) {
          this.context.store.run('UPDATE swarm_members SET last_read_seq=? WHERE swarm_id=? AND name=?', maxSeq, swarm.id, member.name);
        }
        return { text: JSON.stringify({ swarmId: swarm.id, status: swarm.status, you: member.name, posts }, null, 1) };
      }
      if (swarm.status !== 'running') return { text: '蜂群已结束，不能继续发帖', isError: true };
      if (member.state === 'killed') return { text: '你已被协调者终止，不能继续发帖', isError: true };
      const input = toolInputs.swarm_post.parse(args);
      const outcome = await this.publishPost(user, master, swarm, member.name, input.content, false);
      return { text: JSON.stringify(outcome, null, 1) };
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), isError: true };
    }
  }

  observe(event: AgentEvent): void {
    if (event.type !== 'turn-state') return;
    const status = (event.payload as { status?: string } | undefined)?.status;
    if (!status) return;
    const member = findMemberBySession(this.context, event.sessionId);
    if (!member || member.state === 'killed') return;
    const swarm = getSwarmRow(this.context, member.swarm_id);
    if (!swarm) return;
    const nextState = status === 'running' ? 'working' : 'waiting';
    if (member.state !== nextState) {
      this.context.store.run(
        "UPDATE swarm_members SET state=?,updated_at=datetime('now') WHERE swarm_id=? AND name=? AND state<>'killed'",
        nextState, member.swarm_id, member.name,
      );
      this.agents.publish(swarm.master_session_id);
    }
  }

  async stop(user: User, masterId: string, swarmId: string, reason = '用户已结束蜂群'): Promise<SwarmView> {
    const swarm = getSwarmRow(this.context, swarmId);
    if (!swarm || swarm.master_session_id !== masterId) throw new HttpError(404, '未找到对应的蜂群');
    if (swarm.status === 'running') {
      for (const member of listSwarmMembers(this.context, swarm.id)) {
        const child = this.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', member.session_id);
        if (child && (this.tasks.running(child.id).length || this.context.agents.isBusy(child.id))) {
          await this.agents.stopChild(user, child).catch(() => undefined);
        }
      }
      this.context.store.run("UPDATE swarm_members SET state='stopped',updated_at=datetime('now') WHERE swarm_id=? AND state<>'killed'", swarm.id);
      this.context.store.run("UPDATE swarms SET status='stopped',finished_at=datetime('now'),updated_at=datetime('now') WHERE id=?", swarm.id);
      insertSwarmPost(this.context, swarm.id, 'system', [], reason);
      this.stallAlertedSeq.delete(swarm.id);
      this.agents.publish(masterId);
    }
    return toSwarmView(this.context, getSwarmRow(this.context, swarm.id)!);
  }

  async stopAllForMaster(user: User, masterId: string): Promise<void> {
    const running = runningSwarmRow(this.context, masterId);
    if (running) await this.stop(user, masterId, running.id, '已随「全部停止」结束蜂群');
  }

  sessionDeleted(id: string): void {
    for (const row of this.context.store.all<{ id: string }>('SELECT id FROM swarms WHERE master_session_id=?', id)) {
      this.stallAlertedSeq.delete(row.id);
    }
  }

  private requireRunningSwarm(masterId: string): SwarmRow {
    const swarm = runningSwarmRow(this.context, masterId);
    if (!swarm) throw new HttpError(409, '当前对话没有进行中的蜂群，请先用 /swarm 或 swarm_manage(action="init") 启动');
    return swarm;
  }

  private async publishPost(user: User, master: Session, swarm: SwarmRow, author: string, rawContent: string, allowAll: boolean) {
    const content = rawContent.trim();
    if (!content) throw new HttpError(400, '消息内容不能为空');
    if (countSwarmPosts(this.context, swarm.id) >= maxPostsPerSwarm) {
      throw new HttpError(409, `该蜂群消息板已达 ${maxPostsPerSwarm} 条上限，请由协调者汇总收尾并结束蜂群`);
    }
    const members = listSwarmMembers(this.context, swarm.id);
    const parsed = parseSwarmMentions(content, author, members, allowAll);
    const post = insertSwarmPost(this.context, swarm.id, author, parsed.rawMentions, content);
    this.stallAlertedSeq.delete(swarm.id);

    const woken: string[] = [];
    const warnings = [...parsed.warnings];
    const targets = parsed.targetMembers.slice(0, maxWakeupsPerPost);
    if (parsed.targetMembers.length > maxWakeupsPerPost) {
      warnings.push(`单条帖子最多同时唤醒 ${maxWakeupsPerPost} 名成员，其余成员请分批 @提及。`);
    }
    for (const target of targets) {
      const child = this.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', target.session_id);
      if (!child || child.archived_at) {
        warnings.push(`成员 @${target.name} 对话不存在或已归档，无法唤醒。`);
        continue;
      }
      const unread = listSwarmPosts(this.context, swarm.id, { sinceSeq: target.last_read_seq, limit: 20 });
      const latestSeq = unread.at(-1)?.seq ?? post.seq;
      try {
        this.context.store.run(
          "UPDATE swarm_members SET state='working',last_read_seq=?,updated_at=datetime('now') WHERE swarm_id=? AND name=?",
          latestSeq, swarm.id, target.name,
        );
        await this.agents.dispatch(user, master, child, swarmMemberWakePrompt(swarm, target, unread.length ? unread : [post]), 'queue', false);
        woken.push(target.name);
      } catch (error) {
        this.context.store.run(
          "UPDATE swarm_members SET state='waiting',updated_at=datetime('now') WHERE swarm_id=? AND name=? AND state='working'",
          swarm.id, target.name,
        );
        warnings.push(`唤醒 @${target.name} 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (parsed.mentionsCoordinator && author !== 'coordinator') {
      try {
        await sendSessionMessage(
          this.context,
          user,
          master.id,
          messageInput.parse({ content: `[Swarm #${post.seq} @${author}] ${content.slice(0, 2000)}`, mode: 'queue' }),
          { source: 'report', prompt: () => swarmCoordinatorWakePrompt(swarm, [post]) },
        );
        woken.push('coordinator');
      } catch (error) {
        warnings.push(`唤醒 @coordinator 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    this.agents.publish(master.id);
    return { seq: post.seq, mentions: parsed.rawMentions, woken, ...(warnings.length ? { warnings } : {}) };
  }

  private async checkStalls(): Promise<void> {
    if (this.context.maintenance.isEnabled()) return;
    const running = this.context.store.all<SwarmRow>("SELECT * FROM swarms WHERE status='running'");
    const now = Date.now();
    for (const swarm of running) {
      const members = listSwarmMembers(this.context, swarm.id).filter(item => item.state !== 'killed');
      if (!members.length || members.some(item => item.state === 'working')) continue;
      const latest = listSwarmPosts(this.context, swarm.id, { limit: 1 })[0];
      if (!latest || this.stallAlertedSeq.get(swarm.id) === latest.seq) continue;
      const updatedMs = Date.parse(`${latest.createdAt.replace(' ', 'T')}Z`);
      if (Number.isNaN(updatedMs) || now - updatedMs < stallQuietThresholdMs) continue;
      const master = this.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', swarm.master_session_id);
      const user = master && this.context.store.get<User>('SELECT * FROM users WHERE id=?', master.user_id);
      if (!master || !user || this.context.agents.view(master.id).turnActive) continue;
      const posted = await this.publishPost(
        user,
        master,
        swarm,
        'system',
        `@coordinator 停滞哨兵提示：所有蜂群成员（${members.map(item => item.name).join('、')}）已全部处于等待状态超过 ${Math.round(stallQuietThresholdMs / 1000)} 秒。请检查最新进展、点名唤醒下一步成员，或合并成果后调用 swarm_manage(action="finish") 收尾。`,
        false,
      ).catch(() => undefined);
      if (posted) this.stallAlertedSeq.set(swarm.id, posted.seq);
    }
  }
}
