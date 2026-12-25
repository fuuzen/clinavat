import { useCallback, useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, Blocks, Check, FileJson, Globe2, LoaderCircle, Plus, Save } from "lucide-react";
import { errorText } from "../../api";
import type { Overview } from "../../types";
import {
  createAdminMcpServer, deleteAdminMcpServer, fetchAdminMcpServers, fetchAdminMcpSettings,
  importAdminMcpServers, probeAdminMcpServer, saveAdminMcpSettings, updateAdminMcpServer,
} from "./api";
import McpServerCard from "./McpServerCard";
import McpServerForm from "./McpServerForm";
import type {
  DecoratedMcpServer, McpExecutionKind, McpImportRequest,
  McpServerInput, McpServerUpdateInput, McpSettings,
} from "./types";

interface Props {
  overview: Overview;
}

export default function McpAdminSettings({ overview }: Props) {
  const [savedPolicy, setSavedPolicy] = useState<McpSettings | null>(null);
  const [draftPolicy, setDraftPolicy] = useState<McpSettings | null>(null);
  const [executionKind, setExecutionKind] = useState<McpExecutionKind>("process");
  const [servers, setServers] = useState<DecoratedMcpServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [policySaving, setPolicySaving] = useState(false);
  const [serverBusy, setServerBusy] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeWarnings, setProbeWarnings] = useState<Record<string, string[]>>({});
  const [formState, setFormState] = useState<
    { mode: "create" | "import"; server?: null } | { mode: "edit"; server: DecoratedMcpServer } | null
  >(null);
  const [policyError, setPolicyError] = useState("");
  const [policyMessage, setPolicyMessage] = useState("");
  const [serverError, setServerError] = useState("");
  const [serverStatus, setServerStatus] = useState("");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setPolicyError("");
    setServerError("");
    try {
      const [settingsRes, serversRes] = await Promise.all([fetchAdminMcpSettings(), fetchAdminMcpServers()]);
      setSavedPolicy(settingsRes.settings);
      setDraftPolicy(settingsRes.settings);
      setExecutionKind(settingsRes.executionKind);
      setServers(serversRes.servers);
    } catch (cause) {
      setPolicyError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const policyDirty = Boolean(
    savedPolicy && draftPolicy && (
      savedPolicy.enabled !== draftPolicy.enabled
      || savedPolicy.allowUserRemote !== draftPolicy.allowUserRemote
      || savedPolicy.allowUserDeviceStdio !== draftPolicy.allowUserDeviceStdio
      || savedPolicy.allowUserWorkspaceStdio !== draftPolicy.allowUserWorkspaceStdio
      || savedPolicy.allowInboundServer !== draftPolicy.allowInboundServer
      || savedPolicy.maxServersPerUser !== draftPolicy.maxServersPerUser
      || savedPolicy.maxToolsPerSession !== draftPolicy.maxToolsPerSession
    ),
  );

  function patchDraft(patch: Partial<McpSettings>) {
    if (!draftPolicy) return;
    setDraftPolicy({ ...draftPolicy, ...patch });
    setPolicyMessage("");
  }

  async function handleSavePolicy(event: FormEvent) {
    event.preventDefault();
    if (!draftPolicy) return;
    setPolicySaving(true);
    setPolicyError("");
    setPolicyMessage("");
    try {
      const { settings } = await saveAdminMcpSettings(draftPolicy);
      setSavedPolicy(settings);
      setDraftPolicy(settings);
      setPolicyMessage("全局 MCP 策略已保存并即时生效。");
    } catch (cause) {
      setPolicyError(errorText(cause));
    } finally {
      setPolicySaving(false);
    }
  }

  async function handleSubmitServer(payload: McpServerInput | McpServerUpdateInput) {
    setServerBusy(true);
    setServerError("");
    setServerStatus("");
    try {
      if (formState?.mode === "edit" && formState.server) {
        const { server } = await updateAdminMcpServer(formState.server.id, payload);
        setServers((cur) => cur.map((item) => (item.id === server.id ? server : item)));
        setServerStatus(`已更新共享服务器「${server.label}」`);
      } else {
        const { server } = await createAdminMcpServer(payload as McpServerInput);
        setServers((cur) => [...cur, server]);
        setServerStatus(`已创建共享服务器「${server.label}」，建议点击探测连接以拉取工具列表`);
      }
      setFormState(null);
    } finally {
      setServerBusy(false);
    }
  }

  async function handleImport(payload: McpImportRequest) {
    setServerBusy(true);
    setServerError("");
    setServerStatus("");
    try {
      const res = await importAdminMcpServers(payload);
      await loadAll();
      setFormState(null);
      const errNote = res.errors.length
        ? `；${res.errors.length} 项失败（${res.errors.map((e) => `${e.name}: ${e.error}`).join("；")}）`
        : "";
      setServerStatus(`成功导入 ${res.servers.length} 个全站共享 MCP 服务器${errNote}`);
    } finally {
      setServerBusy(false);
    }
  }

  async function handleProbe(server: DecoratedMcpServer, options?: { devHostId?: string }) {
    setProbingId(server.id);
    setServerError("");
    setServerStatus("");
    try {
      const res = await probeAdminMcpServer(server.id, options);
      setServers((cur) => cur.map((item) => (item.id === res.server.id ? res.server : item)));
      setProbeWarnings((cur) => ({ ...cur, [server.id]: res.warnings }));
      setServerStatus(`「${server.label}」探测成功，发现 ${res.tools.length} 个工具`);
    } catch (cause) {
      setServerError(errorText(cause));
    } finally {
      setProbingId(null);
    }
  }

  async function patchSharedServer(server: DecoratedMcpServer, patch: McpServerUpdateInput, msg: string) {
    setServerBusy(true);
    setServerError("");
    try {
      const { server: updated } = await updateAdminMcpServer(server.id, patch);
      setServers((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
      setServerStatus(msg);
    } catch (cause) {
      setServerError(errorText(cause));
    } finally {
      setServerBusy(false);
    }
  }

  return (
    <div className="mcp-admin-root">
      <section className="admin-card admin-site-section" aria-busy={loading || policySaving}>
        <div className="admin-card-heading">
          <div><Blocks size={17} /><h3>双向 MCP 全局安全策略与配额</h3></div>
          <span className="admin-status">运行模式：{executionKind === "vm" ? "LXD 容器隔离 (vm)" : "宿主机进程 (process)"}</span>
        </div>
        <p className="admin-site-description">
          统一管控全站成员可配置的外部 MCP 服务器类型、数量与工具暴露上限，以及是否开放 <code>/api/mcp</code> 供外部 IDE / CLI 通过 PAT 令牌接入。
        </p>

        {loading && !draftPolicy ? (
          <div className="loading-state"><LoaderCircle size={18} className="spin" />正在加载策略…</div>
        ) : draftPolicy && (
          <form className="question-policy-settings" onSubmit={(e) => void handleSavePolicy(e)}>
            <label className="checkbox-inline">
              <input type="checkbox" checked={draftPolicy.enabled} disabled={policySaving} onChange={(e) => patchDraft({ enabled: e.target.checked })} />
              启用全站 MCP 功能（关闭后立即断开所有出站 MCP 连接与入站客户端会话）
            </label>
            <label className="checkbox-inline">
              <input type="checkbox" checked={draftPolicy.allowUserRemote} disabled={policySaving || !draftPolicy.enabled} onChange={(e) => patchDraft({ allowUserRemote: e.target.checked })} />
              允许普通成员添加远程 HTTP / SSE MCP 服务器
            </label>
            <label className="checkbox-inline">
              <input type="checkbox" checked={draftPolicy.allowUserDeviceStdio} disabled={policySaving || !draftPolicy.enabled} onChange={(e) => patchDraft({ allowUserDeviceStdio: e.target.checked })} />
              允许普通成员添加开发机 (SSH) / 桌面客户端本地 stdio MCP 服务器
            </label>
            <label className="checkbox-inline">
              <input type="checkbox" checked={draftPolicy.allowUserWorkspaceStdio} disabled={policySaving || !draftPolicy.enabled} onChange={(e) => patchDraft({ allowUserWorkspaceStdio: e.target.checked })} />
              允许普通成员使用工作区本机 (workspace) stdio MCP 服务器
            </label>

            {executionKind === "process" && (
              <div className="mcp-warning-banner" role="alert">
                <AlertTriangle size={16} />
                <div>
                  <p>
                    <strong>宿主机同用户安全风险提示（executionKind = process）：</strong>
                    当前后端未启用 LXD 容器隔离。开启「允许普通成员使用工作区本机 stdio」后，成员填写的本地启动命令将以 Hub 宿主机同一系统用户身份执行，可访问宿主机同用户资源。多租户部署请保持关闭（仅允许 SSH 开发机 / 客户端 / 远程 URL），或切换至 <code>vm</code> 隔离模式。
                  </p>
                </div>
              </div>
            )}

            <label className="checkbox-inline">
              <input type="checkbox" checked={draftPolicy.allowInboundServer} disabled={policySaving || !draftPolicy.enabled} onChange={(e) => patchDraft({ allowInboundServer: e.target.checked })} />
              开放 <code>/api/mcp</code> 外部客户端接入端点（允许成员签发个人访问令牌 PAT）
            </label>

            <div className="form-row">
              <label>
                每用户最大个人 MCP 服务器数 (1–200)
                <input
                  type="number" min={1} max={200} value={draftPolicy.maxServersPerUser} disabled={policySaving}
                  onChange={(e) => patchDraft({ maxServersPerUser: Math.max(1, Math.min(200, Number(e.target.value) || 1)) })}
                />
              </label>
              <label>
                单会话最大暴露工具总数上限 (1–500)
                <input
                  type="number" min={1} max={500} value={draftPolicy.maxToolsPerSession} disabled={policySaving}
                  onChange={(e) => patchDraft({ maxToolsPerSession: Math.max(1, Math.min(500, Number(e.target.value) || 1)) })}
                />
              </label>
            </div>

            <div className="question-policy-settings-actions">
              <span>{draftPolicy.enabled ? "保存后对所有在线对话与接入端点即时生效" : "已全局关闭 MCP"}</span>
              <button type="submit" className="button button-primary button-small" disabled={policySaving || !policyDirty}>
                {policySaving ? <LoaderCircle size={14} className="spin" /> : <Save size={14} />}保存策略
              </button>
            </div>
          </form>
        )}
        {policyError && <p className="admin-site-access-error" role="alert">{policyError}</p>}
        {policyMessage && <p className="admin-site-access-status" role="status"><Check size={13} />{policyMessage}</p>}
      </section>

      <section className="admin-card admin-site-section">
        <div className="admin-card-heading">
          <div><Globe2 size={17} /><h3>全站共享 MCP 服务器</h3></div>
          <div className="mcp-header-actions">
            <button type="button" className="button button-secondary button-small" disabled={serverBusy} onClick={() => setFormState({ mode: "import" })}>
              <FileJson size={14} />粘贴 JSON 导入
            </button>
            <button type="button" className="button button-primary button-small" disabled={serverBusy} onClick={() => setFormState({ mode: "create" })}>
              <Plus size={14} />新增共享服务器
            </button>
          </div>
        </div>
        <p className="admin-site-description">
          全站共享服务器对所有团队成员可见，成员可在各自项目默认绑定或单次对话中勾选启用，但无法查看或导出管理员配置的加密请求头与环境变量。
        </p>

        {serverError && <div className="inline-error" role="alert">{serverError}</div>}
        {serverStatus && <div className="success-note"><Check size={14} /><span>{serverStatus}</span></div>}

        {formState && (
          <McpServerForm
            mode={formState.mode} scope="global" isAdmin settings={savedPolicy} executionKind={executionKind}
            hosts={overview.hosts} initial={formState.mode === "edit" ? formState.server : null} busy={serverBusy}
            onSubmitServer={handleSubmitServer} onSubmitImport={handleImport} onCancel={() => setFormState(null)}
          />
        )}

        {loading ? (
          <div className="loading-state"><LoaderCircle size={18} className="spin" /></div>
        ) : servers.length === 0 ? (
          <div className="settings-empty">
            <Globe2 size={26} />
            <strong>暂无全站共享 MCP 服务器</strong>
            <p>可添加团队通用的文档检索（如 Context7）、内部知识库或代码规范检索 MCP 服务。</p>
          </div>
        ) : (
          <div className="custom-api-list">
            {servers.map((server) => (
              <McpServerCard
                key={server.id} server={server} hosts={overview.hosts} maxToolsPerSession={savedPolicy?.maxToolsPerSession}
                busy={serverBusy} probing={probingId === server.id} disabled={savedPolicy?.enabled === false}
                warnings={probeWarnings[server.id]}
                onProbe={(target, opts) => void handleProbe(target, opts)}
                onEdit={(target) => setFormState({ mode: "edit", server: target })}
                onToggleStatus={(target) => {
                  const next = target.status === "IDLE" ? "DISABLED" : "IDLE";
                  void patchSharedServer(target, { status: next }, `已${next === "IDLE" ? "启用" : "停用"}「${target.label}」`);
                }}
                onDelete={(target) => {
                  if (!window.confirm(`确定删除全站共享 MCP 服务器「${target.label}」吗？`)) return;
                  setServerBusy(true);
                  void deleteAdminMcpServer(target.id)
                    .then(() => { setServers((cur) => cur.filter((item) => item.id !== target.id)); setServerStatus(`已删除「${target.label}」`); })
                    .catch((cause) => setServerError(errorText(cause)))
                    .finally(() => setServerBusy(false));
                }}
                onSaveEnabledTools={(target, enabledTools) =>
                  void patchSharedServer(target, { enabledTools }, `已更新「${target.label}」启用工具子集`)
                }
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
