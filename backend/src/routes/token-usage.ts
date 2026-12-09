import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import type { Context } from '../context.js';
import { HttpError } from '../models.js';
import type { UsageWindow } from '../token-usage/ledger.js';

const isoInstant = z.iso.datetime({ offset: true });
const usageQuery = z.object({
  days: z.coerce.number().int().min(0).max(3650).optional(),
  hours: z.coerce.number().int().min(1).max(87_600).optional(),
  from: isoInstant.optional(),
  to: isoInstant.optional(),
}).strict();
const perMillion = z.number().finite().min(0).max(100_000);
const override = z.object({
  model: z.string().trim().min(1).max(200), input: perMillion, cacheRead: perMillion.nullable(),
  cacheWrite: perMillion.nullable(), output: perMillion,
}).strict();

// Timestamps follow SQLite's UTC `datetime('now')` second-resolution format.
function toSqliteUtc(ms: number, rounding: 'floor' | 'ceil'): string {
  const seconds = rounding === 'ceil' ? Math.ceil(ms / 1000) : Math.floor(ms / 1000);
  return new Date(seconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

interface ResolvedUsageWindow {
  days: number | null;
  hours: number | null;
  from: string | null;
  to: string | null;
  window: UsageWindow;
}

// Accepts either relative `days`/`hours` or explicit ISO-8601 `from`/`to` bounds; omitting all defaults to 30 days.
function resolveWindow(rawQuery: unknown): ResolvedUsageWindow {
  const query = usageQuery.parse(rawQuery);
  const hasRange = query.from !== undefined || query.to !== undefined;
  const hasDays = query.days !== undefined;
  const hasHours = query.hours !== undefined;
  if ((hasDays && hasHours) || (hasRange && (hasDays || hasHours))) {
    throw new HttpError(400, '不能同时指定相对时间范围与自定义起止时间');
  }
  if (hasRange) {
    const fromMs = query.from ? Date.parse(query.from) : null;
    const toMs = query.to ? Date.parse(query.to) : null;
    if ((fromMs !== null && !Number.isFinite(fromMs)) || (toMs !== null && !Number.isFinite(toMs))) {
      throw new HttpError(400, '时间格式无效');
    }
    if (fromMs !== null && toMs !== null && toMs <= fromMs) {
      throw new HttpError(400, '结束时间必须晚于开始时间');
    }
    return {
      days: null,
      hours: null,
      from: fromMs !== null ? new Date(fromMs).toISOString() : null,
      to: toMs !== null ? new Date(toMs).toISOString() : null,
      window: {
        since: fromMs !== null ? toSqliteUtc(fromMs, 'ceil') : null,
        until: toMs !== null ? toSqliteUtc(toMs, 'ceil') : null,
      },
    };
  }
  if (hasHours) {
    const sinceMs = Date.now() - query.hours! * 3_600_000;
    return {
      days: null,
      hours: query.hours!,
      from: new Date(sinceMs).toISOString(),
      to: null,
      window: { since: toSqliteUtc(sinceMs, 'floor'), until: null },
    };
  }
  const days = query.days ?? 30;
  if (!days) {
    return { days: 0, hours: null, from: null, to: null, window: { since: null, until: null } };
  }
  const sinceMs = Date.now() - days * 86_400_000;
  return {
    days,
    hours: null,
    from: new Date(sinceMs).toISOString(),
    to: null,
    window: { since: toSqliteUtc(sinceMs, 'floor'), until: null },
  };
}

export function tokenUsageRoutes(app: FastifyInstance, context: Context) {
  const { tokenUsage, prices } = context;
  const reportFor = (rawQuery: unknown, userId?: string) => {
    const resolved = resolveWindow(rawQuery);
    return {
      days: resolved.days,
      hours: resolved.hours,
      from: resolved.from,
      to: resolved.to,
      priceSnapshotDate: prices.info().date,
      rows: tokenUsage.report(resolved.window, userId),
    };
  };
  app.get('/api/token-usage', async request => reportFor(request.query, request.user.id));
  app.get('/api/admin/token-usage', async request => {
    requireAdmin(request);
    return reportFor(request.query);
  });
  const priceList = () => ({ snapshot: prices.info(), entries: prices.entries(), unpricedModels: tokenUsage.unpricedModels() });
  app.get('/api/admin/model-prices', async request => {
    requireAdmin(request);
    return priceList();
  });
  // LiteLLM's price list format; the page sends only OpenAI, Anthropic, and Gemini entries to stay within request limits.
  app.put('/api/admin/model-prices/snapshot', async request => {
    requireAdmin(request);
    prices.importLiteLLM(request.body);
    return priceList();
  });
  app.delete('/api/admin/model-prices/snapshot', async request => {
    requireAdmin(request);
    prices.restoreBundled();
    return priceList();
  });
  app.put('/api/admin/model-prices/overrides', async request => {
    requireAdmin(request);
    const input = override.parse(request.body);
    prices.setOverride(input.model, [input.input, input.cacheRead, input.cacheWrite, input.output]);
    return priceList();
  });
  app.delete('/api/admin/model-prices/overrides', async request => {
    requireAdmin(request);
    const { model } = z.object({ model: z.string().trim().min(1).max(200) }).strict().parse(request.query);
    prices.setOverride(model, null);
    return priceList();
  });
}
