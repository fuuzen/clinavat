import { useEffect, useState } from "react";
import { api } from "../../api";
import type { SessionTokenUsage } from "../../types";

/** Fetches accumulated token usage and estimated USD cost for the active session. */
export function useSessionUsage(
  sessionId: string | undefined,
  refreshKey: string,
): SessionTokenUsage | null {
  const [usage, setUsage] = useState<SessionTokenUsage | null>(null);

  useEffect(() => {
    if (!sessionId) {
      setUsage(null);
      return;
    }
    let cancelled = false;
    void api<SessionTokenUsage>(`/sessions/${sessionId}/usage`)
      .then((data) => {
        if (!cancelled) setUsage(data);
      })
      .catch(() => {
        if (!cancelled) setUsage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, refreshKey]);

  return usage;
}
