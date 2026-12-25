export const MCP_RESERVED_SLUG = "clinavat";
export const MCP_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type McpTransport = "streamable-http" | "sse" | "stdio";
export type McpTargetKind = "remote" | "client" | "ssh" | "workspace";
export type McpApprovalPolicy = "follow-session" | "always-ask" | "trust-readonly";
export type McpServerStatus = "IDLE" | "DISABLED";
export type McpPatScope = "read" | "write" | "exec" | "agent";
export type McpExecutionKind = "process" | "vm";
export type McpSessionMode = "inherit" | "custom";
export type McpInboundClientKind = "claude-code" | "cursor" | "claude-desktop";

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

export interface PublicMcpServer {
  id: string;
  scope: "global" | "user";
  ownerUserId: string | null;
  slug: string;
  label: string;
  transport: McpTransport;
  targetKind: McpTargetKind;
  devHostId: string | null;
  url: string | null;
  command: string | null;
  args: string[];
  cwd: string | null;
  headerNames: string[];
  envNames: string[];
  approvalPolicy: McpApprovalPolicy;
  enabledTools: string[] | null;
  discoveredTools: McpDiscoveredTool[];
  toolsFingerprint: string | null;
  discoveredAt: string | null;
  status: McpServerStatus;
  createdAt: string;
  updatedAt: string;
}

export interface DecoratedMcpServer extends PublicMcpServer {
  shared: boolean;
  editable: boolean;
}

export interface McpServerInput {
  slug: string;
  label: string;
  transport: McpTransport;
  targetKind: McpTargetKind;
  devHostId?: string | null;
  url?: string | null;
  command?: string | null;
  args?: string[];
  cwd?: string | null;
  headers?: Record<string, string> | null;
  env?: Record<string, string> | null;
  approvalPolicy?: McpApprovalPolicy;
  enabledTools?: string[] | null;
  status?: McpServerStatus;
}

export type McpServerUpdateInput = Partial<McpServerInput>;

export interface PublicMcpToken {
  id: string;
  name: string;
  tokenPrefix: string;
  scopeProjects: string[] | null;
  scopes: McpPatScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface McpAdminSettingsResponse {
  settings: McpSettings;
  executionKind: McpExecutionKind;
}

export interface McpUserServersResponse {
  settings: McpSettings;
  executionKind: McpExecutionKind;
  servers: DecoratedMcpServer[];
}

export interface McpProbeResponse {
  server: DecoratedMcpServer;
  tools: McpDiscoveredTool[];
  warnings: string[];
}

export interface McpImportRequest {
  json: string;
  defaultTargetKind?: "client" | "ssh" | "workspace";
  devHostId?: string | null;
  onConflict?: "rename" | "error";
}

export interface McpImportResponse {
  servers: DecoratedMcpServer[];
  errors: Array<{ name: string; error: string }>;
}

export interface McpSessionServersResponse {
  mode: McpSessionMode;
  serverIds: string[];
  effectiveServerIds: string[];
}

export interface McpTokensResponse {
  tokens: PublicMcpToken[];
  endpointPath: string;
}

export interface McpTokenCreateInput {
  name: string;
  scopes: McpPatScope[];
  scopeProjects?: string[] | null;
  expiresInDays?: number | null;
}

export interface McpKeyValueEntry {
  key: string;
  value: string;
}

export const MCP_TRANSPORT_LABELS: Record<McpTransport, string> = {
  "streamable-http": "Streamable HTTP",
  sse: "Legacy SSE",
  stdio: "本地 stdio",
};

export const MCP_TARGET_LABELS: Record<McpTargetKind, string> = {
  remote: "远程 URL",
  client: "桌面客户端 (client)",
  ssh: "SSH 开发机 (ssh)",
  workspace: "工作区环境 (workspace)",
};

export const MCP_APPROVAL_LABELS: Record<McpApprovalPolicy, { label: string; hint: string }> = {
  "follow-session": { label: "跟随会话权限", hint: "按当前对话的审批模式决定是否拦截询问" },
  "always-ask": { label: "总是询问审批", hint: "每次调用该服务器的工具前均需人工确认" },
  "trust-readonly": { label: "只读工具自动放行", hint: "标注 readOnlyHint 的工具免审批，其余跟随会话权限" },
};

export const MCP_PAT_SCOPE_META: Record<McpPatScope, { label: string; desc: string; highRisk?: boolean }> = {
  read: { label: "只读 (read)", desc: "读取项目列表、文件内容、Git 状态、对话记录与项目记忆" },
  write: { label: "文件与记忆写入 (write)", desc: "修改工作区文件、写入与清理项目持久记忆" },
  exec: { label: "命令执行 (exec)", desc: "在项目关联开发机或工作区执行终端命令", highRisk: true },
  agent: { label: "对话与编排控制 (agent)", desc: "创建对话、发送消息及调度子智能体协作" },
};

export function normalizeMcpSlugDraft(raw: string, fallback = ""): string {
  let slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/_{2,}/g, "_")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "");
  if (!slug) return fallback;
  if (slug === MCP_RESERVED_SLUG) slug = `${slug}-mcp`;
  if (slug.length > 32) slug = slug.slice(0, 32).replace(/[-_]+$/, "") || fallback;
  return slug.replace(/_{2,}/g, "_");
}

export function validateMcpSlugDraft(raw: string): string | null {
  const slug = raw.trim();
  if (!slug) return "请填写服务器标识（slug）";
  if (!MCP_SLUG_PATTERN.test(slug)) {
    return "标识仅限小写字母、数字、连字符和下划线，须以字母或数字开头（1-32 位）";
  }
  if (slug === MCP_RESERVED_SLUG) return `标识 "${MCP_RESERVED_SLUG}" 为系统保留名称`;
  if (slug.includes("__")) return '标识不能包含连续双下划线 "__"';
  return null;
}

export function checkMcpTargetAllowed(
  targetKind: McpTargetKind,
  settings: McpSettings | null,
  isAdmin: boolean,
  executionKind: McpExecutionKind,
): { allowed: boolean; reason?: string } {
  if (!settings) return { allowed: true };
  if (!settings.enabled) return { allowed: false, reason: "管理员已全局关闭 MCP 功能" };
  if (isAdmin) return { allowed: true };
  if (targetKind === "remote" && !settings.allowUserRemote) {
    return { allowed: false, reason: "管理员已禁止普通成员添加远程 HTTP/SSE MCP" };
  }
  if ((targetKind === "client" || targetKind === "ssh") && !settings.allowUserDeviceStdio) {
    return { allowed: false, reason: "管理员已禁止普通成员添加客户端/SSH stdio MCP" };
  }
  if (targetKind === "workspace" && executionKind !== "vm" && !settings.allowUserWorkspaceStdio) {
    return { allowed: false, reason: "宿主机进程模式下未开放普通成员工作区本机 stdio" };
  }
  return { allowed: true };
}

export function countServerTools(server: Pick<PublicMcpServer, "discoveredTools" | "enabledTools">): {
  enabled: number;
  total: number;
} {
  const total = server.discoveredTools.length;
  if (server.enabledTools === null) return { enabled: total, total };
  const allow = new Set(server.enabledTools);
  const enabled = total > 0
    ? server.discoveredTools.filter((tool) => allow.has(tool.name)).length
    : server.enabledTools.length;
  return { enabled, total };
}

export function formatServerRuntimeBadge(server: Pick<PublicMcpServer, "transport" | "targetKind">): string {
  if (server.transport !== "stdio") return MCP_TRANSPORT_LABELS[server.transport];
  if (server.targetKind === "client") return "客户端 stdio";
  if (server.targetKind === "ssh") return "SSH stdio";
  return "工作区 stdio";
}

export function buildInboundClientSnippet(
  kind: McpInboundClientKind,
  endpointUrl: string,
  token: string,
): { label: string; hint: string; code: string } {
  const authHeaders = { Authorization: `Bearer ${token}` };
  if (kind === "claude-code") {
    return {
      label: "Claude Code",
      hint: "写入项目根目录 .mcp.json 或 ~/.claude.json 的 mcpServers 字段",
      code: JSON.stringify({ mcpServers: { clinavat: { type: "http", url: endpointUrl, headers: authHeaders } } }, null, 2),
    };
  }
  if (kind === "cursor") {
    return {
      label: "Cursor",
      hint: "写入 ~/.cursor/mcp.json 或项目 .cursor/mcp.json",
      code: JSON.stringify({ mcpServers: { clinavat: { url: endpointUrl, headers: authHeaders } } }, null, 2),
    };
  }
  return {
    label: "Claude Desktop",
    hint: "Streamable HTTP 远程连接配置（粘贴至 MCP JSON 配置）",
    code: JSON.stringify({ mcpServers: { clinavat: { transport: "streamable-http", url: endpointUrl, headers: authHeaders } } }, null, 2),
  };
}
