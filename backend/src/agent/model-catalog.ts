import type { Store } from '../database.js';
import { HttpError } from '../models.js';
import { agentEnvironment, observeProcessClose, terminateProcess } from './environment.js';
import type { ExecutionScope } from '../execution/types.js';
import { readJsonLines } from './ndjson.js';
import { RpcClient } from './rpc.js';
import type { AgentConfig, AgentContext } from './types.js';
import type { AgentEngine } from './engines.js';
import { orchestrationModeOf } from './orchestration-tools.js';
import { isUserApiSlotId, userApiCatalogModels, type UserApiModelConfig, type UserApiProviderRow } from '../accounts/user-api.js';
import { prepareCodexCustomApi } from './codex/custom-api.js';

export interface AgentModel {
  id: string;
  name: string;
  description?: string;
  reasoningEfforts: { value: string; label: string; description?: string }[];
  defaultReasoningEffort?: string;
  /** Codex's speed tiers, such as Fast; "default", standard speed, is accepted for every model. */
  serviceTiers?: { id: string; name: string; description?: string }[];
  defaultServiceTier?: string | null;
  isDefault?: boolean;
}

export interface AgentSelection {
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
}

/** The catalog depends only on the account and the slot's CLI, never on a project. */
export type CatalogContext = Pick<AgentContext, 'user' | 'slot'> & {
  session: Pick<AgentContext['session'], 'engine' | 'orchestration' | 'orchestration_mode' | 'parent_session_id'>;
};
type ProbeContext = Omit<AgentContext, 'project'>;

export interface SlotModelCatalog { models: AgentModel[]; refreshedAt: string }

/** Each slot's last catalog, kept until someone with access to the slot asks to read it again. */
export class SlotModelCatalogs {
  private reading = new Map<string, Promise<SlotModelCatalog>>();

  constructor(private readonly store: Store) {}

  read(slotId: string): SlotModelCatalog | undefined {
    if (isUserApiSlotId(slotId)) {
      const row = this.store.get<Pick<UserApiProviderRow, 'harness' | 'models_json' | 'discovered_models_json' | 'discovered_at' | 'updated_at'>>(
        'SELECT harness,models_json,discovered_models_json,discovered_at,updated_at FROM user_api_providers WHERE id=?', slotId);
      if (!row) return undefined;
      const models = userApiCatalogModels(row);
      if (!models.length) return undefined;
      return { models, refreshedAt: row.discovered_at ?? row.updated_at };
    }
    const row = this.store.get<{ model_catalog: string | null; model_catalog_at: string | null }>(
      'SELECT model_catalog,model_catalog_at FROM account_slots WHERE id=?', slotId);
    if (!row?.model_catalog || !row.model_catalog_at) return undefined;
    return { models: JSON.parse(row.model_catalog) as AgentModel[], refreshedAt: row.model_catalog_at };
  }

  /** Concurrent requests for one slot share a single CLI start. */
  probe(slotId: string, read: () => Promise<AgentModel[]>): Promise<SlotModelCatalog> {
    const pending = this.reading.get(slotId);
    if (pending) return pending;
    const request = read().then(models => {
      const refreshedAt = new Date().toISOString();
      if (!isUserApiSlotId(slotId)) {
        this.store.run('UPDATE account_slots SET model_catalog=?,model_catalog_at=? WHERE id=?', JSON.stringify(models), refreshedAt, slotId);
      }
      return { models, refreshedAt };
    }).finally(() => this.reading.delete(slotId));
    this.reading.set(slotId, request);
    return request;
  }
}

// Effort names stay in the CLIs' own English terms.
const effortLabels: Record<string, string> = { xhigh: 'Extra High' };
const effortOption = (value: string, description?: string) => ({
  value,
  label: effortLabels[value] || value.charAt(0).toUpperCase() + value.slice(1),
  ...(description ? { description } : {}),
});

function codexServiceTiers(tiers: unknown): AgentModel['serviceTiers'] {
  if (!Array.isArray(tiers)) return [];
  return tiers.filter(tier => typeof tier?.id === 'string' && tier.id && typeof tier.name === 'string')
    .map(tier => ({ id: tier.id, name: tier.name, ...(typeof tier.description === 'string' && tier.description ? { description: tier.description } : {}) }));
}

// Runs in the slot's home (or user's workspace container for custom API providers), so no project is mounted just to read the catalog.
const probeScope = (context: ProbeContext): ExecutionScope => (
  isUserApiSlotId(context.slot.id)
    ? { userId: context.user.id, paths: [context.runtime_home] }
    : { userId: context.user.id, slotId: context.slot.id, paths: [context.runtime_home] }
);

async function codexModels(config: AgentConfig, context: ProbeContext): Promise<AgentModel[]> {
  const { execution } = config;
  const customApi = await prepareCodexCustomApi(config, context);
  const scope = probeScope(context);
  const binary = await execution.binary(scope, 'codex');
  const env = {
    ...agentEnvironment(execution, context, scope),
    ...(customApi ? { CODEX_HOME: customApi.codexHome } : {}),
  };
  const child = await execution.spawn(binary, ['-c', 'cli_auth_credentials_store="file"', '-c', `projects.${JSON.stringify(context.runtime_home)}.trust_level="untrusted"`, 'app-server'], {
    scope, cwd: context.runtime_home, env,
    ...(customApi ? { secrets: customApi.secrets } : {}),
  });
  const closed = observeProcessClose(child);
  child.stderr.resume();
  const rpc = new RpcClient(child, async message => {
    if (message.id !== undefined && message.method) rpc.send({ id: message.id, error: { code: -32601, message: 'Model discovery only' } });
  }, () => undefined);
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'clinavat_models', title: 'Clinavat Models', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }, 15000);
    rpc.send({ method: 'initialized', params: {} });
    const models: AgentModel[] = [];
    let cursor: string | undefined;
    do {
      const page = await rpc.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) }, 15000);
      if (!Array.isArray(page?.data)) throw new Error('Codex 未返回有效模型目录');
      for (const model of page.data) {
        if (typeof model.model !== 'string' || model.hidden === true) continue;
        models.push({
          id: model.model, name: String(model.displayName || model.model),
          ...(typeof model.description === 'string' ? { description: model.description } : {}),
          reasoningEfforts: Array.isArray(model.supportedReasoningEfforts)
            ? model.supportedReasoningEfforts.filter((item: any) => typeof item.reasoningEffort === 'string')
              .map((item: any) => effortOption(item.reasoningEffort, typeof item.description === 'string' && item.description ? item.description : undefined)) : [],
          ...(typeof model.defaultReasoningEffort === 'string' ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
          serviceTiers: codexServiceTiers(model.serviceTiers),
          defaultServiceTier: typeof model.defaultServiceTier === 'string' && model.defaultServiceTier ? model.defaultServiceTier : null,
          isDefault: model.isDefault === true,
        });
      }
      cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
      if (models.length > 1000) throw new Error('Codex 模型目录过大');
    } while (cursor);
    if (customApi && !models.length) return [];
    const settings = await rpc.request('config/read', { includeLayers: false }, 15000);
    const configuredModel = typeof settings?.config?.model === 'string' ? settings.config.model : undefined;
    const configuredEffort = typeof settings?.config?.model_reasoning_effort === 'string' ? settings.config.model_reasoning_effort : undefined;
    const configuredTier = typeof settings?.config?.service_tier === 'string' && settings.config.service_tier ? settings.config.service_tier : undefined;
    const defaultId = configuredModel || models.find(model => model.isDefault)?.id;
    if (configuredModel && !models.some(model => model.id === configuredModel)) {
      models.unshift({ id: configuredModel, name: configuredModel, description: 'CLI 配置的默认模型，未提供思考强度能力信息', reasoningEfforts: [], isDefault: true });
    }
    return models.map(model => ({
      ...model,
      isDefault: model.id === defaultId,
      ...(model.id === defaultId && configuredEffort && model.reasoningEfforts.some(option => option.value === configuredEffort)
        ? { defaultReasoningEffort: configuredEffort } : {}),
      // The CLI's configured tier applies to whichever model a thread runs.
      ...(configuredTier && (configuredTier === 'default' || model.serviceTiers?.some(tier => tier.id === configuredTier))
        ? { defaultServiceTier: configuredTier } : {}),
    }));
  } finally {
    rpc.close();
    child.stdin.end();
    terminateProcess(child);
    await closed;
  }
}

async function claudeModels(config: AgentConfig, context: ProbeContext): Promise<AgentModel[]> {
  const { execution } = config;
  const scope = probeScope(context);
  const binary = await execution.binary(scope, 'claude');
  const child = await execution.spawn(binary, [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--restricted', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', '', '--disable-slash-commands', '--no-session-persistence',
  ], {
    scope, cwd: context.runtime_home, env: agentEnvironment(execution, context, scope),
    secrets: await config.credentials.secretEnvironment(context.slot.id),
  });
  const closed = observeProcessClose(child);
  child.stderr.resume();
  let closeLines: (() => void) | undefined;
  try {
    const result = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Claude 模型目录查询超时')), 20000);
      const settle = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        if (error) reject(error); else resolve(value);
      };
      const lines = readJsonLines(child.stdout, event => {
        if (event.type !== 'control_response' || event.response?.request_id !== 'model-catalog') return;
        if (event.response.subtype !== 'success') settle(new Error(String(event.response.error || 'Claude 模型目录查询失败')));
        else settle(undefined, event.response.response);
      }, error => settle(error));
      closeLines = lines.close;
      child.once('error', error => settle(error));
      child.once('close', () => settle(new Error('Claude 在返回模型目录前退出')));
      child.stdin.once('error', error => settle(error));
      child.stdin.write(JSON.stringify({
        type: 'control_request', request_id: 'model-catalog', request: { subtype: 'initialize' },
      }) + '\n');
    });
    if (!Array.isArray(result?.models)) throw new Error('Claude 未返回有效模型目录，请升级官方 CLI');
    return result.models.filter((model: any) => typeof model.value === 'string').map((model: any) => ({
      id: model.value, name: String(model.displayName || model.value),
      ...(typeof model.description === 'string' ? { description: model.description } : {}),
      reasoningEfforts: model.supportsEffort && Array.isArray(model.supportedEffortLevels)
        ? model.supportedEffortLevels.filter((value: unknown) => typeof value === 'string').map((value: string) => effortOption(value)) : [],
      isDefault: model.value === 'default',
    }));
  } finally {
    closeLines?.();
    child.stdin.end();
    terminateProcess(child);
    await closed;
  }
}

const effortOrder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const effortSuffix = new RegExp(`^(.+)-(${effortOrder.join('|')})$`);

/**
 * agy lists one model ID per thinking level, such as gemini-3.8-flash-high, while its conversations pick the base
 * model and the level separately. A suffix names a level only when the base has more than one of them:
 * gpt-oss-120b-medium is a model of its own.
 */
export function groupAntigravityModels(entries: { id: string; label: string }[]): AgentModel[] {
  const variants = new Map<string, string[]>();
  for (const { id } of entries) {
    const match = effortSuffix.exec(id);
    if (match) variants.set(match[1], [...variants.get(match[1]) ?? [], match[2]]);
  }
  const models = new Map<string, AgentModel>();
  for (const { id, label } of entries) {
    const match = effortSuffix.exec(id);
    const efforts = match ? variants.get(match[1])! : [];
    if (match && efforts.length > 1) {
      if (!models.has(match[1])) models.set(match[1], { id: match[1], name: label.replace(/\s*\([^)]*\)$/, ''),
        reasoningEfforts: [...efforts].sort((left, right) => effortOrder.indexOf(left) - effortOrder.indexOf(right)).map(value => effortOption(value)) });
    } else models.set(id, { id, name: label, reasoningEfforts: [] });
  }
  return [...models.values()];
}

async function antigravityModels(config: AgentConfig, context: ProbeContext): Promise<AgentModel[]> {
  const { execution } = config;
  const scope = probeScope(context);
  // The output format must come before the subcommand.
  const result = await execution.run(await execution.binary(scope, 'agy'), ['--output-format', 'json', 'models'], {
    scope, cwd: context.runtime_home, env: agentEnvironment(execution, context, scope), timeout: 60_000, maxBytes: 1024 * 1024 });
  const line = result.stdout.split('\n').map(item => item.trim()).filter(item => item.startsWith('{')).at(-1);
  const models = line ? JSON.parse(line)?.command?.data?.models : undefined;
  if (!Array.isArray(models)) {
    throw new Error(`Antigravity 未返回有效模型目录：${(result.stderr || result.stdout).trim().slice(0, 300) || `退出码 ${result.code}`}`);
  }
  return groupAntigravityModels(models.filter((model: any) => typeof model?.id === 'string')
    .map((model: any) => ({ id: model.id, label: typeof model.label === 'string' ? model.label : model.id })));
}

async function userApiModels(config: AgentConfig, context: ProbeContext): Promise<AgentModel[]> {
  if (!config.userApiProviders) throw new Error('自定义 API 服务尚未初始化');
  // For Codex custom API providers, prefer Codex CLI's native `model/list` so per-model reasoning efforts
  // (including `max`, `ultra`, `persistent`, etc.) and service tiers come directly from Codex; fall back to
  // standard `/models` HTTP probing when an upstream gateway does not serve Codex's native catalog schema.
  if (context.session.engine === 'codex') {
    await config.egress?.assertWorkspaceBound?.(context.user.id);
    try {
      const nativeModels = await codexModels(config, context);
      if (nativeModels.length > 0) {
        const mapped: UserApiModelConfig[] = nativeModels.map(model => ({
          id: model.id,
          name: model.name,
          ...(model.description ? { description: model.description } : {}),
          reasoning: model.reasoningEfforts.length > 0,
          reasoningEfforts: model.reasoningEfforts,
          ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
          ...(model.serviceTiers?.length ? { serviceTiers: model.serviceTiers } : {}),
          ...(model.defaultServiceTier !== undefined ? { defaultServiceTier: model.defaultServiceTier } : {}),
          input: ['text'],
        }));
        config.userApiProviders.saveDiscoveredModels(context.user.id, context.slot.id, mapped);
        const row = config.userApiProviders.getRow(context.user.id, context.slot.id);
        return row ? userApiCatalogModels(row) : nativeModels;
      }
    } catch {
      // Fall through to standard HTTP `/models` discovery below.
    }
  }
  const { provider } = await config.userApiProviders.probeModels(
    context.user.id,
    context.slot.id,
    config.execution,
    config.egress?.assertWorkspaceBound,
  );
  const row = config.userApiProviders.getRow(context.user.id, provider.id);
  return row ? userApiCatalogModels(row) : [];
}

/** Reads the models a slot's account may use from its CLI. */
const modelReaders: Record<AgentEngine, (config: AgentConfig, context: ProbeContext) => Promise<AgentModel[]>> = {
  claude: claudeModels,
  codex: codexModels,
  antigravity: antigravityModels,
  pi: userApiModels,
};

async function probeModels(config: AgentConfig, context: CatalogContext): Promise<SlotModelCatalog> {
  const probeContext: ProbeContext = { user: context.user, slot: context.slot, runtime_home: context.slot.home_dir,
    runtime_kind: 'probe', session: { id: '', engine: context.session.engine } };
  return config.catalogs.probe(context.slot.id, async () => {
    const release = await config.credentials.acquire(probeContext);
    try {
      const reader = isUserApiSlotId(context.slot.id) ? userApiModels : modelReaders[context.session.engine];
      const result = await reader(config, probeContext);
      if (!result.length) throw new Error('当前 CLI 未提供可用模型');
      return result;
    } finally { await release(); }
  });
}

/** The slot's saved catalog; only a slot that has never been read starts its CLI here. */
export async function loadModelCatalog(config: AgentConfig, context: CatalogContext): Promise<SlotModelCatalog> {
  return config.catalogs.read(context.slot.id) ?? probeModels(config, context);
}

export async function loadAgentModels(config: AgentConfig, context: CatalogContext): Promise<AgentModel[]> {
  return (await loadModelCatalog(config, context)).models;
}

/** Reads the catalog from the slot's CLI again, as `context.user`, who must have access to the slot. */
export function refreshModelCatalog(config: AgentConfig, context: CatalogContext): Promise<SlotModelCatalog> {
  return probeModels(config, context);
}

export interface AgentPreference { model: string | null; reasoningEffort: string | null; serviceTier: string | null }

const superAntigravityModels = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-3.8-flash', 'claude-sonnet-5-5', 'claude-sonnet-4-6'];

export function superAntigravityModel(defaultModel: string, available: string[]): string {
  const isOrchestrator = (id: string) => id.toLowerCase().includes('orchestrator');
  if (!isOrchestrator(defaultModel)) return defaultModel;
  return superAntigravityModels.find(id => available.includes(id))
    ?? available.find(id => !isOrchestrator(id)) ?? defaultModel;
}

/**
 * Checks what a conversation chose against the slot's catalog and fills what it leaves to the default with the
 * user's own default where this slot's catalog offers it; anything left over follows the CLI's default.
 */
export async function resolveAgentSelection(config: AgentConfig, context: CatalogContext, selection: AgentSelection,
  preference?: AgentPreference, runtime = false): Promise<AgentPreference> {
  const chosen = { model: selection.model ?? null, reasoningEffort: selection.reasoningEffort ?? null, serviceTier: selection.serviceTier ?? null };
  const superAgent = runtime && orchestrationModeOf(context.session) === 'super';
  const antigravity = context.session.engine === 'antigravity';
  const codex = context.session.engine === 'codex';
  if (chosen.serviceTier && !codex) throw new HttpError(400, '速度档位仅适用于 Codex');
  if (!chosen.model && !chosen.reasoningEffort && !chosen.serviceTier && !preference?.model && !preference?.reasoningEffort
    && !(codex && preference?.serviceTier) && (!superAgent || antigravity)) return chosen;
  let models: AgentModel[];
  try { models = await loadAgentModels(config, context); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, error instanceof Error ? error.message : '模型目录读取失败');
  }
  const find = (id: string | null) => id ? models.find(item => item.id === id) : models.find(item => item.isDefault);
  const namedTier = chosen.serviceTier && chosen.serviceTier !== 'default';
  if ((chosen.model || chosen.reasoningEffort && !antigravity || namedTier) && !find(chosen.model)) {
    throw new HttpError(400, '当前 CLI 不支持所选模型，请重新选择');
  }
  const model = chosen.model ?? (preference?.model && find(preference.model) ? preference.model : null);
  const supports = (effort: string) => !!find(model)?.reasoningEfforts.some(item => item.value === effort);
  // agy reveals its default model and exact thought levels when the conversation opens.
  if (chosen.reasoningEffort && (!antigravity || chosen.model) && !supports(chosen.reasoningEffort)) {
    throw new HttpError(400, '所选模型不支持该思考强度，请重新选择');
  }
  const reasoningEffort = chosen.reasoningEffort
    ?? (superAgent && !antigravity && supports('medium') ? 'medium'
      : preference?.reasoningEffort && supports(preference.reasoningEffort) ? preference.reasoningEffort : null);
  const offersTier = (tier: string) => tier === 'default' || !!find(model)?.serviceTiers?.some(item => item.id === tier);
  if (chosen.serviceTier && !offersTier(chosen.serviceTier)) throw new HttpError(400, '所选模型不支持该速度档位，请重新选择');
  const serviceTier = chosen.serviceTier
    ?? (codex && preference?.serviceTier && offersTier(preference.serviceTier) ? preference.serviceTier : null);
  return { model, reasoningEffort, serviceTier };
}

export async function validateAgentSelection(config: AgentConfig, context: CatalogContext, selection: AgentSelection): Promise<void> {
  await resolveAgentSelection(config, context, selection);
}
