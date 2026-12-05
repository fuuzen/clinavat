import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { statProjectFiles, type ProjectFileStatEntry } from "../../../api";

const MAX_BATCH_SIZE = 64;
const FLUSH_DELAY_MS = 16;
const HIT_TTL_MS = 60_000;
const MISS_TTL_MS = 20_000;
const ERROR_BACKOFF_MS = 15_000;
const MAX_CACHE_ENTRIES = 2000;

interface CacheRecord {
  entry?: ProjectFileStatEntry;
  expiresAt: number;
}

export interface FileStatStore {
  readonly projectId: string;
  get(path: string): ProjectFileStatEntry | undefined;
  request(paths: readonly string[]): void;
  subscribe(paths: readonly string[], listener: () => void): () => void;
  activate(): void;
  dispose(): void;
}

function createFileStatStore(projectId: string): FileStatStore {
  const cache = new Map<string, CacheRecord>();
  const pending = new Set<string>();
  const inFlight = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let generation = 0;
  const controllers = new Set<AbortController>();

  function notify(path: string) {
    const group = listeners.get(path);
    if (!group) return;
    for (const listener of group) {
      listener();
    }
  }

  function setCache(path: string, record: CacheRecord) {
    if (cache.has(path)) {
      cache.delete(path);
    } else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(path, record);
  }

  function isFresh(path: string, now: number): boolean {
    const record = cache.get(path);
    return !!record && record.expiresAt > now;
  }

  function scheduleFlush() {
    if (!disposed && pending.size > 0 && flushTimer === undefined) {
      flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
    }
  }

  async function runBatch(batch: string[], runGeneration: number) {
    const controller = new AbortController();
    controllers.add(controller);
    try {
      const response = await statProjectFiles(projectId, batch, controller.signal);
      if (disposed || runGeneration !== generation) return;
      const entries = response && typeof response.entries === "object" && response.entries ? response.entries : {};
      const now = Date.now();
      for (const path of batch) {
        const raw = entries[path];
        const normalized: ProjectFileStatEntry =
          raw && typeof raw.exists === "boolean"
            ? {
                exists: raw.exists,
                ...(raw.kind === "file" || raw.kind === "directory" ? { kind: raw.kind } : {}),
              }
            : { exists: false };
        setCache(path, {
          entry: normalized,
          expiresAt: now + (normalized.exists ? HIT_TTL_MS : MISS_TTL_MS),
        });
        notify(path);
      }
    } catch {
      if (disposed || runGeneration !== generation) return;
      // Silent degradation when offline or endpoint is unavailable; preserve any stale entry while backing off.
      const backoffUntil = Date.now() + ERROR_BACKOFF_MS;
      for (const path of batch) {
        setCache(path, { entry: cache.get(path)?.entry, expiresAt: backoffUntil });
      }
    } finally {
      controllers.delete(controller);
      if (runGeneration === generation) {
        for (const path of batch) {
          inFlight.delete(path);
        }
      }
    }
  }

  function flush() {
    flushTimer = undefined;
    if (disposed || pending.size === 0) return;
    const queued = [...pending];
    pending.clear();
    const runGeneration = generation;
    for (let offset = 0; offset < queued.length; offset += MAX_BATCH_SIZE) {
      const batch = queued.slice(offset, offset + MAX_BATCH_SIZE);
      for (const path of batch) inFlight.add(path);
      void runBatch(batch, runGeneration);
    }
  }

  return {
    projectId,
    // Pure read-only lookup for `useSyncExternalStore`: stale entries stay visible until background refresh settles.
    get(path: string): ProjectFileStatEntry | undefined {
      if (!path) return undefined;
      return cache.get(path)?.entry;
    },
    request(paths: readonly string[]) {
      if (!projectId) return;
      const now = Date.now();
      let added = false;
      for (const path of paths) {
        if (!path || pending.has(path) || inFlight.has(path)) continue;
        if (isFresh(path, now)) continue;
        pending.add(path);
        added = true;
      }
      if (added) {
        scheduleFlush();
      }
    },
    subscribe(paths: readonly string[], listener: () => void): () => void {
      const tracked = paths.filter(Boolean);
      for (const path of tracked) {
        let group = listeners.get(path);
        if (!group) {
          group = new Set();
          listeners.set(path, group);
        }
        group.add(listener);
      }
      return () => {
        for (const path of tracked) {
          const group = listeners.get(path);
          if (!group) continue;
          group.delete(listener);
          if (group.size === 0) listeners.delete(path);
        }
      };
    },
    activate() {
      disposed = false;
      scheduleFlush();
    },
    dispose() {
      disposed = true;
      generation += 1;
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      pending.clear();
      inFlight.clear();
      for (const controller of controllers) {
        controller.abort();
      }
      controllers.clear();
    },
  };
}

export function useFileStatCache(projectId: string): FileStatStore {
  const store = useMemo(() => createFileStatStore(projectId), [projectId]);
  useEffect(() => {
    store.activate();
    return () => store.dispose();
  }, [store]);
  return store;
}

export interface ResolvedStatMatch {
  path: string;
  entry: ProjectFileStatEntry;
}

/**
 * Subscribes to cached stat results for `[primary, fallback?]` and triggers a batched stat lookup when enabled.
 * Returns the first path confirmed to exist, or `undefined` while unverified / missing.
 */
export function useResolvedFileStat(
  store: FileStatStore | null,
  primary: string | undefined,
  fallback: string | undefined,
  enabled: boolean,
): ResolvedStatMatch | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!store || !primary) return () => undefined;
      const targets = fallback ? [primary, fallback] : [primary];
      return store.subscribe(targets, onStoreChange);
    },
    [store, primary, fallback],
  );

  // Return a primitive snapshot key so `useSyncExternalStore` stays referentially stable without extra allocations.
  const snapshotKey = useSyncExternalStore(
    subscribe,
    () => {
      if (!store || !primary) return "";
      const primaryEntry = store.get(primary);
      if (primaryEntry?.exists) return `1:${primaryEntry.kind ?? ""}`;
      if (fallback) {
        const fallbackEntry = store.get(fallback);
        if (fallbackEntry?.exists) return `2:${fallbackEntry.kind ?? ""}`;
      }
      return "";
    },
    () => "",
  );

  useEffect(() => {
    if (!enabled || !store || !primary) return;
    store.request(fallback ? [primary, fallback] : [primary]);
  }, [enabled, store, primary, fallback]);

  if (!snapshotKey || !primary) return undefined;
  const separator = snapshotKey.indexOf(":");
  const slot = snapshotKey.slice(0, separator);
  const rawKind = snapshotKey.slice(separator + 1);
  const kind = rawKind === "file" || rawKind === "directory" ? rawKind : undefined;
  if (slot === "1") {
    return { path: primary, entry: { exists: true, ...(kind ? { kind } : {}) } };
  }
  if (slot === "2" && fallback) {
    return { path: fallback, entry: { exists: true, ...(kind ? { kind } : {}) } };
  }
  return undefined;
}
