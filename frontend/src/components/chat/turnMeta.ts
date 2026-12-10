import { engineProfiles, type AgentEngine } from "../../engines";
import type { AgentModel, AgentPreference, OrchestrationMode, Session, Turn } from "../../types";
import { effortName } from "./ReasoningEffortControl";
import { serviceTierName, serviceTierSupported, standardServiceTier } from "./ServiceTierControl";

export interface TurnAuthorMeta {
  modelLabel: string | null;
  effortLabel: string | null;
  tierLabel: string | null;
  tierFast: boolean;
  workModeLabel: string | null;
}

function resolveWorkModeLabel(
  engine: AgentEngine,
  agentMode: string | null | undefined,
  orchestrationMode: OrchestrationMode | null | undefined,
): string | null {
  const parts: string[] = [];
  if (agentMode === "plan") parts.push("Plan");
  if (engineProfiles[engine].orchestration) {
    if (orchestrationMode === "super") parts.push("Super");
    else if (orchestrationMode === "hybrid") parts.push("Hybrid");
  }
  return parts.length ? parts.join(" · ") : null;
}

function hasRecordedTurnMeta(turn?: Turn): boolean {
  if (!turn) return false;
  return Boolean(turn.model || turn.reasoning_effort || turn.service_tier || turn.agent_mode || turn.orchestration_mode);
}

/** Fallback context window for existing sessions recorded before backend window tracking was enabled for all engines. */
export function inferFallbackContextWindow(model: string | null | undefined, engine: AgentEngine): number {
  const raw = model?.trim().toLowerCase() ?? "";
  if (/\[1m\]/i.test(raw)) return 1_000_000;
  const clean = raw.replace(/\[[^\]]*\]$/, "");
  if (clean.startsWith("gemini-")) return 1_000_000;
  if (clean.startsWith("claude-")) return 200_000;
  if (clean.startsWith("gpt-5") || clean.includes("codex")) return 272_000;
  if (clean.startsWith("gpt-4.1")) return 1_047_576;
  if (clean.startsWith("gpt-4o") || clean.startsWith("gpt-oss")) return 128_000;
  if (/^o[134](?:\b|-)/.test(clean)) return 200_000;
  if (engine === "claude") return 200_000;
  if (engine === "antigravity") return 1_000_000;
  if (engine === "pi") return 128_000;
  return 0;
}

/** Resolves human-readable model, reasoning effort, speed tier, and work mode metadata for an assistant reply header. */
export function resolveTurnAuthorMeta(options: {
  engine: AgentEngine;
  turn?: Turn;
  session?: Session;
  models?: AgentModel[];
  preference?: AgentPreference;
}): TurnAuthorMeta {
  const { engine, turn, session, models = [], preference } = options;
  const legacyFallback = !hasRecordedTurnMeta(turn);

  const rawModel = turn?.model ?? (legacyFallback ? session?.model : null) ?? null;
  const personalModel = preference?.model ? models.find((item) => item.id === preference.model) : undefined;
  const defaultModel = personalModel ?? models.find((item) => item.isDefault);
  const matchedModel = rawModel ? models.find((item) => item.id === rawModel) : defaultModel;
  const modelLabel = matchedModel?.name || rawModel || null;

  const rawEffort = turn?.reasoning_effort ?? (legacyFallback ? session?.reasoning_effort : null) ?? null;
  const personalEffort = preference?.reasoningEffort;
  const defaultEffort = matchedModel && personalEffort && matchedModel.reasoningEfforts.some((item) => item.value === personalEffort)
    ? personalEffort
    : matchedModel?.defaultReasoningEffort ?? null;
  const effectiveEffort = rawEffort || (matchedModel?.reasoningEfforts.length ? defaultEffort : null);
  const effortLabel = effectiveEffort ? effortName(effectiveEffort) : null;

  const rawTier = turn?.service_tier ?? (legacyFallback ? session?.service_tier : null) ?? null;
  const tiers = matchedModel?.serviceTiers ?? [];
  const personalTier = preference?.serviceTier;
  const defaultTier = personalTier && serviceTierSupported(personalTier, tiers)
    ? personalTier
    : matchedModel?.defaultServiceTier ?? null;
  const effectiveTier = rawTier ?? defaultTier;
  const showTier = engineProfiles[engine].serviceTier
    && (rawTier !== null || (!!effectiveTier && effectiveTier !== standardServiceTier));
  const tierFast = showTier && !!effectiveTier && effectiveTier !== standardServiceTier;
  const tierLabel = showTier ? serviceTierName(effectiveTier, tiers) : null;

  const agentMode = turn?.agent_mode ?? session?.agent_mode ?? "normal";
  const sessionOrchestration: OrchestrationMode = session?.orchestration_mode ?? (session?.orchestration ? "hybrid" : "off");
  const orchestrationMode = turn?.orchestration_mode ?? (legacyFallback ? sessionOrchestration : "off");
  const workModeLabel = resolveWorkModeLabel(engine, agentMode, orchestrationMode);

  return { modelLabel, effortLabel, tierLabel, tierFast, workModeLabel };
}
