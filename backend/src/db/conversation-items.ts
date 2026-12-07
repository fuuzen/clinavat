import type { ActivityItem } from '../conversation.js';

export const truncatedBanner = '[此前输出已截断]\n';
const imageDataOmitted = '[图片数据已省略]';

export function sanitizeBase64InText(text: string): string {
  if (text.length <= 1024 || (!text.includes('base64') && !text.includes('data:image/') && !text.includes('"}}]'))) {
    return text;
  }
  let next = text.replace(
    /(data:image\/[a-zA-Z0-9.+-]+;base64,)[A-Za-z0-9+/=\s]{256,}/g,
    `$1${imageDataOmitted}`,
  );
  if (next.includes('base64')) {
    next = next.replace(
      /("type"\s*:\s*"base64"[\s\S]{0,200}?"data"\s*:\s*")[A-Za-z0-9+/=\s]{256,}("|$)/g,
      `$1${imageDataOmitted}$2`,
    );
    next = next.replace(
      /("data"\s*:\s*")[A-Za-z0-9+/=\s]{256,}("[\s\S]{0,200}?"type"\s*:\s*"base64")/g,
      `$1${imageDataOmitted}$2`,
    );
  }
  // Legacy rows may contain a truncated base64 PNG tail right after the truncation banner.
  if (next.startsWith(truncatedBanner) && (next.includes('"}}]') || next.includes('"type":"image"') || next.includes('"base64"'))) {
    next = next.replace(/^(\[此前输出已截断\]\n)[A-Za-z0-9+/=]{2048,}/, `$1${imageDataOmitted}`);
  }
  return next;
}

function sanitizeStructuredValue(value: unknown, depth = 0): unknown {
  if (depth > 8 || value == null) return value;
  if (typeof value === 'string') return sanitizeBase64InText(value);
  if (Array.isArray(value)) return value.map(item => sanitizeStructuredValue(item, depth + 1));
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.type === 'base64' && typeof record.data === 'string' && record.data.length > 256) {
      return { ...record, data: imageDataOmitted };
    }
    let changed = false;
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const sanitized = sanitizeStructuredValue(entry, depth + 1);
      if (sanitized !== entry) changed = true;
      copy[key] = sanitized;
    }
    return changed ? copy : value;
  }
  return value;
}

export function sanitizeToolOutput(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return sanitizeBase64InText(value);
  return sanitizeBase64InText(JSON.stringify(sanitizeStructuredValue(value)));
}

export function sanitizeTurnItems(items: ActivityItem[]): ActivityItem[] {
  return items.map(item => {
    if (item.kind !== 'tool' || !item.tool?.output) return item;
    const output = sanitizeBase64InText(item.tool.output);
    return output === item.tool.output ? item : { ...item, tool: { ...item.tool, output } };
  });
}

function slimAgentToolInput(input: unknown): unknown {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  const slim: Record<string, string> = {};
  if (typeof record.name === 'string' && record.name) slim.name = record.name;
  if (typeof record.agent === 'string' && record.agent) slim.agent = record.agent;
  return Object.keys(slim).length ? slim : undefined;
}

function extractTextPreview(items: ActivityItem[], limit = 400): string {
  const texts = items.filter(item => item.kind === 'text' && item.text?.trim());
  const preferred = texts.filter(item => item.final);
  const joined = (preferred.length ? preferred : texts).map(item => item.text!.trim()).join('\n');
  return joined.length > limit ? joined.slice(0, limit) : joined;
}

function hasDisplayableActivity(items: ActivityItem[]): boolean {
  return items.some(item => item.kind !== 'steer' && !item.final && !(item.kind === 'reasoning' && !item.text?.trim()));
}

/** Retains only structural markers and tiny previews needed before a collapsed historical turn is expanded. */
export function summarizeTurnItems(items: ActivityItem[], options: { isReport: boolean; needsPreview: boolean }): ActivityItem[] {
  const hasSteer = items.some(item => item.kind === 'steer');
  if (options.isReport) {
    const result: ActivityItem[] = [];
    for (const item of items) {
      if (item.kind === 'steer') {
        result.push(item);
      } else if (item.kind === 'tool' && item.tool) {
        result.push({
          id: item.id,
          kind: 'tool',
          tool: {
            id: item.tool.id,
            name: item.tool.name,
            status: item.tool.status,
            agent: item.tool.agent,
            input: slimAgentToolInput(item.tool.input),
          },
        });
      }
    }
    return result;
  }
  if (hasSteer) {
    const result: ActivityItem[] = [];
    let segmentItems: ActivityItem[] = [];
    let segmentIndex = 0;
    const flushSegment = () => {
      const displayable = hasDisplayableActivity(segmentItems);
      const preview = extractTextPreview(segmentItems);
      if (displayable || preview) {
        result.push({
          id: `summary:${segmentIndex}`,
          kind: 'text',
          text: preview || ' ',
          final: !displayable,
        });
      }
      segmentItems = [];
      segmentIndex += 1;
    };
    for (const item of items) {
      if (item.kind === 'steer') {
        flushSegment();
        result.push(item);
      } else {
        segmentItems.push(item);
      }
    }
    flushSegment();
    return result;
  }
  if (options.needsPreview) {
    const preview = extractTextPreview(items);
    if (preview) return [{ id: 'summary:0', kind: 'text', text: preview }];
  }
  return [];
}
