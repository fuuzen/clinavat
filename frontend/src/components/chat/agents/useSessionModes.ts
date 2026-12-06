import { useCallback, useState } from "react";
import { errorText, post } from "../../../api";
import type { AgentPanelView } from "../../../types";

/** Encapsulates control actions for `/boost`, `/swarm`, and `/teamwork` panels. */
export function useSessionModes(
  sessionId: string | undefined,
  onViewUpdate: (view: AgentPanelView) => void,
  onNotice: (message: string) => void,
) {
  const [busy, setBusy] = useState(false);

  const run = useCallback(async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    try {
      return await action();
    } catch (cause) {
      onNotice(errorText(cause));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [onNotice]);

  const stopBoost = useCallback((boostId: string) => run(async () => {
    if (!sessionId) return;
    const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/boost/${boostId}/stop`, {});
    onViewUpdate(result.view);
  }), [sessionId, onViewUpdate, run]);

  const resumeBoost = useCallback((boostId: string) => run(async () => {
    if (!sessionId) return;
    const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/boost/${boostId}/resume`, {});
    onViewUpdate(result.view);
  }), [sessionId, onViewUpdate, run]);

  const postSwarm = useCallback(async (swarmId: string, content: string): Promise<boolean> => {
    const result = await run(async () => {
      if (!sessionId) return false;
      const response = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/swarm/${swarmId}/posts`, { content });
      onViewUpdate(response.view);
      return true;
    });
    return !!result;
  }, [sessionId, onViewUpdate, run]);

  const stopSwarm = useCallback((swarmId: string) => run(async () => {
    if (!sessionId) return;
    const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/swarm/${swarmId}/stop`, {});
    onViewUpdate(result.view);
  }), [sessionId, onViewUpdate, run]);

  const submitTeamworkInterview = useCallback(async (runId: string, answers: Record<string, string>): Promise<boolean> => {
    const ok = await run(async () => {
      if (!sessionId) return false;
      const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/teamwork/${runId}/interview`, { answers });
      onViewUpdate(result.view);
      return true;
    });
    return !!ok;
  }, [sessionId, onViewUpdate, run]);

  const approveTeamworkPlan = useCallback(async (runId: string, input: { action: "approve" | "revise"; feedback?: string }): Promise<boolean> => {
    const ok = await run(async () => {
      if (!sessionId) return false;
      const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/teamwork/${runId}/approve`, input);
      onViewUpdate(result.view);
      return true;
    });
    return !!ok;
  }, [sessionId, onViewUpdate, run]);

  const pauseTeamwork = useCallback((runId: string) => run(async () => {
    if (!sessionId) return;
    const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/teamwork/${runId}/pause`, {});
    onViewUpdate(result.view);
  }), [sessionId, onViewUpdate, run]);

  const resumeTeamwork = useCallback((runId: string) => run(async () => {
    if (!sessionId) return;
    const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/teamwork/${runId}/resume`, {});
    onViewUpdate(result.view);
  }), [sessionId, onViewUpdate, run]);

  const stopTeamwork = useCallback((runId: string) => run(async () => {
    if (!sessionId) return;
    const result = await post<{ view: AgentPanelView }>(`/sessions/${sessionId}/teamwork/${runId}/stop`, {});
    onViewUpdate(result.view);
  }), [sessionId, onViewUpdate, run]);

  return {
    busy, stopBoost, resumeBoost, postSwarm, stopSwarm,
    submitTeamworkInterview, approveTeamworkPlan, pauseTeamwork, resumeTeamwork, stopTeamwork,
  };
}
