import { useEffect, useState } from "react";
import { Check, LoaderCircle, Plug, Save } from "lucide-react";
import { api, errorText } from "../../api";
import type { CustomApiSettings } from "../../types";

/** Admin policy for the Pi custom-API engine running inside per-user workspace containers. */
export default function CustomApiAdminSettings() {
  const [saved, setSaved] = useState<CustomApiSettings | null>(null);
  const [draft, setDraft] = useState<CustomApiSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api<CustomApiSettings>("/admin/custom-api/settings", { signal: controller.signal })
      .then((value) => { setSaved(value); setDraft(value); })
      .catch((cause) => { if (!controller.signal.aborted) setError(errorText(cause)); });
    return () => controller.abort();
  }, []);

  const dirty = !!saved && !!draft && (
    saved.enabled !== draft.enabled
    || saved.allowCustomBaseUrl !== draft.allowCustomBaseUrl
    || (saved.defaultWorkspaceEgressNode ?? "") !== (draft.defaultWorkspaceEgressNode ?? "")
  );

  return (
    <section className="admin-card admin-site-section" aria-busy={!saved || saving}>
      <div className="admin-card-heading">
        <div>
          <Plug size={17} />
          <h3>自定义 API 引擎（Pi / 工作区容器）</h3>
        </div>
      </div>
      <p className="admin-site-description">
        允许成员在「工作台设置 → 自定义 API」中配置自己的开源模型或聚合 API（如 OpenCode Zen、OpenRouter、DeepSeek 等）。
        会话在成员专属的工作区 LXC 容器中运行，不占用全局账号槽位虚拟机。
      </p>
      {!saved && !error && <div className="loading-state">正在读取…</div>}
      {saved && draft && (
        <form
          className="question-policy-settings"
          onSubmit={(event) => {
            event.preventDefault();
            setSaving(true);
            setError("");
            setMessage("");
            api<CustomApiSettings>("/admin/custom-api/settings", {
              method: "PUT",
              body: JSON.stringify({
                enabled: draft.enabled,
                allowCustomBaseUrl: draft.allowCustomBaseUrl,
                defaultWorkspaceEgressNode: draft.defaultWorkspaceEgressNode?.trim() || null,
              }),
            })
              .then((value) => {
                setSaved(value);
                setDraft(value);
                setMessage("已保存自定义 API 引擎配置。");
              })
              .catch((cause) => setError(errorText(cause)))
              .finally(() => setSaving(false));
          }}
        >
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={draft.enabled}
              disabled={saving}
              onChange={(event) => { setDraft({ ...draft, enabled: event.target.checked }); setMessage(""); }}
            />
            启用自定义 API 引擎（允许用户自配模型与密钥）
          </label>
          <label className="checkbox-inline">
            <input
              type="checkbox"
              checked={draft.allowCustomBaseUrl}
              disabled={saving || !draft.enabled}
              onChange={(event) => { setDraft({ ...draft, allowCustomBaseUrl: event.target.checked }); setMessage(""); }}
            />
            允许普通成员填写自定义 Base URL（关闭后普通成员仅限使用内置预设端点）
          </label>
          <label className="custom-api-egress-field">
            工作区容器默认公网出口节点（可选；可填代理节点名，或填 <code>direct</code> 走网关直连出口）
            <div className="custom-api-model-add">
              <input
                value={draft.defaultWorkspaceEgressNode ?? ""}
                disabled={saving}
                placeholder="例如 direct 或代理节点标签；留空则需在「网关 → 出口绑定」手动选择"
                maxLength={120}
                onChange={(event) => {
                  setDraft({ ...draft, defaultWorkspaceEgressNode: event.target.value || null });
                  setMessage("");
                }}
              />
              <button
                type="button"
                className="button button-secondary button-small"
                disabled={saving || draft.defaultWorkspaceEgressNode === "direct"}
                onClick={() => { setDraft({ ...draft, defaultWorkspaceEgressNode: "direct" }); setMessage(""); }}
              >
                设为直连 (direct)
              </button>
            </div>
          </label>
          <div className="question-policy-settings-actions">
            <span>{draft.enabled ? "成员可在个人设置中管理自定义 API" : "已全局禁用自定义 API"}</span>
            <button type="submit" className="button button-primary button-small" disabled={saving || !dirty}>
              {saving ? <LoaderCircle size={14} className="spin" /> : <Save size={14} />}保存
            </button>
          </div>
        </form>
      )}
      {error && <p className="admin-site-access-error" role="alert">{error}</p>}
      {message && <p className="admin-site-access-status" role="status"><Check size={13} />{message}</p>}
    </section>
  );
}
