import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { projectFor, sessionFor, type Context } from '../context.js';
import { HttpError } from '../models.js';
import type { Ssh2SecurityOptions } from '../runtime/ssh2-dialer.js';
import { McpClientManager } from './client-manager.js';
import { McpInboundTools } from './server-tools.js';
import { McpInboundServer } from './server-transport.js';
import { McpSettingsStore } from './settings.js';
import { McpStore } from './store.js';
import {
  mcpImportJsonSchema, mcpPatScopes, mcpServerCreateSchema, mcpServerUpdateSchema,
  mcpSettingsPatchSchema, parseMcpStringArray, type McpDiscoveredTool, type PublicMcpServer,
} from './types.js';

const serverIdParams = z.object({ id: z.string().trim().min(1).max(64) });
const uuidParams = z.object({ id: z.uuid() });
const probeBodySchema = z.object({
  projectId: z.uuid().optional(),
  devHostId: z.string().trim().min(1).max(80).optional(),
}).optional();
const projectDefaultsBodySchema = z.object({
  serverIds: z.array(z.string().trim().min(1).max(64)).max(200),
});
const sessionServersBodySchema = z.object({
  mode: z.enum(['inherit', 'custom']),
  serverIds: z.array(z.string().trim().min(1).max(64)).max(200).optional(),
});
const createTokenBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(mcpPatScopes)).min(1).max(4).optional(),
  scopeProjects: z.array(z.string().trim().min(1).max(80)).max(200).nullable().optional(),
  expiresInDays: z.coerce.number().int().min(1).max(3650).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

export interface DecoratedMcpServer extends PublicMcpServer {
  shared: boolean;
  editable: boolean;
}

export interface McpSubsystem {
  settings: McpSettingsStore;
  store: McpStore;
  clients: McpClientManager;
  inbound: McpInboundServer;
  registerRoutes(app: FastifyInstance): void;
  close(): Promise<void>;
}

const decorateServer = (server: PublicMcpServer, editable: boolean): DecoratedMcpServer => ({
  ...server,
  shared: server.scope === 'global',
  editable,
});

function buildProbeWarnings(
  previousFingerprint: string | null,
  server: PublicMcpServer,
  tools: McpDiscoveredTool[],
  maxToolsPerSession: number,
): string[] {
  const warnings: string[] = [];
  if (!tools.length) warnings.push('该 MCP 服务器连接成功，但未返回任何可用工具');
  if (tools.length > maxToolsPerSession) {
    warnings.push(`该服务器暴露了 ${tools.length} 个工具，超过单会话上限（${maxToolsPerSession}），建议勾选需要的工具子集`);
  }
  if (previousFingerprint && server.toolsFingerprint && previousFingerprint !== server.toolsFingerprint) {
    warnings.push('工具定义较上次探测发生变化，已更新工具指纹；后续调用将触发安全核对');
  }
  return warnings;
}

/** Instantiates all MCP stores, outbound client pool, inbound server, and registers every MCP route & shutdown hook. */
export function createMcpSubsystem(context: Context): McpSubsystem {
  const settings = new McpSettingsStore(context.store);
  const executionKind = context.config.execution.kind;
  const mcpStore = new McpStore(context.store, context.ssh.keys, settings, executionKind);
  const sshSecurity: Ssh2SecurityOptions = {
    policy: context.targetPolicy,
    approvals: context.devHostApprovals,
    requirePrivateApproval: context.config.executionHost === 'lxd',
    isUserActive: userId => {
      const user = context.store.get<{ id: string; suspended_at: string | null }>(
        'SELECT id,suspended_at FROM users WHERE id=?', userId,
      );
      return !!user && user.suspended_at === null;
    },
  };
  const clients = new McpClientManager({
    db: context.store,
    store: mcpStore,
    settings,
    execution: context.config.execution,
    ssh: context.ssh,
    sshSecurity,
    targetPolicy: context.targetPolicy,
    clientAdapter: context.clientWorkspaceAdapter,
    egress: context.config.egress,
    runtimeIdleMs: context.config.runtimeIdleMs,
  });
  const inbound = new McpInboundServer(context, mcpStore, settings, new McpInboundTools(context));

  const subsystem: McpSubsystem = {
    settings,
    store: mcpStore,
    clients,
    inbound,
    registerRoutes(app: FastifyInstance) {
      mcpRoutes(app, context, subsystem);
      app.addHook('preClose', async () => { await subsystem.close(); });
    },
    async close() {
      inbound.closeAll();
      await clients.closeAll();
    },
  };

  context.mcp = subsystem;
  context.config.mcp = clients;
  return subsystem;
}

export function mcpRoutes(app: FastifyInstance, context: Context, subsystem: McpSubsystem = context.mcp!): void {
  const { settings, store: mcpStore, clients, inbound } = subsystem;
  const executionKind = context.config.execution.kind;

  // Inbound MCP Streamable HTTP endpoint (strict PAT auth, bypassed from Cookie/Origin CSRF checks in auth.ts).
  inbound.registerRoutes(app);

  // --- Admin MCP Settings & Global Shared Servers ---
  app.get('/api/admin/mcp/settings', async request => {
    requireAdmin(request);
    return { settings: settings.view(), executionKind };
  });

  app.put('/api/admin/mcp/settings', async request => {
    requireAdmin(request);
    const body = mcpSettingsPatchSchema.parse(request.body);
    const saved = settings.save(body);
    if (!saved.enabled) {
      inbound.revokeAll();
      await clients.closeAll();
    } else if (!saved.allowInboundServer) {
      inbound.revokeAll();
    }
    return { settings: saved };
  });

  app.get('/api/admin/mcp/servers', async request => {
    requireAdmin(request);
    return { servers: mcpStore.listGlobal().map(s => decorateServer(s, true)) };
  });

  app.post('/api/admin/mcp/servers', async (request, reply) => {
    requireAdmin(request);
    const body = mcpServerCreateSchema.parse(request.body);
    const created = mcpStore.create(null, body, true);
    return reply.code(201).send({ server: decorateServer(created, true) });
  });

  app.post('/api/admin/mcp/servers/import', async request => {
    requireAdmin(request);
    const body = mcpImportJsonSchema.parse(request.body);
    const res = mcpStore.importMcpServersJson(null, body.json, {
      isAdmin: true, defaultTargetKind: body.defaultTargetKind, devHostId: body.devHostId, onConflict: body.onConflict,
    });
    return { servers: res.imported.map(s => decorateServer(s, true)), errors: res.errors };
  });

  app.put('/api/admin/mcp/servers/:id', async request => {
    requireAdmin(request);
    const { id } = serverIdParams.parse(request.params);
    const row = mcpStore.getRow(id);
    if (!row || row.owner_user_id !== null) throw new HttpError(404, '全局共享 MCP 服务器配置不存在');
    const body = mcpServerUpdateSchema.parse(request.body);
    const updated = mcpStore.update(request.user.id, id, body, true);
    await clients.closeServer(id);
    return { server: decorateServer(updated, true) };
  });

  app.delete('/api/admin/mcp/servers/:id', async request => {
    requireAdmin(request);
    const { id } = serverIdParams.parse(request.params);
    const row = mcpStore.getRow(id);
    if (!row || row.owner_user_id !== null) throw new HttpError(404, '全局共享 MCP 服务器配置不存在');
    await clients.closeServer(id);
    mcpStore.remove(request.user.id, id, true);
    return { ok: true };
  });

  app.post('/api/admin/mcp/servers/:id/probe', async request => {
    requireAdmin(request);
    const { id } = serverIdParams.parse(request.params);
    const row = mcpStore.getRow(id);
    if (!row || row.owner_user_id !== null) throw new HttpError(404, '全局共享 MCP 服务器配置不存在');
    const body = probeBodySchema.parse(request.body);
    if (body?.projectId) projectFor(context, body.projectId, request.user.id);
    const res = await clients.probeServer(request.user.id, id, {
      projectId: body?.projectId, devHostId: body?.devHostId, isAdmin: true,
    });
    return {
      server: decorateServer(res.server, true),
      tools: res.tools,
      warnings: buildProbeWarnings(row.tools_fingerprint, res.server, res.tools, settings.view().maxToolsPerSession),
    };
  });

  // --- Member MCP Servers ---
  app.get('/api/mcp/servers', async request => ({
    settings: settings.view(),
    executionKind,
    servers: mcpStore.listForUser(request.user.id).map(s => decorateServer(s, s.scope === 'user')),
  }));

  app.post('/api/mcp/servers', async (request, reply) => {
    const body = mcpServerCreateSchema.parse(request.body);
    const created = mcpStore.create(request.user.id, body, request.user.role === 'admin');
    return reply.code(201).send({ server: decorateServer(created, true) });
  });

  app.post('/api/mcp/servers/import', async request => {
    const body = mcpImportJsonSchema.parse(request.body);
    const res = mcpStore.importMcpServersJson(request.user.id, body.json, {
      isAdmin: request.user.role === 'admin', defaultTargetKind: body.defaultTargetKind,
      devHostId: body.devHostId, onConflict: body.onConflict,
    });
    return { servers: res.imported.map(s => decorateServer(s, true)), errors: res.errors };
  });

  app.put('/api/mcp/servers/:id', async request => {
    const { id } = serverIdParams.parse(request.params);
    const row = mcpStore.getRow(id);
    if (!row || (row.owner_user_id !== null && row.owner_user_id !== request.user.id)) {
      throw new HttpError(404, 'MCP 服务器配置不存在');
    }
    if (row.owner_user_id === null) throw new HttpError(403, '全站共享 MCP 服务器请在管理员面板修改');
    const body = mcpServerUpdateSchema.parse(request.body);
    const updated = mcpStore.update(request.user.id, id, body, request.user.role === 'admin');
    await clients.closeServer(id);
    return { server: decorateServer(updated, true) };
  });

  app.delete('/api/mcp/servers/:id', async request => {
    const { id } = serverIdParams.parse(request.params);
    const row = mcpStore.getRow(id);
    if (!row || (row.owner_user_id !== null && row.owner_user_id !== request.user.id)) {
      throw new HttpError(404, 'MCP 服务器配置不存在');
    }
    if (row.owner_user_id === null) throw new HttpError(403, '全站共享 MCP 服务器请在管理员面板删除');
    await clients.closeServer(id);
    mcpStore.remove(request.user.id, id, request.user.role === 'admin');
    return { ok: true };
  });

  app.post('/api/mcp/servers/:id/probe', async request => {
    const { id } = serverIdParams.parse(request.params);
    const row = mcpStore.getAccessibleRow(request.user.id, id);
    if (!row) throw new HttpError(404, 'MCP 服务器配置不存在');
    const body = probeBodySchema.parse(request.body);
    if (body?.projectId) projectFor(context, body.projectId, request.user.id);
    const res = await clients.probeServer(request.user.id, id, {
      projectId: body?.projectId, devHostId: body?.devHostId, isAdmin: request.user.role === 'admin',
    });
    return {
      server: decorateServer(res.server, res.server.scope === 'user'),
      tools: res.tools,
      warnings: buildProbeWarnings(row.tools_fingerprint, res.server, res.tools, settings.view().maxToolsPerSession),
    };
  });

  // --- Project Defaults & Session-Level Overrides ---
  app.get('/api/projects/:id/mcp-defaults', async request => {
    const { id } = uuidParams.parse(request.params);
    projectFor(context, id, request.user.id);
    return { serverIds: mcpStore.listProjectDefaults(id) };
  });

  app.put('/api/projects/:id/mcp-defaults', async request => {
    const { id } = uuidParams.parse(request.params);
    projectFor(context, id, request.user.id);
    const { serverIds } = projectDefaultsBodySchema.parse(request.body);
    return { serverIds: mcpStore.setProjectDefaults(request.user.id, id, serverIds, request.user.role === 'admin') };
  });

  app.get('/api/sessions/:id/mcp-servers', async request => {
    const { id } = uuidParams.parse(request.params);
    const session = sessionFor(context, id, request.user.id);
    const project = projectFor(context, session.project_id, request.user.id);
    const mode = session.mcp_servers_json == null ? 'inherit' : 'custom';
    const serverIds = mode === 'custom' ? parseMcpStringArray(session.mcp_servers_json) : [];
    const effectiveServerIds = mcpStore.resolveSessionServers(
      { user: request.user, project, session }, { isAdmin: request.user.role === 'admin' },
    ).map(s => s.id);
    return { mode, serverIds, effectiveServerIds };
  });

  app.put('/api/sessions/:id/mcp-servers', async request => {
    const { id } = uuidParams.parse(request.params);
    const session = sessionFor(context, id, request.user.id);
    const project = projectFor(context, session.project_id, request.user.id);
    const body = sessionServersBodySchema.parse(request.body);
    let storedIds: string[] = [];
    if (body.mode === 'inherit') {
      context.store.run("UPDATE sessions SET mcp_servers_json=NULL, updated_at=datetime('now') WHERE id=?", id);
    } else {
      storedIds = [...new Set((body.serverIds ?? []).map(s => s.trim()).filter(Boolean))];
      for (const serverId of storedIds) {
        if (!mcpStore.getAccessibleRow(request.user.id, serverId)) {
          throw new HttpError(404, `MCP 服务器 ${serverId} 不存在或无权访问`);
        }
      }
      context.store.run("UPDATE sessions SET mcp_servers_json=?, updated_at=datetime('now') WHERE id=?", JSON.stringify(storedIds), id);
    }
    await clients.closeSession(id);
    const updated = sessionFor(context, id, request.user.id);
    context.events.emit(request.user.id, { type: 'session', sessionId: id, payload: updated });
    const effectiveServerIds = mcpStore.resolveSessionServers(
      { user: request.user, project, session: updated }, { isAdmin: request.user.role === 'admin' },
    ).map(s => s.id);
    return { mode: body.mode, serverIds: storedIds, effectiveServerIds };
  });

  // --- Personal Access Tokens (PAT) ---
  app.get('/api/mcp/tokens', async request => ({
    tokens: mcpStore.listTokens(request.user.id),
    endpointPath: '/api/mcp',
  }));

  app.post('/api/mcp/tokens', async (request, reply) => {
    const body = createTokenBodySchema.parse(request.body);
    const expiresAt = body.expiresInDays != null
      ? new Date(Date.now() + body.expiresInDays * 86_400_000).toISOString()
      : (body.expiresAt ?? null);
    const created = mcpStore.createToken(request.user.id, {
      name: body.name, scopes: body.scopes, scopeProjects: body.scopeProjects, expiresAt,
    });
    const { token, ...record } = created;
    return reply.code(201).send({ token, record });
  });

  app.delete('/api/mcp/tokens/:id', async request => {
    const { id } = serverIdParams.parse(request.params);
    const row = context.store.get<{ token_hash: string }>('SELECT token_hash FROM user_mcp_tokens WHERE id=?', id);
    mcpStore.revokeToken(request.user.id, id, request.user.role === 'admin');
    if (row?.token_hash) inbound.revokeByTokenHash(row.token_hash);
    return { ok: true };
  });
}
