import { isIP } from 'node:net';

export interface RuntimeConfig {
  dataDir: string;
  workspaceDir: string;
  /** Paths a local project may neither contain nor lie within, because projects are mounted into slot machines. */
  protectedPaths?: string[];
  encryptionKey: string;
  sshBinary?: string;
  scpBinary?: string;
  sshKeygenBinary?: string;
  mutagenBinary?: string;
}

export const maxJumpHosts = 5;

export interface JumpHostEndpoint {
  host: string;
  port: number;
  username: string;
}

export interface DevHost {
  id: string;
  user_id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  kind?: 'ssh' | 'local' | 'client';
  jump_host?: string | null;
  jump_port?: number | null;
  jump_username?: string | null;
  jump_hosts?: string | JumpHostEndpoint[] | null;
}

export function jumpKeyId(hostId: string, index: number): string {
  return index === 0 ? `${hostId}-jump` : `${hostId}-jump-${index}`;
}

export function parseJumpHosts(
  host: Pick<DevHost, 'jump_host' | 'jump_port' | 'jump_username' | 'jump_hosts'>,
): JumpHostEndpoint[] {
  const raw = host.jump_hosts;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as JumpHostEndpoint[];
    } catch {
      // Fall back to legacy single-jump columns if stored JSON is malformed.
    }
  }
  if (host.jump_host) {
    return [{
      host: host.jump_host,
      port: host.jump_port ?? 22,
      username: host.jump_username ?? '',
    }];
  }
  return [];
}

export function serializeJumpHostsColumn(jumps: JumpHostEndpoint[]): string | null {
  return jumps.length ? JSON.stringify(jumps) : null;
}

export interface WorkspaceProject {
  id: string;
  user_id: string;
  dev_host_id: string;
  remote_path: string;
  local_path: string;
  sync_name: string;
  path_mode: 'auto' | 'direct' | 'bwrap' | 'symlink';
  execution_mode: 'direct' | 'bwrap' | 'symlink' | 'local' | null;
  client_mode?: 'direct' | 'mirrored';
  vm_path?: string | null;
  sync_rules: string | null;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function assertIdentifier(value: string): void {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(value)) throw new Error('无效的资源标识符');
}

export function shellQuote(value: string): string {
  if (value.includes('\0')) throw new Error('命令参数包含无效字符');
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function remoteBash(command: string): string {
  const encoded = Buffer.from(command).toString('base64');
  // The SSH login shell may be fish; only Bash decodes and interprets the command payload.
  return `bash -c 'eval "$(printf %s ${encoded} | base64 -d)"'`;
}

export function isValidSshHost(value: string): boolean {
  return value.length <= 253 && ((isIP(value) !== 0 && !value.includes('%'))
    || /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(value));
}

export function isValidSshUsername(username: string): boolean {
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(username);
}

export function assertSshHost(host: DevHost): void {
  if (host.kind === 'client') throw new Error('客户端开发机连接通道尚未启用');
  if (host.kind && host.kind !== 'ssh') throw new Error('仅 SSH 开发机支持此连接方式');
}

export function assertHostOwner(userId: string, host: DevHost): void {
  assertIdentifier(userId);
  assertIdentifier(host.id);
  if (host.user_id !== userId) throw new Error('无权访问此开发机');
  if (host.kind === 'local') return;
  if (host.kind === 'client') {
    if (!/^[^\s\0-\x1f\x7f]{1,253}$/.test(host.host)) throw new Error('开发机地址格式无效');
    if (!Number.isInteger(host.port) || host.port < 0 || host.port > 65535) throw new Error('开发机端口无效');
    return;
  }
  if (!isValidSshHost(host.host)) throw new Error('开发机地址格式无效');
  if (!isValidSshUsername(host.username)) throw new Error('SSH 用户名格式无效');
  if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) throw new Error('SSH 端口无效');
  const jumps = parseJumpHosts(host);
  if (jumps.length > maxJumpHosts) throw new Error(`最多支持 ${maxJumpHosts} 级跳板机`);
  for (let i = 0; i < jumps.length; i++) {
    const jump = jumps[i]!;
    const prefix = jumps.length > 1 ? `第 ${i + 1} 级跳板机` : '跳板机';
    if (!jump.host || !isValidSshHost(jump.host)) throw new Error(`${prefix}地址格式无效`);
    if (!jump.username || !isValidSshUsername(jump.username)) throw new Error(`${prefix} SSH 用户名格式无效`);
    if (!Number.isInteger(jump.port) || jump.port < 1 || jump.port > 65535) throw new Error(`${prefix} SSH 端口无效`);
  }
  if (!jumps.length && (host.jump_host != null || host.jump_port != null || host.jump_username != null)) {
    throw new Error('跳板机配置不完整');
  }
}

export function assertRemotePath(value: string): void {
  if (!value.startsWith('/') || /[\0\r\n]/.test(value) || value.length > 4096) {
    throw new Error('远端目录必须是有效的绝对路径');
  }
}
