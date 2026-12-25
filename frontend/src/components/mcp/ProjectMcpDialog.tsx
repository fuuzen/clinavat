import { useEffect, useMemo, useState, type FormEvent } from "react";
import { AlertTriangle, Blocks, Globe2, LoaderCircle, Settings2 } from "lucide-react";
import { errorText } from "../../api";
import type { Project } from "../../types";
import { Modal } from "../Dialogs";
import {
  fetchProjectMcpDefaults,
  fetchUserMcpServers,
  saveProjectMcpDefaults,
  subscribeMcpCatalogChanged,
} from "./api";
import {
  countServerTools,
  formatServerRuntimeBadge,
  type DecoratedMcpServer,
  type McpSettings,
} from "./types";

interface DialogProps {
  project: Project;
  onClose: () => void;
  onNotice?: (message: string, kind?: "error" | "success") => void;
  onManageMcp?: () => void;
}

export default function ProjectMcpDialog({ project, onClose, onNotice, onManageMcp }: DialogProps) {
  const [servers, setServers] = useState<DecoratedMcpServer[]>([]);
  const [settings, setSettings] = useState<McpSettings | null>(null);
  const [initialIds, setInitialIds] = useState<string[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    Promise.all([
      fetchUserMcpServers(controller.signal),
      fetchProjectMcpDefaults(project.id, controller.signal),
    ])
      .then(([catalog, defaults]) => {
        if (controller.signal.aborted) return;
        setServers(catalog.servers);
        setSettings(catalog.settings);
        setInitialIds(defaults.serverIds);
        setSelectedIds(defaults.serverIds);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorText(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [project.id]);

  const dirty = useMemo(() => {
    if (initialIds.length !== selectedIds.length) return true;
    const set = new Set(initialIds);
    return selectedIds.some((id) => !set.has(id));
  }, [initialIds, selectedIds]);

  const totalSelectedTools = useMemo(
    () =>
      servers
        .filter((server) => selectedIds.includes(server.id) && server.status === "IDLE")
        .reduce((sum, server) => sum + countServerTools(server).enabled, 0),
    [selectedIds, servers],
  );

  function toggleServer(serverId: string) {
    setSelectedIds((cur) => (cur.includes(serverId) ? cur.filter((id) => id !== serverId) : [...cur, serverId]));
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const saved = await saveProjectMcpDefaults(project.id, selectedIds);
      setInitialIds(saved.serverIds);
      onNotice?.(`已保存项目「${project.name}」的默认 MCP 服务器（${saved.serverIds.length} 个）`, "success");
      onClose();
    } catch (cause) {
      setError(errorText(cause));
      setSaving(false);
    }
  }

  const enabledServers = servers.filter((server) => server.status === "IDLE" || selectedIds.includes(server.id));

  return (
    <Modal
      title="项目默认 MCP 服务器"
      subtitle={`${project.name} · 新建对话及设为「跟随项目默认」的对话将自动启用勾选的服务器`}
      wide
      onClose={() => { if (!saving) onClose(); }}
    >
      <form className="modal-form" onSubmit={(e) => void handleSave(e)}>
        <div className="mcp-quota-bar">
          <span>
            已勾选 {selectedIds.length} 个服务器 · 预计注入 {totalSelectedTools} 个工具
            {settings ? `（单会话上限 ${settings.maxToolsPerSession}）` : ""}
          </span>
          <div className="custom-api-card-actions">
            {enabledServers.length > 0 && (
              <>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={saving}
                  onClick={() => setSelectedIds(servers.filter((s) => s.status === "IDLE").map((s) => s.id))}
                >
                  全选可用
                </button>
                <button
                  type="button"
                  className="button button-ghost button-small"
                  disabled={saving}
                  onClick={() => setSelectedIds([])}
                >
                  清空
                </button>
              </>
            )}
            {onManageMcp && (
              <button
                type="button"
                className="button button-secondary button-small"
                onClick={() => { onClose(); onManageMcp(); }}
              >
                <Settings2 size={13} />管理服务器…
              </button>
            )}
          </div>
        </div>

        {settings && totalSelectedTools > settings.maxToolsPerSession && (
          <div className="mcp-warning-banner" role="status">
            <AlertTriangle size={15} />
            <div>
              <p>所选服务器启用的工具总数（{totalSelectedTools}）超过单会话上限（{settings.maxToolsPerSession}），超出部分将在运行时自动截断。</p>
            </div>
          </div>
        )}

        {loading ? (
          <div className="loading-state"><LoaderCircle size={20} className="spin" /></div>
        ) : enabledServers.length === 0 ? (
          <div className="settings-empty">
            <Blocks size={26} />
            <strong>暂无可用的 MCP 服务器</strong>
            <p>请先前往「工作台设置 → MCP 服务」添加个人服务器或启用全站共享服务器。</p>
          </div>
        ) : (
          <div className="mcp-check-list">
            {enabledServers.map((server) => {
              const { enabled, total } = countServerTools(server);
              return (
                <label key={server.id} className="mcp-check-item">
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(server.id)}
                    disabled={saving}
                    onChange={() => toggleServer(server.id)}
                  />
                  <div className="mcp-check-item-body">
                    <span className="mcp-check-item-title">
                      <strong>{server.label}</strong>
                      <code className="mcp-slug-chip">{server.slug}</code>
                      {server.shared && <span className="badge badge-green"><Globe2 size={10} />全站共享</span>}
                      <span className="badge">{formatServerRuntimeBadge(server)}</span>
                      <span className="badge">{enabled}/{total} 工具</span>
                      {server.status !== "IDLE" && <span className="badge badge-amber">已停用</span>}
                    </span>
                    <small>{server.transport === "stdio" ? [server.command, ...server.args].join(" ") : server.url}</small>
                  </div>
                </label>
              );
            })}
          </div>
        )}

        {error && <div className="inline-error" role="alert">{error}</div>}

        <div className="modal-actions">
          <button type="button" className="button button-ghost" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="button button-primary" disabled={saving || loading || !dirty}>
            {saving && <LoaderCircle size={14} className="spin" />}保存默认绑定
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Optional MCP server selector embedded in RosterSettings when editing a child agent profile. */
export function RosterMcpField({
  value,
  disabled,
  onChange,
}: {
  value: string[] | null;
  disabled?: boolean;
  onChange: (next: string[] | null) => void;
}) {
  const [servers, setServers] = useState<DecoratedMcpServer[]>([]);

  useEffect(() => {
    const load = () => {
      void fetchUserMcpServers()
        .then((res) => setServers(res.servers.filter((s) => s.status === "IDLE" || (value ?? []).includes(s.id))))
        .catch(() => undefined);
    };
    load();
    return subscribeMcpCatalogChanged(load);
  }, [value]);

  return (
    <div className="mcp-scope-grid">
      <label className="checkbox-inline">
        <input
          type="checkbox"
          checked={value !== null}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked ? [] : null)}
        />
        为此名册角色自定义可用的外部 MCP 服务器（不勾选则默认继承父对话中「只读工具自动放行」的服务器）
      </label>
      {value !== null && (
        servers.length === 0 ? (
          <p className="custom-api-models-empty">暂无已启用的外部 MCP 服务器。</p>
        ) : (
          <div className="mcp-check-list">
            {servers.map((server) => (
              <label key={server.id} className="checkbox-inline">
                <input
                  type="checkbox"
                  checked={value.includes(server.id)}
                  disabled={disabled}
                  onChange={() =>
                    onChange(value.includes(server.id) ? value.filter((id) => id !== server.id) : [...value, server.id])
                  }
                />
                <span>{server.label}</span>
                <code className="mcp-slug-chip">{server.slug}</code>
                {server.shared && <span className="badge badge-green">全站共享</span>}
              </label>
            ))}
          </div>
        )
      )}
    </div>
  );
}
