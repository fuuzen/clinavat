import { useCallback, useEffect, useState } from "react";
import { api, errorText, post } from "../../api";
import type { RuntimeTask, SessionRuntime } from "../../types";

const idle: SessionRuntime = { resident: false, turnActive: false, queue: [], tasks: [] };

/** Follows the queue and background tasks of a conversation's resident CLI. */
export function useSessionRuntime(sessionId: string | undefined, connected: boolean, onNotice: (message: string) => void) {
  const [runtime, setRuntime] = useState<SessionRuntime>(idle);
  const [stoppingTaskIds, setStoppingTaskIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    setRuntime(idle);
    setStoppingTaskIds(new Set());
    if (!sessionId || !connected) return;
    let disposed = false;
    let live = false;
    const apply = (next: SessionRuntime) => {
      setRuntime(next);
      setStoppingTaskIds((current) => {
        if (!current.size) return current;
        const activeIds = new Set(next.tasks.map((task) => task.id));
        const filtered = new Set([...current].filter((id) => activeIds.has(id)));
        return filtered.size === current.size ? current : filtered;
      });
    };
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; runtime?: SessionRuntime }>).detail;
      if (detail.sessionId !== sessionId || !detail.runtime) return;
      live = true;
      apply(detail.runtime);
    };
    window.addEventListener("clinavat:runtime", receive);
    void api<SessionRuntime>(`/sessions/${sessionId}/runtime`).then((value) => {
      // A pushed update is newer than the snapshot requested before it.
      if (!disposed && !live) apply(value);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      window.removeEventListener("clinavat:runtime", receive);
    };
  }, [sessionId, connected]);

  const cancelQueued = useCallback(async (id: string) => {
    if (!sessionId) return;
    try { await api(`/sessions/${sessionId}/queue/${id}`, { method: "DELETE" }); }
    catch (cause) { onNotice(errorText(cause)); }
  }, [sessionId, onNotice]);

  const stopTask = useCallback(async (id: string) => {
    if (!sessionId) return;
    setStoppingTaskIds((current) => new Set(current).add(id));
    try {
      await post(`/sessions/${sessionId}/tasks/${encodeURIComponent(id)}/stop`);
    } catch (cause) {
      setStoppingTaskIds((current) => {
        if (!current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      onNotice(errorText(cause));
    }
  }, [sessionId, onNotice]);

  const getTaskDetail = useCallback(async (id: string, signal?: AbortSignal): Promise<RuntimeTask | null> => {
    if (!sessionId) return null;
    try {
      return await api<RuntimeTask>(`/sessions/${sessionId}/runtime/tasks/${encodeURIComponent(id)}`, { signal });
    } catch {
      return null;
    }
  }, [sessionId]);

  return { runtime, stoppingTaskIds, cancelQueued, stopTask, getTaskDetail };
}
