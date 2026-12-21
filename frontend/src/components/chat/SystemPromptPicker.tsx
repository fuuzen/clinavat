import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, FileText, LoaderCircle, Settings2, Slash } from "lucide-react";
import { SYSTEM_PROMPT_NONE, type Session, type Slot, type UserSystemPrompt } from "../../types";
import SettingsHelp from "./SettingsHelp";
import SettingsMenu from "./SettingsMenu";

function modeText(mode: UserSystemPrompt["mode"]): string {
  return mode === "replace" ? "替换基础" : "追加";
}

function previewLine(content: string): string {
  const first = content.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  return first.length > 72 ? `${first.slice(0, 72)}…` : first;
}

export function useConversationSystemPrompt(
  projectId: string | undefined,
  session: Session | undefined,
  slot: Slot | undefined,
  onChange: (sessionId: string, systemPromptId: string | null) => Promise<void>,
) {
  const [draftPromptId, setDraftPromptId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const requestRef = useRef(0);
  const isCustomApi = Boolean(slot?.is_user_api);

  useEffect(() => {
    requestRef.current += 1;
    setSaving(false);
    setDraftPromptId(null);
  }, [projectId, session?.id, isCustomApi]);

  const systemPromptId = isCustomApi
    ? (session ? (session.system_prompt_id ?? null) : draftPromptId)
    : null;

  async function changeSystemPrompt(next: string | null) {
    if (!isCustomApi || saving || next === systemPromptId) return;
    if (!session) {
      setDraftPromptId(next);
      return;
    }
    const request = ++requestRef.current;
    setSaving(true);
    try {
      await onChange(session.id, next);
    } catch {
      /* The application reports the failed update and keeps the persisted setting. */
    } finally {
      if (request === requestRef.current) setSaving(false);
    }
  }

  return { systemPromptId, systemPromptSaving: saving, changeSystemPrompt };
}

interface Props {
  slot?: Slot;
  prompts: UserSystemPrompt[];
  value: string | null;
  disabled: boolean;
  saving: boolean;
  onChange: (value: string | null) => void;
  onManage?: () => void;
}

/** Per-conversation System Prompt override picker shown only for custom API harness slots (Pi / Codex custom API). */
export default function SystemPromptPicker({
  slot,
  prompts,
  value,
  disabled,
  saving,
  onChange,
  onManage,
}: Props) {
  if (!slot?.is_user_api) return null;

  const defaultPrompt = prompts.find((item) => item.isDefault);
  const providerBoundId = slot.system_prompt_id ?? null;
  const providerPrompt = providerBoundId === SYSTEM_PROMPT_NONE
    ? null
    : providerBoundId
      ? (prompts.find((item) => item.id === providerBoundId) ?? defaultPrompt ?? null)
      : (defaultPrompt ?? null);

  const selectedPrompt = value && value !== SYSTEM_PROMPT_NONE
    ? prompts.find((item) => item.id === value) ?? null
    : null;
  const isExplicitOverride = value !== null;
  const effectivePrompt = value === SYSTEM_PROMPT_NONE
    ? null
    : (selectedPrompt ?? providerPrompt);

  const triggerLabel = value === SYSTEM_PROMPT_NONE
    ? "仅默认提示词"
    : selectedPrompt
      ? selectedPrompt.name
      : effectivePrompt
        ? effectivePrompt.name
        : "默认提示词";

  const providerSummary = providerBoundId === SYSTEM_PROMPT_NONE
    ? "仅 harness 默认（该 API 配置已关闭自定义）"
    : providerPrompt
      ? `${providerPrompt.name}（${modeText(providerPrompt.mode)}）`
      : "仅 harness 默认";

  const title = `当前对话的 System Prompt：${
    value === SYSTEM_PROMPT_NONE
      ? "仅使用 harness 默认（本对话覆盖）"
      : selectedPrompt
        ? `${selectedPrompt.name}（${modeText(selectedPrompt.mode)} · 本对话覆盖）`
        : `跟随 API 配置（当前生效：${providerSummary}）`
  }${saving ? "；正在保存" : ""}`;

  return (
    <SettingsMenu
      label="System Prompt"
      title={title}
      className={`system-prompt-trigger${isExplicitOverride ? " is-custom" : ""}`}
      width={336}
      disabled={disabled || saving}
      trigger={(
        <>
          {saving ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
          <span className="settings-trigger-label">{triggerLabel}</span>
          {!saving && <ChevronDown size={12} className="settings-trigger-chevron" aria-hidden="true" />}
        </>
      )}
    >
      {(close) => (
        <>
          <div className="settings-menu-heading">
            <span>当前对话的 System Prompt</span>
            <SettingsHelp
              menuItem
              text={
                "仅对自定义 API Harness（Pi / Codex 自定义 API）生效。\n"
                + "优先级：本对话选择 > API 配置绑定 > 全局默认模板 > Harness 内置默认。\n"
                + "「追加」会拼在 harness 默认提示词后；「替换基础」会替换 harness 默认基础提示词；两种模式均自动保留平台工作区、工具路由与编排指令。"
              }
            />
          </div>

          <button
            type="button"
            className="settings-menu-item"
            role="menuitemradio"
            aria-checked={value === null}
            tabIndex={-1}
            onClick={() => { onChange(null); close(); }}
          >
            <FileText size={15} aria-hidden="true" />
            <span className="settings-item-copy">
              <span className="settings-item-name">跟随 API 配置</span>
              <small>当前生效：{providerSummary}</small>
            </span>
            <Check size={14} className="settings-item-check" aria-hidden="true" />
          </button>

          <button
            type="button"
            className="settings-menu-item"
            role="menuitemradio"
            aria-checked={value === SYSTEM_PROMPT_NONE}
            tabIndex={-1}
            onClick={() => { onChange(SYSTEM_PROMPT_NONE); close(); }}
          >
            <Slash size={15} aria-hidden="true" />
            <span className="settings-item-copy">
              <span className="settings-item-name">仅使用 harness 默认</span>
              <small>本对话不使用任何自定义模板，仅保留默认与平台指令</small>
            </span>
            <Check size={14} className="settings-item-check" aria-hidden="true" />
          </button>

          <div className="system-prompt-menu-divider" role="separator" />

          {prompts.length === 0 ? (
            <div className="settings-menu-status">
              还没有保存的 System Prompt 模板，点击下方前往「设置 → 自定义 API」创建。
            </div>
          ) : (
            prompts.map((item) => (
              <button
                key={item.id}
                type="button"
                className="settings-menu-item"
                role="menuitemradio"
                aria-checked={value === item.id}
                tabIndex={-1}
                onClick={() => { onChange(item.id); close(); }}
              >
                <span className="settings-item-copy">
                  <span className="settings-item-name">
                    <span>{item.name}</span>
                    <span className="badge">{modeText(item.mode)}</span>
                    {item.isDefault && <span className="badge">默认</span>}
                  </span>
                  <small>{item.description || previewLine(item.content)}</small>
                </span>
                <Check size={14} className="settings-item-check" aria-hidden="true" />
              </button>
            ))
          )}

          {onManage && (
            <>
              <div className="system-prompt-menu-divider" role="separator" />
              <button
                type="button"
                className="settings-menu-item compact system-prompt-menu-manage"
                role="menuitem"
                tabIndex={-1}
                onClick={() => { close(); onManage(); }}
              >
                <Settings2 size={14} aria-hidden="true" />
                <span>管理 System Prompt 模板…</span>
              </button>
            </>
          )}
        </>
      )}
    </SettingsMenu>
  );
}
