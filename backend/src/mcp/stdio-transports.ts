import type { ClientChannel } from 'ssh2';
import { terminateProcess } from '../agent/environment.js';
import { readJsonLines } from '../agent/ndjson.js';
import type { ClientWorkspaceAdapter } from '../client-host/workspace-adapter.js';
import type { ExecutionHost, ExecutionScope } from '../execution/types.js';
import type { SshManager } from '../runtime/ssh.js';
import { dialSsh2Client, type DialedSsh2Connection, type Ssh2SecurityOptions } from '../runtime/ssh2-dialer.js';
import { assertHostOwner, assertSshHost, type DevHost } from '../runtime/types.js';
import type { McpJsonRpcMessage, McpTransportChannel } from './protocol.js';

const MAX_STDIO_LINE_CHARS = 8 * 1024 * 1024;
const STDERR_TAIL_LIMIT = 4096;

export interface ClientStdioMcpOptions {
  hostId: string; command: string; args: string[]; cwd?: string; root?: string;
  env?: Record<string, string>; clientAdapter: ClientWorkspaceAdapter; signal?: AbortSignal;
}

export interface SshStdioMcpOptions {
  userId: string; host: DevHost; command: string; args: string[]; cwd?: string;
  env?: Record<string, string>; ssh: SshManager; security: Ssh2SecurityOptions; signal?: AbortSignal;
}

export interface WorkspaceStdioMcpOptions {
  userId: string; command: string; args: string[]; cwd?: string; env?: Record<string, string>;
  projectLocalPath?: string; projectVmPath?: string | null; readonly?: boolean;
  execution: ExecutionHost; signal?: AbortSignal;
}

function createChannelHub() {
  const messageListeners = new Set<(message: McpJsonRpcMessage) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  let closed = false;
  return {
    get closed() { return closed; },
    emitMessage(message: McpJsonRpcMessage) {
      for (const fn of [...messageListeners]) { try { fn(message); } catch { /* isolate */ } }
    },
    emitClose(error?: Error, onFirstClose?: () => void) {
      if (closed) return;
      closed = true;
      onFirstClose?.();
      for (const fn of [...closeListeners]) { try { fn(error); } catch { /* isolate */ } }
      closeListeners.clear();
    },
    onMessage: (fn: (m: McpJsonRpcMessage) => void) => { messageListeners.add(fn); return () => { messageListeners.delete(fn); }; },
    onClose: (fn: (e?: Error) => void) => {
      if (closed) { fn(); return () => undefined; }
      closeListeners.add(fn);
      return () => { closeListeners.delete(fn); };
    },
  };
}

function createLineDecoder(onMessage: (message: McpJsonRpcMessage) => void, onError: (error: Error) => void) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let closed = false;
  const parseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) onMessage(parsed as McpJsonRpcMessage);
    } catch { /* ignore non-JSON diagnostic noise on stdout */ }
  };
  return {
    push(chunk: Uint8Array | string) {
      if (closed) return;
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      let nl: number;
      while (!closed && (nl = buffer.indexOf('\n')) !== -1) {
        if (nl > MAX_STDIO_LINE_CHARS) { closed = true; onError(new Error('MCP stdio 单条消息超过 8 MiB 上限')); return; }
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        parseLine(line);
      }
      if (buffer.length > MAX_STDIO_LINE_CHARS) { closed = true; onError(new Error('MCP stdio 单条消息超过 8 MiB 上限')); }
    },
    flush() {
      if (closed) return;
      buffer += decoder.decode();
      if (buffer.trim()) parseLine(buffer);
      buffer = '';
      closed = true;
    },
    close() { closed = true; buffer = ''; },
  };
}

/** Opens a stdio MCP channel on an online desktop client via Multiplexer `mcp.spawn`. */
export async function createClientStdioMcpTransport(options: ClientStdioMcpOptions): Promise<McpTransportChannel> {
  const stream = await options.clientAdapter.openMcpStream(options.hostId, {
    command: options.command, args: options.args,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.root ? { root: options.root } : {}),
    ...(options.env && Object.keys(options.env).length ? { env: options.env } : {}),
  }, options.signal);

  const hub = createChannelHub();
  const lineDecoder = createLineDecoder(
    msg => hub.emitMessage(msg),
    err => { void stream.cancel(err.message).catch(() => undefined); hub.emitClose(err, () => lineDecoder.close()); },
  );

  stream.onData(chunk => lineDecoder.push(chunk));
  stream.onEof(meta => {
    lineDecoder.flush();
    const info = meta && typeof meta === 'object' ? meta as { exitCode?: number | null; signal?: string | null; stderrTail?: string } : undefined;
    const parts = ['客户端本地 MCP 进程已退出'];
    if (typeof info?.exitCode === 'number') parts.push(`退出码 ${info.exitCode}`);
    if (typeof info?.signal === 'string' && info.signal) parts.push(`信号 ${info.signal}`);
    const stderr = typeof info?.stderrTail === 'string' && info.stderrTail.trim() ? `：${info.stderrTail.trim()}` : '';
    hub.emitClose(new Error(`${parts.join('，')}${stderr}`), () => lineDecoder.close());
  });
  stream.onCancel(err => hub.emitClose(err, () => lineDecoder.close()));

  return {
    async send(message) {
      if (hub.closed) throw new Error('客户端 MCP stdio 通道已关闭');
      await stream.sendData(Buffer.from(`${JSON.stringify(message)}\n`, 'utf8'));
    },
    onMessage: hub.onMessage,
    onClose: hub.onClose,
    async close() {
      if (hub.closed) return;
      hub.emitClose(new Error('MCP 连接已关闭'), () => lineDecoder.close());
      await stream.sendEof().catch(() => undefined);
      await stream.cancel('mcp_closed').catch(() => undefined);
    },
  };
}

/**
 * Remote SSH launcher: reads stdin line 1 JSON `{ cwd, env, command, args }`, execs directly in a new session
 * (no shell interpolation), forwards stdin, and sends SIGTERM -> 2s SIGKILL to the process group on stdin EOF.
 */
const SSH_PYTHON_LAUNCHER = [
  'import json, os, signal, subprocess, sys, threading, time',
  'raw = sys.stdin.buffer.readline()',
  'if not raw: sys.exit(2)',
  'cfg = json.loads(raw.decode("utf-8"))',
  'cmd = [cfg["command"], *[str(a) for a in (cfg.get("args") or [])]]',
  'if cfg.get("cwd"): os.chdir(cfg["cwd"])',
  'env = os.environ.copy()',
  'for k, v in (cfg.get("env") or {}).items(): env[str(k)] = str(v)',
  'proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=sys.stdout.buffer, stderr=sys.stderr.buffer, env=env, start_new_session=True)',
  'pgid = proc.pid; kill_lock = threading.Lock()',
  'def pg_alive():',
  '  proc.poll()',
  '  try: os.killpg(pgid, 0); return True',
  '  except ProcessLookupError: return False',
  '  except PermissionError: return True',
  'def kill_group():',
  '  with kill_lock:',
  '    if not pg_alive(): return',
  '    try: os.killpg(pgid, signal.SIGTERM)',
  '    except ProcessLookupError: return',
  '    end = time.monotonic() + 2.0',
  '    while time.monotonic() < end:',
  '      if not pg_alive(): return',
  '      time.sleep(0.05)',
  '    if pg_alive():',
  '      try: os.killpg(pgid, signal.SIGKILL)',
  '      except ProcessLookupError: pass',
  'def pump():',
  '  try:',
  '    while True:',
  '      chunk = sys.stdin.buffer.read1(65536) if hasattr(sys.stdin.buffer, "read1") else sys.stdin.buffer.read(4096)',
  '      if not chunk: break',
  '      proc.stdin.write(chunk); proc.stdin.flush()',
  '  except BrokenPipeError: pass',
  '  finally:',
  '    try: proc.stdin.close()',
  '    except Exception: pass',
  '    kill_group()',
  'threading.Thread(target=pump, daemon=True).start()',
  'try: rc = proc.wait()',
  'finally: kill_group()',
  'sys.exit(rc)',
].join('\n');

const SSH_NODE_LAUNCHER = [
  'const { spawn } = require("node:child_process");',
  'let acc = Buffer.alloc(0), started = false, child = null, pgid = 0, exitCode = null, killing = false;',
  'function pgAlive() { if (!pgid) return false; try { process.kill(-pgid, 0); return true; } catch (e) { return Boolean(e && e.code !== "ESRCH"); } }',
  'function killGroup(exitWhenDone) {',
  '  if (!pgAlive()) { if (exitWhenDone || exitCode !== null) process.exit(exitCode ?? 0); return; }',
  '  if (killing) return;',
  '  killing = true; try { process.kill(-pgid, "SIGTERM"); } catch {}',
  '  const deadline = Date.now() + 2000;',
  '  const poll = () => { if (!pgAlive()) return process.exit(exitCode ?? 0); if (Date.now() >= deadline) { try { process.kill(-pgid, "SIGKILL"); } catch {} return process.exit(exitCode ?? 1); } setTimeout(poll, 50); };',
  '  setTimeout(poll, 50);',
  '}',
  'process.stdin.on("data", chunk => {',
  '  if (started) { if (child && !child.stdin.destroyed) child.stdin.write(chunk); return; }',
  '  acc = Buffer.concat([acc, chunk]); const nl = acc.indexOf(10); if (nl === -1) return;',
  '  started = true; const cfg = JSON.parse(acc.subarray(0, nl).toString("utf8")); const rest = acc.subarray(nl + 1); acc = Buffer.alloc(0);',
  '  child = spawn(cfg.command, (cfg.args || []).map(String), { cwd: cfg.cwd || undefined, env: { ...process.env, ...(cfg.env || {}) }, detached: true, stdio: ["pipe", "inherit", "inherit"] });',
  '  pgid = child.pid || 0; child.stdin.on("error", () => {});',
  '  child.on("error", e => { process.stderr.write(String(e.message || e) + "\\n"); process.exit(127); });',
  '  child.on("exit", code => { exitCode = code ?? 1; killGroup(true); }); if (rest.length) child.stdin.write(rest);',
  '});',
  'process.stdin.on("end", () => { if (child && !child.stdin.destroyed) child.stdin.end(); killGroup(true); });',
].join('\n');

const SSH_BASH_JQ_FALLBACK = [
  'IFS= read -r cfg_line || exit 2',
  'command -v jq >/dev/null 2>&1 || { printf "%s\\n" "远端 SSH 主机缺少 python3、node 或 jq，无法安全启动 stdio MCP 进程" >&2; exit 127; }',
  'cwd="$(printf "%s" "$cfg_line" | jq -r ".cwd // empty")"; [ -n "$cwd" ] && { cd -- "$cwd" || exit 1; }',
  'while IFS= read -r -d "" k && IFS= read -r -d "" v; do export "$k=$v"; done < <(printf "%s" "$cfg_line" | jq -j "(.env // {}) | to_entries[] | (.key, \\"\\\\u0000\\", (.value|tostring), \\"\\\\u0000\\")")',
  'mapfile -d "" -t argv < <(printf "%s" "$cfg_line" | jq -j "([.command] + (.args // []))[] | (tostring, \\"\\\\u0000\\")")',
  'tmp="$(mktemp -d)" || exit 1; mkfifo "$tmp/in" || { rm -rf -- "$tmp"; exit 1; }',
  'kill_pg() { local p="$1"; [ -n "$p" ] || return 0; kill -0 -- "-$p" 2>/dev/null || return 0; kill -TERM -- "-$p" 2>/dev/null || true; for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do kill -0 -- "-$p" 2>/dev/null || return 0; sleep 0.1; done; kill -KILL -- "-$p" 2>/dev/null || true; }',
  'exec 3<&0',
  'if command -v setsid >/dev/null 2>&1; then setsid "${argv[@]}" < "$tmp/in" 3<&- & else set -m; "${argv[@]}" < "$tmp/in" 3<&- & fi; cpid=$!',
  '( trap \'kill "$c" 2>/dev/null || true; exit 0\' TERM INT; cat <&3 > "$tmp/in" & c=$!; wait "$c" 2>/dev/null || true; kill_pg "$cpid" ) & pump=$!; exec 3<&-',
  'trap \'kill "$pump" 2>/dev/null || true; kill_pg "$cpid"; rm -rf -- "$tmp"\' EXIT HUP INT TERM',
  'wait "$cpid"; rc=$?; kill "$pump" 2>/dev/null || true; kill_pg "$cpid"; trap - EXIT HUP INT TERM; rm -rf -- "$tmp"; exit "$rc"',
].join('\n');

const SSH_PYTHON_B64 = Buffer.from(SSH_PYTHON_LAUNCHER, 'utf8').toString('base64');
const SSH_NODE_B64 = Buffer.from(SSH_NODE_LAUNCHER, 'utf8').toString('base64');
const SSH_BASH_B64 = Buffer.from(SSH_BASH_JQ_FALLBACK, 'utf8').toString('base64');

// No single quotes or backslashes inside the outer single-quoted command, so it is safe under sh/bash/zsh/fish.
const SSH_REMOTE_LAUNCHER_COMMAND = `sh -c 'if command -v python3 >/dev/null 2>&1; then exec python3 -u -c "import base64,sys;exec(base64.b64decode(sys.argv[1]))" ${SSH_PYTHON_B64}; elif command -v node >/dev/null 2>&1; then exec node -e "eval(Buffer.from(process.argv[1],process.argv[2]).toString())" ${SSH_NODE_B64} base64; elif command -v bash >/dev/null 2>&1; then exec bash -c "$(printf %s ${SSH_BASH_B64} | base64 -d)"; else echo "remote SSH host lacks python3/node/bash for stdio MCP" >&2; exit 127; fi'`;

/** Opens a stdio MCP channel directly on an SSH dev host via `ssh2` (`pty: false`, bypassing remote-shell/Mutagen). */
export async function createSshStdioMcpTransport(options: SshStdioMcpOptions): Promise<McpTransportChannel> {
  assertHostOwner(options.userId, options.host);
  assertSshHost(options.host);

  const hub = createChannelHub();
  let channel: ClientChannel | undefined;
  let connection: DialedSsh2Connection | undefined;
  let lineDecoder: ReturnType<typeof createLineDecoder> | undefined;
  let stderrTail = '';

  const teardown = () => { lineDecoder?.close(); try { channel?.close(); } catch { /* ignore */ } connection?.close(); };
  lineDecoder = createLineDecoder(msg => hub.emitMessage(msg), err => hub.emitClose(err, teardown));
  connection = await dialSsh2Client({
    userId: options.userId, host: options.host, ssh: options.ssh, security: options.security, signal: options.signal,
    onRevoke: reason => hub.emitClose(new Error(reason || '开发机连接授权已撤销'), teardown),
    onError: err => hub.emitClose(err, teardown),
    onClose: fromJump => hub.emitClose(new Error(fromJump ? '跳板机连接已断开' : 'SSH 连接已断开'), teardown),
  });

  try {
    channel = await new Promise<ClientChannel>((resolve, reject) => {
      connection!.client.exec(SSH_REMOTE_LAUNCHER_COMMAND, { pty: false }, (err, stream) => (err ? reject(err) : resolve(stream)));
    });
  } catch (err) {
    connection.close();
    throw err;
  }

  channel.on('data', (chunk: Buffer) => lineDecoder!.push(chunk));
  channel.stderr.on('data', (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_LIMIT); });
  channel.on('error', (err: Error) => hub.emitClose(err, teardown));
  channel.on('close', (code: number | undefined, sig: string | undefined) => {
    lineDecoder!.flush();
    const detail = sig ? `信号 ${sig}` : `退出码 ${code ?? 'unknown'}`;
    hub.emitClose(new Error(`SSH MCP 进程已退出（${detail}）${stderrTail.trim() ? `：${stderrTail.trim()}` : ''}`), teardown);
  });

  // Send launcher config on stdin line 1 so command, args, cwd, and env secrets never enter shell parsing.
  channel.write(`${JSON.stringify({ command: options.command, args: options.args, cwd: options.cwd ?? null, env: options.env ?? {} })}\n`);

  return {
    async send(message) {
      if (hub.closed || !channel) throw new Error('SSH MCP stdio 通道已关闭');
      if (!channel.write(`${JSON.stringify(message)}\n`) && !hub.closed) {
        await new Promise<void>(resolve => { channel!.once('drain', resolve); });
      }
    },
    onMessage: hub.onMessage,
    onClose: hub.onClose,
    close() {
      if (hub.closed) return;
      try { channel?.end(); } catch { /* ignore */ }
      hub.emitClose(new Error('MCP 连接已关闭'), teardown);
    },
  };
}

/** Opens a stdio MCP channel inside the Hub workspace environment (LXD workspace VM or host process). */
export async function createWorkspaceStdioMcpTransport(options: WorkspaceStdioMcpOptions): Promise<McpTransportChannel> {
  const scope: ExecutionScope = { userId: options.userId, paths: [] };
  let defaultCwd = '/tmp';
  if (options.projectLocalPath) {
    const target = options.projectVmPath || options.projectLocalPath;
    if (options.readonly || target !== options.projectLocalPath) {
      scope.mounts = [{ source: options.projectLocalPath, target, readonly: Boolean(options.readonly) }];
    } else {
      scope.paths.push(options.projectLocalPath);
    }
    defaultCwd = target;
  }
  const child = await options.execution.spawn(options.command, options.args, {
    scope, cwd: options.cwd?.trim() || defaultCwd, env: options.execution.baseEnvironment(scope),
    ...(options.env && Object.keys(options.env).length ? { secrets: options.env } : {}),
  });

  const hub = createChannelHub();
  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT); });
  child.stdin.on('error', () => undefined);

  const reader = readJsonLines(
    child.stdout,
    value => hub.emitMessage(value as McpJsonRpcMessage),
    err => { terminateProcess(child); hub.emitClose(err, () => reader.close()); },
  );
  child.once('error', err => hub.emitClose(err, () => reader.close()));
  child.once('close', (code, sig) => {
    const detail = sig ? `信号 ${sig}` : `退出码 ${code ?? 'unknown'}`;
    hub.emitClose(new Error(`工作区 MCP 进程已退出（${detail}）${stderrTail.trim() ? `：${stderrTail.trim()}` : ''}`), () => reader.close());
  });

  return {
    async send(message) {
      if (hub.closed || child.stdin.destroyed || child.stdin.writableEnded) throw new Error('工作区 MCP stdio 通道已关闭');
      if (!child.stdin.write(`${JSON.stringify(message)}\n`) && !hub.closed) {
        await new Promise<void>(resolve => { child.stdin.once('drain', resolve); });
      }
    },
    onMessage: hub.onMessage,
    onClose: hub.onClose,
    close() {
      if (hub.closed) return;
      hub.emitClose(new Error('MCP 连接已关闭'), () => reader.close());
      child.stdin.end();
      setTimeout(() => terminateProcess(child), 1500).unref();
    },
  };
}
