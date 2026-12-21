import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Check, KeyRound, LoaderCircle, Plug, Plus } from "lucide-react";
import { api, errorText, post } from "../../api";
import { mergeProbedModels } from "../../modelContextWindow";
import {
  SYSTEM_PROMPT_NONE,
  type CodexCustomApiFeatures,
  type CustomApiSettings as CustomApiPolicy,
  type UserApiHarness,
  type UserApiModelConfig,
  type UserApiPreset,
  type UserApiProtocol,
  type UserApiProvider,
  type UserApiProvidersResponse,
  type UserSystemPrompt,
  type UserSystemPromptPreset,
  type UserSystemPromptsResponse,
} from "../../types";
import CustomApiModelEditor from "./CustomApiModelEditor";
import CustomApiCodexFields, { type HeaderDraftEntry, type ParsedCodexToml } from "./CustomApiCodexFields";
import CustomApiProviderCard from "./CustomApiProviderCard";
import CustomApiSystemPrompts from "./CustomApiSystemPrompts";

const harnessLabels: Record<UserApiHarness, string> = {
  pi: "Pi（通用开源 / 聚合 API）",
  codex: "Codex（OpenAI Responses / Goal）",
};

const protocolLabels: Record<UserApiProtocol, string> = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Gemini",
};

interface DraftForm {
  id: string | null;
  label: string;
  harness: UserApiHarness;
  apiProtocol: UserApiProtocol;
  baseUrl: string;
  modelCatalogUrl: string;
  apiKey: string;
  clearApiKey: boolean;
  authHeader: boolean;
  supportsWebsockets: boolean;
  headers: HeaderDraftEntry[];
  existingHeaderNames: string[];
  clearHeaders: boolean;
  codexFeatures: CodexCustomApiFeatures;
  systemPromptId: string;
  models: UserApiModelConfig[];
}

const emptyDraft = (): DraftForm => ({
  id: null,
  label: "",
  harness: "pi",
  apiProtocol: "openai-completions",
  baseUrl: "",
  modelCatalogUrl: "",
  apiKey: "",
  clearApiKey: false,
  authHeader: true,
  supportsWebsockets: false,
  headers: [],
  existingHeaderNames: [],
  clearHeaders: false,
  codexFeatures: {},
  systemPromptId: "",
  models: [],
});

interface Props {
  onRefresh: () => Promise<void>;
  onNotice?: (message: string, kind?: "error" | "success") => void;
}

export default function CustomApiSettings({ onRefresh, onNotice }: Props) {
  const [policy, setPolicy] = useState<CustomApiPolicy | null>(null);
  const [presets, setPresets] = useState<UserApiPreset[]>([]);
  const [providers, setProviders] = useState<UserApiProvider[]>([]);
  const [systemPrompts, setSystemPrompts] = useState<UserSystemPrompt[]>([]);
  const [systemPromptPresets, setSystemPromptPresets] = useState<UserSystemPromptPreset[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probingDraft, setProbingDraft] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [editing, setEditing] = useState<DraftForm | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [data, promptData] = await Promise.all([
        api<UserApiProvidersResponse>("/custom-api/providers"),
        api<UserSystemPromptsResponse>("/custom-api/system-prompts"),
      ]);
      setPolicy(data.settings);
      setPresets(data.presets);
      setProviders(data.providers);
      setSystemPrompts(promptData.prompts);
      setSystemPromptPresets(promptData.presets);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function startCreate(preset?: UserApiPreset) {
    setError("");
    setStatus("");
    if (preset) {
      setEditing({
        id: null,
        label: preset.label,
        harness: preset.harness ?? "pi",
        apiProtocol: preset.apiProtocol,
        baseUrl: preset.baseUrl,
        modelCatalogUrl: "",
        apiKey: "",
        clearApiKey: false,
        authHeader: preset.authHeader,
        supportsWebsockets: Boolean(preset.supportsWebsockets),
        headers: [],
        existingHeaderNames: [],
        clearHeaders: false,
        codexFeatures: preset.codexFeatures ? { ...preset.codexFeatures } : {},
        systemPromptId: "",
        models: preset.sampleModels.map((item) => ({ ...item })),
      });
    } else {
      setEditing(emptyDraft());
    }
  }

  function startEdit(provider: UserApiProvider) {
    setError("");
    setStatus("");
    const initialModels = provider.models.length > 0 ? provider.models : provider.discoveredModels;
    setEditing({
      id: provider.id,
      label: provider.label,
      harness: provider.harness ?? "pi",
      apiProtocol: provider.apiProtocol,
      baseUrl: provider.baseUrl,
      modelCatalogUrl: provider.modelCatalogUrl ?? "",
      apiKey: "",
      clearApiKey: false,
      authHeader: provider.authHeader,
      supportsWebsockets: Boolean(provider.supportsWebsockets),
      headers: [],
      existingHeaderNames: provider.headerNames ?? [],
      clearHeaders: false,
      codexFeatures: provider.codexFeatures ? { ...provider.codexFeatures } : {},
      systemPromptId: provider.systemPromptId ?? "",
      models: initialModels.map((item) => ({ ...item })),
    });
  }

  function applyImportedToml(parsed: ParsedCodexToml) {
    setEditing((current) => {
      if (!current) return current;
      const nextModels = parsed.model && !current.models.some((m) => m.id === parsed.model!.id)
        ? [parsed.model, ...current.models]
        : current.models;
      return {
        ...current,
        harness: "codex",
        label: parsed.label || current.label,
        baseUrl: parsed.baseUrl || current.baseUrl,
        modelCatalogUrl: parsed.modelCatalogUrl ?? current.modelCatalogUrl,
        apiProtocol: parsed.apiProtocol ?? "openai-responses",
        apiKey: parsed.apiKey ?? current.apiKey,
        clearApiKey: parsed.apiKey ? false : current.clearApiKey,
        authHeader: true,
        supportsWebsockets: parsed.supportsWebsockets ?? current.supportsWebsockets,
        headers: parsed.headers ?? current.headers,
        clearHeaders: parsed.headers ? false : current.clearHeaders,
        codexFeatures: { ...current.codexFeatures, ...(parsed.codexFeatures ?? {}) },
        models: nextModels,
      };
    });
    setStatus("已从 config.toml 填入配置，点击「探测模型」或「保存配置」即可生效。");
  }

  function draftHeadersObject(draft: DraftForm): Record<string, string> | null | undefined {
    if (draft.clearHeaders) return null;
    if (!draft.headers.length) return undefined;
    return Object.fromEntries(draft.headers.map((item) => [item.key.trim(), item.value]).filter(([k]) => Boolean(k)));
  }

  async function probeDraft() {
    if (!editing || !editing.baseUrl.trim()) return;
    setProbingDraft(true);
    setError("");
    setStatus("");
    try {
      const payload: Record<string, unknown> = {
        apiProtocol: editing.apiProtocol,
        baseUrl: editing.baseUrl.trim(),
        modelCatalogUrl: editing.modelCatalogUrl.trim() || null,
        authHeader: editing.authHeader,
        clearApiKey: editing.clearApiKey,
      };
      const hdrs = draftHeadersObject(editing);
      if (hdrs !== undefined) payload.headers = hdrs;
      if (editing.id) payload.id = editing.id;
      if (editing.apiKey.trim()) payload.apiKey = editing.apiKey.trim();

      const result = await post<{ models: UserApiModelConfig[] }>("/custom-api/probe", payload);
      const { merged, addedCount } = mergeProbedModels(editing.models, result.models);
      setEditing((current) => (current ? { ...current, models: merged } : current));
      const msg = addedCount > 0
        ? `探测到 ${result.models.length} 个模型（新增 ${addedCount} 个），可直接编辑后保存`
        : `探测到 ${result.models.length} 个模型，当前列表已包含全部模型`;
      setStatus(msg);
      onNotice?.(msg, "success");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setProbingDraft(false);
    }
  }

  async function saveDraft(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const payload: Record<string, unknown> = {
        label: editing.label.trim(),
        harness: editing.harness,
        apiProtocol: editing.apiProtocol,
        baseUrl: editing.baseUrl.trim(),
        modelCatalogUrl: editing.modelCatalogUrl.trim() || null,
        authHeader: editing.authHeader,
        supportsWebsockets: editing.supportsWebsockets,
        codexFeatures: editing.harness === "codex" ? {
          ...editing.codexFeatures,
          wireApi: editing.apiProtocol === "openai-completions" ? "chat" : "responses",
        } : null,
        systemPromptId: editing.systemPromptId || null,
        models: editing.models,
      };
      const hdrs = draftHeadersObject(editing);
      if (hdrs !== undefined) payload.headers = hdrs;
      if (editing.clearApiKey) payload.apiKey = null;
      else if (editing.apiKey.trim()) payload.apiKey = editing.apiKey.trim();

      if (editing.id) {
        await api<UserApiProvider>(`/custom-api/providers/${editing.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        setStatus(`已保存「${editing.label.trim()}」`);
      } else {
        await post<UserApiProvider>("/custom-api/providers", payload);
        setStatus(`已添加「${editing.label.trim()}」`);
      }
      setEditing(null);
      await Promise.all([load(), onRefresh()]);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function toggleStatus(provider: UserApiProvider) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const next = provider.status === "IDLE" ? "DISABLED" : "IDLE";
      await api<UserApiProvider>(`/custom-api/providers/${provider.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: next }),
      });
      await Promise.all([load(), onRefresh()]);
      setStatus(`已${next === "IDLE" ? "启用" : "停用"}「${provider.label}」`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function removeProvider(provider: UserApiProvider) {
    if (!window.confirm(`确定删除自定义 API「${provider.label}」吗？已有对话记录会保留，但后续需切换其他配置。`)) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await api(`/custom-api/providers/${provider.id}`, { method: "DELETE" });
      await Promise.all([load(), onRefresh()]);
      setStatus(`已删除「${provider.label}」`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function probe(provider: UserApiProvider) {
    setProbingId(provider.id);
    setError("");
    setStatus("");
    try {
      const result = await post<{ provider: UserApiProvider; models: UserApiModelConfig[] }>(
        `/custom-api/providers/${provider.id}/probe`,
        {},
      );
      await Promise.all([load(), onRefresh()]);
      const msg = `「${provider.label}」连接成功，探测到 ${result.models.length} 个模型`;
      setStatus(msg);
      onNotice?.(msg, "success");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setProbingId(null);
    }
  }

  const defaultSystemPrompt = systemPrompts.find((item) => item.isDefault);

  return (
    <div className="custom-api-settings">
      <div className="settings-section-heading">
        <Plug size={18} />
        <h3>自定义 API 引擎（Pi / Codex）</h3>
        <button
          type="button"
          className="button button-primary button-small"
          disabled={loading || busy || policy?.enabled === false}
          onClick={() => startCreate()}
        >
          <Plus size={14} />新增配置
        </button>
      </div>
      <p className="settings-description">
        配置你自己的开源模型或聚合 API（如 OpenCode Zen、OpenRouter、DeepSeek、Qwen、自建 Responses / vLLM 等），可选 <strong>Pi</strong> 或 <strong>Codex</strong> 作为底层 CLI 引擎。
        会话在你专属的工作区容器内运行，密钥和自定义 Header 加密保存，不与其他用户共享。
      </p>

      {policy?.enabled === false && (
        <div className="inline-error" role="alert">
          管理员当前已关闭自定义 API 引擎功能，暂不可新增或使用。
        </div>
      )}
      {error && <div className="inline-error" role="alert">{error}</div>}
      {status && <div className="info-note"><Check size={15} /><p>{status}</p></div>}

      {!editing && presets.length > 0 && policy?.enabled !== false && (
        <div className="custom-api-presets">
          <span className="custom-api-presets-label">快速预设：</span>
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="button button-ghost button-small"
              disabled={busy}
              onClick={() => startCreate(preset)}
            >
              + {preset.label}
            </button>
          ))}
        </div>
      )}

      {editing && (
        <form className="slot-create custom-api-form" onSubmit={(event) => void saveDraft(event)}>
          <h4>{editing.id ? "编辑自定义 API" : "新增自定义 API"}</h4>
          <div className="form-row">
            <label>
              显示名称
              <input
                value={editing.label}
                onChange={(event) => setEditing({ ...editing, label: event.target.value })}
                placeholder="例如：OpenCode Zen / Codex 自建 API"
                maxLength={80}
                required
              />
            </label>
            <label>
              CLI 引擎
              <select
                value={editing.harness}
                onChange={(event) => {
                  const harness = event.target.value as UserApiHarness;
                  setEditing({
                    ...editing,
                    harness,
                    ...(harness === "codex"
                      ? {
                        apiProtocol: editing.apiProtocol === "openai-completions" || editing.apiProtocol === "openai-responses"
                          ? editing.apiProtocol : "openai-responses",
                        authHeader: true,
                      }
                      : {}),
                  });
                }}
              >
                {(Object.entries(harnessLabels) as [UserApiHarness, string][]).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="form-row">
            <label>
              API 协议
              <select
                value={editing.apiProtocol}
                onChange={(event) => {
                  const protocol = event.target.value as UserApiProtocol;
                  setEditing({
                    ...editing,
                    apiProtocol: protocol,
                    authHeader: protocol !== "anthropic-messages" && protocol !== "google-generative-ai",
                  });
                }}
              >
                {(Object.entries(protocolLabels) as [UserApiProtocol, string][])
                  .filter(([value]) => editing.harness !== "codex" || value === "openai-responses" || value === "openai-completions")
                  .map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
              </select>
            </label>
            <label>
              Base URL
              <input
                type="url"
                value={editing.baseUrl}
                onChange={(event) => setEditing({ ...editing, baseUrl: event.target.value })}
                placeholder={editing.harness === "codex" ? "https://api.example.com/v1" : "https://opencode.ai/zen/v1"}
                maxLength={500}
                required
              />
            </label>
          </div>

          <label>
            API Key {editing.id ? "（留空则保留现有密钥）" : "（无鉴权的自建端点可留空）"}
            <input
              type="password"
              autoComplete="new-password"
              value={editing.apiKey}
              onChange={(event) => setEditing({ ...editing, apiKey: event.target.value, clearApiKey: false })}
              placeholder={editing.id ? "输入新密钥以替换" : "sk-..."}
              maxLength={4000}
            />
          </label>

          <div className="custom-api-checkbox-row">
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={editing.authHeader}
                onChange={(event) => setEditing({ ...editing, authHeader: event.target.checked })}
              />
              使用 <code>Authorization: Bearer</code> 请求头发送密钥
            </label>
            {editing.id && (
              <label className="checkbox-inline">
                <input
                  type="checkbox"
                  checked={editing.clearApiKey}
                  onChange={(event) => setEditing({ ...editing, clearApiKey: event.target.checked, apiKey: "" })}
                />
                清除已保存的密钥
              </label>
            )}
          </div>

          <CustomApiCodexFields
            harness={editing.harness}
            modelCatalogUrl={editing.modelCatalogUrl}
            supportsWebsockets={editing.supportsWebsockets}
            codexFeatures={editing.codexFeatures}
            headers={editing.headers}
            existingHeaderNames={editing.existingHeaderNames}
            clearHeaders={editing.clearHeaders}
            onChangeModelCatalogUrl={(modelCatalogUrl) => setEditing({ ...editing, modelCatalogUrl })}
            onChangeSupportsWebsockets={(supportsWebsockets) => setEditing({ ...editing, supportsWebsockets })}
            onChangeCodexFeatures={(codexFeatures) => setEditing({ ...editing, codexFeatures })}
            onChangeHeaders={(headers) => setEditing({ ...editing, headers })}
            onChangeClearHeaders={(clearHeaders) => setEditing({ ...editing, clearHeaders })}
            onImportToml={applyImportedToml}
          />

          <label>
            默认 System Prompt
            <select
              value={editing.systemPromptId}
              onChange={(event) => setEditing({ ...editing, systemPromptId: event.target.value })}
            >
              <option value="">
                跟随全局默认（{defaultSystemPrompt ? `${defaultSystemPrompt.name} · ${defaultSystemPrompt.mode === "replace" ? "替换基础" : "追加"}` : "无，仅 harness 默认"}）
              </option>
              <option value={SYSTEM_PROMPT_NONE}>仅使用 harness 默认（不继承全局默认）</option>
              {systemPrompts.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}（{item.mode === "replace" ? "替换基础" : "追加"}{item.isDefault ? " · 全局默认" : ""}）
                </option>
              ))}
            </select>
          </label>

          <CustomApiModelEditor
            models={editing.models}
            onChange={(models) => setEditing({ ...editing, models })}
            onProbe={probeDraft}
            probing={probingDraft}
            canProbe={Boolean(editing.baseUrl.trim())}
            busy={busy}
          />

          <div className="custom-api-form-actions">
            <button type="submit" className="button button-primary button-small" disabled={busy || probingDraft}>
              {busy && <LoaderCircle size={13} className="spin" />}保存配置
            </button>
            <button type="button" className="button button-ghost button-small" disabled={busy || probingDraft} onClick={() => setEditing(null)}>
              取消
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="loading-state"><LoaderCircle size={20} className="spin" /></div>
      ) : providers.length === 0 ? (
        <div className="settings-empty">
          <KeyRound size={28} />
          <strong>尚未配置自定义 API</strong>
          <p>点击上方预设或「新增配置」，填入你的 API Key 即可在任意项目中使用 Pi 引擎对话。</p>
        </div>
      ) : (
        <div className="custom-api-list">
          {providers.map((provider) => (
            <CustomApiProviderCard
              key={provider.id}
              provider={provider}
              protocolLabel={protocolLabels[provider.apiProtocol]}
              systemPrompts={systemPrompts}
              defaultSystemPrompt={defaultSystemPrompt}
              busy={busy}
              probing={probingId === provider.id}
              disabled={policy?.enabled === false}
              onProbe={(item) => void probe(item)}
              onEdit={startEdit}
              onToggle={(item) => void toggleStatus(item)}
              onRemove={(item) => void removeProvider(item)}
            />
          ))}
        </div>
      )}

      <CustomApiSystemPrompts
        prompts={systemPrompts}
        presets={systemPromptPresets}
        loading={loading}
        onReload={load}
        onRefresh={onRefresh}
        onNotice={onNotice}
      />
    </div>
  );
}
