import { useCallback, useEffect, useRef, useState } from "react";
import { Blocks, Check, ChevronDown, Globe2, LoaderCircle, Settings2, SlidersHorizontal } from "lucide-react";
import { errorText } from "../../api";
import SettingsHelp from "../chat/SettingsHelp";
import SettingsMenu from "../chat/SettingsMenu";
import {
  fetchProjectMcpDefaults,
  fetchSessionMcpServers,
  fetchUserMcpServers,
  readDraftSessionMcp,
  saveSessionMcpServers,
  subscribeMcpCatalogChanged,
  writeDraftSessionMcp,
} from "./api";
import {
  countServerTools,
  formatServerRuntimeBadge,
  type DecoratedMcpServer,
  type McpSessionMode,
  type McpSettings,
} from "./types";

interface Props {
  projectId: string;
  sessionId?: string;
  disabled?: boolean;
  onNotice: (message: string, kind?: "error" | "success") => void;
  onManage?: () => void;
}

export default function McpSessionPicker({ projectId, sessionId, disabled = false, onNotice, onManage }: Props) {
  const [settings, setSettings] = useState<McpSettings | null>(null);
  const [servers, setServers] = useState<DecoratedMcpServer[]>([]);
  const [projectDefaults, setProjectDefaults] = useState<string[]>([]);
  const [mode, setMode] = useState<McpSessionMode>("inherit");
  const [customIds, setCustomIds] = useState<string[]>([]);
  const [effectiveIds, setEffectiveIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const reqRef = useRef(0);

  const computeLocalEffective = useCallback(
    (candidateIds: string[], catalog: DecoratedMcpServer[]): string[] => {
      const activeById = new Map(catalog.filter((s) => s.status === "IDLE").map((s) => [s.id, s]));
      const bySlug = new Map<string, DecoratedMcpServer>();
      for (const id of candidateIds) {
        const srv = activeById.get(id);
        if (!srv) continue;
        const prev = bySlug.get(srv.slug);
        if (!prev || (prev.shared && !srv.shared)) bySlug.set(srv.slug, srv);
      }
      return [...bySlug.values()].map((s) => s.id);
    },
    [],
  );

  const load = useCallback(async () => {
    const ticket = ++reqRef.current;
    try {
      const [catalog, projRes, sessRes] = await Promise.all([
        fetchUserMcpServers(),
        fetchProjectMcpDefaults(projectId),
        sessionId ? fetchSessionMcpServers(sessionId) : Promise.resolve(null),
      ]);
      if (ticket !== reqRef.current) return;
      setSettings(catalog.settings);
      setServers(catalog.servers);
      setProjectDefaults(projRes.serverIds);
      if (sessRes) {
        setMode(sessRes.mode);
        setCustomIds(sessRes.serverIds);
        setEffectiveIds(sessRes.effectiveServerIds);
      } else {
        const draft = readDraftSessionMcp(projectId);
        if (draft && draft.mode === "custom") {
          setMode("custom");
          setCustomIds(draft.serverIds);
          setEffectiveIds(computeLocalEffective(draft.serverIds, catalog.servers));
        } else {
          setMode("inherit");
          setCustomIds([]);
          setEffectiveIds(computeLocalEffective(projRes.serverIds, catalog.servers));
        }
      }
    } catch {
      /* Non-fatal background fetch; avoids spamming toasts during initial load. */
    }
  }, [computeLocalEffective, projectId, sessionId]);

  useEffect(() => {
    void load();
    return subscribeMcpCatalogChanged(() => {
      void load();
    });
  }, [load]);

  if (settings && !settings.enabled) return null;

  const activeServers = servers.filter((server) => server.status === "IDLE");
  const defaultEffectiveIds = computeLocalEffective(projectDefaults, servers);

  async function applyChange(nextMode: McpSessionMode, nextCustomIds: string[]) {
    if (saving || disabled) return;
    if (!sessionId) {
      writeDraftSessionMcp(projectId, { mode: nextMode, serverIds: nextCustomIds });
      setMode(nextMode);
      setCustomIds(nextCustomIds);
      setEffectiveIds(
        computeLocalEffective(nextMode === "custom" ? nextCustomIds : projectDefaults, servers),
      );
      return;
    }
    setSaving(true);
    try {
      const res = await saveSessionMcpServers(sessionId, {
        mode: nextMode,
        ...(nextMode === "custom" ? { serverIds: nextCustomIds } : {}),
      });
      setMode(res.mode);
      setCustomIds(res.serverIds);
      setEffectiveIds(res.effectiveServerIds);
    } catch (cause) {
      onNotice(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  function toggleServer(serverId: string) {
    const base = mode === "custom" ? customIds : effectiveIds;
    const next = base.includes(serverId) ? base.filter((id) => id !== serverId) : [...base, serverId];
    void applyChange("custom", next);
  }

  const effectiveCount = effectiveIds.length;
  const checkedSet = new Set(mode === "custom" ? customIds : effectiveIds);
  const title = `MCP 服务器：${
    mode === "custom" ? `当前对话自定义（启用 ${effectiveCount} 个）` : `跟随项目默认（启用 ${effectiveCount} 个）`
  }${saving ? "；正在保存" : ""}`;

  return (
    <SettingsMenu
      label="MCP 服务器"
      title={title}
      className={`mcp-session-trigger${effectiveCount > 0 || mode === "custom" ? " is-active" : ""}`}
      width={344}
      disabled={disabled || saving}
      trigger={(
        <>
          {saving ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Blocks size={14} aria-hidden="true" />}
          <span className="settings-trigger-label">MCP</span>
          {effectiveCount > 0 && <span className="mcp-trigger-badge">{effectiveCount}</span>}
          {!saving && <ChevronDown size={12} className="settings-trigger-chevron" aria-hidden="true" />}
        </>
      )}
    >
      {(close) => (
        <>
          <div className="settings-menu-heading">
            <span>对话外部 MCP 服务器</span>
            <SettingsHelp
              menuItem
              text={
                "控制当前对话智能体可调用的外部 MCP 工具集。\n"
                + "「跟随项目默认」自动继承项目侧边栏菜单中绑定的默认服务器；\n"
                + "「当前对话自定义」仅覆盖当前对话，随时勾选立即生效。"
              }
            />
          </div>

          <button
            type="button"
            className="settings-menu-item"
            role="menuitemradio"
            aria-checked={mode === "inherit"}
            tabIndex={-1}
            onClick={() => void applyChange("inherit", [])}
          >
            <Blocks size={15} aria-hidden="true" />
            <span className="settings-item-copy">
              <span className="settings-item-name">跟随项目默认</span>
              <small>项目默认启用 {defaultEffectiveIds.length} 个服务器</small>
            </span>
            <Check size={14} className="settings-item-check" aria-hidden="true" />
          </button>

          <button
            type="button"
            className="settings-menu-item"
            role="menuitemradio"
            aria-checked={mode === "custom"}
            tabIndex={-1}
            onClick={() => {
              if (mode !== "custom") void applyChange("custom", effectiveIds);
            }}
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            <span className="settings-item-copy">
              <span className="settings-item-name">当前对话自定义</span>
              <small>在下方直接勾选或取消本对话需要的 MCP 服务器</small>
            </span>
            <Check size={14} className="settings-item-check" aria-hidden="true" />
          </button>

          <div className="system-prompt-menu-divider" role="separator" />

          {activeServers.length === 0 ? (
            <div className="settings-menu-status">
              暂无已启用的 MCP 服务器，点击下方前往「设置 → MCP 服务」添加或启用。
            </div>
          ) : (
            activeServers.map((server) => {
              const checked = checkedSet.has(server.id);
              const { enabled } = countServerTools(server);
              return (
                <button
                  key={server.id}
                  type="button"
                  className="settings-menu-item"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  tabIndex={-1}
                  onClick={() => toggleServer(server.id)}
                >
                  <span className="settings-item-copy">
                    <span className="settings-item-name">
                      <span>{server.label}</span>
                      {server.shared && <span className="badge"><Globe2 size={9} />共享</span>}
                      <span className="badge">{formatServerRuntimeBadge(server)}</span>
                    </span>
                    <small>
                      <code>{server.slug}</code> · {enabled} 个已启用工具
                    </small>
                  </span>
                  <Check size={14} className="settings-item-check" aria-hidden="true" />
                </button>
              );
            })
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
                <span>管理 MCP 服务器…</span>
              </button>
            </>
          )}
        </>
      )}
    </SettingsMenu>
  );
}
