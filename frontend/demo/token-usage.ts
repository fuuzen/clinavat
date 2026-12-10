import type { TokenUsageReport, TokenUsageRow } from "../src/types";
import { db } from "./store";

const models = {
  claude: ["claude-opus-5-5", "claude-haiku-5-5"],
  codex: ["gpt-6-sol"],
  antigravity: ["gemini-3.8-flash"],
  pi: ["deepseek-chat"],
};

function parseRange(params: URLSearchParams) {
  const fromParam = params.get("from");
  const toParam = params.get("to");
  if (fromParam || toParam) {
    const now = Date.now();
    const fromMs = fromParam ? Date.parse(fromParam) : now - 30 * 86_400_000;
    const toMs = toParam ? Date.parse(toParam) : now;
    const spanHours = Math.max(1, (toMs - fromMs) / 3_600_000);
    return {
      days: null,
      hours: null,
      from: fromParam ? new Date(fromMs).toISOString() : null,
      to: toParam ? new Date(toMs).toISOString() : null,
      scale: Math.min(spanHours, 90 * 24) / (30 * 24),
      anchorMs: Math.min(toMs, now),
    };
  }
  const hoursParam = params.get("hours");
  if (hoursParam !== null) {
    const hours = Math.max(1, Number(hoursParam) || 24);
    const now = Date.now();
    return {
      days: null,
      hours,
      from: new Date(now - hours * 3_600_000).toISOString(),
      to: null,
      scale: Math.min(hours, 90 * 24) / (30 * 24),
      anchorMs: now,
    };
  }
  const days = Number(params.get("days") ?? 30);
  const now = Date.now();
  return {
    days,
    hours: null,
    from: days ? new Date(now - days * 86_400_000).toISOString() : null,
    to: null,
    scale: days ? Math.min(days, 90) / 30 : 4,
    anchorMs: now,
  };
}

// Deterministic sample figures, scaled by the requested window so changing presets or hours visibly updates them.
export function tokenUsageReport(params: URLSearchParams, userId?: string): TokenUsageReport {
  const { days, hours, from, to, scale, anchorMs } = parseRange(params);
  const users = db.users.filter((user) => !userId || user.id === userId);
  const rows = users.flatMap((user, userIndex) => db.slots.flatMap((slot, slotIndex) =>
    models[slot.engine].map((model, modelIndex): TokenUsageRow => {
      const base = Math.max(120, Math.round((180_000 + 90_000 * slotIndex) * scale / (1 + userIndex + modelIndex * 3)));
      const cost = slot.engine === "claude" ? base * (modelIndex ? 0.0000012 : 0.000011) : null;
      return {
        user_id: user.id, username: user.username, slot_id: slot.id, slot_label: slot.label, engine: slot.engine, model,
        input_tokens: Math.round(base * 0.18), cache_read_tokens: Math.round(base * 0.7), cache_write_tokens: Math.round(base * 0.06),
        output_tokens: Math.round(base * 0.06), reasoning_tokens: slot.engine === "codex" ? Math.round(base * 0.02) : 0,
        cost_usd: cost ?? base * 0.0000035, unpriced: 0,
        last_used_at: new Date(anchorMs - (slotIndex + 1) * 600_000).toISOString().replace("T", " ").slice(0, 19),
      };
    })));
  return { days, hours, from, to, priceSnapshotDate: "2026-11-10", rows };
}
