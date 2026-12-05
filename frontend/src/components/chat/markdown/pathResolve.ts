import type { DevHost, Project, Session } from "../../../types";
import { MAX_PREVIEW_PATH_BYTES, normalizeLineRange, utf8ByteLength } from "../../../windows/types";

export interface ProjectPathContext {
  project?: Pick<Project, "local_path" | "remote_path" | "vm_path" | "parent_project_id">;
  session?: Pick<Session, "agent_directory">;
  host?: { device?: Pick<NonNullable<DevHost["device"]>, "platform" | "homedir"> | null };
}

export interface ResolvedProjectPath {
  kind: "project-path";
  path: string;
  fallbackPath?: string;
  line?: number;
  endLine?: number;
  isRoot?: boolean;
  trailingSlash?: boolean;
}

export type LinkClassification =
  | { kind: "external"; href: string }
  | { kind: "hash"; href: string }
  | ResolvedProjectPath
  | { kind: "outside"; raw: string; reason: string }
  | { kind: "blocked"; raw: string };

export const CONTROL_CHAR_RE = /\p{Cc}/u;
export const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data|blob):/i;
export const EXTERNAL_SCHEME_RE = /^(?:https?|mailto|tel):/i;
export const FILE_SCHEME_RE = /^file:/i;
const GENERIC_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;
export const WINDOWS_DRIVE_RE = /^([A-Za-z]):[\\/](.*)$/;
const MSYS_DRIVE_RE = /^\/([A-Za-z])(?:\/(.*))?$/;
const INVISIBLE_CHARS_RE = /[\u200b-\u200f\u202a-\u202e\u2060\u206a-\u206f\ufeff]/g;
const PROTECTED_BIN_SHORT_RE = /^\.?bin~\d+(?:\..*)?$/i;
const WORKTREE_PREFIX_RE = /^\.clinavat\/worktrees\/[^/]+\/(.+)$/;

const HASH_LINE_RE = /^#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const COLON_LINE_COL_RANGE_RE = /:(\d+):(\d+)(?:-(\d+)(?::\d+)?)?$/;
const COLON_LINE_RANGE_RE = /:(\d+)-(\d+)$/;
const COLON_LINE_SINGLE_RE = /:(\d+)$/;

const OUTSIDE_REASON = "项目外路径，无法在工作区打开";

function isForbiddenSegment(segment: string): boolean {
  const cleaned = segment.replace(INVISIBLE_CHARS_RE, "");
  const base = cleaned.split(":")[0] ?? cleaned;
  const lower = base.toLowerCase();
  if (lower === ".bin") return true;
  const stripped = lower.replace(/[. ]+$/, "");
  if (stripped === ".bin") return true;
  return PROTECTED_BIN_SHORT_RE.test(base);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value
      .split("/")
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join("/");
  }
}

function parseLineNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num >= 1 ? num : undefined;
}

export function extractLineAnchor(
  raw: string,
  stripArbitraryHashAndQuery: boolean,
): { body: string; line?: number; endLine?: number; hasAnchor: boolean } {
  let working = raw;
  let line: number | undefined;
  let endLine: number | undefined;
  let hasAnchor = false;

  const hashIndex = working.indexOf("#");
  if (hashIndex !== -1) {
    const fragment = working.slice(hashIndex);
    const match = HASH_LINE_RE.exec(fragment);
    if (match) {
      const range = normalizeLineRange(parseLineNumber(match[1]), parseLineNumber(match[2]));
      line = range.line;
      endLine = range.endLine;
      hasAnchor = line !== undefined;
      working = working.slice(0, hashIndex);
    } else if (stripArbitraryHashAndQuery) {
      working = working.slice(0, hashIndex);
    }
  }

  if (stripArbitraryHashAndQuery) {
    const queryIndex = working.indexOf("?");
    if (queryIndex !== -1) {
      working = working.slice(0, queryIndex);
    }
  }

  if (line === undefined) {
    // Only strip trailing `:line` when the prefix is not a bare Windows drive letter like `C:`.
    const tryColon = (regex: RegExp, endGroup: number) => {
      const match = regex.exec(working);
      if (!match) return false;
      const prefix = working.slice(0, match.index);
      if (!prefix || /^[A-Za-z]$/.test(prefix)) return false;
      const range = normalizeLineRange(parseLineNumber(match[1]), endGroup ? parseLineNumber(match[endGroup]) : undefined);
      if (range.line === undefined) return false;
      working = prefix;
      line = range.line;
      endLine = range.endLine;
      hasAnchor = true;
      return true;
    };
    if (!tryColon(COLON_LINE_COL_RANGE_RE, 3)) {
      if (!tryColon(COLON_LINE_RANGE_RE, 2)) {
        tryColon(COLON_LINE_SINGLE_RE, 0);
      }
    }
  }

  return { body: working, line, endLine, hasAnchor };
}

interface ParsedAbsolutePath {
  style: "windows" | "posix";
  drive?: string;
  segments: string[];
  trailingSlash: boolean;
}

function parseAbsolutePath(rawPath: string): ParsedAbsolutePath | null {
  const unified = rawPath.replace(/\\/g, "/");
  const trailingSlash = unified.length > 1 && unified.endsWith("/");
  const driveMatch = WINDOWS_DRIVE_RE.exec(unified);
  if (driveMatch) {
    const drive = driveMatch[1]!.toLowerCase();
    const stack: string[] = [];
    for (const segment of driveMatch[2]!.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (stack.length > 0) stack.pop();
      } else {
        stack.push(segment);
      }
    }
    return { style: "windows", drive, segments: stack, trailingSlash };
  }

  if (unified.startsWith("/") && !unified.startsWith("//")) {
    const stack: string[] = [];
    for (const segment of unified.slice(1).split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (stack.length > 0) stack.pop();
      } else {
        stack.push(segment);
      }
    }
    return { style: "posix", segments: stack, trailingSlash };
  }

  return null;
}

function asWindowsComparable(parsed: ParsedAbsolutePath): { drive: string; segments: string[] } | null {
  if (parsed.style === "windows" && parsed.drive) {
    return { drive: parsed.drive, segments: parsed.segments };
  }
  if (parsed.style === "posix" && parsed.segments.length >= 1) {
    const rebuilt = `/${parsed.segments.join("/")}`;
    const msys = MSYS_DRIVE_RE.exec(rebuilt);
    if (msys) {
      return { drive: msys[1]!.toLowerCase(), segments: parsed.segments.slice(1) };
    }
  }
  return null;
}

function matchAbsoluteAgainstRoot(
  candidate: ParsedAbsolutePath,
  root: ParsedAbsolutePath,
  caseInsensitive: boolean,
): string[] | null {
  if (root.style === "windows" || candidate.style === "windows") {
    const winRoot = asWindowsComparable(root);
    const winCand = asWindowsComparable(candidate);
    if (!winRoot || !winCand || winRoot.drive !== winCand.drive) return null;
    if (winCand.segments.length < winRoot.segments.length) return null;
    for (let i = 0; i < winRoot.segments.length; i++) {
      if (winRoot.segments[i]!.toLowerCase() !== winCand.segments[i]!.toLowerCase()) return null;
    }
    return winCand.segments.slice(winRoot.segments.length);
  }

  if (candidate.segments.length < root.segments.length) return null;
  for (let i = 0; i < root.segments.length; i++) {
    const a = root.segments[i]!;
    const b = candidate.segments[i]!;
    if (caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) return null;
  }
  return candidate.segments.slice(root.segments.length);
}

function expandTildePath(pathValue: string, homedir?: string): string | null {
  if (!pathValue.startsWith("~/") && !pathValue.startsWith("~\\")) return null;
  if (!homedir) return null;
  const cleanHome = homedir.replace(/[\\/]+$/, "");
  const tail = pathValue.slice(2);
  return cleanHome ? `${cleanHome}/${tail}` : null;
}

function collectProjectRoots(context: ProjectPathContext): { roots: ParsedAbsolutePath[]; caseInsensitive: boolean } {
  const { project, host } = context;
  const rawRoots = [project?.local_path, project?.remote_path, project?.vm_path].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  const parsed: ParsedAbsolutePath[] = [];
  let hasWindowsRoot = host?.device?.platform === "windows";
  for (const raw of rawRoots) {
    const expanded = expandTildePath(raw.trim(), host?.device?.homedir) ?? raw.trim();
    const item = parseAbsolutePath(expanded);
    if (!item || item.segments.length === 0) continue;
    if (item.style === "windows") hasWindowsRoot = true;
    parsed.push(item);
  }
  parsed.sort((a, b) => b.segments.length - a.segments.length);
  return { roots: parsed, caseInsensitive: hasWindowsRoot };
}

function normalizeRelativeSegments(baseSegments: string[], relativeInput: string): string[] | null {
  const stack = [...baseSegments];
  for (const segment of relativeInput.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return stack;
}

function finalizeProjectSegments(
  segments: string[],
  options: {
    fallbackSegments?: string[] | null;
    line?: number;
    endLine?: number;
    trailingSlash?: boolean;
    allowWorktreeUnwrap?: boolean;
  },
): LinkClassification {
  if (segments.some((segment) => CONTROL_CHAR_RE.test(segment) || isForbiddenSegment(segment))) {
    return { kind: "blocked", raw: segments.join("/") };
  }
  let primary = segments.join("/");
  let fallback =
    options.fallbackSegments &&
    !options.fallbackSegments.some((segment) => CONTROL_CHAR_RE.test(segment) || isForbiddenSegment(segment))
      ? options.fallbackSegments.join("/")
      : undefined;

  if (options.allowWorktreeUnwrap) {
    const worktreeMatch = WORKTREE_PREFIX_RE.exec(primary);
    if (worktreeMatch) {
      const unwrapped = worktreeMatch[1]!;
      fallback = primary;
      primary = unwrapped;
    }
  }

  if (primary && utf8ByteLength(primary) > MAX_PREVIEW_PATH_BYTES) {
    return { kind: "blocked", raw: primary };
  }
  if (fallback && (fallback === primary || utf8ByteLength(fallback) > MAX_PREVIEW_PATH_BYTES)) {
    fallback = undefined;
  }

  return {
    kind: "project-path",
    path: primary,
    ...(fallback ? { fallbackPath: fallback } : {}),
    ...(options.line !== undefined ? { line: options.line } : {}),
    ...(options.endLine !== undefined ? { endLine: options.endLine } : {}),
    ...(primary === "" ? { isRoot: true } : {}),
    ...(options.trailingSlash ? { trailingSlash: true } : {}),
  };
}

function parseFileUrlToAbsolute(raw: string): string | null {
  if (!/^file:\/\//i.test(raw)) return null;
  let rest = raw.slice(7);
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice(9);
  }
  const decoded = safeDecode(rest);
  if (CONTROL_CHAR_RE.test(decoded)) return null;
  // Handle `file:///C:/...` and `file://C:/...`
  const winDrive = /^\/?([A-Za-z]:[\\/].*)$/.exec(decoded);
  if (winDrive) return winDrive[1]!;
  // POSIX `file:///abs/path` starts with `/` after stripping `file://`
  if (decoded.startsWith("/") && !decoded.startsWith("//")) return decoded;
  // Remote/UNC host `file://host/share/...` is outside the workspace
  return null;
}

function resolveAbsoluteAgainstProject(
  absPath: string,
  rawHref: string,
  context: ProjectPathContext,
  line?: number,
  endLine?: number,
  allowWorktreeUnwrap?: boolean,
): LinkClassification {
  if (!context.project) {
    return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
  }
  const parsed = parseAbsolutePath(absPath);
  if (!parsed) {
    return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
  }
  const { roots, caseInsensitive } = collectProjectRoots(context);
  for (const root of roots) {
    const rel = matchAbsoluteAgainstRoot(parsed, root, caseInsensitive);
    if (rel) {
      return finalizeProjectSegments(rel, {
        line,
        endLine,
        trailingSlash: parsed.trailingSlash,
        allowWorktreeUnwrap,
      });
    }
  }
  return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
}

export function resolveLinkTarget(rawHref: string, context: ProjectPathContext): LinkClassification {
  const trimmed = rawHref.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return { kind: "blocked", raw: rawHref };

  const compactScheme = trimmed.replace(/[\s\p{Cc}]+/gu, "");
  if (DANGEROUS_SCHEME_RE.test(compactScheme)) return { kind: "blocked", raw: rawHref };
  if (trimmed.startsWith("#")) return { kind: "hash", href: trimmed };
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return { kind: "external", href: trimmed };

  const { body, line, endLine } = extractLineAnchor(trimmed, true);
  if (!body) return { kind: "blocked", raw: rawHref };

  const { project, session, host } = context;
  const allowWorktreeUnwrap = !!project && !project.parent_project_id;

  // 1. `file://` URLs
  if (FILE_SCHEME_RE.test(body)) {
    const absPath = parseFileUrlToAbsolute(body);
    if (!absPath) return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
    return resolveAbsoluteAgainstProject(absPath, rawHref, context, line, endLine, allowWorktreeUnwrap);
  }

  const decoded = safeDecode(body);
  if (CONTROL_CHAR_RE.test(decoded)) return { kind: "blocked", raw: rawHref };

  // 2. Reject unknown URL schemes (except Windows drive letters like `C:\...`)
  if (!WINDOWS_DRIVE_RE.test(decoded) && GENERIC_SCHEME_RE.test(decoded)) {
    return { kind: "blocked", raw: rawHref };
  }

  // 3. `~/` home-relative paths
  if (decoded.startsWith("~/") || decoded.startsWith("~\\")) {
    const expanded = expandTildePath(decoded, host?.device?.homedir);
    if (expanded) {
      const matched = resolveAbsoluteAgainstProject(expanded, rawHref, context, line, endLine, allowWorktreeUnwrap);
      if (matched.kind !== "outside") return matched;
    }
    // Also support SSH projects whose `remote_path` itself is stored with `~/...`
    if (project?.remote_path?.startsWith("~/")) {
      const normRoot = project.remote_path.replace(/\\/g, "/").replace(/\/+$/, "");
      const normCand = decoded.replace(/\\/g, "/");
      if (normCand === normRoot || normCand.startsWith(`${normRoot}/`)) {
        const suffix = normCand.slice(normRoot.length).replace(/^\/+/, "");
        const rel = normalizeRelativeSegments([], suffix);
        if (rel) {
          return finalizeProjectSegments(rel, { line, endLine, trailingSlash: normCand.endsWith("/"), allowWorktreeUnwrap });
        }
      }
    }
    return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
  }

  // 4. Absolute paths (POSIX `/...` or Windows `C:\...` / `C:/...`)
  if (parseAbsolutePath(decoded)) {
    return resolveAbsoluteAgainstProject(decoded, rawHref, context, line, endLine, allowWorktreeUnwrap);
  }

  // UNC or protocol-relative paths (`//server/share`) are outside workspace
  if (decoded.startsWith("//") || decoded.startsWith("\\\\")) {
    return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
  }

  // 5. Relative paths
  if (!project) return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
  const unifiedRel = decoded.replace(/\\/g, "/");
  const trailingSlash = unifiedRel.endsWith("/");
  const agentDirSegments = session?.agent_directory
    ? normalizeRelativeSegments([], session.agent_directory.replace(/\\/g, "/"))
    : null;
  const fromRoot = normalizeRelativeSegments([], unifiedRel);

  if (agentDirSegments && agentDirSegments.length > 0) {
    const fromAgent = normalizeRelativeSegments(agentDirSegments, unifiedRel);
    const agentPrefix = agentDirSegments.join("/");
    const rootPath = fromRoot?.join("/");
    const alreadyPrefixed = !!rootPath && (rootPath === agentPrefix || rootPath.startsWith(`${agentPrefix}/`));
    const primary = alreadyPrefixed ? fromRoot : (fromAgent ?? fromRoot);
    const fallback = alreadyPrefixed ? fromAgent : (fromAgent ? fromRoot : undefined);
    if (!primary) return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
    return finalizeProjectSegments(primary, { fallbackSegments: fallback, line, endLine, trailingSlash, allowWorktreeUnwrap });
  }

  if (!fromRoot) return { kind: "outside", raw: rawHref, reason: OUTSIDE_REASON };
  return finalizeProjectSegments(fromRoot, { line, endLine, trailingSlash, allowWorktreeUnwrap });
}
