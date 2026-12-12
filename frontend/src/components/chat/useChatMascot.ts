import { useMemo } from "react";
import { engineLabel, engineProfiles, type AgentEngine } from "../../engines";
import { useResolvedMascot, type MascotContextUsage, type MascotState, type ModelMascotContext } from "../../plugins";
import type {
  AgentModel,
  AgentPreference,
  AgentSelection,
  Project,
  Session,
  SessionBackgroundActivity,
  Slot,
  Turn,
} from "../../types";
import { effortName } from "./ReasoningEffortControl";
import { serviceTierName, serviceTierSupported, standardServiceTier } from "./ServiceTierControl";
import { inferFallbackContextWindow } from "./turnMeta";
import { useSessionUsage } from "./useSessionUsage";

interface Options {
  project?: Project;
  session?: Session;
  turns: Turn[];
  engine: AgentEngine;
  slot?: Slot;
  catalogSlot?: Slot;
  catalogModels: AgentModel[];
  preference?: AgentPreference;
  selection: AgentSelection;
  isNewConversation: boolean;
  active: boolean;
  runStatus?: string;
  runtimeTasksCount: number;
  backgroundActivity?: SessionBackgroundActivity[];
}

/** Resolves active mascot presentation along with model/effort/tier/state/usage metadata for Chat. */
export function useChatMascot({
  project,
  session,
  turns,
  engine,
  slot,
  catalogSlot,
  catalogModels,
  preference,
  selection,
  isNewConversation,
  active,
  runStatus,
  runtimeTasksCount,
  backgroundActivity,
}: Options) {
  const backgroundTaskCount = useMemo(() => {
    if (!session) return 0;
    const summary = backgroundActivity?.find((item) => item.session_id === session.id);
    const summaryTotal = (summary?.monitors ?? 0) + (summary?.tasks ?? 0);
    return Math.max(runtimeTasksCount, summaryTotal);
  }, [session, backgroundActivity, runtimeTasksCount]);

  const state: MascotState = active && runStatus !== "paused"
    ? "thinking"
    : backgroundTaskCount > 0
      ? "sleeping"
      : "idle";
  const contextUsage = useMemo<MascotContextUsage | undefined>(() => {
    const tokens = session?.last_context_tokens ?? 0;
    if (tokens <= 0) return undefined;
    const latestTurnModel = turns.at(-1)?.model ?? selection.model ?? session?.model;
    const windowSize = (session?.last_context_window ?? 0) > 0
      ? session!.last_context_window!
      : inferFallbackContextWindow(latestTurnModel, session?.engine ?? engine);
    return { tokens, window: windowSize };
  }, [session?.last_context_tokens, session?.last_context_window, session?.model, session?.engine, turns, selection.model, engine]);

  const sessionUsageKey = `${session?.last_context_tokens ?? 0}:${turns.length}:${turns.at(-1)?.status ?? ""}`;
  const sessionUsage = useSessionUsage(isNewConversation ? undefined : session?.id, sessionUsageKey);

  const mascotContext = useMemo<ModelMascotContext | null>(() => {
    if (!project) return null;
    const personalModel = catalogModels.find((item) => item.id === preference?.model);
    const defaultModel = personalModel || catalogModels.find((item) => item.isDefault) || null;
    const chosenModel = selection.model
      ? catalogModels.find((item) => item.id === selection.model) ?? null
      : defaultModel;
    const effectiveModelId = selection.model || chosenModel?.id || preference?.model || null;
    const effectiveModelName = chosenModel?.name || effectiveModelId;
    return {
      engine,
      engineLabel: engineLabel(engine),
      isUserApi: Boolean(engineProfiles[engine].userApi || slot?.is_user_api || catalogSlot?.is_user_api),
      modelId: effectiveModelId,
      modelName: effectiveModelName,
      modelDescription: chosenModel?.description,
      model: chosenModel,
      reasoningEffort: selection.reasoningEffort || chosenModel?.defaultReasoningEffort || null,
      serviceTier: selection.serviceTier ?? chosenModel?.defaultServiceTier ?? null,
      slotLabel: slot?.label ?? catalogSlot?.label ?? null,
      isNewConversation,
      state,
      isWorking: state === "thinking",
      hasBackgroundTasks: backgroundTaskCount > 0,
      backgroundTaskCount,
      contextUsage,
      sessionUsage,
    };
  }, [project, catalogModels, preference, selection, engine, slot, catalogSlot, isNewConversation, state, backgroundTaskCount, contextUsage, sessionUsage]);

  const resolved = useResolvedMascot(mascotContext);
  const modelLabel = mascotContext?.modelName || mascotContext?.modelId || mascotContext?.engineLabel || null;

  const effortLabel = useMemo(() => {
    if (!mascotContext) return null;
    const personalEffort = preference?.reasoningEffort;
    const matched = mascotContext.model;
    const defaultEffort = matched && personalEffort && matched.reasoningEfforts.some((item) => item.value === personalEffort)
      ? personalEffort
      : matched?.defaultReasoningEffort ?? null;
    const effective = selection.reasoningEffort || (matched?.reasoningEfforts.length ? defaultEffort : null);
    return effective ? effortName(effective) : null;
  }, [mascotContext, preference?.reasoningEffort, selection.reasoningEffort]);

  const tier = useMemo(() => {
    if (!mascotContext || !engineProfiles[engine].serviceTier) return { label: null, fast: false };
    const tiers = mascotContext.model?.serviceTiers ?? [];
    const personalTier = preference?.serviceTier;
    const defaultTier = personalTier && serviceTierSupported(personalTier, tiers)
      ? personalTier
      : mascotContext.model?.defaultServiceTier ?? null;
    const effective = selection.serviceTier ?? defaultTier;
    if (tiers.length === 0 && selection.serviceTier === null) return { label: null, fast: false };
    return {
      label: serviceTierName(effective, tiers),
      fast: Boolean(effective && effective !== standardServiceTier),
    };
  }, [mascotContext, engine, preference?.serviceTier, selection.serviceTier]);

  return {
    mascot: resolved?.mascot ?? null,
    state,
    backgroundTaskCount,
    modelLabel,
    effortLabel,
    tierLabel: tier.label,
    tierFast: tier.fast,
    contextUsage,
    sessionUsage,
  };
}
