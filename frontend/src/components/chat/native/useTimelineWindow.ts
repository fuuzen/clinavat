import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ConversationBlock } from "../agents/autonomousRuns";
import type { Turn } from "../../../types";
import type { BtwExchange } from "./btwTypes";

export type TimelineEntry =
  | { kind: "block"; key: string; block: ConversationBlock }
  | { kind: "turn"; key: string; turn: Turn }
  | { kind: "btw"; key: string; exchange: BtwExchange };

const initialVisibleCount = 60;
const pageStep = 60;
const revealContextEntries = 5;

function entryContainsAnchor(entry: TimelineEntry, domId: string): boolean {
  if (entry.kind === "turn") {
    return domId === `conversation-turn-${entry.turn.id}`;
  }
  if (entry.kind !== "block" || !domId.startsWith("conversation-message-")) return false;
  const messageId = domId.slice("conversation-message-".length);
  if (entry.block.kind === "messages") {
    return entry.block.messages.some((message) => message.id === messageId);
  }
  return entry.block.cycles.some((cycle) => cycle.messages.some((message) => message.id === messageId));
}

export function useTimelineWindow({
  sessionId,
  timeline,
  scrollRef,
  stickToBottomRef,
  onUnstickBottom,
  revealAnchorRef,
}: {
  sessionId?: string;
  timeline: TimelineEntry[];
  scrollRef?: RefObject<HTMLDivElement | null>;
  stickToBottomRef?: RefObject<boolean>;
  onUnstickBottom?: () => void;
  revealAnchorRef?: RefObject<((domId: string) => boolean) | null>;
}) {
  const [windowState, setWindowState] = useState<{ sessionId?: string; count: number }>({
    sessionId,
    count: initialVisibleCount,
  });
  const visibleCount = windowState.sessionId === sessionId ? windowState.count : initialVisibleCount;
  const previousLengthRef = useRef<{ sessionId?: string; length: number }>({
    sessionId,
    length: timeline.length,
  });
  const scrollAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const autoLoadCooldownRef = useRef(0);

  useEffect(() => {
    const previous = previousLengthRef.current;
    previousLengthRef.current = { sessionId, length: timeline.length };
    if (previous.sessionId !== sessionId) {
      scrollAnchorRef.current = null;
      return;
    }
    const delta = timeline.length - previous.length;
    if (delta <= 0) return;
    // Keep the top boundary stable when new entries arrive while the reader has expanded older history.
    setWindowState((current) => {
      if (current.sessionId !== sessionId || current.count <= initialVisibleCount || current.count >= timeline.length) {
        return current;
      }
      return { sessionId, count: Math.min(timeline.length, current.count + delta) };
    });
  }, [sessionId, timeline.length]);

  const startIndex = Math.max(0, timeline.length - visibleCount);
  const hiddenCount = startIndex;
  const visibleTimeline = useMemo(
    () => (startIndex > 0 ? timeline.slice(startIndex) : timeline),
    [timeline, startIndex],
  );

  const loadEarlier = useCallback((count = pageStep) => {
    if (startIndex <= 0) return;
    onUnstickBottom?.();
    const scroll = scrollRef?.current;
    if (scroll) {
      scrollAnchorRef.current = { scrollHeight: scroll.scrollHeight, scrollTop: scroll.scrollTop };
    }
    setWindowState((current) => {
      const base = current.sessionId === sessionId ? current.count : initialVisibleCount;
      return { sessionId, count: Math.min(timeline.length, base + count) };
    });
  }, [startIndex, onUnstickBottom, scrollRef, sessionId, timeline.length]);

  const revealAnchor = useCallback((domId: string): boolean => {
    if (startIndex <= 0) return false;
    const index = timeline.findIndex((entry) => entryContainsAnchor(entry, domId));
    if (index < 0 || index >= startIndex) return false;
    const needed = Math.min(timeline.length, timeline.length - index + revealContextEntries);
    scrollAnchorRef.current = null;
    setWindowState((current) => {
      const base = current.sessionId === sessionId ? current.count : initialVisibleCount;
      return { sessionId, count: Math.max(base, needed) };
    });
    return true;
  }, [startIndex, timeline, sessionId]);

  useEffect(() => {
    if (!revealAnchorRef) return;
    revealAnchorRef.current = revealAnchor;
    return () => {
      if (revealAnchorRef.current === revealAnchor) revealAnchorRef.current = null;
    };
  }, [revealAnchorRef, revealAnchor]);

  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    const scroll = scrollRef?.current;
    if (!anchor || !scroll) return;
    scrollAnchorRef.current = null;
    const delta = scroll.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      scroll.scrollTop = anchor.scrollTop + delta;
    }
  }, [startIndex, scrollRef]);

  useEffect(() => {
    const scroll = scrollRef?.current;
    if (!scroll || hiddenCount <= 0) return;
    const handleScroll = () => {
      if (stickToBottomRef?.current) return;
      if (scroll.scrollTop > 180) return;
      const now = Date.now();
      if (now - autoLoadCooldownRef.current < 250) return;
      autoLoadCooldownRef.current = now;
      loadEarlier(pageStep);
    };
    scroll.addEventListener("scroll", handleScroll, { passive: true });
    return () => scroll.removeEventListener("scroll", handleScroll);
  }, [scrollRef, stickToBottomRef, hiddenCount, loadEarlier]);

  return {
    visibleTimeline,
    hiddenCount,
    nextBatchCount: Math.min(pageStep, hiddenCount),
    loadEarlier,
  };
}
