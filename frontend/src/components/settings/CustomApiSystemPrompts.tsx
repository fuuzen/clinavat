import { useState, type FormEvent } from "react";
import { Check, Copy, FileText, LoaderCircle, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { api, errorText, post } from "../../api";
import type { UserSystemPrompt, UserSystemPromptMode, UserSystemPromptPreset } from "../../types";

interface DraftPrompt {
  id: string | null;
  name: string;
  description: string;
  mode: UserSystemPromptMode;
  content: string;
  isDefault: boolean;
}

const MAX_CONTENT_LENGTH = 32_000;

const emptyDraft = (): DraftPrompt => ({
  id: null,
  name: "",
  description: "",
  mode: "append",
  content: "",
  isDefault: false,
});

const modeLabel = (mode: UserSystemPromptMode) => (mode === "replace" ? "替换基础" : "追加");

interface Props {
  prompts: UserSystemPrompt[];
  presets: UserSystemPromptPreset[];
  loading: boolean;
  onReload: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onNotice?: (message: string, kind?: "error" | "success") => void;
}

/** Manages reusable System Prompt templates for custom API harnesses (Pi / Codex custom API). */
export default function CustomApiSystemPrompts({
  prompts,
  presets,
  loading,
  onReload,
  onRefresh,
  onNotice,
}: Props) {
  const [editing, setEditing] = useState<DraftPrompt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  function startCreate(preset?: UserSystemPromptPreset) {
    setError("");
    setStatus("");
    if (preset) {
      setEditing({
        id: null,
        name: preset.name,
        description: preset.description,
        mode: preset.mode,
        content: preset.content,
        isDefault: prompts.length === 0,
      });
    } else {
      setEditing({ ...emptyDraft(), isDefault: prompts.length === 0 });
    }
  }

  function startEdit(prompt: UserSystemPrompt) {
    setError("");
    setStatus("");
    setEditing({
      id: prompt.id,
      name: prompt.name,
      description: prompt.description ?? "",
      mode: prompt.mode,
      content: prompt.content,
      isDefault: prompt.isDefault,
    });
  }

  function startDuplicate(prompt: UserSystemPrompt) {
    setError("");
    setStatus("");
    setEditing({
      id: null,
      name: `${prompt.name}（副本）`.slice(0, 80),
      description: prompt.description ?? "",
      mode: prompt.mode,
      content: prompt.content,
      isDefault: false,
    });
  }

  async function saveDraft(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    const name = editing.name.trim();
    const content = editing.content.trim();
    if (!name || !content) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const payload = {
        name,
        description: editing.description.trim() || null,
        mode: editing.mode,
        content,
        isDefault: editing.isDefault,
      };
      if (editing.id) {
        await api<UserSystemPrompt>(`/custom-api/system-prompts/${editing.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        const msg = `已更新模板「${name}」，下一条消息生效`;
        setStatus(msg);
        onNotice?.(msg, "success");
      } else {
        await post<UserSystemPrompt>("/custom-api/system-prompts", payload);
        const msg = `已创建模板「${name}」`;
        setStatus(msg);
        onNotice?.(msg, "success");
      }
      setEditing(null);
      await Promise.all([onReload(), onRefresh()]);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function toggleDefault(prompt: UserSystemPrompt) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const nextDefault = !prompt.isDefault;
      await api<UserSystemPrompt>(`/custom-api/system-prompts/${prompt.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isDefault: nextDefault }),
      });
      await Promise.all([onReload(), onRefresh()]);
      const msg = nextDefault
        ? `已将「${prompt.name}」设为自定义 API 全局默认模板`
        : `已取消「${prompt.name}」的全局默认状态`;
      setStatus(msg);
      onNotice?.(msg, "success");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function removePrompt(prompt: UserSystemPrompt) {
    if (!window.confirm(`确定删除 System Prompt 模板「${prompt.name}」吗？绑定该模板的自定义 API 配置和对话将自动回退到默认提示词。`)) {
      return;
    }
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await api(`/custom-api/system-prompts/${prompt.id}`, { method: "DELETE" });
      if (editing?.id === prompt.id) setEditing(null);
      await Promise.all([onReload(), onRefresh()]);
      setStatus(`已删除模板「${prompt.name}」`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="custom-api-prompts-section" aria-label="自定义 System Prompt 模板">
      <div className="settings-section-heading">
        <FileText size={18} />
        <h3>System Prompt 模板管理</h3>
        <button
          type="button"
          className="button button-secondary button-small"
          disabled={loading || busy}
          onClick={() => startCreate()}
        >
          <Plus size={14} />新增模板
        </button>
      </div>
      <p className="settings-description">
        为 <strong>Pi</strong> 与 <strong>Codex 自定义 API</strong> 统一管理可复用的 System Prompt。
        生效优先级：<strong>对话级切换 &gt; API 提供商绑定 &gt; 全局默认模板 &gt; Harness 内置默认</strong>。
        无论选择「追加」还是「替换基础」，Clinavat 平台的工作区路径、工具路由、Plan 模式与多智能体编排指令都会自动保留。
      </p>

      {error && <div className="inline-error" role="alert">{error}</div>}
      {status && <div className="info-note"><Check size={15} /><p>{status}</p></div>}

      {!editing && presets.length > 0 && (
        <div className="custom-api-presets">
          <span className="custom-api-presets-label">推荐起点：</span>
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="button button-ghost button-small"
              disabled={busy}
              title={preset.description}
              onClick={() => startCreate(preset)}
            >
              + {preset.name}
            </button>
          ))}
        </div>
      )}

      {editing && (
        <form className="slot-create custom-api-form" onSubmit={(event) => void saveDraft(event)}>
          <h4>{editing.id ? "编辑 System Prompt 模板" : "新增 System Prompt 模板"}</h4>
          <div className="form-row">
            <label>
              模板名称
              <input
                value={editing.name}
                onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                placeholder="例如：通用全栈编码助手 / 中文精简模式"
                maxLength={80}
                required
              />
            </label>
            <label>
              组合模式
              <select
                value={editing.mode}
                onChange={(event) => setEditing({ ...editing, mode: event.target.value as UserSystemPromptMode })}
              >
                <option value="append">追加到 harness 默认提示词后（Append）</option>
                <option value="replace">替换 harness 默认基础提示词（Replace）</option>
              </select>
            </label>
          </div>

          <p className="custom-api-prompt-hint">
            {editing.mode === "replace"
              ? "替换模式：Pi 将替换内置默认基础提示词（event.systemPrompt）；Codex 自定义 API 将覆盖 baseInstructions。Clinavat 平台工作区、工具路由与编排指令始终自动附加。"
              : "追加模式：保留 Pi / Codex 原生默认基础提示词，并将本模板追加在平台运行时指令之前。"}
          </p>

          <label>
            简介说明（可选）
            <input
              value={editing.description}
              onChange={(event) => setEditing({ ...editing, description: event.target.value })}
              placeholder="简要说明适用场景，便于在对话输入栏快速识别"
              maxLength={200}
            />
          </label>

          <label>
            <span className="custom-api-prompt-label-row">
              <span>System Prompt 内容</span>
              <span className="custom-api-prompt-counter">
                {editing.content.length.toLocaleString()} / {MAX_CONTENT_LENGTH.toLocaleString()}
              </span>
            </span>
            <textarea
              className="custom-api-prompt-textarea"
              rows={10}
              value={editing.content}
              onChange={(event) => setEditing({ ...editing, content: event.target.value })}
              placeholder="输入发给模型的 System Prompt 指令，例如编码规范、思考习惯、输出语言或角色约束…"
              maxLength={MAX_CONTENT_LENGTH}
              required
            />
          </label>

          <div className="custom-api-checkbox-row">
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={editing.isDefault}
                onChange={(event) => setEditing({ ...editing, isDefault: event.target.checked })}
              />
              设为自定义 API 全局默认模板（未单独绑定的自定义 API 配置将自动继承）
            </label>
          </div>

          <div className="custom-api-form-actions">
            <button
              type="submit"
              className="button button-primary button-small"
              disabled={busy || !editing.name.trim() || !editing.content.trim()}
            >
              {busy && <LoaderCircle size={13} className="spin" />}保存模板
            </button>
            <button
              type="button"
              className="button button-ghost button-small"
              disabled={busy}
              onClick={() => setEditing(null)}
            >
              取消
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="loading-state"><LoaderCircle size={18} className="spin" /></div>
      ) : prompts.length === 0 ? (
        <div className="settings-empty custom-api-prompts-empty">
          <FileText size={24} />
          <strong>尚未创建 System Prompt 模板</strong>
          <p>点击上方推荐起点或「新增模板」，即可自定义 Pi / Codex 自定义 API 的系统提示词并在各配置与对话间灵活切换。</p>
        </div>
      ) : (
        <div className="custom-api-list">
          {prompts.map((prompt) => (
            <div key={prompt.id} className="settings-detail-card custom-api-card">
              <div className="custom-api-card-head">
                <div>
                  <strong>{prompt.name}</strong>
                  {prompt.isDefault && <span className="badge badge-green">全局默认</span>}
                  <span className="badge">{modeLabel(prompt.mode)}</span>
                  <span className="badge">{prompt.content.length.toLocaleString()} 字</span>
                </div>
                <div className="custom-api-card-actions">
                  <button
                    type="button"
                    className="button button-ghost button-small"
                    disabled={busy}
                    onClick={() => void toggleDefault(prompt)}
                    title={prompt.isDefault ? "取消全局默认" : "设为自定义 API 全局默认模板"}
                  >
                    <Star size={13} fill={prompt.isDefault ? "currentColor" : "none"} />
                    {prompt.isDefault ? "取消默认" : "设为默认"}
                  </button>
                  <button
                    type="button"
                    className="button button-ghost button-small"
                    disabled={busy}
                    onClick={() => startEdit(prompt)}
                  >
                    <Pencil size={13} />编辑
                  </button>
                  <button
                    type="button"
                    className="button button-ghost button-small"
                    disabled={busy}
                    onClick={() => startDuplicate(prompt)}
                  >
                    <Copy size={13} />复制
                  </button>
                  <button
                    type="button"
                    className="button button-ghost button-small"
                    disabled={busy}
                    onClick={() => void removePrompt(prompt)}
                  >
                    <Trash2 size={13} />删除
                  </button>
                </div>
              </div>
              {prompt.description && <p className="custom-api-meta">{prompt.description}</p>}
              <pre className="custom-api-prompt-preview">{prompt.content}</pre>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
