import { useState, type FormEvent } from "react";
import { FileJson, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { errorText } from "../../api";
import type { DevHost } from "../../types";
import {
  MCP_APPROVAL_LABELS, MCP_TARGET_LABELS, MCP_TRANSPORT_LABELS,
  checkMcpTargetAllowed, normalizeMcpSlugDraft, validateMcpSlugDraft,
  type DecoratedMcpServer, type McpApprovalPolicy, type McpExecutionKind,
  type McpImportRequest, type McpKeyValueEntry, type McpServerInput,
  type McpServerUpdateInput, type McpSettings, type McpTargetKind, type McpTransport,
} from "./types";

interface Props {
  mode: "create" | "edit" | "import";
  scope: "global" | "user";
  isAdmin: boolean;
  settings: McpSettings | null;
  executionKind: McpExecutionKind;
  hosts?: DevHost[];
  initial?: DecoratedMcpServer | null;
  busy: boolean;
  onSubmitServer: (payload: McpServerInput | McpServerUpdateInput) => Promise<void>;
  onSubmitImport: (payload: McpImportRequest) => Promise<void>;
  onCancel: () => void;
}

function pickInitialStdioTarget(settings: McpSettings | null, isAdmin: boolean, executionKind: McpExecutionKind): "client" | "ssh" | "workspace" {
  for (const candidate of ["ssh", "client", "workspace"] as const) {
    if (checkMcpTargetAllowed(candidate, settings, isAdmin, executionKind).allowed) return candidate;
  }
  return "ssh";
}

function toRecordOrUndefined(entries: McpKeyValueEntry[], clear: boolean): Record<string, string> | null | undefined {
  if (clear) return null;
  const pairs = entries.map((item) => [item.key.trim(), item.value] as const).filter(([key]) => Boolean(key));
  return pairs.length > 0 ? Object.fromEntries(pairs) : undefined;
}

export default function McpServerForm({
  mode, scope, isAdmin, settings, executionKind, hosts = [], initial, busy,
  onSubmitServer, onSubmitImport, onCancel,
}: Props) {
  const defaultStdioTarget = pickInitialStdioTarget(settings, isAdmin, executionKind);
  const initialRemoteAllowed = checkMcpTargetAllowed("remote", settings, isAdmin, executionKind).allowed;
  const [label, setLabel] = useState(initial?.label ?? "");
  const [slug, setSlug] = useState(initial?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(Boolean(initial));
  const [transport, setTransport] = useState<McpTransport>(
    initial?.transport ?? (initialRemoteAllowed ? "streamable-http" : "stdio"),
  );
  const [stdioTarget, setStdioTarget] = useState<"client" | "ssh" | "workspace">(
    initial && initial.targetKind !== "remote" ? initial.targetKind : defaultStdioTarget,
  );
  const [devHostId, setDevHostId] = useState(initial?.devHostId ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [argsText, setArgsText] = useState((initial?.args ?? []).join("\n"));
  const [cwd, setCwd] = useState(initial?.cwd ?? "");
  const [approvalPolicy, setApprovalPolicy] = useState<McpApprovalPolicy>(initial?.approvalPolicy ?? "follow-session");
  const [headers, setHeaders] = useState<McpKeyValueEntry[]>([]);
  const [clearHeaders, setClearHeaders] = useState(false);
  const [envVars, setEnvVars] = useState<McpKeyValueEntry[]>([]);
  const [clearEnv, setClearEnv] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [onConflict, setOnConflict] = useState<"rename" | "error">("rename");
  const [localError, setLocalError] = useState("");

  const isStdio = transport === "stdio";
  const targetKind: McpTargetKind = isStdio ? stdioTarget : "remote";
  const targetPerm = checkMcpTargetAllowed(targetKind, settings, isAdmin, executionKind);
  const matchingHosts = scope === "user" && (stdioTarget === "client" || stdioTarget === "ssh")
    ? hosts.filter((host) => host.kind === stdioTarget)
    : [];

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setLocalError("");
    try {
      if (mode === "import") {
        if (!jsonText.trim()) {
          setLocalError('请粘贴包含 {"mcpServers": { ... }} 的 JSON 配置');
          return;
        }
        await onSubmitImport({
          json: jsonText.trim(),
          defaultTargetKind: stdioTarget,
          devHostId: scope === "user" && stdioTarget !== "workspace" ? (devHostId || null) : null,
          onConflict,
        });
        return;
      }
      const slugErr = validateMcpSlugDraft(slug);
      if (slugErr) { setLocalError(slugErr); return; }
      if (!targetPerm.allowed) { setLocalError(targetPerm.reason ?? "当前全局策略不允许此运行位置"); return; }
      const payload: McpServerInput = {
        slug: slug.trim(), label: label.trim(), transport, targetKind, approvalPolicy,
        ...(isStdio
          ? {
              url: null, command: command.trim(),
              args: argsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
              cwd: cwd.trim() || null,
              devHostId: scope === "user" && stdioTarget !== "workspace" ? (devHostId || null) : null,
            }
          : { url: url.trim(), command: null, args: [], cwd: null, devHostId: null }),
      };
      const hdrMap = !isStdio ? toRecordOrUndefined(headers, clearHeaders) : undefined;
      if (hdrMap !== undefined) payload.headers = hdrMap;
      const envMap = isStdio ? toRecordOrUndefined(envVars, clearEnv) : undefined;
      if (envMap !== undefined) payload.env = envMap;
      await onSubmitServer(payload);
    } catch (cause) {
      setLocalError(errorText(cause));
    }
  }

  const renderStdioTargetOptions = () =>
    (["client", "ssh", "workspace"] as const).map((kind) => {
      const perm = checkMcpTargetAllowed(kind, settings, isAdmin, executionKind);
      return <option key={kind} value={kind} disabled={!perm.allowed}>{MCP_TARGET_LABELS[kind]}{!perm.allowed ? "（策略已禁用）" : ""}</option>;
    });

  if (mode === "import") {
    return (
      <form className="slot-create custom-api-form mcp-server-form" onSubmit={(e) => void handleSubmit(e)}>
        <h4><FileJson size={15} />粘贴 JSON 批量导入（{scope === "global" ? "全站共享" : "个人配置"}）</h4>
        <p className="form-hint">
          兼容 Claude Desktop / Cursor / Claude Code 常见的 <code>{`{"mcpServers": { ... }}`}</code> 格式；含 <code>url</code> 的项识别为远程 HTTP/SSE，含 <code>command</code> 的项按下方默认位置导入。
        </p>
        <label>
          MCP JSON 配置
          <textarea
            className="code-input"
            rows={7}
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            placeholder={`{\n  "mcpServers": {\n    "context7": { "url": "https://mcp.context7.com/mcp" },\n    "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp@latest"] }\n  }\n}`}
            required
          />
        </label>
        <div className="form-row">
          <label>
            stdio 条目默认运行位置
            <select value={stdioTarget} onChange={(e) => { setStdioTarget(e.target.value as "client" | "ssh" | "workspace"); setDevHostId(""); }}>
              {renderStdioTargetOptions()}
            </select>
          </label>
          <label>
            标识冲突处理
            <select value={onConflict} onChange={(e) => setOnConflict(e.target.value as "rename" | "error")}>
              <option value="rename">自动重命名（追加 -2、-3）</option>
              <option value="error">跳过并报告冲突错误</option>
            </select>
          </label>
        </div>
        {scope === "user" && stdioTarget !== "workspace" && (
          <label>
            绑定开发机 / 客户端（可选）
            <select value={devHostId} onChange={(e) => setDevHostId(e.target.value)}>
              <option value="">跟随当前项目所属开发机</option>
              {matchingHosts.map((host) => <option key={host.id} value={host.id}>{host.name} ({host.host})</option>)}
            </select>
          </label>
        )}
        {localError && <div className="inline-error" role="alert">{localError}</div>}
        <div className="custom-api-form-actions">
          <button type="submit" className="button button-primary button-small" disabled={busy}>
            {busy && <LoaderCircle size={13} className="spin" />}开始导入
          </button>
          <button type="button" className="button button-ghost button-small" disabled={busy} onClick={onCancel}>取消</button>
        </div>
      </form>
    );
  }

  const secretEntries = isStdio ? envVars : headers;
  const setSecretEntries = isStdio ? setEnvVars : setHeaders;
  const clearSecrets = isStdio ? clearEnv : clearHeaders;
  const setClearSecrets = isStdio ? setClearEnv : setClearHeaders;
  const existingNames = isStdio ? (initial?.envNames ?? []) : (initial?.headerNames ?? []);

  return (
    <form className="slot-create custom-api-form mcp-server-form" onSubmit={(e) => void handleSubmit(e)}>
      <h4>{mode === "edit" ? `编辑 MCP 服务器「${initial?.label}」` : scope === "global" ? "新增全站共享 MCP 服务器" : "新增个人 MCP 服务器"}</h4>
      <div className="form-row">
        <label>
          显示名称
          <input
            value={label}
            onChange={(e) => { setLabel(e.target.value); if (!slugTouched) setSlug(normalizeMcpSlugDraft(e.target.value)); }}
            placeholder="例如：Context7 文档检索 / Playwright"
            maxLength={80}
            required
          />
        </label>
        <label>
          唯一标识 (slug · 工具前缀 <code>mcp__{slug || "slug"}__*</code>)
          <input
            value={slug}
            onChange={(e) => { setSlugTouched(true); setSlug(e.target.value.toLowerCase()); }}
            placeholder="例如：context7"
            maxLength={32}
            required
          />
        </label>
      </div>

      <div className="form-row">
        <label>
          传输协议
          <select value={transport} onChange={(e) => setTransport(e.target.value as McpTransport)}>
            {(Object.entries(MCP_TRANSPORT_LABELS) as [McpTransport, string][]).map(([val, text]) => {
              const allowed = val === "stdio"
                ? (["client", "ssh", "workspace"] as const).some((k) => checkMcpTargetAllowed(k, settings, isAdmin, executionKind).allowed)
                : checkMcpTargetAllowed("remote", settings, isAdmin, executionKind).allowed;
              return <option key={val} value={val} disabled={!allowed}>{text}{!allowed ? "（策略已禁用）" : ""}</option>;
            })}
          </select>
        </label>
        <label>
          运行位置
          {isStdio ? (
            <select value={stdioTarget} onChange={(e) => { setStdioTarget(e.target.value as "client" | "ssh" | "workspace"); setDevHostId(""); }}>
              {renderStdioTargetOptions()}
            </select>
          ) : (
            <input value="远程 HTTP(S) 端点 (remote)" disabled />
          )}
        </label>
      </div>

      {!isStdio ? (
        <label>
          远程服务 URL
          <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" maxLength={2048} required />
        </label>
      ) : (
        <>
          <div className="form-row">
            <label>
              启动命令 (command)
              <input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="例如：npx 或 uvx" maxLength={512} required />
            </label>
            <label>
              工作目录 (cwd，可选)
              <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="留空默认使用项目根目录" maxLength={1024} />
            </label>
          </div>
          <label>
            命令参数 (args，每行一个参数)
            <textarea className="code-input" rows={3} value={argsText} onChange={(e) => setArgsText(e.target.value)} placeholder={"-y\n@playwright/mcp@latest"} />
          </label>
          {stdioTarget !== "workspace" && (
            <label>
              目标开发机 / 客户端
              {scope === "global" ? (
                <input value="跟随各成员当前项目关联的开发机 / 客户端" disabled />
              ) : (
                <select value={devHostId} onChange={(e) => setDevHostId(e.target.value)}>
                  <option value="">跟随当前项目开发机</option>
                  {matchingHosts.map((host) => <option key={host.id} value={host.id}>{host.name} ({host.host})</option>)}
                </select>
              )}
            </label>
          )}
        </>
      )}

      <label>
        工具调用审批策略
        <select value={approvalPolicy} onChange={(e) => setApprovalPolicy(e.target.value as McpApprovalPolicy)}>
          {(Object.entries(MCP_APPROVAL_LABELS) as [McpApprovalPolicy, { label: string; hint: string }][]).map(([val, meta]) => (
            <option key={val} value={val}>{meta.label} — {meta.hint}</option>
          ))}
        </select>
      </label>

      <div className="custom-api-headers-section">
        <div className="custom-api-codex-head">
          <span>{isStdio ? "加密环境变量 (env)" : "加密自定义请求头 (Headers)"}</span>
          <button type="button" className="button button-ghost button-small" disabled={clearSecrets} onClick={() => setSecretEntries([...secretEntries, { key: "", value: "" }])}>
            <Plus size={12} />添加键值
          </button>
        </div>
        {existingNames.length > 0 && (
          <div className="mcp-saved-keys">
            <span>已加密保存键名：{existingNames.map((name) => <code key={name}>{name}</code>)}（留空不覆盖；填入新项将替换保存）</span>
            <label className="checkbox-inline">
              <input type="checkbox" checked={clearSecrets} onChange={(e) => { setClearSecrets(e.target.checked); if (e.target.checked) setSecretEntries([]); }} />
              清空已保存项
            </label>
          </div>
        )}
        {secretEntries.map((entry, idx) => (
          <div key={idx} className="mcp-kv-row">
            <input value={entry.key} placeholder={isStdio ? "API_KEY" : "Authorization"} onChange={(e) => setSecretEntries(secretEntries.map((it, i) => (i === idx ? { ...it, key: e.target.value } : it)))} />
            <input type="password" autoComplete="new-password" value={entry.value} placeholder={isStdio ? "密钥或变量值" : "Bearer ..."} onChange={(e) => setSecretEntries(secretEntries.map((it, i) => (i === idx ? { ...it, value: e.target.value } : it)))} />
            <button type="button" className="icon-button danger-text" onClick={() => setSecretEntries(secretEntries.filter((_, i) => i !== idx))} aria-label="移除此项">
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </div>

      {!targetPerm.allowed && <div className="inline-error" role="alert">{targetPerm.reason}</div>}
      {localError && <div className="inline-error" role="alert">{localError}</div>}

      <div className="custom-api-form-actions">
        <button type="submit" className="button button-primary button-small" disabled={busy || !targetPerm.allowed}>
          {busy && <LoaderCircle size={13} className="spin" />}保存服务器
        </button>
        <button type="button" className="button button-ghost button-small" disabled={busy} onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}
