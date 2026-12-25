/**
 * Generates the self-contained ESM Pi extension loaded inside the user's workspace container.
 * Pi is started with `--no-builtin-tools --no-extensions --no-mcp`, so this extension is the sole
 * authority for every tool call: file tools are strictly confined to the project root, shell commands
 * are routed exclusively through Clinavat's verified wrapper (never raw container bash in LXD mode),
 * and approvals / questions / Hub orchestration / client-direct tools travel over Pi's RPC UI channel.
 */
export function buildPiExtensionSource(): string {
  return `import { spawn } from "node:child_process";
import { constants as fsConstants, readFileSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const FORBIDDEN_SEGMENTS = new Set([".bin", ".claude", ".codex", ".git", ".pi"]);
const MAX_READ_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 128 * 1024;

const configPath = process.env.CLINAVAT_PI_CONFIG;
if (!configPath) throw new Error("CLINAVAT_PI_CONFIG is missing");
const cfg = JSON.parse(readFileSync(configPath, "utf8"));

let superReadCount = 0;

function cleanChildEnv() {
  const env = { ...process.env };
  delete env.CLINAVAT_PI_API_KEY;
  delete env.CLINAVAT_PI_CONFIG;
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLINAVAT_PI_HDR_")) delete env[key];
  }
  return env;
}

async function resolveSafePath(requested, { write = false, allowMissing = false } = {}) {
  if (typeof requested !== "string" || !requested.trim()) throw new Error("文件路径不能为空");
  if (requested.includes("\\0")) throw new Error("路径包含非法字符");
  const root = await realpath(write ? cfg.allowedWriteRoot : cfg.projectRoot);
  const baseCwd = cfg.cwd || cfg.projectRoot;
  const candidate = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(baseCwd, requested);
  const relative = path.relative(root, candidate);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error(write
      ? "只能修改允许工作目录内的文件：" + cfg.allowedWriteRoot
      : "只能访问当前项目目录内的文件");
  }
  const parts = relative ? relative.split(path.sep) : [];
  if (parts.some((part) => FORBIDDEN_SEGMENTS.has(part))) {
    throw new Error("不能访问工作区运行配置或 Git 内部目录");
  }
  let ancestor = candidate;
  while (true) {
    try {
      const actual = await realpath(ancestor);
      const realRel = path.relative(root, actual);
      if (realRel === ".." || realRel.startsWith(".." + path.sep) || path.isAbsolute(realRel)) {
        throw new Error("符号链接不能指向允许目录以外");
      }
      const realParts = realRel ? realRel.split(path.sep) : [];
      if (realParts.some((part) => FORBIDDEN_SEGMENTS.has(part))) {
        throw new Error("符号链接不能指向工作区运行配置或 Git 内部目录");
      }
      return candidate;
    } catch (error) {
      if (!allowMissing || error?.code !== "ENOENT") throw error;
      const linkInfo = await lstat(ancestor).catch(() => undefined);
      if (linkInfo?.isSymbolicLink()) throw new Error("不能写入悬空符号链接");
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}

async function requestApproval(ctx, tool, input, signal) {
  if (cfg.permissionMode === "full-access" && !cfg.planMode) return true;
  if (cfg.permissionMode === "yolo" && !cfg.planMode) return true;
  if (cfg.permissionMode === "accept-edits" && !cfg.planMode && (tool === "Edit" || tool === "Write")) return true;
  if (!ctx.hasUI) return false;
  return await ctx.ui.confirm("CLINAVAT_APPROVAL:" + JSON.stringify({ tool, input }), "", { signal });
}

function checkSuperReadBudget() {
  if (!cfg.superAgent) return;
  if (!cfg.nativeReadsEnabled) {
    throw new Error("Super Agent 当前读取档位不允许直接读取源码，请委派 explorer 子智能体或使用 inspect 工具。");
  }
  if (superReadCount >= (cfg.superNativeReadLimit || 12)) {
    throw new Error("Super Agent 直接读取次数已达上限，请委派 explorer 子智能体继续检查。");
  }
  superReadCount += 1;
}

function truncateText(text, limit = MAX_OUTPUT_BYTES) {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  return Buffer.from(text, "utf8").subarray(0, limit).toString("utf8") + "\\n\\n[输出已截断]";
}

function runSubprocess(binary, args, cwd, signal, timeoutSec, onUpdate) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      env: cleanChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let truncated = false;
    let timedOut = false;
    const append = (chunk) => {
      const piece = chunk.toString("utf8");
      if (output.length + piece.length > MAX_OUTPUT_BYTES) {
        output += piece.slice(0, Math.max(0, MAX_OUTPUT_BYTES - output.length));
        truncated = true;
      } else {
        output += piece;
      }
      onUpdate?.({ content: [{ type: "text", text: output }], details: { truncated } });
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = timeoutSec > 0
      ? setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutSec * 1000)
      : undefined;
    const onAbort = () => { child.kill("SIGTERM"); };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(new Error("命令已中断"));
      else if (timedOut) resolve({ exitCode: 124, output: output + "\\n[命令执行超时]", truncated });
      else resolve({ exitCode: code ?? 1, output, truncated });
    });
  });
}

async function listEntries(dir, maxEntries = 200) {
  const entries = await readdir(dir, { withFileTypes: true });
  const lines = [];
  for (const entry of entries) {
    if (FORBIDDEN_SEGMENTS.has(entry.name)) continue;
    lines.push(entry.isDirectory() ? entry.name + "/" : entry.name);
    if (lines.length >= maxEntries) {
      lines.push("... (truncated)");
      break;
    }
  }
  return lines.sort().join("\\n");
}

function globToRegex(pattern) {
  let escaped = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      escaped += ".*";
      i++;
      if (pattern[i + 1] === "/") i++;
    } else if (ch === "*") {
      escaped += "[^/]*";
    } else if (ch === "?") {
      escaped += "[^/]";
    } else if ("\\\\^$+?.()|[]{}".includes(ch)) {
      escaped += "\\\\" + ch;
    } else {
      escaped += ch;
    }
  }
  return new RegExp("^" + escaped + "$");
}

async function findFiles(rootDir, baseDir, pattern, maxResults = 200) {
  const regex = globToRegex(pattern.replace(/^\\.\\//, ""));
  const matches = [];
  const walk = async (current) => {
    if (matches.length >= maxResults) return;
    let items;
    try { items = await readdir(current, { withFileTypes: true }); }
    catch { return; }
    for (const item of items) {
      if (matches.length >= maxResults) break;
      if (FORBIDDEN_SEGMENTS.has(item.name) || item.name === "node_modules") continue;
      if (item.isSymbolicLink()) continue;
      const full = path.join(current, item.name);
      const rel = path.relative(baseDir, full).split(path.sep).join("/");
      if (regex.test(rel) || regex.test(item.name)) {
        matches.push(path.relative(rootDir, full).split(path.sep).join("/"));
      }
      if (item.isDirectory()) await walk(full);
    }
  };
  await walk(baseDir);
  return matches;
}

export default function clinavatPiExtension(pi) {
  const allowedTools = new Set();

  pi.on("before_agent_start", async (event) => {
    const parts = [];
    if (cfg.userSystemPrompt && cfg.userSystemPromptMode === "replace") {
      parts.push(cfg.userSystemPrompt);
    } else {
      if (event.systemPrompt) parts.push(event.systemPrompt);
      if (cfg.userSystemPrompt) parts.push(cfg.userSystemPrompt);
    }
    if (cfg.systemAppend) parts.push(cfg.systemAppend);
    if (cfg.planMode) {
      parts.push("## Plan Mode\\nYou are currently in Plan mode. Inspect the codebase and present a clear, actionable plan in your final response without modifying files.");
    }
    return { systemPrompt: parts.filter(Boolean).join("\\n\\n") };
  });

  if (!cfg.clientDirect) {
    if (cfg.nativeReadsEnabled) {
      allowedTools.add("read");
      pi.registerTool({
        name: "read",
        label: "Read",
        description: "Read the contents of a text file in the project (with optional 1-indexed offset and limit).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path relative to working directory or absolute within project." },
            offset: { type: "number", description: "1-indexed starting line number." },
            limit: { type: "number", description: "Maximum number of lines to read." },
          },
          required: ["path"],
        },
        async execute(_id, params) {
          checkSuperReadBudget();
          const target = await resolveSafePath(params.path, { write: false });
          await access(target, fsConstants.R_OK);
          const info = await stat(target);
          if (!info.isFile()) throw new Error("目标不是普通文件");
          const content = await readFile(target, "utf8");
          const allLines = content.split("\\n");
          const start = params.offset ? Math.max(0, Math.floor(params.offset) - 1) : 0;
          const end = params.limit ? start + Math.max(1, Math.floor(params.limit)) : Math.min(allLines.length, start + 2000);
          const slice = allLines.slice(start, end);
          const numbered = slice.map((line, idx) => \`\${start + idx + 1}: \${line}\`).join("\\n");
          return { content: [{ type: "text", text: truncateText(numbered, MAX_READ_BYTES) }] };
        },
      });

      allowedTools.add("ls");
      pi.registerTool({
        name: "ls",
        label: "LS",
        description: "List directory contents within the project.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory path (defaults to current working directory)." },
          },
        },
        async execute(_id, params) {
          checkSuperReadBudget();
          const target = await resolveSafePath(params.path || ".", { write: false });
          const text = await listEntries(target);
          return { content: [{ type: "text", text: text || "(empty directory)" }] };
        },
      });

      allowedTools.add("find");
      pi.registerTool({
        name: "find",
        label: "Glob",
        description: "Find files matching a glob pattern within the project.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern, e.g. '**/*.ts' or 'src/*.tsx'." },
            path: { type: "string", description: "Base directory within the project." },
          },
          required: ["pattern"],
        },
        async execute(_id, params) {
          checkSuperReadBudget();
          const base = await resolveSafePath(params.path || ".", { write: false });
          const matches = await findFiles(cfg.projectRoot, base, String(params.pattern || "*"));
          return { content: [{ type: "text", text: matches.length ? matches.join("\\n") : "No matching files found." }] };
        },
      });

      allowedTools.add("grep");
      pi.registerTool({
        name: "grep",
        label: "Grep",
        description: "Search file contents using ripgrep within the project.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Regex or text pattern to search for." },
            path: { type: "string", description: "File or directory to search within the project." },
            glob: { type: "string", description: "Optional glob filter (e.g. '*.ts')." },
            ignoreCase: { type: "boolean", description: "Case-insensitive search." },
          },
          required: ["pattern"],
        },
        async execute(_id, params, signal) {
          checkSuperReadBudget();
          const target = await resolveSafePath(params.path || ".", { write: false });
          const args = ["--line-number", "--no-heading", "--color", "never", "--max-count", "200",
            "--glob", "!.bin/**", "--glob", "!.git/**", "--glob", "!.claude/**", "--glob", "!.codex/**", "--glob", "!.pi/**"];
          if (params.ignoreCase) args.push("-i");
          if (params.glob) args.push("--glob", String(params.glob));
          args.push("--", String(params.pattern), target);
          const result = await runSubprocess("rg", args, cfg.cwd || cfg.projectRoot, signal, 20);
          if (result.exitCode === 1) return { content: [{ type: "text", text: "No matches found." }] };
          if (result.exitCode > 1) throw new Error(result.output || "rg 搜索失败");
          return { content: [{ type: "text", text: truncateText(result.output, MAX_READ_BYTES) }] };
        },
      });
    }

    if (!cfg.readOnly) {
      allowedTools.add("write");
      pi.registerTool({
        name: "write",
        label: "Write",
        description: "Create or overwrite a file within the allowed project directory.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path to the file to write." },
            content: { type: "string", description: "Full content to write to the file." },
          },
          required: ["path", "content"],
        },
        async execute(_id, params, signal, _onUpdate, ctx) {
          const target = await resolveSafePath(params.path, { write: true, allowMissing: true });
          const ok = await requestApproval(ctx, "Write", { file_path: target, content: String(params.content ?? "") }, signal);
          if (!ok) throw new Error("用户拒绝了写入文件操作");
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, String(params.content ?? ""), "utf8");
          return { content: [{ type: "text", text: "Wrote " + target }] };
        },
      });

      allowedTools.add("edit");
      pi.registerTool({
        name: "edit",
        label: "Edit",
        description: "Replace exact text inside an existing file in the allowed project directory.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path to the file to edit." },
            oldText: { type: "string", description: "Exact text to replace (must match uniquely unless replaceAll is true)." },
            newText: { type: "string", description: "Replacement text." },
            replaceAll: { type: "boolean", description: "Replace all occurrences instead of requiring a unique match." },
          },
          required: ["path", "oldText", "newText"],
        },
        async execute(_id, params, signal, _onUpdate, ctx) {
          const target = await resolveSafePath(params.path, { write: true });
          const current = await readFile(target, "utf8");
          const oldText = String(params.oldText ?? "");
          const newText = String(params.newText ?? "");
          if (!oldText) throw new Error("oldText 不能为空");
          const parts = current.split(oldText);
          if (parts.length < 2) throw new Error("未在文件中找到匹配的 oldText");
          if (!params.replaceAll && parts.length > 2) throw new Error("oldText 在文件中匹配了多处，请提供更多上下文或设置 replaceAll=true");
          const ok = await requestApproval(ctx, "Edit", { file_path: target, old_string: oldText, new_string: newText }, signal);
          if (!ok) throw new Error("用户拒绝了编辑文件操作");
          const next = params.replaceAll ? parts.join(newText) : current.replace(oldText, newText);
          await writeFile(target, next, "utf8");
          return { content: [{ type: "text", text: "Edited " + target + " (" + (params.replaceAll ? parts.length - 1 : 1) + " replacement)" }] };
        },
      });
    }

    if (!cfg.superAgent) {
      allowedTools.add("bash");
      pi.registerTool({
        name: "bash",
        label: "Bash",
        description: "Execute a shell command in the project execution environment (routed to development host or host machine).",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command to run." },
            timeout: { type: "number", description: "Optional timeout in seconds (default 120)." },
          },
          required: ["command"],
        },
        async execute(_id, params, signal, onUpdate, ctx) {
          const command = String(params.command ?? "").trim();
          if (!command) throw new Error("命令不能为空");
          if (!cfg.shell && !cfg.allowLocalBash) {
            throw new Error("当前环境未配置命令路由包装器，已禁止在工作区容器内直接执行命令");
          }
          const ok = await requestApproval(ctx, "Bash", { command }, signal);
          if (!ok) throw new Error("用户拒绝了执行命令");
          const timeoutSec = typeof params.timeout === "number" && params.timeout > 0 ? Math.min(params.timeout, 1800) : 120;
          const binary = cfg.shell || "/bin/bash";
          const result = await runSubprocess(binary, ["-c", command], cfg.cwd || cfg.projectRoot, signal, timeoutSec, onUpdate);
          const text = result.output.trimEnd() || "(no output)";
          if (result.exitCode !== 0) {
            throw new Error(\`Command exited with code \${result.exitCode}\\n\${text}\`);
          }
          return { content: [{ type: "text", text }] };
        },
      });
    }
  }

  allowedTools.add("ask_user");
  pi.registerTool({
    name: "ask_user",
    label: "AskUserQuestion",
    description: "Ask the user one or more structured clarification questions with optional choices.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              header: { type: "string", description: "Short header label." },
              question: { type: "string", description: "Question text." },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  required: ["label"],
                },
              },
              multiSelect: { type: "boolean" },
            },
            required: ["question"],
          },
        },
      },
      required: ["questions"],
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("当前运行模式不支持向用户提问");
      const raw = await ctx.ui.input("CLINAVAT_QUESTION:" + JSON.stringify({ questions: params.questions ?? [] }), "", { signal });
      if (!raw) return { content: [{ type: "text", text: "用户未回答该问题，请基于已有信息继续。" }] };
      return { content: [{ type: "text", text: raw }] };
    },
  });

  for (const tool of cfg.hubTools || []) {
    if (!tool?.name || allowedTools.has(tool.name)) continue;
    allowedTools.add(tool.name);
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description || tool.name,
      parameters: tool.inputSchema || { type: "object", properties: {} },
      async execute(_id, params, signal, _onUpdate, ctx) {
        if (!ctx.hasUI) throw new Error("平台工具桥接不可用");
        const raw = await ctx.ui.input("CLINAVAT_HUB_TOOL:" + JSON.stringify({ name: tool.name, args: params ?? {} }), "", { signal });
        if (!raw) throw new Error("平台工具调用被取消");
        const reply = JSON.parse(raw);
        if (reply.isError) throw new Error(reply.text || "平台工具调用失败");
        const blocks = Array.isArray(reply.content) && reply.content.length
          ? reply.content
            .map((item) => {
              if (!item || typeof item !== "object") return null;
              if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
                return { type: "image", data: item.data, mimeType: item.mimeType };
              }
              if (item.type === "text" && typeof item.text === "string") {
                return { type: "text", text: item.text };
              }
              return null;
            })
            .filter(Boolean)
          : [{ type: "text", text: String(reply.text ?? "") }];
        return { content: blocks.length ? blocks : [{ type: "text", text: String(reply.text ?? "") }] };
      },
    });
  }

  pi.on("tool_call", async (event) => {
    if (!allowedTools.has(event.toolName)) {
      return { block: true, reason: "该工具未在当前工作区策略中开放：" + event.toolName };
    }
    return undefined;
  });
}
`;
}
