import http from 'node:http';
import https from 'node:https';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readJsonLines } from '../agent/ndjson.js';
import { terminateProcess } from '../agent/environment.js';
import type { ExecutionHost } from '../execution/types.js';
import { HttpError } from '../models.js';
import type { SshTargetPolicy } from '../runtime/target-policy.js';
import { SseEventParser, type McpJsonRpcMessage, type McpTransportChannel } from './protocol.js';
import { MCP_PROTOCOL_VERSION } from './types.js';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const LEGACY_SSE_HANDSHAKE_TIMEOUT_MS = 15_000;

export interface HttpMcpTransportOptions {
  userId: string;
  url: string;
  transport: 'streamable-http' | 'sse';
  headers: Record<string, string>;
  allowPrivate: boolean;
  execution: ExecutionHost;
  targetPolicy?: SshTargetPolicy;
  assertWorkspaceBound?: (userId: string) => Promise<void>;
  signal?: AbortSignal;
}

interface PinnedResponse { statusCode: number; headers: http.IncomingHttpHeaders; stream: http.IncomingMessage }

function parseJsonRpcMessages(text: string): McpJsonRpcMessage[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(
    (item): item is McpJsonRpcMessage => Boolean(item && typeof item === 'object' && !Array.isArray(item)),
  );
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : (typeof value === 'string' ? value : undefined);
}

async function resolvePinnedUrl(rawUrl: string, targetPolicy: SshTargetPolicy, allowPrivate: boolean) {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw new HttpError(400, '远程 MCP 服务地址无效'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new HttpError(400, '远程 MCP 服务仅支持 http:// 或 https:// 协议');
  if (parsed.username || parsed.password) throw new HttpError(400, '远程 MCP 服务地址不能包含内嵌凭证');
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  const classified = await targetPolicy.classifyTarget(parsed.hostname, port);
  if (classified.kind === 'private' && !allowPrivate) {
    throw new HttpError(403, `安全策略禁止连接私有内网地址 ${classified.pinnedIp}（仅管理员全局 MCP 服务器允许访问内网）`);
  }
  return { parsed, pinnedIp: classified.pinnedIp, port: classified.port };
}

async function pinnedHttpRequest(
  rawUrl: string,
  options: { method: 'GET' | 'POST' | 'DELETE'; headers: Record<string, string>; body?: string; signal?: AbortSignal; timeoutMs?: number },
  targetPolicy: SshTargetPolicy,
  allowPrivate: boolean,
): Promise<PinnedResponse> {
  const { parsed, pinnedIp, port } = await resolvePinnedUrl(rawUrl, targetPolicy, allowPrivate);
  const client = parsed.protocol === 'https:' ? https : http;
  return new Promise<PinnedResponse>((resolve, reject) => {
    let settled = false;
    const req = client.request({
      protocol: parsed.protocol, hostname: parsed.hostname, port, path: `${parsed.pathname}${parsed.search}`,
      method: options.method, headers: options.headers, signal: options.signal, timeout: options.timeoutMs,
      // Pin DNS resolution to the policy-verified IPv4 address to prevent DNS rebinding.
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'object' && opts?.all) cb(null, [{ address: pinnedIp, family: 4 }]);
        else cb(null, pinnedIp, 4);
      },
    }, res => {
      if (settled) { res.resume(); return; }
      settled = true;
      resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, stream: res });
    });
    req.once('timeout', () => req.destroy(new Error(`远程 MCP HTTP 请求超时 (${parsed.hostname}:${port})`)));
    req.once('error', error => { if (!settled) { settled = true; reject(error); } });
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function readStreamText(stream: http.IncomingMessage, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) { stream.destroy(new Error('远程 MCP 响应体超出 8 MiB 上限')); return; }
      chunks.push(chunk);
    });
    stream.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.once('error', reject);
  });
}

function createDirectHttpTransport(options: HttpMcpTransportOptions): McpTransportChannel {
  if (!options.targetPolicy) throw new HttpError(500, '宿主机进程模式下缺少目标网络策略（targetPolicy）');
  const targetPolicy = options.targetPolicy;
  const messageListeners = new Set<(message: McpJsonRpcMessage) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  let mode: 'streamable-http' | 'sse' = options.transport;
  let sessionId: string | undefined;
  let postUrl: string | undefined;
  let sseStream: http.IncomingMessage | undefined;
  let sseReadyPromise: Promise<string> | undefined;
  let closed = false;

  const emitMessage = (msg: McpJsonRpcMessage) => { for (const fn of [...messageListeners]) { try { fn(msg); } catch { /* isolate */ } } };
  const emitClose = (err?: Error) => {
    if (closed) return;
    closed = true;
    sseStream?.destroy();
    sseStream = undefined;
    for (const fn of [...closeListeners]) { try { fn(err); } catch { /* isolate */ } }
    closeListeners.clear();
  };

  const openLegacySse = async (signal?: AbortSignal): Promise<string> => {
    if (postUrl) return postUrl;
    if (sseReadyPromise) return sseReadyPromise;
    sseReadyPromise = (async () => {
      const res = await pinnedHttpRequest(options.url, {
        method: 'GET', headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache', ...options.headers }, signal,
      }, targetPolicy, options.allowPrivate);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`远程 MCP SSE 连接失败（HTTP ${res.statusCode}）：${(await readStreamText(res.stream, 16_384).catch(() => '')).slice(0, 300)}`);
      }
      sseStream = res.stream;
      return await new Promise<string>((resolve, reject) => {
        let done = false;
        const finish = (err?: Error, url?: string) => { if (!done) { done = true; clearTimeout(timer); if (err) reject(err); else resolve(url!); } };
        const timer = setTimeout(() => { res.stream.destroy(); finish(new Error('等待远程 MCP SSE endpoint 事件超时')); }, LEGACY_SSE_HANDSHAKE_TIMEOUT_MS);
        timer.unref();
        const parser = new SseEventParser(ev => {
          if (ev.event === 'endpoint' && ev.data.trim()) {
            try { postUrl = new URL(ev.data.trim(), options.url).toString(); finish(undefined, postUrl); }
            catch (e) { finish(e instanceof Error ? e : new Error('SSE endpoint 地址无效')); }
          } else if (!ev.event || ev.event === 'message') {
            try { for (const m of parseJsonRpcMessages(ev.data)) emitMessage(m); } catch { /* ignore */ }
          }
        });
        res.stream.on('data', (chunk: Buffer) => {
          try { parser.push(chunk); } catch (e) { const err = e instanceof Error ? e : new Error(String(e)); finish(err); emitClose(err); }
        });
        res.stream.once('end', () => {
          try { parser.flush(); } catch { /* ignore */ }
          finish(new Error('远程 MCP SSE 流在返回 endpoint 前已关闭'));
          emitClose(new Error('远程 MCP SSE 连接已关闭'));
        });
        res.stream.once('error', err => { finish(err); emitClose(err); });
      });
    })();
    try { return await sseReadyPromise; } catch (err) { sseReadyPromise = undefined; throw err; }
  };

  const postJsonRpc = async (targetUrl: string, message: McpJsonRpcMessage, signal?: AbortSignal): Promise<void> => {
    const res = await pinnedHttpRequest(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION, ...options.headers,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify(message),
      signal,
    }, targetPolicy, options.allowPrivate);

    const nextSession = headerValue(res.headers, 'mcp-session-id');
    if (nextSession) sessionId = nextSession;
    if ((res.statusCode === 404 || res.statusCode === 405) && mode === 'streamable-http' && message.method === 'initialize') {
      res.stream.resume();
      mode = 'sse';
      await postJsonRpc(await openLegacySse(signal), message, signal);
      return;
    }
    if (res.statusCode === 202 || res.statusCode === 204) { res.stream.resume(); return; }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`远程 MCP 请求失败（HTTP ${res.statusCode}）：${(await readStreamText(res.stream, 16_384).catch(() => '')).slice(0, 300)}`);
    }
    if ((headerValue(res.headers, 'content-type') ?? '').toLowerCase().includes('text/event-stream')) {
      await new Promise<void>((resolve, reject) => {
        const parser = new SseEventParser(ev => {
          if (!ev.event || ev.event === 'message') { try { for (const m of parseJsonRpcMessages(ev.data)) emitMessage(m); } catch { /* ignore */ } }
        });
        res.stream.on('data', (chunk: Buffer) => { try { parser.push(chunk); } catch (e) { res.stream.destroy(); reject(e); } });
        res.stream.once('end', () => { try { parser.flush(); resolve(); } catch (e) { reject(e); } });
        res.stream.once('error', reject);
      });
      return;
    }
    for (const msg of parseJsonRpcMessages(await readStreamText(res.stream))) emitMessage(msg);
  };

  return {
    async send(message, signal) {
      if (closed) throw new Error('远程 MCP HTTP 通道已关闭');
      await postJsonRpc(mode === 'sse' ? await openLegacySse(signal) : options.url, message, signal);
    },
    onMessage: listener => { messageListeners.add(listener); return () => { messageListeners.delete(listener); }; },
    onClose: listener => { if (closed) { listener(); return () => undefined; } closeListeners.add(listener); return () => { closeListeners.delete(listener); }; },
    async close() {
      const sid = sessionId;
      emitClose();
      if (sid && mode === 'streamable-http') {
        await pinnedHttpRequest(options.url, { method: 'DELETE', headers: { ...options.headers, 'Mcp-Session-Id': sid }, timeoutMs: 3_000 }, targetPolicy, options.allowPrivate)
          .then(res => res.stream.resume()).catch(() => undefined);
      }
    },
  };
}

/** Resident thin HTTP/SSE proxy inside a user's LXD workspace VM; config/headers arrive on stdin line 1 only. */
const WORKSPACE_HTTP_PROXY_SCRIPT = `'use strict';
process.stdout.on('error', e => { if (e && e.code === 'EPIPE') process.exit(0); });
const write = o => { try { process.stdout.write(JSON.stringify(o) + '\\n'); } catch {} };
class Sse {
  constructor(cb) { this.d = new TextDecoder('utf-8'); this.b = ''; this.cr = false; this.ev = undefined; this.lines = []; this.cb = cb; }
  push(c) { const t = this.d.decode(c, { stream: true }); if (t) this.feed(t); }
  flush() { const t = this.d.decode(); if (t) this.feed(t); if (this.b) { this.line(this.b); this.b = ''; } this.emit(); }
  feed(t) {
    let s = 0; if (this.cr) { this.cr = false; if (t.startsWith('\\n')) s = 1; this.line(this.b); this.b = ''; }
    for (let i = s; i < t.length; i++) {
      const c = t[i]; if (c !== '\\n' && c !== '\\r') continue;
      this.b += t.slice(s, i);
      if (c === '\\r' && i + 1 >= t.length) this.cr = true;
      else { if (c === '\\r' && t[i + 1] === '\\n') i++; this.line(this.b); this.b = ''; }
      s = i + 1;
    }
    if (s < t.length) this.b += t.slice(s);
  }
  line(l) {
    if (l === '') return this.emit(); if (l.startsWith(':')) return;
    const i = l.indexOf(':'); const f = i === -1 ? l : l.slice(0, i); let v = i === -1 ? '' : l.slice(i + 1);
    if (v.startsWith(' ')) v = v.slice(1); if (f === 'event') this.ev = v; else if (f === 'data') this.lines.push(v);
  }
  emit() { if (!this.lines.length) { this.ev = undefined; return; } const e = { event: this.ev, data: this.lines.join('\\n') }; this.ev = undefined; this.lines = []; this.cb(e); }
}
const emitMsgs = text => { const t = text.trim(); if (!t) return; const p = JSON.parse(t); for (const m of (Array.isArray(p) ? p : [p])) if (m && typeof m === 'object' && !Array.isArray(m)) write({ type: 'message', message: m }); };
let cfg = null, mode = 'streamable-http', sid = null, postUrl = null, sseAc = null, sseReader = null, sseP = null;
const inflight = new Map();
async function openSse() {
  if (postUrl) return postUrl; if (sseP) return sseP;
  sseP = (async () => {
    sseAc = new AbortController();
    const res = await fetch(cfg.url, { method: 'GET', headers: { Accept: 'text/event-stream', ...(cfg.headers || {}) }, signal: sseAc.signal });
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    const reader = res.body.getReader(); sseReader = reader;
    return await new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; reader.cancel().catch(() => {}); reject(new Error('SSE endpoint timeout')); } }, 15000);
      const sse = new Sse(ev => {
        if (ev.event === 'endpoint' && ev.data.trim()) { postUrl = new URL(ev.data.trim(), cfg.url).toString(); if (!done) { done = true; clearTimeout(timer); resolve(postUrl); } }
        else if (!ev.event || ev.event === 'message') { try { emitMsgs(ev.data); } catch {} }
      });
      (async () => {
        try { while (true) { const r = await reader.read(); if (r.done) break; sse.push(r.value); } sse.flush(); if (!done) { done = true; clearTimeout(timer); reject(new Error('SSE closed')); } write({ type: 'closed', error: 'SSE stream ended' }); }
        catch (err) { if (!done) { done = true; clearTimeout(timer); reject(err); } write({ type: 'closed', error: err && err.message ? err.message : String(err) }); }
      })();
    });
  })();
  try { return await sseP; } catch (e) { sseP = null; throw e; }
}
async function handleSend(reqId, message) {
  const ac = new AbortController(); let activeReader = null;
  inflight.set(reqId, async () => { ac.abort(); if (activeReader) await activeReader.cancel().catch(() => {}); });
  try {
    const post = async target => {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', ...(cfg.headers || {}), ...(sid ? { 'Mcp-Session-Id': sid } : {}) };
      const res = await fetch(target, { method: 'POST', headers, body: JSON.stringify(message), signal: ac.signal });
      const s = res.headers.get('mcp-session-id'); if (s) sid = s;
      if ((res.status === 404 || res.status === 405) && mode === 'streamable-http' && message.method === 'initialize') { mode = 'sse'; return post(await openSse()); }
      if (res.status === 202 || res.status === 204) return;
      if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + (await res.text().catch(() => '')).slice(0, 300));
      if ((res.headers.get('content-type') || '').toLowerCase().includes('text/event-stream') && res.body) {
        const reader = res.body.getReader(); activeReader = reader;
        const sse = new Sse(ev => { if (!ev.event || ev.event === 'message') { try { emitMsgs(ev.data); } catch {} } });
        while (true) { const r = await reader.read(); if (r.done) break; sse.push(r.value); } sse.flush();
      } else emitMsgs(await res.text());
    };
    await post(mode === 'sse' ? await openSse() : cfg.url);
    write({ type: 'ack', reqId });
  } catch (err) { write({ type: 'error', reqId, error: err && err.message ? err.message : String(err) }); }
  finally { inflight.delete(reqId); }
}
let buf = ''; process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk; let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue;
    let cmd; try { cmd = JSON.parse(line); } catch { continue; }
    if (cmd.type === 'init') { cfg = cmd; mode = cmd.transport === 'sse' ? 'sse' : 'streamable-http'; write({ type: 'ready' }); }
    else if (cmd.type === 'send' && cfg) void handleSend(cmd.reqId, cmd.message);
    else if (cmd.type === 'cancel') { const fn = inflight.get(cmd.reqId); if (fn) void fn(); }
    else if (cmd.type === 'close') {
      (async () => {
        for (const fn of inflight.values()) await fn().catch(() => {});
        if (sseAc) sseAc.abort(); if (sseReader) await sseReader.cancel().catch(() => {});
        if (sid && mode === 'streamable-http' && cfg) await fetch(cfg.url, { method: 'DELETE', headers: { ...(cfg.headers || {}), 'Mcp-Session-Id': sid }, signal: AbortSignal.timeout(3000) }).catch(() => {});
        process.exit(0);
      })();
    }
  }
});
process.stdin.on('end', () => process.exit(0));`;

async function createWorkspaceHttpProxyTransport(options: HttpMcpTransportOptions): Promise<McpTransportChannel> {
  await options.assertWorkspaceBound?.(options.userId);
  const scope = { userId: options.userId, paths: [] };
  const nodeBin = await options.execution.binary(scope, 'node');
  const child: ChildProcessWithoutNullStreams = await options.execution.spawn(
    nodeBin, ['-e', WORKSPACE_HTTP_PROXY_SCRIPT], { scope, cwd: '/tmp', env: options.execution.baseEnvironment(scope) },
  );
  const messageListeners = new Set<(message: McpJsonRpcMessage) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  const pendingSends = new Map<number, { resolve: () => void; reject: (err: Error) => void; cleanup: () => void }>();
  let nextReqId = 1;
  let closed = false;
  let stderrTail = '';

  const finishClose = (error?: Error) => {
    if (closed) return;
    closed = true;
    const err = error ?? new Error(stderrTail.trim() ? `工作区 HTTP 代理退出：${stderrTail.trim()}` : '工作区 HTTP 代理已关闭');
    for (const p of [...pendingSends.values()]) { p.cleanup(); p.reject(err); }
    pendingSends.clear();
    for (const fn of [...closeListeners]) { try { fn(err); } catch { /* isolate */ } }
    closeListeners.clear();
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4096); });
  child.stdin.on('error', () => undefined);
  child.once('error', err => finishClose(err));
  child.once('close', code => finishClose(new Error(`工作区 MCP 代理已退出（退出码 ${code ?? 'unknown'}）${stderrTail.trim() ? `：${stderrTail.trim()}` : ''}`)));

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
  const reader = readJsonLines(child.stdout, ev => {
    if (ev.type === 'ready') { resolveReady(); return; }
    if (ev.type === 'message' && ev.message && typeof ev.message === 'object') {
      for (const fn of [...messageListeners]) { try { fn(ev.message as McpJsonRpcMessage); } catch { /* isolate */ } }
    } else if (ev.type === 'ack' && typeof ev.reqId === 'number') {
      const p = pendingSends.get(ev.reqId);
      if (p) { pendingSends.delete(ev.reqId); p.cleanup(); p.resolve(); }
    } else if (ev.type === 'error' && typeof ev.reqId === 'number') {
      const p = pendingSends.get(ev.reqId);
      if (p) { pendingSends.delete(ev.reqId); p.cleanup(); p.reject(new Error(typeof ev.error === 'string' ? ev.error : '工作区 MCP 请求失败')); }
    } else if (ev.type === 'closed') {
      finishClose(new Error(typeof ev.error === 'string' ? ev.error : '远程 MCP 连接已关闭'));
    }
  }, err => { rejectReady(err); finishClose(err); });

  const writeLine = (payload: unknown) => {
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) throw new Error('工作区 MCP 代理通道已关闭');
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };
  writeLine({ type: 'init', url: options.url, headers: options.headers, transport: options.transport });

  const readyTimer = setTimeout(() => rejectReady(new Error('工作区 MCP 代理启动超时')), 15_000);
  readyTimer.unref();
  try { await readyPromise; }
  catch (err) { reader.close(); terminateProcess(child); throw err; }
  finally { clearTimeout(readyTimer); }

  return {
    send(message, signal) {
      if (closed) return Promise.reject(new Error('工作区 MCP 代理已关闭'));
      if (signal?.aborted) return Promise.reject(new Error('MCP 请求已取消'));
      const reqId = nextReqId++;
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => { pendingSends.delete(reqId); try { writeLine({ type: 'cancel', reqId }); } catch { /* ignore */ } reject(new Error('MCP 请求已取消')); };
        signal?.addEventListener('abort', onAbort, { once: true });
        pendingSends.set(reqId, { resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) });
        try { writeLine({ type: 'send', reqId, message }); }
        catch (err) { pendingSends.delete(reqId); signal?.removeEventListener('abort', onAbort); reject(err instanceof Error ? err : new Error(String(err))); }
      });
    },
    onMessage: listener => { messageListeners.add(listener); return () => { messageListeners.delete(listener); }; },
    onClose: listener => { if (closed) { listener(); return () => undefined; } closeListeners.add(listener); return () => { closeListeners.delete(listener); }; },
    close() {
      if (closed) return;
      try { writeLine({ type: 'close' }); } catch { /* ignore */ }
      reader.close();
      finishClose(new Error('MCP 连接已关闭'));
      child.stdin.end();
      setTimeout(() => terminateProcess(child), 1500).unref();
    },
  };
}

/** Creates an HTTP/SSE MCP transport routed through the workspace VM (LXD mode) or pinned IPv4 dial (process mode). */
export async function createHttpMcpTransport(options: HttpMcpTransportOptions): Promise<McpTransportChannel> {
  return options.execution.kind === 'vm' ? createWorkspaceHttpProxyTransport(options) : createDirectHttpTransport(options);
}
