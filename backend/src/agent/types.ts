import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AccountCredentials } from '../accounts/credentials.js';
import type { UserApiProviderStore } from '../accounts/user-api.js';
import type { UserSystemPromptStore } from '../accounts/user-system-prompts.js';
import type { SlotUsage } from '../accounts/usage.js';
import type { UsageUpdate } from '../accounts/usage-parsers.js';
import type { DeferredQuestion, UserInputOutcome, UserInputQuestion } from './user-input.js';
import type { QuestionPolicy } from './session-settings.js';
import type { RunControl } from './run-control.js';
import type { CodexGoal, CodexGoalChange } from './codex/goal.js';
import type { ExecutionHost } from '../execution/types.js';
import type { TokenUsageUpdate, UsageOwner } from '../token-usage/ledger.js';
import type { SlotModelCatalogs } from './model-catalog.js';
import type { AgentEngine } from './engines.js';
import type { OrchestrationMode, SuperReadMode } from './orchestration-tools.js';
import type { McpClientManager } from '../mcp/client-manager.js';

export type DevHostKind = 'ssh' | 'local' | 'client';

export interface AgentHostInfo {
  id: string;
  kind: DevHostKind;
  platform: string | null;
  os_version: string | null;
  arch: string | null;
  default_shell: string | null;
  homedir: string | null;
  device_name: string | null;
}

/** Lightweight client workspace bridge injected into AgentConfig so agent tools avoid circular imports. */
export interface AgentWorkspaceBridge {
  readSlice(hostId: string, root: string, relPath: string, offset?: number, maxBytes?: number): Promise<{
    buffer: Buffer; size: number; mtimeMs: number; isBinary: boolean;
  }>;
  readBytes(hostId: string, root: string, relPath: string, maxBytes: number, signal?: AbortSignal): Promise<{
    buffer: Buffer; size: number; mtimeMs: number;
  }>;
  stat(hostId: string, root: string, relPath: string): Promise<{
    exists: boolean; kind?: 'file' | 'directory' | 'symlink'; size?: number; mtimeMs?: number; isSymlink?: boolean;
  }>;
  listFiles(hostId: string, root: string, relPath?: string): Promise<{
    path: string; entries: Array<{ name: string; path: string; type: 'directory' | 'file'; size?: number }>;
  }>;
  writeFile(hostId: string, params: {
    root: string; path: string; contentBase64: string; createDirs?: boolean; commit?: boolean;
  }): Promise<{ size: number; mtimeMs: number }>;
  editFile(hostId: string, params: {
    root: string; path: string; oldText: string; newText: string; replaceAll?: boolean;
  }): Promise<{ replacements: number; size?: number; mtimeMs?: number; diff?: string }>;
  applyPatch(hostId: string, params: {
    root: string; patch: string; dryRun: boolean;
  }): Promise<{ ok?: boolean; files: string[]; diff: string; hunks?: number; error?: string }>;
  glob(hostId: string, params: {
    root: string; pattern: string; cwd?: string; maxResults?: number;
  }): Promise<{ matches: string[]; truncated?: boolean }>;
  grep(hostId: string, params: {
    root: string; pattern: string; path?: string; glob?: string; caseInsensitive?: boolean; maxResults?: number;
  }): Promise<{ matches: Array<{ path: string; line: number; text: string }>; truncated?: boolean }>;
  execCommand(hostId: string, params: {
    cwd: string; command: string; shell?: string; env?: Record<string, string>;
    background?: boolean; waitMs?: number; taskId?: string; sessionId?: string;
  }, timeoutMs?: number): Promise<{
    exitCode: number; stdout: string; stderr: string; timedOut?: boolean; backgroundTaskId?: string;
  }>;
  manageTask(hostId: string, params: {
    sessionId: string; action: 'list' | 'status' | 'send_input' | 'kill'; taskId?: string; input?: string;
  }): Promise<unknown>;
}

export interface AgentConfig {
  dataDir: string;
  workspaceDir?: string;
  claudeBinary: string;
  codexBinary: string;
  approvalTimeoutMs: number;
  runtimeIdleMs: number;
  credentials: AccountCredentials;
  execution: ExecutionHost;
  usage?: SlotUsage;
  catalogs: SlotModelCatalogs;
  /** Refuses a run whose slot or workspace container has no egress yet, instead of letting the CLI fail on network errors. */
  egress?: { assertBound(slotId: string): Promise<void>; assertWorkspaceBound?(userId: string): Promise<void> };
  /** User-configured custom API providers for the workspace-container Pi/Codex custom API harnesses. */
  userApiProviders?: UserApiProviderStore;
  /** User-managed custom System Prompt templates for custom API harnesses. */
  userSystemPrompts?: UserSystemPromptStore;
  /** The wrapper that runs a local project's shell commands on the host; null where they run beside the CLI. */
  hostShell?(context: AgentContext): Promise<string | null>;
  /** The tools a master agent uses to start and direct child agents. */
  orchestration?: OrchestrationHost;
  /** Follows the project jobs a conversation's commands start; sees every tool event. */
  jobs?: { observe(context: AgentContext, payload: unknown): void };
  /** Client workspace RPC bridge for Mode 1 (direct) tools and remote instruction file loading. */
  workspaces?: AgentWorkspaceBridge;
  /** Outbound MCP server connection pool and tool dispatcher. */
  mcp?: McpClientManager;
}

/** A tool the Hub serves to a conversation's CLI; `inputSchema` is a JSON Schema object. */
export interface HubTool { name: string; description: string; inputSchema: Record<string, unknown> }
export type HubToolContentItem =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string; bytes?: number; path?: string }
  | { type: 'audio'; mimeType: string; data: string; bytes?: number; path?: string };
export interface HubToolResult { text: string; content?: HubToolContentItem[]; isError?: boolean }

export interface OrchestrationHost {
  toolsFor(context: AgentContext): HubTool[];
  /** Calls that make other conversations act; they follow the master's approval mode. */
  directs(tool: string): boolean;
  /** Compact live snapshot of available engines, roster profiles, children and limits for the master's prompt. */
  briefing?(context: AgentContext): string;
  /** Refreshes a master conversation's agent panel when a child conversation changes state externally. */
  publish?(masterId: string): void;
  clearInspectCache(sessionId: string): void;
  sessionDeleted(sessionId: string, masterId: string | null): void;
  call(context: AgentContext, tool: string, args: unknown, signal: AbortSignal): Promise<HubToolResult>;
}

export interface AgentContext {
  user: { id: string };
  account_identity?: string | null;
  runtime_home: string;
  runtime_kind?: 'conversation' | 'probe';
  slot: { id: string; home_dir: string; engine: AgentEngine; credential_revision: number; updated_at?: string };
  project: {
    id: string; local_path: string; remote_path: string; sync_name: string;
    dev_host_id?: string | null;
    client_mode?: 'direct' | 'mirrored';
    vm_path?: string | null;
    execution_mode?: 'local' | 'direct' | 'bwrap' | 'symlink' | null;
    /** Set for a run of a local project whose shell commands go back to the host over SSH. */
    host_shell?: string | null;
  };
  host?: AgentHostInfo | null;
  session: {
    id: string;
    engine: AgentEngine;
    slot_mode?: 'manual' | 'auto';
    native_session_id?: string | null;
    /** Set for a branch whose CLI has not yet forked its source's native session. */
    fork_native_id?: string | null;
    fork_native_anchor?: string | null;
    jsonl_file_path?: string | null;
    model?: string | null;
    model_is_explicit?: boolean;
    reasoning_effort?: string | null;
    reasoning_effort_is_explicit?: boolean;
    service_tier?: string | null;
    permission_mode?: string | null;
    agent_mode?: string | null;
    role_preset?: string | null;
    system_prompt_id?: string | null;
    /** Content-derived signature of the resolved custom System Prompt so edits invalidate stale resident CLIs. */
    system_prompt_signature?: string | null;
    command?: 'compact';
    turn_id?: string;
    goal?: { action: 'create' | 'resume'; objective?: string };
    orchestration?: number | boolean | null;
    orchestration_mode?: OrchestrationMode | null;
    super_read_mode?: SuperReadMode | null;
    parent_session_id?: string | null;
    agent_name?: string | null;
    agent_access?: 'read' | 'write' | null;
    /** The role a child took from its roster profile. */
    agent_instructions?: string | null;
    /** A child agent's working directory relative to the project root; edits outside it are refused. */
    agent_directory?: string | null;
    agent_isolation?: 'shared' | 'worktree' | null;
    review_peer?: number | null;
    swarm_id?: string | null;
    /** Explicit MCP server IDs for this session (JSON string[]); NULL follows project defaults. */
    mcp_servers_json?: string | null;
    /** Deterministic signature of effective external MCP tools so changes invalidate resident CLIs. */
    mcp_signature?: string | null;
  };
}

export interface AgentEvent {
  type: string;
  sessionId: string;
  payload: unknown;
}

export interface ApprovalRequest {
  sessionId: string;
  tool: string;
  input: Record<string, unknown>;
  signal?: AbortSignal;
  scheduleTimeout?: (callback: () => void, milliseconds: number) => () => void;
}

export interface ApprovalDecision {
  decision: 'allow' | 'deny';
  reason?: string;
}

export interface AgentCallbacks {
  event(event: AgentEvent): void;
  saveMessage(sessionId: string, role: string, content: string): void | Promise<void>;
  updateSession(sessionId: string, fields: {
    native_session_id?: string;
    native_inspect_tools?: number;
    status?: string;
    jsonl_file_path?: string;
  }): void | Promise<void>;
  approval(request: ApprovalRequest): Promise<ApprovalDecision>;
  flushWorkspace(sessionId: string): Promise<void>;
  /** Persists a user message with the IDs of its attached images, and returns its ID. */
  saveUserMessage(sessionId: string, content: string, images: string[], source?: MessageSource, id?: string): string;
  /** Reads uploaded images for the CLI; throws when one no longer exists. */
  loadImages(sessionId: string, ids: string[]): PromptImage[];
  /** Records a new turn for a saved message, or for a turn the CLI began after a background task. Returns the turn ID. */
  beginTurn(sessionId: string, origin: TurnOrigin, authorization: TurnAuthorization): string;
  /** Records the exact moment an engine consumed a mid-turn steering message. */
  steered?(sessionId: string, messageId: string, turnId?: string): void;
  quotaReached?(context: AgentContext, quota: QuotaFailure): void;
  prepareFailover?(context: AgentContext, quota: QuotaFailure, excludedSlotIds: string[], signal: AbortSignal): Promise<AgentContext>;
  verifyAutomaticSlot?(context: AgentContext): Promise<void>;
  // Must only inspect current eligibility; refreshing here could invalidate the frozen run identity.
  assertAutomaticSlot?(context: AgentContext): void;
  loadQueuedInputs?(sessionId: string): QueuedInput[];
  saveQueuedInputs?(sessionId: string, inputs: QueuedInput[]): void;
  /** Read for each question, so a changed setting applies to the next question of a running conversation. */
  questionPolicy(sessionId: string): QuestionPolicy;
  /** Keeps an unanswered question; it is answered later through a message. Throws when it cannot be kept. */
  deferQuestion(question: DeferredQuestion): void;
  /** Must never fail the run: usage statistics are secondary to the conversation. */
  recordTokenUsage?(owner: UsageOwner, update: TokenUsageUpdate): void;
  /** When true, idle resident CLIs close immediately after their turn ends instead of waiting `runtimeIdleMs`. */
  isMaintenanceMode?(): boolean;
}

export type TurnOrigin = { messageId: string } | { summary: string };

export interface TurnAuthorization { slotId: string; credentialRevision: number }
export type InputMode = 'steer' | 'queue' | 'interrupt';
/** Who wrote a user-role message the user did not type: a master agent's task, or its children's reports. */
export type MessageSource = 'delegation' | 'report';
/** `images` holds the IDs of uploaded images; their data is read only when the input is sent. */
export interface QueuedInput {
  id: string; content: string; prompt: string; queuedAt: string; messageId?: string; images?: string[]; source?: MessageSource;
}
/** An image attached to a user message, base64-encoded as both CLIs take it. */
export interface PromptImage { mediaType: string; data: string }
/** A user message as the CLI receives it: the text with project references expanded, and its images. */
export interface AgentPrompt { text: string; images: PromptImage[] }
/** A background task of the running CLI. */
export interface RunTask {
  id: string;
  description: string;
  type: string;
  status?: string;
  command?: string;
  cwd?: string;
  startedAt?: string;
  output?: string;
  canStop?: boolean;
}
export interface QuotaFailure { window: string; resetsAt: string | null }
export type AgentErrorKind = 'quota_exceeded' | 'runtime_error';
export interface AgentErrorDetail {
  message: string;
  errorKind?: AgentErrorKind;
  slotId?: string;
  engine?: AgentEngine;
  model?: string | null;
  window?: string | null;
  resetsAt?: string | null;
  attemptedSlotIds?: string[];
  turnId?: string;
}
export interface TurnOutcome { status: 'completed' | 'interrupted' | 'error'; error?: string; output?: string; quota?: QuotaFailure }

/** One resident CLI process; a conversation runs any number of turns in it. */
export interface AgentRun {
  process: ChildProcessWithoutNullStreams;
  /** Settles when the process has ended. */
  completion: Promise<void>;
  stop(): void;
  startTurn(prompt: AgentPrompt): Promise<void>;
  /** Reads the server's quota snapshot through this CLI without starting a conversation turn. */
  readUsage(): Promise<UsageUpdate>;
  /** Adds input to the active turn; false when there is none to join. `messageId` names the persisted message. */
  steer(prompt: AgentPrompt, messageId: string): Promise<boolean>;
  interruptTurn(): Promise<void>;
  /** No turn, task or goal needs this process any more. */
  isIdle(): boolean;
  /** Lets the process finish on its own; ends it after a short grace period. */
  close(): void;
  tasks(): RunTask[];
  taskDetail?(taskId: string): Promise<RunTask | null>;
  stopTask(taskId: string): Promise<void>;
  goal?: {
    get(): Promise<CodexGoal | null>;
    set(change: CodexGoalChange): Promise<CodexGoal | null>;
  };
  /** Answers a read-only side question (/btw) on the live CLI without affecting the main turn stream. */
  sideQuestion?(question: string, signal: AbortSignal, options?: {
    history?: { question: string; response: string }[];
    snapshot?: string;
    onDelta?: (chunk: string) => void;
    onProgress?: (event: Record<string, unknown>) => void;
  }): Promise<string | null>;
}

export interface RunServices {
  config: AgentConfig;
  context: AgentContext;
  control: RunControl;
  event(type: string, payload: unknown): void;
  update(fields: Parameters<AgentCallbacks['updateSession']>[1]): Promise<void>;
  approve(tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ApprovalDecision>;
  ask(questions: UserInputQuestion[], signal?: AbortSignal): Promise<UserInputOutcome>;
  verifyShell(): Promise<void>;
  /** Must be called synchronously with the end of the turn's output, before any event of a later turn. */
  turnEnded(outcome: TurnOutcome): void;
  /** The CLI began a turn by itself. */
  automaticTurn(origin: TurnOrigin): void;
  /** Called at the exact moment the engine consumes a mid-turn steering message. */
  steered(messageId: string): void;
  /** Something changed that can make the process idle or keep it from being idle. */
  activityChanged(): void;
  /** Tokens the CLI reported, attributed to the current turn. */
  recordTokenUsage(update: TokenUsageUpdate): void;
}
