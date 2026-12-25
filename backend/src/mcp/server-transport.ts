import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Context } from '../context.js';
import { HttpError } from '../models.js';
import type { McpJsonRpcMessage } from './protocol.js';
import { authenticateMcpPat, type AuthenticatedMcpPat } from './server-auth.js';
import type { McpInboundTools } from './server-tools.js';
import type { McpSettingsStore } from './settings.js';
import type { McpStore } from './store.js';
import { MCP_PROTOCOL_VERSION } from './types.js';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26']);
const SESSION_IDLE_TTL_MS = 30 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_TOTAL_SESSIONS = 200;
const MAX_SESSIONS_PER_USER = 20;
const MAX_STREAMS_PER_SESSION = 4;
const MAX_BATCH_SIZE = 50;

interface SseStreamEntry { response: ServerResponse; heartbeat: NodeJS.Timeout; cleanup: () => void }
interface InboundSession {
  id: string; userId: string; tokenId: string; tokenHash: string;
  protocolVersion: string; createdAt: number; lastActivityAt: number;
  streams: Set<SseStreamEntry>;
}

function readHeader(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0]?.trim() : value?.trim();
}

function wantsSseOnly(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  return lower.includes('text/event-stream') && !lower.includes('application/json') && !lower.includes('*/*');
}

function jsonRpcResult(id: string | number, result: unknown): McpJsonRpcMessage {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): McpJsonRpcMessage {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function sendJsonOrSse(
  reply: FastifyReply,
  payload: McpJsonRpcMessage | McpJsonRpcMessage[],
  sseOnly: boolean,
  sessionId?: string,
  protocolVersion?: string,
): FastifyReply {
  if (sessionId) reply.header('Mcp-Session-Id', sessionId);
  if (protocolVersion) reply.header('MCP-Protocol-Version', protocolVersion);
  if (sseOnly) {
    reply.header('Content-Type', 'text/event-stream; charset=utf-8');
    reply.header('Cache-Control', 'no-cache, no-transform');
    reply.header('X-Accel-Buffering', 'no');
    return reply.code(200).send(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  }
  return reply.code(200).header('Content-Type', 'application/json; charset=utf-8').send(payload);
}

/**
 * Inbound MCP Streamable HTTP (`2025-03-26` / `2025-06-18`) server mounted at exact `/api/mcp`.
 * Enforces PAT token ownership per session, bounded SSE lifecycles, and immediate revocation hooks.
 */
export class McpInboundServer {
  private readonly sessions = new Map<string, InboundSession>();
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly context: Context,
    private readonly mcpStore: McpStore,
    private readonly settings: McpSettingsStore,
    private readonly tools: McpInboundTools,
  ) {
    this.sweepTimer = setInterval(() => this.sweepExpired(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  registerRoutes(app: FastifyInstance): void {
    app.post('/api/mcp', async (request, reply) => this.handlePost(request, reply));
    app.get('/api/mcp', async (request, reply) => this.handleGet(request, reply));
    app.delete('/api/mcp', async (request, reply) => this.handleDelete(request, reply));
  }

  private isExpired(session: InboundSession, now = Date.now()): boolean {
    return session.streams.size === 0 && now - session.lastActivityAt > SESSION_IDLE_TTL_MS;
  }

  private destroySession(session: InboundSession): void {
    this.sessions.delete(session.id);
    for (const stream of [...session.streams]) {
      stream.cleanup();
      if (!stream.response.writableEnded && !stream.response.destroyed) {
        try { stream.response.end(); } catch { /* ignore */ }
      }
    }
    session.streams.clear();
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (this.isExpired(session, now)) this.destroySession(session);
    }
  }

  private createSession(pat: AuthenticatedMcpPat, requestedVersion?: unknown): InboundSession {
    this.sweepExpired();
    if (this.sessions.size >= MAX_TOTAL_SESSIONS) {
      throw new HttpError(429, '当前外部 MCP 并发会话已达平台上限，请稍后重试');
    }
    let userCount = 0;
    for (const existing of this.sessions.values()) {
      if (existing.userId === pat.userId) userCount++;
    }
    if (userCount >= MAX_SESSIONS_PER_USER) {
      throw new HttpError(429, `每个用户最多保持 ${MAX_SESSIONS_PER_USER} 个活跃 MCP 会话`);
    }
    const protocolVersion = typeof requestedVersion === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    const now = Date.now();
    const session: InboundSession = {
      id: randomUUID(), userId: pat.userId, tokenId: pat.tokenId, tokenHash: pat.tokenHash,
      protocolVersion, createdAt: now, lastActivityAt: now, streams: new Set(),
    };
    this.sessions.set(session.id, session);
    return session;
  }

  private resolveSession(sessionId: string, pat: AuthenticatedMcpPat): InboundSession {
    const session = this.sessions.get(sessionId);
    if (!session || this.isExpired(session)) {
      if (session) this.destroySession(session);
      throw new HttpError(404, 'MCP 会话不存在或已过期，请重新执行 initialize');
    }
    if (session.tokenHash !== pat.tokenHash) {
      throw new HttpError(403, '无权使用该 Mcp-Session-Id');
    }
    session.lastActivityAt = Date.now();
    return session;
  }

  private async dispatchMessage(
    raw: unknown,
    pat: AuthenticatedMcpPat,
    state: { session?: InboundSession; createdSessionId?: string },
    signal: AbortSignal,
  ): Promise<McpJsonRpcMessage | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return jsonRpcError(null, -32600, '无效的 JSON-RPC 消息格式');
    }
    const msg = raw as Record<string, unknown>;
    if (msg.jsonrpc !== '2.0') {
      const id = (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
      return jsonRpcError(id, -32600, '仅支持 JSON-RPC 2.0');
    }
    if (typeof msg.method !== 'string') {
      // Client JSON-RPC responses carry no method; accept silently.
      return null;
    }
    if (msg.id === undefined || msg.id === null) {
      // JSON-RPC notifications (e.g., notifications/initialized, notifications/cancelled) require no response.
      return null;
    }
    if (typeof msg.id !== 'string' && typeof msg.id !== 'number') {
      return jsonRpcError(null, -32600, 'JSON-RPC id 必须是字符串或数字');
    }

    const id = msg.id;
    const method = msg.method;
    const params = (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params))
      ? msg.params as Record<string, unknown>
      : {};

    try {
      if (method === 'initialize') {
        const created = this.createSession(pat, params.protocolVersion);
        state.session = created;
        state.createdSessionId = created.id;
        return jsonRpcResult(id, {
          protocolVersion: created.protocolVersion,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'clinavat', version: '1.0.0' },
        });
      }
      if (method === 'ping') {
        return jsonRpcResult(id, {});
      }
      if (method === 'tools/list') {
        return jsonRpcResult(id, { tools: this.tools.listTools(pat) });
      }
      if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        if (!name) return jsonRpcError(id, -32602, 'tools/call 缺少工具名称 name');
        if (this.context.maintenance.isEnabled() && this.tools.isWriteTool(name)) {
          return jsonRpcError(id, -32003, this.context.maintenance.blockMessage(), { code: 'MAINTENANCE_MODE' });
        }
        const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
          ? params.arguments as Record<string, unknown>
          : {};
        const result = await this.tools.callTool(pat, name, args, signal);
        return jsonRpcResult(id, result);
      }
      if (method === 'resources/list') {
        return jsonRpcResult(id, { resources: this.tools.listResources(pat) });
      }
      if (method === 'resources/read') {
        const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
        if (!uri) return jsonRpcError(id, -32602, 'resources/read 缺少资源 uri');
        const contents = this.tools.readResource(pat, uri);
        return jsonRpcResult(id, { contents });
      }
      return jsonRpcError(id, -32601, `不支持的 MCP 方法：${method}`);
    } catch (error) {
      if (error instanceof HttpError) {
        const code = error.statusCode === 400 ? -32602 : error.statusCode === 404 ? -32001 : error.statusCode === 503 ? -32003 : -32002;
        return jsonRpcError(id, code, error.message);
      }
      return jsonRpcError(id, -32603, error instanceof Error ? error.message : '内部处理失败');
    }
  }

  private async handlePost(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const pat = authenticateMcpPat(request, this.mcpStore, this.settings, reply);
    const incomingSessionId = readHeader(request, 'mcp-session-id');
    const state: { session?: InboundSession; createdSessionId?: string } = {};
    if (incomingSessionId) {
      state.session = this.resolveSession(incomingSessionId, pat);
    }

    const body = request.body;
    const isBatch = Array.isArray(body);
    const messages = isBatch ? body : [body];
    if (!messages.length || messages.length > MAX_BATCH_SIZE) {
      return reply.code(400).send(jsonRpcError(null, -32600, `JSON-RPC 批处理消息数须在 1-${MAX_BATCH_SIZE} 之间`));
    }

    const abort = new AbortController();
    const onClose = () => { if (!request.raw.complete) abort.abort(new Error('客户端已断开连接')); };
    request.raw.once('close', onClose);
    const responses: McpJsonRpcMessage[] = [];
    try {
      for (const message of messages) {
        const result = await this.dispatchMessage(message, pat, state, abort.signal);
        if (result) responses.push(result);
      }
    } finally {
      request.raw.off('close', onClose);
    }

    const sessionId = state.createdSessionId ?? state.session?.id;
    const protocolVersion = state.session?.protocolVersion ?? MCP_PROTOCOL_VERSION;
    if (!responses.length) {
      if (sessionId) reply.header('Mcp-Session-Id', sessionId);
      reply.header('MCP-Protocol-Version', protocolVersion);
      return reply.code(202).send();
    }

    const payload = isBatch ? responses : responses[0]!;
    return sendJsonOrSse(reply, payload, wantsSseOnly(readHeader(request, 'accept')), sessionId, protocolVersion);
  }

  private async handleGet(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const pat = authenticateMcpPat(request, this.mcpStore, this.settings, reply);
    const accept = (readHeader(request, 'accept') ?? '').toLowerCase();
    if (!accept.includes('text/event-stream')) {
      throw new HttpError(406, 'GET /api/mcp 要求 Accept 包含 text/event-stream');
    }
    const sessionId = readHeader(request, 'mcp-session-id');
    if (!sessionId) throw new HttpError(400, '缺少 Mcp-Session-Id 请求头');
    const session = this.resolveSession(sessionId, pat);
    if (session.streams.size >= MAX_STREAMS_PER_SESSION) {
      throw new HttpError(429, '该 MCP 会话的 SSE 连接数已达上限');
    }

    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'Mcp-Session-Id': session.id,
      'MCP-Protocol-Version': session.protocolVersion,
    });
    response.write(': connected\n\n');

    let cleaned = false;
    const heartbeat = setInterval(() => {
      if (response.writableEnded || response.destroyed) { cleanup(); return; }
      try { response.write(': keep-alive\n\n'); } catch { cleanup(); }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    const entry: SseStreamEntry = { response, heartbeat, cleanup: () => undefined };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      session.streams.delete(entry);
      session.lastActivityAt = Date.now();
    };
    entry.cleanup = cleanup;
    session.streams.add(entry);
    response.once('close', cleanup);
    response.once('error', cleanup);
  }

  private async handleDelete(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const pat = authenticateMcpPat(request, this.mcpStore, this.settings, reply);
    const sessionId = readHeader(request, 'mcp-session-id');
    if (!sessionId) throw new HttpError(400, '缺少 Mcp-Session-Id 请求头');
    const session = this.resolveSession(sessionId, pat);
    this.destroySession(session);
    return reply.code(204).send();
  }

  revokeByTokenHash(tokenHash: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.tokenHash === tokenHash) this.destroySession(session);
    }
  }

  revokeByUser(userId: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.userId === userId) this.destroySession(session);
    }
  }

  revokeAll(): void {
    for (const session of [...this.sessions.values()]) this.destroySession(session);
  }

  closeAll(): void {
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = undefined; }
    this.revokeAll();
  }
}
