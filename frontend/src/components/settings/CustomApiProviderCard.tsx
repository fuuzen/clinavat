import { Pencil, RefreshCw, Trash2 } from "lucide-react";
import { formatContextWindow, resolveModelContextWindow } from "../../modelContextWindow";
import type { UserApiProtocol, UserApiProvider } from "../../types";

interface Props {
  provider: UserApiProvider;
  protocolLabel: string;
  busy: boolean;
  probing: boolean;
  disabled: boolean;
  onProbe: (provider: UserApiProvider) => void;
  onEdit: (provider: UserApiProvider) => void;
  onToggle: (provider: UserApiProvider) => void;
  onRemove: (provider: UserApiProvider) => void;
}

export default function CustomApiProviderCard({
  provider,
  protocolLabel,
  busy,
  probing,
  disabled,
  onProbe,
  onEdit,
  onToggle,
  onRemove,
}: Props) {
  const effectiveModels = provider.models.length > 0 ? provider.models : provider.discoveredModels;
  return (
    <div className="settings-detail-card custom-api-card">
      <div className="custom-api-card-head">
        <div>
          <strong>{provider.label}</strong>
          <span className={`badge ${provider.status === "IDLE" ? "badge-green" : ""}`}>
            {provider.status === "IDLE" ? "已启用" : "已停用"}
          </span>
          <span className="badge">{provider.harness === "codex" ? "Codex CLI" : "Pi CLI"}</span>
          <span className="badge">{protocolLabel}</span>
          <span className="badge">{provider.hasApiKey ? "已存密钥" : "无密钥"}</span>
          {provider.headerNames.length > 0 && (
            <span className="badge" title={`自定义 Headers：${provider.headerNames.join(", ")}`}>
              Headers ×{provider.headerNames.length}
            </span>
          )}
        </div>
        <div className="custom-api-card-actions">
          <button
            type="button"
            className="button button-secondary button-small"
            disabled={busy || probing || disabled}
            onClick={() => onProbe(provider)}
            title="在你的工作区容器内测试连接并拉取 /models 列表（合并新模型并保留已有自定义设置）"
          >
            <RefreshCw size={13} className={probing ? "spin" : ""} />
            {probing ? "探测中…" : "测试并拉取模型"}
          </button>
          <button
            type="button"
            className="button button-ghost button-small"
            disabled={busy || disabled}
            onClick={() => onEdit(provider)}
          >
            <Pencil size={13} />编辑
          </button>
          <button
            type="button"
            className="button button-ghost button-small"
            disabled={busy || disabled}
            onClick={() => onToggle(provider)}
          >
            {provider.status === "IDLE" ? "停用" : "启用"}
          </button>
          <button
            type="button"
            className="button button-ghost button-small"
            disabled={busy}
            onClick={() => onRemove(provider)}
          >
            <Trash2 size={13} />删除
          </button>
        </div>
      </div>
      <p className="custom-api-meta">
        <code>{provider.baseUrl}</code> · 可用模型：{effectiveModels.length} 个
        {provider.models.length > 0 ? "（已编辑列表）" : provider.discoveredModels.length > 0 ? "（自动探测，点编辑可修改）" : "（请先添加或探测模型）"}
      </p>
      {effectiveModels.length > 0 && (
        <div className="custom-api-model-preview">
          {effectiveModels.slice(0, 6).map((model) => (
            <span key={model.id} className="badge">
              {model.name && model.name !== model.id ? model.name : model.id}
              {" · "}
              {formatContextWindow(resolveModelContextWindow(model))}
            </span>
          ))}
          {effectiveModels.length > 6 && (
            <span className="badge">+{effectiveModels.length - 6}</span>
          )}
        </div>
      )}
    </div>
  );
}

export type { UserApiProtocol };
