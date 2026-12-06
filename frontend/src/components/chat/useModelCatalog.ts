import { useCallback, useEffect, useState } from "react";
import { api, errorText, post } from "../../api";
import type { AgentEngine } from "../../engines";
import type { AgentModel, ModelCatalog } from "../../types";

const catalogCache = new Map<string, ModelCatalog>();
const inflight = new Map<string, Promise<ModelCatalog>>();
const listeners = new Map<string, Set<(catalog: ModelCatalog) => void>>();

function notify(key: string, catalog: ModelCatalog) {
  catalogCache.set(key, catalog);
  listeners.get(key)?.forEach((listener) => listener(catalog));
}

function fetchCatalog(key: string, engine: AgentEngine, slotId: string): Promise<ModelCatalog> {
  const existing = inflight.get(key);
  if (existing) return existing;
  const query = new URLSearchParams({ engine, slotId });
  const request = api<ModelCatalog>(`/agent/models?${query}`)
    .then((catalog) => {
      notify(key, catalog);
      return catalog;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}

/** Shared cached model catalog hook so ModelPicker and ConversationTurns reuse one fetch per slot. */
export function useModelCatalog(engine: AgentEngine, accountKey: string, slotId: string, accountAvailable: boolean) {
  const key = JSON.stringify([engine, accountKey, slotId]);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(() => catalogCache.get(key) ?? null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const cached = catalogCache.get(key) ?? null;
    setCatalog(cached);
    setError("");
    setLoading(false);

    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    const onUpdate = (next: ModelCatalog) => setCatalog(next);
    set.add(onUpdate);

    let cancelled = false;
    if (accountAvailable && slotId && !cached) {
      setLoading(true);
      void fetchCatalog(key, engine, slotId)
        .catch((cause) => {
          if (!cancelled) setError(errorText(cause));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }
    return () => {
      cancelled = true;
      set?.delete(onUpdate);
      if (set && set.size === 0) listeners.delete(key);
    };
  }, [key, engine, slotId, accountAvailable]);

  const refresh = useCallback(async () => {
    if (!slotId || refreshing) return;
    setRefreshing(true);
    setError("");
    try {
      const next = await post<ModelCatalog>(`/slots/${slotId}/models/refresh`);
      notify(key, next);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setRefreshing(false);
    }
  }, [key, slotId, refreshing]);

  const models: AgentModel[] = catalog?.models ?? [];
  return { models, refreshedAt: catalog?.refreshedAt ?? null, loading, refreshing, error, refresh };
}
