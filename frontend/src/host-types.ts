export type ClientPlatform = "windows" | "macos" | "linux";

export interface ClientDevice {
  id: string;
  platform: ClientPlatform;
  arch: string;
  os_version: string;
  default_shell: string;
  homedir: string;
  last_seen_at: string | null;
  online?: boolean;
}

export interface JumpHostEndpoint {
  host: string;
  port: number;
  username: string;
}

export interface DevHost {
  id: string;
  kind?: "local" | "ssh" | "client";
  name: string;
  host: string;
  port: number;
  username: string;
  status: string;
  fingerprint?: string;
  jump_host?: string | null;
  jump_port?: number | null;
  jump_username?: string | null;
  jump_hosts?: JumpHostEndpoint[];
  device?: ClientDevice | null;
}

export function hostJumpHosts(
  host?: Pick<DevHost, "jump_host" | "jump_port" | "jump_username" | "jump_hosts"> | null,
): JumpHostEndpoint[] {
  if (!host) return [];
  if (Array.isArray(host.jump_hosts) && host.jump_hosts.length > 0) return host.jump_hosts;
  if (host.jump_host) {
    return [{
      host: host.jump_host,
      port: host.jump_port || 22,
      username: host.jump_username || "",
    }];
  }
  return [];
}

export function formatJumpChain(jumps: JumpHostEndpoint[], fallbackUsername = ""): string {
  return jumps
    .map((jump) => `${jump.username || fallbackUsername}@${jump.host}:${jump.port || 22}`)
    .join(" → ");
}

export type ClientProjectMode = "direct" | "mirrored";

export interface Project {
  id: string;
  name: string;
  dev_host_id: string;
  remote_path: string;
  local_path: string;
  path_mode: "auto" | "direct" | "bwrap" | "symlink";
  execution_mode: "local" | "direct" | "bwrap" | "symlink" | "client" | null;
  sync_status: string;
  client_mode?: ClientProjectMode;
  vm_path?: string | null;
  /** JSON of SkippedLinks, the symbolic links the sync last reported as skipped; null when there are none. */
  sync_skipped_links?: string | null;
  /** Set on a child agent's Git worktree: the master project it belongs to. It is listed with that project. */
  parent_project_id?: string | null;
  worktree_branch?: string | null;
  /** Run once in each new worktree of a child agent, such as installing dependencies. */
  worktree_setup?: string | null;
  /** Run by a Hub review loop after each coding round of a child agent, such as a build. */
  review_checks?: string | null;
}

export interface SkippedLink {
  /** alpha is the dev machine, beta the mirror on the pool machine. */
  side: "alpha" | "beta";
  path: string;
  reason: string;
}

export interface SkippedLinks {
  links: SkippedLink[];
  /** Skipped links Mutagen did not list individually. */
  more: number;
}

export interface SyncScanEntry {
  path: string;
  type: "file" | "directory";
  bytes: number;
  files: number;
  tracked: boolean | null;
}

export interface SyncScanLink {
  path: string;
  target: string;
  kind: "project" | "workspace" | "outside" | "invalid";
}

export interface SyncScan {
  remotePath: string;
  totalBytes: number;
  totalFiles: number;
  entries: SyncScanEntry[];
  links: SyncScanLink[];
  linkCount: number;
  truncated: boolean;
  /** Legacy .clinavatignore content returned by pre-create host sync-scan, if any. */
  rules?: string;
  /** Built-in ignore patterns returned alongside pre-create host sync-scan. */
  defaults?: string[];
}

export interface SyncProgress {
  description: string;
  /** Completed share between 0 and 1, or null while the amount of work is still unknown. */
  ratio: number | null;
  receivedFiles?: number;
  expectedFiles?: number;
  receivedBytes?: number;
  totalBytes?: number;
  error?: string;
}

export interface ProjectUsage {
  mirrorBytes: number | null;
}

export interface SyncRules {
  rules: string;
  /** Built-in patterns that apply to every project, in addition to the project's own rules. */
  defaults: string[];
}
