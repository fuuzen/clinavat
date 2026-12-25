import { createHash, randomBytes } from 'node:crypto';
import type { AgentContext } from '../agent/types.js';
import type { Store } from '../database.js';
import type { ExecutionKind } from '../execution/types.js';
import { HttpError } from '../models.js';
import type { McpSettingsStore } from './settings.js';
import {
  MCP_PAT_PREFIX, MCP_SERVER_ID_PREFIX, assertValidMcpSlug, computeServerToolsFingerprint,
  mcpPatScopes, normalizeMcpSlug, normalizeMcpUrl,
  type CreatedMcpToken, type McpDiscoveredTool, type McpJsonImportResult, type McpPatScope,
  type McpSecretCipher, type McpServerInput, type McpServerRow, type McpServerSecrets,
  type McpServerUpdateInput, type McpTargetKind, type McpTokenRow, type McpTransport,
  type PublicMcpServer, type PublicMcpToken, type VerifiedMcpToken,
} from './types.js';

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try { const p = JSON.parse(raw); return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []; }
  catch { return []; }
}

function parseNullableStringArray(raw: string | null | undefined): string[] | null {
  return raw === null || raw === undefined ? null : parseStringArray(raw);
}

export function parseDiscoveredTools(raw: string | null | undefined): McpDiscoveredTool[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p.filter((x): x is McpDiscoveredTool => Boolean(x && typeof x === 'object' && typeof x.name === 'string')) : [];
  } catch { return []; }
}

function sanitizeStringRecord(raw: Record<string, string> | null | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (key && !/[\0\r\n]/.test(key) && typeof v === 'string' && !v.includes('\0')) out[key] = v;
  }
  return out;
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

export class McpStore {
  constructor(
    private readonly store: Store,
    private readonly cipher: McpSecretCipher,
    private readonly settings: McpSettingsStore,
    private readonly executionKind: ExecutionKind = 'process',
  ) {}

  private decryptRecord(encrypted: string | null): Record<string, string> {
    if (!encrypted) return {};
    try {
      const parsed = JSON.parse(this.cipher.decrypt(encrypted));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[0] === 'string' && typeof e[1] === 'string'));
    } catch { return {}; }
  }

  private encryptRecord(record: Record<string, string> | null | undefined): string | null {
    const clean = sanitizeStringRecord(record);
    return Object.keys(clean).length ? this.cipher.encrypt(JSON.stringify(clean)) : null;
  }

  serialize(row: McpServerRow): PublicMcpServer {
    return {
      id: row.id, scope: row.owner_user_id ? 'user' : 'global', ownerUserId: row.owner_user_id,
      slug: row.slug, label: row.label, transport: row.transport, targetKind: row.target_kind,
      devHostId: row.dev_host_id, url: row.url, command: row.command, args: parseStringArray(row.args_json), cwd: row.cwd,
      headerNames: Object.keys(this.decryptRecord(row.headers_encrypted)),
      envNames: Object.keys(this.decryptRecord(row.env_encrypted)),
      approvalPolicy: row.approval_policy, enabledTools: parseNullableStringArray(row.enabled_tools_json),
      discoveredTools: parseDiscoveredTools(row.discovered_tools_json),
      toolsFingerprint: row.tools_fingerprint, discoveredAt: row.discovered_at,
      status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  private assertTargetAllowed(targetKind: McpTargetKind, isAdmin: boolean): void {
    const check = this.settings.checkTargetAllowed(targetKind, isAdmin, this.executionKind);
    if (!check.allowed) throw new HttpError(403, check.reason ?? '当前不允许配置此类型的 MCP 服务器');
  }

  private validateEndpoint(
    ownerUserId: string | null, transport: McpTransport, targetKind: McpTargetKind,
    url: string | null, command: string | null, devHostId: string | null,
  ): { url: string | null; command: string | null; devHostId: string | null } {
    if (transport === 'stdio') {
      if (targetKind === 'remote') throw new HttpError(400, 'stdio 传输仅支持 client、ssh 或 workspace 执行位置');
      const cleanCommand = command?.trim() ?? '';
      if (!cleanCommand || /[\0\r\n]/.test(cleanCommand)) throw new HttpError(400, 'stdio MCP 服务器必须提供有效的启动命令');
      let cleanHostId: string | null = targetKind === 'workspace' ? null : (devHostId?.trim() || null);
      if (cleanHostId) {
        if (!ownerUserId) throw new HttpError(400, '全局共享的 client/ssh MCP 预设不能绑定特定开发机，请留空以跟随项目开发机');
        const host = this.store.get<{ user_id: string; kind: string }>('SELECT user_id, kind FROM dev_hosts WHERE id=?', cleanHostId);
        if (!host || host.user_id !== ownerUserId) throw new HttpError(404, '绑定的开发机不存在或无权访问');
        if (host.kind !== targetKind) throw new HttpError(400, `绑定的开发机类型为 ${host.kind}，与目标类型 ${targetKind} 不匹配`);
      }
      return { url: null, command: cleanCommand, devHostId: cleanHostId };
    }
    if (targetKind !== 'remote') throw new HttpError(400, 'streamable-http / sse 传输的目标类型必须为 remote');
    if (!url?.trim()) throw new HttpError(400, '远程 MCP 服务器必须填写服务 URL');
    return { url: normalizeMcpUrl(url), command: null, devHostId: null };
  }

  listGlobal(): PublicMcpServer[] {
    return this.store.all<McpServerRow>('SELECT * FROM mcp_servers WHERE owner_user_id IS NULL ORDER BY label, created_at')
      .map(row => this.serialize(row));
  }

  listForUser(userId: string, options?: { includeGlobal?: boolean }): PublicMcpServer[] {
    const sql = options?.includeGlobal === false
      ? 'SELECT * FROM mcp_servers WHERE owner_user_id=? ORDER BY label, created_at'
      : 'SELECT * FROM mcp_servers WHERE owner_user_id=? OR owner_user_id IS NULL ORDER BY owner_user_id IS NOT NULL, label, created_at';
    return this.store.all<McpServerRow>(sql, userId).map(row => this.serialize(row));
  }

  getRow(id: string): McpServerRow | undefined {
    return this.store.get<McpServerRow>('SELECT * FROM mcp_servers WHERE id=?', id);
  }

  getAccessibleRow(userId: string, id: string): McpServerRow | undefined {
    return this.store.get<McpServerRow>('SELECT * FROM mcp_servers WHERE id=? AND (owner_user_id=? OR owner_user_id IS NULL)', id, userId);
  }

  get(userId: string, id: string): PublicMcpServer {
    const row = this.getAccessibleRow(userId, id);
    if (!row) throw new HttpError(404, 'MCP 服务器配置不存在');
    return this.serialize(row);
  }

  /** Reads decrypted runtime secrets for execution (never exposed over public API). */
  readSecretsForExecution(userId: string, id: string): McpServerSecrets {
    if (!this.settings.view().enabled) throw new HttpError(403, '管理员已关闭 MCP 功能');
    const server = this.getAccessibleRow(userId, id);
    if (!server) throw new HttpError(404, 'MCP 服务器配置不存在');
    return {
      server,
      headers: this.decryptRecord(server.headers_encrypted),
      env: this.decryptRecord(server.env_encrypted),
      args: parseStringArray(server.args_json),
    };
  }

  private assertUniqueSlug(ownerUserId: string | null, slug: string, excludeId?: string): void {
    const dup = excludeId
      ? this.store.get<{ id: string }>("SELECT id FROM mcp_servers WHERE COALESCE(owner_user_id, '')=? AND slug=? AND id<>?", ownerUserId ?? '', slug, excludeId)
      : this.store.get<{ id: string }>("SELECT id FROM mcp_servers WHERE COALESCE(owner_user_id, '')=? AND slug=?", ownerUserId ?? '', slug);
    if (dup) throw new HttpError(409, `标识 "${slug}" 已被其他 MCP 服务器使用`);
  }

  create(ownerUserId: string | null, input: McpServerInput, isAdmin = false): PublicMcpServer {
    if (ownerUserId === null && !isAdmin) throw new HttpError(403, '仅管理员可创建全局共享 MCP 服务器');
    this.assertTargetAllowed(input.targetKind, isAdmin);
    const slug = assertValidMcpSlug(input.slug);
    const label = input.label.trim();
    if (!label) throw new HttpError(400, 'MCP 服务器名称不能为空');
    if (ownerUserId !== null) {
      const limit = this.settings.view().maxServersPerUser;
      const { count } = this.store.get<{ count: number }>('SELECT COUNT(*) AS count FROM mcp_servers WHERE owner_user_id=?', ownerUserId)!;
      if (count >= limit) throw new HttpError(409, `每个用户最多配置 ${limit} 个个人 MCP 服务器`);
    }
    this.assertUniqueSlug(ownerUserId, slug);
    const ep = this.validateEndpoint(ownerUserId, input.transport, input.targetKind, input.url ?? null, input.command ?? null, input.devHostId ?? null);
    const isStdio = input.transport === 'stdio';
    const enabledToolsJson = input.enabledTools == null ? null : JSON.stringify([...new Set(input.enabledTools.map(s => s.trim()).filter(Boolean))]);
    const id = `${MCP_SERVER_ID_PREFIX}${randomBytes(6).toString('hex')}`;
    this.store.run(
      `INSERT INTO mcp_servers(id,owner_user_id,slug,label,transport,target_kind,dev_host_id,url,command,args_json,cwd,
         headers_encrypted,env_encrypted,approval_policy,enabled_tools_json,status)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, ownerUserId, slug, label, input.transport, input.targetKind, ep.devHostId, ep.url, ep.command,
      JSON.stringify(isStdio ? (input.args ?? []).map(String) : []), isStdio ? (input.cwd?.trim() || null) : null,
      isStdio ? null : this.encryptRecord(input.headers), isStdio ? this.encryptRecord(input.env) : null,
      input.approvalPolicy ?? 'follow-session', enabledToolsJson, input.status ?? 'IDLE',
    );
    return this.serialize(this.getRow(id)!);
  }

  private getMutableRow(actorUserId: string, id: string, isAdmin: boolean): McpServerRow {
    const row = this.getRow(id);
    if (!row) throw new HttpError(404, 'MCP 服务器配置不存在');
    if (row.owner_user_id === null) {
      if (!isAdmin) throw new HttpError(403, '仅管理员可修改或删除全局共享 MCP 服务器');
    } else if (row.owner_user_id !== actorUserId) {
      throw new HttpError(404, 'MCP 服务器配置不存在');
    }
    return row;
  }

  update(actorUserId: string, id: string, patch: McpServerUpdateInput, isAdmin = false): PublicMcpServer {
    const cur = this.getMutableRow(actorUserId, id, isAdmin);
    const transport = patch.transport ?? cur.transport;
    const targetKind = patch.targetKind ?? cur.target_kind;
    this.assertTargetAllowed(targetKind, isAdmin);
    const slug = patch.slug !== undefined ? assertValidMcpSlug(patch.slug) : cur.slug;
    if (slug !== cur.slug) this.assertUniqueSlug(cur.owner_user_id, slug, id);
    const label = patch.label !== undefined ? patch.label.trim() : cur.label;
    if (!label) throw new HttpError(400, 'MCP 服务器名称不能为空');
    const ep = this.validateEndpoint(
      cur.owner_user_id, transport, targetKind,
      patch.url !== undefined ? patch.url : cur.url,
      patch.command !== undefined ? patch.command : cur.command,
      patch.devHostId !== undefined ? patch.devHostId : cur.dev_host_id,
    );
    const isStdio = transport === 'stdio';
    const enabledToolsJson = patch.enabledTools === undefined
      ? cur.enabled_tools_json
      : patch.enabledTools === null ? null : JSON.stringify([...new Set(patch.enabledTools.map(s => s.trim()).filter(Boolean))]);
    this.store.run(
      `UPDATE mcp_servers SET slug=?,label=?,transport=?,target_kind=?,dev_host_id=?,url=?,command=?,args_json=?,cwd=?,
         headers_encrypted=?,env_encrypted=?,approval_policy=?,enabled_tools_json=?,status=?,updated_at=datetime('now') WHERE id=?`,
      slug, label, transport, targetKind, ep.devHostId, ep.url, ep.command,
      isStdio ? (patch.args !== undefined ? JSON.stringify(patch.args.map(String)) : cur.args_json) : '[]',
      isStdio ? (patch.cwd !== undefined ? (patch.cwd?.trim() || null) : cur.cwd) : null,
      isStdio ? null : (patch.headers !== undefined ? this.encryptRecord(patch.headers) : cur.headers_encrypted),
      isStdio ? (patch.env !== undefined ? this.encryptRecord(patch.env) : cur.env_encrypted) : null,
      patch.approvalPolicy ?? cur.approval_policy, enabledToolsJson, patch.status ?? cur.status, id,
    );
    return this.serialize(this.getRow(id)!);
  }

  remove(actorUserId: string, id: string, isAdmin = false): void {
    this.getMutableRow(actorUserId, id, isAdmin);
    this.store.run('DELETE FROM mcp_servers WHERE id=?', id);
  }

  saveDiscoveredTools(id: string, tools: McpDiscoveredTool[], discoveredAt = new Date().toISOString()): McpServerRow {
    this.store.run(
      "UPDATE mcp_servers SET discovered_tools_json=?,tools_fingerprint=?,discovered_at=?,updated_at=datetime('now') WHERE id=?",
      JSON.stringify(tools), computeServerToolsFingerprint(tools), discoveredAt, id,
    );
    const row = this.getRow(id);
    if (!row) throw new HttpError(404, 'MCP 服务器配置不存在');
    return row;
  }

  importMcpServersJson(
    ownerUserId: string | null,
    rawJson: string | Record<string, unknown>,
    options: { isAdmin?: boolean; defaultTargetKind?: 'client' | 'ssh' | 'workspace'; devHostId?: string | null; onConflict?: 'rename' | 'error' } = {},
  ): McpJsonImportResult {
    let parsed: unknown = rawJson;
    if (typeof rawJson === 'string') {
      try { parsed = JSON.parse(rawJson); } catch { throw new HttpError(400, '导入内容不是有效的 JSON'); }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, '导入的 JSON 必须是一个对象（如 {"mcpServers": {...}}）');
    }
    const root = parsed as Record<string, unknown>;
    const entriesObj = (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers))
      ? root.mcpServers as Record<string, unknown> : root;
    const existingSlugs = new Set(
      this.store.all<{ slug: string }>("SELECT slug FROM mcp_servers WHERE COALESCE(owner_user_id, '')=?", ownerUserId ?? '').map(r => r.slug),
    );
    const imported: PublicMcpServer[] = [];
    const errors: Array<{ name: string; error: string }> = [];

    for (const [name, rawEntry] of Object.entries(entriesObj)) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        errors.push({ name, error: '服务器配置项必须是对象' });
        continue;
      }
      const entry = rawEntry as Record<string, unknown>;
      try {
        let slug = normalizeMcpSlug(name);
        if (existingSlugs.has(slug)) {
          if (options.onConflict === 'error') throw new HttpError(409, `标识 "${slug}" 已存在`);
          for (let suffix = 2; suffix < 100; suffix++) {
            const base = slug.slice(0, Math.max(1, 32 - String(suffix).length - 1)).replace(/[-_]+$/, '') || 'mcp';
            if (!existingSlugs.has(`${base}-${suffix}`)) { slug = `${base}-${suffix}`; break; }
          }
        }
        const urlVal = typeof entry.url === 'string' ? entry.url : typeof entry.serverUrl === 'string' ? entry.serverUrl : undefined;
        const cmdVal = typeof entry.command === 'string' ? entry.command : undefined;
        let input: McpServerInput;
        if (urlVal) {
          const transport: McpTransport = (entry.type === 'sse' || entry.transport === 'sse') ? 'sse' : 'streamable-http';
          const headers = entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
            ? sanitizeStringRecord(entry.headers as Record<string, string>) : undefined;
          input = { slug, label: name.trim() || slug, transport, targetKind: 'remote', url: urlVal, headers };
        } else if (cmdVal) {
          const tk: McpTargetKind = (entry.targetKind === 'client' || entry.targetKind === 'ssh' || entry.targetKind === 'workspace')
            ? entry.targetKind : (options.defaultTargetKind ?? 'workspace');
          const env = entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
            ? sanitizeStringRecord(entry.env as Record<string, string>) : undefined;
          input = {
            slug, label: name.trim() || slug, transport: 'stdio', targetKind: tk,
            devHostId: tk === 'workspace' ? null : (options.devHostId ?? null),
            command: cmdVal, args: Array.isArray(entry.args) ? entry.args.map(String) : [],
            cwd: typeof entry.cwd === 'string' ? entry.cwd : undefined, env,
          };
        } else {
          throw new HttpError(400, '缺少 url 或 command 字段');
        }
        const created = this.create(ownerUserId, input, Boolean(options.isAdmin));
        existingSlugs.add(created.slug);
        imported.push(created);
      } catch (error) {
        errors.push({ name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { imported, errors };
  }

  listProjectDefaults(projectId: string): string[] {
    return this.store.all<{ server_id: string }>(
      'SELECT server_id FROM project_mcp_defaults WHERE project_id=? ORDER BY created_at, server_id', projectId,
    ).map(r => r.server_id);
  }

  setProjectDefaults(userId: string, projectId: string, serverIds: string[], isAdmin = false): string[] {
    const project = this.store.get<{ user_id: string }>('SELECT user_id FROM projects WHERE id=?', projectId);
    if (!project || (!isAdmin && project.user_id !== userId)) throw new HttpError(404, '项目不存在');
    const unique = [...new Set(serverIds.map(id => id.trim()).filter(Boolean))];
    for (const serverId of unique) {
      if (!this.getAccessibleRow(project.user_id, serverId)) throw new HttpError(404, `MCP 服务器 ${serverId} 不存在或无权访问`);
    }
    this.store.transaction(() => {
      this.store.run('DELETE FROM project_mcp_defaults WHERE project_id=?', projectId);
      for (const serverId of unique) this.store.run('INSERT INTO project_mcp_defaults(project_id, server_id) VALUES(?,?)', projectId, serverId);
    });
    return unique;
  }

  /** Priority: session explicit list > child profile list (or parent trust-readonly fallback) > project defaults. */
  resolveSessionServers(context: Pick<AgentContext, 'user' | 'project' | 'session'>, options?: { isAdmin?: boolean }): McpServerRow[] {
    if (!this.settings.view().enabled) return [];
    const userId = context.user.id;
    const isAdmin = options?.isAdmin ?? (this.store.get<{ role: string }>('SELECT role FROM users WHERE id=?', userId)?.role === 'admin');
    let candidateIds: string[];
    let requireTrustReadonly = false;

    if (context.session.mcp_servers_json !== undefined && context.session.mcp_servers_json !== null) {
      candidateIds = parseStringArray(context.session.mcp_servers_json);
    } else if (context.session.parent_session_id) {
      const profileKey = (context.session as { agent_profile?: string | null }).agent_profile;
      const profile = profileKey
        ? this.store.get<{ mcp_servers_json: string | null }>('SELECT mcp_servers_json FROM agent_profiles WHERE user_id=? AND (id=? OR name=?) LIMIT 1', userId, profileKey, profileKey)
        : undefined;
      if (profile && profile.mcp_servers_json !== null) {
        candidateIds = parseStringArray(profile.mcp_servers_json);
      } else {
        const parent = this.store.get<{ mcp_servers_json: string | null; project_id: string }>('SELECT mcp_servers_json, project_id FROM sessions WHERE id=?', context.session.parent_session_id);
        candidateIds = parent && parent.mcp_servers_json !== null ? parseStringArray(parent.mcp_servers_json) : this.listProjectDefaults(parent?.project_id ?? context.project.id);
        requireTrustReadonly = true;
      }
    } else {
      candidateIds = this.listProjectDefaults(context.project.id);
    }

    const bySlug = new Map<string, McpServerRow>();
    for (const serverId of candidateIds) {
      const row = this.getAccessibleRow(userId, serverId);
      if (!row || row.status !== 'IDLE') continue;
      if (requireTrustReadonly && row.approval_policy !== 'trust-readonly') continue;
      if (row.owner_user_id !== null && !this.settings.checkTargetAllowed(row.target_kind, isAdmin, this.executionKind).allowed) continue;
      const prev = bySlug.get(row.slug);
      // Personal server overrides a global preset when both share a slug in the same session.
      if (!prev || (prev.owner_user_id === null && row.owner_user_id !== null)) bySlug.set(row.slug, row);
    }
    return [...bySlug.values()];
  }

  private serializeToken(row: McpTokenRow): PublicMcpToken {
    const scopes = parseStringArray(row.scopes_json).filter((s): s is McpPatScope => (mcpPatScopes as readonly string[]).includes(s));
    return {
      id: row.id, name: row.name, tokenPrefix: row.token_prefix,
      scopeProjects: parseNullableStringArray(row.scope_projects_json), scopes: scopes.length ? scopes : ['read'],
      expiresAt: row.expires_at, revokedAt: row.revoked_at, lastUsedAt: row.last_used_at, createdAt: row.created_at,
    };
  }

  createToken(userId: string, input: { name: string; scopeProjects?: string[] | null; scopes?: McpPatScope[]; expiresAt?: string | null }): CreatedMcpToken {
    const cfg = this.settings.view();
    if (!cfg.enabled || !cfg.allowInboundServer) throw new HttpError(403, '管理员已关闭外部 MCP 接入服务');
    const name = input.name.trim();
    if (!name || name.length > 80) throw new HttpError(400, '令牌名称长度需为 1-80 个字符');
    const scopes = [...new Set((input.scopes ?? ['read']).filter(s => (mcpPatScopes as readonly string[]).includes(s)))];
    if (!scopes.length) throw new HttpError(400, '至少需要选择一个有效权限范围');

    let scopeProjects: string[] | null = null;
    if (input.scopeProjects != null) {
      scopeProjects = [...new Set(input.scopeProjects.map(p => p.trim()).filter(Boolean))];
      for (const projectId of scopeProjects) {
        if (!this.store.get<{ id: string }>('SELECT id FROM projects WHERE id=? AND user_id=?', projectId, userId)) {
          throw new HttpError(404, `项目 ${projectId} 不存在或无权授权`);
        }
      }
    }
    const expiresAt = input.expiresAt ? new Date(input.expiresAt).toISOString() : null;
    if (expiresAt && Date.parse(expiresAt) <= Date.now()) throw new HttpError(400, '过期时间必须晚于当前时间');

    const id = `mcpt_${randomBytes(6).toString('hex')}`;
    const tokenPrefix = `${MCP_PAT_PREFIX}${randomBytes(4).toString('hex')}`;
    const token = `${tokenPrefix}_${randomBytes(32).toString('base64url')}`;
    this.store.run(
      `INSERT INTO user_mcp_tokens(id,user_id,name,token_prefix,token_hash,scope_projects_json,scopes_json,expires_at) VALUES(?,?,?,?,?,?,?,?)`,
      id, userId, name, tokenPrefix, sha256Hex(token),
      scopeProjects === null ? null : JSON.stringify(scopeProjects), JSON.stringify(scopes), expiresAt,
    );
    return { ...this.serializeToken(this.store.get<McpTokenRow>('SELECT * FROM user_mcp_tokens WHERE id=?', id)!), token };
  }

  listTokens(userId: string): PublicMcpToken[] {
    return this.store.all<McpTokenRow>('SELECT * FROM user_mcp_tokens WHERE user_id=? ORDER BY created_at DESC', userId)
      .map(row => this.serializeToken(row));
  }

  revokeToken(userId: string, tokenId: string, isAdmin = false): void {
    const row = this.store.get<McpTokenRow>('SELECT * FROM user_mcp_tokens WHERE id=?', tokenId);
    if (!row || (!isAdmin && row.user_id !== userId)) throw new HttpError(404, 'MCP 访问令牌不存在');
    if (!row.revoked_at) this.store.run("UPDATE user_mcp_tokens SET revoked_at=datetime('now') WHERE id=?", tokenId);
  }

  verifyToken(rawHeader: string | undefined): VerifiedMcpToken | null {
    const cfg = this.settings.view();
    if (!cfg.enabled || !cfg.allowInboundServer || !rawHeader) return null;
    const match = /^Bearer\s+(\S+)$/i.exec(rawHeader.trim());
    if (!match || !match[1]!.startsWith(MCP_PAT_PREFIX)) return null;
    const row = this.store.get<McpTokenRow & { username: string; role: 'admin' | 'user' }>(
      `SELECT t.*, u.username AS username, u.role AS role
       FROM user_mcp_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash=? AND t.revoked_at IS NULL AND u.suspended_at IS NULL`,
      sha256Hex(match[1]!),
    );
    if (!row || (row.expires_at && Date.parse(row.expires_at) <= Date.now())) return null;
    try {
      this.store.run("UPDATE user_mcp_tokens SET last_used_at=datetime('now') WHERE id=? AND (last_used_at IS NULL OR last_used_at < datetime('now', '-60 seconds'))", row.id);
    } catch { /* non-fatal */ }
    const pub = this.serializeToken(row);
    return { tokenId: row.id, userId: row.user_id, username: row.username, role: row.role, name: row.name, scopeProjects: pub.scopeProjects, scopes: pub.scopes, expiresAt: pub.expiresAt };
  }
}
