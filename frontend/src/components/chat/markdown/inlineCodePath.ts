import { MAX_PREVIEW_PATH_BYTES, utf8ByteLength } from "../../../windows/types";
import {
  CONTROL_CHAR_RE,
  DANGEROUS_SCHEME_RE,
  EXTERNAL_SCHEME_RE,
  FILE_SCHEME_RE,
  WINDOWS_DRIVE_RE,
  extractLineAnchor,
  resolveLinkTarget,
  type ProjectPathContext,
  type ResolvedProjectPath,
} from "./pathResolve";

const INLINE_REJECT_CHARS_RE = /[`|&;<>*?{}()"'=!,^]/;
const SCOPED_PACKAGE_RE = /^@[a-z0-9_-]+\/[a-z0-9._-]+(?:@[\w.-]+)?$/i;
const VERSION_RE = /^[v^~]?\d+(?:\.\d+)+(?:-[\w.-]+)?$/i;
const NUMERIC_RATIO_RE = /^\d+(?:\/\d+)+$/;
const MIME_TYPE_RE = /^(?:application|text|image|audio|video|font|multipart)\/[a-z0-9.+-]+$/i;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const NON_PATH_PAIRS = new Set([
  "true/false", "false/true", "yes/no", "no/yes", "on/off", "off/on",
  "and/or", "n/a", "i/o", "ci/cd", "ui/ux", "http/https", "https/http",
  "read/write", "dark/light", "light/dark", "c/c++", "tcp/ip", "utf-8",
]);

const KNOWN_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "json5",
  "md", "mdx", "markdown", "txt", "rst", "adoc",
  "css", "scss", "sass", "less", "styl", "html", "htm", "xml", "svg", "xhtml",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties", "lock",
  "rs", "go", "py", "pyi", "rb", "php", "java", "kt", "kts", "swift", "scala", "clj",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "fs", "vb",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd",
  "sql", "graphql", "gql", "proto", "prisma", "thrift", "avsc",
  "vue", "svelte", "astro", "lua", "zig", "nim", "ex", "exs", "erl", "dart", "r",
  "tf", "tfvars", "hcl", "nix", "dockerfile", "cmake", "mk", "gradle",
  "csv", "tsv", "ipynb", "pdf", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico",
  "docx", "xlsx", "pptx", "log", "patch", "diff",
]);

const KNOWN_FILENAMES = new Set([
  "dockerfile", "makefile", "gnumakefile", "cmakelists.txt", "procfile", "justfile",
  "vagrantfile", "gemfile", "rakefile", "brewfile", "podfile", "fastfile",
  "license", "readme", "changelog", "contributing", "authors", "notice",
  ".env", ".env.example", ".env.local", ".gitignore", ".gitattributes", ".gitmodules",
  ".dockerignore", ".editorconfig", ".npmrc", ".nvmrc", ".prettierrc", ".eslintrc",
  ".browserslistrc", "cargo.toml", "cargo.lock", "go.mod", "go.sum",
  "package.json", "tsconfig.json",
]);

function hasKnownFileSignal(basePath: string, hasAnchor: boolean): boolean {
  const unified = basePath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!unified || unified === "." || unified === "..") return false;
  if (NON_PATH_PAIRS.has(unified.toLowerCase())) return false;
  if (unified.includes("/")) return true;
  const leaf = unified.toLowerCase();
  if (KNOWN_FILENAMES.has(leaf)) return true;
  const dot = leaf.lastIndexOf(".");
  if (dot > 0 && dot < leaf.length - 1) {
    const ext = leaf.slice(dot + 1);
    if (KNOWN_EXTENSIONS.has(ext)) return true;
    // Allow `foo.bar:42` when an explicit line anchor is present and the base is not an IP/version.
    if (hasAnchor && !IPV4_RE.test(leaf) && !VERSION_RE.test(leaf) && /^[a-z][a-z\d]{0,9}$/i.test(ext)) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly identifies whether an inline `<code>` snippet looks like a project file or directory reference.
 * Candidates still require backend `stat` confirmation before turning clickable, guaranteeing zero false links.
 */
export function extractInlineCodePathCandidate(
  rawText: string,
  context: ProjectPathContext,
): ResolvedProjectPath | null {
  if (!context.project) return null;
  const trimmed = rawText.trim();
  if (trimmed.length < 2 || utf8ByteLength(trimmed) > MAX_PREVIEW_PATH_BYTES) return null;
  if (CONTROL_CHAR_RE.test(trimmed)) return null;

  const isFileUrl = FILE_SCHEME_RE.test(trimmed);
  const looksAbsolute =
    isFileUrl ||
    trimmed.startsWith("/") ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\");

  // Reject whitespace unless it is a `file://` URL or absolute path (which may contain spaces in directory names).
  if (/\s/.test(trimmed) && !looksAbsolute) return null;
  if (/^[-#$%]/.test(trimmed)) return null;
  if (!isFileUrl && INLINE_REJECT_CHARS_RE.test(trimmed)) return null;
  if (EXTERNAL_SCHEME_RE.test(trimmed) || DANGEROUS_SCHEME_RE.test(trimmed)) return null;
  if (!isFileUrl && !WINDOWS_DRIVE_RE.test(trimmed) && /^(?:ws|wss|ftp|sftp|ssh|git|npm|node):/i.test(trimmed)) {
    return null;
  }
  if (SCOPED_PACKAGE_RE.test(trimmed)) return null;
  if (VERSION_RE.test(trimmed) || NUMERIC_RATIO_RE.test(trimmed) || MIME_TYPE_RE.test(trimmed)) return null;

  const { body, hasAnchor } = extractLineAnchor(trimmed, false);
  if (!body || body.includes("#") || body.includes("?")) return null;
  if (/^\d+$/.test(body) || /^localhost$/i.test(body) || IPV4_RE.test(body)) return null;

  if (!looksAbsolute && !hasKnownFileSignal(body, hasAnchor)) {
    return null;
  }

  const resolved = resolveLinkTarget(trimmed, context);
  if (resolved.kind !== "project-path" || !resolved.path) {
    return null;
  }
  return resolved;
}

/**
 * Custom `urlTransform` for chat Markdown: allows safe external protocols, `file://`, Windows drive paths,
 * and relative paths with `:line` suffixes while blocking `javascript:`, `vbscript:`, `data:`, and unknown schemes.
 */
export function chatMarkdownUrlTransform(url: string, key?: string): string {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return "";
  const compact = trimmed.replace(/[\s\p{Cc}]+/gu, "");
  if (DANGEROUS_SCHEME_RE.test(compact)) return "";

  // Non-link attributes (such as `img[src]`) only allow standard web URLs or relative paths.
  if (key && key !== "href") {
    if (
      /^(?:https?:)?\/\//i.test(trimmed) ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("./") ||
      trimmed.startsWith("../")
    ) {
      return trimmed;
    }
    const colon = trimmed.indexOf(":");
    const slash = trimmed.indexOf("/");
    const query = trimmed.indexOf("?");
    const hash = trimmed.indexOf("#");
    const firstDelim = [slash, query, hash].filter((i) => i !== -1).reduce((min, i) => Math.min(min, i), Infinity);
    return colon === -1 || colon > firstDelim ? trimmed : "";
  }

  if (EXTERNAL_SCHEME_RE.test(trimmed) || FILE_SCHEME_RE.test(trimmed) || WINDOWS_DRIVE_RE.test(trimmed)) {
    return trimmed;
  }

  const colon = trimmed.indexOf(":");
  const slash = trimmed.indexOf("/");
  const backslash = trimmed.indexOf("\\");
  const query = trimmed.indexOf("?");
  const hash = trimmed.indexOf("#");
  const firstDelim = [slash, backslash, query, hash]
    .filter((index) => index !== -1)
    .reduce((min, index) => Math.min(min, index), Infinity);

  if (colon === -1 || colon > firstDelim) {
    return trimmed;
  }

  // Allow relative filename references carrying `:line`, `:line:col`, or `:line-endLine` before any slash.
  if (/^[^:/\\?#]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:[?#].*)?$/.test(trimmed)) {
    return trimmed;
  }

  return "";
}
