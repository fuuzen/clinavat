import path from 'node:path';
import { HttpError, type Slot } from '../models.js';
import type { AgentModel } from '../agent/model-catalog.js';

export const userApiHarnesses = ['pi', 'codex'] as const;
export type UserApiHarness = typeof userApiHarnesses[number];

export const userApiProtocols = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const;
export type UserApiProtocol = typeof userApiProtocols[number];

export interface CodexCustomApiFeatures {
  webSearch?: 'live' | 'cached' | 'disabled';
  imageGeneration?: boolean;
  responsesWebsocketsV2?: boolean;
  apiKeyModelDiscovery?: boolean;
  goals?: boolean;
  sandboxNetworkAccess?: boolean;
  wireApi?: 'responses' | 'chat';
}

export interface UserApiModelConfig {
  id: string;
  name?: string;
  description?: string;
  reasoning?: boolean;
  reasoningEfforts?: { value: string; label: string; description?: string }[];
  defaultReasoningEffort?: string;
  serviceTiers?: { id: string; name: string; description?: string }[];
  defaultServiceTier?: string | null;
  input?: ('text' | 'image')[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  compat?: Record<string, unknown>;
}

export interface UserApiProviderRow {
  id: string;
  user_id: string;
  label: string;
  harness: UserApiHarness;
  api_protocol: UserApiProtocol;
  base_url: string;
  model_catalog_url: string | null;
  api_key_encrypted: string | null;
  auth_header: 0 | 1;
  supports_websockets: 0 | 1;
  headers_encrypted: string | null;
  codex_features_json: string | null;
  system_prompt_id: string | null;
  models_json: string;
  discovered_models_json: string | null;
  discovered_at: string | null;
  status: 'IDLE' | 'DISABLED';
  created_at: string;
  updated_at: string;
}

export interface PublicUserApiProvider {
  id: string;
  label: string;
  harness: UserApiHarness;
  apiProtocol: UserApiProtocol;
  baseUrl: string;
  modelCatalogUrl: string | null;
  hasApiKey: boolean;
  authHeader: boolean;
  supportsWebsockets: boolean;
  headerNames: string[];
  codexFeatures: CodexCustomApiFeatures;
  systemPromptId: string | null;
  models: UserApiModelConfig[];
  discoveredModels: UserApiModelConfig[];
  discoveredAt: string | null;
  status: 'IDLE' | 'DISABLED';
  createdAt: string;
  updatedAt: string;
}

export interface UserApiProviderInput {
  label: string;
  harness?: UserApiHarness;
  apiProtocol: UserApiProtocol;
  baseUrl: string;
  modelCatalogUrl?: string | null;
  apiKey?: string | null;
  authHeader?: boolean;
  supportsWebsockets?: boolean;
  headers?: Record<string, string> | null;
  codexFeatures?: CodexCustomApiFeatures | null;
  systemPromptId?: string | null;
  models?: UserApiModelConfig[];
  status?: 'IDLE' | 'DISABLED';
}

export interface CustomApiSettings {
  enabled: boolean;
  allowCustomBaseUrl: boolean;
  defaultWorkspaceEgressNode: string | null;
}

export interface UserApiPreset {
  id: string;
  label: string;
  harness: UserApiHarness;
  apiProtocol: UserApiProtocol;
  baseUrl: string;
  authHeader: boolean;
  supportsWebsockets?: boolean;
  codexFeatures?: CodexCustomApiFeatures;
  sampleModels: UserApiModelConfig[];
}

export const userApiPresets: readonly UserApiPreset[] = [
  {
    id: 'codex-responses',
    label: 'Codex Responses API',
    harness: 'codex',
    apiProtocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    authHeader: true,
    supportsWebsockets: true,
    codexFeatures: {
      webSearch: 'live',
      imageGeneration: true,
      responsesWebsocketsV2: true,
      apiKeyModelDiscovery: true,
      goals: true,
      sandboxNetworkAccess: true,
      wireApi: 'responses',
    },
    sampleModels: [],
  },
  {
    id: 'opencode-zen',
    label: 'OpenCode Zen',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://opencode.ai/zen/v1',
    authHeader: true,
    sampleModels: [
      { id: 'big-pickle', name: 'Big Pickle', reasoning: true, input: ['text'], contextWindow: 200000, maxTokens: 32768 },
      { id: 'glm-5-free', name: 'GLM-5 Free', reasoning: true, input: ['text'], contextWindow: 200000, maxTokens: 16384 },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    authHeader: true,
    sampleModels: [
      { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1', reasoning: true, input: ['text'], contextWindow: 163840, maxTokens: 16384 },
      { id: 'qwen/qwen3-coder', name: 'Qwen3 Coder', reasoning: false, input: ['text'], contextWindow: 262144, maxTokens: 32768 },
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    authHeader: true,
    sampleModels: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 8192 },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 32768 },
    ],
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    authHeader: true,
    sampleModels: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek-V3', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 8192 },
      { id: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', name: 'Qwen3-Coder-480B', reasoning: false, input: ['text'], contextWindow: 262144, maxTokens: 32768 },
    ],
  },
  {
    id: 'dashscope',
    label: '阿里百炼 DashScope',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    authHeader: true,
    sampleModels: [
      { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus', reasoning: false, input: ['text'], contextWindow: 1000000, maxTokens: 65536 },
      { id: 'qwq-plus', name: 'QwQ Plus', reasoning: true, input: ['text'], contextWindow: 131072, maxTokens: 16384 },
    ],
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    authHeader: true,
    sampleModels: [
      { id: 'glm-4.5', name: 'GLM-4.5', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
    ],
  },
  {
    id: 'moonshot',
    label: 'Moonshot / Kimi',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    authHeader: true,
    sampleModels: [
      { id: 'kimi-k2-0711-preview', name: 'Kimi K2', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
    ],
  },
  {
    id: 'anthropic-compat',
    label: 'Anthropic 兼容端点',
    harness: 'pi',
    apiProtocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    authHeader: false,
    sampleModels: [],
  },
  {
    id: 'openai-compat',
    label: 'OpenAI 兼容 / 自建 vLLM',
    harness: 'pi',
    apiProtocol: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    authHeader: true,
    sampleModels: [],
  },
];

export const USER_API_PREFIX = 'uapi_';
export const DEFAULT_USER_API_CONTEXT_WINDOW = 128_000;

/**
 * Infers the maximum supported context window for known model families when upstream
 * `/models` metadata omits it or reports a smaller legacy default.
 */
export function inferKnownModelContextWindow(modelId: string | null | undefined): number | null {
  const raw = modelId?.trim().toLowerCase() ?? '';
  if (!raw) return null;
  if (/\[2m\]/i.test(raw)) return 2_000_000;
  if (/\[1m\]/i.test(raw)) return 1_000_000;

  const noBracket = raw.replace(/\[[^\]]*\]$/, '');
  const tail = noBracket.includes('/') ? noBracket.slice(noBracket.lastIndexOf('/') + 1) : noBracket;
  const clean = tail.replace(/:[^:]+$/, '');

  if (clean.startsWith('gemini-1.5-pro')) return 2_000_000;
  if (clean.startsWith('gemini-')) return 1_000_000;
  if (clean.startsWith('claude-')) return 200_000;
  if (/^gpt-6\.[2-9](?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^gpt-6\.1-(?:sol|terra)(?:$|[.-])/.test(clean)) return 500_000;
  if (clean.startsWith('gpt-6') || clean.startsWith('gpt-5') || clean.includes('codex')) return 272_000;
  if (clean.startsWith('gpt-4.1')) return 1_047_576;
  if (clean.startsWith('gpt-4o') || clean.startsWith('gpt-oss')) return 128_000;
  if (/^o[134](?:\b|-)/.test(clean)) return 200_000;

  if (/^glm-(?:5\.[4-9]|[6-9](?:$|[.-]))/.test(clean)) return 1_000_000;
  if (/^glm-(?:5(?:$|[.-])|4\.[6-9])/.test(clean)) return 200_000;
  if (clean.startsWith('glm-4.5')) return 128_000;

  if (/^deepseek-v[4-9](?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^deepseek-(?:v3|r1|chat|reasoner)(?:$|[.-])/.test(clean)) return 128_000;

  if (/^qwen(?:3-coder-plus|3\.5|-long|-turbo)(?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^qwen3(?:$|[.-])/.test(clean)) return 262_144;
  if (/^qwq(?:$|[.-])/.test(clean)) return 131_072;

  if (/^kimi-k2(?:\.5|-0905|-thinking)(?:$|[.-])/.test(clean)) return 262_144;
  if (/^kimi-k2(?:$|[.-])/.test(clean)) return 128_000;

  if (/^minimax-(?:m1|text-01)(?:$|[.-])/.test(clean)) return 1_000_000;
  if (/^minimax-m[2-9](?:$|[.-])/.test(clean)) return 200_000;

  if (clean.startsWith('llama-4-maverick') || clean.startsWith('llama-4-scout')) return 1_000_000;

  return null;
}

/** Resolves the active maximum context window for a custom API model. */
export function resolveUserApiModelContextWindow(model: Pick<UserApiModelConfig, 'id' | 'contextWindow'>): number {
  const configured = typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow > 0
    ? Math.round(model.contextWindow)
    : 0;
  if (configured > 0) return configured;
  return inferKnownModelContextWindow(model.id) ?? DEFAULT_USER_API_CONTEXT_WINDOW;
}

export function isUserApiSlotId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(USER_API_PREFIX);
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try { parsed = new URL(trimmed); }
  catch { throw new HttpError(400, 'API Base URL 格式无效，请填写完整的 http:// 或 https:// 地址'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'API Base URL 仅支持 http:// 或 https:// 协议');
  }
  if (parsed.username || parsed.password) throw new HttpError(400, 'API Base URL 不能包含内嵌认证信息');
  return parsed.toString().replace(/\/+$/, '');
}

export const presetBaseUrls = new Set(userApiPresets.map(item => normalizeBaseUrl(item.baseUrl)));

export function parseUserApiModels(raw: string | null): UserApiModelConfig[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is UserApiModelConfig => typeof item?.id === 'string' && item.id.trim().length > 0) : [];
  } catch { return []; }
}

export function parseCodexFeatures(raw: string | null | undefined): CodexCustomApiFeatures {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as CodexCustomApiFeatures : {};
  } catch { return {}; }
}

const piReasoningEfforts = [
  { value: 'off', label: 'Off' },
  { value: 'minimal', label: 'Minimal' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

const codexReasoningEfforts = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra High' },
  { value: 'max', label: 'Max' },
  { value: 'ultra', label: 'Ultra' },
  { value: 'persistent', label: 'Persistent' },
];

export function userApiCatalogModels(row: Pick<UserApiProviderRow, 'models_json' | 'discovered_models_json'> & { harness?: UserApiHarness }): AgentModel[] {
  const configured = parseUserApiModels(row.models_json);
  const discovered = parseUserApiModels(row.discovered_models_json);
  const discoveredById = new Map(discovered.map(item => [item.id, item]));
  const list = configured.length ? configured : discovered;
  const isCodex = row.harness === 'codex';
  const fallbackEfforts = isCodex ? codexReasoningEfforts : piReasoningEfforts;
  return list.map((model, index) => {
    const discoveredMatch = discoveredById.get(model.id);
    const nativeEfforts = model.reasoningEfforts?.length
      ? model.reasoningEfforts
      : discoveredMatch?.reasoningEfforts?.length
        ? discoveredMatch.reasoningEfforts
        : undefined;
    const supportsReasoning = Boolean(nativeEfforts?.length) || Boolean(model.reasoning) || (isCodex && /^(gpt-[56]|o[134]|codex)/i.test(model.id));
    const reasoningEfforts = nativeEfforts ?? (supportsReasoning ? fallbackEfforts : []);
    const defaultReasoningEffort = model.defaultReasoningEffort ?? discoveredMatch?.defaultReasoningEffort ?? (reasoningEfforts.length ? 'medium' : undefined);
    const serviceTiers = model.serviceTiers?.length ? model.serviceTiers : discoveredMatch?.serviceTiers;
    const defaultServiceTier = model.defaultServiceTier !== undefined ? model.defaultServiceTier : discoveredMatch?.defaultServiceTier;
    const description = model.description ?? discoveredMatch?.description;
    return {
      id: model.id,
      name: model.name?.trim() || model.id,
      ...(description ? { description } : {}),
      reasoningEfforts,
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(serviceTiers?.length ? { serviceTiers } : {}),
      ...(defaultServiceTier !== undefined ? { defaultServiceTier } : {}),
      isDefault: index === 0,
    };
  });
}

export function userPiHomeDir(dataDir: string, userId: string): string {
  return path.join(dataDir, 'users', userId, 'engine-state', 'pi');
}

export function userCodexApiHomeDir(dataDir: string, userId: string): string {
  return path.join(dataDir, 'users', userId, 'engine-state', 'codex-api');
}

export function userApiRowToSlot(row: UserApiProviderRow, dataDir: string): Slot {
  const harness: UserApiHarness = row.harness === 'codex' ? 'codex' : 'pi';
  const catalog = userApiCatalogModels({ ...row, harness });
  return {
    id: row.id,
    label: row.label,
    home_dir: harness === 'codex' ? userCodexApiHomeDir(dataDir, row.user_id) : userPiHomeDir(dataDir, row.user_id),
    engine: harness,
    status: row.status,
    auth_method: 'token',
    token_expires_at: null,
    members_can_reset: 0,
    model_catalog: JSON.stringify(catalog),
    model_catalog_at: row.discovered_at ?? row.updated_at,
    credential_revision: 0,
    system_prompt_id: row.system_prompt_id ?? null,
    updated_at: row.updated_at,
  };
}

export function sanitizeUserApiModels(models: UserApiModelConfig[]): UserApiModelConfig[] {
  const seen = new Set<string>();
  const out: UserApiModelConfig[] = [];
  for (const item of models) {
    const id = item.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const reasoningEfforts = Array.isArray(item.reasoningEfforts)
      ? item.reasoningEfforts
        .filter((entry): entry is { value: string; label: string; description?: string } =>
          typeof entry?.value === 'string' && entry.value.trim().length > 0 && typeof entry?.label === 'string' && entry.label.trim().length > 0)
        .map(entry => ({
          value: entry.value.trim(),
          label: entry.label.trim(),
          ...(typeof entry.description === 'string' && entry.description.trim() ? { description: entry.description.trim() } : {}),
        }))
      : undefined;
    const serviceTiers = Array.isArray(item.serviceTiers)
      ? item.serviceTiers
        .filter((tier): tier is { id: string; name: string; description?: string } =>
          typeof tier?.id === 'string' && tier.id.trim().length > 0 && typeof tier?.name === 'string' && tier.name.trim().length > 0)
        .map(tier => ({
          id: tier.id.trim(),
          name: tier.name.trim(),
          ...(typeof tier.description === 'string' && tier.description.trim() ? { description: tier.description.trim() } : {}),
        }))
      : undefined;
    const clean: UserApiModelConfig = {
      id,
      ...(item.name?.trim() ? { name: item.name.trim() } : {}),
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      reasoning: Boolean(item.reasoning || reasoningEfforts?.length),
      ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
      ...(item.defaultReasoningEffort?.trim() ? { defaultReasoningEffort: item.defaultReasoningEffort.trim() } : {}),
      ...(serviceTiers?.length ? { serviceTiers } : {}),
      ...(item.defaultServiceTier !== undefined ? { defaultServiceTier: item.defaultServiceTier } : {}),
      input: Array.isArray(item.input) && item.input.includes('image') ? ['text', 'image'] : ['text'],
      ...(typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow) && item.contextWindow > 0
        ? { contextWindow: Math.round(item.contextWindow) } : {}),
      ...(typeof item.maxTokens === 'number' && Number.isFinite(item.maxTokens) && item.maxTokens > 0
        ? { maxTokens: Math.round(item.maxTokens) } : {}),
      ...(item.cost && typeof item.cost.input === 'number' && typeof item.cost.output === 'number' ? {
        cost: {
          input: Math.max(0, Number(item.cost.input) || 0),
          output: Math.max(0, Number(item.cost.output) || 0),
          cacheRead: Math.max(0, Number(item.cost.cacheRead) || 0),
          cacheWrite: Math.max(0, Number(item.cost.cacheWrite) || 0),
        },
      } : {}),
      ...(item.compat && typeof item.compat === 'object' && !Array.isArray(item.compat) ? { compat: item.compat } : {}),
    };
    out.push(clean);
    if (out.length >= 250) break;
  }
  return out;
}

/** Ensures probed models always use the largest known or reported context window. */
export function enrichProbedModels(models: UserApiModelConfig[]): UserApiModelConfig[] {
  return sanitizeUserApiModels(models).map(model => {
    const known = inferKnownModelContextWindow(model.id) ?? 0;
    const probed = model.contextWindow && model.contextWindow > 0 ? model.contextWindow : 0;
    const bestWindow = Math.max(probed, known);
    return bestWindow > 0 ? { ...model, contextWindow: bestWindow } : model;
  });
}

/** Merges newly probed models into a user's editable list while preserving existing edits. */
export function mergeUserApiModels(existing: UserApiModelConfig[], discovered: UserApiModelConfig[]): UserApiModelConfig[] {
  const discoveredById = new Map(discovered.map(item => [item.id, item]));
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
      ...(fresh.description ? { description: fresh.description } : {}),
      ...(fresh.reasoningEfforts?.length ? { reasoningEfforts: fresh.reasoningEfforts } : {}),
      ...(fresh.defaultReasoningEffort ? { defaultReasoningEffort: fresh.defaultReasoningEffort } : {}),
      ...(fresh.serviceTiers?.length ? { serviceTiers: fresh.serviceTiers } : {}),
      ...(fresh.defaultServiceTier !== undefined ? { defaultServiceTier: fresh.defaultServiceTier } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    });
  }
  for (const item of discovered) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return sanitizeUserApiModels(merged);
}
