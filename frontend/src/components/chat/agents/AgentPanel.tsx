import { useEffect, useState } from "react";
import { Activity, ChevronDown, Flame, Inbox, Layers, ListTodo, MessagesSquare, Network, Search, Square, Workflow, X } from "lucide-react";
import { isActive } from "../../../api";
import type { Approval, Session } from "../../../types";
import { useSessionAgents } from "./useSessionAgents";
import { useSessionModes } from "./useSessionModes";
import AgentListPanel from "./AgentListPanel";
import BoostCard from "./BoostCard";
import DiscussionCard from "./DiscussionCard";
import MonitorListPanel from "./MonitorListPanel";
import SwarmBoardPanel from "./SwarmBoardPanel";
import TaskBoardCard from "./TaskBoardCard";
import TeamworkPanel from "./TeamworkPanel";

type DockTab = "boost" | "swarm" | "teamwork" | "tasks" | "agents" | "monitors" | "discussions";

interface Props {
  session?: Session;
  sessions: Session[];
  approvals: Approval[];
  connected: boolean;
  onOpen: (session: Session | string) => void;
  onNotice: (message: string) => void;
}

/** Compact collapsible dock above the composer for tasks, sub-agents and discussions. */
export default function AgentPanel({ session, sessions, approvals, connected, onOpen, onNotice }: Props) {
  const [activeTab, setActiveTab] = useState<DockTab | null>(null);
  const [discussionQuery, setDiscussionQuery] = useState("");
  const superMode = session?.orchestration_mode === "super";
  const enabled = !!session && !session.archived_at && !session.parent_session_id;
  const { view, setView, pending, stopAll, stop, deliver, merge, discard, handoff, archiveChild, archiveCompleted, stopDiscussion, stopMonitor, checkMonitor } = useSessionAgents(session?.id, enabled && connected, onNotice);
  const modes = useSessionModes(session?.id, setView, onNotice);
  const actionPending = pending || modes.busy;

  useEffect(() => {
    setActiveTab(null);
    setDiscussionQuery("");
  }, [session?.id]);

  const tasks = view?.tasks ?? [];
  const archivedTaskCount = view?.archivedCount ?? 0;
  const hasTasks = tasks.length > 0 || archivedTaskCount > 0;
  const discussions = view?.discussions ?? [];
  const monitors = view?.monitors ?? [];
  const boost = view?.boost ?? null;
  const swarm = view?.swarm ?? null;
  const teamwork = view?.teamwork ?? null;
  const agents = view?.agents ?? [];
  const activeAgents = agents.filter((agent) => !agent.archived);
  const archivedAgents = agents.filter((agent) => agent.archived);

  if (!enabled || !view || (!agents.length && !hasTasks && !discussions.length && !monitors.length && !boost && !swarm && !teamwork && !view.pendingReports)) return null;

  const waiting = (id: string) => approvals.filter((approval) => approval.session_id === id && ["pending", "PENDING"].includes(approval.status)).length;
  const totalApprovals = activeAgents.reduce((sum, agent) => sum + waiting(agent.sessionId), 0);
  const runningAgents = activeAgents.filter((agent) => agent.running || isActive(agent.status)).length;
  const runningMonitors = monitors.filter((monitor) => monitor.status === "running").length;
  const alertingMonitors = monitors.filter((monitor) => monitor.status === "running" && (monitor.lastStatus === "alert" || monitor.lastStatus === "error")).length;
  const lockedMonitorSessionIds = new Set(monitors.filter((monitor) => monitor.status === "running" && monitor.monitorSessionId).map((monitor) => monitor.monitorSessionId!));
  const pendingBranches = activeAgents.filter((agent) => agent.worktree && ["changes", "resolving"].includes(agent.worktree.state)).length;
  const conflictBranches = activeAgents.filter((agent) => agent.worktree?.state === "conflict").length;
  const teamworkRunning = !!teamwork && ["planning", "executing", "auditing"].includes(teamwork.status);
  const busy = runningAgents > 0 || runningMonitors > 0 || boost?.status === "running" || swarm?.status === "running" || teamworkRunning;

  const completedTasks = tasks.filter((item) => item.status === "completed").length;
  const verifyingTasks = tasks.filter((item) => item.status === "verifying").length;
  const blockedTasks = tasks.filter((item) => item.status === "blocked").length;
  const runningDiscussions = discussions.filter((item) => item.status === "running").length;

  const currentTab: DockTab | null =
    (activeTab === "boost" && !!boost) ||
    (activeTab === "swarm" && !!swarm) ||
    (activeTab === "teamwork" && !!teamwork) ||
    (activeTab === "tasks" && hasTasks) ||
    (activeTab === "agents" && agents.length > 0) ||
    (activeTab === "monitors" && monitors.length > 0) ||
    (activeTab === "discussions" && discussions.length > 0)
      ? activeTab : null;

  const toggle = (tab: DockTab) => setActiveTab((previous) => (previous === tab ? null : tab));
  const openChild = (id: string) => {
    onOpen(sessions.find((item) => item.id === id) ?? id);
  };

  const filteredDiscussions = discussionQuery.trim()
    ? discussions.filter((item) => {
        const keyword = discussionQuery.trim().toLowerCase();
        return item.topic.toLowerCase().includes(keyword)
          || item.participants.some((p) => p.name.toLowerCase().includes(keyword));
      })
    : discussions;

  return (
    <div className={`agent-panel agent-dock${currentTab ? " is-expanded" : ""}`} aria-label="编排协作面板">
      <div className="agent-dock-bar">
        <div className="agent-dock-tabs" role="tablist" aria-label="编排模块">
          {boost && (
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === "boost"}
              className={`agent-dock-pill${currentTab === "boost" ? " active" : ""}`}
              onClick={() => toggle("boost")}
            >
              <Flame size={13} aria-hidden="true" />
              <span>攻关</span>
              <span className={`agent-dock-badge ${boost.status === "running" ? "badge-info" : boost.status === "completed" ? "badge-accent" : boost.status === "escalated" ? "badge-warning" : "badge-danger"}`}>
                {boost.status === "running"
                  ? boost.phase === "investigating" ? "取证中" : boost.phase === "implementing" ? "实施中" : "反证中"
                  : boost.status === "completed" ? "已通过" : boost.status === "escalated" ? "待裁决" : boost.status === "stopped" ? "已停止" : "失败"}
              </span>
            </button>
          )}
          {swarm && (
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === "swarm"}
              className={`agent-dock-pill${currentTab === "swarm" ? " active" : ""}`}
              onClick={() => toggle("swarm")}
            >
              <Network size={13} aria-hidden="true" />
              <span>蜂群 {swarm.members.filter((item) => item.state !== "killed").length}</span>
              <span className={`agent-dock-badge ${swarm.status === "running" ? "badge-info" : swarm.status === "completed" ? "badge-accent" : "badge-danger"}`}>
                {swarm.status === "running" ? `${swarm.totalPosts} 帖` : swarm.status === "completed" ? "已完成" : "已停止"}
              </span>
            </button>
          )}
          {teamwork && (
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === "teamwork"}
              className={`agent-dock-pill${currentTab === "teamwork" ? " active" : ""}`}
              onClick={() => toggle("teamwork")}
            >
              <Layers size={13} aria-hidden="true" />
              <span>团队</span>
              <span className={`agent-dock-badge ${teamwork.status === "completed" ? "badge-accent" : teamwork.status === "interviewing" || teamwork.status === "awaiting_approval" || teamwork.status === "paused" ? "badge-warning" : teamwork.status === "stopped" || teamwork.status === "error" ? "badge-danger" : "badge-info"}`}>
                {teamwork.status === "interviewing" ? "待访谈"
                  : teamwork.status === "awaiting_approval" ? "待审批"
                    : teamwork.status === "paused" ? "已暂停"
                      : teamwork.status === "completed" ? "已完成"
                        : teamwork.status === "stopped" ? "已停止"
                          : teamwork.status === "error" ? "失败"
                            : teamwork.milestones.length > 0 ? `${teamwork.milestones.filter((item) => item.status === "passed").length}/${teamwork.milestones.length}` : "规划中"}
              </span>
            </button>
          )}
          {hasTasks && (
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === "tasks"}
              className={`agent-dock-pill${currentTab === "tasks" ? " active" : ""}`}
              onClick={() => toggle("tasks")}
            >
              <ListTodo size={13} aria-hidden="true" />
              <span>{tasks.length > 0 ? `任务 ${completedTasks}/${tasks.length}` : `任务 · 已归档 ${archivedTaskCount}`}</span>
              {verifyingTasks > 0 && <span className="agent-dock-badge badge-info">待验收 {verifyingTasks}</span>}
              {blockedTasks > 0 && <span className="agent-dock-badge badge-danger">受阻 {blockedTasks}</span>}
            </button>
          )}
          {agents.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === "agents"}
              className={`agent-dock-pill${currentTab === "agents" ? " active" : ""}`}
              onClick={() => toggle("agents")}
            >
              <Workflow size={13} aria-hidden="true" />
              <span>{activeAgents.length > 0 ? `子智能体 ${activeAgents.length}` : `已归档 ${archivedAgents.length}`}</span>
              {runningAgents > 0 && <span className="agent-dock-badge badge-info">运行 {runningAgents}</span>}
              {totalApprovals > 0 && <span className="agent-dock-badge badge-warning">待审批 {totalApprovals}</span>}
              {conflictBranches > 0 && <span className="agent-dock-badge badge-danger">冲突 {conflictBranches}</span>}
              {conflictBranches === 0 && pendingBranches > 0 && <span className="agent-dock-badge badge-accent">待合并 {pendingBranches}</span>}
            </button>
          )}
          {monitors.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === "monitors"}
              className={`agent-dock-pill${currentTab === "monitors" ? " active" : ""}`}
              onClick={() => toggle("monitors")}
            >
              <Activity size={13} aria-hidden="true" />
              <span>巡检 {runningMonitors > 0 ? runningMonitors : monitors.length}</span>
              {runningMonitors > 0 && <span className="agent-dock-badge badge-info">运行中</span>}
              {alertingMonitors > 0 && <span className="agent-dock-badge badge-warning">告警 {alertingMonitors}</span>}
            </button>
          )}
          {discussions.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={currentTab === "discussions"}
              className={`agent-dock-pill${currentTab === "discussions" ? " active" : ""}`}
              onClick={() => toggle("discussions")}
            >
              <MessagesSquare size={13} aria-hidden="true" />
              <span>讨论 {discussions.length}</span>
              {runningDiscussions > 0 && <span className="agent-dock-badge badge-info">进行中</span>}
            </button>
          )}
        </div>
        <div className="agent-dock-actions">
          {view.pendingReports > 0 && (
            <button
              type="button"
              className="agent-panel-action"
              disabled={pending}
              onClick={() => void deliver()}
              title={view.reportsPaused ? "自动汇总已达上限，点击后把汇报交给主智能体" : "把尚未送达的汇报交给主智能体"}
            >
              <Inbox size={12} aria-hidden="true" />
              <span>{view.reportsPaused ? "投递" : "汇报"} {view.pendingReports}</span>
            </button>
          )}
          {busy && (
            <button
              type="button"
              className="agent-panel-action danger-text"
              disabled={pending}
              onClick={() => void stopAll()}
              title="停止主智能体和所有正在运行的子智能体"
            >
              <Square size={10} fill="currentColor" aria-hidden="true" />
              <span>全部停止</span>
            </button>
          )}
          {currentTab && (
            <button
              type="button"
              className="icon-button agent-dock-collapse"
              onClick={() => setActiveTab(null)}
              title="折叠面板"
              aria-label="折叠面板"
            >
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {currentTab && (
        <div className="agent-dock-tray" role="tabpanel">
          {currentTab === "boost" && boost && (
            <BoostCard
              boost={boost}
              pending={actionPending}
              onOpen={openChild}
              onStop={(id) => void modes.stopBoost(id)}
              onResume={(id) => void modes.resumeBoost(id)}
              onMerge={(coderId) => void merge(coderId, "abort")}
            />
          )}
          {currentTab === "swarm" && swarm && (
            <SwarmBoardPanel
              swarm={swarm}
              pending={actionPending}
              onOpen={openChild}
              onPost={(swarmId, content) => modes.postSwarm(swarmId, content)}
              onStop={(swarmId) => void modes.stopSwarm(swarmId)}
              onMerge={(childId) => void merge(childId, "abort")}
            />
          )}
          {currentTab === "teamwork" && teamwork && (
            <TeamworkPanel
              teamwork={teamwork}
              pending={actionPending}
              onOpen={openChild}
              onSubmitInterview={(runId, answers) => modes.submitTeamworkInterview(runId, answers)}
              onApprovePlan={(runId, input) => modes.approveTeamworkPlan(runId, input)}
              onPause={(runId) => void modes.pauseTeamwork(runId)}
              onResume={(runId) => void modes.resumeTeamwork(runId)}
              onStop={(runId) => void modes.stopTeamwork(runId)}
            />
          )}
          {currentTab === "tasks" && (
            <TaskBoardCard
              sessionId={session?.id}
              tasks={tasks}
              archivedCount={archivedTaskCount}
              agents={agents}
              sessions={sessions}
              onOpen={onOpen}
              onNotice={onNotice}
            />
          )}
          {currentTab === "agents" && (
            <AgentListPanel
              agents={agents}
              superMode={superMode}
              pending={pending}
              waitingCount={waiting}
              lockedMonitorSessionIds={lockedMonitorSessionIds}
              onOpen={openChild}
              onStop={(id) => void stop(id)}
              onArchive={(id) => void archiveChild(id)}
              onArchiveCompleted={() => void archiveCompleted()}
              onMerge={(id, onConflict) => void merge(id, onConflict)}
              onDiscard={(id) => void discard(id)}
              onHandoff={(id) => void handoff(id)}
            />
          )}
          {currentTab === "monitors" && (
            <MonitorListPanel
              monitors={monitors}
              pending={pending}
              onOpen={openChild}
              onCheckNow={(id) => void checkMonitor(id)}
              onStop={(id) => void stopMonitor(id)}
            />
          )}
          {currentTab === "discussions" && (
            <div className="agent-tray-section">
              {discussions.length > 1 && (
                <div className="agent-tray-toolbar">
                  <div className="agent-tray-search">
                    <Search size={12} aria-hidden="true" />
                    <input
                      type="search"
                      value={discussionQuery}
                      placeholder="检索讨论主题或参与者…"
                      aria-label="检索讨论"
                      onChange={(event) => setDiscussionQuery(event.target.value)}
                    />
                    {discussionQuery && (
                      <button type="button" className="icon-button" onClick={() => setDiscussionQuery("")} aria-label="清除检索">
                        <X size={11} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              )}
              <div className="agent-tray-scroll">
                {filteredDiscussions.length === 0 ? (
                  <div className="agent-tray-empty">没有符合条件的讨论</div>
                ) : (
                  filteredDiscussions.map((discussion) => (
                    <DiscussionCard
                      key={discussion.id}
                      discussion={discussion}
                      sessions={sessions}
                      pending={pending}
                      onOpen={onOpen}
                      onStop={(id) => void stopDiscussion(id)}
                    />
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
