import type { PermissionMode } from "./types";

/** The CLIs a slot can hold, and what the web view shows and offers for each. Keep in line with backend/src/agent/engines.ts. */
export const agentEngines = ["claude", "codex", "antigravity", "pi"] as const;
export type AgentEngine = typeof agentEngines[number];

export interface EngineProfile {
  label: string;
  /** True when users configure their own API providers running in their workspace container instead of admin slots. */
  userApi?: boolean;
  permissionModes: readonly PermissionMode[];
  /** Conversations may let the Hub choose the account and switch it when the quota runs out. */
  automaticSlot: boolean;
  /** A slot may log in with a long-lived token instead of a browser login. */
  setupToken: boolean;
  rolePresets: boolean;
  /** Native RPC Goal controller with dedicated Goal panel (Codex thread/goal/*). */
  goal: boolean;
  /** Slash commands forwarded directly in the prompt text to the underlying CLI (e.g. Antigravity `/goal`). */
  nativeSlashCommands: readonly string[];
  /** `/compact` summarizes the native conversation. */
  compact: boolean;
  /** Offers speed tiers such as Fast alongside the standard speed. */
  serviceTier: boolean;
  /** Can direct child agents as a master agent. */
  orchestration: boolean;
  /** How the account's limits can be reset: Claude's weekly reset of the 5-hour window, Codex's reset credits, or not at all. */
  limitReset: "weekly" | "credits" | null;
}

export const engineProfiles: Record<AgentEngine, EngineProfile> = {
  claude: {
    label: "Claude Code",
    permissionModes: ["manual", "accept-edits", "auto", "full-access", "yolo"],
    automaticSlot: true,
    setupToken: true,
    rolePresets: false,
    goal: false,
    nativeSlashCommands: [],
    compact: true,
    serviceTier: false,
    orchestration: true,
    limitReset: "weekly",
  },
  codex: {
    label: "Codex",
    permissionModes: ["manual", "auto", "full-access", "yolo"],
    automaticSlot: false,
    setupToken: false,
    rolePresets: true,
    goal: true,
    nativeSlashCommands: [],
    compact: true,
    serviceTier: true,
    orchestration: true,
    limitReset: "credits",
  },
  antigravity: {
    label: "Antigravity",
    permissionModes: ["manual", "accept-edits", "full-access", "yolo"],
    automaticSlot: false,
    setupToken: false,
    rolePresets: false,
    goal: false,
    nativeSlashCommands: ["goal"],
    compact: false,
    serviceTier: false,
    orchestration: true,
    limitReset: null,
  },
  pi: {
    label: "Pi (自定义 API)",
    userApi: true,
    permissionModes: ["manual", "accept-edits", "full-access", "yolo"],
    automaticSlot: false,
    setupToken: false,
    rolePresets: false,
    goal: false,
    nativeSlashCommands: [],
    compact: true,
    serviceTier: false,
    orchestration: true,
    limitReset: null,
  },
};

export const engineLabel = (engine: AgentEngine) => engineProfiles[engine].label;
