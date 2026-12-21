import { lstat, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isUserApiSlotId,
  resolveUserApiModelContextWindow,
  userCodexApiHomeDir,
  type CodexCustomApiFeatures,
} from '../../accounts/user-api.js';
import type { ResolvedUserSystemPrompt } from '../../accounts/user-system-prompts.js';
import { HttpError } from '../../models.js';
import type { AgentConfig, AgentContext } from '../types.js';

export interface CodexCustomApiRuntime {
  codexHome: string;
  secrets: Record<string, string>;
  features: CodexCustomApiFeatures;
  defaultModel: string | null;
  contextWindow: number | null;
  systemPrompt: ResolvedUserSystemPrompt | null;
}

const tomlString = (value: string): string => JSON.stringify(value);

async function ensureSymlink(target: string, linkPath: string): Promise<void> {
  try {
    await lstat(linkPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await symlink(target, linkPath);
}

/**
 * Prepares an isolated per-provider `CODEX_HOME` and secret environment map for a user's custom Codex API provider.
 * Secrets are never written to `config.toml`; Codex reads them from `env_key` / `env_http_headers` supplied via stdin.
 */
export async function prepareCodexCustomApi(
  config: Pick<AgentConfig, 'dataDir' | 'userApiProviders' | 'userSystemPrompts'>,
  context: Pick<AgentContext, 'user' | 'slot' | 'session'>,
): Promise<CodexCustomApiRuntime | null> {
  if (!isUserApiSlotId(context.slot.id)) return null;
  if (!config.userApiProviders) throw new HttpError(500, '自定义 API 服务尚未初始化');
  const { provider, apiKey, headers, codexFeatures, models } = config.userApiProviders.readSecrets(context.user.id, context.slot.id);

  const root = userCodexApiHomeDir(config.dataDir, context.user.id);
  const codexHome = path.join(root, 'homes', provider.id);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  for (const subdir of ['sessions', 'archived_sessions', 'thread-writer-locks']) {
    const sharedDir = path.join(root, subdir);
    await mkdir(sharedDir, { recursive: true, mode: 0o700 });
    await ensureSymlink(sharedDir, path.join(codexHome, subdir));
  }

  const secrets: Record<string, string> = {};
  if (apiKey) secrets.CLINAVAT_CODEX_API_KEY = apiKey;

  const envHeaderEntries: string[] = [];
  let headerIdx = 0;
  for (const [key, value] of Object.entries(headers)) {
    const varName = `CLINAVAT_CODEX_HDR_${headerIdx++}`;
    secrets[varName] = value;
    envHeaderEntries.push(`${tomlString(key)} = ${tomlString(varName)}`);
  }

  const defaultModel = context.session.model?.trim() || models[0]?.id || null;
  const selectedModel = defaultModel
    ? (models.find(item => item.id === defaultModel) ?? { id: defaultModel })
    : null;
  const contextWindow = selectedModel ? resolveUserApiModelContextWindow(selectedModel) : null;
  const wireApi = codexFeatures.wireApi
    ?? (provider.api_protocol === 'openai-completions' ? 'chat' : 'responses');
  const supportsWebsockets = provider.supports_websockets === 1;
  const modelCatalogUrl = provider.model_catalog_url || `${provider.base_url.replace(/\/+$/, '')}/models`;
  const webSearch = codexFeatures.webSearch ?? 'live';
  const networkAccess = codexFeatures.sandboxNetworkAccess ?? true;
  const apiKeyModelDiscovery = codexFeatures.apiKeyModelDiscovery ?? true;
  const imageGeneration = codexFeatures.imageGeneration ?? true;
  const responsesWebsocketsV2 = codexFeatures.responsesWebsocketsV2 ?? supportsWebsockets;
  const goals = codexFeatures.goals ?? true;

  const lines: string[] = [
    'model_provider = "clinavat_custom"',
    ...(defaultModel ? [`model = ${tomlString(defaultModel)}`, `review_model = ${tomlString(defaultModel)}`] : []),
    ...(contextWindow ? [`model_context_window = ${contextWindow}`] : []),
    `web_search = ${tomlString(webSearch)}`,
    '',
    '[shell_environment_policy]',
    'exclude = ["CLINAVAT_CODEX_*"]',
    '',
    '[sandbox_workspace_write]',
    `network_access = ${networkAccess ? 'true' : 'false'}`,
    '',
    '[model_providers.clinavat_custom]',
    `name = ${tomlString(provider.label)}`,
    `base_url = ${tomlString(provider.base_url)}`,
    `model_catalog_url = ${tomlString(modelCatalogUrl)}`,
    `wire_api = ${tomlString(wireApi)}`,
    `supports_websockets = ${supportsWebsockets ? 'true' : 'false'}`,
    'requires_openai_auth = false',
    ...(apiKey ? ['env_key = "CLINAVAT_CODEX_API_KEY"'] : []),
    ...(envHeaderEntries.length ? [`env_http_headers = { ${envHeaderEntries.join(', ')} }`] : []),
    '',
    '[features]',
    `api_key_model_discovery = ${apiKeyModelDiscovery ? 'true' : 'false'}`,
    `image_generation = ${imageGeneration ? 'true' : 'false'}`,
    `responses_websockets_v2 = ${responsesWebsocketsV2 ? 'true' : 'false'}`,
    `goals = ${goals ? 'true' : 'false'}`,
    '',
  ];

  await writeFile(path.join(codexHome, 'config.toml'), lines.join('\n'), { mode: 0o600 });

  return {
    codexHome,
    secrets,
    features: {
      webSearch,
      imageGeneration,
      responsesWebsocketsV2,
      apiKeyModelDiscovery,
      goals,
      sandboxNetworkAccess: networkAccess,
      wireApi,
    },
    defaultModel,
    contextWindow,
    systemPrompt: config.userSystemPrompts?.resolve(context.user.id, {
      sessionPromptId: context.session.system_prompt_id,
      providerPromptId: provider.system_prompt_id,
    }) ?? null,
  };
}
