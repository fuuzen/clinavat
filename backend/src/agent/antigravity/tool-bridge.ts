import { randomBytes, randomUUID } from 'node:crypto';
import { agentEnvironment, agentScope, terminateProcess } from '../environment.js';
import { readJsonLines } from '../ndjson.js';
import {
  answerMcpForServer, externalMcpServersFor, hasExternalMcpTool, hasHubMcp, hubToolNamespace, hubToolsFor,
} from '../orchestration-tools.js';
import type { RunServices } from '../types.js';

/**
 * Runs next to agy, in the same machine: a private Unix socket for the shim agy starts as its MCP server, carried over
 * this process's stdio to the Hub. The first stdin line is the run's token; a connection that does not present it is
 * closed. Stdout carries {ready}, {conn, line} and {conn, closed}; stdin carries {conn, line} back.
 */
const bridgeProgram = String.raw`
import hmac, json, os, socket, sys, threading
path = sys.argv[1]
token = sys.stdin.readline().strip()
os.umask(0o077)
try:
    os.unlink(path)
except FileNotFoundError:
    pass
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(path)
server.listen(64)
lock = threading.Lock()
connections = {}
def emit(value):
    with lock:
        sys.stdout.write(json.dumps(value) + '\n')
        sys.stdout.flush()
def serve(connection, number):
    reader = connection.makefile('r', encoding='utf-8', newline='\n')
    try:
        hello = json.loads(reader.readline().strip())
    except Exception:
        connection.close()
        return
    if not isinstance(hello, dict) or not isinstance(hello.get('token'), str) or not isinstance(hello.get('server'), str):
        connection.close()
        return
    if not hmac.compare_digest(hello['token'], token):
        connection.close()
        return
    server_name = hello['server']
    connections[number] = connection
    for line in reader:
        if line.strip():
            emit({'conn': number, 'server': server_name, 'line': line.rstrip('\n')})
    connections.pop(number, None)
    emit({'conn': number, 'server': server_name, 'closed': True})
def accept():
    number = 0
    while True:
        connection, _ = server.accept()
        number += 1
        threading.Thread(target=serve, args=(connection, number), daemon=True).start()
threading.Thread(target=accept, daemon=True).start()
emit({'ready': True})
for line in sys.stdin:
    message = json.loads(line)
    connection = connections.get(message.get('conn'))
    if connection:
        try:
            connection.sendall((message['line'] + '\n').encode())
        except OSError:
            pass
os.unlink(path)
`;

/** The MCP server shim agy starts: forwards stdio to the bridge socket after presenting the token and server name. */
export const toolShimProgram = String.raw`
import json, os, socket, sys, threading
connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
connection.connect(sys.argv[1])
hello = json.dumps({'token': os.environ.get('CLINAVAT_TOOLS_TOKEN', ''), 'server': sys.argv[2]})
connection.sendall((hello + '\n').encode())
def forward():
    for chunk in iter(lambda: connection.recv(65536), b''):
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    os._exit(0)
threading.Thread(target=forward, daemon=True).start()
for chunk in iter(lambda: sys.stdin.buffer.read1(65536), b''):
    connection.sendall(chunk)
connection.shutdown(socket.SHUT_WR)
`;

export interface ToolBridgeServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export interface ToolBridge {
  /** The ACP stdio MCP server entries for session/new and session/resume. */
  servers: ToolBridgeServer[];
  /** Server names registered on this bridge (passed to eagerMcpServers). */
  serverNames: string[];
  /** True once required Hub MCP (`clinavat`, if enabled) has handshaked. */
  hasHandshake(): boolean;
  /** Waits briefly for `clinavat` to connect when present; resolves immediately when only external MCPs are configured. */
  waitForHandshake(timeoutMs: number, abortSignal?: AbortSignal): Promise<boolean>;
  close(): void;
}

/** Starts the multi-server bridge for one run; its calls end with the run's signal. */
export async function startToolBridge(
  services: RunServices,
  shim: string,
  serverNames: string[],
  signal: AbortSignal,
): Promise<ToolBridge> {
  const { execution, workspaceDir } = services.config;
  const scope = agentScope(services.context, workspaceDir);
  const socket = `/tmp/clinavat-tools-${randomUUID()}.sock`;
  const token = randomBytes(24).toString('hex');
  const child = await execution.spawn('python3', ['-I', '-c', bridgeProgram, socket], {
    scope, cwd: services.context.runtime_home, env: agentEnvironment(execution, services.context, scope),
  });
  const send = (conn: number, value: unknown) => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(`${JSON.stringify({ conn, line: JSON.stringify(value) })}\n`);
  };
  let markReady!: () => void;
  let fail!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { markReady = resolve; fail = reject; });
  const allowedServers = new Set(serverNames);
  const requireHubHandshake = allowedServers.has(hubToolNamespace);
  const handshakedServers = new Set<string>();
  const handshakeWaiters = new Set<(connected: boolean) => void>();
  const resolveHandshake = (connected: boolean) => {
    for (const notify of handshakeWaiters) notify(connected);
    handshakeWaiters.clear();
  };
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
  child.stdin.on('error', () => undefined);
  child.once('error', error => { resolveHandshake(false); fail(error); });
  child.once('close', code => { resolveHandshake(false); fail(new Error(`编排工具通道已退出（${code}）：${diagnostics.trim()}`)); });
  readJsonLines(child.stdout, (event: { ready?: boolean; conn?: number; server?: string; line?: string }) => {
    if (event.ready) { markReady(); return; }
    if (typeof event.conn !== 'number' || typeof event.line !== 'string' || typeof event.server !== 'string') return;
    const conn = event.conn;
    const serverName = event.server;
    let message: { id?: unknown; method?: unknown; params?: unknown };
    try { message = JSON.parse(event.line); }
    catch { send(conn, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    if (!allowedServers.has(serverName)) {
      if (message.id !== undefined) {
        send(conn, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `未知的 MCP 服务器：${serverName}` } });
      }
      return;
    }
    if (typeof message.method === 'string') {
      const wasHubHandshaked = handshakedServers.has(hubToolNamespace);
      handshakedServers.add(serverName);
      if (serverName === hubToolNamespace && !wasHubHandshaked) resolveHandshake(true);
    }
    void answerMcpForServer(services, serverName, message, signal).then(reply => {
      if (reply && message.id !== undefined) send(conn, { jsonrpc: '2.0', id: message.id, ...reply });
    });
  }, error => fail(error));
  child.stdin.write(`${token}\n`);
  const timer = setTimeout(() => fail(new Error('编排工具通道启动超时')), 15_000);
  try { await ready; }
  catch (error) { terminateProcess(child); throw error; }
  finally { clearTimeout(timer); }
  const servers: ToolBridgeServer[] = serverNames.map(name => ({
    name,
    command: 'python3',
    args: ['-I', shim, socket, name],
    env: [{ name: 'CLINAVAT_TOOLS_TOKEN', value: token }],
  }));
  return {
    servers,
    serverNames: [...serverNames],
    hasHandshake: () => !requireHubHandshake || handshakedServers.has(hubToolNamespace),
    waitForHandshake: (timeoutMs, abortSignal) => {
      if (!requireHubHandshake || handshakedServers.has(hubToolNamespace)) return Promise.resolve(true);
      if (abortSignal?.aborted) return Promise.resolve(false);
      return new Promise<boolean>(resolve => {
        let settled = false;
        const finish = (connected: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(waitTimer);
          handshakeWaiters.delete(finish);
          abortSignal?.removeEventListener('abort', onAbort);
          resolve(connected);
        };
        const onAbort = () => finish(false);
        const waitTimer = setTimeout(() => finish(handshakedServers.has(hubToolNamespace)), timeoutMs);
        waitTimer.unref();
        handshakeWaiters.add(finish);
        abortSignal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    close: () => { resolveHandshake(false); child.stdin.end(); setTimeout(() => terminateProcess(child), 2000).unref(); },
  };
}

const hubMcpUnavailablePatterns = [
  new RegExp(`unknown tool:\\s*["']?(?:mcp[_:./]+)?${hubToolNamespace}[_:./]+[a-z_]+`, 'i'),
  new RegExp(`server\\s+["']?${hubToolNamespace}["']?\\s+is\\s+not\\s+allowed\\s+in\\s+this\\s+context`, 'i'),
  new RegExp(`(?:mcp\\s+)?server\\s+["']?${hubToolNamespace}["']?\\s+(?:not\\s+found|is\\s+not\\s+(?:connected|available|configured|enabled|allowed))`, 'i'),
  new RegExp(`unknown\\s+(?:mcp\\s+)?server\\s*:?\\s*["']?${hubToolNamespace}["']?(?:\\b|$)`, 'i'),
];

/** Detects when agy rejects a Hub MCP tool or server because its MCP customization loader was skipped or degraded. */
export function isUnknownHubToolError(output: string | undefined): boolean {
  return typeof output === 'string' && hubMcpUnavailablePatterns.some(pattern => pattern.test(output));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExternalMcpToolName(candidate: string, slug: string, tools: ReadonlyArray<{ name: string }>): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const variants = slug.includes('-') ? [slug, slug.replace(/-/g, '_')] : [slug];
  const slugPattern = variants.map(escapeRegExp).join('|');
  // Require an explicit `mcp` prefix or non-underscore namespace separator so built-in snake_case tools can never be spoofed.
  const match = new RegExp(`^(?:mcp[_:./]+(?:${slugPattern})[_:./]+|(?:${slugPattern})[:./]+)(.+)$`).exec(trimmed);
  if (!match) return false;
  const toolName = match[1]!;
  return tools.some(tool => tool.name === toolName || (tool.name.includes('-') && tool.name.replace(/-/g, '_') === toolName));
}

/** A permission request for one of the Hub's or managed external MCP tools; the Hub approves those itself when they run. */
export function isHubToolCall(call: { name?: unknown; title?: unknown; kind?: unknown; rawInput?: unknown }, services: RunServices): boolean {
  const hubEnabled = hasHubMcp(services.context);
  const hubTools = hubEnabled ? hubToolsFor(services.config, services.context) : [];
  const externalServers = externalMcpServersFor(services.config, services.context);
  if (call.name === 'call_mcp_tool' && call.rawInput && typeof call.rawInput === 'object') {
    const raw = call.rawInput as Record<string, unknown>;
    const serverName = typeof raw.ServerName === 'string' ? raw.ServerName.trim()
      : typeof raw.serverName === 'string' ? raw.serverName.trim() : '';
    const toolName = typeof raw.ToolName === 'string' ? raw.ToolName.trim()
      : typeof raw.toolName === 'string' ? raw.toolName.trim() : '';
    if (serverName === hubToolNamespace && hubEnabled && hubTools.some(tool => tool.name === toolName)) return true;
    if (serverName && toolName && hasExternalMcpTool(services.config, services.context, serverName, toolName)) return true;
  }
  const names = [call.name, call.title].filter((value): value is string => typeof value === 'string');
  return names.some(name => {
    if (hubEnabled) {
      const match = new RegExp(`^(?:mcp[_:./]+)?${hubToolNamespace}[_:./]+([a-z_]+)$`).exec(name.trim());
      if (match && hubTools.some(tool => tool.name === match[1])) return true;
    }
    return externalServers.some(entry => matchesExternalMcpToolName(name, entry.server.slug, entry.tools));
  });
}
