import { join } from 'node:path';
import type { ExecutionBinary } from '../execution/types.js';
import type { PermissionMode } from './permissions.js';

/**
 * The CLIs a slot can hold. What differs between them is stated here, or in a `Record<AgentEngine, …>` next to
 * the code that needs it, so adding an engine is a compile error everywhere it still needs an answer.
 */
export const agentEngines = ['claude', 'codex', 'antigravity', 'pi'] as const;
export type AgentEngine = typeof agentEngines[number];

export interface EngineProfile {
  label: string;
  binary: ExecutionBinary;
  /** True when this engine runs user-configured API providers in the user's workspace container instead of admin slots. */
  userApi?: boolean;
  /** The CLI's own directory in a slot home. */
  configDirectory: string;
  /** The account's login, relative to the slot home. */
  credentialFile: string;
  /** Native conversation storage in the CLI's directory. It belongs to the user, so it moves with them between slots. */
  sessionDirectories: readonly string[];
  sessionFiles: readonly string[];
  /** Entries of the CLI's directory that hold or guard the account; they never move with a user's profile. */
  protectedEntries: readonly string[];
  /** Account files whose temporary copies and backups the CLI leaves beside them, in the home and in the CLI's directory. */
  artifactBases: { home: readonly string[]; engine: readonly string[] };
  permissionModes: readonly PermissionMode[];
  /** The Hub may choose the account and switch it when the subscription quota runs out. */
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
  /** Can direct child agents through the Hub's tools as a master agent. */
  orchestration: boolean;
  /** The service lets an account spend a reset of its rate limits. */
  limitReset: boolean;
  /** The login an administrator runs in the slot's machine. */
  login(home: string): { argv: string[]; env: Record<string, string> };
}

export const engineProfiles: Record<AgentEngine, EngineProfile> = {
  claude: {
    label: 'Claude Code',
    binary: 'claude',
    configDirectory: '.claude',
    credentialFile: '.claude/.credentials.json',
    sessionDirectories: ['projects', 'file-history', 'todos', 'tasks', 'plans', 'paste-cache'],
    sessionFiles: [],
    protectedEntries: ['.credentials.json', '.claude.json', '.oauth_refresh.lock', '.oauth_refresh.lock.owner',
      '.credentials.json.lock', '.credentials.json.lock.owner', '.claude.json.lock', '.claude.json.lock.owner',
      '.storage-write', '.storage-write.lock'],
    artifactBases: { home: ['.claude.json'], engine: ['.credentials.json', '.claude.json'] },
    permissionModes: ['manual', 'accept-edits', 'auto', 'full-access', 'yolo'],
    automaticSlot: true,
    setupToken: true,
    rolePresets: false,
    goal: false,
    nativeSlashCommands: [],
    compact: true,
    orchestration: true,
    limitReset: true,
    login: home => ({ argv: ['claude', 'auth', 'login'], env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } }),
  },
  codex: {
    label: 'Codex',
    binary: 'codex',
    configDirectory: '.codex',
    credentialFile: '.codex/auth.json',
    sessionDirectories: ['sessions', 'archived_sessions', 'thread-writer-locks'],
    sessionFiles: ['goals_1.sqlite'],
    protectedEntries: ['auth.json', 'auth.json.lock', 'auth.json.lock.owner', '.auth.json.lock', '.auth-refresh.lock'],
    artifactBases: { home: [], engine: ['auth.json'] },
    permissionModes: ['manual', 'auto', 'full-access', 'yolo'],
    automaticSlot: false,
    setupToken: false,
    rolePresets: true,
    goal: true,
    nativeSlashCommands: [],
    compact: true,
    orchestration: true,
    limitReset: true,
    login: home => ({ argv: ['codex', '-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth'],
      env: { HOME: home, CODEX_HOME: join(home, '.codex') } }),
  },
  antigravity: {
    label: 'Antigravity',
    binary: 'agy',
    // agy keeps its own files one level down; ~/.gemini/config holds customizations shared with other Google tools.
    configDirectory: '.gemini/antigravity-cli',
    credentialFile: '.gemini/antigravity-cli/antigravity-oauth-token',
    sessionDirectories: ['conversations', 'brain', 'implicit'],
    sessionFiles: ['conversation_summaries.db'],
    // The installation's identity stays with the slot, like Claude's machine ID.
    protectedEntries: ['antigravity-oauth-token', 'installation_id', 'jetski_state.pbtxt'],
    artifactBases: { home: [], engine: ['antigravity-oauth-token'] },
    // Its auto mode runs commands in a sandbox without network, where remote-shell cannot reach the development host.
    permissionModes: ['manual', 'accept-edits', 'full-access', 'yolo'],
    automaticSlot: false,
    setupToken: false,
    rolePresets: false,
    goal: false,
    nativeSlashCommands: ['goal'],
    compact: false,
    orchestration: true,
    limitReset: false,
    // Without a D-Bus session bus agy stores the login in the home instead of the desktop keyring.
    login: home => ({ argv: ['agy'], env: { HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } }),
  },
  pi: {
    label: 'Pi (自定义 API)',
    binary: 'pi',
    userApi: true,
    configDirectory: '.pi',
    credentialFile: '',
    sessionDirectories: ['sessions'],
    sessionFiles: [],
    protectedEntries: [],
    artifactBases: { home: [], engine: [] },
    permissionModes: ['manual', 'accept-edits', 'full-access', 'yolo'],
    automaticSlot: false,
    setupToken: false,
    rolePresets: false,
    goal: false,
    nativeSlashCommands: [],
    compact: true,
    orchestration: true,
    limitReset: false,
    login: home => ({ argv: ['pi'], env: { HOME: home } }),
  },
};

export function isAgentEngine(value: unknown): value is AgentEngine {
  return agentEngines.includes(value as AgentEngine);
}

/** The column constraint of every table that records an engine. */
export const engineCheck = `CHECK(engine IN (${agentEngines.map(engine => `'${engine}'`).join(',')}))`;
/** Nullable engine constraint used by roster profiles whose CLI follows the master automatically. */
export const engineNullableCheck = `CHECK(engine IS NULL OR engine IN (${agentEngines.map(engine => `'${engine}'`).join(',')}))`;
