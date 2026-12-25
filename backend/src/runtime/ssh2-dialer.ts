import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';
import { Client, type ClientChannel } from 'ssh2';
import type { DevHostApprovalStore } from './dev-host-approvals.js';
import type { SshManager } from './ssh.js';
import { endpointAddress } from './ssh-probe.js';
import { dialAuthorizedTcp, type SshTargetPolicy } from './target-policy.js';
import { assertHostOwner, assertSshHost, type DevHost } from './types.js';

export interface Ssh2RevokeFilter {
  userId?: string;
  devHostId?: string;
  pinnedIp?: string;
  port?: number;
}

export interface Ssh2SecurityOptions {
  policy: SshTargetPolicy;
  approvals: DevHostApprovalStore;
  requirePrivateApproval: boolean;
  isUserActive?: (userId: string) => boolean;
}

export interface DialSsh2Options {
  userId: string;
  host: DevHost;
  ssh: SshManager;
  security: Ssh2SecurityOptions;
  signal?: AbortSignal;
  timeoutMs?: number;
  beforeDial?: () => Promise<void>;
  onRevoke?: (reason?: string) => void;
  onError?: (error: Error, label: string) => void;
  onClose?: (fromJump: boolean) => void;
}

export interface DialedSsh2Connection {
  readonly id: string;
  readonly client: Client;
  readonly pinnedIp: string;
  readonly port: number;
  close(): void;
}

interface ActiveSsh2Socket {
  id: string;
  userId: string;
  devHostId: string;
  pinnedIp: string;
  port: number;
  rawSocket: Socket;
  revoke: (reason?: string) => void;
}

const privateApprovalRequiredMessage =
  '该内网开发机尚未获得管理员审批，请联系管理员在「网关 / 内网开发机审批」面板批准后再连接';
const userUnavailableMessage = '用户账号已停用或不存在，无法建立 SSH 连接';

const activeSsh2Sockets = new Map<string, ActiveSsh2Socket>();

/** Disconnects matching active SSH2 TCP sockets (Web terminals and SSH MCP channels) immediately. */
export function revokeSsh2Sockets(filter: Ssh2RevokeFilter, reason = '开发机连接授权已变更，连接已断开'): number {
  const matched: ActiveSsh2Socket[] = [];
  for (const entry of activeSsh2Sockets.values()) {
    if (filter.userId !== undefined && entry.userId !== filter.userId) continue;
    if (filter.devHostId !== undefined && entry.devHostId !== filter.devHostId) continue;
    if (filter.pinnedIp !== undefined && entry.pinnedIp !== filter.pinnedIp) continue;
    if (filter.port !== undefined && entry.port !== filter.port) continue;
    matched.push(entry);
  }
  for (const entry of matched) {
    activeSsh2Sockets.delete(entry.id);
    entry.revoke(reason);
  }
  return matched.length;
}

function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'SSH 连接已取消');
  err.name = 'AbortError';
  return err;
}

/**
 * Dials an authenticated, host-key-verified and target-policy-checked `ssh2.Client` (including multi-hop jump chains).
 * Shared by interactive Web terminals and SSH stdio MCP transports.
 */
export async function dialSsh2Client(options: DialSsh2Options): Promise<DialedSsh2Connection> {
  const { userId, host, ssh, security, signal } = options;
  const timeoutMs = options.timeoutMs ?? 15_000;
  assertHostOwner(userId, host);
  assertSshHost(host);
  if (signal?.aborted) throw createAbortError(signal.reason);

  const jumpHosts = ssh.jumpHosts(host);
  const firstHop = jumpHosts[0] ?? host;
  const classified = await security.policy.classifyTarget(firstHop.host, firstHop.port);

  const assertStillAuthorized = () => {
    if (security.isUserActive && !security.isUserActive(userId)) {
      throw new Error(userUnavailableMessage);
    }
    if (security.requirePrivateApproval && classified.kind === 'private'
      && !security.approvals.findApproved(userId, classified.pinnedIp, classified.port)) {
      throw new Error(privateApprovalRequiredMessage);
    }
  };
  assertStillAuthorized();

  if (options.beforeDial) await options.beforeDial();
  if (signal?.aborted) throw createAbortError(signal.reason);

  const [privateKey, hostKeys, jumpCredentials] = await Promise.all([
    ssh.terminalIdentity(userId, host),
    ssh.knownHostKeys(userId, host),
    Promise.all(jumpHosts.map(async jump => ({
      jump,
      privateKey: await ssh.terminalIdentity(userId, jump),
      hostKeys: await ssh.knownHostKeys(userId, jump),
    }))),
  ]);
  if (!hostKeys.length) throw new Error('请先验证开发机 SSH 连接和主机密钥');
  for (let i = 0; i < jumpCredentials.length; i++) {
    if (!jumpCredentials[i]!.hostKeys.length) {
      const label = jumpCredentials.length > 1 ? `第 ${i + 1} 级跳板机` : '跳板机';
      throw new Error(`请先验证${label} SSH 连接和主机密钥`);
    }
  }
  if (signal?.aborted) throw createAbortError(signal.reason);

  await security.policy.assertNotDenied(classified.pinnedIp);
  assertStillAuthorized();

  const dialed = await dialAuthorizedTcp(classified.pinnedIp, classified.port, timeoutMs);
  if (signal?.aborted) {
    dialed.destroy();
    throw createAbortError(signal.reason);
  }
  // Re-check approval and user status synchronously after dial to close the TOCTOU window before registration.
  try {
    assertStillAuthorized();
  } catch (error) {
    dialed.destroy();
    throw error;
  }

  const connectionId = randomUUID();
  const client = new Client();
  const jumpClients: Client[] = [];
  const tunnels: ClientChannel[] = [];
  let closed = false;
  let ready = false;

  const close = () => {
    if (closed) return;
    closed = true;
    activeSsh2Sockets.delete(connectionId);
    try { client.end(); } catch { /* ignore */ }
    for (let i = tunnels.length - 1; i >= 0; i--) {
      try { tunnels[i]!.destroy(); } catch { /* ignore */ }
    }
    for (let i = jumpClients.length - 1; i >= 0; i--) {
      try { jumpClients[i]!.end(); } catch { /* ignore */ }
    }
    if (!dialed.destroyed) dialed.destroy();
  };

  activeSsh2Sockets.set(connectionId, {
    id: connectionId,
    userId,
    devHostId: host.id,
    pinnedIp: classified.pinnedIp,
    port: classified.port,
    rawSocket: dialed,
    revoke: reason => {
      try { options.onRevoke?.(reason); } finally { close(); }
    },
  });
  dialed.once('close', () => { activeSsh2Sockets.delete(connectionId); });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanupAbort = () => signal?.removeEventListener('abort', onAbort);
    const failHandshake = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      close();
      reject(error);
    };
    const onAbort = () => failHandshake(createAbortError(signal?.reason));
    signal?.addEventListener('abort', onAbort, { once: true });

    const notifyRuntimeError = (error: Error, label: string) => {
      if (!settled) { failHandshake(error); return; }
      if (closed) return;
      options.onError?.(error, label);
      close();
    };
    const notifyRuntimeClose = (fromJump: boolean) => {
      if (!settled) {
        failHandshake(new Error(fromJump ? '跳板机连接已关闭' : 'SSH 连接已关闭'));
        return;
      }
      if (closed) return;
      options.onClose?.(fromJump);
      close();
    };

    client.on('error', error => notifyRuntimeError(error, 'SSH 连接错误'));
    client.on('close', () => notifyRuntimeClose(false));
    client.on('ready', () => {
      if (closed) { client.end(); return; }
      ready = true;
      if (!settled) {
        settled = true;
        cleanupAbort();
        resolve();
      }
    });

    const connectTarget = (sock: ClientChannel | Socket) => client.connect({
      sock,
      username: host.username,
      privateKey,
      readyTimeout: timeoutMs,
      keepaliveInterval: 30_000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer) => hostKeys.some(known => key.length === known.length && timingSafeEqual(key, known)),
    });

    const connectJumpHop = (index: number, sock: ClientChannel | Socket) => {
      if (closed) return;
      if (index >= jumpCredentials.length) {
        connectTarget(sock);
        return;
      }
      const { jump, privateKey: jumpPrivateKey, hostKeys: jumpHostKeys } = jumpCredentials[index]!;
      const label = jumpCredentials.length > 1 ? `第 ${index + 1} 级跳板机（${endpointAddress(jump)}）` : '跳板机';
      const nextEndpoint = jumpCredentials[index + 1]?.jump ?? host;
      const nextLabel = jumpCredentials[index + 1] ? `第 ${index + 2} 级跳板机（${endpointAddress(nextEndpoint)}）` : '开发机';
      const hopClient = new Client();
      jumpClients.push(hopClient);
      hopClient.on('error', error => {
        notifyRuntimeError(new Error(`${label}连接失败：${error.message}`), '跳板机连接错误');
      });
      hopClient.on('close', () => notifyRuntimeClose(true));
      hopClient.on('ready', () => {
        if (closed) { hopClient.end(); return; }
        hopClient.forwardOut('127.0.0.1', 0, nextEndpoint.host, nextEndpoint.port, (error, stream) => {
          if (error) {
            notifyRuntimeError(new Error(`${label}无法转发到${nextLabel}：${error.message}`), '跳板机转发失败');
            return;
          }
          if (closed) { stream.destroy(); return; }
          tunnels.push(stream);
          stream.on('error', (streamError: Error) => {
            notifyRuntimeError(new Error(`${label}转发中断：${streamError.message}`), '跳板机转发中断');
          });
          connectJumpHop(index + 1, stream);
        });
      });
      hopClient.connect({
        sock,
        username: jump.username,
        privateKey: jumpPrivateKey,
        readyTimeout: timeoutMs,
        keepaliveInterval: 30_000,
        keepaliveCountMax: 3,
        hostVerifier: (key: Buffer) => jumpHostKeys.some(known => key.length === known.length && timingSafeEqual(key, known)),
      });
    };

    connectJumpHop(0, dialed);
  });

  if (!ready || closed) {
    close();
    throw new Error('SSH 连接已关闭');
  }

  return {
    id: connectionId,
    client,
    pinnedIp: classified.pinnedIp,
    port: classified.port,
    close,
  };
}
