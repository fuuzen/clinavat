import type { Context } from '../context.js';
import { projectFor, sessionFor } from '../context.js';
import { HttpError, type Project, type Session, type User } from '../models.js';
import { canInspectProject, orchestrationModeOf, orchestrates } from '../agent/orchestration-tools.js';
import type { AgentContext, AgentEvent, HubToolResult, OrchestrationHost } from '../agent/types.js';
import { messageInput, sendSessionMessage } from '../routes/session-messages.js';
import { stopSession } from '../routes/sessions.js';
import { archiveChildSession, archiveCompletedChildren, retireEphemeralChild, tryArchiveChildSession } from './archive.js';
import { WorkBoard, type WorkItemRow } from './board.js';
import {
  assertChildRoom, assertNewName, availableEngines, buildAgentListResult, buildOrchestratorView, childDirectory,
  createChild, engineAvailabilitySummary, reconfigureChild, type Placement,
} from './children.js';
import { ProjectInspector } from './inspect.js';
import { conflictHandoffPrompt, delegationPrompt, formatOrchestrationBriefing, reportBlock } from './instructions.js';
import { orchestrationConstants } from './limits.js';
import { ProjectMemory } from './memory.js';
import { ReportDelivery, reportSource } from './reports.js';
import { Discussions, type DiscussionInput } from './discussions/service.js';
import { BoostService } from './boost/service.js';
import { SwarmService } from './swarm/service.js';
import { TeamworkService } from './teamwork/service.js';
import { MonitorService } from './monitors/service.js';
import { AgentRoster } from './profiles/roster.js';
import { refreshSlotUsage } from './slot-usage.js';
import { planNote, ReviewLoops } from './review/loops.js';
import type { RuntimeView } from '../agent/manager.js';
import { AgentTasks } from './tasks.js';
import { hubTools, isToolName, peerTools, swarmMemberTools, toolInputs, type ToolName } from './tools.js';

const json = (value: unknown): HubToolResult => {
  const compact = JSON.stringify(value);
  return { text: compact.length > 4000 ? compact : JSON.stringify(value, null, 1) };
};
const isActive = (status: string) => ['running', 'waiting', 'pausing', 'paused'].includes(status);

/** Serves the clinavat tools of master agents and follows their children for the agent panel. */
export class Orchestrator implements OrchestrationHost {
  private readonly inspector: ProjectInspector;
  private readonly tasks: AgentTasks;
  private readonly reports: ReportDelivery;
  private readonly discussions: Discussions;
  private readonly loops: ReviewLoops;
  readonly boost: BoostService;
  readonly swarm: SwarmService;
  readonly teamwork: TeamworkService;
  readonly monitors: MonitorService;
  readonly board: WorkBoard;
  readonly memory: ProjectMemory;
  readonly roster: AgentRoster;

  constructor(private readonly context: Context) {
    this.tasks = new AgentTasks(context.store);
    this.board = new WorkBoard(context.store);
    this.inspector = new ProjectInspector(context.workspaces);
    this.memory = new ProjectMemory(context.store);
    this.reports = new ReportDelivery(context, this.tasks, this.board, masterId => this.publish(masterId), (user, master, delivered) => {
      for (const childId of new Set(delivered.map(task => task.child_session_id))) {
        void this.retireEphemeralIfSettled(user, master.id, childId);
      }
    });
    this.roster = new AgentRoster(context.store);
    this.discussions = new Discussions(context, this.tasks, this.reports, this, this.roster);
    this.loops = new ReviewLoops(context, this.tasks, this.reports, this.board, this.roster, this);
    this.boost = new BoostService(context, this.tasks, this.reports, this.roster, this);
    this.swarm = new SwarmService(context, this.tasks, this.roster, this);
    this.teamwork = new TeamworkService(context, this.tasks, this.reports, this.roster, this);
    this.monitors = new MonitorService(context, this.tasks, this.reports, this.board, this.roster, this);
    this.reports.loopTurnEnded = (child, status, report, turnId) => this.loops.turnEnded(child, status, report, turnId);
  }

  /** A discussion the user starts from the web, hosted by the moderator conversation created for it. */
  startDiscussion(user: User, host: Session, input: DiscussionInput) { return this.discussions.start(user, host, input, 'user'); }
  stopDiscussion(user: User, id: string) { return this.discussions.stop(user, id); }
  stopMonitor(user: User, masterId: string, monitorRef: string) { return this.monitors.stop(user, masterId, monitorRef); }
  checkMonitorNow(user: User, masterId: string, monitorRef: string) { return this.monitors.checkNow(user, masterId, monitorRef); }
  close(): void { this.monitors.close(); this.swarm.close(); }

  directs(tool: string): boolean {
    return [
      'start_agent', 'message_agent', 'merge_agent', 'discard_agent',
      'start_discussion', 'start_monitor', 'swarm_manage', 'boost_manage', 'teamwork_manage',
    ].includes(tool);
  }

  toolsFor(agent: AgentContext) {
    if (!orchestrates(agent)) {
      return [
        ...(agent.session.review_peer ? peerTools : []),
        ...(agent.session.swarm_id ? swarmMemberTools : []),
      ];
    }
    return canInspectProject(agent.session) ? hubTools : hubTools.filter(tool => tool.name !== 'inspect');
  }

  briefing(agent: AgentContext): string {
    const master = this.context.store.get<Session>('SELECT * FROM sessions WHERE id=? AND user_id=?', agent.session.id, agent.user.id);
    if (!master || orchestrationModeOf(master) === 'off') return '';
    const snapshot = this.view(master.id);
    return formatOrchestrationBriefing({
      engineSummary: engineAvailabilitySummary(this.context, master.user_id),
      limits: this.context.orchestrationSettings.view(),
      roster: this.roster.effective(master, availableEngines(this.context, master.user_id)),
      memoryLines: this.memory.briefingLines(master.project_id),
      boardLines: this.board.briefingLines(master.id),
      children: snapshot.agents.filter(child => !child.archived),
      monitors: snapshot.monitors,
      boost: snapshot.boost ? {
        id: snapshot.boost.id, status: snapshot.boost.status, phase: snapshot.boost.phase,
        round: snapshot.boost.round, maxRounds: snapshot.boost.maxRounds,
      } : null,
      teamwork: snapshot.teamwork ? {
        id: snapshot.teamwork.id, status: snapshot.teamwork.status,
        currentMilestoneSeq: snapshot.teamwork.currentMilestoneSeq,
        passedMilestones: snapshot.teamwork.milestones.filter(m => m.status === 'passed').length,
        totalMilestones: snapshot.teamwork.milestones.length,
      } : null,
    });
  }

  observe(event: AgentEvent): void {
    this.reports.observe(event);
    this.swarm.observe(event);
    if (event.type === 'runtime') {
      const runtime = event.payload as RuntimeView | undefined;
      if (runtime && !runtime.turnActive && !runtime.switching && !runtime.queue.length && !runtime.tasks.length) {
        const child = this.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', event.sessionId);
        if (child?.parent_session_id && child.agent_ephemeral === 1 && !child.archived_at && child.agent_isolation !== 'worktree') {
          const user = this.context.store.get<User>('SELECT * FROM users WHERE id=?', child.user_id);
          if (user) void this.retireEphemeralIfSettled(user, child.parent_session_id, child.id);
        }
      }
    }
  }
  clearInspectCache(id: string): void { this.inspector.clearSession(id); }

  sessionDeleted(id: string, masterId: string | null): void {
    this.clearInspectCache(id);
    this.reports.sessionDeleted(id, masterId);
    this.loops.sessionDeleted(id);
    this.boost.sessionDeleted(id);
    this.swarm.sessionDeleted(id);
    this.teamwork.sessionDeleted(id);
    this.monitors.sessionDeleted(id);
  }

  async call(agent: AgentContext, tool: string, args: unknown, signal: AbortSignal): Promise<HubToolResult> {
    if (tool === 'ask_peer') {
      return this.loops.askPeer(agent, args, signal).catch((error: unknown) => ({ text: error instanceof Error ? error.message : String(error), isError: true }));
    }
    if ((tool === 'swarm_post' || tool === 'swarm_read') && agent.session.parent_session_id && agent.session.swarm_id) {
      return this.swarm.memberCall(agent, tool, args);
    }
    if (!isToolName(tool)) return { text: `未知的编排工具：${tool}`, isError: true };
    const user = this.context.store.get<User>('SELECT * FROM users WHERE id=?', agent.user.id);
    if (!user) return { text: '用户不存在', isError: true };
    const master = sessionFor(this.context, agent.session.id, user.id);
    if (orchestrationModeOf(master) === 'off') return { text: '当前对话未开启编排', isError: true };
    try {
      if (tool === 'inspect') {
        if (!canInspectProject(master)) throw new HttpError(403, '当前对话未启用 inspect，请委派 explorer 子智能体检视项目。');
        return await this.inspector.inspect(agent, projectFor(this.context, master.project_id, user.id), args, signal);
      }
      return await this.run(tool, user, master, args, signal, agent.session.agent_mode === 'plan', agent.session.turn_id ?? '');
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), isError: true };
    }
  }

  private assertNotInMaintenance(action: string): void {
    if (this.context.maintenance.isEnabled()) {
      throw new HttpError(503, `系统正在维护中，暂不支持${action}：${this.context.maintenance.blockMessage()}`);
    }
  }

  private viewDeps() {
    return {
      context: this.context, tasks: this.tasks, board: this.board, memory: this.memory,
      reports: this.reports, discussions: this.discussions, roster: this.roster, loops: this.loops, monitors: this.monitors,
      boost: this.boost,
      swarm: this.swarm,
      teamwork: this.teamwork,
    };
  }

  private async run(tool: Exclude<ToolName, 'inspect'>, user: User, master: Session, args: unknown, signal: AbortSignal,
    planning: boolean, turnId: string): Promise<HubToolResult> {
    const superAgent = orchestrationModeOf(master) === 'super';
    switch (tool) {
      case 'list_agents': {
        const input = toolInputs.list_agents.parse(args ?? {});
        const refreshResult = input.refreshUsage?.length
          ? await refreshSlotUsage(this.context, user.id, input.refreshUsage, signal)
          : undefined;
        return json(buildAgentListResult(this.viewDeps(), user, master, refreshResult, {
          engine: input.engine, slot: input.slot, includeModels: input.includeModels,
        }));
      }
      case 'start_agent': {
        this.assertNotInMaintenance('派生新的子智能体');
        const input = this.roster.resolve(master, toolInputs.start_agent.parse(args), availableEngines(this.context, user.id));
        if (planning && input.access === 'write') throw new HttpError(409, 'Plan 模式下只能派生只读子智能体');
        assertNewName(this.context, master, input.name);
        const item = input.task ? this.board.resolve(master.id, input.task)
          : superAgent && input.access === 'read' && input.profile === 'verifier' ? this.board.reviewTask(master.id, null) : undefined;
        const main = projectFor(this.context, master.project_id, user.id);
        const plan = input.review ? this.loops.prepare(master, main, input.access, input.review) : undefined;
        const directory = await childDirectory(main, input.directory, this.context.workspaces);
        const requested = input.access === 'write' ? input.isolation ?? 'worktree' : 'shared';
        assertChildRoom(this.context, this.tasks, user, master, { access: input.access, isolation: requested, directory });
        const notes: string[] = [];
        let placement: Placement = { project: main, directory, isolation: 'shared' };
        if (requested === 'worktree') {
          const worktree = await this.worktrees.create(main, master, input.name, directory);
          if (worktree) {
            placement = { project: worktree.project, directory: worktree.directory, isolation: 'worktree' };
            notes.push(`The child works on branch ${worktree.project.worktree_branch} in its own worktree; merge it with merge_agent when it reports.`);
            if (worktree.dirty) notes.push('The repository has uncommitted changes to tracked files. The child started from the last commit and does not see them; commit them first if it needs them.');
            if (worktree.setup) notes.push(worktree.setup);
          } else {
            assertChildRoom(this.context, this.tasks, user, master, { access: input.access, isolation: 'shared', directory });
            notes.push('The directory is not in a Git repository with commits, so the child works in the shared project directory.');
          }
        }
        return this.withReview(superAgent, input.access, input.profile, item, async () => {
          const child = await createChild(this.context, user, master, input, placement).catch(async (error: unknown) => {
            if (placement.isolation === 'worktree') await this.removeProject(placement.project);
            throw error;
          });
          if (item) {
            const linked = this.board.assign(master.id, item.id, input.name);
            notes.push(`Linked to task ${linked.code} (${linked.title}).`);
          }
          // Only a child that starts in a loop with a reviewer gets ask_peer: CLIs fix their tools when they start.
          if (plan?.rounds) this.loops.markPeer(child.id);
          if (plan) notes.push(planNote(plan));
          const sent = await this.send(user, master, child, input.prompt, 'queue', input.notify, notes, item, input.wave);
          if (plan) this.loops.start(user, master, child, plan, item);
          return sent;
        });
      }
      case 'message_agent': {
        this.assertNotInMaintenance('向子智能体派发新任务');
        const input = toolInputs.message_agent.parse(args);
        const child = this.child(master, input.agent);
        if (planning && child.agent_access === 'write') throw new HttpError(409, 'Plan 模式下不能指挥可写子智能体');
        if (this.loops.activeFor(child.id)) throw new HttpError(409, `子智能体 ${child.agent_name} 正在 Hub 托管的审查闭环中，闭环结束时会汇报；需要干预请先 stop_agent`);
        // A steered or interrupting message joins a turn the loop did not start, so its reply would never reach the loop.
        if (input.review && input.mode !== 'queue') throw new HttpError(400, '带 review 的 message_agent 只能使用 mode "queue"');
        const plan = input.review
          ? this.loops.prepare(master, projectFor(this.context, master.project_id, user.id), child.agent_access ?? 'write', input.review, child) : undefined;
        if (!this.tasks.running(child.id).length) {
          assertChildRoom(this.context, this.tasks, user, master, { access: child.agent_access ?? 'write',
            isolation: child.agent_isolation ?? 'shared', directory: child.agent_directory });
        }
        const item = input.task ? this.board.resolve(master.id, input.task)
          : this.board.resolveActive(master.id, this.tasks.latestWorkItem(child.id))
            ?? (superAgent && child.agent_access === 'read' ? this.board.reviewTask(master.id, child.agent_name)
              ?? (child.agent_profile === 'verifier' ? this.board.reviewTask(master.id, null) : undefined) : undefined);
        return this.withReview(superAgent, child.agent_access, child.agent_profile, item, async () => {
          const { child: active, notes } = await reconfigureChild(this.context, user, this.tasks, child, input);
          if (plan) notes.push(planNote(plan));
          const sent = await this.send(user, master, active, input.message, input.mode, true, notes, item, input.wave);
          if (plan) this.loops.start(user, master, active, plan, item);
          return sent;
        });
      }
      case 'merge_agent': {
        const input = toolInputs.merge_agent.parse(args);
        const child = this.child(master, input.agent);
        const result = await this.merge(child, input.mode, input.onConflict, input.commitMessage);
        const shouldArchive = result.status === 'merged' && (input.archive ?? child.agent_ephemeral === 1);
        const archived = shouldArchive ? await this.tryArchiveChild(user, master.id, child.id) : false;
        return json({ ...result, ...(archived ? { archived: true } : {}) });
      }
      case 'start_discussion': {
        this.assertNotInMaintenance('发起新的多智能体讨论');
        const input = toolInputs.start_discussion.parse(args);
        const { id, participants } = await this.discussions.start(user, master, input, 'master');
        return json({ discussionId: id, participants: participants.map(participant => participant.agent_name), status: 'running',
          note: 'The record arrives as a new message when the discussion ends. Use read_discussion or read_agent for full statements.' });
      }
      case 'stop_discussion': {
        const { discussion } = toolInputs.stop_discussion.parse(args);
        await this.discussions.stop(user, discussion);
        return json({ discussion, status: 'stopped' });
      }
      case 'read_discussion': {
        const input = toolInputs.read_discussion.parse(args);
        return json(this.discussions.read(master.id, input.discussion, input.round, input.participant, {
          charOffset: input.charOffset, maxChars: input.maxChars,
        }));
      }
      case 'memory': {
        const { result, changed } = this.memory.execute(master.project_id, toolInputs.memory.parse(args));
        if (changed) this.publish(master.id);
        return json(result);
      }
      case 'discard_agent': {
        const input = toolInputs.discard_agent.parse(args);
        const child = this.worktreeChild(this.child(master, input.agent));
        await this.worktrees.discard(child);
        const archived = (input.archive ?? child.agent_ephemeral === 1) ? await this.tryArchiveChild(user, master.id, child.id) : false;
        this.publish(master.id);
        return json({ agent: child.agent_name, status: 'discarded', ...(archived ? { archived: true } : {}) });
      }
      case 'archive_agent': {
        const { agents } = toolInputs.archive_agent.parse(args);
        const archived: string[] = [];
        for (const reference of agents) {
          const child = this.child(master, reference, true);
          if (!child.archived_at) await this.archiveChild(user, master.id, child);
          archived.push(child.agent_name ?? child.id);
        }
        return json({ archived });
      }
      case 'task_board': {
        const input = toolInputs.task_board.parse(args);
        if (input.action === 'archive') this.assertNotInMaintenance('归档看板任务');
        const { result, changed } = this.board.execute(master.id, input);
        if (changed) this.publish(master.id);
        return json(result);
      }
      case 'wait_agents': {
        const input = toolInputs.wait_agents.parse(args);
        const children = input.agents.map(reference => this.child(master, reference));
        const budget = this.reports.waitRemaining(master.id, turnId);
        const started = Date.now();
        const finished = budget > 0
          && await this.reports.wait(children.map(child => child.id), Math.min(input.timeoutSeconds * 1000, budget), signal);
        this.reports.spendWait(master.id, turnId, Date.now() - started);
        const reports = this.tasks.pending(master.id, children.map(child => child.id));
        this.reports.received(reports);
        for (const childId of new Set(reports.map(task => task.child_session_id))) {
          void this.retireEphemeralIfSettled(user, master.id, childId);
        }
        return json({
          finished,
          reports: reports.map(task => reportBlock(reportSource(children.find(child => child.id === task.child_session_id)!, task), { superAgent })),
          stillRunning: children.filter(child => this.tasks.running(child.id).length).map(child => child.agent_name),
          ...(!finished && this.reports.waitRemaining(master.id, turnId) <= 0 ? {
            note: `This turn has spent its ${orchestrationConstants.waitBudgetPerTurnMs / 60_000}-minute wait budget. Give a short progress update and end the turn; the remaining reports arrive as new messages.`,
          } : {}),
        });
      }
      case 'read_agent': {
        const input = toolInputs.read_agent.parse(args);
        const target = this.child(master, input.agent, true);
        const result = this.tasks.read(target, input.turns, input.includeTools, superAgent, {
          charOffset: input.charOffset, maxChars: input.maxChars,
        });
        if (!target.archived_at && target.agent_ephemeral === 1) {
          void this.retireEphemeralIfSettled(user, master.id, target.id);
        }
        return json(result);
      }
      case 'stop_agent': {
        const child = this.child(master, toolInputs.stop_agent.parse(args).agent);
        await this.stopChild(user, child);
        return json({ agent: child.agent_name, status: 'stopped' });
      }
      case 'start_monitor': {
        if (planning) throw new HttpError(409, 'Plan 模式下不能启动后台定时巡检');
        const input = toolInputs.start_monitor.parse(args);
        const started = await this.monitors.start(user, master, input);
        return json({
          monitorId: started.id, name: started.name, monitorAgent: started.monitorAgent, status: started.status,
          intervalSeconds: started.intervalSeconds, maxChecks: started.maxChecks, probeMode: started.probeMode,
          note: 'Hub runs this monitor in the background: healthy checks stay silent and only alerts or completion arrive as <clinavat_monitor_report>.',
        });
      }
      case 'stop_monitor': {
        const { monitor } = toolInputs.stop_monitor.parse(args);
        const stopped = await this.monitors.stop(user, master.id, monitor);
        return json({ monitorId: stopped.id, name: stopped.name, status: stopped.status });
      }
      case 'swarm_manage': {
        const input = toolInputs.swarm_manage.parse(args);
        return json(await this.swarm.manage(user, master, input, planning));
      }
      case 'swarm_post': {
        const input = toolInputs.swarm_post.parse(args);
        return json(await this.swarm.postFromCoordinator(user, master, input));
      }
      case 'swarm_read': {
        const input = toolInputs.swarm_read.parse(args ?? {});
        return json(await this.swarm.readForCoordinator(master, input));
      }
      case 'boost_read': {
        const input = toolInputs.boost_read.parse(args ?? {});
        return json(this.boost.readTool(master, input));
      }
      case 'boost_manage': {
        const input = toolInputs.boost_manage.parse(args);
        return json(await this.boost.manageTool(user, master, input, planning, this.teamwork));
      }
      case 'teamwork_read': {
        const input = toolInputs.teamwork_read.parse(args ?? {});
        return json(this.teamwork.readTool(master, input));
      }
      case 'teamwork_manage': {
        const input = toolInputs.teamwork_manage.parse(args);
        return json(await this.teamwork.manageTool(user, master, input, planning));
      }
    }
  }

  private child(master: Session, reference: string, allowArchived = false): Session {
    const child = this.tasks.children(master.id).find(item => item.agent_name === reference || item.id === reference);
    if (!child) throw new HttpError(404, `本对话没有名为 ${reference} 的子智能体，请先用 list_agents 查看`);
    if (child.archived_at && !allowArchived) throw new HttpError(409, `子智能体 ${reference} 的对话已归档（仍可用 read_agent 查看历史回复）`);
    return child;
  }

  private archiveDeps() {
    return { context: this.context, tasks: this.tasks, monitors: this.monitors };
  }

  private archiveChild(user: User, masterId: string, child: Session): Promise<void> {
    return archiveChildSession(this.archiveDeps(), user, masterId, child);
  }

  private tryArchiveChild(user: User, masterId: string, childId: string): Promise<boolean> {
    return tryArchiveChildSession(this.archiveDeps(), user, masterId, childId);
  }

  private retireEphemeralIfSettled(user: User, masterId: string, childId: string): Promise<void> {
    return retireEphemeralChild(this.archiveDeps(), user, masterId, childId);
  }

  private worktreeChild(child: Session): Session {
    if (child.agent_isolation !== 'worktree') throw new HttpError(409, `子智能体 ${child.agent_name} 没有使用 worktree，它的修改已直接在项目中`);
    if (this.tasks.running(child.id).length || isActive(child.status)) throw new HttpError(409, `子智能体 ${child.agent_name} 仍在运行，请等它完成或先停止`);
    return child;
  }

  async merge(child: Session, mode: 'merge' | 'squash', onConflict: 'abort' | 'leave', commitMessage?: string) {
    const target = this.worktreeChild(child);
    const latestTask = this.tasks.latest(target.id);
    const workItemId = latestTask?.work_item_id ?? this.tasks.latestWorkItem(target.id);
    const task = target.parent_session_id ? this.board.commitTask(target.parent_session_id, workItemId, target.agent_name) : undefined;
    const report = latestTask?.report
      ?? this.context.store.get<{ content: string }>("SELECT content FROM messages WHERE session_id=? AND role='assistant' ORDER BY rowid DESC LIMIT 1", target.id)?.content;
    const outcome = await this.worktrees.merge(target, mode, onConflict, {
      agentName: target.agent_name,
      task,
      report,
      commitMessage,
    });
    const done = outcome.status === 'merged' ? this.board.markMerged(target.parent_session_id!, workItemId, this.loops.passed(workItemId)) : undefined;
    this.publish(target.parent_session_id!);
    return { agent: target.agent_name, ...outcome, ...(done ? { taskBoard: `${done.code} → completed` } : {}) };
  }

  /** The user hands a merge conflict to the master agent, which receives it as a message and takes a turn. */
  async handoff(user: User, masterId: string, childId: string): Promise<void> {
    const master = sessionFor(this.context, masterId, user.id);
    const child = this.child(master, childId);
    const project = this.worktrees.project(child.project_id);
    if (project.worktree_state !== 'conflict') throw new HttpError(409, '该子智能体没有待处理的合并冲突');
    const files = JSON.parse(project.worktree_conflicts ?? '[]') as string[];
    const superAgent = orchestrationModeOf(master) === 'super';
    const text = conflictHandoffPrompt(project.worktree_branch, child.agent_name, files, superAgent);
    await sendSessionMessage(this.context, user, master.id, messageInput.parse({ content: reportBlock({ name: child.agent_name ?? child.id,
      engine: child.engine, model: child.model, status: 'conflict', task: '合并冲突', text },
    { superAgent }), mode: 'queue' }), { source: 'report', prompt: content => content });
  }

  async discard(user: User, masterId: string, childId: string): Promise<void> {
    const child = this.worktreeChild(this.child(sessionFor(this.context, masterId, user.id), childId));
    await this.worktrees.discard(child);
    this.publish(masterId);
  }

  /** Removes a worktree project the child could not be created in, and its checkout. */
  private async removeProject(project: Project): Promise<void> {
    await this.worktrees.release(project).catch(() => undefined);
    this.context.store.run('DELETE FROM projects WHERE id=?', project.id);
  }

  private get worktrees() {
    if (!this.context.worktrees) throw new HttpError(503, 'worktree 服务尚未就绪');
    return this.context.worktrees;
  }

  /** Sends a child one task; when the send fails, the task ends at once and the error goes to the caller. */
  async dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue' | 'steer' | 'interrupt',
    notify: boolean, workItemId?: string, wave?: string) {
    const task = this.tasks.create(master.id, child.id, text, notify, workItemId, wave);
    this.publish(master.id);
    try {
      const sent = await sendSessionMessage(this.context, user, child.id, messageInput.parse({ content: text, mode }), {
        source: 'delegation',
        prompt: expanded => delegationPrompt(master, { name: child.agent_name!, access: child.agent_access ?? 'write' }, expanded),
      });
      return { task, status: sent.status };
    } catch (error) {
      this.tasks.discard(task.id, `任务未能发送：${error instanceof Error ? error.message : String(error)}`);
      if (task.wave) this.reports.schedule(master.id);
      this.publish(master.id);
      throw error;
    }
  }

  private async send(user: User, master: Session, child: Session, text: string, mode: 'queue' | 'steer' | 'interrupt', notify: boolean,
    notes: string[], item?: WorkItemRow, wave?: string) {
    // A failed send reaches the master as the tool's error, so its task needs no report.
    const { status } = await this.dispatch(user, master, child, text, mode, notify, item?.id, wave);
    if (child.agent_access === 'write' && child.agent_isolation !== 'worktree') {
      notes.push('This child modifies the shared project directory: do not edit the files it is working on until its report arrives.');
    }
    return json({ agentId: child.agent_name, sessionId: child.id, engine: child.engine, model: child.model ?? 'default', slot: child.slot_id,
      access: child.agent_access, isolation: child.agent_isolation, directory: child.agent_directory ?? '.', status,
      ...(notify ? {} : { notify: false }), ...(notes.length ? { notes } : {}) });
  }

  async stopChild(user: User, child: Session): Promise<void> {
    await this.loops.stop(child.id);
    await stopSession(this.context, user.id, child.id);
    // A child stopped before its process started reports no turn end.
    await this.reports.complete(sessionFor(this.context, child.id, user.id), 'interrupted', '子智能体已被停止。');
  }

  private async withReview(superAgent: boolean, access: Session['agent_access'], profile: string | null | undefined,
    item: WorkItemRow | undefined, dispatch: () => Promise<HubToolResult>): Promise<HubToolResult> {
    const current = superAgent && access === 'read' && item ? this.board.resolve(item.master_session_id, item.id) : undefined;
    const refund = current && (profile === 'verifier' || current.status === 'verifying') ? this.board.beginReview(current) : undefined;
    try { return await dispatch(); }
    catch (error) {
      refund?.();
      if (refund && current) this.publish(current.master_session_id);
      throw error;
    }
  }

  view(masterId: string) { return buildOrchestratorView(this.viewDeps(), masterId); }

  /** Archives every settled, idle non-archived child of a master (skips running children, active monitors and dirty worktrees). */
  async archiveCompleted(user: User, masterId: string): Promise<string[]> {
    const archived = await archiveCompletedChildren(this.archiveDeps(), user, masterId);
    if (archived.length) this.publish(masterId);
    return archived;
  }

  /** Stops the master, active monitors, and every child that is still working. */
  async stopAll(userId: string, masterId: string): Promise<void> {
    const failures: string[] = [];
    const user = this.context.store.get<User>('SELECT * FROM users WHERE id=?', userId)!;
    await this.boost.stopAllForMaster(user, masterId);
    await this.swarm.stopAllForMaster(user, masterId);
    await this.teamwork.stopAllForMaster(user, masterId);
    await this.monitors.stopAllForMaster(user, masterId);
    await stopSession(this.context, userId, masterId).catch((error: unknown) => failures.push(error instanceof Error ? error.message : String(error)));
    for (const child of this.tasks.children(masterId)) {
      if (!this.context.agents.isBusy(child.id) && !this.tasks.running(child.id).length) continue;
      await this.stopChild(user, child).catch((error: unknown) => failures.push(`${child.agent_name}：${error instanceof Error ? error.message : String(error)}`));
    }
    if (failures.length) throw new HttpError(409, `部分对话未能停止：${failures.join('；')}`);
  }

  deliver(masterId: string): Promise<void> { return this.reports.deliver(masterId, true); }

  publish(masterId: string): void {
    const master = this.context.store.get<Session>('SELECT user_id FROM sessions WHERE id=?', masterId);
    if (master) this.context.events.broadcast(master.user_id, { type: 'agents', sessionId: masterId, payload: this.view(masterId) });
  }
}
