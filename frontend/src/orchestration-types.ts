import type { AgentEngine } from "./engines";

/** A master conversation's children as its agent panel shows them. */
export interface ChildAgent {
  sessionId: string;
  name: string;
  engine: AgentEngine;
  model: string | null;
  slotId: string | null;
  access: "read" | "write";
  status: string;
  archived: boolean;
  ephemeral?: boolean;
  /** A task from the master is in progress. */
  running: boolean;
  /** Relative to the child's project root; null for the root. */
  directory: string | null;
  isolation: "shared" | "worktree";
  /** The child's own branch: "working" while it runs, "changes" to merge, "clean" once removed. */
  worktree: { branch: string | null; state: "working" | "changes" | "conflict" | "resolving" | "clean"; conflicts: string[] } | null;
  lastTask: { status: "running" | "completed" | "interrupted" | "error"; finishedAt: string | null } | null;
  pendingReports: number;
  /** The latest Hub-run review loop around the child's work. */
  review?: ReviewLoopView | null;
}
export interface ReviewLoopView {
  status: "running" | "passed" | "escalated" | "stopped";
  phase: "coding" | "checking" | "reviewing" | "finished";
  level: "gate" | "single" | "loop";
  round: number;
  rounds: number;
  reviewer: string | null;
}
/** Site-wide limits on master agents and their children. */
export interface OrchestrationSettings {
  runningPerMaster: number;
  runningPerUser: number;
  sharedWritersPerMaster: number;
  worktreeWritersPerMaster: number;
  reportTurnsPerMessage: number;
  discussionParticipants: number;
  debateRounds: number;
}
export type DiscussionFormat = "council" | "debate" | "review";
/** A discussion hosted by a conversation: the master that started it, or the moderator created for it. */
export interface DiscussionView {
  id: string;
  topic: string;
  format: DiscussionFormat;
  status: "running" | "completed" | "stopped" | "error";
  detail: string | null;
  round: number;
  rounds: number;
  startedBy: "master" | "user";
  participants: {
    sessionId: string; name: string; engine: AgentEngine; model: string | null; stance: string | null; running: boolean;
    statements: { round: number; status: string }[];
  }[];
}
export type WorkItemStatus = "pending" | "in_progress" | "verifying" | "blocked" | "completed" | "cancelled";
export interface WorkItemView {
  id: string;
  code: string;
  stage?: number;
  title: string;
  description: string | null;
  acceptance: string | null;
  status: WorkItemStatus;
  assignedAgent: string | null;
  dependsOn: string[];
  summary: string | null;
  reviewRounds?: number;
  archivedAt?: string | null;
  updatedAt: string;
}
export interface TaskBoardResponse {
  tasks: WorkItemView[];
  archivedTasks?: WorkItemView[];
  archivedCount: number;
  currentStage?: number;
}
export interface TaskBoardArchiveResponse {
  archived: WorkItemView[];
  tasks: WorkItemView[];
  archivedCount: number;
  currentStage?: number;
}
export interface MemoryEntryView {
  key: string;
  content: string;
  updatedAt: string;
}
export type MonitorProbeMode = "always" | "on_failure" | "on_change";
export type MonitorStatus = "running" | "completed" | "stopped" | "error";
export type MonitorLastStatus = "pending" | "ok" | "alert" | "done" | "error";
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
export type BoostStatus = "running" | "completed" | "escalated" | "stopped" | "error";
export type BoostPhase = "investigating" | "implementing" | "challenging" | "finished";
export interface BoostEventView {
  at: string;
  phase: BoostPhase;
  role?: "explorer" | "coder" | "verifier" | "challenger" | "checks" | "system";
  round: number;
  message: string;
}
export interface BoostRunView {
  id: string;
  problem: string;
  status: BoostStatus;
  phase: BoostPhase;
  round: number;
  maxRounds: number;
  explorerSessionId: string | null;
  coderSessionId: string | null;
  verifierSessionId: string | null;
  challengerSessionId: string | null;
  coderBranch: string | null;
  coderWorktreeState: string | null;
  summary: string | null;
  detail: string | null;
  events: BoostEventView[];
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
export type SwarmStatus = "running" | "completed" | "stopped";
export type SwarmMemberState = "working" | "waiting" | "stopped" | "killed";
export type SwarmThreadStatus = "working" | "review" | "waiting" | "blocked" | "done" | "failed";
export interface SwarmThreadView {
  id: string;
  title: string;
  owner: string | null;
  status: SwarmThreadStatus;
  summary: string | null;
}
export interface SwarmOverview {
  done: number;
  total: number;
  blocked: number;
  threads: SwarmThreadView[];
}
export interface SwarmMemberView {
  name: string;
  sessionId: string;
  role: string;
  state: SwarmMemberState;
  engine: AgentEngine;
  model: string | null;
  access: "read" | "write";
  isolation: "shared" | "worktree";
  branch: string | null;
  worktreeState: string | null;
  brief: string;
  lastReadSeq: number;
  updatedAt: string;
}
export interface SwarmPostView {
  id: string;
  seq: number;
  author: string;
  mentions: string[];
  content: string;
  createdAt: string;
}
export interface SwarmView {
  id: string;
  title: string;
  goal: string;
  status: SwarmStatus;
  overview: SwarmOverview;
  members: SwarmMemberView[];
  posts: SwarmPostView[];
  totalPosts: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
export type TeamworkStatus =
  | "interviewing"
  | "planning"
  | "awaiting_approval"
  | "executing"
  | "auditing"
  | "paused"
  | "completed"
  | "stopped"
  | "error";
export type MilestoneStatus = "pending" | "executing" | "auditing" | "passed" | "failed" | "skipped";
export type TeamworkAuditRole = "critic" | "challenger" | "auditor";
export interface InterviewQuestionView {
  id: string;
  question: string;
  hint?: string;
  defaultAnswer?: string;
}
export interface MilestoneAuditEntryView {
  role: TeamworkAuditRole;
  sessionId: string | null;
  verdict: "PASS" | "NEEDS FIX";
  summary: string;
  blockers: string[];
  highs: string[];
  mediums: string[];
}
export interface MilestoneAuditReportView {
  round: number;
  passed: boolean;
  entries: MilestoneAuditEntryView[];
}
export interface TeamworkMilestoneView {
  id: string;
  seq: number;
  title: string;
  scope: string;
  acceptance: string;
  checks: string | null;
  status: MilestoneStatus;
  coderSessionId: string | null;
  coderBranch: string | null;
  coderWorktreeState: string | null;
  auditRound: number;
  maxAuditRounds: number;
  auditReport: MilestoneAuditReportView | null;
  summary: string | null;
  updatedAt: string;
}
export interface TeamworkRunView {
  id: string;
  objective: string;
  skipInterview: boolean;
  status: TeamworkStatus;
  interviewQuestions: InterviewQuestionView[];
  interviewAnswers: Record<string, string>;
  specMarkdown: string | null;
  currentMilestoneSeq: number | null;
  milestones: TeamworkMilestoneView[];
  summary: string | null;
  detail: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
export interface AgentPanelView {
  agents: ChildAgent[];
  tasks: WorkItemView[];
  archivedCount?: number;
  currentStage?: number;
  memories: MemoryEntryView[];
  discussions: DiscussionView[];
  monitors?: MonitorView[];
  boost?: BoostRunView | null;
  swarm?: SwarmView | null;
  teamwork?: TeamworkRunView | null;
  /** Finished reports the master has not received yet. */
  pendingReports: number;
  /** Automatic report turns reached their limit; the rest wait for the user. */
  reportsPaused: boolean;
}

export type AgentMode = "normal" | "plan";
export type RolePreset = "default" | "reviewer" | "architect";
export type OrchestrationMode = "off" | "hybrid" | "super";
/** 'overview' limits a Super Agent to the directory tree and documents; 'full' allows capped source reads. */
export type SuperReadMode = "off" | "overview" | "full";
export interface AgentBehavior {
  agentMode: AgentMode;
  rolePreset: RolePreset;
  /** The agent may start and direct child agents. */
  orchestration: boolean;
  /** 'off' for plain conversations, 'hybrid' for full-access master, 'super' for read-only delegate-first coordinator. */
  orchestrationMode: OrchestrationMode;
  superReadMode?: SuperReadMode;
}

/** A named child agent in the user's roster (engine null follows the master automatically). */
export interface AgentProfile {
  id: string;
  name: string;
  engine: AgentEngine | null;
  slot_id: string | null;
  model: string | null;
  reasoning_effort: string | null;
  service_tier?: string | null;
  access: "read" | "write";
  instructions: string | null;
  mcpServers?: string[] | null;
  builtIn?: boolean;
  customized?: boolean;
  summary?: string | null;
  preferCrossEngine?: boolean;
}
export type ProjectJobStatus = "running" | "exited" | "stopped" | "lost";
export interface ProjectJobView {
  name: string;
  command: string;
  cwd: string | null;
  sessionId: string | null;
  status: ProjectJobStatus;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
}
