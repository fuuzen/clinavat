import { memo, useCallback, useEffect, useId, useMemo, useState } from "react";
import { ChevronDown, Clock3, CornerDownRight, LoaderCircle, Pause } from "lucide-react";
import { errorText, isActive } from "../../api";
import type { ActivityItem, ToolEvent, Turn } from "../../types";
import ContextWindowRing from "./ContextWindowRing";
import ExecutionGroup from "./ExecutionGroup";
import { Markdown } from "./MessageView";
import { displayableSegmentItems, type TurnSegment } from "./native/turnSegments";

export interface TurnContextUsage {
  tokens: number;
  window: number;
}

interface TurnProcessProps {
  turn: Turn;
  segment?: TurnSegment;
  /** Shown only on the conversation's latest rendered turn-process button. */
  contextUsage?: TurnContextUsage;
  onLoadItems?: (sessionId: string, turnId: string) => Promise<void>;
}

function sameItems(a: ActivityItem[], b: ActivityItem[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function areTurnProcessPropsEqual(previous: TurnProcessProps, next: TurnProcessProps) {
  if (previous.turn !== next.turn) return false;
  if (previous.onLoadItems !== next.onLoadItems) return false;
  if (previous.contextUsage?.tokens !== next.contextUsage?.tokens
    || previous.contextUsage?.window !== next.contextUsage?.window) return false;
  if (previous.segment === next.segment) return true;
  if (!previous.segment || !next.segment) return false;
  return previous.segment.key === next.segment.key
    && previous.segment.index === next.segment.index
    && previous.segment.total === next.segment.total
    && previous.segment.startedAt === next.segment.startedAt
    && previous.segment.endedAt === next.segment.endedAt
    && previous.segment.steered === next.segment.steered
    && previous.segment.live === next.segment.live
    && previous.segment.isLast === next.segment.isLast
    && sameItems(previous.segment.items, next.segment.items);
}

function durationLabel(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours) return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
  if (minutes) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

function activityGroups(items: ActivityItem[]) {
  const groups: (ActivityItem | ToolEvent[])[] = [];
  for (const item of items) {
    if (item.kind !== "tool" || !item.tool) {
      groups.push(item);
      continue;
    }
    const previous = groups[groups.length - 1];
    if (Array.isArray(previous)) previous.push(item.tool);
    else groups.push([item.tool]);
  }
  return groups;
}

const TurnProcess = memo(function TurnProcess({ turn, segment, contextUsage, onLoadItems }: TurnProcessProps) {
  const steered = !!segment?.steered;
  const segmented = !!segment && segment.total > 1;
  const live = steered ? false : isActive(turn.status);
  const paused = !steered && turn.status === "paused";
  const running = !steered && (turn.status === "running" || turn.status === "pausing");
  const [open, setOpen] = useState(live);
  const [now, setNow] = useState(Date.now());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const detailsId = useId();
  const needsLoad = turn.items_loaded === false && !!onLoadItems;
  useEffect(() => {
    setOpen(live);
  }, [live]);
  useEffect(() => {
    if (!open || !needsLoad || !onLoadItems) return;
    let disposed = false;
    setLoadError(null);
    void onLoadItems(turn.session_id, turn.id).catch((cause) => {
      if (!disposed) setLoadError(errorText(cause));
    });
    return () => { disposed = true; };
  }, [open, needsLoad, onLoadItems, turn.session_id, turn.id, loadAttempt]);
  const retryLoad = useCallback(() => {
    setLoadAttempt((value) => value + 1);
  }, []);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const elapsed = segmented
    ? Math.max(0, (
      segment.endedAt ? Date.parse(segment.endedAt) : paused && turn.paused_at ? Date.parse(turn.paused_at) : now
    ) - Date.parse(segment.startedAt) - (segment.isLast ? (turn.paused_ms ?? 0) : 0))
    : (turn.duration_ms ?? (
      (turn.completed_at ? Date.parse(turn.completed_at) : paused && turn.paused_at ? Date.parse(turn.paused_at) : now)
        - Date.parse(turn.started_at) - (turn.paused_ms ?? 0)
    ));
  const rawItems = segment ? segment.items : turn.items;
  const items = useMemo(() => (needsLoad ? [] : displayableSegmentItems(rawItems, live)), [rawItems, live, needsLoad]);
  const groups = useMemo(() => (open && !needsLoad ? activityGroups(items) : []), [items, open, needsLoad]);
  const status = steered
    ? ""
    : paused ? " · 已暂停" : turn.status === "pausing" ? " · 正在暂停" : turn.status === "interrupted" ? " · 已停止" : turn.status === "error" ? " · 出错" : "";
  const stateClass = steered ? "turn-steered" : paused ? "turn-paused" : running ? "turn-running" : "turn-finished";
  const showContextRing = !!contextUsage && contextUsage.tokens > 0;
  return (
    <section className={`turn-process ${stateClass}${showContextRing ? " turn-process-latest" : ""}`}>
      <button
        type="button"
        className="activity-toggle turn-toggle"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen((value) => !value)}
      >
        {steered ? <CornerDownRight size={13} /> : paused ? <Pause size={13} /> : running ? <LoaderCircle size={13} className="spin" /> : <Clock3 size={13} />}
        <span>{live ? "Working for" : "Worked for"} {durationLabel(Number.isFinite(elapsed) ? elapsed : 0)}{status}</span>
        {steered && <span className="turn-steered-badge">已引导</span>}
        <ChevronDown size={13} className={`turn-toggle-chevron${open ? " rotate" : ""}`} />
        {showContextRing && <ContextWindowRing tokens={contextUsage.tokens} window={contextUsage.window} />}
      </button>
      {open && (
        <div className="turn-details" id={detailsId}>
          {needsLoad ? (
            loadError ? (
              <p className="activity-placeholder">
                加载执行记录失败：{loadError}{" "}
                <button type="button" className="text-button" onClick={retryLoad}>重试</button>
              </p>
            ) : (
              <p className="activity-placeholder activity-loading">
                <LoaderCircle size={12} className="spin" />
                <span>正在加载执行记录…</span>
              </p>
            )
          ) : (
            <>
              {groups.map((group) => Array.isArray(group) ? (
                <ExecutionGroup key={group[0].id} tools={group} paused={paused} sealed={steered} />
              ) : (
                <div key={group.id} className={`activity-text activity-${group.kind}`}>
                  {group.kind === "notice" && <span className="notice-label">API 重试</span>}
                  {group.text && <Markdown text={group.text} streaming={live && !group.final} />}
                </div>
              ))}
              {items.length === 0 && <p className="activity-placeholder">{paused ? "任务已暂停，点击继续即可恢复。" : running ? "智能体正在处理任务…" : "本轮没有额外的执行记录。"}</p>}
            </>
          )}
        </div>
      )}
    </section>
  );
}, areTurnProcessPropsEqual);

export default TurnProcess;
