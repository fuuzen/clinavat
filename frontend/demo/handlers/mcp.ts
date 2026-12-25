import { http, HttpResponse } from "msw";
import {
  normalizeMcpSlugDraft, validateMcpSlugDraft,
  type DecoratedMcpServer, type McpDiscoveredTool, type McpImportRequest, type McpPatScope,
  type McpServerInput, type McpServerUpdateInput, type McpSessionMode, type McpSettings,
  type McpTargetKind, type McpTokenCreateInput, type PublicMcpServer, type PublicMcpToken,
} from "../../src/components/mcp/types";
import { asPayload } from "../agent";
import { emit } from "../events";
import { db, findSession, timestamp, touchSession } from "../store";
import { fail, ok, readBody } from "./respond";

const executionKind = "process" as const;

let mcpSettings: McpSettings = {
  enabled: true, allowUserRemote: true, allowUserDeviceStdio: true,
  allowUserWorkspaceStdio: false, allowInboundServer: true,
  maxServersPerUser: 20, maxToolsPerSession: 60,
};

const demoTool = (name: string, description: string, readOnlyHint = false, destructiveHint = false): McpDiscoveredTool => ({
  name, description, inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint, ...(destructiveHint ? { destructiveHint: true } : {}) },
  fingerprint: `fp_${name}`,
});

let mcpServers: PublicMcpServer[] = [
  {
    id: "mcps_demo_context7", scope: "global", ownerUserId: null,
    slug: "context7", label: "Context7 官方文档检索",
    transport: "streamable-http", targetKind: "remote", devHostId: null,
    url: "https://mcp.context7.com/mcp", command: null, args: [], cwd: null,
    headerNames: ["Authorization"], envNames: [], approvalPolicy: "trust-readonly", enabledTools: null,
    discoveredTools: [
      demoTool("resolve-library-id", "根据开源库名称解析 Context7 标准文档库标识", true),
      demoTool("get-library-docs", "按库标识与主题检索最新 API 文档与代码示例", true),
    ],
    toolsFingerprint: "fp_context7_v1", discoveredAt: timestamp(-120),
    status: "IDLE", createdAt: timestamp(-60 * 24 * 14), updatedAt: timestamp(-120),
  },
  {
    id: "mcps_demo_playwright", scope: "user", ownerUserId: db.user.id,
    slug: "playwright", label: "Playwright 浏览器自动化",
    transport: "stdio", targetKind: "ssh", devHostId: "00000000-0000-4000-8000-000000000202",
    url: null, command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless"], cwd: null,
    headerNames: [], envNames: ["PLAYWRIGHT_BROWSERS_PATH"], approvalPolicy: "follow-session",
    enabledTools: ["browser_navigate", "browser_snapshot", "browser_click", "browser_take_screenshot"],
    discoveredTools: [
      demoTool("browser_navigate", "在无头浏览器中打开指定页面 URL"),
      demoTool("browser_snapshot", "采集当前页面无障碍 DOM 快照树", true),
      demoTool("browser_click", "点击页面中指定引用的交互元素"),
      demoTool("browser_take_screenshot", "截取当前视口或指定元素截图", true),
      demoTool("browser_evaluate", "在页面上下文执行任意 JavaScript 脚本", false, true),
    ],
    toolsFingerprint: "fp_playwright_v1", discoveredAt: timestamp(-45),
    status: "IDLE", createdAt: timestamp(-60 * 24 * 6), updatedAt: timestamp(-45),
  },
];

const projectDefaults = new Map<string, string[]>([
  ["00000000-0000-4000-8000-000000000301", ["mcps_demo_context7", "mcps_demo_playwright"]],
  ["00000000-0000-4000-8000-000000000302", ["mcps_demo_context7"]],
]);

const mcpTokens: PublicMcpToken[] = [
  {
    id: "mcpt_demo_cursor", name: "Cursor 本地工作站", tokenPrefix: "cv_pat_9f3a21c8",
    scopeProjects: null, scopes: ["read", "write", "agent"],
    expiresAt: timestamp(60 * 24 * 75), revokedAt: null,
    lastUsedAt: timestamp(-18), createdAt: timestamp(-60 * 24 * 5),
  },
];

const decorate = (server: PublicMcpServer, editable: boolean): DecoratedMcpServer => ({
  ...server, shared: server.scope === "global", editable,
});

const randomHex = (bytes: number) =>
  Array.from({ length: bytes }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0")).join("");

function resolveEffectiveIds(candidateIds: string[]): string[] {
  if (!mcpSettings.enabled) return [];
  const bySlug = new Map<string, PublicMcpServer>();
  for (const id of candidateIds) {
    const srv = mcpServers.find((item) => item.id === id && item.status === "IDLE");
    if (!srv) continue;
    const prev = bySlug.get(srv.slug);
    if (!prev || (prev.scope === "global" && srv.scope === "user")) bySlug.set(srv.slug, srv);
  }
  return [...bySlug.values()].map((item) => item.id);
}

function createDemoServer(scope: "global" | "user", input: McpServerInput): PublicMcpServer | Response {
  const slugErr = validateMcpSlugDraft(input.slug);
  if (slugErr) return fail(400, slugErr);
  if (!input.label?.trim()) return fail(400, "MCP 服务器名称不能为空");
  const ownerId = scope === "global" ? null : db.user.id;
  if (mcpServers.some((s) => s.ownerUserId === ownerId && s.slug === input.slug.trim())) {
    return fail(409, `标识 "${input.slug.trim()}" 已被其他 MCP 服务器使用`);
  }
  const isStdio = input.transport === "stdio";
  if (isStdio && !input.command?.trim()) return fail(400, "stdio MCP 服务器必须提供启动命令");
  if (!isStdio && !input.url?.trim()) return fail(400, "远程 MCP 服务器必须填写服务 URL");
  const now = timestamp();
  const created: PublicMcpServer = {
    id: `mcps_${randomHex(6)}`, scope, ownerUserId: ownerId,
    slug: input.slug.trim(), label: input.label.trim(),
    transport: input.transport, targetKind: isStdio ? input.targetKind : "remote",
    devHostId: isStdio && input.targetKind !== "workspace" && scope === "user" ? (input.devHostId || null) : null,
    url: isStdio ? null : (input.url?.trim() ?? null),
    command: isStdio ? (input.command?.trim() ?? null) : null,
    args: isStdio ? (input.args ?? []) : [], cwd: isStdio ? (input.cwd?.trim() || null) : null,
    headerNames: !isStdio && input.headers ? Object.keys(input.headers) : [],
    envNames: isStdio && input.env ? Object.keys(input.env) : [],
    approvalPolicy: input.approvalPolicy ?? "follow-session", enabledTools: input.enabledTools ?? null,
    discoveredTools: [], toolsFingerprint: null, discoveredAt: null,
    status: input.status ?? "IDLE", createdAt: now, updatedAt: now,
  };
  mcpServers.push(created);
  return created;
}

function updateDemoServer(target: PublicMcpServer, patch: McpServerUpdateInput): PublicMcpServer | Response {
  const nextSlug = patch.slug !== undefined ? patch.slug.trim() : target.slug;
  const slugErr = validateMcpSlugDraft(nextSlug);
  if (slugErr) return fail(400, slugErr);
  if (mcpServers.some((s) => s.id !== target.id && s.ownerUserId === target.ownerUserId && s.slug === nextSlug)) {
    return fail(409, `标识 "${nextSlug}" 已被其他 MCP 服务器使用`);
  }
  const transport = patch.transport ?? target.transport;
  const isStdio = transport === "stdio";
  const targetKind: McpTargetKind = isStdio ? (patch.targetKind ?? target.targetKind) : "remote";
  Object.assign(target, {
    slug: nextSlug, label: patch.label?.trim() || target.label, transport, targetKind,
    devHostId: isStdio && targetKind !== "workspace" && target.scope === "user"
      ? (patch.devHostId !== undefined ? patch.devHostId : target.devHostId) : null,
    url: isStdio ? null : (patch.url !== undefined ? patch.url : target.url),
    command: isStdio ? (patch.command !== undefined ? patch.command : target.command) : null,
    args: isStdio ? (patch.args !== undefined ? patch.args : target.args) : [],
    cwd: isStdio ? (patch.cwd !== undefined ? patch.cwd : target.cwd) : null,
    headerNames: !isStdio ? (patch.headers === null ? [] : patch.headers ? Object.keys(patch.headers) : target.headerNames) : [],
    envNames: isStdio ? (patch.env === null ? [] : patch.env ? Object.keys(patch.env) : target.envNames) : [],
    approvalPolicy: patch.approvalPolicy ?? target.approvalPolicy,
    enabledTools: patch.enabledTools === undefined ? target.enabledTools : patch.enabledTools,
    status: patch.status ?? target.status, updatedAt: timestamp(),
  });
  return target;
}

function importDemoJson(scope: "global" | "user", body: McpImportRequest) {
  let parsed: unknown;
  try { parsed = JSON.parse(body.json); } catch { return fail(400, "导入内容不是有效的 JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail(400, '导入的 JSON 必须是一个对象（如 {"mcpServers": {...}}）');
  }
  const root = parsed as Record<string, unknown>;
  const entries = (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers))
    ? (root.mcpServers as Record<string, unknown>) : root;
  const ownerId = scope === "global" ? null : db.user.id;
  const imported: DecoratedMcpServer[] = [];
  const errors: Array<{ name: string; error: string }> = [];
  for (const [name, raw] of Object.entries(entries)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ name, error: "配置项必须是对象" });
      continue;
    }
    const entry = raw as Record<string, unknown>;
    let slug = normalizeMcpSlugDraft(name, "server");
    if (mcpServers.some((s) => s.ownerUserId === ownerId && s.slug === slug)) {
      if (body.onConflict === "error") { errors.push({ name, error: `标识 "${slug}" 已存在` }); continue; }
      slug = normalizeMcpSlugDraft(`${slug}-${imported.length + 2}`, "server");
    }
    const urlVal = typeof entry.url === "string" ? entry.url : undefined;
    const cmdVal = typeof entry.command === "string" ? entry.command : undefined;
    const input: McpServerInput | null = urlVal
      ? {
          slug, label: name.trim() || slug, targetKind: "remote", url: urlVal,
          transport: entry.type === "sse" || entry.transport === "sse" ? "sse" : "streamable-http",
          headers: entry.headers && typeof entry.headers === "object" ? (entry.headers as Record<string, string>) : undefined,
        }
      : cmdVal
        ? {
            slug, label: name.trim() || slug, transport: "stdio",
            targetKind: body.defaultTargetKind ?? "ssh", devHostId: body.devHostId ?? null, command: cmdVal,
            args: Array.isArray(entry.args) ? entry.args.map(String) : [],
            env: entry.env && typeof entry.env === "object" ? (entry.env as Record<string, string>) : undefined,
          }
        : null;
    if (!input) { errors.push({ name, error: "缺少 url 或 command 字段" }); continue; }
    const res = createDemoServer(scope, input);
    if (res instanceof Response) errors.push({ name, error: "创建失败" });
    else imported.push(decorate(res, true));
  }
  return HttpResponse.json({ servers: imported, errors });
}

function probeDemoServer(target: PublicMcpServer, editable: boolean) {
  if (!target.discoveredTools.length) {
    target.discoveredTools = [
      demoTool(`${target.slug}_search`, `在 ${target.label} 中检索相关上下文与条目`, true),
      demoTool(`${target.slug}_fetch`, `读取 ${target.label} 指定资源的详细结构化内容`, true),
      demoTool(`${target.slug}_action`, `调用 ${target.label} 的变更或执行接口`),
    ];
  }
  target.discoveredAt = timestamp();
  target.toolsFingerprint = `fp_${target.slug}_${Date.now()}`;
  target.updatedAt = target.discoveredAt;
  return HttpResponse.json({
    server: decorate(target, editable), tools: target.discoveredTools,
    warnings: target.discoveredTools.length > mcpSettings.maxToolsPerSession
      ? [`该服务器暴露了 ${target.discoveredTools.length} 个工具，超过单会话上限（${mcpSettings.maxToolsPerSession}）`] : [],
  });
}

export const mcpHandlers = [
  http.get("/api/admin/mcp/settings", () => HttpResponse.json({ settings: mcpSettings, executionKind })),
  http.put("/api/admin/mcp/settings", async ({ request }) => {
    mcpSettings = { ...mcpSettings, ...(await readBody<Partial<McpSettings>>(request)) };
    return HttpResponse.json({ settings: mcpSettings });
  }),
  http.get("/api/admin/mcp/servers", () =>
    HttpResponse.json({ servers: mcpServers.filter((s) => s.scope === "global").map((s) => decorate(s, true)) })),
  http.post("/api/admin/mcp/servers", async ({ request }) => {
    const res = createDemoServer("global", await readBody<McpServerInput>(request));
    return res instanceof Response ? res : HttpResponse.json({ server: decorate(res, true) }, { status: 201 });
  }),
  http.post("/api/admin/mcp/servers/import", async ({ request }) =>
    importDemoJson("global", await readBody<McpImportRequest>(request))),
  http.put("/api/admin/mcp/servers/:id", async ({ params, request }) => {
    const srv = mcpServers.find((s) => s.id === params.id && s.scope === "global");
    if (!srv) return fail(404, "全局共享 MCP 服务器配置不存在");
    const res = updateDemoServer(srv, await readBody<McpServerUpdateInput>(request));
    return res instanceof Response ? res : HttpResponse.json({ server: decorate(res, true) });
  }),
  http.delete("/api/admin/mcp/servers/:id", ({ params }) => {
    mcpServers = mcpServers.filter((s) => !(s.id === params.id && s.scope === "global"));
    return ok();
  }),
  http.post("/api/admin/mcp/servers/:id/probe", ({ params }) => {
    const srv = mcpServers.find((s) => s.id === params.id && s.scope === "global");
    return srv ? probeDemoServer(srv, true) : fail(404, "全局共享 MCP 服务器配置不存在");
  }),

  http.get("/api/mcp/servers", () => HttpResponse.json({
    settings: mcpSettings, executionKind, servers: mcpServers.map((s) => decorate(s, s.scope === "user")),
  })),
  http.post("/api/mcp/servers", async ({ request }) => {
    const res = createDemoServer("user", await readBody<McpServerInput>(request));
    return res instanceof Response ? res : HttpResponse.json({ server: decorate(res, true) }, { status: 201 });
  }),
  http.post("/api/mcp/servers/import", async ({ request }) =>
    importDemoJson("user", await readBody<McpImportRequest>(request))),
  http.put("/api/mcp/servers/:id", async ({ params, request }) => {
    const srv = mcpServers.find((s) => s.id === params.id && s.scope === "user");
    if (!srv) return fail(404, "个人 MCP 服务器配置不存在");
    const res = updateDemoServer(srv, await readBody<McpServerUpdateInput>(request));
    return res instanceof Response ? res : HttpResponse.json({ server: decorate(res, true) });
  }),
  http.delete("/api/mcp/servers/:id", ({ params }) => {
    mcpServers = mcpServers.filter((s) => !(s.id === params.id && s.scope === "user"));
    return ok();
  }),
  http.post("/api/mcp/servers/:id/probe", ({ params }) => {
    const srv = mcpServers.find((s) => s.id === params.id);
    return srv ? probeDemoServer(srv, srv.scope === "user") : fail(404, "MCP 服务器配置不存在");
  }),

  http.get("/api/projects/:id/mcp-defaults", ({ params }) =>
    HttpResponse.json({ serverIds: projectDefaults.get(String(params.id)) ?? [] })),
  http.put("/api/projects/:id/mcp-defaults", async ({ params, request }) => {
    const { serverIds = [] } = await readBody<{ serverIds?: string[] }>(request);
    const unique = [...new Set(serverIds)];
    projectDefaults.set(String(params.id), unique);
    return HttpResponse.json({ serverIds: unique });
  }),

  http.get("/api/sessions/:id/mcp-servers", ({ params }) => {
    const session = findSession(String(params.id));
    if (!session) return fail(404, "对话不存在");
    const mode: McpSessionMode = session.mcp_servers_json == null ? "inherit" : "custom";
    const serverIds: string[] = mode === "custom" ? JSON.parse(session.mcp_servers_json || "[]") : [];
    const candidates = mode === "custom" ? serverIds : (projectDefaults.get(session.project_id) ?? []);
    return HttpResponse.json({ mode, serverIds, effectiveServerIds: resolveEffectiveIds(candidates) });
  }),
  http.put("/api/sessions/:id/mcp-servers", async ({ params, request }) => {
    const id = String(params.id);
    const session = findSession(id);
    if (!session) return fail(404, "对话不存在");
    const body = await readBody<{ mode?: McpSessionMode; serverIds?: string[] }>(request);
    const mode: McpSessionMode = body.mode === "custom" ? "custom" : "inherit";
    const storedIds = mode === "custom" ? [...new Set(body.serverIds ?? [])] : [];
    const updated = touchSession(id, { mcp_servers_json: mode === "custom" ? JSON.stringify(storedIds) : null });
    emit({ type: "session", sessionId: id, payload: asPayload(updated!) });
    const candidates = mode === "custom" ? storedIds : (projectDefaults.get(session.project_id) ?? []);
    return HttpResponse.json({ mode, serverIds: storedIds, effectiveServerIds: resolveEffectiveIds(candidates) });
  }),

  http.get("/api/mcp/tokens", () => HttpResponse.json({ tokens: mcpTokens, endpointPath: "/api/mcp" })),
  http.post("/api/mcp/tokens", async ({ request }) => {
    if (!mcpSettings.enabled || !mcpSettings.allowInboundServer) return fail(403, "管理员已关闭外部 MCP 接入服务");
    const body = await readBody<McpTokenCreateInput>(request);
    const tokenPrefix = `cv_pat_${randomHex(4)}`;
    const token = `${tokenPrefix}_${randomHex(18)}`;
    const record: PublicMcpToken = {
      id: `mcpt_${randomHex(6)}`, name: body.name?.trim() || "个人访问令牌", tokenPrefix,
      scopeProjects: body.scopeProjects ?? null,
      scopes: (body.scopes?.length ? body.scopes : ["read"]) as McpPatScope[],
      expiresAt: body.expiresInDays ? timestamp(body.expiresInDays * 24 * 60) : null,
      revokedAt: null, lastUsedAt: null, createdAt: timestamp(),
    };
    mcpTokens.unshift(record);
    return HttpResponse.json({ token, record }, { status: 201 });
  }),
  http.delete("/api/mcp/tokens/:id", ({ params }) => {
    const target = mcpTokens.find((item) => item.id === params.id);
    if (!target) return fail(404, "访问令牌不存在");
    target.revokedAt = timestamp();
    return ok();
  }),
];
