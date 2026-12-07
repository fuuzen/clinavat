import { useCallback, useRef, useState, type RefObject } from "react";
import { api, isActive } from "./api";
import type { Message, Turn } from "./types";

function sameMessage(a: Message, b: Message): boolean {
  return a.id === b.id
    && a.role === b.role
    && a.content === b.content
    && a.images === b.images
    && a.source === b.source
    && a.created_at === b.created_at;
}

function sameTurnHeader(a: Turn, b: Turn): boolean {
  return a.id === b.id
    && a.session_id === b.session_id
    && a.user_message_id === b.user_message_id
    && a.assistant_message_id === b.assistant_message_id
    && a.started_at === b.started_at
    && a.completed_at === b.completed_at
    && a.duration_ms === b.duration_ms
    && a.paused_at === b.paused_at
    && a.paused_ms === b.paused_ms
    && a.status === b.status
    && a.model === b.model
    && a.reasoning_effort === b.reasoning_effort
    && a.service_tier === b.service_tier
    && a.agent_mode === b.agent_mode
    && a.orchestration_mode === b.orchestration_mode
    && a.native_ref === b.native_ref;
}

function reconcileMessages(previous: Message[], saved: Message[]): Message[] {
  const byId = new Map(previous.map((item) => [item.id, item]));
  let sameAsPrevious = previous.length === saved.length;
  const merged = saved.map((item, index) => {
    const existing = byId.get(item.id);
    const chosen = existing && sameMessage(existing, item) ? existing : item;
    if (sameAsPrevious && previous[index] !== chosen) sameAsPrevious = false;
    return chosen;
  });
  return sameAsPrevious ? previous : merged;
}

function reconcileTurn(existing: Turn | undefined, saved: Turn): Turn {
  if (!existing) return saved;
  const headerUnchanged = sameTurnHeader(existing, saved);
  // Preserve already-loaded full items when a subsequent summary list returns `items_loaded: false`.
  if (saved.items_loaded === false && existing.items_loaded !== false && !isActive(saved.status) && !isActive(existing.status)) {
    return headerUnchanged ? existing : { ...saved, items: existing.items, items_loaded: true };
  }
  if (headerUnchanged && saved.items_loaded === false && existing.items_loaded === false && saved.items.length === 0 && existing.items.length === 0) {
    return existing;
  }
  return saved;
}

export function useConversationHistory(selectedSessionRef: RefObject<string>) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [turns, setTurns] = useState<Turn[]>([]);
  const requestRef = useRef(0);
  const reloadAbortRef = useRef<AbortController | null>(null);
  const turnVersionsRef = useRef(new Map<string, number>());
  const loadingTurnsRef = useRef(new Map<string, Promise<void>>());

  const reloadMessages = useCallback(async (id: string) => {
    if (selectedSessionRef.current !== id) return;
    reloadAbortRef.current?.abort();
    const controller = new AbortController();
    reloadAbortRef.current = controller;
    const request = ++requestRef.current;
    const turnVersions = new Map(turnVersionsRef.current);
    let savedMessages: Message[];
    let savedTurns: Turn[];
    try {
      [savedMessages, savedTurns] = await Promise.all([
        api<Message[]>(`/sessions/${id}/messages`, { signal: controller.signal }),
        api<Turn[]>(`/sessions/${id}/turns`, { signal: controller.signal }),
      ]);
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
      throw error;
    } finally {
      if (reloadAbortRef.current === controller) reloadAbortRef.current = null;
    }
    if (selectedSessionRef.current !== id || request !== requestRef.current)
      return;
    setMessages((previous) => reconcileMessages(previous, savedMessages));
    setTurns((previous) => {
      const previousById = new Map(previous.map((turn) => [turn.id, turn]));
      const latest = new Map(savedTurns.map((turn) => [turn.id, reconcileTurn(previousById.get(turn.id), turn)]));
      for (const turn of previous) {
        if ((turnVersionsRef.current.get(turn.id) || 0) <= (turnVersions.get(turn.id) || 0))
          continue;
        const saved = latest.get(turn.id);
        // Replayed live events must not reopen a turn already saved as finished.
        if (saved && !isActive(saved.status) && isActive(turn.status)) continue;
        latest.set(turn.id, turn);
      }
      const next = [...latest.values()];
      if (next.length === previous.length && next.every((turn, index) => turn === previous[index])) {
        return previous;
      }
      return next;
    });
  }, [selectedSessionRef]);

  const loadTurnItems = useCallback((sessionId: string, turnId: string): Promise<void> => {
    const key = `${sessionId}:${turnId}`;
    const pending = loadingTurnsRef.current.get(key);
    if (pending) return pending;
    const promise = api<Turn>(`/sessions/${sessionId}/turns/${turnId}`)
      .then((loaded) => {
        if (selectedSessionRef.current !== sessionId) return;
        const normalized: Turn = { ...loaded, items_loaded: true };
        setTurns((previous) => {
          let changed = false;
          const next = previous.map((item) => {
            if (item.id !== turnId) return item;
            changed = true;
            return normalized;
          });
          return changed ? next : previous;
        });
      })
      .finally(() => {
        if (loadingTurnsRef.current.get(key) === promise) {
          loadingTurnsRef.current.delete(key);
        }
      });
    loadingTurnsRef.current.set(key, promise);
    return promise;
  }, [selectedSessionRef]);

  const receiveTurn = useCallback((turn: Turn) => {
    if (turn.session_id !== selectedSessionRef.current) return;
    turnVersionsRef.current.set(turn.id, (turnVersionsRef.current.get(turn.id) || 0) + 1);
    setTurns((previous) => previous.some((item) => item.id === turn.id)
      ? previous.map((item) => (item.id === turn.id
        ? !isActive(item.status) && isActive(turn.status) ? item : turn
        : item))
      : [...previous, turn]);
  }, [selectedSessionRef]);

  const resetHistory = useCallback(() => {
    reloadAbortRef.current?.abort();
    reloadAbortRef.current = null;
    requestRef.current += 1;
    turnVersionsRef.current.clear();
    loadingTurnsRef.current.clear();
    setMessages([]);
    setTurns([]);
  }, []);

  return { messages, turns, reloadMessages, loadTurnItems, receiveTurn, resetHistory };
}
