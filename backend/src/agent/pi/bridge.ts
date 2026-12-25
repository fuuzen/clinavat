import { callHubTool, externalMcpServersFor } from '../orchestration-tools.js';
import type { HubToolResult, RunServices } from '../types.js';
import { unansweredNotice, type UserInputQuestion } from '../user-input.js';

export interface PiUiRequest {
  type: 'extension_ui_request';
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
}

type ReplyFn = (response: Record<string, unknown>) => void;

/** Pi tool results only support text and image blocks; convert audio blocks to explicit text placeholders so they are never silently dropped. */
function normalizePiToolResult(result: HubToolResult): HubToolResult {
  if (!result.content?.some(item => item.type === 'audio')) return result;
  return {
    ...result,
    content: result.content.map(item => {
      if (item.type !== 'audio') return item;
      const bytes = item.bytes ?? Math.max(1, Math.floor((item.data.length * 3) / 4));
      const kib = Math.max(1, Math.ceil(bytes / 1024));
      return { type: 'text', text: `[音频 ${item.mimeType}，约 ${kib} KiB]` };
    }),
  };
}

function parseQuestions(raw: unknown): UserInputQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item, index): UserInputQuestion[] => {
    if (!item || typeof item !== 'object') return [];
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === 'string' ? obj.question.trim() : '';
    if (!question) return [];
    const options = Array.isArray(obj.options)
      ? obj.options.flatMap(opt => {
        if (!opt || typeof opt !== 'object') return [];
        const label = typeof (opt as Record<string, unknown>).label === 'string' ? String((opt as Record<string, unknown>).label).trim() : '';
        if (!label) return [];
        const description = typeof (opt as Record<string, unknown>).description === 'string' ? String((opt as Record<string, unknown>).description) : '';
        return [{ label, description }];
      })
      : [];
    return [{
      id: `q${index + 1}`,
      header: typeof obj.header === 'string' && obj.header.trim() ? obj.header.trim() : `问题 ${index + 1}`,
      question,
      options,
      multiSelect: Boolean(obj.multiSelect),
    }];
  });
}

/**
 * Handles Pi RPC `extension_ui_request` dialogs emitted by our Clinavat extension.
 * Fire-and-forget UI notifications (`notify`, `setStatus`, `setWidget`, `setTitle`) need no reply.
 */
export async function handlePiUiRequest(
  request: PiUiRequest,
  services: RunServices,
  signal: AbortSignal,
  reply: ReplyFn,
): Promise<void> {
  const { id, method } = request;
  if (!['confirm', 'input', 'select', 'editor'].includes(method)) return;
  const title = typeof request.title === 'string' ? request.title : '';

  if (method === 'confirm' && title.startsWith('CLINAVAT_APPROVAL:')) {
    try {
      const payload = JSON.parse(title.slice('CLINAVAT_APPROVAL:'.length)) as { tool?: string; input?: Record<string, unknown> };
      const tool = typeof payload.tool === 'string' ? payload.tool : 'Tool';
      const input = payload.input && typeof payload.input === 'object' ? payload.input : {};
      if (tool === 'Bash') await services.verifyShell();
      const decision = await services.approve(tool, input, signal);
      reply({ type: 'extension_ui_response', id, confirmed: decision.decision === 'allow' });
    } catch {
      reply({ type: 'extension_ui_response', id, confirmed: false });
    }
    return;
  }

  if (method === 'input' && title.startsWith('CLINAVAT_QUESTION:')) {
    try {
      const payload = JSON.parse(title.slice('CLINAVAT_QUESTION:'.length)) as { questions?: unknown };
      const questions = parseQuestions(payload.questions);
      if (!questions.length) {
        reply({ type: 'extension_ui_response', id, value: '没有可展示的问题。' });
        return;
      }
      const outcome = await services.ask(questions, signal);
      if (outcome.status === 'answered') {
        const lines = questions.map(q => {
          const answer = outcome.answers[q.question] ?? outcome.answers[q.id] ?? '';
          return `${q.question}\n答：${answer || '（未填写）'}`;
        });
        reply({ type: 'extension_ui_response', id, value: lines.join('\n\n') });
      } else {
        reply({ type: 'extension_ui_response', id, value: unansweredNotice(outcome) });
      }
    } catch {
      reply({ type: 'extension_ui_response', id, cancelled: true });
    }
    return;
  }

  if (method === 'input' && title.startsWith('CLINAVAT_HUB_TOOL:')) {
    try {
      const payload = JSON.parse(title.slice('CLINAVAT_HUB_TOOL:'.length)) as { name?: string; args?: unknown };
      const rawName = String(payload.name ?? '');
      const sep = rawName.indexOf('__');
      let result;
      if (sep > 0 && sep + 2 < rawName.length && services.config.mcp) {
        const slug = rawName.slice(0, sep);
        const toolName = rawName.slice(sep + 2);
        const isExternal = externalMcpServersFor(services.config, services.context).some(entry => entry.server.slug === slug);
        result = isExternal
          ? await services.config.mcp.callTool(services, slug, toolName, payload.args ?? {}, signal)
          : await callHubTool(services, rawName, payload.args ?? {}, signal);
      } else {
        result = await callHubTool(services, rawName, payload.args ?? {}, signal);
      }
      reply({ type: 'extension_ui_response', id, value: JSON.stringify(normalizePiToolResult(result)) });
    } catch (error) {
      reply({
        type: 'extension_ui_response',
        id,
        value: JSON.stringify({ text: error instanceof Error ? error.message : '平台工具调用失败', isError: true }),
      });
    }
    return;
  }

  reply({ type: 'extension_ui_response', id, cancelled: true });
}
