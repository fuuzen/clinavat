import { useCallback, useEffect, useState } from "react";
import { Blocks, Check, FileJson, Globe2, LoaderCircle, Plus } from "lucide-react";
import { errorText } from "../../api";
import type { Overview } from "../../types";
import {
  createUserMcpServer,
  deleteUserMcpServer,
  fetchUserMcpServers,
  importUserMcpServers,
  probeUserMcpServer,
  updateUserMcpServer,
} from "./api";
import McpServerCard from "./McpServerCard";
import McpServerForm from "./McpServerForm";
import McpTokenManager from "./McpTokenManager";
import type {
  DecoratedMcpServer,
  McpExecutionKind,
  McpImportRequest,
  McpServerInput,
  McpServerUpdateInput,
  McpSettings,
} from "./types";

interface Props {
  overview: Overview;
  onNotice?: (message: string, kind?: "error" | "success") => void;
}

export default function McpUserSettings({ overview, onNotice }: Props) {
  const [section, setSection] = useState<"outbound" | "inbound">("outbound");
  const [settings, setSettings] = useState<McpSettings | null>(null);
  const [executionKind, setExecutionKind] = useState<McpExecutionKind>("process");
  const [servers, setServers] = useState<DecoratedMcpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeWarnings, setProbeWarnings] = useState<Record<string, string[]>>({});
  const [formState, setFormState] = useState<
    { mode: "create" | "import"; server?: null } | { mode: "edit"; server: DecoratedMcpServer } | null
  >(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const isAdmin = overview.user.role === "admin";
  const personalServers = servers.filter((server) => server.scope === "user");
  const sharedServers = servers.filter((server) => server.shared);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetchUserMcpServers();
      setSettings(res.settings);
      setExecutionKind(res.executionKind);
      setServers(res.servers);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleSubmitServer(payload: McpServerInput | McpServerUpdateInput) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      if (formState?.mode === "edit" && formState.server) {
        const { server } = await updateUserMcpServer(formState.server.id, payload);
        setServers((cur) => cur.map((item) => (item.id === server.id ? server : item)));
        setStatus(`已保存「${server.label}」`);
      } else {
        const { server } = await createUserMcpServer(payload as McpServerInput);
        setServers((cur) => [...cur, server]);
        setStatus(`已添加「${server.label}」，可点击「探测连接 & 发现工具」拉取工具列表`);
      }
      setFormState(null);
    } finally {
      setBusy(false);
    }
  }

  async function handleImport(payload: McpImportRequest) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const res = await importUserMcpServers(payload);
      await load();
      setFormState(null);
      const errMsg = res.errors.length
        ? `；${res.errors.length} 项未导入（${res.errors.map((e) => `${e.name}: ${e.error}`).join("；")}）`
        : "";
      const msg = `成功导入 ${res.servers.length} 个个人 MCP 服务器${errMsg}`;
      setStatus(msg);
      onNotice?.(msg, "success");
    } finally {
      setBusy(false);
    }
  }

  async function handleProbe(server: DecoratedMcpServer, options?: { devHostId?: string }) {
    setProbingId(server.id);
    setError("");
    setStatus("");
    try {
      const res = await probeUserMcpServer(server.id, options);
      setServers((cur) => cur.map((item) => (item.id === res.server.id ? res.server : item)));
      setProbeWarnings((cur) => ({ ...cur, [server.id]: res.warnings }));
      const msg = `「${server.label}」连接成功，发现 ${res.tools.length} 个工具`;
      setStatus(msg);
      onNotice?.(msg, "success");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setProbingId(null);
    }
  }

  const quotaReached = settings !== null && personalServers.length >= settings.maxServersPerUser;

  return (
    <div className="mcp-settings-root">
      <div className="settings-section-heading">
        <Blocks size={18} />
        <h3>MCP 服务（外部工具接入与对外服务）</h3>
      </div>
      <p className="settings-description">
        连接外部 <strong>MCP 服务器</strong>让平台内的 Claude / Codex / Antigravity / Pi 对话智能体调用第三方工具，或签发 <strong>个人访问令牌 (PAT)</strong> 让本地 IDE 接入本平台。
      </p>

      <div className="segmented-control mcp-subtabs" role="tablist" aria-label="MCP 配置分区">
        <button
          type="button"
          role="tab"
          aria-selected={section === "outbound"}
          className={section === "outbound" ? "active" : ""}
          onClick={() => setSection("outbound")}
        >
          外部 MCP 服务器（{servers.length}）
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === "inbound"}
          className={section === "inbound" ? "active" : ""}
          onClick={() => setSection("inbound")}
        >
          对外 MCP 服务（PAT 令牌）
        </button>
      </div>

      {section === "inbound" ? (
        <McpTokenManager settings={settings} projects={overview.projects} onNotice={onNotice} />
      ) : (
        <>
          <div className="mcp-quota-bar">
            <span>
              个人服务器：{personalServers.length} / {settings?.maxServersPerUser ?? "—"}
              {" · "}全站共享：{sharedServers.length} 个
              {" · "}单会话工具上限：{settings?.maxToolsPerSession ?? "—"} 个
            </span>
            <div className="custom-api-card-actions">
              <button
                type="button"
                className="button button-secondary button-small"
                disabled={loading || busy || settings?.enabled === false || quotaReached}
                onClick={() => { setFormState({ mode: "import" }); setError(""); setStatus(""); }}
              >
                <FileJson size={13} />粘贴 JSON 导入
              </button>
              <button
                type="button"
                className="button button-primary button-small"
                disabled={loading || busy || settings?.enabled === false || quotaReached}
                onClick={() => { setFormState({ mode: "create" }); setError(""); setStatus(""); }}
              >
                <Plus size={13} />新增服务器
              </button>
            </div>
          </div>

          {settings?.enabled === false && (
            <div className="inline-error" role="alert">管理员当前已全局关闭 MCP 功能。</div>
          )}
          {error && <div className="inline-error" role="alert">{error}</div>}
          {status && <div className="info-note"><Check size={15} /><p>{status}</p></div>}

          {formState && (
            <McpServerForm
              mode={formState.mode}
              scope="user"
              isAdmin={isAdmin}
              settings={settings}
              executionKind={executionKind}
              hosts={overview.hosts}
              initial={formState.mode === "edit" ? formState.server : null}
              busy={busy}
              onSubmitServer={handleSubmitServer}
              onSubmitImport={handleImport}
              onCancel={() => setFormState(null)}
            />
          )}

          {loading ? (
            <div className="loading-state"><LoaderCircle size={20} className="spin" /></div>
          ) : servers.length === 0 ? (
            <div className="settings-empty">
              <Blocks size={28} />
              <strong>尚未配置外部 MCP 服务器</strong>
              <p>点击「新增服务器」或「粘贴 JSON 导入」，即可在项目默认设置或对话底部工具栏中启用外部工具。</p>
            </div>
          ) : (
            <div className="custom-api-list">
              {personalServers.map((server) => (
                <McpServerCard
                  key={server.id}
                  server={server}
                  hosts={overview.hosts}
                  maxToolsPerSession={settings?.maxToolsPerSession}
                  busy={busy}
                  probing={probingId === server.id}
                  disabled={settings?.enabled === false}
                  warnings={probeWarnings[server.id]}
                  onProbe={(target, opts) => void handleProbe(target, opts)}
                  onEdit={(target) => setFormState({ mode: "edit", server: target })}
                  onToggleStatus={(target) => {
                    const nextStatus = target.status === "IDLE" ? "DISABLED" : "IDLE";
                    setBusy(true);
                    void updateUserMcpServer(target.id, { status: nextStatus })
                      .then(({ server: updated }) => {
                        setServers((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
                        setStatus(`已${nextStatus === "IDLE" ? "启用" : "停用"}「${updated.label}」`);
                      })
                      .catch((cause) => setError(errorText(cause)))
                      .finally(() => setBusy(false));
                  }}
                  onDelete={(target) => {
                    if (!window.confirm(`确定删除个人 MCP 服务器「${target.label}」吗？`)) return;
                    setBusy(true);
                    void deleteUserMcpServer(target.id)
                      .then(() => {
                        setServers((cur) => cur.filter((item) => item.id !== target.id));
                        setStatus(`已删除「${target.label}」`);
                      })
                      .catch((cause) => setError(errorText(cause)))
                      .finally(() => setBusy(false));
                  }}
                  onSaveEnabledTools={(target, enabledTools) => {
                    setBusy(true);
                    void updateUserMcpServer(target.id, { enabledTools })
                      .then(({ server: updated }) => {
                        setServers((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
                        setStatus(`已保存「${updated.label}」的工具勾选配置`);
                      })
                      .catch((cause) => setError(errorText(cause)))
                      .finally(() => setBusy(false));
                  }}
                />
              ))}

              {sharedServers.length > 0 && (
                <>
                  <div className="settings-section-heading" style={{ marginTop: personalServers.length ? 10 : 0 }}>
                    <Globe2 size={16} />
                    <h3>全站共享 MCP 服务器（管理员预置）</h3>
                  </div>
                  {sharedServers.map((server) => (
                    <McpServerCard
                      key={server.id}
                      server={server}
                      hosts={overview.hosts}
                      maxToolsPerSession={settings?.maxToolsPerSession}
                      busy={busy}
                      probing={probingId === server.id}
                      disabled={settings?.enabled === false}
                      warnings={probeWarnings[server.id]}
                      onProbe={(target, opts) => void handleProbe(target, opts)}
                    />
                  ))}
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
