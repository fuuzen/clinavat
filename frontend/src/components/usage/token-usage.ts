import type { TokenUsageReport, TokenUsageRow } from "../../types";

export interface UsageTotals {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  total: number;
  cost: number;
  unpriced: number;
  lastUsedAt: string;
}

export type UsagePeriodKey = "1h" | "6h" | "24h" | "7d" | "30d" | "90d" | "all" | "custom";

export interface UsagePeriodOption {
  key: UsagePeriodKey;
  label: string;
  query?: { hours: number } | { days: number };
}

export const usagePeriods: UsagePeriodOption[] = [
  { key: "1h", label: "近 1 小时", query: { hours: 1 } },
  { key: "6h", label: "近 6 小时", query: { hours: 6 } },
  { key: "24h", label: "近 24 小时", query: { hours: 24 } },
  { key: "7d", label: "近 7 天", query: { days: 7 } },
  { key: "30d", label: "近 30 天", query: { days: 30 } },
  { key: "90d", label: "近 90 天", query: { days: 90 } },
  { key: "all", label: "全部", query: { days: 0 } },
  { key: "custom", label: "自定义时间" },
];

export interface CustomUsageRange {
  startDate: string;
  startHour: number;
  endDate: string;
  endHour: number;
  untilNow: boolean;
}

export const startHourOptions = Array.from({ length: 24 }, (_, hour) => hour);
export const endHourOptions = Array.from({ length: 25 }, (_, hour) => hour);

export function formatHourOption(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${formatLocalDate(date)} ${hours}:${minutes}`;
}

/** Parses a local calendar date (`YYYY-MM-DD`) and hour (`0`–`24`; `24` is midnight at end of day). */
export function localDateHourToDate(date: string, hour: number): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match || !Number.isInteger(hour) || hour < 0 || hour > 24) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const base = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (base.getFullYear() !== year || base.getMonth() !== month - 1 || base.getDate() !== day) return null;
  return new Date(year, month - 1, day, hour, 0, 0, 0);
}

export function defaultCustomRange(now = new Date()): CustomUsageRange {
  const start = new Date(now.getTime() - 24 * 3_600_000);
  return {
    startDate: formatLocalDate(start),
    startHour: start.getHours(),
    endDate: formatLocalDate(now),
    endHour: now.getHours() + 1,
    untilNow: false,
  };
}

export function nextEndAfter(start: Date | null, now = new Date()): { endDate: string; endHour: number } {
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1, 0, 0, 0);
  if (start && candidate.getTime() <= start.getTime()) {
    const bumped = new Date(start.getTime() + 3_600_000);
    if (bumped.getHours() === 0) {
      return { endDate: formatLocalDate(start), endHour: 24 };
    }
    return { endDate: formatLocalDate(bumped), endHour: bumped.getHours() };
  }
  return { endDate: formatLocalDate(now), endHour: now.getHours() + 1 };
}

export type UsageQueryResult = { query: string; error: null } | { query: null; error: string };

export function buildUsageQuery(period: UsagePeriodKey, custom: CustomUsageRange): UsageQueryResult {
  if (period !== "custom") {
    const preset = usagePeriods.find((item) => item.key === period);
    const params = new URLSearchParams();
    if (preset?.query && "hours" in preset.query) params.set("hours", String(preset.query.hours));
    else params.set("days", String(preset?.query && "days" in preset.query ? preset.query.days : 30));
    return { query: params.toString(), error: null };
  }
  const start = localDateHourToDate(custom.startDate, custom.startHour);
  if (!start) return { query: null, error: "请选择有效的开始日期与小时" };
  const params = new URLSearchParams({ from: start.toISOString() });
  if (!custom.untilNow) {
    const end = localDateHourToDate(custom.endDate, custom.endHour);
    if (!end) return { query: null, error: "请选择有效的结束日期与小时" };
    if (end.getTime() <= start.getTime()) return { query: null, error: "结束时间需晚于开始时间" };
    params.set("to", end.toISOString());
  }
  return { query: params.toString(), error: null };
}

export function formatReportWindow(report: Pick<TokenUsageReport, "from" | "to">): string {
  if (!report.from && !report.to) return "全部已记录用量";
  if (report.from && report.to) return `${formatLocalDateTime(report.from)} 至 ${formatLocalDateTime(report.to)}`;
  if (report.from) return `${formatLocalDateTime(report.from)} 至今`;
  return `截止至 ${formatLocalDateTime(report.to!)}`;
}

export function sumUsage(rows: TokenUsageRow[]): UsageTotals {
  return rows.reduce<UsageTotals>((sum, row) => {
    const input = row.input_tokens + sum.input;
    const cacheRead = row.cache_read_tokens + sum.cacheRead;
    const cacheWrite = row.cache_write_tokens + sum.cacheWrite;
    const output = row.output_tokens + sum.output;
    return {
      input, cacheRead, cacheWrite, output, total: input + cacheRead + cacheWrite + output,
      cost: sum.cost + (row.cost_usd ?? 0), unpriced: sum.unpriced + row.unpriced,
      lastUsedAt: row.last_used_at > sum.lastUsedAt ? row.last_used_at : sum.lastUsedAt,
    };
  }, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0, unpriced: 0, lastUsedAt: "" });
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function formatTokens(value: number): string {
  return value < 10_000 ? value.toLocaleString("en-US") : compact.format(value);
}

/** A trailing plus marks totals that leave out records of models without a known price. */
export function formatCost(totals: Pick<UsageTotals, "cost" | "unpriced" | "total">): string {
  if (totals.unpriced && !totals.cost) return "—";
  const amount = `$${totals.cost.toFixed(totals.cost && totals.cost < 1 ? 4 : 2)}`;
  return totals.unpriced ? `${amount}+` : amount;
}

// SQLite stores UTC as "YYYY-MM-DD HH:MM:SS".
export function formatUsedAt(timestamp: string): string {
  if (!timestamp) return "—";
  return new Date(`${timestamp.replace(" ", "T")}Z`).toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
}
