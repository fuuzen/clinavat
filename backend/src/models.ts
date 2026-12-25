import type { PermissionMode } from './agent/permissions.js';
import type { AgentMode, QuestionMode, RolePreset } from './agent/session-settings.js';
import type { AgentEngine } from './agent/engines.js';
import type { OrchestrationMode, SuperReadMode } from './agent/orchestration-tools.js';
import type { JumpHostEndpoint } from './runtime/types.js';

export interface User {
  id: string; username: string; password_hash: string; role: 'admin' | 'user'; created_at: string;
  suspended_at?: string | null;
  question_mode?: QuestionMode | null; question_timeout_ms?: number | null;
}
export interface Slot {
  id: string; label: string; home_dir: string; engine: AgentEngine;
  status: 'IDLE' | 'RATE_LIMITED' | 'DISABLED';
  /** `token` slots authenticate with a long-lived `claude setup-token` token instead of a browser login. */
  auth_method: 'oauth' | 'token';
  token_expires_at: string | null;
  members_can_reset: 0 | 1;
  /** The saved model catalog as JSON, and when it was read from the slot's CLI. */
  model_catalog: string | null;
  model_catalog_at: string | null;
  credential_revision: number;
  /** Bound custom System Prompt template ID (or 'none') for virtual custom API slots. */
  system_prompt_id?: string | null;
  updated_at: string;
}
export interface Host {
  id: string; user_id: string; name: string; host: string; port: number; username: string;
  kind: 'ssh' | 'local' | 'client';
  status: string; created_at: string;
  jump_host?: string | null; jump_port?: number | null; jump_username?: string | null;
  jump_hosts?: string | JumpHostEndpoint[] | null;
}
export interface ClientDevice {
  id: string;
  dev_host_id: string;
  user_id: string;
  public_key: string;
  platform: string;
  arch: string;
  os_version: string;
  default_shell: string;
  homedir: string;
  last_seen_at: string | null;
  created_at: string;
}
export interface Project {
  id: string; user_id: string; dev_host_id: string; name: string; remote_path: string;
  local_path: string; sync_name: string; sync_status: string; created_at: string;
  path_mode: 'auto' | 'direct' | 'bwrap' | 'symlink';
  execution_mode: 'direct' | 'bwrap' | 'symlink' | 'local' | null;
  client_mode?: 'direct' | 'mirrored';
  vm_path?: string | null;
  sync_rules: string | null;
  sync_skipped_links?: string | null;
  /** Set on a child agent's worktree project: its master project, and where its checkout lives. */
  parent_project_id?: string | null;
  /** The repository root on the development host (or the host) that the worktree belongs to. */
  worktree_repo?: string | null;
  /** The worktree's root; the project's remote path may be a directory inside it. */
  worktree_path?: string | null;
  worktree_branch?: string | null;
  /** The commit the branch started from. */
  worktree_base?: string | null;
  /** 'changes' when its branch has commits to merge, 'conflict' after a merge stopped, 'resolving' while the user resolves one. */
  worktree_state?: 'changes' | 'conflict' | 'resolving' | null;
  worktree_conflicts?: string | null;
  worktree_setup?: string | null;
  /** Delivery checks a Hub-run review loop runs after each coding round. */
  review_checks?: string | null;
}
export interface Session {
  id: string; project_id: string; user_id: string; engine: AgentEngine; slot_id: string | null;
  slot_mode: 'manual' | 'auto';
  title: string; status: string; native_session_id: string | null;
  last_context_tokens: number; last_context_window: number;
  jsonl_file_path: string | null; created_at: string; updated_at: string;
  model: string | null; reasoning_effort: string | null; service_tier: string | null;
  permission_mode: PermissionMode;
  agent_mode: AgentMode;
  role_preset: RolePreset;
  /** Optional per-session System Prompt override for custom API slots: null (follow provider), 'none' (disable), or prompt ID. */
  system_prompt_id?: string | null;
  question_mode: QuestionMode | null;
  question_timeout_ms: number | null;
  /** Archived conversations are hidden from the workspace list and accept no input until restored. */
  archived_at: string | null;
  forked_from_session_id: string | null;
  forked_from_turn_id: string | null;
  /** The source's native session and the point to fork it at, used by the branch's first run. */
  fork_native_id: string | null;
  fork_native_anchor: string | null;
  /** The master conversation that started this one as a child agent; NULL for conversations the user started. */
  parent_session_id: string | null;
  agent_name: string | null;
  agent_access: 'read' | 'write' | null;
  /** Whether the agent may start and direct child agents through the Hub's tools. */
  orchestration: 0 | 1;
  /** 'off' for plain conversations, 'hybrid' for full-access master, 'super' for read-only delegate-first coordinator. */
  orchestration_mode?: OrchestrationMode | null;
  super_read_mode?: SuperReadMode;
  native_inspect_tools?: number;
  agent_profile?: string | null;
  /** A child agent's working directory relative to its project's root; NULL for the root. */
  agent_directory: string | null;
  agent_isolation: 'shared' | 'worktree' | null;
  /** 1 when a child conversation should automatically archive once its work is delivered and settled. */
  agent_ephemeral?: 0 | 1 | null;
  /** Set on a participant of a discussion. */
  discussion_id: string | null;
  discussion_stance: string | null;
  /** The roster profiles a master may start, as JSON IDs; NULL for all of the user's. */
  agent_profiles: string | null;
  /** The role a child took from its roster profile. */
  agent_instructions: string | null;
  /** 1 for a child that has worked in a Hub-run review loop and may ask its peer through ask_peer. */
  review_peer?: 0 | 1;
  /** Set on a member of a Clinavat /swarm session so it receives swarm_post / swarm_read tools. */
  swarm_id?: string | null;
  /** Optional explicit MCP server IDs for this session (JSON string[]); NULL follows project defaults. */
  mcp_servers_json?: string | null;
}
export interface AgentProfile {
  id: string; user_id: string; name: string; engine: AgentEngine | null; slot_id: string | null; model: string | null;
  reasoning_effort: string | null; service_tier: string | null; access: 'read' | 'write'; instructions: string | null;
  mcp_servers_json?: string | null;
  created_at: string;
}
export interface AgentProfileView extends AgentProfile {
  builtIn: boolean;
  customized: boolean;
  summary: string | null;
  preferCrossEngine?: boolean;
}
export interface PoolEvent { type: string; sessionId?: string; payload: unknown }
export class HttpError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}
