import { useCallback, useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";

const STORAGE_KEY = "clinavat-workbench-layout:v1";

export const MIN_SIDEBAR_WIDTH = 200;
export const DEFAULT_SIDEBAR_WIDTH = 250;
export const MAX_SIDEBAR_WIDTH = 480;

export const MIN_WORKBENCH_WIDTH = 360;

export const MIN_INSPECTOR_WIDTH = 280;
export const DEFAULT_INSPECTOR_WIDTH = 340;
export const MAX_INSPECTOR_WIDTH = 900;

interface StoredLayout {
  sidebarWidth: number;
  inspectorWidth: number;
  sidebarCollapsed: boolean;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function readStoredLayout(): StoredLayout {
  const defaults: StoredLayout = {
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    inspectorWidth: DEFAULT_INSPECTOR_WIDTH,
    sidebarCollapsed: false,
  };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<StoredLayout>;
    return {
      sidebarWidth: typeof parsed.sidebarWidth === "number" && Number.isFinite(parsed.sidebarWidth)
        ? clamp(parsed.sidebarWidth, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH)
        : DEFAULT_SIDEBAR_WIDTH,
      inspectorWidth: typeof parsed.inspectorWidth === "number" && Number.isFinite(parsed.inspectorWidth)
        ? clamp(parsed.inspectorWidth, MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH)
        : DEFAULT_INSPECTOR_WIDTH,
      sidebarCollapsed: parsed.sidebarCollapsed === true,
    };
  } catch {
    return defaults;
  }
}

function writeStoredLayout(layout: StoredLayout) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function effectiveWidths(
  viewportWidth: number,
  preferredSidebar: number,
  preferredInspector: number,
  sidebarCollapsed: boolean,
  inspectorInline: boolean,
  hasSidebar: boolean,
) {
  const sidebarInline = hasSidebar && viewportWidth > 700 && !sidebarCollapsed;
  const inspectorDocked = viewportWidth > 960 && inspectorInline;
  let sidebarWidth = clamp(preferredSidebar, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
  let inspectorWidth = clamp(preferredInspector, MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH);

  if (sidebarInline && inspectorDocked) {
    const budget = Math.max(0, viewportWidth - MIN_WORKBENCH_WIDTH);
    if (sidebarWidth + inspectorWidth > budget) {
      const maxInspector = Math.max(MIN_INSPECTOR_WIDTH, budget - MIN_SIDEBAR_WIDTH);
      inspectorWidth = Math.min(inspectorWidth, maxInspector);
      const maxSidebar = Math.max(MIN_SIDEBAR_WIDTH, budget - inspectorWidth);
      sidebarWidth = Math.min(sidebarWidth, maxSidebar);
    }
  } else if (sidebarInline) {
    const maxSidebar = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, viewportWidth - MIN_WORKBENCH_WIDTH));
    sidebarWidth = Math.min(sidebarWidth, maxSidebar);
  } else if (inspectorDocked) {
    const maxInspector = Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, viewportWidth - MIN_WORKBENCH_WIDTH));
    inspectorWidth = Math.min(inspectorWidth, maxInspector);
  }
  return { sidebarWidth, inspectorWidth };
}

/** Manages desktop resizable pane widths (with minimum bounds) and desktop sidebar collapse state. */
export function useWorkbenchLayout(inspectorInline: boolean, options?: { hasSidebar?: boolean }) {
  const hasSidebar = options?.hasSidebar ?? true;
  const [stored, setStored] = useState<StoredLayout>(readStoredLayout);
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  const [resizing, setResizing] = useState<"sidebar" | "inspector" | null>(null);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    writeStoredLayout(stored);
  }, [stored]);

  const { sidebarWidth, inspectorWidth } = effectiveWidths(
    viewportWidth,
    stored.sidebarWidth,
    stored.inspectorWidth,
    stored.sidebarCollapsed,
    inspectorInline,
    hasSidebar,
  );

  const toggleSidebarCollapsed = useCallback(() => {
    setStored((current) => ({ ...current, sidebarCollapsed: !current.sidebarCollapsed }));
  }, []);

  const expandSidebar = useCallback(() => {
    setStored((current) => (current.sidebarCollapsed ? { ...current, sidebarCollapsed: false } : current));
  }, []);

  const resetSidebarWidth = useCallback(() => {
    setStored((current) => ({ ...current, sidebarWidth: DEFAULT_SIDEBAR_WIDTH }));
  }, []);

  const resetInspectorWidth = useCallback(() => {
    setStored((current) => ({ ...current, inspectorWidth: DEFAULT_INSPECTOR_WIDTH }));
  }, []);

  const startResize = useCallback((pane: "sidebar" | "inspector", event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    setResizing(pane);

    const onMove = (moveEvent: PointerEvent) => {
      const vw = window.innerWidth;
      if (pane === "sidebar") {
        const reservedInspector = vw > 960 && inspectorInline ? inspectorWidth : 0;
        const maxWidth = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, vw - MIN_WORKBENCH_WIDTH - reservedInspector));
        const nextWidth = clamp(moveEvent.clientX, MIN_SIDEBAR_WIDTH, maxWidth);
        setStored((current) => (current.sidebarWidth === nextWidth ? current : { ...current, sidebarWidth: nextWidth }));
      } else {
        const reservedSidebar = hasSidebar && vw > 700 && !stored.sidebarCollapsed ? sidebarWidth : 0;
        const maxWidth = Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, vw - MIN_WORKBENCH_WIDTH - reservedSidebar));
        const nextWidth = clamp(vw - moveEvent.clientX, MIN_INSPECTOR_WIDTH, maxWidth);
        setStored((current) => (current.inspectorWidth === nextWidth ? current : { ...current, inspectorWidth: nextWidth }));
      }
    };

    const stop = () => {
      setResizing(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  }, [hasSidebar, inspectorInline, inspectorWidth, sidebarWidth, stored.sidebarCollapsed]);

  return {
    sidebarWidth,
    inspectorWidth,
    sidebarCollapsed: stored.sidebarCollapsed,
    resizing,
    toggleSidebarCollapsed,
    expandSidebar,
    resetSidebarWidth,
    resetInspectorWidth,
    startResizeSidebar: useCallback((event: ReactPointerEvent<HTMLDivElement>) => startResize("sidebar", event), [startResize]),
    startResizeInspector: useCallback((event: ReactPointerEvent<HTMLDivElement>) => startResize("inspector", event), [startResize]),
  };
}
