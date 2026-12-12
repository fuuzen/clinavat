import { randomBytes } from 'node:crypto';
import type { Store } from '../database.js';
import type { ExecutionHost } from '../execution/types.js';
import { HttpError, type Slot } from '../models.js';
import {
  USER_API_PREFIX,
  enrichProbedModels,
  mergeUserApiModels,
  normalizeBaseUrl,
  parseUserApiModels,
  presetBaseUrls,
  sanitizeUserApiModels,
  userApiRowToSlot,
  type CustomApiSettings,
  type PublicUserApiProvider,
  type UserApiModelConfig,
  type UserApiProtocol,
  type UserApiProviderInput,
  type UserApiProviderRow,
} from './user-api-presets.js';

export * from './user-api-presets.js';

interface SecretCipher { encrypt(value: string): string; decrypt(value: string): string }

export class CustomApiSettingsStore {
  constructor(private readonly store: Store) {}

  view(): CustomApiSettings {
    const row = this.store.get<{ enabled: number; allow_custom_base_url: number; default_workspace_egress_node: string | null }>(
      'SELECT enabled,allow_custom_base_url,default_workspace_egress_node FROM custom_api_settings WHERE id=1');
    return {
      enabled: row ? row.enabled === 1 : true,
      allowCustomBaseUrl: row ? row.allow_custom_base_url === 1 : true,
      defaultWorkspaceEgressNode: row?.default_workspace_egress_node?.trim() || null,
    };
  }

  save(patch: Partial<CustomApiSettings>): CustomApiSettings {
    const current = this.view();
    const next: CustomApiSettings = {
      enabled: patch.enabled ?? current.enabled,
      allowCustomBaseUrl: patch.allowCustomBaseUrl ?? current.allowCustomBaseUrl,
      defaultWorkspaceEgressNode: patch.defaultWorkspaceEgressNode !== undefined
        ? (patch.defaultWorkspaceEgressNode?.trim() || null)
        : current.defaultWorkspaceEgressNode,
    };
    this.store.run(
      `INSERT INTO custom_api_settings(id,enabled,allow_custom_base_url,default_workspace_egress_node)
       VALUES(1,?,?,?)
       ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,
         allow_custom_base_url=excluded.allow_custom_base_url,
         default_workspace_egress_node=excluded.default_workspace_egress_node`,
      next.enabled ? 1 : 0, next.allowCustomBaseUrl ? 1 : 0, next.defaultWorkspaceEgressNode,
    );
    return next;
  }
}

const probeModelsScript = `
const chunks = [];
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', async () => {
  try {
    const cfg = JSON.parse(chunks.join(''));
    const headers = { Accept: 'application/json', ...(cfg.headers || {}) };
    let url = cfg.baseUrl.replace(/\\/+$/, '');
    if (cfg.protocol === 'google-generative-ai') {
      url += '/models';
      if (cfg.apiKey) headers['x-goog-api-key'] = cfg.apiKey;
    } else if (cfg.protocol === 'anthropic-messages') {
      url = url.endsWith('/v1') ? url + '/models' : url + '/v1/models';
      headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
      if (cfg.apiKey) {
        if (cfg.authHeader) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
        else headers['x-api-key'] = cfg.apiKey;
      }
    } else {
      url += '/models';
      if (cfg.apiKey && cfg.authHeader !== false) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
    }
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    if (!res.ok) {
      process.stdout.write(JSON.stringify({ ok: false, error: 'HTTP ' + res.status + ': ' + text.slice(0, 300) }));
      return;
    }
    const body = JSON.parse(text);
    const rawList = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
    const seen = new Set();
    const models = [];
    for (const item of rawList) {
      let id = typeof item?.id === 'string' ? item.id.trim() : typeof item?.name === 'string' ? item.name.trim() : '';
      if (!id) continue;
      if (cfg.protocol === 'google-generative-ai' && id.startsWith('models/')) id = id.slice(7);
      if (seen.has(id)) continue;
      seen.add(id);
      const name = typeof item?.display_name === 'string' && item.display_name.trim()
        ? item.display_name.trim()
        : typeof item?.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : typeof item?.name === 'string' && item.name.trim() && item.name !== id
            ? item.name.trim()
            : id;
      const lower = id.toLowerCase();
      const reasoning = Boolean(item?.reasoning) || /(^|[\\/:-])(r1|qwq|o[134]|thinking|reasoner|deepseek-r|glm-4\\.5|glm-5|kimi-k2-thinking|minimax-m)/i.test(lower);
      const collectNumbers = (...values) => {
        const out = [];
        for (const value of values) {
          if (Array.isArray(value)) {
            for (const entry of value) {
              const rawNum = typeof entry === 'object' && entry
                ? (entry.context_length ?? entry.context_window ?? entry.max_tokens ?? entry.tokens ?? entry.size)
                : entry;
              const n = Number(rawNum);
              if (Number.isFinite(n) && n > 0) out.push(Math.round(n));
            }
          } else {
            const n = Number(value);
            if (Number.isFinite(n) && n > 0) out.push(Math.round(n));
          }
        }
        return out;
      };
      const ctxCandidates = collectNumbers(
        item?.context_length,
        item?.context_window,
        item?.contextWindow,
        item?.contextLength,
        item?.inputTokenLimit,
        item?.input_token_limit,
        item?.max_context_tokens,
        item?.max_context_length,
        item?.max_model_len,
        item?.max_input_tokens,
        item?.top_provider?.context_length,
        item?.limit?.context,
        item?.limits?.context,
        item?.limits?.max_context_window_tokens,
        item?.capabilities?.limits?.max_context_window_tokens,
        item?.supported_context_windows,
        item?.context_windows,
      );
      const ctx = ctxCandidates.length ? Math.max(...ctxCandidates) : 0;
      const maxTokCandidates = collectNumbers(
        item?.max_output_tokens,
        item?.outputTokenLimit,
        item?.output_token_limit,
        item?.max_completion_tokens,
        item?.top_provider?.max_completion_tokens,
        item?.limit?.output,
        item?.limits?.output,
      );
      const maxTok = maxTokCandidates.length ? Math.max(...maxTokCandidates) : 0;
      models.push({
        id,
        name,
        reasoning,
        input: ['text'],
        ...(ctx > 0 ? { contextWindow: ctx } : {}),
        ...(maxTok > 0 ? { maxTokens: maxTok } : {}),
      });
      if (models.length >= 250) break;
    }
    process.stdout.write(JSON.stringify({ ok: true, models }));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  }
});
`;

export class UserApiProviderStore {
  constructor(
    private readonly store: Store,
    private readonly cipher: SecretCipher,
    private readonly settings: CustomApiSettingsStore,
    private readonly dataDir: string,
  ) {}

  private decryptHeaders(encrypted: string | null): Record<string, string> {
    if (!encrypted) return {};
    try {
      const parsed = JSON.parse(this.cipher.decrypt(encrypted));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'),
      );
    } catch { return {}; }
  }

  private serialize(row: UserApiProviderRow): PublicUserApiProvider {
    const headerNames = Object.keys(this.decryptHeaders(row.headers_encrypted));
    return {
      id: row.id,
      label: row.label,
      apiProtocol: row.api_protocol,
      baseUrl: row.base_url,
      hasApiKey: !!row.api_key_encrypted,
      authHeader: row.auth_header === 1,
      headerNames,
      models: parseUserApiModels(row.models_json),
      discoveredModels: parseUserApiModels(row.discovered_models_json),
      discoveredAt: row.discovered_at,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private assertEnabled(): void {
    if (!this.settings.view().enabled) {
      throw new HttpError(403, '管理员已关闭自定义 API 引擎功能');
    }
  }

  private assertBaseUrlAllowed(baseUrl: string, isAdmin: boolean): void {
    if (isAdmin || this.settings.view().allowCustomBaseUrl) return;
    if (!presetBaseUrls.has(baseUrl)) {
      throw new HttpError(403, '管理员已限制仅可使用内置预设的 API Base URL');
    }
  }

  list(userId: string): PublicUserApiProvider[] {
    return this.store.all<UserApiProviderRow>(
      'SELECT * FROM user_api_providers WHERE user_id=? ORDER BY label, created_at', userId,
    ).map(row => this.serialize(row));
  }

  getRow(userId: string, id: string): UserApiProviderRow | undefined {
    return this.store.get<UserApiProviderRow>('SELECT * FROM user_api_providers WHERE id=? AND user_id=?', id, userId);
  }

  get(userId: string, id: string): PublicUserApiProvider {
    const row = this.getRow(userId, id);
    if (!row) throw new HttpError(404, '自定义 API 配置不存在');
    return this.serialize(row);
  }

  readSecrets(userId: string, id: string): { provider: UserApiProviderRow; apiKey: string | null; headers: Record<string, string>; models: UserApiModelConfig[] } {
    this.assertEnabled();
    const provider = this.getRow(userId, id);
    if (!provider) throw new HttpError(404, '自定义 API 配置不存在');
    let apiKey: string | null = null;
    if (provider.api_key_encrypted) {
      try { apiKey = this.cipher.decrypt(provider.api_key_encrypted); }
      catch { throw new HttpError(409, 'API 密钥无法解密，请重新保存密钥'); }
    }
    const configured = parseUserApiModels(provider.models_json);
    const discovered = parseUserApiModels(provider.discovered_models_json);
    return {
      provider,
      apiKey,
      headers: this.decryptHeaders(provider.headers_encrypted),
      models: configured.length ? configured : discovered,
    };
  }

  create(userId: string, input: UserApiProviderInput, isAdmin = false): PublicUserApiProvider {
    this.assertEnabled();
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    this.assertBaseUrlAllowed(baseUrl, isAdmin);
    const count = this.store.get<{ count: number }>('SELECT COUNT(*) AS count FROM user_api_providers WHERE user_id=?', userId)!.count;
    if (count >= 30) throw new HttpError(409, '每个用户最多配置 30 个自定义 API 提供商');
    const id = `${USER_API_PREFIX}${randomBytes(6).toString('hex')}`;
    const apiKeyEncrypted = input.apiKey?.trim() ? this.cipher.encrypt(input.apiKey.trim()) : null;
    const headersEncrypted = input.headers && Object.keys(input.headers).length ? this.cipher.encrypt(JSON.stringify(input.headers)) : null;
    const models = sanitizeUserApiModels(input.models ?? []);
    const authHeader = input.authHeader === undefined ? (input.apiProtocol !== 'anthropic-messages' && input.apiProtocol !== 'google-generative-ai') : input.authHeader;
    this.store.run(
      `INSERT INTO user_api_providers(id,user_id,label,api_protocol,base_url,api_key_encrypted,auth_header,headers_encrypted,models_json,status)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id, userId, input.label.trim(), input.apiProtocol, baseUrl, apiKeyEncrypted, authHeader ? 1 : 0, headersEncrypted,
      JSON.stringify(models), input.status ?? 'IDLE',
    );
    return this.get(userId, id);
  }

  update(userId: string, id: string, patch: Partial<UserApiProviderInput>, isAdmin = false): PublicUserApiProvider {
    this.assertEnabled();
    const current = this.getRow(userId, id);
    if (!current) throw new HttpError(404, '自定义 API 配置不存在');
    const baseUrl = patch.baseUrl !== undefined ? normalizeBaseUrl(patch.baseUrl) : current.base_url;
    if (patch.baseUrl !== undefined) this.assertBaseUrlAllowed(baseUrl, isAdmin);
    const apiKeyEncrypted = patch.apiKey === undefined
      ? current.api_key_encrypted
      : patch.apiKey?.trim() ? this.cipher.encrypt(patch.apiKey.trim()) : null;
    const headersEncrypted = patch.headers === undefined
      ? current.headers_encrypted
      : patch.headers && Object.keys(patch.headers).length ? this.cipher.encrypt(JSON.stringify(patch.headers)) : null;
    const modelsJson = patch.models !== undefined ? JSON.stringify(sanitizeUserApiModels(patch.models)) : current.models_json;
    const authHeader = patch.authHeader !== undefined ? (patch.authHeader ? 1 : 0) : current.auth_header;
    this.store.run(
      `UPDATE user_api_providers
       SET label=?, api_protocol=?, base_url=?, api_key_encrypted=?, auth_header=?, headers_encrypted=?, models_json=?, status=?, updated_at=datetime('now')
       WHERE id=? AND user_id=?`,
      patch.label !== undefined ? patch.label.trim() : current.label,
      patch.apiProtocol ?? current.api_protocol,
      baseUrl,
      apiKeyEncrypted,
      authHeader,
      headersEncrypted,
      modelsJson,
      patch.status ?? current.status,
      id, userId,
    );
    return this.get(userId, id);
  }

  remove(userId: string, id: string): void {
    const current = this.getRow(userId, id);
    if (!current) throw new HttpError(404, '自定义 API 配置不存在');
    this.store.run('DELETE FROM user_api_providers WHERE id=? AND user_id=?', id, userId);
  }

  private async runProbeInWorkspace(
    userId: string,
    payload: {
      protocol: UserApiProtocol;
      baseUrl: string;
      apiKey: string | null;
      authHeader: boolean;
      headers: Record<string, string>;
    },
    execution: ExecutionHost,
    assertWorkspaceBound?: (userId: string) => Promise<void>,
  ): Promise<UserApiModelConfig[]> {
    await assertWorkspaceBound?.(userId);
    const scope = { userId, paths: [] };
    const nodeBin = await execution.binary(scope, 'node');
    const result = await execution.run(nodeBin, ['-e', probeModelsScript], {
      scope, timeout: 25_000, maxBytes: 1024 * 1024, input: JSON.stringify(payload),
    });
    if (result.code !== 0) {
      throw new HttpError(502, `工作区容器探测模型失败：${(result.stderr || result.stdout).trim().slice(0, 300) || `退出码 ${result.code}`}`);
    }
    let parsed: { ok?: boolean; models?: UserApiModelConfig[]; error?: string };
    try { parsed = JSON.parse(result.stdout.trim()); }
    catch { throw new HttpError(502, `模型列表返回格式异常：${result.stdout.trim().slice(0, 200)}`); }
    if (!parsed.ok || !Array.isArray(parsed.models)) {
      throw new HttpError(502, `拉取模型列表失败：${parsed.error || '未知错误'}`);
    }
    return enrichProbedModels(parsed.models);
  }

  /** Probes `/models` from inside the user's workspace container so Hub never fetches user-supplied URLs directly. */
  async probeModels(
    userId: string,
    id: string,
    execution: ExecutionHost,
    assertWorkspaceBound?: (userId: string) => Promise<void>,
  ): Promise<{ provider: PublicUserApiProvider; models: UserApiModelConfig[] }> {
    const { provider, apiKey, headers } = this.readSecrets(userId, id);
    const discovered = await this.runProbeInWorkspace(
      userId,
      {
        protocol: provider.api_protocol,
        baseUrl: provider.base_url,
        apiKey,
        authHeader: provider.auth_header === 1,
        headers,
      },
      execution,
      assertWorkspaceBound,
    );
    const now = new Date().toISOString();
    const configured = parseUserApiModels(provider.models_json);
    const nextModelsJson = configured.length
      ? JSON.stringify(mergeUserApiModels(configured, discovered))
      : provider.models_json;
    this.store.run(
      "UPDATE user_api_providers SET models_json=?, discovered_models_json=?, discovered_at=?, updated_at=datetime('now') WHERE id=? AND user_id=?",
      nextModelsJson, JSON.stringify(discovered), now, id, userId,
    );
    return { provider: this.get(userId, id), models: discovered };
  }

  /** Probes `/models` for an unsaved or edited draft so users can inspect and customize the list before saving. */
  async probeDraft(
    userId: string,
    draft: {
      id?: string;
      apiProtocol: UserApiProtocol;
      baseUrl: string;
      apiKey?: string | null;
      clearApiKey?: boolean;
      authHeader?: boolean;
      headers?: Record<string, string> | null;
    },
    execution: ExecutionHost,
    assertWorkspaceBound?: (userId: string) => Promise<void>,
    isAdmin = false,
  ): Promise<{ models: UserApiModelConfig[] }> {
    this.assertEnabled();
    const baseUrl = normalizeBaseUrl(draft.baseUrl);
    this.assertBaseUrlAllowed(baseUrl, isAdmin);
    let apiKey: string | null = draft.apiKey?.trim() || null;
    let headers: Record<string, string> = draft.headers ? { ...draft.headers } : {};
    if (draft.id) {
      const existing = this.readSecrets(userId, draft.id);
      if (!apiKey && !draft.clearApiKey) apiKey = existing.apiKey;
      if (!draft.headers) headers = existing.headers;
    }
    const authHeader = draft.authHeader === undefined
      ? (draft.apiProtocol !== 'anthropic-messages' && draft.apiProtocol !== 'google-generative-ai')
      : draft.authHeader;
    const models = await this.runProbeInWorkspace(
      userId,
      { protocol: draft.apiProtocol, baseUrl, apiKey, authHeader, headers },
      execution,
      assertWorkspaceBound,
    );
    return { models };
  }

  virtualSlotsFor(userId: string): Slot[] {
    if (!this.settings.view().enabled) return [];
    return this.store.all<UserApiProviderRow>(
      'SELECT * FROM user_api_providers WHERE user_id=? ORDER BY label, created_at', userId,
    ).map(row => userApiRowToSlot(row, this.dataDir));
  }
}
