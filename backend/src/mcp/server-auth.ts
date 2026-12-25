import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { hostFor, projectFor, sessionFor, type Context } from '../context.js';
import { HttpError, type Host, type Project, type Session } from '../models.js';
import type { McpSettingsStore } from './settings.js';
import type { McpStore } from './store.js';
import { MCP_PAT_PREFIX, type McpPatScope, type VerifiedMcpToken } from './types.js';

export interface AuthenticatedMcpPat extends VerifiedMcpToken {
  tokenHash: string;
}

export interface AccessibleProjectEntry {
  project: Project;
  host: Host;
}

function extractRawBearer(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  if (!match || !match[1]?.startsWith(MCP_PAT_PREFIX)) return null;
  return match[1];
}

/**
 * Authenticates an external Inbound `/api/mcp` request strictly via `Authorization: Bearer cv_pat_...`.
 * Cookies are intentionally ignored so `/api/mcp` has zero ambient-credential CSRF surface.
 */
export function authenticateMcpPat(
  request: FastifyRequest,
  mcpStore: McpStore,
  settings: McpSettingsStore,
  reply?: FastifyReply,
): AuthenticatedMcpPat {
  const cfg = settings.view();
  if (!cfg.enabled || !cfg.allowInboundServer) {
    throw new HttpError(403, '管理员已关闭外部 MCP 接入服务');
  }
  const rawHeader = Array.isArray(request.headers.authorization)
    ? request.headers.authorization[0]
    : request.headers.authorization;
  const rawToken = extractRawBearer(rawHeader);
  if (!rawToken) {
    reply?.header('WWW-Authenticate', 'Bearer realm="clinavat-mcp"');
    throw new HttpError(401, '缺少或格式无效的 MCP 访问令牌（请使用 Authorization: Bearer cv_pat_...）');
  }
  const verified = mcpStore.verifyToken(rawHeader);
  if (!verified) {
    reply?.header('WWW-Authenticate', 'Bearer realm="clinavat-mcp", error="invalid_token"');
    throw new HttpError(401, 'MCP 访问令牌无效、已过期或已吊销');
  }
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  return { ...verified, tokenHash };
}

export function hasPatScope(pat: Pick<AuthenticatedMcpPat, 'scopes'>, required: McpPatScope): boolean {
  return pat.scopes.includes(required);
}

export function assertPatScope(pat: Pick<AuthenticatedMcpPat, 'scopes'>, required: McpPatScope): void {
  if (!hasPatScope(pat, required)) {
    throw new HttpError(403, `当前 MCP 访问令牌缺少 "${required}" 权限`);
  }
}

export function assertPatProjectAccess(context: Context, pat: AuthenticatedMcpPat, projectId: string): Project {
  const cleanId = projectId.trim();
  if (!cleanId) throw new HttpError(400, '缺少 projectId 参数');
  if (pat.scopeProjects !== null && !pat.scopeProjects.includes(cleanId)) {
    throw new HttpError(403, '当前 MCP 访问令牌无权访问该项目');
  }
  return projectFor(context, cleanId, pat.userId);
}

export function assertPatSessionAccess(
  context: Context,
  pat: AuthenticatedMcpPat,
  sessionId: string,
): { session: Session; project: Project } {
  const cleanId = sessionId.trim();
  if (!cleanId) throw new HttpError(400, '缺少 sessionId 参数');
  const session = sessionFor(context, cleanId, pat.userId);
  const project = assertPatProjectAccess(context, pat, session.project_id);
  return { session, project };
}

export function listAccessibleProjectsForPat(context: Context, pat: AuthenticatedMcpPat): AccessibleProjectEntry[] {
  const projects = context.store.all<Project>(
    `SELECT projects.* FROM projects
     JOIN dev_hosts ON dev_hosts.id = projects.dev_host_id
     WHERE projects.user_id=? AND (dev_hosts.kind IN ('ssh','client') OR ?='admin')
     ORDER BY projects.created_at`,
    pat.userId,
    pat.role,
  );
  const allowed = pat.scopeProjects === null ? null : new Set(pat.scopeProjects);
  const entries: AccessibleProjectEntry[] = [];
  for (const project of projects) {
    if (allowed && !allowed.has(project.id)) continue;
    try {
      const host = hostFor(context, project.dev_host_id, pat.userId);
      entries.push({ project, host });
    } catch {
      /* skip inaccessible host */
    }
  }
  return entries;
}
