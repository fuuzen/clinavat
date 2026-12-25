import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, LoaderCircle, RefreshCw, Save, Search } from "lucide-react";
import type { DevHost } from "../../types";
import type { DecoratedMcpServer } from "./types";

interface Props {
  server: DecoratedMcpServer;
  hosts?: DevHost[];
  maxToolsPerSession?: number;
  probing: boolean;
  saving: boolean;
  warnings?: string[];
  onProbe: (options?: { devHostId?: string }) => void;
  onSaveEnabledTools?: (enabledTools: string[] | null) => void;
}

function sameToolSelection(left: string[] | null, right: string[] | null): boolean {
  if (left === null && right === null) return true;
  if (left === null || right === null) return false;
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((name) => set.has(name));
}

export default function McpToolListEditor({
  server,
  hosts = [],
  maxToolsPerSession,
  probing,
  saving,
  warnings = [],
  onProbe,
  onSaveEnabledTools,
}: Props) {
  const [filter, setFilter] = useState("");
  const [draftEnabled, setDraftEnabled] = useState<string[] | null>(server.enabledTools);
  const matchingHosts = useMemo(
    () =>
      server.transport === "stdio" && (server.targetKind === "client" || server.targetKind === "ssh") && !server.devHostId
        ? hosts.filter((host) => host.kind === server.targetKind)
        : [],
    [hosts, server.devHostId, server.targetKind, server.transport],
  );
  const [probeHostId, setProbeHostId] = useState<string>(() => matchingHosts[0]?.id ?? "");

  useEffect(() => {
    setDraftEnabled(server.enabledTools);
  }, [server.id, server.enabledTools, server.toolsFingerprint]);

  useEffect(() => {
    if (!matchingHosts.length) {
      setProbeHostId("");
    } else if (!matchingHosts.some((host) => host.id === probeHostId)) {
      setProbeHostId(matchingHosts[0]!.id);
    }
  }, [matchingHosts, probeHostId]);

  const discovered = server.discoveredTools;
  const visibleTools = useMemo(() => {
    const base = server.editable || server.enabledTools === null
      ? discovered
      : discovered.filter((tool) => server.enabledTools!.includes(tool.name));
    const q = filter.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (tool) =>
        tool.name.toLowerCase().includes(q)
        || (tool.description ?? "").toLowerCase().includes(q)
        || (tool.annotations?.title ?? "").toLowerCase().includes(q),
    );
  }, [discovered, filter, server.editable, server.enabledTools]);

  const isToolChecked = (name: string) => draftEnabled === null || draftEnabled.includes(name);
  const selectedCount = draftEnabled === null
    ? discovered.length
    : discovered.filter((tool) => draftEnabled.includes(tool.name)).length;
  const dirty = server.editable && !sameToolSelection(draftEnabled, server.enabledTools);
  const needsProbeHost = server.transport === "stdio"
    && (server.targetKind === "client" || server.targetKind === "ssh")
    && !server.devHostId;

  function toggleTool(name: string) {
    if (!server.editable) return;
    const base = draftEnabled === null ? discovered.map((tool) => tool.name) : [...draftEnabled];
    const next = base.includes(name) ? base.filter((item) => item !== name) : [...base, name];
    setDraftEnabled(next);
  }

  return (
    <div className="mcp-tools-panel">
      <div className="mcp-tools-toolbar">
        <div className="mcp-tools-summary">
          <span>
            {server.discoveredAt
              ? `上次探测：${new Date(server.discoveredAt).toLocaleString("zh-CN")} · 已启用 ${selectedCount} / ${discovered.length} 个工具`
              : "尚未探测工具定义，点击右侧按钮测试连接并拉取工具列表"}
          </span>
          {maxToolsPerSession && selectedCount > maxToolsPerSession && (
            <span className="badge badge-amber">超过单会话上限 ({maxToolsPerSession})</span>
          )}
        </div>
        <div className="mcp-tools-actions">
          {needsProbeHost && (
            matchingHosts.length > 0 ? (
              <select
                className="mcp-probe-host-select"
                value={probeHostId}
                disabled={probing}
                onChange={(event) => setProbeHostId(event.target.value)}
                aria-label="选择用于探测的开发机"
                title="该服务器设为跟随项目开发机，探测时请选择一台在线开发机/客户端"
              >
                {matchingHosts.map((host) => (
                  <option key={host.id} value={host.id}>探测于：{host.name}</option>
                ))}
              </select>
            ) : (
              <span className="badge badge-amber">需先添加 {server.targetKind} 开发环境后探测</span>
            )
          )}
          <button
            type="button"
            className="button button-secondary button-small"
            disabled={probing || saving || (needsProbeHost && !probeHostId)}
            onClick={() => onProbe(needsProbeHost && probeHostId ? { devHostId: probeHostId } : undefined)}
          >
            <RefreshCw size={13} className={probing ? "spin" : ""} />
            {probing ? "探测中…" : "测试连接并刷新工具"}
          </button>
        </div>
      </div>

      {warnings.length > 0 && (
        <div className="mcp-warning-banner" role="status">
          <AlertTriangle size={15} />
          <div>{warnings.map((warning, idx) => <p key={idx}>{warning}</p>)}</div>
        </div>
      )}

      {discovered.length > 0 && (
        <>
          <div className="mcp-tools-controls">
            {discovered.length > 5 && (
              <div className="custom-api-model-filter mcp-tools-search">
                <Search size={13} />
                <input
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="搜索工具名或描述…"
                  aria-label="搜索 MCP 工具"
                />
                <span className="custom-api-model-filter-count">{visibleTools.length}/{discovered.length}</span>
              </div>
            )}
            {server.editable && (
              <div className="mcp-tools-bulk">
                <button
                  type="button"
                  className={`button button-ghost button-small${draftEnabled === null ? " is-selected" : ""}`}
                  disabled={saving}
                  onClick={() => setDraftEnabled(null)}
                  title="默认启用服务器返回的全部工具（包含将来新增的工具）"
                >
                  {draftEnabled === null && <Check size={12} />}全部自动启用
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={saving}
                  onClick={() => setDraftEnabled(discovered.map((tool) => tool.name))}
                >
                  全选当前
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={saving}
                  onClick={() => setDraftEnabled([])}
                >
                  取消全选
                </button>
                {onSaveEnabledTools && (
                  <button
                    type="button"
                    className="button button-primary button-small"
                    disabled={saving || !dirty}
                    onClick={() => onSaveEnabledTools(draftEnabled)}
                  >
                    {saving ? <LoaderCircle size={13} className="spin" /> : <Save size={13} />}
                    保存工具勾选
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="mcp-tool-list">
            {visibleTools.length === 0 ? (
              <p className="custom-api-models-empty">没有匹配过滤条件的工具。</p>
            ) : (
              visibleTools.map((tool) => {
                const checked = isToolChecked(tool.name);
                return (
                  <label key={tool.name} className={`mcp-tool-row${!checked ? " is-disabled" : ""}`}>
                    {server.editable && (
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={saving}
                        onChange={() => toggleTool(tool.name)}
                      />
                    )}
                    <div className="mcp-tool-body">
                      <div className="mcp-tool-head">
                        <code>{tool.name}</code>
                        {tool.annotations?.title && <span className="mcp-tool-title">{tool.annotations.title}</span>}
                        {tool.annotations?.readOnlyHint && <span className="badge badge-green">只读</span>}
                        {tool.annotations?.destructiveHint && <span className="badge badge-amber">高危/变更</span>}
                        <span className="mcp-tool-ns" title="注入智能体时的完整工具标识">
                          mcp__{server.slug}__{tool.name}
                        </span>
                      </div>
                      {tool.description && <p className="mcp-tool-desc">{tool.description}</p>}
                    </div>
                  </label>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
}
