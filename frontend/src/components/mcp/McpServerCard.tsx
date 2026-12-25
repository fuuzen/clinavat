import { useState } from "react";
import { ChevronDown, ChevronRight, Globe2, Pencil, RefreshCw, Trash2, Wrench } from "lucide-react";
import type { DevHost } from "../../types";
import McpToolListEditor from "./McpToolListEditor";
import {
  MCP_APPROVAL_LABELS,
  countServerTools,
  formatServerRuntimeBadge,
  type DecoratedMcpServer,
} from "./types";

interface Props {
  server: DecoratedMcpServer;
  hosts?: DevHost[];
  maxToolsPerSession?: number;
  busy: boolean;
  probing: boolean;
  disabled: boolean;
  warnings?: string[];
  onProbe: (server: DecoratedMcpServer, options?: { devHostId?: string }) => void;
  onEdit?: (server: DecoratedMcpServer) => void;
  onToggleStatus?: (server: DecoratedMcpServer) => void;
  onDelete?: (server: DecoratedMcpServer) => void;
  onSaveEnabledTools?: (server: DecoratedMcpServer, enabledTools: string[] | null) => void;
}

export default function McpServerCard({
  server,
  hosts = [],
  maxToolsPerSession,
  busy,
  probing,
  disabled,
  warnings,
  onProbe,
  onEdit,
  onToggleStatus,
  onDelete,
  onSaveEnabledTools,
}: Props) {
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const { enabled: enabledCount, total: totalCount } = countServerTools(server);
  const boundHost = server.devHostId ? hosts.find((host) => host.id === server.devHostId) : undefined;
  const endpointSummary = server.transport === "stdio"
    ? [server.command, ...server.args].filter(Boolean).join(" ")
    : (server.url ?? "");
  const needsAutoProbeHost = server.transport === "stdio"
    && (server.targetKind === "client" || server.targetKind === "ssh")
    && !server.devHostId;
  const defaultMatchingHost = needsAutoProbeHost
    ? hosts.find((host) => host.kind === server.targetKind)
    : undefined;

  function handleQuickProbe() {
    setToolsExpanded(true);
    if (needsAutoProbeHost) {
      if (!defaultMatchingHost) return;
      onProbe(server, { devHostId: defaultMatchingHost.id });
    } else {
      onProbe(server);
    }
  }

  return (
    <div className="settings-detail-card custom-api-card mcp-server-card">
      <div className="custom-api-card-head">
        <div>
          <strong>{server.label}</strong>
          <code className="mcp-slug-chip">{server.slug}</code>
          <span className={`badge ${server.status === "IDLE" ? "badge-green" : ""}`}>
            {server.status === "IDLE" ? "已启用" : "已停用"}
          </span>
          {server.shared && (
            <span className="badge badge-green" title="管理员配置的全站共享服务器，密钥对成员不可见">
              <Globe2 size={11} />全站共享
            </span>
          )}
          <span className="badge">{formatServerRuntimeBadge(server)}</span>
          <span className="badge" title={MCP_APPROVAL_LABELS[server.approvalPolicy].hint}>
            {MCP_APPROVAL_LABELS[server.approvalPolicy].label}
          </span>
          {server.transport === "stdio" && server.targetKind !== "workspace" && (
            <span className="badge">
              {boundHost ? `开发机: ${boundHost.name}` : "跟随项目开发机"}
            </span>
          )}
          {server.headerNames.length > 0 && (
            <span className="badge" title={`已加密保存请求头：${server.headerNames.join(", ")}`}>
              Headers ×{server.headerNames.length}
            </span>
          )}
          {server.envNames.length > 0 && (
            <span className="badge" title={`已加密保存环境变量：${server.envNames.join(", ")}`}>
              Env ×{server.envNames.length}
            </span>
          )}
        </div>

        <div className="custom-api-card-actions">
          <button
            type="button"
            className="button button-secondary button-small"
            disabled={busy || probing || disabled}
            onClick={handleQuickProbe}
            title="连接 MCP 服务器并发现/刷新工具 Schema 与安全指纹"
          >
            <RefreshCw size={13} className={probing ? "spin" : ""} />
            {probing ? "探测中…" : "探测连接 & 发现工具"}
          </button>
          <button
            type="button"
            className="button button-ghost button-small"
            onClick={() => setToolsExpanded((open) => !open)}
          >
            {toolsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Wrench size={12} />
            工具 ({enabledCount}/{totalCount})
          </button>
          {server.editable && onEdit && (
            <button
              type="button"
              className="button button-ghost button-small"
              disabled={busy || disabled}
              onClick={() => onEdit(server)}
            >
              <Pencil size={13} />编辑
            </button>
          )}
          {server.editable && onToggleStatus && (
            <button
              type="button"
              className="button button-ghost button-small"
              disabled={busy || disabled}
              onClick={() => onToggleStatus(server)}
            >
              {server.status === "IDLE" ? "停用" : "启用"}
            </button>
          )}
          {server.editable && onDelete && (
            <button
              type="button"
              className="button button-ghost button-small danger-text"
              disabled={busy}
              onClick={() => onDelete(server)}
            >
              <Trash2 size={13} />删除
            </button>
          )}
        </div>
      </div>

      <p className="custom-api-meta mcp-endpoint-meta">
        <code>{endpointSummary}</code>
        {server.cwd ? <> · cwd: <code>{server.cwd}</code></> : null}
        {" · "}
        {totalCount > 0
          ? `已启用 ${enabledCount} / ${totalCount} 个工具${server.enabledTools === null ? "（全部自动启用）" : "（按勾选子集）"}`
          : "尚未探测到工具，请点击「探测连接 & 发现工具」"}
      </p>

      {!toolsExpanded && totalCount > 0 && (
        <div className="custom-api-model-preview">
          {server.discoveredTools
            .filter((tool) => server.enabledTools === null || server.enabledTools.includes(tool.name))
            .slice(0, 7)
            .map((tool) => (
              <span key={tool.name} className={`badge${tool.annotations?.readOnlyHint ? " badge-green" : ""}`}>
                {tool.name}
                {tool.annotations?.readOnlyHint ? " · 只读" : ""}
              </span>
            ))}
          {enabledCount > 7 && <span className="badge">+{enabledCount - 7}</span>}
        </div>
      )}

      {toolsExpanded && (
        <McpToolListEditor
          server={server}
          hosts={hosts}
          maxToolsPerSession={maxToolsPerSession}
          probing={probing}
          saving={busy}
          warnings={warnings}
          onProbe={(opts) => onProbe(server, opts)}
          onSaveEnabledTools={
            server.editable && onSaveEnabledTools
              ? (enabledTools) => onSaveEnabledTools(server, enabledTools)
              : undefined
          }
        />
      )}
    </div>
  );
}
