import { useEffect, useMemo, useState } from "react";
import { BarChart3, LoaderCircle, RefreshCw } from "lucide-react";
import { api, errorText } from "../../api";
import type { TokenUsageReport, TokenUsageRow } from "../../types";
import TokenUsageTable, { type UsageGroup } from "./TokenUsageTable";
import UsageTimeRangeBar from "./UsageTimeRangeBar";
import {
  buildUsageQuery,
  defaultCustomRange,
  formatCost,
  formatReportWindow,
  formatTokens,
  sumUsage,
  usagePeriods,
  type CustomUsageRange,
  type UsagePeriodKey,
} from "./token-usage";
import "../../styles/token-usage.css";

interface Props {
  /** `/token-usage` for the signed-in user, `/admin/token-usage` for everyone. */
  path: string;
  heading: string;
  groupOf: (row: TokenUsageRow) => Omit<UsageGroup, "rows">;
  emptyText: string;
}

export default function TokenUsageView({ path, heading, groupOf, emptyText }: Props) {
  const [period, setPeriod] = useState<UsagePeriodKey>("30d");
  const [customRange, setCustomRange] = useState<CustomUsageRange | null>(null);
  const [version, setVersion] = useState(0);
  const [report, setReport] = useState<TokenUsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const activeCustomRange = useMemo(() => customRange ?? defaultCustomRange(), [customRange]);
  const queryState = useMemo(() => buildUsageQuery(period, activeCustomRange), [period, activeCustomRange]);

  function handlePeriodChange(next: UsagePeriodKey) {
    if (next === "custom" && !customRange) {
      setCustomRange(defaultCustomRange());
    }
    setPeriod(next);
  }

  useEffect(() => {
    if (!queryState.query) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    api<TokenUsageReport>(`${path}?${queryState.query}`, { signal: controller.signal })
      .then(setReport)
      .catch((cause) => { if (!controller.signal.aborted) setError(errorText(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, queryState.query, version]);

  const groups = useMemo(() => {
    const grouped = new Map<string, UsageGroup>();
    for (const row of report?.rows ?? []) {
      const group = groupOf(row);
      const existing = grouped.get(group.key);
      if (existing) existing.rows.push(row);
      else grouped.set(group.key, { ...group, rows: [row] });
    }
    return [...grouped.values()];
  }, [report, groupOf]);
  const totals = sumUsage(report?.rows ?? []);

  return (
    <div className="token-usage" aria-busy={loading}>
      <div className="token-usage-toolbar">
        <div className="token-usage-summary">
          <span><small>Token 合计</small><strong>{formatTokens(totals.total)}</strong></span>
          <span><small>按 API 价折算</small><strong>{formatCost(totals)}</strong></span>
        </div>
        <select
          value={period}
          onChange={(event) => handlePeriodChange(event.target.value as UsagePeriodKey)}
          aria-label="统计时间范围"
        >
          {usagePeriods.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
        </select>
        <button
          type="button"
          className="icon-button"
          disabled={loading || !queryState.query}
          onClick={() => setVersion((value) => value + 1)}
          aria-label="刷新用量"
          title="刷新用量"
        >
          {loading ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
        </button>
      </div>
      {period === "custom" && (
        <UsageTimeRangeBar
          value={activeCustomRange}
          onChange={setCustomRange}
          validationError={queryState.error}
        />
      )}
      {report && !queryState.error && (
        <p className="token-usage-window">统计窗口：{formatReportWindow(report)}</p>
      )}
      {error && <div className="inline-error" role="alert">{error}</div>}
      {!report && loading ? <div className="loading-state"><LoaderCircle size={20} className="spin" /></div>
        : groups.length ? <TokenUsageTable groups={groups} heading={heading} />
          : !error && <div className="settings-empty"><BarChart3 size={29} /><p>{emptyText}</p></div>}
      <p className="token-usage-note">
        数据来自官方 CLI 在对话中报告的 Token 用量，从启用统计后开始记录。Claude 的金额由 CLI 自行估算，Codex 和 Antigravity 按
        {report ? ` ${report.priceSnapshotDate} ` : "内置"}的模型价格快照折算。OpenAI 和 Gemini 采用自动前缀缓存，仅上报缓存读取，缓存写入显示为 0 属正常现象。订阅账号的金额只是按 API 标价折算的等价值，并非实际扣费；
        带 + 的金额不含价格未知的模型。展开一行可查看各模型的明细。
      </p>
    </div>
  );
}
