import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../models.js';

export const MCP_SERVER_ID_PREFIX = 'mcps_';
export const MCP_PAT_PREFIX = 'cv_pat_';
export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_RESERVED_SLUG = 'clinavat';
export const MCP_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const mcpTransports = ['streamable-http', 'sse', 'stdio'] as const;
export type McpTransport = typeof mcpTransports[number];
export const mcpTargetKinds = ['remote', 'client', 'ssh', 'workspace'] as const;
export type McpTargetKind = typeof mcpTargetKinds[number];
export const mcpApprovalPolicies = ['follow-session', 'always-ask', 'trust-readonly'] as const;
export type McpApprovalPolicy = typeof mcpApprovalPolicies[number];
export const mcpServerStatuses = ['IDLE', 'DISABLED'] as const;
export type McpServerStatus = typeof mcpServerStatuses[number];
export const mcpPatScopes = ['read', 'write', 'exec', 'agent'] as const;
export type McpPatScope = typeof mcpPatScopes[number];

export interface McpSecretCipher { encrypt(value: string): string; decrypt(value: string): string }

export interface McpSettings {
  enabled: boolean;
  allowUserRemote: boolean;
  allowUserDeviceStdio: boolean;
  allowUserWorkspaceStdio: boolean;
  allowInboundServer: boolean;
  maxServersPerUser: number;
  maxToolsPerSession: number;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpDiscoveredTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  fingerprint: string;
}

export interface McpServerRow {
  id: string; owner_user_id: string | null; slug: string; label: string;
  transport: McpTransport; target_kind: McpTargetKind; dev_host_id: string | null;
  url: string | null; command: string | null; args_json: string; cwd: string | null;
  headers_encrypted: string | null; env_encrypted: string | null;
  approval_policy: McpApprovalPolicy; enabled_tools_json: string | null;
  discovered_tools_json: string; tools_fingerprint: string | null; discovered_at: string | null;
  status: McpServerStatus; created_at: string; updated_at: string;
}

export interface PublicMcpServer {
  id: string; scope: 'global' | 'user'; ownerUserId: string | null; slug: string; label: string;
  transport: McpTransport; targetKind: McpTargetKind; devHostId: string | null;
  url: string | null; command: string | null; args: string[]; cwd: string | null;
  headerNames: string[]; envNames: string[];
  approvalPolicy: McpApprovalPolicy; enabledTools: string[] | null;
  discoveredTools: McpDiscoveredTool[]; toolsFingerprint: string | null; discoveredAt: string | null;
  status: McpServerStatus; createdAt: string; updatedAt: string;
}

export interface McpServerInput {
  slug: string; label: string; transport: McpTransport; targetKind: McpTargetKind;
  devHostId?: string | null; url?: string | null; command?: string | null; args?: string[]; cwd?: string | null;
  headers?: Record<string, string> | null; env?: Record<string, string> | null;
  approvalPolicy?: McpApprovalPolicy; enabledTools?: string[] | null; status?: McpServerStatus;
}

export type McpServerUpdateInput = Partial<McpServerInput>;

export interface McpServerSecrets {
  server: McpServerRow; headers: Record<string, string>; env: Record<string, string>; args: string[];
}

export interface McpTokenRow {
  id: string; user_id: string; name: string; token_prefix: string; token_hash: string;
  scope_projects_json: string | null; scopes_json: string;
  expires_at: string | null; revoked_at: string | null; last_used_at: string | null; created_at: string;
}

export interface PublicMcpToken {
  id: string; name: string; tokenPrefix: string; scopeProjects: string[] | null; scopes: McpPatScope[];
  expiresAt: string | null; revokedAt: string | null; lastUsedAt: string | null; createdAt: string;
}

export interface CreatedMcpToken extends PublicMcpToken { token: string }

export interface VerifiedMcpToken {
  tokenId: string; userId: string; username: string; role: 'admin' | 'user'; name: string;
  scopeProjects: string[] | null; scopes: McpPatScope[]; expiresAt: string | null;
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType?: string; text?: string; blob?: string } };

export interface McpCallToolResult {
  content: McpContentBlock[]; isError?: boolean; structuredContent?: unknown;
}

export interface EffectiveMcpServer { server: McpServerRow; tools: McpDiscoveredTool[] }

export interface EffectiveMcpSessionTools {
  servers: EffectiveMcpServer[]; signature: string; totalTools: number; truncated: boolean;
}

export interface McpJsonImportResult {
  imported: PublicMcpServer[]; errors: Array<{ name: string; error: string }>;
}

/** Validates an MCP server slug against naming and namespace collision constraints. */
export function assertValidMcpSlug(raw: string): string {
  const slug = raw.trim();
  if (!MCP_SLUG_PATTERN.test(slug)) {
    throw new HttpError(400, 'MCP 服务器标识只能包含小写字母、数字、连字符和下划线，须以字母或数字开头，长度 1-32 位');
  }
  if (slug === MCP_RESERVED_SLUG) throw new HttpError(400, `标识 "${MCP_RESERVED_SLUG}" 为平台保留名称，不可使用`);
  if (slug.includes('__')) throw new HttpError(400, 'MCP 服务器标识不能包含连续双下划线 "__"');
  return slug;
}

/** Converts an arbitrary label or JSON key into a valid MCP server slug. */
export function normalizeMcpSlug(raw: string, fallback = 'server'): string {
  let slug = raw.trim().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-').replace(/_{2,}/g, '_').replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '').replace(/[-_]+$/, '');
  if (!slug) slug = fallback;
  if (slug === MCP_RESERVED_SLUG) slug = `${slug}-mcp`;
  if (slug.length > 32) slug = slug.slice(0, 32).replace(/[-_]+$/, '') || fallback;
  return assertValidMcpSlug(slug.replace(/_{2,}/g, '_'));
}

/** Validates and normalizes an HTTP(S) MCP server endpoint URL. */
export function normalizeMcpUrl(raw: string): string {
  let parsed: URL;
  try { parsed = new URL(raw.trim()); }
  catch { throw new HttpError(400, 'MCP 服务地址无效，请填写完整的 http:// 或 https:// URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'MCP 服务地址仅支持 http:// 或 https:// 协议');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'MCP 服务地址不能包含内嵌用户名或密码，请改用请求头配置认证');
  }
  return parsed.toString();
}

function canonicalValue(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalValue(item, depth + 1));
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) sorted[key] = canonicalValue(entry, depth + 1);
  }
  return sorted;
}

/** Computes a deterministic SHA-256 fingerprint of a tool definition (including annotations) to detect rug-pull changes. */
export function computeToolFingerprint(tool: {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}): string {
  const payload = JSON.stringify([
    tool.name,
    tool.description ?? '',
    canonicalValue(tool.inputSchema ?? { type: 'object', properties: {} }),
    canonicalValue(tool.annotations ?? {}),
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

/** Computes an aggregate SHA-256 fingerprint across a server's discovered tools. */
export function computeServerToolsFingerprint(tools: ReadonlyArray<Pick<McpDiscoveredTool, 'name' | 'fingerprint'>>): string {
  const lines = [...tools].sort((a, b) => a.name.localeCompare(b.name)).map(t => `${t.name}:${t.fingerprint}`).join('\n');
  return createHash('sha256').update(lines).digest('hex');
}

const allowedSchemaKeywords = new Set([
  'type', 'description', 'title', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', 'default', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'pattern', 'format', 'minItems', 'maxItems', 'uniqueItems',
  'anyOf', 'oneOf', 'allOf', 'nullable',
]);

function cleanSchemaNode(node: unknown, depth: number): Record<string, unknown> {
  if (depth > 16 || !node || typeof node !== 'object' || Array.isArray(node)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (!allowedSchemaKeywords.has(key) || value === undefined) continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) props[k] = cleanSchemaNode(v, depth + 1);
      out.properties = props;
    } else if (key === 'items') {
      out.items = Array.isArray(value) ? value.map(i => cleanSchemaNode(i, depth + 1)) : cleanSchemaNode(value, depth + 1);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map(i => cleanSchemaNode(i, depth + 1));
    } else if (key === 'additionalProperties' && typeof value === 'object' && value !== null) {
      out.additionalProperties = cleanSchemaNode(value, depth + 1);
    } else if (key === 'required' && Array.isArray(value)) {
      out.required = value.filter((item): item is string => typeof item === 'string');
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Normalizes a tool's JSON Schema into a clean object schema safe for OpenAI/Anthropic/Gemini/Pi models. */
export function sanitizeToolSchemaForCompat(schema: unknown): Record<string, unknown> {
  const cleaned = cleanSchemaNode(schema, 0);
  if (cleaned.type !== 'object') cleaned.type = 'object';
  if (!cleaned.properties || typeof cleaned.properties !== 'object' || Array.isArray(cleaned.properties)) {
    cleaned.properties = {};
  }
  return cleaned;
}

export function parseMcpStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try { const p = JSON.parse(raw); return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []; }
  catch { return []; }
}

export function parseDiscoveredTools(raw: string | null | undefined): McpDiscoveredTool[] {
  if (!raw) return [];
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p.filter((x): x is McpDiscoveredTool => Boolean(x && typeof x === 'object' && typeof x.name === 'string')) : [];
  } catch { return []; }
}

export function sanitizeMcpStringRecord(raw: Record<string, string> | null | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (key && !/[\0\r\n]/.test(key) && typeof v === 'string' && !v.includes('\0')) out[key] = v;
  }
  return out;
}

const stringMapSchema = z.record(z.string().min(1).max(256), z.string().max(16_384));

export const mcpSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  allowUserRemote: z.boolean().optional(),
  allowUserDeviceStdio: z.boolean().optional(),
  allowUserWorkspaceStdio: z.boolean().optional(),
  allowInboundServer: z.boolean().optional(),
  maxServersPerUser: z.number().int().min(1).max(200).optional(),
  maxToolsPerSession: z.number().int().min(1).max(500).optional(),
});

export const mcpServerCreateSchema = z.object({
  slug: z.string().min(1).max(32),
  label: z.string().trim().min(1).max(80),
  transport: z.enum(mcpTransports),
  targetKind: z.enum(mcpTargetKinds),
  devHostId: z.string().trim().min(1).max(80).nullable().optional(),
  url: z.string().trim().max(2048).nullable().optional(),
  command: z.string().trim().max(512).nullable().optional(),
  args: z.array(z.string().max(4096)).max(128).optional(),
  cwd: z.string().trim().max(2048).nullable().optional(),
  headers: stringMapSchema.nullable().optional(),
  env: stringMapSchema.nullable().optional(),
  approvalPolicy: z.enum(mcpApprovalPolicies).optional(),
  enabledTools: z.array(z.string().min(1).max(128)).max(500).nullable().optional(),
  status: z.enum(mcpServerStatuses).optional(),
});

export const mcpServerUpdateSchema = mcpServerCreateSchema.partial();

export const mcpTokenCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopeProjects: z.array(z.string().min(1).max(80)).max(200).nullable().optional(),
  scopes: z.array(z.enum(mcpPatScopes)).min(1).max(4).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

export const mcpImportJsonSchema = z.object({
  json: z.union([z.string().min(2).max(256 * 1024), z.record(z.string(), z.unknown())]),
  defaultTargetKind: z.enum(['client', 'ssh', 'workspace']).optional(),
  devHostId: z.string().trim().min(1).max(80).nullable().optional(),
  onConflict: z.enum(['rename', 'error']).optional(),
});
