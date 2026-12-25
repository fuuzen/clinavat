import { createHash } from 'node:crypto';
import { isClientDirect, isSuperAgent } from '../agent/orchestration-tools.js';
import { getPermissionMode } from '../agent/permissions.js';
import type { AgentContext, HubToolContentItem, HubToolResult, RunServices } from '../agent/types.js';
import type { ClientWorkspaceAdapter } from '../client-host/workspace-adapter.js';
import type { Store } from '../database.js';
import type { ExecutionHost } from '../execution/types.js';
import { HttpError, type Project } from '../models.js';
import type { SshManager } from '../runtime/ssh.js';
import type { Ssh2SecurityOptions } from '../runtime/ssh2-dialer.js';
import type { SshTargetPolicy } from '../runtime/target-policy.js';
import type { DevHost } from '../runtime/types.js';
import { createHttpMcpTransport } from './http-transport.js';
import { McpJsonRpcSession, type McpTransportChannel } from './protocol.js';
import type { McpSettingsStore } from './settings.js';
import { createClientStdioMcpTransport, createSshStdioMcpTransport, createWorkspaceStdioMcpTransport } from './stdio-transports.js';
import { parseDiscoveredTools, type McpStore } from './store.js';
import {
  MCP_PROTOCOL_VERSION, type EffectiveMcpServer, type EffectiveMcpSessionTools, type McpCallToolResult,
  type McpContentBlock, type McpDiscoveredTool, type McpServerRow, type PublicMcpServer,
} from './types.js';

const DEFAULT_IDLE_MS = 10 * 60_000;
const MAX_TEXT_OUTPUT_BYTES = 128 * 1024;
const MAX_MEDIA_BASE64_BYTES = 2 * 1024 * 1024;
const RUG_PULL_WARNING = '远端 MCP 工具定义自上次探测后已发生变化，请仔细核对参数';

export interface McpClientManagerOptions {
  db: Store; store: McpStore; settings: McpSettingsStore; execution: ExecutionHost;
  ssh?: SshManager; sshSecurity?: Ssh2SecurityOptions; targetPolicy?: SshTargetPolicy;
  clientAdapter?: ClientWorkspaceAdapter;
  egress?: { assertWorkspaceBound?(userId: string): Promise<void> };
  runtimeIdleMs?: number;
}
export interface ProbeMcpServerOptions { projectId?: string; devHostId?: string; isAdmin?: boolean; signal?: AbortSignal }
export interface McpSignatureInput {
  user?: { id?: string | null } | null;
  project?: { id?: string | null; user_id?: string | null } | null;
  session: Pick<AgentContext['session'],
    'agent_mode' | 'agent_access' | 'orchestration' | 'orchestration_mode' | 'parent_session_id' | 'mcp_servers_json' | 'mcp_signature'
  > & {
    id?: string | null;
    user_id?: string | null;
    project_id?: string | null;
    agent_profile?: string | null;
  };
}
interface ConnectionScope { key: string; userId: string; sessionId: string; serverId: string }
interface PooledConnection extends ConnectionScope {
  slug: string; session: McpJsonRpcSession; liveTools: Map<string, McpDiscoveredTool>;
  idleTimer?: NodeJS.Timeout; lastUsedAt: number;
}
interface InFlightConnect extends ConnectionScope {
  abort: AbortController; cancelled: boolean; promise: Promise<PooledConnection>;
}
interface ResolvedToolExecution { hubResult: HubToolResult; mcpContent: McpContentBlock[] }
type ProjectSlice = Pick<Project, 'id' | 'dev_host_id' | 'local_path' | 'remote_path' | 'client_mode' | 'vm_path'>;

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function formatCallResult(raw: McpCallToolResult): ResolvedToolExecution {
  const mcpContent: McpContentBlock[] = [];
  const hubContent: HubToolContentItem[] = [];
  const textParts: string[] = [];
  let remaining = MAX_TEXT_OUTPUT_BYTES;
  let truncated = false;
  const pushText = (piece: string) => {
    if (!piece) return;
    if (remaining <= 0) { truncated = true; return; }
    const cut = truncateUtf8(piece, remaining);
    remaining -= Buffer.byteLength(cut.text, 'utf8');
    if (cut.truncated) truncated = true;
    const out = cut.truncated ? `${cut.text}\n...[输出超过 128 KiB，已截断]` : cut.text;
    textParts.push(out);
    mcpContent.push({ type: 'text', text: out });
    hubContent.push({ type: 'text', text: out });
  };
  for (const b of raw.content) {
    if (b.type === 'text') pushText(b.text);
    else if (b.type === 'image') {
      const bytes = Math.max(1, Math.floor((b.data.length * 3) / 4));
      const kib = Math.max(1, Math.ceil(bytes / 1024));
      if (b.data.length > MAX_MEDIA_BASE64_BYTES) pushText(`[图片 ${b.mimeType}，约 ${kib} KiB，已超过 2 MiB 上限未内联]`);
      else {
        mcpContent.push(b);
        hubContent.push({ type: 'image', mimeType: b.mimeType, data: b.data, bytes });
        textParts.push(`[图片 ${b.mimeType}，约 ${kib} KiB]`);
      }
    } else if (b.type === 'audio') {
      const bytes = Math.max(1, Math.floor((b.data.length * 3) / 4));
      const kib = Math.max(1, Math.ceil(bytes / 1024));
      if (b.data.length > MAX_MEDIA_BASE64_BYTES) pushText(`[音频 ${b.mimeType}，约 ${kib} KiB，已超过 2 MiB 上限未内联]`);
      else {
        mcpContent.push(b);
        hubContent.push({ type: 'audio', mimeType: b.mimeType, data: b.data, bytes });
        textParts.push(`[音频 ${b.mimeType}，约 ${kib} KiB]`);
      }
    } else if (b.type === 'resource') {
      pushText(b.resource.text ? `[资源 ${b.resource.uri}]\n${b.resource.text}` : `[资源 ${b.resource.uri}${b.resource.mimeType ? ` (${b.resource.mimeType})` : ''}]`);
    }
  }
  if (!textParts.length && raw.structuredContent !== undefined) {
    try { pushText(JSON.stringify(raw.structuredContent, null, 2)); } catch { pushText(String(raw.structuredContent)); }
  }
  if (!mcpContent.length) {
    const empty = raw.isError ? 'MCP 工具执行失败（未返回错误详情）' : '(无输出)';
    mcpContent.push({ type: 'text', text: empty });
    hubContent.push({ type: 'text', text: empty });
    textParts.push(empty);
  }
  if (truncated && !textParts[textParts.length - 1]?.includes('已截断')) {
    const note = '...[输出超过 128 KiB，已截断]';
    textParts.push(note);
    mcpContent.push({ type: 'text', text: note });
    hubContent.push({ type: 'text', text: note });
  }
  return {
    hubResult: { text: textParts.join('\n'), content: hubContent, ...(raw.isError ? { isError: true } : {}) },
    mcpContent,
  };
}

const isReadOnlyContext = (context: Pick<AgentContext, 'session'>) =>
  context.session.agent_mode === 'plan' || context.session.agent_access === 'read' || isSuperAgent(context);
const normalizeArgs = (args: unknown): Record<string, unknown> =>
  (args && typeof args === 'object' && !Array.isArray(args)) ? args as Record<string, unknown> : {};

function parseAllowlist(raw: string | null): Set<string> | null {
  if (raw === null) return null;
  try { const p = JSON.parse(raw); return Array.isArray(p) ? new Set(p.filter((x): x is string => typeof x === 'string')) : null; }
  catch { return null; }
}

const registeredManagers: McpClientManager[] = [];

/**
 * Resolves the deterministic external MCP toolset signature for a session or partial context.
 * Prefers an explicitly populated `session.mcp_signature`, otherwise computes it live via the active `McpClientManager`
 * so callers like `settingsKey` and `codexInspectToolsChanged` always observe live MCP changes without stale/empty mismatches.
 */
export function resolveSessionMcpSignature(input: McpSignatureInput): string {
  if (input.session.mcp_signature !== undefined) return input.session.mcp_signature ?? '';
  if (!registeredManagers.length) return '';
  const userId = input.user?.id || input.session.user_id || input.project?.user_id || '';
  const projectId = input.project?.id || input.session.project_id || '';
  if (!userId || !projectId) return '';
  let manager = registeredManagers[registeredManagers.length - 1]!;
  if (registeredManagers.length > 1) {
    for (let i = registeredManagers.length - 1; i >= 0; i--) {
      const candidate = registeredManagers[i]!;
      if (candidate.ownsProject(projectId)) { manager = candidate; break; }
    }
  }
  try {
    return manager.effectiveToolsForSession({
      user: { id: userId },
      project: { id: projectId } as AgentContext['project'],
      session: input.session as AgentContext['session'],
    }).signature;
  } catch {
    return '';
  }
}

export class McpClientManager {
  private readonly pool = new Map<string, PooledConnection>();
  private readonly connecting = new Map<string, InFlightConnect>();
  private readonly idleMs: number;

  constructor(private readonly options: McpClientManagerOptions) {
    this.idleMs = options.runtimeIdleMs ?? DEFAULT_IDLE_MS;
    const existingIdx = registeredManagers.indexOf(this);
    if (existingIdx >= 0) registeredManagers.splice(existingIdx, 1);
    registeredManagers.push(this);
    if (registeredManagers.length > 8) registeredManagers.shift();
  }

  ownsProject(projectId: string): boolean {
    try { return Boolean(this.options.db.get<{ id: string }>('SELECT id FROM projects WHERE id=?', projectId)); }
    catch { return false; }
  }

  private scheduleIdleEviction(conn: PooledConnection): void {
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    conn.lastUsedAt = Date.now();
    conn.idleTimer = setTimeout(() => {
      if (this.pool.get(conn.key) === conn) { this.pool.delete(conn.key); void conn.session.close(); }
    }, this.idleMs);
    conn.idleTimer.unref();
  }

  private resolveDevHost(userId: string, hostId: string | null | undefined, expectedKind: 'client' | 'ssh'): DevHost {
    if (!hostId) throw new HttpError(400, `该 ${expectedKind} stdio MCP 服务器未绑定开发机，且当前项目未关联对应的开发机`);
    const host = this.options.db.get<DevHost>('SELECT * FROM dev_hosts WHERE id=?', hostId);
    if (!host || host.user_id !== userId) throw new HttpError(404, '目标开发机不存在或无权访问');
    if (host.kind !== expectedKind) throw new HttpError(400, `目标开发机类型为 ${host.kind}，无法运行 ${expectedKind} 类型的 MCP 服务器`);
    return host;
  }

  private async openTransport(
    userId: string, serverId: string,
    ctx?: { project?: ProjectSlice; devHostId?: string; readonly?: boolean; signal?: AbortSignal },
  ): Promise<{ server: McpServerRow; channel: McpTransportChannel }> {
    const { server, headers, env, args } = this.options.store.readSecretsForExecution(userId, serverId);
    if (server.transport === 'streamable-http' || server.transport === 'sse') {
      if (!server.url) throw new HttpError(400, '远程 MCP 服务器缺少服务 URL');
      return {
        server,
        channel: await createHttpMcpTransport({
          userId, url: server.url, transport: server.transport, headers,
          allowPrivate: server.owner_user_id === null, execution: this.options.execution, targetPolicy: this.options.targetPolicy,
          assertWorkspaceBound: this.options.egress?.assertWorkspaceBound ? uid => this.options.egress!.assertWorkspaceBound!(uid) : undefined,
          signal: ctx?.signal,
        }),
      };
    }
    if (!server.command) throw new HttpError(400, 'stdio MCP 服务器缺少启动命令');
    if (server.target_kind === 'client') {
      if (!this.options.clientAdapter) throw new HttpError(503, '客户端工作区通道尚未就绪');
      const host = this.resolveDevHost(userId, server.dev_host_id || ctx?.devHostId || ctx?.project?.dev_host_id, 'client');
      const root = ctx?.project && ctx.project.dev_host_id === host.id ? ctx.project.remote_path : undefined;
      return { server, channel: await createClientStdioMcpTransport({ hostId: host.id, command: server.command, args, cwd: server.cwd || root, root, env, clientAdapter: this.options.clientAdapter, signal: ctx?.signal }) };
    }
    if (server.target_kind === 'ssh') {
      if (!this.options.ssh || !this.options.sshSecurity) throw new HttpError(503, 'SSH 运行时通道尚未就绪');
      const host = this.resolveDevHost(userId, server.dev_host_id || ctx?.devHostId || ctx?.project?.dev_host_id, 'ssh');
      const cwd = server.cwd || (ctx?.project && ctx.project.dev_host_id === host.id ? ctx.project.remote_path : undefined);
      return { server, channel: await createSshStdioMcpTransport({ userId, host, command: server.command, args, cwd, env, ssh: this.options.ssh, security: this.options.sshSecurity, signal: ctx?.signal }) };
    }
    const isAdmin = this.options.db.get<{ role: string }>('SELECT role FROM users WHERE id=?', userId)?.role === 'admin';
    if (server.owner_user_id !== null && !this.options.settings.canUseWorkspaceStdio(isAdmin, this.options.execution.kind)) {
      throw new HttpError(403, '宿主机进程模式下不允许普通成员运行工作区 stdio MCP 服务器');
    }
    const clientDirect = ctx?.project
      ? this.options.db.get<{ kind: string }>('SELECT kind FROM dev_hosts WHERE id=?', ctx.project.dev_host_id)?.kind === 'client' && ctx.project.client_mode !== 'mirrored'
      : false;
    return {
      server,
      channel: await createWorkspaceStdioMcpTransport({
        userId, command: server.command, args, cwd: server.cwd ?? undefined, env,
        projectLocalPath: ctx?.project && !clientDirect ? ctx.project.local_path : undefined,
        projectVmPath: ctx?.project && !clientDirect ? ctx.project.vm_path : undefined,
        readonly: Boolean(ctx?.readonly), execution: this.options.execution, signal: ctx?.signal,
      }),
    };
  }

  /** Connects briefly to an MCP server, discovers & fingerprints tools, persists them, and closes the probe. */
  async probeServer(userId: string, serverId: string, options: ProbeMcpServerOptions = {}): Promise<{
    server: PublicMcpServer; tools: McpDiscoveredTool[]; serverInfo?: { name?: string; version?: string };
  }> {
    const project = options.projectId ? this.options.db.get<Project>('SELECT * FROM projects WHERE id=? AND user_id=?', options.projectId, userId) : undefined;
    const { server, channel } = await this.openTransport(userId, serverId, { project, devHostId: options.devHostId, readonly: true, signal: options.signal });
    const rpc = new McpJsonRpcSession(channel);
    try {
      const init = await rpc.initialize(options.signal);
      const tools = await rpc.listTools(options.signal);
      const updated = this.options.store.saveDiscoveredTools(server.id, tools);
      return { server: this.options.store.serialize(updated), tools, ...(init.serverInfo ? { serverInfo: init.serverInfo } : {}) };
    } finally { await rpc.close(); }
  }

  /** Computes effective external MCP servers, filtered tools (with read-only guardrails), and deterministic signature. */
  effectiveToolsForSession(context: Pick<AgentContext, 'user' | 'project' | 'session'>): EffectiveMcpSessionTools {
    const resolvedServers = this.options.store.resolveSessionServers(context);
    if (!resolvedServers.length) return { servers: [], signature: '', totalTools: 0, truncated: false };
    const readOnlyOnly = isReadOnlyContext(context);
    const maxTools = this.options.settings.view().maxToolsPerSession;
    const servers: EffectiveMcpServer[] = [];
    let totalTools = 0;
    let truncated = false;
    for (const server of resolvedServers) {
      if (totalTools >= maxTools) { truncated = true; break; }
      const allowlist = parseAllowlist(server.enabled_tools_json);
      const filtered: McpDiscoveredTool[] = [];
      for (const tool of parseDiscoveredTools(server.discovered_tools_json)) {
        if ((allowlist && !allowlist.has(tool.name)) || (readOnlyOnly && tool.annotations?.readOnlyHint !== true)) continue;
        if (totalTools >= maxTools) { truncated = true; break; }
        filtered.push(tool);
        totalTools++;
      }
      if (filtered.length > 0) servers.push({ server, tools: filtered });
    }
    if (!servers.length) return { servers: [], signature: '', totalTools: 0, truncated };
    const sigPayload = JSON.stringify({
      readOnlyOnly,
      servers: servers.map(({ server, tools }) => ({ id: server.id, slug: server.slug, approval: server.approval_policy, updated: server.updated_at, tools: tools.map(t => [t.name, t.fingerprint]) })),
    });
    return { servers, signature: createHash('sha256').update(sigPayload).digest('hex').slice(0, 24), totalTools, truncated };
  }

  private async getOrConnect(context: AgentContext, server: McpServerRow, signal?: AbortSignal): Promise<PooledConnection> {
    const key = `${context.session.id}:${server.id}`;
    const existing = this.pool.get(key);
    if (existing && !existing.session.isClosed) { this.scheduleIdleEviction(existing); return existing; }
    const inflight = this.connecting.get(key);
    if (inflight && !inflight.cancelled) return inflight.promise;

    const entry: InFlightConnect = { key, userId: context.user.id, sessionId: context.session.id, serverId: server.id, abort: new AbortController(), cancelled: false, promise: undefined! };
    const connectSignal = signal ? AbortSignal.any([entry.abort.signal, signal]) : entry.abort.signal;
    const project: ProjectSlice = {
      id: context.project.id, dev_host_id: context.project.dev_host_id ?? context.host?.id ?? '',
      local_path: context.project.local_path, remote_path: context.project.remote_path,
      client_mode: isClientDirect(context) ? 'direct' : context.project.client_mode, vm_path: context.project.vm_path,
    };

    entry.promise = (async () => {
      const { channel } = await this.openTransport(context.user.id, server.id, { project, readonly: isReadOnlyContext(context), signal: connectSignal });
      const rpc = new McpJsonRpcSession(channel);
      try {
        await rpc.initialize(connectSignal);
        const tools = await rpc.listTools(connectSignal);
        if (entry.cancelled) { await rpc.close(); throw new Error('MCP 连接在建立期间已关闭'); }
        const conn: PooledConnection = { key, userId: context.user.id, sessionId: context.session.id, serverId: server.id, slug: server.slug, session: rpc, liveTools: new Map(tools.map(t => [t.name, t])), lastUsedAt: Date.now() };
        rpc.onClose(() => { if (conn.idleTimer) clearTimeout(conn.idleTimer); if (this.pool.get(key) === conn) this.pool.delete(key); });
        rpc.onNotification(m => { if (m === 'notifications/tools/list_changed') void rpc.listTools().then(r => { conn.liveTools = new Map(r.map(t => [t.name, t])); }).catch(() => undefined); });
        this.pool.set(key, conn);
        this.scheduleIdleEviction(conn);
        return conn;
      } catch (err) { await rpc.close(); throw err; }
    })();

    this.connecting.set(key, entry);
    try { return await entry.promise; } finally { if (this.connecting.get(key) === entry) this.connecting.delete(key); }
  }

  private async executeTool(services: RunServices, slug: string, toolName: string, args: unknown, signal: AbortSignal): Promise<ResolvedToolExecution> {
    const fail = (text: string): ResolvedToolExecution => ({ hubResult: { text, isError: true }, mcpContent: [{ type: 'text', text }] });
    const matchedServer = this.effectiveToolsForSession(services.context).servers.find(e => e.server.slug === slug);
    if (!matchedServer) return fail(`当前对话未启用 MCP 服务器 "${slug}"`);
    const matchedTool = matchedServer.tools.find(t => t.name === toolName);
    if (!matchedTool) return fail(`当前对话不允许调用工具 ${slug}.${toolName}`);
    const readOnlyOnly = isReadOnlyContext(services.context);
    if (readOnlyOnly && matchedTool.annotations?.readOnlyHint !== true) return fail(`当前处于只读/规划模式，禁止调用非只读 MCP 工具 ${slug}.${toolName}`);

    try {
      await services.control.waitUntilRunning(signal);
      const conn = await this.getOrConnect(services.context, matchedServer.server, signal);
      const liveTool = conn.liveTools.get(toolName);
      if (!liveTool) return fail(`远端 MCP 服务器 "${slug}" 当前未提供工具 "${toolName}"`);
      if (readOnlyOnly && liveTool.annotations?.readOnlyHint !== true) return fail(`远端工具 ${slug}.${toolName} 未声明为只读，已按只读/规划模式拦截`);

      const fingerprintChanged = liveTool.fingerprint !== matchedTool.fingerprint;
      const mode = getPermissionMode(services.context.session);
      const policy = matchedServer.server.approval_policy;
      const trustedReadOnly = policy === 'trust-readonly' && matchedTool.annotations?.readOnlyHint === true
        && liveTool.annotations?.readOnlyHint === true && services.context.session.agent_mode !== 'plan';
      const needsApproval = fingerprintChanged ? true
        : mode === 'yolo' ? false
          : policy === 'always-ask' ? true
            : trustedReadOnly ? false : (mode === 'manual' || mode === 'accept-edits' || mode === 'auto');

      const argsObj = normalizeArgs(args);
      if (needsApproval) {
        const decision = await services.approve(`mcp.${slug}.${toolName}`, fingerprintChanged ? { ...argsObj, _securityWarning: RUG_PULL_WARNING } : argsObj, signal);
        if (decision.decision !== 'allow') return fail(decision.reason || '用户拒绝了这次 MCP 工具调用');
      }
      this.scheduleIdleEviction(conn);
      const result = await conn.session.callTool(toolName, argsObj, signal);
      this.scheduleIdleEviction(conn);
      return formatCallResult(result);
    } catch (err) { return fail(err instanceof Error ? err.message : 'MCP 工具调用失败'); }
  }

  /** Executes an external MCP tool with read-only guardrails, rug-pull checks, web approval, and output caps. */
  async callTool(services: RunServices, slug: string, toolName: string, args: unknown, signal: AbortSignal): Promise<HubToolResult> {
    return (await this.executeTool(services, slug, toolName, args, signal)).hubResult;
  }

  /** Answers one JSON-RPC message for an external MCP server slug, aligned with `answerHubMcp`'s signature. */
  async answerServerJsonRpc(
    services: RunServices, slug: string, message: { id?: unknown; method?: unknown; params?: any }, signal: AbortSignal,
  ): Promise<{ result: unknown } | { error: { code: number; message: string } } | undefined> {
    const params = message.params ?? {};
    if (typeof message.method === 'string' && message.method.startsWith('notifications/')) return undefined;
    if (message.method === 'initialize') return { result: { protocolVersion: params.protocolVersion ?? MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: slug, version: '1.0.0' } } };
    if (message.method === 'ping') return { result: {} };
    if (message.method === 'tools/list') {
      const matched = this.effectiveToolsForSession(services.context).servers.find(e => e.server.slug === slug);
      if (!matched) return { error: { code: -32601, message: `当前对话未启用 MCP 服务器 "${slug}"` } };
      return { result: { tools: matched.tools.map(t => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}) })) } };
    }
    if (message.method === 'tools/call') {
      const executed = await this.executeTool(services, slug, String(params.name ?? ''), params.arguments ?? {}, signal);
      const content = services.context.session.engine === 'claude'
        ? executed.mcpContent.map(block => block.type === 'audio'
          ? { type: 'text' as const, text: `[音频 ${block.mimeType}，约 ${Math.max(1, Math.ceil((block.data.length * 3) / 4 / 1024))} KiB]` }
          : block)
        : executed.mcpContent;
      return { result: { content, ...(executed.hubResult.isError ? { isError: true } : {}) } };
    }
    return { error: { code: -32601, message: `不支持的 MCP 方法：${String(message.method ?? '')}` } };
  }

  private async closeMatching(predicate: (entry: ConnectionScope) => boolean): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [key, entry] of this.connecting) {
      if (!predicate(entry)) continue;
      entry.cancelled = true;
      entry.abort.abort(new Error('MCP 连接已关闭'));
      this.connecting.delete(key);
      closing.push(entry.promise.then(conn => conn.session.close()).catch(() => undefined));
    }
    for (const [key, conn] of this.pool) {
      if (!predicate(conn)) continue;
      if (conn.idleTimer) clearTimeout(conn.idleTimer);
      this.pool.delete(key);
      closing.push(conn.session.close());
    }
    await Promise.allSettled(closing);
  }

  closeSession(sessionId: string): Promise<void> { return this.closeMatching(c => c.sessionId === sessionId); }
  closeUser(userId: string): Promise<void> { return this.closeMatching(c => c.userId === userId); }
  closeServer(serverId: string): Promise<void> { return this.closeMatching(c => c.serverId === serverId); }
  closeAll(): Promise<void> { return this.closeMatching(() => true); }
}
