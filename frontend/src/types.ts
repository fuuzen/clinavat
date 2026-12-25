import type { AgentEngine } from "./engines";
import type { DevHost, Project } from "./host-types";
import type { AgentMode, AgentProfile, OrchestrationMode, RolePreset, SuperReadMode } from "./orchestration-types";

export * from "./host-types";
export type * from "./orchestration-types";

export interface User {
  id: string;
  username: string;
  role: "admin" | "user";
  created_at: string;
  /** Set while an administrator has suspended the account. */
  suspended_at?: string | null;
  ssh_public_key?: string;
}

export interface Slot {
  id: string;
  label: string;
  engine: AgentEngine;
  status: "IDLE" | "RATE_LIMITED" | "DISABLED";
  auth_method: "oauth" | "token";
  token_expires_at?: string | null;
  /** When the slot's model catalog was last read from its CLI. */
  model_catalog_at?: string | null;
  allowed_user_ids?: string[];
  /** Whether the administrator lets the slot's assigned members spend its rate-limit resets. */
  members_can_reset: boolean;
  /** Whether the current user may spend this slot's resets; listed for the user's own slots. */
  can_reset_limits?: boolean;
  max_concurrent_users: 1;
  is_user_api?: boolean;
  in_use: boolean;
  in_use_by_you: boolean;
  active_user_id?: string | null;
  home_dir?: string;
  credential_revision: number;
  /** Bound custom System Prompt template ID (or "none") for virtual custom API slots. */
  system_prompt_id?: string | null;
  updated_at: string;
}

export interface Session {
  id: string;
  project_id: string;
  engine: AgentEngine;
  slot_mode: SlotMode;
  slot_id: string | null;
  title: string;
  status: string;
  updated_at: string;
  model?: string | null;
  reasoning_effort?: string | null;
  /** Codex's speed tier: null follows the defaults, "default" pins the standard speed. */
  service_tier?: string | null;
  permission_mode?: PermissionMode;
  agent_mode?: AgentMode;
  role_preset?: RolePreset;
  /** Optional per-session System Prompt override for custom API slots: null (follow provider), "none" (disable), or template ID. */
  system_prompt_id?: string | null;
  question_mode?: QuestionMode | null;
  question_timeout_ms?: number | null;
  /** Archived conversations are read-only and listed apart until restored. */
  archived_at?: string | null;
  forked_from_session_id?: string | null;
  forked_from_turn_id?: string | null;
  /** Set once the CLI has its own native session; Codex fixes a master's tools then. */
  native_session_id?: string | null;
  /** The master conversation that started this one as a child agent. */
  parent_session_id?: string | null;
  agent_name?: string | null;
  agent_access?: "read" | "write" | null;
  /** Relative to the conversation's project root; edits outside it are refused. */
  agent_directory?: string | null;
  agent_isolation?: "shared" | "worktree" | null;
  /** Set on a participant of a discussion; the stance is the position it argues from in a debate. */
  discussion_id?: string | null;
  discussion_stance?: string | null;
  /** The roster profiles this master may start, as JSON IDs; null for the whole roster. */
  agent_profiles?: string | null;
  /** 1 when the agent may start and direct child agents. */
  orchestration?: 0 | 1;
  /** 'off' for plain conversations, 'hybrid' for full-access master, 'super' for read-only delegate-first coordinator. */
  orchestration_mode?: OrchestrationMode | null;
  /** How far a Super Agent may read the project on its own. */
  super_read_mode?: SuperReadMode;
  /** Explicit per-session MCP server IDs override as JSON array; null inherits project defaults. */
  mcp_servers_json?: string | null;
  /** Latest prompt context tokens and context window reported by the CLI. */
  last_context_tokens?: number;
  last_context_window?: number;
}

/** What happens to a question nobody answers in time. */
export type QuestionMode = "skip" | "defer";
export interface QuestionPolicy {
  mode: QuestionMode;
  timeoutMs: number;
}
/** A field left null follows the next level of defaults. */
export interface QuestionPreference {
  mode: QuestionMode | null;
  timeoutMs: number | null;
}

export type SlotMode = "manual" | "auto";
export interface AccountSelection {
  engine: Session["engine"];
  slotMode: SlotMode;
  slotId?: string;
}

export type PermissionMode = "manual" | "accept-edits" | "auto" | "full-access" | "yolo";
export interface AgentSelection {
  model: string | null;
  reasoningEffort: string | null;
  /** Only Codex takes one: null follows the defaults, "default" pins the standard speed, anything else a model's tier ID. */
  serviceTier?: string | null;
}

/** A faster tier a Codex model offers, such as Fast. */
export interface AgentModelServiceTier {
  id: string;
  name: string;
  description?: string;
}

export interface AgentModel {
  id: string;
  name: string;
  description?: string;
  reasoningEfforts: { value: string; label: string; description?: string }[];
  defaultReasoningEffort?: string;
  serviceTiers?: AgentModelServiceTier[];
  defaultServiceTier?: string | null;
  isDefault?: boolean;
}

/** A user's own model, reasoning effort and speed tier for conversations that leave them to the default. */
export interface AgentPreference {
  model: string | null;
  reasoningEffort: string | null;
  serviceTier?: string | null;
  /** What the user's new conversations start with; null follows the site's default. */
  permissionMode: PermissionMode | null;
}

export type AgentPreferences = Record<AgentEngine, AgentPreference>;

/** A slot's saved model list and when it was read from the slot's CLI. */
export interface ModelCatalog {
  models: AgentModel[];
  refreshedAt: string;
  /** The slot user whose profile an administrator without access borrowed for the refresh. */
  runAs?: string;
}

export interface Message {
  id: string;
  session_id?: string;
  role: string;
  content: string;
  /** IDs of the images attached to a user message, as JSON; null when there are none. */
  images?: string | null;
  /** A user-role message the user did not type: a master agent's task, or its children's reports. */
  source?: "delegation" | "report" | null;
  created_at: string;
}

export interface Approval {
  id: string;
  session_id: string;
  tool: string;
  input: unknown;
  status: string;
  created_at: string;
}

export interface ToolEvent {
  id: string;
  name: string;
  input?: unknown;
  output?: string;
  status?: string;
  /** The subagent that made the call; absent for the conversation's own agent. */
  agent?: string;
}

export interface ActivityItem {
  id: string;
  kind: "text" | "reasoning" | "notice" | "tool" | "steer";
  text?: string;
  tool?: ToolEvent;
  final?: boolean;
  messageId?: string;
  at?: string;
}

export interface Turn {
  id: string;
  session_id: string;
  user_message_id: string;
  assistant_message_id?: string | null;
  started_at: string;
  completed_at?: string | null;
  duration_ms?: number | null;
  paused_at?: string | null;
  paused_ms?: number;
  slot_id?: string | null;
  credential_revision?: number | null;
  model?: string | null;
  reasoning_effort?: string | null;
  service_tier?: string | null;
  agent_mode?: AgentMode | null;
  orchestration_mode?: OrchestrationMode | null;
  status: "running" | "pausing" | "paused" | "completed" | "interrupted" | "error";
  items: ActivityItem[];
  /** False when historical turn items were omitted from the summary list and should be loaded on expand. */
  items_loaded?: boolean;
  /** Where the turn ends in the CLI's history; only turns that have one can be branched from. */
  native_ref?: string | null;
}

export interface MaintenanceState {
  enabled: boolean;
  message: string | null;
  enabledBy: string | null;
  enabledByUsername: string | null;
  enabledAt: string | null;
  updatedAt: string | null;
}

export interface MaintenanceActivity {
  activeSessions: number;
  activeTurns: number;
  pendingApprovals: number;
  idleResidentSessions: number;
  activeSlots: number;
  parkedSlots: number;
  readyToPublish: boolean;
}

export type ArchivedSessionKind = "all" | "primary" | "child";

export interface ArchivedSessionItem extends Session {
  project_name?: string;
  root_project_id?: string;
}

export interface ArchivedSessionsResponse {
  items: ArchivedSessionItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface SessionBackgroundActivity {
  session_id: string;
  monitors: number;
  tasks: number;
}

export interface Overview {
  user: User;
  slots: Slot[];
  hosts: DevHost[];
  projects: Project[];
  sessions: Session[];
  archivedSessionsCount?: number;
  questionDefaults: QuestionPolicy;
  agentDefaults: AgentPreferences;
  deferredQuestions: { session_id: string; count: number }[];
  backgroundActivity?: SessionBackgroundActivity[];
  agentProfiles: AgentProfile[];
  systemPrompts?: UserSystemPrompt[];
  maintenance?: MaintenanceState;
}

export interface PoolEvent {
  type: string;
  sessionId?: string;
  payload?: Record<string, unknown> | string;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
}

export interface UsageWindow {
  key: string;
  label: string;
  usedPercent: number | null;
  resetsAt: string | null;
  windowMinutes: number | null;
  limited?: boolean;
}

export interface ResetCredit {
  id: string;
  title: string | null;
  description: string | null;
  expiresAt: string | null;
}

export interface LimitResetResult {
  outcome: string;
  message: string;
  detail: string | null;
  usage: SlotUsage;
}

export interface SlotUsage {
  slotId: string;
  state: "pending" | "ok" | "error" | "unavailable";
  plan: string | null;
  windows: UsageWindow[];
  credits: { balance: string | null; unlimited: boolean } | null;
  /** Codex resets the account has earned; `credits` is null when only the count is known. */
  resetCredits: { available: number; credits: ResetCredit[] | null } | null;
  limited: boolean | null;
  observedAt: string | null;
  /** When the reading stops counting as current; set by the administrator's validity period. */
  expiresAt: string | null;
  checkedAt: string | null;
  source: "query" | "event" | null;
  stale: boolean;
  refreshing: boolean;
  error: string | null;
  subscription: SlotSubscription | null;
  login: SlotLogin | null;
}

/** How often idle slots are queried, and how long a reading stays current. */
export interface UsageSettings {
  refreshIntervalMs: number;
  staleAfterMs: number;
}

/** Only long-lived tokens have a fixed end; a browser login's access token is renewed by the CLI while the login lasts. */
export interface SlotLogin {
  method: "oauth" | "token" | "apikey" | "none";
  expiresAt: string | null;
  accessExpiresAt: string | null;
  refreshedAt: string | null;
}

/** Read from the slot's login files: Codex states when the paid period ends, Claude only when it began. */
export interface SlotSubscription {
  plan: string | null;
  tier: string | null;
  startedAt: string | null;
  expiresAt: string | null;
  verifiedAt: string | null;
}

export interface GitState {
  branch: string;
  status: string;
  diff: string;
}

/** How a message sent during a running reply is handled. */
export type InputMode = "steer" | "queue" | "interrupt";
export interface RuntimeTask {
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
/** The conversation's resident CLI process, as reported by the Hub. */
export interface SessionRuntime {
  resident: boolean;
  turnActive: boolean;
  queue: { id: string; content: string; queuedAt: string; images?: number }[];
  tasks: RuntimeTask[];
  switching?: { fromSlotId: string; attempt: number; targetSlotId?: string };
  settling?: boolean;
}

/** Tokens and API-price cost per user, slot and model over a period; `unpriced` records lack a known price. */
export interface TokenUsageRow {
  user_id: string;
  username: string | null;
  slot_id: string;
  slot_label: string | null;
  engine: AgentEngine;
  model: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_usd: number | null;
  unpriced: number;
  last_used_at: string;
}

export interface TokenUsageReport {
  days: number | null;
  hours?: number | null;
  from: string | null;
  to: string | null;
  priceSnapshotDate: string;
  rows: TokenUsageRow[];
}

export interface SessionTokenUsage {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cost_usd: number | null;
  unpriced: number;
}

/** USD per million tokens: input, cache read, cache write, output; a missing cache price uses the input price. */
export type ModelPrice = [number, number | null, number | null, number];

export interface ModelPriceList {
  snapshot: { source: "bundled" | "imported"; date: string; models: number };
  entries: { model: string; price: ModelPrice; snapshot: ModelPrice | null; custom: boolean }[];
  /** Models used without a CLI estimate that no price covers. */
  unpricedModels: string[];
}

export type UserApiHarness = "pi" | "codex";

export type UserApiProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface CodexCustomApiFeatures {
  webSearch?: "live" | "cached" | "disabled";
  imageGeneration?: boolean;
  responsesWebsocketsV2?: boolean;
  apiKeyModelDiscovery?: boolean;
  goals?: boolean;
  sandboxNetworkAccess?: boolean;
  wireApi?: "responses" | "chat";
}

export interface UserApiModelConfig {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface UserApiProvider {
  id: string;
  label: string;
  harness: UserApiHarness;
  apiProtocol: UserApiProtocol;
  baseUrl: string;
  modelCatalogUrl: string | null;
  hasApiKey: boolean;
  authHeader: boolean;
  supportsWebsockets: boolean;
  headerNames: string[];
  codexFeatures: CodexCustomApiFeatures;
  systemPromptId: string | null;
  models: UserApiModelConfig[];
  discoveredModels: UserApiModelConfig[];
  discoveredAt: string | null;
  status: "IDLE" | "DISABLED";
  createdAt: string;
  updatedAt: string;
}

export interface UserApiPreset {
  id: string;
  label: string;
  harness: UserApiHarness;
  apiProtocol: UserApiProtocol;
  baseUrl: string;
  authHeader: boolean;
  supportsWebsockets?: boolean;
  codexFeatures?: CodexCustomApiFeatures;
  sampleModels: UserApiModelConfig[];
}

export interface CustomApiSettings {
  enabled: boolean;
  allowCustomBaseUrl: boolean;
  defaultWorkspaceEgressNode: string | null;
}

export interface UserApiProvidersResponse {
  settings: CustomApiSettings;
  presets: UserApiPreset[];
  providers: UserApiProvider[];
}

export const SYSTEM_PROMPT_NONE = "none" as const;
export type UserSystemPromptMode = "append" | "replace";

export interface UserSystemPrompt {
  id: string;
  name: string;
  description: string | null;
  mode: UserSystemPromptMode;
  content: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserSystemPromptPreset {
  id: string;
  name: string;
  description: string;
  mode: UserSystemPromptMode;
  content: string;
}

export interface UserSystemPromptsResponse {
  presets: UserSystemPromptPreset[];
  prompts: UserSystemPrompt[];
}
