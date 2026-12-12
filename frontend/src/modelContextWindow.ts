import type { UserApiModelConfig } from "./types";

export const DEFAULT_USER_API_CONTEXT_WINDOW = 128_000;

export const CONTEXT_WINDOW_TIERS = [
  { value: 32_000, label: "32K" },
  { value: 64_000, label: "64K" },
  { value: 128_000, label: "128K" },
  { value: 200_000, label: "200K" },
  { value: 256_000, label: "256K" },
  { value: 512_000, label: "512K" },
  { value: 1_000_000, label: "1M" },
  { value: 2_000_000, label: "2M" },
] as const;

export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "128K";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions >= 10 || Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${thousands >= 100 || Number.isInteger(thousands) ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(tokens));
}

export function inferKnownModelContextWindow(modelId: string | null | undefined): number | null {
  const raw = modelId?.trim().toLowerCase() ?? "";
  if (!raw) return null;
  if (/\[2m\]/i.test(raw)) return 2_000_000;
  if (/\[1m\]/i.test(raw)) return 1_000_000;

  const noBracket = raw.replace(/\[[^\]]*\]$/, "");
  const tail = noBracket.includes("/") ? noBracket.slice(noBracket.lastIndexOf("/") + 1) : noBracket;
  const clean = tail.replace(/:[^:]+$/, "");

  if (clean.startsWith("gemini-1.5-pro")) return 2_000_000;
  if (clean.startsWith("gemini-")) return 1_000_000;
  if (clean.startsWith("claude-")) return 200_000;
  if (/^gpt-6\.[2-9](?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^gpt-6\.1-(?:sol|terra)(?:$|[.-])/.test(clean)) return 500_000;
  if (clean.startsWith("gpt-6") || clean.startsWith("gpt-5") || clean.includes("codex")) return 272_000;
  if (clean.startsWith("gpt-4.1")) return 1_047_576;
  if (clean.startsWith("gpt-4o") || clean.startsWith("gpt-oss")) return 128_000;
  if (/^o[134](?:\b|-)/.test(clean)) return 200_000;

  if (/^glm-(?:5\.[4-9]|[6-9](?:$|[.-]))/.test(clean)) return 1_000_000;
  if (/^glm-(?:5(?:$|[.-])|4\.[6-9])/.test(clean)) return 200_000;
  if (clean.startsWith("glm-4.5")) return 128_000;

  if (/^deepseek-v[4-9](?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^deepseek-(?:v3|r1|chat|reasoner)(?:$|[.-])/.test(clean)) return 128_000;

  if (/^qwen(?:3-coder-plus|3\.5|-long|-turbo)(?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^qwen3(?:$|[.-])/.test(clean)) return 262_144;
  if (/^qwq(?:$|[.-])/.test(clean)) return 131_072;

  if (/^kimi-k2(?:\.5|-0905|-thinking)(?:$|[.-])/.test(clean)) return 262_144;
  if (/^kimi-k2(?:$|[.-])/.test(clean)) return 128_000;

  if (/^minimax-(?:m1|text-01)(?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^minimax-m[2-9](?:$|[.-])/.test(clean)) return 200_000;

  if (clean.startsWith("llama-4-maverick") || clean.startsWith("llama-4-scout")) return 1_000_000;

  return null;
}

export function resolveModelContextWindow(model: Pick<UserApiModelConfig, "id" | "contextWindow">): number {
  const configured = typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0
    ? Math.round(model.contextWindow)
    : 0;
  if (configured > 0) return configured;
  return inferKnownModelContextWindow(model.id) ?? DEFAULT_USER_API_CONTEXT_WINDOW;
}

/** Merges upstream probed models into the user's editable list without discarding existing edits. */
export function mergeProbedModels(
  existing: UserApiModelConfig[],
  discovered: UserApiModelConfig[],
): { merged: UserApiModelConfig[]; addedCount: number } {
  const discoveredById = new Map(discovered.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const merged: UserApiModelConfig[] = [];

  for (const item of existing) {
    seen.add(item.id);
    const fresh = discoveredById.get(item.id);
    if (!fresh) {
      merged.push(item);
      continue;
    }
    const contextWindow = item.contextWindow && item.contextWindow > 0
      ? item.contextWindow
      : fresh.contextWindow;
    const maxTokens = item.maxTokens && item.maxTokens > 0
      ? item.maxTokens
      : fresh.maxTokens;
    merged.push({
      ...fresh,
      ...item,
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    });
  }

  let addedCount = 0;
  for (const item of discovered) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push({ ...item });
      addedCount += 1;
    }
  }

  return { merged, addedCount };
}
