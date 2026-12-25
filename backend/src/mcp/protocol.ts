import {
  MCP_PROTOCOL_VERSION,
  computeToolFingerprint,
  sanitizeToolSchemaForCompat,
  type McpCallToolResult,
  type McpContentBlock,
  type McpDiscoveredTool,
  type McpToolAnnotations,
} from './types.js';

export interface SseEvent { event?: string; data: string; id?: string; retry?: number }

const MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024;
const MAX_LIST_TOOLS_PAGES = 10;
const MAX_LIST_TOOLS_TOTAL = 500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TOOL_TIMEOUT_MS = 120_000;

/**
 * Streaming Server-Sent Events parser built on `TextDecoder({ stream: true })`.
 * Handles multi-byte UTF-8 boundaries, `\r\n`/`\n`/`\r` line endings, multiline `data:` fields, and `:` comments.
 */
export class SseEventParser {
  private readonly decoder = new TextDecoder('utf-8');
  private lineBuffer = '';
  private trailingCr = false;
  private eventType: string | undefined;
  private dataLines: string[] = [];
  private lastEventId: string | undefined;
  private retryMs: number | undefined;

  constructor(private readonly onEvent: (event: SseEvent) => void) {}

  push(chunk: Uint8Array | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    if (text) this.consumeText(text);
  }

  flush(): void {
    const tail = this.decoder.decode();
    if (tail) this.consumeText(tail);
    if (this.trailingCr || this.lineBuffer.length > 0) {
      this.trailingCr = false;
      this.processLine(this.lineBuffer);
      this.lineBuffer = '';
    }
    this.dispatch();
  }

  private consumeText(text: string): void {
    let start = 0;
    if (this.trailingCr) {
      this.trailingCr = false;
      if (text.startsWith('\n')) start = 1;
      this.processLine(this.lineBuffer);
      this.lineBuffer = '';
    }
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (ch !== '\n' && ch !== '\r') continue;
      this.lineBuffer += text.slice(start, i);
      if (this.lineBuffer.length > MAX_SSE_BUFFER_CHARS) throw new Error('SSE 单行长度超过 8 MiB 上限');
      if (ch === '\r' && i + 1 >= text.length) {
        this.trailingCr = true;
      } else {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        this.processLine(this.lineBuffer);
        this.lineBuffer = '';
      }
      start = i + 1;
    }
    if (start < text.length) {
      this.lineBuffer += text.slice(start);
      if (this.lineBuffer.length > MAX_SSE_BUFFER_CHARS) throw new Error('SSE 单行长度超过 8 MiB 上限');
    }
  }

  private processLine(line: string): void {
    if (line === '') { this.dispatch(); return; }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventType = value;
    else if (field === 'data') this.dataLines.push(value);
    else if (field === 'id' && !value.includes('\0')) this.lastEventId = value;
    else if (field === 'retry' && /^\d+$/.test(value)) this.retryMs = Number(value);
  }

  private dispatch(): void {
    if (!this.dataLines.length) { this.eventType = undefined; this.retryMs = undefined; return; }
    const event: SseEvent = {
      ...(this.eventType ? { event: this.eventType } : {}),
      data: this.dataLines.join('\n'),
      ...(this.lastEventId !== undefined ? { id: this.lastEventId } : {}),
      ...(this.retryMs !== undefined ? { retry: this.retryMs } : {}),
    };
    this.eventType = undefined;
    this.dataLines = [];
    this.retryMs = undefined;
    this.onEvent(event);
  }
}

export interface McpJsonRpcMessage {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpTransportChannel {
  send(message: McpJsonRpcMessage, signal?: AbortSignal): Promise<void>;
  onMessage(listener: (message: McpJsonRpcMessage) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): Promise<void> | void;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'MCP 请求已取消');
  err.name = 'AbortError';
  return err;
}

function parseToolAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  if (typeof obj.title === 'string') out.title = obj.title;
  if (typeof obj.readOnlyHint === 'boolean') out.readOnlyHint = obj.readOnlyHint;
  if (typeof obj.destructiveHint === 'boolean') out.destructiveHint = obj.destructiveHint;
  if (typeof obj.idempotentHint === 'boolean') out.idempotentHint = obj.idempotentHint;
  if (typeof obj.openWorldHint === 'boolean') out.openWorldHint = obj.openWorldHint;
  return Object.keys(out).length ? out : undefined;
}

function parseContentBlocks(raw: unknown): McpContentBlock[] {
  if (!Array.isArray(raw)) return [];
  const blocks: McpContentBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const b = item as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') blocks.push({ type: 'text', text: b.text });
    else if ((b.type === 'image' || b.type === 'audio') && typeof b.data === 'string' && typeof b.mimeType === 'string') {
      blocks.push({ type: b.type, data: b.data, mimeType: b.mimeType });
    } else if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
      const r = b.resource as Record<string, unknown>;
      if (typeof r.uri === 'string') {
        blocks.push({
          type: 'resource',
          resource: {
            uri: r.uri,
            ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType } : {}),
            ...(typeof r.text === 'string' ? { text: r.text } : {}),
            ...(typeof r.blob === 'string' ? { blob: r.blob } : {}),
          },
        });
      }
    }
  }
  return blocks;
}

/** Transport-agnostic MCP JSON-RPC 2.0 client session (`initialize`, `ping`, paginated `tools/list`, cancellable `tools/call`). */
export class McpJsonRpcSession {
  private nextId = 1;
  private closed = false;
  private closeError?: Error;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly unsubMessage: () => void;
  private readonly unsubClose: () => void;
  private readonly notificationListeners = new Set<(method: string, params: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  serverInfo?: { name?: string; version?: string };
  protocolVersion = MCP_PROTOCOL_VERSION;

  constructor(private readonly channel: McpTransportChannel) {
    this.unsubMessage = channel.onMessage(message => this.handleIncoming(message));
    this.unsubClose = channel.onClose(error => this.handleClosed(error));
  }

  get isClosed(): boolean { return this.closed; }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  onClose(listener: (error?: Error) => void): () => void {
    if (this.closed) { listener(this.closeError); return () => undefined; }
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  async initialize(signal?: AbortSignal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<McpInitializeResult> {
    const raw = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'clinavat', version: '1.0.0' },
    }, signal, timeoutMs) as Record<string, unknown> | undefined;
    const result: McpInitializeResult = {
      protocolVersion: typeof raw?.protocolVersion === 'string' ? raw.protocolVersion : MCP_PROTOCOL_VERSION,
      capabilities: raw?.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities as Record<string, unknown> : {},
      ...(raw?.serverInfo && typeof raw.serverInfo === 'object' ? { serverInfo: raw.serverInfo as { name?: string; version?: string } } : {}),
    };
    this.protocolVersion = result.protocolVersion;
    this.serverInfo = result.serverInfo;
    await this.notify('notifications/initialized', {}, signal);
    return result;
  }

  async ping(signal?: AbortSignal, timeoutMs = 10_000): Promise<void> {
    await this.request('ping', {}, signal, timeoutMs);
  }

  async listTools(signal?: AbortSignal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<McpDiscoveredTool[]> {
    const tools: McpDiscoveredTool[] = [];
    const seenNames = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_TOOLS_PAGES && tools.length < MAX_LIST_TOOLS_TOTAL; page++) {
      const raw = await this.request('tools/list', cursor ? { cursor } : {}, signal, timeoutMs) as Record<string, unknown> | undefined;
      for (const entry of Array.isArray(raw?.tools) ? raw.tools : []) {
        if (tools.length >= MAX_LIST_TOOLS_TOTAL) break;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const item = entry as Record<string, unknown>;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);
        const description = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined;
        const inputSchema = sanitizeToolSchemaForCompat(item.inputSchema);
        const annotations = parseToolAnnotations(item.annotations);
        tools.push({
          name, ...(description ? { description } : {}), inputSchema, ...(annotations ? { annotations } : {}),
          fingerprint: computeToolFingerprint({ name, description, inputSchema, annotations }),
        });
      }
      const nextCursor = typeof raw?.nextCursor === 'string' && raw.nextCursor ? raw.nextCursor : undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs = DEFAULT_CALL_TOOL_TIMEOUT_MS): Promise<McpCallToolResult> {
    const raw = await this.request('tools/call', { name, arguments: args }, signal, timeoutMs) as Record<string, unknown> | undefined;
    return {
      content: parseContentBlocks(raw?.content),
      ...(raw?.isError ? { isError: true } : {}),
      ...(raw?.structuredContent !== undefined ? { structuredContent: raw.structuredContent } : {}),
    };
  }

  async notify(method: string, params?: unknown, signal?: AbortSignal): Promise<void> {
    if (this.closed) throw this.closeError ?? new Error('MCP 连接已关闭');
    await this.channel.send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }, signal);
  }

  request(method: string, params?: unknown, signal?: AbortSignal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(this.closeError ?? new Error('MCP 连接已关闭'));
    if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));

    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const sendCancel = (reason: string) => {
        if (!this.closed) {
          void this.channel.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } }).catch(() => undefined);
        }
      };
      const onAbort = () => { const err = createAbortError(signal?.reason); sendCancel(err.message); finish(err); };
      const timer = setTimeout(() => { const err = new Error(`MCP 请求超时（${method}，${timeoutMs}ms）`); sendCancel(err.message); finish(err); }, timeoutMs);
      timer.unref();
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      const finish = (err?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pending.delete(id);
        if (err) reject(err); else resolve(value);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve: v => finish(undefined, v), reject: e => finish(e), cleanup });
      this.channel.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, signal)
        .catch(error => finish(error instanceof Error ? error : new Error(String(error))));
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.handleClosed(new Error('MCP 连接已关闭'));
    await Promise.resolve(this.channel.close()).catch(() => undefined);
  }

  private handleIncoming(message: McpJsonRpcMessage): void {
    if (message.id !== undefined && message.id !== null && typeof message.method !== 'string') {
      const pending = this.pending.get(typeof message.id === 'number' ? message.id : Number(message.id));
      if (!pending) return;
      if (message.error) pending.reject(new Error(message.error.message || `MCP 错误（${message.error.code}）`));
      else pending.resolve(message.result);
      return;
    }
    if (typeof message.method !== 'string') return;
    if (message.id === undefined || message.id === null) {
      for (const listener of this.notificationListeners) { try { listener(message.method, message.params); } catch { /* isolate */ } }
      return;
    }
    const reply: McpJsonRpcMessage = message.method === 'ping'
      ? { jsonrpc: '2.0', id: message.id, result: {} }
      : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Unsupported client method: ${message.method}` } };
    void this.channel.send(reply).catch(() => undefined);
  }

  private handleClosed(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error ?? new Error('MCP 连接已断开');
    this.unsubMessage();
    this.unsubClose();
    for (const pending of [...this.pending.values()]) { pending.cleanup(); pending.reject(this.closeError); }
    this.pending.clear();
    for (const listener of [...this.closeListeners]) { try { listener(this.closeError); } catch { /* isolate */ } }
    this.closeListeners.clear();
  }
}
