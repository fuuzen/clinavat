import { memo } from "react";

interface Props {
  tokens: number;
  window: number;
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) {
    const millions = count / 1_000_000;
    return `${millions >= 10 || Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (count >= 1_000) {
    const thousands = count / 1_000;
    return `${thousands >= 100 || Number.isInteger(thousands) ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(count);
}

/** Mainstream circular progress ring showing latest conversation context window utilization. */
const ContextWindowRing = memo(function ContextWindowRing({ tokens, window: windowSize }: Props) {
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  const hasWindow = Number.isFinite(windowSize) && windowSize > 0;
  const rawPercent = hasWindow ? (tokens / windowSize) * 100 : null;
  const clamped = rawPercent !== null ? Math.min(100, Math.max(0, rawPercent)) : 0;
  const displayPercent = rawPercent !== null
    ? rawPercent < 1 && rawPercent > 0 ? "<1%" : `${Math.round(rawPercent)}%`
    : formatTokenCount(tokens);
  const detailPercent = rawPercent !== null
    ? `${rawPercent < 10 ? rawPercent.toFixed(1) : Math.round(rawPercent)}%`
    : null;
  const tone = rawPercent === null ? "normal" : rawPercent >= 85 ? "critical" : rawPercent >= 65 ? "warning" : "normal";
  const usedText = formatTokenCount(tokens);
  const windowText = hasWindow ? formatTokenCount(windowSize) : null;
  const label = hasWindow
    ? `上下文窗口已用 ${detailPercent}（${usedText} / ${windowText} tokens）`
    : `当前上下文约 ${usedText} tokens`;

  return (
    <span className={`context-window-ring context-ring-${tone}`} role="img" aria-label={label}>
      <svg className="context-window-ring-svg" viewBox="0 0 18 18" width="15" height="15" aria-hidden="true">
        <circle
          className={`context-window-ring-track${hasWindow ? "" : " is-unknown"}`}
          cx="9"
          cy="9"
          r="6.75"
        />
        {hasWindow && clamped > 0 && (
          <circle
            className="context-window-ring-arc"
            cx="9"
            cy="9"
            r="6.75"
            pathLength="100"
            strokeDasharray={`${clamped} 100`}
            transform="rotate(-90 9 9)"
          />
        )}
      </svg>
      <span className="context-window-ring-text">{displayPercent}</span>
      <span className="context-window-tooltip" role="tooltip">
        <span className="context-window-tooltip-head">
          <span>上下文窗口</span>
          <strong>{detailPercent ?? usedText}</strong>
        </span>
        <span className="context-window-tooltip-detail">
          {windowText ? `${usedText} / ${windowText} tokens` : `当前约 ${usedText} tokens`}
        </span>
        {rawPercent !== null && rawPercent >= 80 && (
          <span className="context-window-tooltip-hint">接近上限，可用 /compact 或 /rollover</span>
        )}
      </span>
    </span>
  );
});

export default ContextWindowRing;
