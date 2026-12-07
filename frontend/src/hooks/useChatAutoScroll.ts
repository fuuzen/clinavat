import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject, type WheelEvent } from "react";

interface Options {
  scrollRef: RefObject<HTMLDivElement | null>;
  sessionId?: string;
  projectId?: string;
  loading: boolean;
  /** Values whose updates should re-pin the scroll viewport to the bottom while following live output. */
  followDeps: readonly unknown[];
}

export function useChatAutoScroll({ scrollRef, sessionId, projectId, loading, followDeps }: Options) {
  const [stickToBottom, setStickToBottom] = useState(true);
  const stickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const programmaticScrollRef = useRef(false);

  const scrollToBottomInstant = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    lastScrollHeightRef.current = element.scrollHeight;
    const target = Math.max(0, element.scrollHeight - element.clientHeight);
    if (Math.abs(element.scrollTop - target) <= 1) {
      lastScrollTopRef.current = element.scrollTop;
      return;
    }
    programmaticScrollRef.current = true;
    element.scrollTo({ top: element.scrollHeight, behavior: "instant" });
    lastScrollTopRef.current = element.scrollTop;
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, [scrollRef]);

  const unstickFromBottom = useCallback(() => {
    programmaticScrollRef.current = false;
    stickToBottomRef.current = false;
    setStickToBottom(false);
  }, []);

  const stickBottom = useCallback(() => {
    stickToBottomRef.current = true;
    setStickToBottom(true);
    scrollToBottomInstant();
  }, [scrollToBottomInstant]);

  useEffect(() => {
    stickToBottomRef.current = true;
    setStickToBottom(true);
  }, [sessionId, projectId]);

  useLayoutEffect(() => {
    if (stickToBottomRef.current) scrollToBottomInstant();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...followDeps, scrollToBottomInstant]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    let frame = 0;
    const scheduleScroll = () => {
      if (!stickToBottomRef.current || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (stickToBottomRef.current) scrollToBottomInstant();
      });
    };
    const observer = new ResizeObserver(scheduleScroll);
    observer.observe(scroll);
    const conversation = scroll.querySelector(".conversation");
    if (conversation) observer.observe(conversation);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [sessionId, projectId, loading, scrollRef, scrollToBottomInstant]);

  const handleWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
    // Release bottom-stick immediately on upward wheel intent so async layout shifts never snap back down.
    if (event.deltaY < 0 && stickToBottomRef.current) unstickFromBottom();
  }, [unstickFromBottom]);

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const top = element.scrollTop;
    const height = element.scrollHeight;
    const contentResized = height !== lastScrollHeightRef.current;
    lastScrollHeightRef.current = height;
    const distance = height - top - element.clientHeight;
    if (programmaticScrollRef.current && top >= lastScrollTopRef.current - 1) {
      lastScrollTopRef.current = top;
      if (distance <= 4) programmaticScrollRef.current = false;
      return;
    }
    const movingUp = top < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = top;
    if (movingUp) {
      if (stickToBottomRef.current) unstickFromBottom();
      return;
    }
    // Never re-enable bottom-stick from a scroll event caused by content prepending or overflow-anchor shifts.
    if (contentResized && !stickToBottomRef.current) return;
    const atBottom = distance <= 24;
    if (atBottom !== stickToBottomRef.current) {
      stickToBottomRef.current = atBottom;
      setStickToBottom(atBottom);
    }
  }, [scrollRef, unstickFromBottom]);

  return {
    stickToBottom,
    stickToBottomRef,
    stickBottom,
    unstickFromBottom,
    handleWheel,
    handleScroll,
  };
}
