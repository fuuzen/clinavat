import { useCallback, useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, Check, KeyRound, LoaderCircle, Plus, ShieldOff, X } from "lucide-react";
import { errorText } from "../../api";
import type { Project } from "../../types";
import { CopyButton } from "../Dialogs";
import { createMcpToken, fetchMcpTokens, revokeMcpToken } from "./api";
import {
  MCP_PAT_SCOPE_META,
  buildInboundClientSnippet,
  type McpInboundClientKind,
  type McpPatScope,
  type McpSettings,
  type PublicMcpToken,
} from "./types";

interface Props {
  settings: McpSettings | null;
  projects: Project[];
  onNotice?: (message: string, kind?: "error" | "success") => void;
}

const ALL_SCOPES: McpPatScope[] = ["read", "write", "exec", "agent"];

function tokenStatus(token: PublicMcpToken): { label: string; className: string; active: boolean } {
  if (token.revokedAt) return { label: "已吊销", className: "", active: false };
  if (token.expiresAt && Date.parse(token.expiresAt) <= Date.now()) {
    return { label: "已过期", className: "badge-amber", active: false };
  }
  return { label: "有效", className: "badge-green", active: true };
}

export default function McpTokenManager({ settings, projects, onNotice }: Props) {
  const [tokens, setTokens] = useState<PublicMcpToken[]>([]);
  const [endpointPath, setEndpointPath] = useState("/api/mcp");
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<McpPatScope[]>(["read"]);
  const [restrictProjects, setRestrictProjects] = useState(false);
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [expiresInDays, setExpiresInDays] = useState<string>("90");
  const [createdSecret, setCreatedSecret] = useState<{ token: string; record: PublicMcpToken } | null>(null);
  const [snippetKind, setSnippetKind] = useState<McpInboundClientKind>("claude-code");

  const rootProjects = projects.filter((project) => !project.parent_project_id);
  const endpointUrl = `${typeof window !== "undefined" ? window.location.origin : ""}${endpointPath}`;
  const inboundDisabled = settings !== null && (!settings.enabled || !settings.allowInboundServer);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetchMcpTokens();
      setTokens(res.tokens);
      if (res.endpointPath) setEndpointPath(res.endpointPath);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function toggleScope(scope: McpPatScope) {
    setScopes((cur) => (cur.includes(scope) ? cur.filter((s) => s !== scope) : [...cur, scope]));
  }

  function toggleProject(projectId: string) {
    setSelectedProjects((cur) => (cur.includes(projectId) ? cur.filter((id) => id !== projectId) : [...cur, projectId]));
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    if (!scopes.length) {
      setError("请至少勾选一项权限范围");
      return;
    }
    if (restrictProjects && !selectedProjects.length) {
      setError("限定项目范围时请至少勾选一个项目，或切换为「全部项目」");
      return;
    }
    setCreating(true);
    setError("");
    try {
      const days = expiresInDays === "never" ? null : Number(expiresInDays);
      const res = await createMcpToken({
        name: name.trim(),
        scopes,
        scopeProjects: restrictProjects ? selectedProjects : null,
        expiresInDays: days,
      });
      setCreatedSecret(res);
      setTokens((cur) => [res.record, ...cur]);
      setShowForm(false);
      setName("");
      setScopes(["read"]);
      setRestrictProjects(false);
      setSelectedProjects([]);
      onNotice?.(`已签发访问令牌「${res.record.name}」，请立即复制保存`, "success");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(token: PublicMcpToken) {
    if (!window.confirm(`确定吊销访问令牌「${token.name}」（${token.tokenPrefix}…）吗？吊销后外部客户端将立即失去访问权限。`)) return;
    setRevokingId(token.id);
    setError("");
    try {
      await revokeMcpToken(token.id);
      await load();
      if (createdSecret?.record.id === token.id) setCreatedSecret(null);
      onNotice?.(`已吊销令牌「${token.name}」`, "success");
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setRevokingId(null);
    }
  }

  const snippet = createdSecret ? buildInboundClientSnippet(snippetKind, endpointUrl, createdSecret.token) : null;

  return (
    <div className="mcp-settings-root">
      <div className="mcp-quota-bar">
        <span>Streamable HTTP 接入地址：<code>{endpointUrl}</code></span>
        <div className="custom-api-card-actions">
          <CopyButton value={endpointUrl} label="复制端点地址" />
          <button
            type="button"
            className="button button-primary button-small"
            disabled={inboundDisabled || loading}
            onClick={() => { setShowForm((v) => !v); setError(""); }}
          >
            <Plus size={13} />创建访问令牌
          </button>
        </div>
      </div>

      {inboundDisabled && (
        <div className="inline-error" role="alert">
          管理员当前已关闭对外 MCP 接入服务（<code>/api/mcp</code>），暂无法签发或使用个人访问令牌。
        </div>
      )}
      {error && <div className="inline-error" role="alert">{error}</div>}

      {createdSecret && snippet && (
        <div className="mcp-token-created" role="region" aria-label="新签发的个人访问令牌">
          <div className="custom-api-card-head">
            <div>
              <Check size={15} />
              <strong>令牌「{createdSecret.record.name}」已生成 — 请立即复制，关闭后不再显示明文</strong>
            </div>
            <button type="button" className="icon-button" onClick={() => setCreatedSecret(null)} aria-label="关闭明文提示">
              <X size={15} />
            </button>
          </div>
          <div className="mcp-token-secret-box">
            <code>{createdSecret.token}</code>
            <CopyButton value={createdSecret.token} label="复制明文令牌" />
          </div>

          <div className="mcp-snippet-box">
            <div className="custom-api-card-head">
              <div className="segmented-control">
                {(["claude-code", "cursor", "claude-desktop"] as const).map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    className={snippetKind === kind ? "active" : ""}
                    onClick={() => setSnippetKind(kind)}
                  >
                    {kind === "claude-code" ? "Claude Code" : kind === "cursor" ? "Cursor" : "Claude Desktop"}
                  </button>
                ))}
              </div>
              <CopyButton value={snippet.code} label={`复制 ${snippet.label} 配置`} />
            </div>
            <small className="muted">{snippet.hint}</small>
            <pre>{snippet.code}</pre>
          </div>
        </div>
      )}

      {showForm && !inboundDisabled && (
        <form className="slot-create custom-api-form mcp-server-form" onSubmit={(e) => void handleCreate(e)}>
          <h4>签发新的个人访问令牌 (PAT)</h4>
          <div className="form-row">
            <label>
              令牌名称
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：Cursor 桌面端 / Claude Code"
                maxLength={80}
                required
              />
            </label>
            <label>
              有效期
              <select value={expiresInDays} onChange={(e) => setExpiresInDays(e.target.value)}>
                <option value="7">7 天</option>
                <option value="30">30 天</option>
                <option value="90">90 天（推荐）</option>
                <option value="365">365 天</option>
                <option value="never">永不过期</option>
              </select>
            </label>
          </div>

          <div className="mcp-scope-grid">
            <span className="custom-api-models-title">权限范围（至少勾选一项）</span>
            {ALL_SCOPES.map((scope) => {
              const meta = MCP_PAT_SCOPE_META[scope];
              return (
                <label key={scope} className="mcp-check-item">
                  <input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggleScope(scope)} />
                  <div className="mcp-check-item-body">
                    <span className="mcp-check-item-title">
                      <strong>{meta.label}</strong>
                      {meta.highRisk && <span className="badge badge-amber"><AlertTriangle size={11} />高危权限</span>}
                    </span>
                    <small>{meta.desc}</small>
                  </div>
                </label>
              );
            })}
          </div>

          <div className="mcp-scope-grid">
            <label className="checkbox-inline">
              <input type="checkbox" checked={restrictProjects} onChange={(e) => setRestrictProjects(e.target.checked)} />
              限定特定项目访问范围（不勾选则可访问你名下的全部项目）
            </label>
            {restrictProjects && (
              rootProjects.length === 0 ? (
                <p className="custom-api-models-empty">当前账号下暂无项目。</p>
              ) : (
                <div className="mcp-check-list">
                  {rootProjects.map((project) => (
                    <label key={project.id} className="checkbox-inline">
                      <input
                        type="checkbox"
                        checked={selectedProjects.includes(project.id)}
                        onChange={() => toggleProject(project.id)}
                      />
                      <span>{project.name}</span>
                      <code className="muted">{project.remote_path}</code>
                    </label>
                  ))}
                </div>
              )
            )}
          </div>

          <div className="custom-api-form-actions">
            <button type="submit" className="button button-primary button-small" disabled={creating || !name.trim()}>
              {creating && <LoaderCircle size={13} className="spin" />}生成令牌
            </button>
            <button type="button" className="button button-ghost button-small" disabled={creating} onClick={() => setShowForm(false)}>
              取消
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="loading-state"><LoaderCircle size={20} className="spin" /></div>
      ) : tokens.length === 0 ? (
        <div className="settings-empty">
          <KeyRound size={28} />
          <strong>尚未签发个人访问令牌</strong>
          <p>生成 PAT 令牌后，可在本地 Cursor、Claude Code 或 Claude Desktop 中直接调用本平台的工作区与编排能力。</p>
        </div>
      ) : (
        <div className="custom-api-list">
          {tokens.map((token) => {
            const st = tokenStatus(token);
            const scopedNames = token.scopeProjects
              ? token.scopeProjects.map((id) => projects.find((p) => p.id === id)?.name ?? id).join("、")
              : "全部项目";
            return (
              <div key={token.id} className="settings-detail-card custom-api-card mcp-server-card">
                <div className="custom-api-card-head">
                  <div>
                    <strong>{token.name}</strong>
                    <code className="mcp-slug-chip">{token.tokenPrefix}…</code>
                    <span className={`badge ${st.className}`}>{st.label}</span>
                    {token.scopes.map((scope) => (
                      <span key={scope} className={`badge${scope === "exec" ? " badge-amber" : ""}`}>
                        {scope}
                      </span>
                    ))}
                  </div>
                  {st.active && (
                    <button
                      type="button"
                      className="button button-ghost button-small danger-text"
                      disabled={revokingId === token.id}
                      onClick={() => void handleRevoke(token)}
                    >
                      {revokingId === token.id ? <LoaderCircle size={13} className="spin" /> : <ShieldOff size={13} />}
                      吊销
                    </button>
                  )}
                </div>
                <p className="custom-api-meta">
                  项目范围：{scopedNames}
                  {" · "}创建于 {new Date(token.createdAt).toLocaleDateString("zh-CN")}
                  {" · "}最近使用：{token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleString("zh-CN") : "从未使用"}
                  {" · "}{token.expiresAt ? `过期时间：${new Date(token.expiresAt).toLocaleDateString("zh-CN")}` : "永不过期"}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
