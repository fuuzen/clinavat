import type { Store } from '../database.js';
import type { ExecutionKind } from '../execution/types.js';
import type { McpSettings, McpTargetKind } from './types.js';

interface McpSettingsRow {
  enabled: number;
  allow_user_remote: number;
  allow_user_device_stdio: number;
  allow_user_workspace_stdio: number;
  allow_inbound_server: number;
  max_servers_per_user: number;
  max_tools_per_session: number;
}

const DEFAULT_SETTINGS: McpSettings = {
  enabled: true,
  allowUserRemote: true,
  allowUserDeviceStdio: true,
  allowUserWorkspaceStdio: false,
  allowInboundServer: true,
  maxServersPerUser: 20,
  maxToolsPerSession: 60,
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export class McpSettingsStore {
  constructor(private readonly store: Store) {}

  view(): McpSettings {
    const row = this.store.get<McpSettingsRow>(
      `SELECT enabled, allow_user_remote, allow_user_device_stdio, allow_user_workspace_stdio,
              allow_inbound_server, max_servers_per_user, max_tools_per_session
       FROM mcp_settings WHERE id=1`,
    );
    if (!row) return { ...DEFAULT_SETTINGS };
    return {
      enabled: row.enabled === 1,
      allowUserRemote: row.allow_user_remote === 1,
      allowUserDeviceStdio: row.allow_user_device_stdio === 1,
      allowUserWorkspaceStdio: row.allow_user_workspace_stdio === 1,
      allowInboundServer: row.allow_inbound_server === 1,
      maxServersPerUser: clampInt(row.max_servers_per_user, DEFAULT_SETTINGS.maxServersPerUser, 1, 200),
      maxToolsPerSession: clampInt(row.max_tools_per_session, DEFAULT_SETTINGS.maxToolsPerSession, 1, 500),
    };
  }

  save(patch: Partial<McpSettings>): McpSettings {
    const current = this.view();
    const next: McpSettings = {
      enabled: patch.enabled ?? current.enabled,
      allowUserRemote: patch.allowUserRemote ?? current.allowUserRemote,
      allowUserDeviceStdio: patch.allowUserDeviceStdio ?? current.allowUserDeviceStdio,
      allowUserWorkspaceStdio: patch.allowUserWorkspaceStdio ?? current.allowUserWorkspaceStdio,
      allowInboundServer: patch.allowInboundServer ?? current.allowInboundServer,
      maxServersPerUser: clampInt(patch.maxServersPerUser, current.maxServersPerUser, 1, 200),
      maxToolsPerSession: clampInt(patch.maxToolsPerSession, current.maxToolsPerSession, 1, 500),
    };
    this.store.run(
      `INSERT INTO mcp_settings(
         id, enabled, allow_user_remote, allow_user_device_stdio, allow_user_workspace_stdio,
         allow_inbound_server, max_servers_per_user, max_tools_per_session
       ) VALUES(1,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         enabled=excluded.enabled,
         allow_user_remote=excluded.allow_user_remote,
         allow_user_device_stdio=excluded.allow_user_device_stdio,
         allow_user_workspace_stdio=excluded.allow_user_workspace_stdio,
         allow_inbound_server=excluded.allow_inbound_server,
         max_servers_per_user=excluded.max_servers_per_user,
         max_tools_per_session=excluded.max_tools_per_session`,
      next.enabled ? 1 : 0,
      next.allowUserRemote ? 1 : 0,
      next.allowUserDeviceStdio ? 1 : 0,
      next.allowUserWorkspaceStdio ? 1 : 0,
      next.allowInboundServer ? 1 : 0,
      next.maxServersPerUser,
      next.maxToolsPerSession,
    );
    return next;
  }

  /**
   * Determines whether a user may run workspace-local stdio MCP servers.
   * In `process` mode this runs directly on the Hub host so non-admins require explicit opt-in;
   * in LXD `vm` mode each user is isolated in their own workspace container.
   */
  canUseWorkspaceStdio(isAdmin: boolean, executionKind: ExecutionKind): boolean {
    const current = this.view();
    if (!current.enabled) return false;
    if (isAdmin) return true;
    if (executionKind === 'vm') return true;
    return current.allowUserWorkspaceStdio;
  }

  checkTargetAllowed(
    targetKind: McpTargetKind,
    isAdmin: boolean,
    executionKind: ExecutionKind,
  ): { allowed: boolean; reason?: string } {
    const current = this.view();
    if (!current.enabled) return { allowed: false, reason: '管理员已关闭 MCP 功能' };
    if (isAdmin) return { allowed: true };
    if (targetKind === 'remote' && !current.allowUserRemote) {
      return { allowed: false, reason: '管理员已禁止普通成员添加远程 HTTP/SSE MCP 服务器' };
    }
    if ((targetKind === 'client' || targetKind === 'ssh') && !current.allowUserDeviceStdio) {
      return { allowed: false, reason: '管理员已禁止普通成员添加设备端/SSH stdio MCP 服务器' };
    }
    if (targetKind === 'workspace' && !this.canUseWorkspaceStdio(false, executionKind)) {
      return { allowed: false, reason: '宿主机进程模式下仅管理员可配置工作区本地 stdio MCP 服务器' };
    }
    return { allowed: true };
  }
}
