import { randomUUID } from 'node:crypto';
import { piUsage } from '../../token-usage/meters.js';
import type { RunServices } from '../types.js';

const TEXT_LIMIT = 8 * 1024 * 1024;
const OUTPUT_LIMIT = 128 * 1024;

function normalizeToolDisplay(toolName: string, args: Record<string, unknown>): { tool: string; input: Record<string, unknown> } {
  switch (toolName) {
    case 'read':
      return { tool: 'Read', input: { file_path: args.path, ...(args.offset ? { offset: args.offset } : {}), ...(args.limit ? { limit: args.limit } : {}) } };
    case 'write':
      return { tool: 'Write', input: { file_path: args.path, content: args.content } };
    case 'edit':
      return { tool: 'Edit', input: { file_path: args.path, old_string: args.oldText, new_string: args.newText } };
    case 'bash':
      return { tool: 'Bash', input: { command: args.command, ...(args.timeout ? { timeout: args.timeout } : {}) } };
    case 'grep':
      return { tool: 'Grep', input: { pattern: args.pattern, ...(args.path ? { path: args.path } : {}), ...(args.glob ? { glob: args.glob } : {}) } };
    case 'find':
      return { tool: 'Glob', input: { pattern: args.pattern, ...(args.path ? { path: args.path } : {}) } };
    case 'ls':
      return { tool: 'LS', input: { path: args.path ?? '.' } };
    case 'ask_user':
      return { tool: 'AskUserQuestion', input: args };
    default:
      return { tool: toolName, input: args };
  }
}

function extractToolText(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map(item => (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') ? (item as { text: string }).text : '')
    .filter(Boolean)
    .join('\n');
  return text ? text.slice(0, OUTPUT_LIMIT) : undefined;
}

/**
 * Translates Pi RPC session events into Clinavat's web activity/tool/usage stream.
 * Splits text and thinking segments at tool boundaries and mid-turn steers.
 */
export class PiStream {
  private turnKey = randomUUID();
  private steerEpoch = 0;
  private segment = 0;
  private segmentOpen = false;
  private thinking = 0;
  private thinkingOpen = false;
  private textSize = 0;
  private texts = new Map<string, string>();
  private lastTextId: string | undefined;
  private retryId = '';
  private retryReason = '';
  private retryAttempts = 0;
  private compactionId = '';
  lastError: string | null = null;
  private textOverflowed = false;

  constructor(
    private readonly services: RunServices,
    private readonly modelId: string,
    private readonly contextWindow: number | null,
    private readonly onOverflow: () => void,
  ) {}

  reset(): void {
    this.turnKey = randomUUID();
    this.steerEpoch = 0;
    this.segment = 0;
    this.thinking = 0;
    this.segmentOpen = false;
    this.thinkingOpen = false;
    this.textSize = 0;
    this.texts.clear();
    this.lastTextId = undefined;
    this.retryId = '';
    this.retryReason = '';
    this.retryAttempts = 0;
    this.compactionId = '';
    this.lastError = null;
    this.textOverflowed = false;
  }

  steer(): void {
    this.steerEpoch += 1;
    this.segment = 0;
    this.thinking = 0;
    this.segmentOpen = false;
    this.thinkingOpen = false;
    this.texts.clear();
    this.lastTextId = undefined;
  }

  private breakBlocks(): void {
    this.segmentOpen = false;
    this.thinkingOpen = false;
  }

  private append(kind: 'text' | 'reasoning', text: string): void {
    if (!text || this.textOverflowed) return;
    if (this.textSize + text.length > TEXT_LIMIT) {
      this.textOverflowed = true;
      this.onOverflow();
      return;
    }
    this.textSize += text.length;
    const prefix = this.steerEpoch ? `s${this.steerEpoch}:` : '';
    if (kind === 'text') {
      if (!this.segmentOpen) { this.segment++; this.segmentOpen = true; }
      const id = `${this.turnKey}:${prefix}text:${this.segment}`;
      this.texts.set(id, (this.texts.get(id) ?? '') + text);
      this.lastTextId = id;
      this.services.event('activity', { id, kind: 'text', text, append: true });
    } else {
      if (!this.thinkingOpen) { this.thinking++; this.thinkingOpen = true; }
      this.services.event('activity', { id: `${this.turnKey}:${prefix}thinking:${this.thinking}`, kind: 'reasoning', text, append: true });
    }
  }

  observe(event: Record<string, any>): void {
    switch (event.type) {
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (!update || typeof update !== 'object') return;
        if (update.type === 'text_delta' && typeof update.delta === 'string') {
          this.append('text', update.delta);
        } else if (update.type === 'thinking_delta' && typeof update.delta === 'string') {
          this.append('reasoning', update.delta);
        }
        return;
      }
      case 'tool_execution_start': {
        this.breakBlocks();
        const args = event.args && typeof event.args === 'object' ? event.args as Record<string, unknown> : {};
        const { tool, input } = normalizeToolDisplay(String(event.toolName ?? 'tool'), args);
        this.services.event('tool', { id: String(event.toolCallId ?? randomUUID()), tool, input, status: 'running' });
        return;
      }
      case 'tool_execution_update': {
        const args = event.args && typeof event.args === 'object' ? event.args as Record<string, unknown> : {};
        const { tool, input } = normalizeToolDisplay(String(event.toolName ?? 'tool'), args);
        const output = extractToolText(event.partialResult);
        this.services.event('tool', {
          id: String(event.toolCallId ?? randomUUID()), tool, input, status: 'running',
          ...(output !== undefined ? { output } : {}),
        });
        return;
      }
      case 'tool_execution_end': {
        const args = event.args && typeof event.args === 'object' ? event.args as Record<string, unknown> : {};
        const { tool, input } = normalizeToolDisplay(String(event.toolName ?? 'tool'), args);
        const output = extractToolText(event.result);
        this.services.event('tool', {
          id: String(event.toolCallId ?? randomUUID()), tool, input,
          status: event.isError ? 'failed' : 'completed',
          ...(output !== undefined ? { output } : {}),
        });
        return;
      }
      case 'auto_retry_start': {
        this.retryId ||= `retry:${randomUUID()}`;
        this.retryAttempts = Number(event.attempt) || this.retryAttempts + 1;
        const max = Number(event.maxAttempts) ? `/${Number(event.maxAttempts)}` : '';
        const wait = Math.ceil(Number(event.delayMs) / 1000);
        this.retryReason = typeof event.errorMessage === 'string' && event.errorMessage.trim()
          ? event.errorMessage.trim().slice(0, 160) : 'API 请求失败';
        this.services.event('activity', {
          id: this.retryId, kind: 'notice',
          text: `${this.retryReason}，${wait > 0 ? `${wait} 秒后` : ''}进行第 ${this.retryAttempts}${max} 次重试`,
        });
        return;
      }
      case 'auto_retry_end': {
        if (!this.retryId) return;
        const ok = Boolean(event.success);
        this.services.event('activity', {
          id: this.retryId, kind: 'notice',
          text: ok
            ? `${this.retryReason}，第 ${this.retryAttempts} 次重试后已恢复`
            : `${this.retryReason}，重试 ${this.retryAttempts} 次后仍失败${event.finalError ? `：${String(event.finalError).slice(0, 160)}` : ''}`,
        });
        this.retryId = '';
        this.retryAttempts = 0;
        return;
      }
      case 'compaction_start': {
        this.compactionId = `compact:${randomUUID()}`;
        this.services.event('activity', { id: this.compactionId, kind: 'notice', text: '正在压缩对话上下文…' });
        return;
      }
      case 'compaction_end': {
        const id = this.compactionId || `compact:${randomUUID()}`;
        const text = event.aborted ? '上下文压缩已取消'
          : event.errorMessage ? `上下文压缩失败：${String(event.errorMessage).slice(0, 200)}`
            : '对话上下文压缩完成';
        this.services.event('activity', { id, kind: 'notice', text });
        this.compactionId = '';
        return;
      }
      case 'message_end': {
        const message = event.message;
        if (!message || message.role !== 'assistant') return;
        if (message.stopReason === 'error' && typeof message.errorMessage === 'string' && message.errorMessage.trim()) {
          this.lastError = message.errorMessage.trim();
        }
        const model = typeof message.model === 'string' && message.model.trim() ? message.model.trim() : this.modelId;
        const record = piUsage(model, message.usage);
        if (record) {
          const contextTokens = record.inputTokens + record.cacheReadTokens + record.cacheWriteTokens;
          this.services.recordTokenUsage({
            records: [record],
            contextTokens: contextTokens > 0 ? contextTokens : null,
            contextWindow: this.contextWindow,
            contextModel: model,
          });
        }
        return;
      }
    }
  }

  finish(): string {
    const output = this.lastTextId ? this.texts.get(this.lastTextId)?.trim() ?? '' : '';
    if (this.lastTextId && output) {
      this.services.event('activity', { id: this.lastTextId, kind: 'text', text: this.texts.get(this.lastTextId), final: true });
    }
    this.texts.clear();
    this.lastTextId = undefined;
    this.textSize = 0;
    this.steerEpoch = 0;
    return output;
  }
}
