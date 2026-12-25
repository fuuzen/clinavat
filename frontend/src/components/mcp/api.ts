import { api, post } from "../../api";
import type {
  DecoratedMcpServer,
  McpAdminSettingsResponse,
  McpImportRequest,
  McpImportResponse,
  McpProbeResponse,
  McpServerInput,
  McpServerUpdateInput,
  McpSessionMode,
  McpSessionServersResponse,
  McpSettings,
  McpTokenCreateInput,
  McpTokensResponse,
  McpUserServersResponse,
  PublicMcpToken,
} from "./types";

const mcpCatalogListeners = new Set<() => void>();
const mcpBroadcast = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("clinavat:mcp-sync") : null;

if (mcpBroadcast) {
  mcpBroadcast.addEventListener("message", () => {
    for (const listener of mcpCatalogListeners) listener();
  });
}

/** Notifies in-page and cross-window MCP consumers (such as McpSessionPicker) to refresh server catalogs. */
export function notifyMcpCatalogChanged(): void {
  for (const listener of mcpCatalogListeners) listener();
  try {
    mcpBroadcast?.postMessage({ at: Date.now() });
  } catch {
    /* Ignore BroadcastChannel errors in restricted contexts. */
  }
}

export function subscribeMcpCatalogChanged(listener: () => void): () => void {
  mcpCatalogListeners.add(listener);
  return () => {
    mcpCatalogListeners.delete(listener);
  };
}

function cleanProbeBody(options?: { projectId?: string; devHostId?: string }): Record<string, string> {
  const payload: Record<string, string> = {};
  const projectId = options?.projectId?.trim();
  const devHostId = options?.devHostId?.trim();
  if (projectId) payload.projectId = projectId;
  if (devHostId) payload.devHostId = devHostId;
  return payload;
}

// --- Admin MCP Settings & Global Shared Servers ---

export function fetchAdminMcpSettings(signal?: AbortSignal): Promise<McpAdminSettingsResponse> {
  return api<McpAdminSettingsResponse>("/admin/mcp/settings", { signal });
}

export async function saveAdminMcpSettings(patch: Partial<McpSettings>): Promise<{ settings: McpSettings }> {
  const res = await api<{ settings: McpSettings }>("/admin/mcp/settings", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
  notifyMcpCatalogChanged();
  return res;
}

export function fetchAdminMcpServers(signal?: AbortSignal): Promise<{ servers: DecoratedMcpServer[] }> {
  return api<{ servers: DecoratedMcpServer[] }>("/admin/mcp/servers", { signal });
}

export async function createAdminMcpServer(input: McpServerInput): Promise<{ server: DecoratedMcpServer }> {
  const res = await post<{ server: DecoratedMcpServer }>("/admin/mcp/servers", input);
  notifyMcpCatalogChanged();
  return res;
}

export async function importAdminMcpServers(body: McpImportRequest): Promise<McpImportResponse> {
  const res = await post<McpImportResponse>("/admin/mcp/servers/import", body);
  notifyMcpCatalogChanged();
  return res;
}

export async function updateAdminMcpServer(id: string, patch: McpServerUpdateInput): Promise<{ server: DecoratedMcpServer }> {
  const res = await api<{ server: DecoratedMcpServer }>(`/admin/mcp/servers/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });
  notifyMcpCatalogChanged();
  return res;
}

export async function deleteAdminMcpServer(id: string): Promise<{ ok: boolean }> {
  const res = await api<{ ok: boolean }>(`/admin/mcp/servers/${encodeURIComponent(id)}`, { method: "DELETE" });
  notifyMcpCatalogChanged();
  return res;
}

export async function probeAdminMcpServer(
  id: string,
  options?: { projectId?: string; devHostId?: string },
): Promise<McpProbeResponse> {
  const res = await post<McpProbeResponse>(`/admin/mcp/servers/${encodeURIComponent(id)}/probe`, cleanProbeBody(options));
  notifyMcpCatalogChanged();
  return res;
}

// --- Personal & Visible MCP Servers ---

export function fetchUserMcpServers(signal?: AbortSignal): Promise<McpUserServersResponse> {
  return api<McpUserServersResponse>("/mcp/servers", { signal });
}

export async function createUserMcpServer(input: McpServerInput): Promise<{ server: DecoratedMcpServer }> {
  const res = await post<{ server: DecoratedMcpServer }>("/mcp/servers", input);
  notifyMcpCatalogChanged();
  return res;
}

export async function importUserMcpServers(body: McpImportRequest): Promise<McpImportResponse> {
  const res = await post<McpImportResponse>("/mcp/servers/import", body);
  notifyMcpCatalogChanged();
  return res;
}

export async function updateUserMcpServer(id: string, patch: McpServerUpdateInput): Promise<{ server: DecoratedMcpServer }> {
  const res = await api<{ server: DecoratedMcpServer }>(`/mcp/servers/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });
  notifyMcpCatalogChanged();
  return res;
}

export async function deleteUserMcpServer(id: string): Promise<{ ok: boolean }> {
  const res = await api<{ ok: boolean }>(`/mcp/servers/${encodeURIComponent(id)}`, { method: "DELETE" });
  notifyMcpCatalogChanged();
  return res;
}

export async function probeUserMcpServer(
  id: string,
  options?: { projectId?: string; devHostId?: string },
): Promise<McpProbeResponse> {
  const res = await post<McpProbeResponse>(`/mcp/servers/${encodeURIComponent(id)}/probe`, cleanProbeBody(options));
  notifyMcpCatalogChanged();
  return res;
}

// --- Project Defaults & Session Overrides ---

export function fetchProjectMcpDefaults(projectId: string, signal?: AbortSignal): Promise<{ serverIds: string[] }> {
  return api<{ serverIds: string[] }>(`/projects/${encodeURIComponent(projectId)}/mcp-defaults`, { signal });
}

export async function saveProjectMcpDefaults(projectId: string, serverIds: string[]): Promise<{ serverIds: string[] }> {
  const res = await api<{ serverIds: string[] }>(`/projects/${encodeURIComponent(projectId)}/mcp-defaults`, {
    method: "PUT",
    body: JSON.stringify({ serverIds }),
  });
  notifyMcpCatalogChanged();
  return res;
}

export function fetchSessionMcpServers(sessionId: string, signal?: AbortSignal): Promise<McpSessionServersResponse> {
  return api<McpSessionServersResponse>(`/sessions/${encodeURIComponent(sessionId)}/mcp-servers`, { signal });
}

export function saveSessionMcpServers(
  sessionId: string,
  body: { mode: McpSessionMode; serverIds?: string[] },
): Promise<McpSessionServersResponse> {
  return api<McpSessionServersResponse>(`/sessions/${encodeURIComponent(sessionId)}/mcp-servers`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// --- Pre-session Draft MCP Selection (applied when first message creates the session) ---

const draftSessionMcp = new Map<string, { mode: McpSessionMode; serverIds: string[] }>();

export function readDraftSessionMcp(projectId: string): { mode: McpSessionMode; serverIds: string[] } | null {
  return draftSessionMcp.get(projectId) ?? null;
}

export function writeDraftSessionMcp(projectId: string, value: { mode: McpSessionMode; serverIds: string[] }): void {
  if (value.mode === "inherit") draftSessionMcp.delete(projectId);
  else draftSessionMcp.set(projectId, { mode: "custom", serverIds: [...new Set(value.serverIds)] });
  notifyMcpCatalogChanged();
}

export async function flushDraftSessionMcp(projectId: string, sessionId: string): Promise<void> {
  const pending = draftSessionMcp.get(projectId);
  if (!pending || pending.mode !== "custom") return;
  draftSessionMcp.delete(projectId);
  await saveSessionMcpServers(sessionId, { mode: "custom", serverIds: pending.serverIds });
}

// --- Personal Access Tokens (PAT) ---

export function fetchMcpTokens(signal?: AbortSignal): Promise<McpTokensResponse> {
  return api<McpTokensResponse>("/mcp/tokens", { signal });
}

export function createMcpToken(body: McpTokenCreateInput): Promise<{ token: string; record: PublicMcpToken }> {
  return post<{ token: string; record: PublicMcpToken }>("/mcp/tokens", body);
}

export function revokeMcpToken(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`/mcp/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
}
