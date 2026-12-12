import { memo, useEffect, useState, type CSSProperties } from "react";
import { Brain, Coins, Flame, Moon, Sparkles, Zap } from "lucide-react";
import type { MascotContextUsage, MascotEffect, MascotMotion, MascotPresentation, MascotState } from "../../plugins";
import type { SessionTokenUsage } from "../../types";
import { formatCost, formatTokens } from "../usage/token-usage";
import ContextWindowRing from "./ContextWindowRing";

interface Props {
  mascot: MascotPresentation;
  variant: "hero" | "dock";
  state?: MascotState;
  modelLabel?: string | null;
  effortLabel?: string | null;
  tierLabel?: string | null;
  tierFast?: boolean;
  contextUsage?: MascotContextUsage;
  sessionUsage?: SessionTokenUsage | null;
}

function buildUsageDetailTitle(usage: SessionTokenUsage): string {
  const parts: string[] = [];
  if (usage.input_tokens > 0) parts.push(`输入 ${formatTokens(usage.input_tokens)}`);
  if (usage.cache_read_tokens > 0) parts.push(`缓存读取 ${formatTokens(usage.cache_read_tokens)}`);
  if (usage.cache_write_tokens > 0) parts.push(`缓存写入 ${formatTokens(usage.cache_write_tokens)}`);
  if (usage.output_tokens > 0) parts.push(`输出 ${formatTokens(usage.output_tokens)}`);
  return parts.length ? `当前对话累计消耗：${parts.join(" · ")}` : "当前对话累计 token 消耗";
}

function StateAmbientEffect({ effect }: { effect: MascotEffect }) {
  if (effect === "dots") {
    return (
      <span className="mascot-effect-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    );
  }
  if (effect === "zzz") {
    return (
      <span className="mascot-effect-zzz" aria-hidden="true">
        <span>Z</span>
        <span>z</span>
        <span>z</span>
      </span>
    );
  }
  return null;
}

const MascotWidget = memo(function MascotWidget({
  mascot,
  variant,
  state = "idle",
  modelLabel,
  effortLabel,
  tierLabel,
  tierFast = false,
  contextUsage,
  sessionUsage,
}: Props) {
  const [clickIndex, setClickIndex] = useState(-1);
  const [bouncing, setBouncing] = useState(false);

  const activeState: MascotState = mascot.state ?? state;
  const stateConfig = mascot.states?.[activeState];
  const resolvedImage = stateConfig?.imageUrl || mascot.imageUrl;
  const resolvedMotion: MascotMotion = stateConfig?.motion
    ?? (activeState === "thinking" ? "thinking" : activeState === "sleeping" ? "sleeping" : "float");
  const resolvedEffect: MascotEffect = stateConfig?.effect
    ?? (activeState === "thinking" ? "dots" : activeState === "sleeping" ? "zzz" : "none");
  const resolvedStatusLabel = stateConfig?.statusLabel
    ?? (activeState === "thinking" ? "思考中" : activeState === "sleeping" ? "休眠中" : null);
  const stateLine = stateConfig?.line
    ?? (activeState === "thinking"
      ? mascot.workingLine
      : activeState === "sleeping"
        ? "后台任务运行中，小憩片刻…"
        : mascot.idleGreeting);

  // Reset interactive line when switching character, style pack, or runtime state.
  useEffect(() => {
    setClickIndex(-1);
    setBouncing(false);
  }, [mascot.characterId, mascot.styleVariant, activeState]);

  useEffect(() => {
    if (!bouncing) return;
    const timer = window.setTimeout(() => setBouncing(false), 420);
    return () => window.clearTimeout(timer);
  }, [bouncing]);

  const handleInteract = () => {
    setBouncing(true);
    setClickIndex((current) => (current + 1) % Math.max(1, mascot.clickLines.length));
  };

  const activeLine = clickIndex >= 0 ? mascot.clickLines[clickIndex] : stateLine;
  const isSticker = mascot.styleVariant === "sticker";
  const style = { "--mascot-accent": mascot.accentColor } as CSSProperties;

  if (variant === "hero") {
    return (
      <div
        className={`mascot-hero${isSticker ? " is-sticker" : ""} state-${activeState} motion-${resolvedMotion}`}
        style={style}
        data-mascot-id={mascot.characterId}
        data-mascot-variant="hero"
        data-mascot-style={mascot.styleVariant ?? "illustration"}
        data-mascot-state={activeState}
      >
        <div className="mascot-hero-bubble" role="status" aria-live="polite">
          <span>{activeLine}</span>
        </div>
        <button
          type="button"
          className={`mascot-hero-stage${bouncing ? " is-bouncing" : ""}`}
          onClick={handleInteract}
          title={`点击与 ${mascot.name} 互动`}
          aria-label={`${mascot.name}（${mascot.title}），点击切换互动台词`}
        >
          {!isSticker && <span className="mascot-hero-glow" aria-hidden="true" />}
          <img
            className="mascot-hero-image"
            src={resolvedImage}
            alt={mascot.name}
            draggable={false}
          />
          <StateAmbientEffect effect={resolvedEffect} />
        </button>
        <div className="mascot-hero-meta">
          <span className="mascot-name">{mascot.name}</span>
          {mascot.easterEgg && (
            <span className="mascot-easter-badge">
              <Sparkles size={11} aria-hidden="true" />
              彩蛋
            </span>
          )}
          {modelLabel && <span className="mascot-model-pill">{modelLabel}</span>}
        </div>
      </div>
    );
  }

  const hasContext = Boolean(contextUsage && contextUsage.tokens > 0);
  const hasSessionTokens = Boolean(sessionUsage && sessionUsage.total_tokens > 0);
  const formattedCost = sessionUsage && (sessionUsage.cost_usd !== null || sessionUsage.unpriced > 0)
    ? formatCost({
        cost: sessionUsage.cost_usd ?? 0,
        unpriced: sessionUsage.unpriced,
        total: sessionUsage.total_tokens,
      })
    : null;
  const hasAnyMetric = hasContext || hasSessionTokens || Boolean(formattedCost && formattedCost !== "—");

  return (
    <div
      className={`mascot-dock-wrap${isSticker ? " is-sticker" : ""} state-${activeState} motion-${resolvedMotion}`}
      style={style}
      data-mascot-id={mascot.characterId}
      data-mascot-variant="dock"
      data-mascot-style={mascot.styleVariant ?? "illustration"}
      data-mascot-state={activeState}
    >
      <div className={`mascot-dock state-${activeState}`}>
        {(clickIndex >= 0 || activeState !== "idle") && (
          <div className="mascot-dock-bubble" role="status" aria-live="polite">
            {activeLine}
          </div>
        )}
        <button
          type="button"
          className={`mascot-dock-figure${bouncing ? " is-bouncing" : ""}`}
          onClick={handleInteract}
          title={`点击与 ${mascot.name} 互动`}
          aria-label={`${mascot.name}（${mascot.title}），点击互动`}
        >
          <img
            className="mascot-dock-image"
            src={resolvedImage}
            alt={mascot.name}
            draggable={false}
          />
          <StateAmbientEffect effect={resolvedEffect} />
        </button>
        <div className="mascot-dock-info">
          <div className="mascot-dock-head">
            {modelLabel && <span className="mascot-dock-model">{modelLabel}</span>}
            {effortLabel && (
              <span className="mascot-effort-pill" title={`思考强度：${effortLabel}`} data-testid="mascot-effort-pill">
                <Brain size={10} aria-hidden="true" />
                {effortLabel}
              </span>
            )}
            {tierLabel && (
              <span
                className={`mascot-tier-pill${tierFast ? " is-fast" : ""}`}
                title={`速度档位：${tierLabel}`}
                data-testid="mascot-tier-pill"
              >
                {tierFast && <Zap size={10} aria-hidden="true" />}
                {tierLabel}
              </span>
            )}
            {mascot.easterEgg && (
              <span className="mascot-easter-badge">
                <Sparkles size={10} aria-hidden="true" />
                彩蛋
              </span>
            )}
            {resolvedStatusLabel && activeState !== "idle" && (
              <span
                className={`mascot-state-badge state-${activeState}`}
                data-testid="mascot-state-badge"
              >
                {activeState === "thinking" && <span className="mascot-state-pulse" aria-hidden="true" />}
                {activeState === "sleeping" && <Moon size={10} aria-hidden="true" />}
                {resolvedStatusLabel}
              </span>
            )}
          </div>
          {hasAnyMetric ? (
            <div className="mascot-dock-metrics">
              {hasContext && contextUsage && (
                <ContextWindowRing tokens={contextUsage.tokens} window={contextUsage.window} />
              )}
              {hasSessionTokens && sessionUsage && (
                <span
                  className="mascot-metric-chip"
                  title={buildUsageDetailTitle(sessionUsage)}
                  data-testid="mascot-session-tokens"
                >
                  <Flame size={11} aria-hidden="true" />
                  <span>{formatTokens(sessionUsage.total_tokens)} tokens</span>
                </span>
              )}
              {formattedCost && formattedCost !== "—" && (
                <span
                  className="mascot-metric-chip mascot-metric-cost"
                  title="当前对话按模型价格表预估的 API 费用（USD）"
                  data-testid="mascot-session-cost"
                >
                  <Coins size={11} aria-hidden="true" />
                  <span>{formattedCost}</span>
                </span>
              )}
            </div>
          ) : (
            <p className="mascot-dock-line">{stateLine}</p>
          )}
        </div>
      </div>
    </div>
  );
});

export default MascotWidget;
