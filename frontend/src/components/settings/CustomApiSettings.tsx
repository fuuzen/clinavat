import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Check, KeyRound, LoaderCircle, Pencil, Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, errorText, post } from "../../api";
import type {
  CustomApiSettings as CustomApiPolicy,
  UserApiModelConfig,
  UserApiPreset,
  UserApiProtocol,
  UserApiProvider,
  UserApiProvidersResponse,
} from "../../types";

const protocolLabels: Record<UserApiProtocol, string> = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Gemini",
};

interface DraftForm {
  id: string | null;
  label: string;
  apiProtocol: UserApiProtocol;
  baseUrl: string;
  apiKey: string;
  clearApiKey: boolean;
  authHeader: boolean;
  models: UserApiModelConfig[];
}

const emptyDraft = (): DraftForm => ({
  id: null,
  label: "",
  apiProtocol: "openai-completions",
  baseUrl: "",
  apiKey: "",
  clearApiKey: false,
  authHeader: true,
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
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [editing, setEditing] = useState<DraftForm | null>(null);
  const [newModelId, setNewModelId] = useState("");
  const [newModelName, setNewModelName] = useState("");
  const [newModelReasoning, setNewModelReasoning] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await api<UserApiProvidersResponse>("/custom-api/providers");
      setPolicy(data.settings);
      setPresets(data.presets);
      setProviders(data.providers);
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
    setNewModelId("");
    setNewModelName("");
    setNewModelReasoning(false);
    if (preset) {
      setEditing({
        id: null,
        label: preset.label,
        apiProtocol: preset.apiProtocol,
        baseUrl: preset.baseUrl,
        apiKey: "",
        clearApiKey: false,
        authHeader: preset.authHeader,
        models: preset.sampleModels.map((item) => ({ ...item })),
      });
    } else {
      setEditing(emptyDraft());
    }
  }

  function startEdit(provider: UserApiProvider) {
    setError("");
    setStatus("");
    setNewModelId("");
    setNewModelName("");
    setNewModelReasoning(false);
    setEditing({
      id: provider.id,
      label: provider.label,
      apiProtocol: provider.apiProtocol,
      baseUrl: provider.baseUrl,
      apiKey: "",
      clearApiKey: false,
      authHeader: provider.authHeader,
      models: provider.models.map((item) => ({ ...item })),
    });
  }

  function addDraftModel() {
    if (!editing) return;
    const id = newModelId.trim();
    if (!id) return;
    if (editing.models.some((item) => item.id === id)) return;
    setEditing({
      ...editing,
      models: [
        ...editing.models,
        {
          id,
          ...(newModelName.trim() ? { name: newModelName.trim() } : {}),
          reasoning: newModelReasoning,
          input: ["text"],
        },
      ],
    });
    setNewModelId("");
    setNewModelName("");
    setNewModelReasoning(false);
  }

  function removeDraftModel(id: string) {
    if (!editing) return;
    setEditing({ ...editing, models: editing.models.filter((item) => item.id !== id) });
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
        apiProtocol: editing.apiProtocol,
        baseUrl: editing.baseUrl.trim(),
        authHeader: editing.authHeader,
        models: editing.models,
      };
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

  return (
    <div className="custom-api-settings">
      <div className="settings-section-heading">
        <Plug size={18} />
        <h3>自定义 API 引擎（Pi）</h3>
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
        配置你自己的开源模型或聚合 API（如 OpenCode Zen、OpenRouter、DeepSeek、Qwen、自建 vLLM 等）。
        运行时由 <strong>Pi</strong> 在你专属的工作区容器内直接调用，密钥加密保存，不与其他用户共享，且完整支持开发机路由、本机客户端、审批、分支对话与主从编排。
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
                placeholder="例如：OpenCode Zen / DeepSeek"
                maxLength={80}
                required
              />
            </label>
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
                {(Object.entries(protocolLabels) as [UserApiProtocol, string][]).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
          </div>

          <label>
            Base URL
            <input
              type="url"
              value={editing.baseUrl}
              onChange={(event) => setEditing({ ...editing, baseUrl: event.target.value })}
              placeholder="https://opencode.ai/zen/v1"
              maxLength={500}
              required
            />
          </label>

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

          <div className="custom-api-models-editor">
            <span className="custom-api-models-title">手动配置模型（可选；留空时将使用「探测模型」自动发现的列表）</span>
            <div className="custom-api-model-add">
              <input
                value={newModelId}
                onChange={(event) => setNewModelId(event.target.value)}
                placeholder="模型 ID，如 deepseek-chat"
              />
              <input
                value={newModelName}
                onChange={(event) => setNewModelName(event.target.value)}
                placeholder="显示名（可选）"
              />
              <label className="checkbox-inline">
                <input
                  type="checkbox"
                  checked={newModelReasoning}
                  onChange={(event) => setNewModelReasoning(event.target.checked)}
                />
                思考模型
              </label>
              <button type="button" className="button button-secondary button-small" onClick={addDraftModel}>
                添加
              </button>
            </div>
            {editing.models.length > 0 && (
              <div className="custom-api-model-chips">
                {editing.models.map((model) => (
                  <span key={model.id} className="badge custom-api-model-chip">
                    {model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id}
                    {model.reasoning ? " · 思考" : ""}
                    <button type="button" onClick={() => removeDraftModel(model.id)} aria-label={`移除 ${model.id}`}>×</button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="custom-api-form-actions">
            <button type="submit" className="button button-primary button-small" disabled={busy}>
              {busy && <LoaderCircle size={13} className="spin" />}保存配置
            </button>
            <button type="button" className="button button-ghost button-small" disabled={busy} onClick={() => setEditing(null)}>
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
          {providers.map((provider) => {
            const effectiveCount = provider.models.length || provider.discoveredModels.length;
            const probing = probingId === provider.id;
            return (
              <div className="settings-detail-card custom-api-card" key={provider.id}>
                <div className="custom-api-card-head">
                  <div>
                    <strong>{provider.label}</strong>
                    <span className={`badge ${provider.status === "IDLE" ? "badge-green" : ""}`}>
                      {provider.status === "IDLE" ? "已启用" : "已停用"}
                    </span>
                    <span className="badge">{protocolLabels[provider.apiProtocol]}</span>
                    <span className="badge">{provider.hasApiKey ? "已存密钥" : "无密钥"}</span>
                  </div>
                  <div className="custom-api-card-actions">
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      disabled={busy || probing || policy?.enabled === false}
                      onClick={() => void probe(provider)}
                      title="在你的工作区容器内测试连接并拉取 /models 列表"
                    >
                      <RefreshCw size={13} className={probing ? "spin" : ""} />
                      {probing ? "探测中…" : "测试并拉取模型"}
                    </button>
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      disabled={busy || policy?.enabled === false}
                      onClick={() => startEdit(provider)}
                    >
                      <Pencil size={13} />编辑
                    </button>
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      disabled={busy || policy?.enabled === false}
                      onClick={() => void toggleStatus(provider)}
                    >
                      {provider.status === "IDLE" ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      disabled={busy}
                      onClick={() => void removeProvider(provider)}
                    >
                      <Trash2 size={13} />删除
                    </button>
                  </div>
                </div>
                <p className="custom-api-meta">
                  <code>{provider.baseUrl}</code> · 可用模型：{effectiveCount} 个
                  {provider.models.length > 0 ? "（手动配置优先）" : provider.discoveredModels.length > 0 ? "（自动探测）" : "（请先添加或探测模型）"}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
