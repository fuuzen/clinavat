import type { AdminTab } from "../components/admin/types";
import type { ThemePreferences } from "../theme";

export type DetachedWindowKind = "preview" | "settings" | "admin" | "memory" | "session" | "inspector";

export const SETTINGS_TABS = [
  "account",
  "custom-api",
  "mcp",
  "usage",
  "conversation",
  "roster",
  "archived",
  "appearance",
  "system",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const ADMIN_TABS = [
  "overview",
  "site",
  "host",
  "gateway",
  "workspaces",
  "connections",
  "users",
  "slots",
  "mcp",
  "usage",
  "questions",
] as const satisfies readonly AdminTab[];

export type { AdminTab };

export const INSPECTOR_TABS = ["files", "changes", "terminal"] as const;

export type InspectorTab = (typeof INSPECTOR_TABS)[number];

export interface PreviewWindowTarget {
  kind: "preview";
  projectId: string;
  path: string;
  projectName?: string;
  line?: number;
  endLine?: number;
}

export interface SettingsWindowTarget {
  kind: "settings";
  tab?: SettingsTab;
}

export interface AdminWindowTarget {
  kind: "admin";
  tab?: AdminTab;
}

export interface MemoryWindowTarget {
  kind: "memory";
  projectId: string;
  projectName?: string;
}

export interface SessionWindowTarget {
  kind: "session";
  sessionId: string;
  projectId?: string;
  title?: string;
}

export interface InspectorWindowTarget {
  kind: "inspector";
  projectId: string;
  projectName?: string;
  tab?: InspectorTab;
}

export type DetachedWindowTarget =
  | PreviewWindowTarget
  | SettingsWindowTarget
  | AdminWindowTarget
  | MemoryWindowTarget
  | SessionWindowTarget
  | InspectorWindowTarget;

export type WindowSyncMessage =
  | { type: "theme-changed"; preferences: ThemePreferences; sender: string }
  | {
      type: "overview-changed";
      reason: "settings" | "account" | "archived" | "hosts" | "memory";
      projectId?: string;
      sender: string;
    }
  | { type: "file-saved"; projectId: string; path: string; etag?: string; sender: string }
  | { type: "memory-changed"; projectId: string; sender: string }
  | { type: "open-session"; sessionId: string; projectId?: string; sender: string }
  | { type: "open-project"; projectId: string; sender: string }
  | {
      type: "locate-file";
      projectId: string;
      path: string;
      kind?: "file" | "directory";
      line?: number;
      endLine?: number;
      sender: string;
    }
  | {
      type: "preview-locate";
      projectId: string;
      path: string;
      line?: number;
      endLine?: number;
      sender: string;
    }
  | { type: "settings-tab"; tab: SettingsTab; sender: string }
  | { type: "admin-tab"; tab: AdminTab; sender: string }
  | { type: "window-ready"; key: string; sender: string }
  | { type: "logout"; sender: string };

export type WindowSyncPayload =
  | { type: "theme-changed"; preferences: ThemePreferences }
  | {
      type: "overview-changed";
      reason: "settings" | "account" | "archived" | "hosts" | "memory";
      projectId?: string;
    }
  | { type: "file-saved"; projectId: string; path: string; etag?: string }
  | { type: "memory-changed"; projectId: string }
  | { type: "open-session"; sessionId: string; projectId?: string }
  | { type: "open-project"; projectId: string }
  | {
      type: "locate-file";
      projectId: string;
      path: string;
      kind?: "file" | "directory";
      line?: number;
      endLine?: number;
    }
  | {
      type: "preview-locate";
      projectId: string;
      path: string;
      line?: number;
      endLine?: number;
    }
  | { type: "settings-tab"; tab: SettingsTab }
  | { type: "admin-tab"; tab: AdminTab }
  | { type: "window-ready"; key: string }
  | { type: "logout" };

const utf8Encoder = new TextEncoder();
// Matches Unicode C0 + C1 control characters (U+0000..=U+001F, U+007F..=U+009F), matching Rust `char::is_control()`.
const CONTROL_CHAR_RE = /\p{Cc}/u;

export const MAX_PROJECT_ID_BYTES = 128;
export const MAX_PROJECT_NAME_BYTES = 120;
export const MAX_SESSION_TITLE_BYTES = 160;
export const MAX_PREVIEW_PATH_BYTES = 1024;

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function isValidSettingsTab(value: string | null | undefined): value is SettingsTab {
  if (typeof value !== "string") return false;
  return (SETTINGS_TABS as readonly string[]).includes(value.trim());
}

export function isValidAdminTab(value: string | null | undefined): value is AdminTab {
  if (typeof value !== "string") return false;
  return (ADMIN_TABS as readonly string[]).includes(value.trim());
}

export function isValidInspectorTab(value: string | null | undefined): value is InspectorTab {
  if (typeof value !== "string") return false;
  return (INSPECTOR_TABS as readonly string[]).includes(value.trim());
}

function parsePositiveLine(value: string | null | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function normalizeLineRange(
  line?: number,
  endLine?: number,
): { line?: number; endLine?: number } {
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1) {
    return {};
  }
  if (typeof endLine === "number" && Number.isSafeInteger(endLine) && endLine >= line) {
    return { line, endLine };
  }
  return { line };
}

function cleanParam(value: string | null | undefined, maxBytes: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || utf8ByteLength(trimmed) > maxBytes || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const trimmed = value.trim();
  if (utf8ByteLength(trimmed) <= maxBytes) return trimmed;
  let result = "";
  let bytes = 0;
  for (const ch of trimmed) {
    const size = utf8ByteLength(ch);
    if (bytes + size > maxBytes) break;
    result += ch;
    bytes += size;
  }
  return result.trim();
}

export function parseDetachedWindowFromSearch(search: string): DetachedWindowTarget | null {
  const params = new URLSearchParams(search);
  const kind = params.get("window");
  if (kind === "settings") {
    const rawTab = params.get("tab")?.trim() ?? "";
    if (!rawTab) return { kind: "settings" };
    return isValidSettingsTab(rawTab) ? { kind: "settings", tab: rawTab } : null;
  }
  if (kind === "admin") {
    const rawTab = params.get("tab")?.trim() ?? "";
    if (!rawTab) return { kind: "admin" };
    return isValidAdminTab(rawTab) ? { kind: "admin", tab: rawTab } : null;
  }
  if (kind === "memory") {
    const projectId = cleanParam(params.get("projectId"), MAX_PROJECT_ID_BYTES);
    if (!projectId) return null;
    const projectName = cleanParam(params.get("projectName"), MAX_PROJECT_NAME_BYTES) ?? undefined;
    return projectName ? { kind: "memory", projectId, projectName } : { kind: "memory", projectId };
  }
  if (kind === "preview") {
    const projectId = cleanParam(params.get("projectId"), MAX_PROJECT_ID_BYTES);
    const path = cleanParam(params.get("path"), MAX_PREVIEW_PATH_BYTES);
    if (!projectId || !path) return null;
    const projectName = cleanParam(params.get("projectName"), MAX_PROJECT_NAME_BYTES) ?? undefined;
    const range = normalizeLineRange(
      parsePositiveLine(params.get("line")),
      parsePositiveLine(params.get("endLine")),
    );
    return {
      kind: "preview",
      projectId,
      path,
      ...(projectName ? { projectName } : {}),
      ...range,
    };
  }
  if (kind === "session") {
    const sessionId = cleanParam(params.get("sessionId"), MAX_PROJECT_ID_BYTES);
    if (!sessionId) return null;
    const projectId = cleanParam(params.get("projectId"), MAX_PROJECT_ID_BYTES) ?? undefined;
    const title = cleanParam(params.get("title"), MAX_SESSION_TITLE_BYTES) ?? undefined;
    return {
      kind: "session",
      sessionId,
      ...(projectId ? { projectId } : {}),
      ...(title ? { title } : {}),
    };
  }
  if (kind === "inspector") {
    const projectId = cleanParam(params.get("projectId"), MAX_PROJECT_ID_BYTES);
    if (!projectId) return null;
    const rawTab = params.get("tab")?.trim() ?? "";
    if (rawTab && !isValidInspectorTab(rawTab)) return null;
    const projectName = cleanParam(params.get("projectName"), MAX_PROJECT_NAME_BYTES) ?? undefined;
    return {
      kind: "inspector",
      projectId,
      ...(projectName ? { projectName } : {}),
      ...(rawTab && isValidInspectorTab(rawTab) ? { tab: rawTab } : {}),
    };
  }
  return null;
}

export function buildDetachedWindowUrl(
  target: DetachedWindowTarget,
  baseHref: string = typeof window !== "undefined" ? window.location.href : "http://localhost/",
): string {
  const url = new URL(baseHref);
  url.search = "";
  url.hash = "";
  url.searchParams.set("window", target.kind);
  if (target.kind === "settings") {
    const tab = target.tab?.trim();
    if (tab && isValidSettingsTab(tab)) {
      url.searchParams.set("tab", tab);
    }
  } else if (target.kind === "admin") {
    const tab = target.tab?.trim();
    if (tab && isValidAdminTab(tab)) {
      url.searchParams.set("tab", tab);
    }
  } else if (target.kind === "memory") {
    url.searchParams.set("projectId", target.projectId.trim());
    if (target.projectName) {
      const safeName = truncateUtf8(target.projectName, MAX_PROJECT_NAME_BYTES);
      if (safeName && !CONTROL_CHAR_RE.test(safeName)) {
        url.searchParams.set("projectName", safeName);
      }
    }
  } else if (target.kind === "session") {
    url.searchParams.set("sessionId", target.sessionId.trim());
    if (target.projectId?.trim()) {
      url.searchParams.set("projectId", target.projectId.trim());
    }
    if (target.title) {
      const safeTitle = truncateUtf8(target.title, MAX_SESSION_TITLE_BYTES);
      if (safeTitle && !CONTROL_CHAR_RE.test(safeTitle)) {
        url.searchParams.set("title", safeTitle);
      }
    }
  } else if (target.kind === "inspector") {
    url.searchParams.set("projectId", target.projectId.trim());
    if (target.projectName) {
      const safeName = truncateUtf8(target.projectName, MAX_PROJECT_NAME_BYTES);
      if (safeName && !CONTROL_CHAR_RE.test(safeName)) {
        url.searchParams.set("projectName", safeName);
      }
    }
    if (target.tab && isValidInspectorTab(target.tab)) {
      url.searchParams.set("tab", target.tab);
    }
  } else {
    url.searchParams.set("projectId", target.projectId.trim());
    url.searchParams.set("path", target.path.trim());
    if (target.projectName) {
      const safeName = truncateUtf8(target.projectName, MAX_PROJECT_NAME_BYTES);
      if (safeName && !CONTROL_CHAR_RE.test(safeName)) {
        url.searchParams.set("projectName", safeName);
      }
    }
    const range = normalizeLineRange(target.line, target.endLine);
    if (range.line !== undefined) {
      url.searchParams.set("line", String(range.line));
      if (range.endLine !== undefined) {
        url.searchParams.set("endLine", String(range.endLine));
      }
    }
  }
  return url.toString();
}

/** Logical deduplication key normalized with `.trim()` to match the native Tauri window manager byte-for-byte. */
export function detachedWindowKey(target: DetachedWindowTarget): string {
  if (target.kind === "settings") return "settings";
  if (target.kind === "admin") return "admin";
  if (target.kind === "memory") return `memory:${target.projectId.trim()}`;
  if (target.kind === "session") return `session:${target.sessionId.trim()}`;
  if (target.kind === "inspector") return `inspector:${target.projectId.trim()}`;
  return `preview:${target.projectId.trim()}:${target.path.trim()}`;
}

export function windowNameForTarget(target: DetachedWindowTarget): string {
  const key = detachedWindowKey(target);
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `clinavat_${target.kind}_${(hash >>> 0).toString(16)}`;
}
