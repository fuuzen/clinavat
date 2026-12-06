import { useEffect, useRef, useState } from "react";
import type { AgentPanelView, Overview, SessionRuntime } from "../../types";

export interface BackgroundActivityCounts {
  monitors: number;
  tasks: number;
}

/** Recent SSE writes win briefly over an in-flight /api/overview snapshot to avoid clobbering live badges. */
const sseFreshWindowMs = 2000;

/** Resolves a row's background counts, rolling child CLI tasks up onto their parent master row. */
export function resolveSessionBackground(
  activity: Record<string, BackgroundActivityCounts>,
  sessionId: string,
  childIds?: string[],
): BackgroundActivityCounts | undefined {
  const own = activity[sessionId];
  const childTasks = childIds?.reduce((sum, id) => sum + (activity[id]?.tasks ?? 0), 0) ?? 0;
  const monitors = own?.monitors ?? 0;
  const tasks = (own?.tasks ?? 0) + childTasks;
  return monitors > 0 || tasks > 0 ? { monitors, tasks } : undefined;
}

function buildInitialMap(overview: Overview): Record<string, BackgroundActivityCounts> {
  const next: Record<string, BackgroundActivityCounts> = {};
  for (const item of overview.backgroundActivity ?? []) {
    if (item.monitors > 0 || item.tasks > 0) {
      next[item.session_id] = { monitors: item.monitors, tasks: item.tasks };
    }
  }
  return next;
}

/** Tracks live per-session Hub monitors and CLI background/scheduled tasks for sidebar indicators. */
export function useSidebarActivity(overview: Overview): Record<string, BackgroundActivityCounts> {
  const [activity, setActivity] = useState<Record<string, BackgroundActivityCounts>>(() => buildInitialMap(overview));
  // Tracks monitor child IDs last reported for each master so stopping a monitor clears its child badge.
  const monitorChildrenByMaster = useRef<Map<string, Set<string>>>(new Map());
  // Timestamps of recent live SSE updates per session & field so stale in-flight overviews don't regress them.
  const sseUpdatedAt = useRef<Map<string, { monitors?: number; tasks?: number }>>(new Map());

  useEffect(() => {
    const fresh = buildInitialMap(overview);
    const now = Date.now();
    setActivity((current) => {
      const merged: Record<string, BackgroundActivityCounts> = { ...fresh };
      for (const [sessionId, stamps] of sseUpdatedAt.current) {
        const keepMonitors = stamps.monitors !== undefined && now - stamps.monitors < sseFreshWindowMs;
        const keepTasks = stamps.tasks !== undefined && now - stamps.tasks < sseFreshWindowMs;
        if (!keepMonitors && !keepTasks) {
          sseUpdatedAt.current.delete(sessionId);
          continue;
        }
        const prev = current[sessionId];
        const base = merged[sessionId];
        const monitors = keepMonitors ? (prev?.monitors ?? 0) : (base?.monitors ?? 0);
        const tasks = keepTasks ? (prev?.tasks ?? 0) : (base?.tasks ?? 0);
        if (monitors > 0 || tasks > 0) merged[sessionId] = { monitors, tasks };
        else delete merged[sessionId];
      }
      return merged;
    });
  }, [overview.backgroundActivity]);

  useEffect(() => {
    const touch = (sessionId: string, field: "monitors" | "tasks") => {
      const entry = sseUpdatedAt.current.get(sessionId) ?? {};
      entry[field] = Date.now();
      sseUpdatedAt.current.set(sessionId, entry);
    };

    const onRuntime = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; runtime?: SessionRuntime }>).detail;
      if (!detail?.sessionId) return;
      const tasks = Array.isArray(detail.runtime?.tasks) ? detail.runtime.tasks.length : 0;
      touch(detail.sessionId, "tasks");
      setActivity((current) => {
        const previous = current[detail.sessionId!];
        const monitors = previous?.monitors ?? 0;
        if (monitors === 0 && tasks === 0) {
          if (!previous) return current;
          const copy = { ...current };
          delete copy[detail.sessionId!];
          return copy;
        }
        if (previous && previous.tasks === tasks) return current;
        return { ...current, [detail.sessionId!]: { monitors, tasks } };
      });
    };

    const onAgents = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; agents?: AgentPanelView }>).detail;
      const masterId = detail?.sessionId;
      const monitors = detail?.agents?.monitors;
      if (!masterId || !Array.isArray(monitors)) return;

      const childCounts = new Map<string, number>();
      const seenChildren = new Set<string>(monitorChildrenByMaster.current.get(masterId) ?? []);
      let masterRunning = 0;

      for (const monitor of monitors) {
        if (monitor.monitorSessionId) seenChildren.add(monitor.monitorSessionId);
        if (monitor.status !== "running") continue;
        masterRunning += 1;
        if (monitor.monitorSessionId) {
          childCounts.set(monitor.monitorSessionId, (childCounts.get(monitor.monitorSessionId) ?? 0) + 1);
        }
      }
      monitorChildrenByMaster.current.set(masterId, new Set(childCounts.keys()));
      touch(masterId, "monitors");
      for (const childId of seenChildren) touch(childId, "monitors");

      setActivity((current) => {
        let changed = false;
        const next = { ...current };
        const applyMonitorCount = (id: string, count: number) => {
          const previous = next[id];
          const tasks = previous?.tasks ?? 0;
          if (count === 0 && tasks === 0) {
            if (previous) {
              delete next[id];
              changed = true;
            }
            return;
          }
          if (!previous || previous.monitors !== count) {
            next[id] = { monitors: count, tasks };
            changed = true;
          }
        };

        applyMonitorCount(masterId, masterRunning);
        for (const childId of seenChildren) {
          applyMonitorCount(childId, childCounts.get(childId) ?? 0);
        }
        return changed ? next : current;
      });
    };

    window.addEventListener("clinavat:runtime", onRuntime);
    window.addEventListener("clinavat:agents", onAgents);
    return () => {
      window.removeEventListener("clinavat:runtime", onRuntime);
      window.removeEventListener("clinavat:agents", onAgents);
    };
  }, []);

  return activity;
}
