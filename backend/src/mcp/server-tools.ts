import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { availableSlots, serializeUserSlot } from '../accounts/access.js';
import { agentEngines } from '../agent/engines.js';
import { isProtectedInternalSegment } from '../client-host/path-utils.js';
import { hostFor, type Context } from '../context.js';
import { HttpError, type Project, type Session, type User } from '../models.js';
import { ProjectMemory } from '../orchestration/memory.js';
import { createSession, sessionInput, stopSession } from '../routes/sessions.js';
import { openContained, writeContainedFile } from '../runtime/contained-files.js';
import { childEnvironment, runCommand } from '../runtime/process.js';
import { remoteCommand } from '../runtime/remote-paths.js';
import { assertSshHost } from '../runtime/types.js';
import {
  assertPatProjectAccess, assertPatScope, assertPatSessionAccess, hasPatScope,
  listAccessibleProjectsForPat, type AuthenticatedMcpPat,
} from './server-auth.js';
import type { McpCallToolResult, McpPatScope, McpToolAnnotations } from './types.js';

const MAX_READ_BYTES = 256 * 1024;
const MAX_EXEC_BYTES = 128 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const MAX_WALK_ENTRIES = 20_000;
const JOB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface InboundToolSpec {
  name: string; scope: McpPatScope; description: string;
  inputSchema: Record<string, unknown>; annotations?: McpToolAnnotations;
  run: (pat: AuthenticatedMcpPat, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}

const str = (v: unknown, name: string, max = 4096): string => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `参数 ${name} 必须为非空字符串`);
  if (v.length > max) throw new HttpError(400, `参数 ${name} 超出长度限制`);
  return v.trim();
};
const optStr = (v: unknown, max = 4096) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const optInt = (v: unknown, fallback: number, min: number, max: number) =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.trunc(v))) : fallback);

function normalizeRelPath(raw: string, allowEmpty = false): string {
  if (raw.length > 4096) throw new HttpError(400, '路径超出长度限制');
  const trimmed = raw.trim();
  if (trimmed.startsWith('/') || /[\\\0]/.test(trimmed)) throw new HttpError(400, '必须提供项目内相对路径');
  const cleaned = trimmed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') { if (allowEmpty) return ''; throw new HttpError(400, '路径不能为空'); }
  const segs = cleaned.split('/');
  if (segs.some(s => !s || s === '.' || s === '..' || isProtectedInternalSegment(s))) throw new HttpError(400, '路径包含越界或受保护目录（如 ..、.git、.bin）');
  return segs.join('/');
}
const optRelPath = (v: unknown): string => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new HttpError(400, '路径参数必须为字符串');
  return normalizeRelPath(v, true);
};

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function formatExecOutput(exitCode: number, rawStdout: string, rawStderr: string, timedOut?: boolean) {
  const stdout = truncateUtf8(rawStdout, MAX_EXEC_BYTES);
  const stderr = truncateUtf8(rawStderr, Math.max(0, MAX_EXEC_BYTES - Buffer.byteLength(stdout.text, 'utf8')));
  return { exitCode, stdout: stdout.text, stderr: stderr.text, ...(timedOut !== undefined ? { timedOut } : {}), truncated: stdout.truncated || stderr.truncated };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function globToRegExp(pattern: string): RegExp {
  const norm = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') { out += norm[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += norm[i + 2] === '/' ? 2 : 1; }
      else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else if (ch === '{' && norm.indexOf('}', i + 1) > i) {
      const close = norm.indexOf('}', i + 1);
      out += `(?:${norm.slice(i + 1, close).split(',').map(escapeRe).join('|')})`;
      i = close;
    } else out += escapeRe(ch);
  }
  return new RegExp(`${out}$`);
}

async function walkLocalFiles(root: string, relBase: string, visit: (rel: string) => Promise<boolean> | boolean): Promise<boolean> {
  const opened = await openContained(root, relBase || '.', { directory: true, followLinks: false });
  const queue: Array<{ abs: string; rel: string }> = [{ abs: opened.actualPath, rel: relBase }];
  await opened.handle.close();
  let visited = 0;
  while (queue.length) {
    const cur = queue.shift()!;
    const entries = (await readdir(cur.abs, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || isProtectedInternalSegment(entry.name)) continue;
      if (++visited > MAX_WALK_ENTRIES) return true;
      const rel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) queue.push({ abs: join(cur.abs, entry.name), rel });
      else if (entry.isFile() && await visit(rel) === false) return true;
    }
  }
  return false;
}

const okJson = (value: unknown): McpCallToolResult => {
  const cut = truncateUtf8(typeof value === 'string' ? value : JSON.stringify(value, null, 2), MAX_READ_BYTES);
  return { content: [{ type: 'text', text: cut.truncated ? `${cut.text}\n...[输出已截断]` : cut.text }] };
};
const S = { type: 'string' }, B = { type: 'boolean' };
const I = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const pId = { projectId: { type: 'string', description: '项目 ID' } };
const sObj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

/** Implements Clinavat's Inbound MCP tools & resources with per-PAT scope and project isolation. */
export class McpInboundTools {
  private readonly specs: Map<string, InboundToolSpec>;
  private readonly memories: ProjectMemory;

  constructor(private readonly context: Context) {
    this.memories = new ProjectMemory(context.store);
    this.specs = new Map(this.buildSpecs().map(spec => [spec.name, spec]));
  }

  listTools(pat: AuthenticatedMcpPat) {
    return [...this.specs.values()].filter(s => hasPatScope(pat, s.scope))
      .map(s => ({ name: s.name, description: s.description, inputSchema: s.inputSchema, ...(s.annotations ? { annotations: s.annotations } : {}) }));
  }

  isWriteTool(name: string): boolean { return (this.specs.get(name)?.scope ?? 'read') !== 'read'; }

  async callTool(pat: AuthenticatedMcpPat, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpCallToolResult> {
    const spec = this.specs.get(name);
    if (!spec) throw new HttpError(404, `未知的 MCP 工具：${name}`);
    assertPatScope(pat, spec.scope);
    try { return okJson(await spec.run(pat, args, signal)); }
    catch (error) {
      if (error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 503)) throw error;
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  }

  listResources(pat: AuthenticatedMcpPat) {
    if (!hasPatScope(pat, 'read')) return [];
    const out: Array<{ uri: string; name: string; description: string; mimeType: string }> = [];
    for (const { project } of listAccessibleProjectsForPat(this.context, pat)) {
      out.push({ uri: `clinavat://project/${project.id}/info`, name: `${project.name} (项目概览)`, description: `项目 ${project.name} 的路径与同步状态`, mimeType: 'application/json' });
      for (const mem of this.memories.listSummaries(project.id)) {
        out.push({ uri: `clinavat://project/${project.id}/memory/${encodeURIComponent(mem.key)}`, name: `${project.name} / memory:${mem.key}`, description: mem.preview, mimeType: 'text/markdown' });
      }
    }
    return out;
  }

  readResource(pat: AuthenticatedMcpPat, uri: string) {
    assertPatScope(pat, 'read');
    const infoMatch = /^clinavat:\/\/project\/([^/]+)\/info$/.exec(uri);
    if (infoMatch) {
      const project = assertPatProjectAccess(this.context, pat, infoMatch[1]!), host = hostFor(this.context, project.dev_host_id, pat.userId);
      return [{ uri, mimeType: 'application/json', text: JSON.stringify({ id: project.id, name: project.name, syncStatus: project.sync_status, remotePath: project.remote_path, clientMode: project.client_mode ?? null, executionMode: project.execution_mode, host: { id: host.id, name: host.name, kind: host.kind, status: host.status }, memories: this.memories.listSummaries(project.id) }, null, 2) }];
    }
    const memMatch = /^clinavat:\/\/project\/([^/]+)\/memory\/([^/]+)$/.exec(uri);
    if (memMatch) {
      const project = assertPatProjectAccess(this.context, pat, memMatch[1]!);
      return [{ uri, mimeType: 'text/markdown', text: this.memories.read(project.id, decodeURIComponent(memMatch[2]!)).content }];
    }
    throw new HttpError(404, `不存在或不支持的资源 URI：${uri}`);
  }

  private jobs() { if (!this.context.projectJobs) throw new HttpError(503, '项目后台作业服务尚未就绪'); return this.context.projectJobs; }

  private async readProjectText(project: Project, path: string): Promise<string> {
    if (this.context.workspaces.isClientDirect(project)) {
      const file = await this.context.clientWorkspaceAdapter.readFile(project.dev_host_id, project.remote_path, path);
      if (file.binary || file.content === undefined) throw new HttpError(400, '目标文件为二进制或超过 1 MiB 文本读取限制');
      return file.content;
    }
    const raw = await this.context.workspaces.rawFile(project, path, { followLinks: false });
    try {
      if (raw.size > MAX_WRITE_BYTES) throw new HttpError(400, '目标文件超过 1 MiB 文本读取限制');
      const buf = await ('readFile' in raw.handle ? raw.handle.readFile() : Promise.reject(new Error('无法读取文件句柄')));
      if (buf.includes(0)) throw new HttpError(400, '目标文件为二进制文件，不支持文本读取');
      return buf.toString('utf8');
    } finally { await raw.handle.close(); }
  }

  private async writeLocalAndFlush(project: Project, rel: string, buf: Buffer) {
    if (project.execution_mode === 'local') await this.context.workspaces.flush(project);
    const res = await writeContainedFile(project.local_path, rel, buf);
    await this.context.workspaces.flush(project);
    return res;
  }

  private async runExecCommand(pat: AuthenticatedMcpPat, project: Project, command: string, relCwd: string, timeoutMs: number, signal: AbortSignal) {
    const ctx = this.context, host = hostFor(ctx, project.dev_host_id, pat.userId);
    if (host.kind === 'client') {
      if (project.client_mode === 'mirrored') await ctx.workspaces.flush(project);
      const sep = ctx.workspaces.clientPlatform(host.id).toLowerCase().startsWith('win') ? '\\' : '/';
      const cwd = relCwd ? `${project.remote_path.replace(/[\\/]+$/, '')}${sep}${relCwd.split('/').join(sep)}` : project.remote_path;
      const res = await ctx.clientWorkspaceAdapter.execCommand(host.id, { cwd, command, waitMs: timeoutMs }, timeoutMs + 5000);
      if (project.client_mode === 'mirrored') await ctx.workspaces.flush(project).catch(() => undefined);
      return formatExecOutput(res.exitCode, res.stdout, res.stderr, Boolean(res.timedOut));
    }
    if (host.kind === 'local') {
      if (pat.role !== 'admin') throw new HttpError(403, '仅管理员可在本机项目执行命令');
      const dir = await openContained(project.local_path, relCwd || '.', { directory: true, followLinks: false });
      const cwd = dir.actualPath;
      await dir.handle.close();
      const res = await runCommand('/bin/bash', ['-lc', command], { cwd, env: childEnvironment({ HOME: process.env.HOME, CLINAVAT_PROJECT_ROOT: project.local_path }), timeout: timeoutMs, maxBytes: 2 * 1024 * 1024, signal });
      return formatExecOutput(res.code, res.stdout, res.stderr);
    }
    assertSshHost(host);
    await ctx.workspaces.flush(project);
    const res = await ctx.ssh.exec(pat.userId, host, remoteCommand(project, command, relCwd), timeoutMs, 2 * 1024 * 1024);
    await ctx.workspaces.flush(project).catch(() => undefined);
    return formatExecOutput(res.code, res.stdout, res.stderr);
  }

  private buildSpecs(): InboundToolSpec[] {
    const ctx = this.context, ro: McpToolAnnotations = { readOnlyHint: true }, rw: McpToolAnnotations = { readOnlyHint: false, destructiveHint: true };
    const proj = (pat: AuthenticatedMcpPat, args: Record<string, unknown>) => assertPatProjectAccess(ctx, pat, str(args.projectId, 'projectId'));
    const jobName = (args: Record<string, unknown>) => { const n = str(args.name, 'name', 64); if (!JOB_NAME_RE.test(n)) throw new HttpError(400, '无效的作业名称'); return n; };
    const readGit = (pat: AuthenticatedMcpPat, args: Record<string, unknown>) => { const p = proj(pat, args); return ctx.workspaces.git(pat.userId, hostFor(ctx, p.dev_host_id, pat.userId), p); };
    const tool = (
      name: string, scope: McpPatScope, description: string, inputSchema: Record<string, unknown>,
      run: InboundToolSpec['run'], annotations?: McpToolAnnotations,
    ): InboundToolSpec => ({ name, scope, description, inputSchema, run, ...(annotations ? { annotations } : {}) });

    return [
      tool('list_projects', 'read', '列出当前令牌可访问的项目与开发机状态', sObj({}), async pat => ({
        projects: listAccessibleProjectsForPat(ctx, pat).map(({ project, host }) => ({
          id: project.id, name: project.name, syncStatus: project.sync_status, remotePath: project.remote_path,
          clientMode: project.client_mode ?? null, executionMode: project.execution_mode,
          host: { id: host.id, name: host.name, kind: host.kind, status: host.kind === 'client' ? (ctx.clientHostRegistry.getSession(host.id) ? 'ONLINE' : 'OFFLINE') : host.status },
        })),
      }), ro),
      tool('list_files', 'read', '列出项目目录下的文件和子目录', sObj({ ...pId, path: S }, ['projectId']), async (pat, args) => {
        const project = proj(pat, args), rel = optRelPath(args.path);
        return ctx.workspaces.isClientDirect(project) ? ctx.clientWorkspaceAdapter.listFiles(project.dev_host_id, project.remote_path, rel) : ctx.workspaces.files(project, rel, { followLinks: false });
      }, ro),
      tool('read_file', 'read', '按行范围读取项目内文本文件（单次上限 256 KiB）', sObj({ ...pId, path: S, offset: I(1, 1_000_000), limit: I(1, 5000) }, ['projectId', 'path']), async (pat, args) => {
        const rel = normalizeRelPath(str(args.path, 'path'));
        const lines = (await this.readProjectText(proj(pat, args), rel)).split('\n');
        const start = optInt(args.offset, 1, 1, 1_000_000), limit = optInt(args.limit, 400, 1, 5000);
        const capped = truncateUtf8(lines.slice(start - 1, start - 1 + limit).join('\n'), MAX_READ_BYTES);
        const endLine = Math.min(lines.length, start - 1 + capped.text.split('\n').length);
        return { path: rel, content: capped.text, totalLines: lines.length, startLine: start, endLine, truncated: capped.truncated || endLine < lines.length };
      }, ro),
      tool('glob_files', 'read', '按 glob 通配符在项目内查找文件', sObj({ ...pId, pattern: S, cwd: S, maxResults: I(1, 1000) }, ['projectId', 'pattern']), async (pat, args) => {
        const project = proj(pat, args), pattern = str(args.pattern, 'pattern', 512), maxResults = optInt(args.maxResults, 200, 1, 1000), cwd = optRelPath(args.cwd);
        if (ctx.workspaces.isClientDirect(project)) return ctx.clientWorkspaceAdapter.glob(project.dev_host_id, { root: project.remote_path, pattern, ...(cwd ? { cwd } : {}), maxResults });
        const matcher = globToRegExp(pattern.includes('/') ? pattern : `**/${pattern}`), matches: string[] = [];
        const truncated = await walkLocalFiles(project.local_path, cwd, rel => {
          const sub = cwd && rel.startsWith(`${cwd}/`) ? rel.slice(cwd.length + 1) : rel;
          if (matcher.test(sub) || matcher.test(rel)) { matches.push(rel); if (matches.length >= maxResults) return false; }
          return true;
        });
        return { matches, truncated };
      }, ro),
      tool('grep_files', 'read', '在项目内按正则表达式搜索文件内容', sObj({ ...pId, pattern: S, path: S, glob: S, caseInsensitive: B, maxResults: I(1, 500) }, ['projectId', 'pattern']), async (pat, args) => {
        const project = proj(pat, args), pattern = str(args.pattern, 'pattern', 512), fileGlob = optStr(args.glob, 256);
        const relBase = optRelPath(args.path), caseInsensitive = Boolean(args.caseInsensitive), maxResults = optInt(args.maxResults, 100, 1, 500);
        if (ctx.workspaces.isClientDirect(project)) return ctx.clientWorkspaceAdapter.grep(project.dev_host_id, { root: project.remote_path, pattern, ...(relBase ? { path: relBase } : {}), ...(fileGlob ? { glob: fileGlob } : {}), caseInsensitive, maxResults });
        let regex: RegExp;
        try { regex = new RegExp(pattern, caseInsensitive ? 'i' : ''); } catch { throw new HttpError(400, '无效的正则表达式'); }
        const globRe = fileGlob ? globToRegExp(fileGlob.includes('/') ? fileGlob : `**/${fileGlob}`) : null;
        const matches: Array<{ path: string; line: number; text: string }> = [];
        const truncated = await walkLocalFiles(project.local_path, relBase, async rel => {
          if (globRe && !globRe.test(rel)) return true;
          const content = await this.readProjectText(project, rel).catch(() => null);
          if (content === null) return true;
          const lines = content.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i]!)) { matches.push({ path: rel, line: i + 1, text: lines[i]!.slice(0, 500) }); if (matches.length >= maxResults) return false; }
          }
          return true;
        });
        return { matches, truncated };
      }, ro),
      tool('git_status', 'read', '获取项目当前 Git 分支与变更状态', sObj(pId, ['projectId']), async (pat, args) => {
        const snap = await readGit(pat, args), status = truncateUtf8(snap.status, MAX_READ_BYTES);
        return { branch: snap.branch, status: status.text, truncated: status.truncated };
      }, ro),
      tool('git_diff', 'read', '获取项目当前工作区 Git diff（上限 256 KiB）', sObj(pId, ['projectId']), async (pat, args) => {
        const snap = await readGit(pat, args), diff = truncateUtf8(snap.diff, MAX_READ_BYTES);
        return { branch: snap.branch, diff: diff.text, truncated: diff.truncated };
      }, ro),
      tool('list_memories', 'read', '列出项目的持久记忆摘要', sObj(pId, ['projectId']), async (pat, args) => ({ memories: this.memories.listSummaries(proj(pat, args).id) }), ro),
      tool('read_memory', 'read', '读取项目的指定持久记忆条目', sObj({ ...pId, key: S }, ['projectId', 'key']), async (pat, args) => this.memories.read(proj(pat, args).id, str(args.key, 'key', 64)), ro),
      tool('list_project_jobs', 'read', '列出项目关联的后台作业列表', sObj(pId, ['projectId']), async (pat, args) => ({ jobs: await this.jobs().list(pat.userId, proj(pat, args).id) }), ro),
      tool('read_project_job_logs', 'read', '读取项目指定后台作业的最近日志', sObj({ ...pId, name: S, lines: I(1, 2000) }, ['projectId', 'name']), async (pat, args) => {
        const project = proj(pat, args), name = jobName(args);
        const cut = truncateUtf8(await this.jobs().logs(pat.userId, project.id, name, optInt(args.lines, 200, 1, 2000)), MAX_READ_BYTES);
        return { name, log: cut.text, truncated: cut.truncated };
      }, ro),
      tool('list_sessions', 'read', '查询项目下的对话列表', sObj({ ...pId, includeArchived: B, limit: I(1, 100) }, ['projectId']), async (pat, args) => {
        const project = proj(pat, args), where = args.includeArchived ? 'project_id=? AND user_id=?' : 'project_id=? AND user_id=? AND archived_at IS NULL';
        return { sessions: ctx.store.all<Partial<Session>>(`SELECT id,title,engine,model,status,agent_mode,permission_mode,created_at,updated_at,archived_at FROM sessions WHERE ${where} ORDER BY updated_at DESC LIMIT ?`, project.id, pat.userId, optInt(args.limit, 30, 1, 100)) };
      }, ro),
      tool('get_session_messages', 'read', '查询指定对话的最近消息记录', sObj({ sessionId: S, limit: I(1, 100) }, ['sessionId']), async (pat, args) => {
        const { session } = assertPatSessionAccess(ctx, pat, str(args.sessionId, 'sessionId'));
        const messages = ctx.store.all<{ id: string; role: string; content: string; created_at: string }>('SELECT id,role,content,created_at FROM messages WHERE session_id=? ORDER BY rowid DESC LIMIT ?', session.id, optInt(args.limit, 30, 1, 100)).reverse();
        return { sessionId: session.id, messages };
      }, ro),
      tool('write_file', 'write', '写入项目内文本文件并同步到开发机（单次上限 1 MiB）', sObj({ ...pId, path: S, content: S }, ['projectId', 'path', 'content']), async (pat, args) => {
        const project = proj(pat, args), rel = normalizeRelPath(str(args.path, 'path'));
        if (typeof args.content !== 'string') throw new HttpError(400, '参数 content 必须为字符串');
        const buf = Buffer.from(args.content, 'utf8');
        if (buf.length > MAX_WRITE_BYTES) throw new HttpError(413, '写入内容超过 1 MiB 上限');
        if (ctx.workspaces.isClientDirect(project)) return { path: rel, ...await ctx.clientWorkspaceAdapter.writeFile(project.dev_host_id, { root: project.remote_path, path: rel, contentBase64: buf.toString('base64'), createDirs: true, commit: true }) };
        return { path: rel, ...await this.writeLocalAndFlush(project, rel, buf) };
      }, rw),
      tool('edit_file', 'write', '对项目内文本文件执行精确片段替换并同步到开发机', sObj({ ...pId, path: S, oldText: S, newText: S, replaceAll: B }, ['projectId', 'path', 'oldText', 'newText']), async (pat, args) => {
        const project = proj(pat, args), rel = normalizeRelPath(str(args.path, 'path')), replaceAll = Boolean(args.replaceAll);
        if (typeof args.oldText !== 'string' || !args.oldText) throw new HttpError(400, 'oldText 不能为空');
        if (typeof args.newText !== 'string') throw new HttpError(400, 'newText 必须为字符串');
        if (ctx.workspaces.isClientDirect(project)) return ctx.clientWorkspaceAdapter.editFile(project.dev_host_id, { root: project.remote_path, path: rel, oldText: args.oldText, newText: args.newText, replaceAll });
        const parts = (await this.readProjectText(project, rel)).split(args.oldText);
        if (parts.length === 1) throw new HttpError(409, '未在文件中找到匹配的 oldText');
        if (parts.length > 2 && !replaceAll) throw new HttpError(409, `找到 ${parts.length - 1} 处匹配，请提供更多上下文或设置 replaceAll=true`);
        const buf = Buffer.from(replaceAll ? parts.join(args.newText) : `${parts[0]}${args.newText}${parts.slice(1).join(args.oldText)}`, 'utf8');
        if (buf.length > MAX_WRITE_BYTES) throw new HttpError(413, '修改后文件超过 1 MiB 上限');
        return { path: rel, replacements: replaceAll ? parts.length - 1 : 1, ...await this.writeLocalAndFlush(project, rel, buf) };
      }, rw),
      tool('sync_project', 'write', '触发项目工作区与开发机之间的文件同步', sObj(pId, ['projectId']), async (pat, args) => {
        const project = proj(pat, args); await ctx.workspaces.flush(project); return ctx.workspaces.status(project);
      }, { idempotentHint: true }),
      tool('write_memory', 'write', '写入或更新项目的持久记忆条目', sObj({ ...pId, key: S, content: S }, ['projectId', 'key', 'content']),
        async (pat, args) => this.memories.write(proj(pat, args).id, str(args.key, 'key', 64), str(args.content, 'content', 64 * 1024))),
      tool('delete_memory', 'write', '删除项目的指定持久记忆条目', sObj({ ...pId, key: S }, ['projectId', 'key']),
        async (pat, args) => { const key = str(args.key, 'key', 64); return { key, deleted: this.memories.remove(proj(pat, args).id, key) }; }, rw),
      tool('exec_command', 'exec', '在项目工作目录执行单条前景命令（超时上限 120s，输出截断 128 KiB）', sObj({ ...pId, command: S, cwd: S, timeoutSec: I(1, 120) }, ['projectId', 'command']), async (pat, args, signal) =>
        this.runExecCommand(pat, proj(pat, args), str(args.command, 'command', 16 * 1024), optRelPath(args.cwd), optInt(args.timeoutSec, 60, 1, 120) * 1000, signal), rw),
      tool('stop_project_job', 'exec', '停止项目指定的后台作业', sObj({ ...pId, name: S }, ['projectId', 'name']), async (pat, args) => {
        const name = jobName(args); await this.jobs().stop(pat.userId, proj(pat, args).id, name); return { ok: true, name };
      }, rw),
      tool('list_slots', 'agent', '列出当前用户可用的授权槽位、引擎与状态', sObj({}),
        async pat => ({ slots: availableSlots(ctx.store, pat.userId).map(slot => serializeUserSlot(ctx, slot, pat.userId)) }), ro),
      tool('create_session', 'agent', '在指定项目中创建新的智能体对话', sObj({ ...pId, engine: { type: 'string', enum: [...agentEngines] }, slotId: S, slotMode: { type: 'string', enum: ['manual', 'auto'] }, title: S, model: S }, ['projectId']), async (pat, args) => {
        const project = proj(pat, args), user = ctx.store.get<User>('SELECT * FROM users WHERE id=?', pat.userId);
        if (!user) throw new HttpError(404, '用户不存在');
        const slotId = optStr(args.slotId, 80), slotMode = optStr(args.slotMode, 16) ?? (slotId ? 'manual' : 'auto'), slots = availableSlots(ctx.store, pat.userId);
        const engine = optStr(args.engine, 32) ?? slots.find(s => s.id === slotId)?.engine ?? slots[0]?.engine ?? 'claude';
        const parsed = sessionInput.parse({ projectId: project.id, engine, slotMode, ...(slotId ? { slotId } : {}), ...(optStr(args.title, 200) ? { title: optStr(args.title, 200) } : {}), ...(optStr(args.model, 200) ? { model: optStr(args.model, 200) } : {}) });
        return { session: await createSession(ctx, user, parsed) };
      }),
      tool('stop_session', 'agent', '停止正在运行的智能体对话', sObj({ sessionId: S }, ['sessionId']), async (pat, args) => {
        const { session } = assertPatSessionAccess(ctx, pat, str(args.sessionId, 'sessionId')); await stopSession(ctx, pat.userId, session.id); return { ok: true, sessionId: session.id };
      }, rw),
    ];
  }
}
