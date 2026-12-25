import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  Blocks, BookMarked, ChevronDown, ChevronRight, ExternalLink, Folder, FolderSync, GitBranch, Laptop, LogOut,
  MessagesSquare, Monitor, MoreHorizontal, Network, PanelLeftClose, Plus, Search, Server, Settings2, ShieldCheck, Trash2, X, Timer,
} from "lucide-react";
import Brand from "./Brand";
import HostMenu from "./sidebar/HostMenu";
import SessionRow from "./sidebar/SessionRow";
import SessionGroup, { groupSessions } from "./sidebar/SessionGroup";
import SidebarContextMenu from "./sidebar/SidebarContextMenu";
import { resolveSessionBackground, useSidebarActivity } from "./sidebar/useSidebarActivity";
import ClientDeviceCard from "./hosts/ClientDeviceCard";
import {
  clientPlatformLabel,
  isClientDirectProject,
  isClientHost,
  isClientHostOnline,
} from "./hosts/client-device";
import ClientHubSwitch from "./ClientHubSwitch";
import SyncProgressBar from "./projects/SyncProgressBar";
import { hasMultiWindowSupport, useClientShell } from "../client";
import { formatJumpChain, hostJumpHosts } from "../host-types";
import type { DevHost, Overview, Project, Session, SyncProgress } from "../types";
import { openWorkspaceWindow } from "../windows/launcher";

interface Props {
  overview: Overview;
  selectedProject?: Project;
  selectedSession?: Session;
  open: boolean;
  onClose: () => void;
  onCollapseDesktop?: () => void;
  resizing?: boolean;
  onResizeStart?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onResizeReset?: () => void;
  onSelect: (project: Project, session?: Session) => void;
  syncProgress: Record<string, SyncProgress>;
  onNewHost: () => void;
  onEditHost: (host: DevHost) => void;
  onNewProject: (host?: DevHost) => void;
  onConnect: (host: DevHost) => void;
  onRefresh: () => Promise<void>;
  onNotice?: (message: string, kind?: "error" | "success") => void;
  onDelete: (kind: "host" | "project" | "session", id: string, name: string) => void;
  onRename: (session: Session) => void;
  onArchive: (session: Session, archived: boolean) => void;
  /** Starts a discussion among CLIs in the project. */
  onDiscuss: (project: Project) => void;
  /** Opens persistent project memories in a browsable modal. */
  onMemory: (project: Project) => void;
  /** Opens default MCP servers binding modal for a project. */
  onProjectMcp: (project: Project) => void;
  /** Opens the project's background jobs (clinavat-job). */
  onJobs: (project: Project) => void;
  /** Opens worktree initialization setup for a project. */
  onWorktree: (project: Project) => void;
  /** Opens Mutagen mirror sync & exclude rules management for a mirrored project. */
  onSyncManage: (project: Project, host?: DevHost) => void;
  onSettings: () => void;
  adminOpen: boolean;
  onAdmin: () => void;
  onLogout: () => void;
}

export default function Sidebar(props: Props) {
  const { overview, selectedProject, selectedSession } = props;
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState("");
  const menuAnchorRef = useRef<HTMLElement | null>(null);
  const clientShell = useClientShell();
  const multiWindow = hasMultiWindowSupport(clientShell);
  const openSessionLabel = multiWindow ? "在新窗口打开" : "在新标签页打开";
  const openInspectorLabel = multiWindow ? "在新窗口打开工作区" : "在新标签页打开工作区";
  const maintenanceEnabled = !!overview.maintenance?.enabled;
  const maintenanceTip = "系统维护中，当前为只读模式，暂不支持新建对话或变更资源";
  const waiting = new Set(overview.deferredQuestions.map((item) => item.session_id));
  const backgroundActivity = useSidebarActivity(overview);
  const activeSessions = overview.sessions.filter((session) => !session.archived_at);
  const worktreeParents = new Map(
    overview.projects.flatMap((project) => project.parent_project_id ? [[project.id, project.parent_project_id] as const] : []),
  );
  function toggle(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleAnchoredMenu(id: string, target: HTMLElement) {
    if (menu === id) {
      setMenu("");
      return;
    }
    menuAnchorRef.current = target;
    setMenu(id);
  }
  const matches = (value: string) => value.toLowerCase().includes(search.toLowerCase());

  return (
    <>
      <div className={`sidebar-overlay ${props.open ? "visible" : ""}`} onClick={props.onClose} />
      <aside className={`sidebar ${props.open ? "sidebar-open" : ""}`}>
        <div className="sidebar-brand">
          <Brand compact />
          {props.onCollapseDesktop && (
            <button
              className="icon-button desktop-only sidebar-collapse-button"
              onClick={props.onCollapseDesktop}
              title="折叠侧边栏"
              aria-label="折叠侧边栏"
            >
              <PanelLeftClose size={17} />
            </button>
          )}
          <button className="icon-button mobile-only" onClick={props.onClose} aria-label="关闭导航">
            <X size={18} />
          </button>
        </div>
        <div className="sidebar-search">
          <Search size={14} />
          <input
            placeholder="搜索项目与对话…"
            aria-label="搜索项目与对话"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <nav className="workspace-tree" aria-label="开发机、项目和对话">
          <ClientDeviceCard
            hosts={overview.hosts}
            variant="compact"
            readOnly={maintenanceEnabled}
            readOnlyReason={maintenanceTip}
            onRefresh={props.onRefresh}
            onNotice={props.onNotice}
          />
          <div className="host-group host-group-add">
            <div className="host-row host-row-add">
              <button
                className="tree-row host-select host-add-button"
                onClick={props.onNewHost}
                disabled={maintenanceEnabled}
                title={maintenanceEnabled ? maintenanceTip : "添加开发环境"}
                aria-label="添加开发环境"
              >
                <Plus size={15} />
                <span>添加开发环境</span>
              </button>
            </div>
          </div>
          {overview.hosts.length === 0 && (
            <div className="sidebar-empty">
              <Server size={23} />
              <p>你的工作从这里开始</p>
              <span>
                连接一台开发机，
                <br />
                把熟悉的环境带到工作台。
              </span>
              <button
                className="text-button"
                onClick={props.onNewHost}
                disabled={maintenanceEnabled}
                title={maintenanceEnabled ? maintenanceTip : undefined}
              >
                添加开发机 <Plus size={13} />
              </button>
            </div>
          )}
          {overview.hosts.map((host) => {
            const client = isClientHost(host);
            const online = client ? isClientHostOnline(host) : host.status === "CONNECTED";
            const projects = overview.projects.filter(
              (project) => project.dev_host_id === host.id && !project.parent_project_id,
            );
            if (
              search &&
              !matches(host.name) &&
              !projects.some(
                (project) =>
                  matches(project.name) ||
                  activeSessions.some(
                    (session) =>
                      (session.project_id === project.id || worktreeParents.get(session.project_id) === project.id) &&
                      matches(session.title),
                  ),
              )
            )
              return null;
            const hostTitle = host.kind === "local"
              ? "号池机本机 · 管理员专用"
              : client
                ? `${clientPlatformLabel(host.device?.platform)} 客户端 · ${online ? "在线" : "客户端离线，请在桌面客户端确认连接"}`
                : undefined;
            const jumps = client ? [] : hostJumpHosts(host);
            return (
              <div className="host-group" key={host.id}>
                <div className={`host-row${menu === host.id ? " menu-open" : ""}`}>
                  <button className="tree-row host-select" onClick={() => toggle(host.id)}>
                    {collapsed.has(host.id) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    {host.kind === "local" ? <Monitor size={15} /> : client ? <Laptop size={15} /> : <Server size={15} />}
                    <span title={hostTitle}>{host.name}</span>
                    {jumps.length > 0 && (
                      <span className="host-jump-indicator" title={`通过 ${formatJumpChain(jumps, host.username)}`}>
                        <Network size={12} aria-label="通过跳板机连接" />
                      </span>
                    )}
                  </button>
                  <div className="row-menu-anchor">
                    <button
                      className="icon-button hover-action"
                      aria-label={`${host.name} 操作`}
                      aria-expanded={menu === host.id}
                      aria-haspopup="menu"
                      onClick={(event) => toggleAnchoredMenu(host.id, event.currentTarget)}
                    >
                      <MoreHorizontal size={15} />
                    </button>
                    {menu === host.id && (
                      <HostMenu
                        anchorRef={menuAnchorRef}
                        host={host}
                        maintenanceEnabled={maintenanceEnabled}
                        maintenanceTip={maintenanceTip}
                        onEditHost={props.onEditHost}
                        onConnect={props.onConnect}
                        onNewProject={props.onNewProject}
                        onDeleteHost={(target) => props.onDelete("host", target.id, target.name)}
                        onRefresh={props.onRefresh}
                        onNotice={props.onNotice}
                        onClose={() => setMenu("")}
                      />
                    )}
                  </div>
                </div>
                {!collapsed.has(host.id) && (
                  <div className="host-projects">
                    {projects.map((project) => {
                      // A child agent in its own worktree is listed under its master's project.
                      const sessions = activeSessions.filter(
                        (session) => session.project_id === project.id || worktreeParents.get(session.project_id) === project.id,
                      );
                      if (
                        search &&
                        !matches(host.name) &&
                        !matches(project.name) &&
                        !sessions.some((session) => matches(session.title))
                      )
                        return null;
                      const clientDirect = isClientDirectProject(project, host);
                      const usesMirror = project.execution_mode !== "local" && !clientDirect;
                      return (
                        <div key={project.id} className="project-group">
                          <div className={`project-row ${selectedProject?.id === project.id ? "project-current" : ""}${menu === project.id ? " menu-open" : ""}`}>
                            <button
                              className="tree-row"
                              title={
                                maintenanceEnabled
                                  ? "维护中仅可浏览项目与历史对话，暂不支持发起新对话"
                                  : client && !online
                                    ? "客户端离线，请在桌面客户端确认连接"
                                    : clientDirect
                                      ? "本机直执（实时）"
                                      : undefined
                              }
                              onClick={() => {
                                props.onSelect(project);
                                if (collapsed.has(project.id)) toggle(project.id);
                                props.onClose();
                              }}
                            >
                              <span onClick={(event) => { event.stopPropagation(); toggle(project.id); }}>
                                {collapsed.has(project.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                              </span>
                              <Folder size={15} />
                              <span>{project.name}</span>
                            </button>
                            <div className="row-menu-anchor">
                              <button
                                className="icon-button hover-action"
                                aria-label={`${project.name} 操作`}
                                aria-expanded={menu === project.id}
                                aria-haspopup="menu"
                                onClick={(event) => toggleAnchoredMenu(project.id, event.currentTarget)}
                              >
                                <MoreHorizontal size={14} />
                              </button>
                              {menu === project.id && (
                                <SidebarContextMenu anchorRef={menuAnchorRef} onClose={() => setMenu("")}>
                                  <button
                                    role="menuitem"
                                    onClick={() => {
                                      openWorkspaceWindow(
                                        { kind: "inspector", projectId: project.id, projectName: project.name },
                                        { shell: clientShell },
                                      );
                                      setMenu("");
                                    }}
                                  >
                                    <ExternalLink size={14} />
                                    {openInspectorLabel}
                                  </button>
                                  <button
                                    role="menuitem"
                                    disabled={maintenanceEnabled}
                                    title={maintenanceEnabled ? maintenanceTip : undefined}
                                    onClick={() => { props.onDiscuss(project); setMenu(""); }}
                                  >
                                    <MessagesSquare size={14} />
                                    发起讨论
                                  </button>
                                  <button role="menuitem" onClick={() => { props.onMemory(project); setMenu(""); }}>
                                    <BookMarked size={14} />
                                    项目记忆
                                  </button>
                                  {!project.parent_project_id && (
                                    <button
                                      role="menuitem"
                                      disabled={maintenanceEnabled}
                                      title={maintenanceEnabled ? maintenanceTip : "配置该项目下新对话默认启用的 MCP 服务器"}
                                      onClick={() => { props.onProjectMcp(project); setMenu(""); }}
                                    >
                                      <Blocks size={14} />
                                      默认 MCP 服务器
                                    </button>
                                  )}
                                  {!client && (
                                    <button role="menuitem" onClick={() => { props.onJobs(project); setMenu(""); }}>
                                      <Timer size={14} />
                                      后台作业
                                    </button>
                                  )}
                                  {usesMirror && (
                                    <button
                                      role="menuitem"
                                      disabled={maintenanceEnabled || project.sync_status === "CREATING"}
                                      title={maintenanceEnabled ? maintenanceTip : project.sync_status === "CREATING" ? "同步完成后可用" : "查看镜像体积并管理同步排除规则"}
                                      onClick={() => { props.onSyncManage(project, host); setMenu(""); }}
                                    >
                                      <FolderSync size={14} />
                                      镜像同步管理
                                    </button>
                                  )}
                                  {!project.parent_project_id && (
                                    <button
                                      role="menuitem"
                                      disabled={maintenanceEnabled}
                                      title={maintenanceEnabled ? maintenanceTip : "子智能体 worktree 的初始化命令"}
                                      onClick={() => { props.onWorktree(project); setMenu(""); }}
                                    >
                                      <GitBranch size={14} />
                                      Worktree 设置
                                    </button>
                                  )}
                                  <button
                                    role="menuitem"
                                    className="danger-text"
                                    disabled={maintenanceEnabled}
                                    title={maintenanceEnabled ? maintenanceTip : undefined}
                                    onClick={() => {
                                      props.onDelete("project", project.id, project.name);
                                      setMenu("");
                                    }}
                                  >
                                    <Trash2 size={14} />
                                    删除项目
                                  </button>
                                </SidebarContextMenu>
                              )}
                            </div>
                          </div>
                          {project.sync_status === "CREATING" && (
                            <SyncProgressBar compact progress={props.syncProgress[project.id]} />
                          )}
                          {!collapsed.has(project.id) && (
                            <div className="project-sessions">
                              {groupSessions(sessions)
                                .filter(
                                  (entry) =>
                                    !search ||
                                    [entry.session, ...entry.children].some((session) => matches(session.title)) ||
                                    matches(project.name) ||
                                    matches(host.name),
                                )
                                .map((entry) => <SessionGroup key={entry.session.id} entry={entry} selectedId={selectedSession?.id} renderRow={(session, accessory) => (
                                  <SessionRow
                                    key={session.id}
                                    accessory={accessory}
                                    session={session}
                                    selected={selectedSession?.id === session.id}
                                    waiting={waiting.has(session.id) || (session.id === entry.session.id && entry.children.some((child) => waiting.has(child.id)))}
                                    background={resolveSessionBackground(backgroundActivity, session.id, session.id === entry.session.id ? entry.children.map((child) => child.id) : undefined)}
                                    readOnly={maintenanceEnabled}
                                    menuOpen={menu === session.id}
                                    openStandaloneLabel={openSessionLabel}
                                    onToggleMenu={() => setMenu(menu === session.id ? "" : session.id)}
                                    onCloseMenu={() => setMenu("")}
                                    onSelect={() => {
                                      props.onSelect(overview.projects.find((item) => item.id === session.project_id) ?? project, session);
                                      props.onClose();
                                    }}
                                    onOpenStandalone={() => {
                                      openWorkspaceWindow(
                                        { kind: "session", sessionId: session.id, projectId: session.project_id, title: session.title },
                                        { shell: clientShell },
                                      );
                                      setMenu("");
                                    }}
                                    onRename={() => { props.onRename(session); setMenu(""); }}
                                    onArchive={() => { props.onArchive(session, true); setMenu(""); }}
                                    onDelete={() => { props.onDelete("session", session.id, session.title); setMenu(""); }}
                                  />
                                )} />)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {projects.length === 0 && (
                      <button
                        className="tree-row add-project"
                        disabled={maintenanceEnabled}
                        title={maintenanceEnabled ? maintenanceTip : undefined}
                        onClick={() => props.onNewProject(host)}
                      >
                        <Plus size={13} />
                        <span>{host.kind === "local" || client ? "打开第一个项目" : "映射第一个项目"}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          <div className="user-profile">
            <span className="avatar">{overview.user.username.slice(0, 1).toUpperCase()}</span>
            <div>
              <strong>{overview.user.username}</strong>
              <small>{overview.user.role === "admin" ? "管理员" : "个人工作空间"}</small>
            </div>
            <div className="user-profile-actions">
              <button
                className="icon-button"
                onClick={props.onSettings}
                title="工作台设置"
                aria-label="工作台设置"
              >
                <Settings2 size={16} />
              </button>
              {overview.user.role === "admin" && (
                <button
                  className={`icon-button sidebar-admin-entry ${props.adminOpen ? "active" : ""}`}
                  onClick={() => { props.onAdmin(); props.onClose(); }}
                  aria-pressed={props.adminOpen}
                  title={props.adminOpen ? "返回工作台" : "打开管理面板"}
                  aria-label={props.adminOpen ? "返回工作台" : "打开管理面板"}
                >
                  <ShieldCheck size={16} />
                </button>
              )}
              <ClientHubSwitch compact />
              <button className="icon-button" onClick={props.onLogout} title="退出登录" aria-label="退出登录">
                <LogOut size={16} />
              </button>
            </div>
          </div>
        </div>
        {props.onResizeStart && (
          <div
            className={`pane-resizer pane-resizer-sidebar${props.resizing ? " is-active" : ""}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧边栏宽度"
            title="拖动调整侧边栏宽度，双击重置"
            onPointerDown={props.onResizeStart}
            onDoubleClick={props.onResizeReset}
          />
        )}
      </aside>
    </>
  );
}
