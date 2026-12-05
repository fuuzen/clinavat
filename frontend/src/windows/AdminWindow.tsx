import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { errorText, post } from "../api";
import { useSiteSettings } from "../site/store";
import type { DevHost, Overview, Project } from "../types";
import type { Notice } from "../components/AppNotices";
import { hostConnectionMessage, type HostConnection } from "../components/hosts/host-connection";
import HostDialog from "../components/hosts/HostDialog";
import ProjectDialog from "../components/projects/ProjectDialog";
import { broadcastWindowEvent, subscribeWindowEvents } from "./channel";
import { closeCurrentWindow, focusMainWindow } from "./launcher";
import {
  buildDetachedWindowUrl,
  isValidAdminTab,
  type AdminTab,
  type AdminWindowTarget,
} from "./types";

const AdminPanel = lazy(() => import("../components/admin/AdminPanel"));

type AdminDialog = { type: "host"; host?: DevHost } | { type: "project"; host?: DevHost } | null;

interface Props {
  target: AdminWindowTarget;
  overview: Overview;
  onRefresh: () => Promise<void>;
  onNotice: (message: string, kind?: Notice["kind"]) => void;
}

export default function AdminWindow({ target, overview, onRefresh, onNotice }: Props) {
  const siteSettings = useSiteSettings();
  const [activeTab, setActiveTab] = useState<AdminTab>(
    isValidAdminTab(target.tab) ? target.tab : "overview",
  );
  const [dialog, setDialog] = useState<AdminDialog>(null);

  useEffect(() => {
    if (isValidAdminTab(target.tab)) {
      setActiveTab(target.tab);
    }
  }, [target.tab]);

  useEffect(() => {
    document.title = `管理面板 — ${siteSettings.name}`;
  }, [siteSettings.name]);

  const handleTabChange = useCallback((nextTab: AdminTab) => {
    setActiveTab(nextTab);
    const nextUrl = buildDetachedWindowUrl({ kind: "admin", tab: nextTab });
    window.history.replaceState(null, "", nextUrl);
  }, []);

  useEffect(() => {
    return subscribeWindowEvents((message) => {
      if (message.type === "admin-tab" && isValidAdminTab(message.tab)) {
        handleTabChange(message.tab);
      }
    });
  }, [handleTabChange]);

  const handleRefreshAndSync = useCallback(async () => {
    await onRefresh();
    broadcastWindowEvent({ type: "overview-changed", reason: "settings" });
  }, [onRefresh]);

  const handleOpenProject = useCallback((project: Project) => {
    broadcastWindowEvent({ type: "open-project", projectId: project.id });
    focusMainWindow();
  }, []);

  const handleNewProject = useCallback(() => {
    if (!overview.hosts.length) setDialog({ type: "host" });
    else setDialog({ type: "project" });
  }, [overview.hosts.length]);

  const handleConnect = useCallback(
    async (host: DevHost) => {
      onNotice(`正在连接 ${host.name}…`, "success");
      try {
        const result = await post<HostConnection>(`/hosts/${host.id}/connect`);
        await onRefresh();
        broadcastWindowEvent({ type: "overview-changed", reason: "hosts" });
        onNotice(hostConnectionMessage(host.name, result), result.pendingApproval ? undefined : "success");
      } catch (cause) {
        onNotice(errorText(cause));
        await onRefresh().catch(() => undefined);
      }
    },
    [onRefresh, onNotice],
  );

  if (overview.user.role !== "admin") {
    return (
      <div className="detached-window-state">
        <ShieldAlert size={24} />
        <strong>仅管理员可访问管理面板</strong>
        <p>当前登录账号没有管理员权限，请在主窗口切换管理员账号后再试。</p>
        <div className="detached-window-state-actions">
          <button type="button" className="button button-secondary" onClick={() => focusMainWindow()}>
            回到主窗口
          </button>
          <button type="button" className="button button-ghost" onClick={() => closeCurrentWindow()}>
            关闭窗口
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <Suspense fallback={<div className="detached-window-state"><span>正在打开管理面板…</span></div>}>
        <AdminPanel
          overview={overview}
          standalone
          tab={activeTab}
          onTabChange={handleTabChange}
          onClose={() => closeCurrentWindow()}
          onFocusMain={() => focusMainWindow()}
          onRefresh={handleRefreshAndSync}
          onSidebar={() => undefined}
          onOpenProject={handleOpenProject}
          onNewProject={handleNewProject}
          onNewHost={() => setDialog({ type: "host" })}
          onEditHost={(host) => setDialog({ type: "host", host })}
          onConnect={handleConnect}
        />
      </Suspense>
      {dialog?.type === "host" && (
        <HostDialog
          key={dialog.host?.id || "new-host"}
          overview={overview}
          initialHost={dialog.host}
          onClose={() => setDialog(null)}
          onCreated={async () => {
            await onRefresh();
            broadcastWindowEvent({ type: "overview-changed", reason: "hosts" });
            if (dialog.host) {
              onNotice(
                dialog.host.kind === "client"
                  ? "客户端设备名称已更新"
                  : "连接配置已更新，测试连接后在项目中恢复同步",
                "success",
              );
            }
          }}
        />
      )}
      {dialog?.type === "project" && (
        <ProjectDialog
          overview={overview}
          initialHost={dialog.host}
          onClose={() => setDialog(null)}
          onCreated={async (created) => {
            onNotice(
              created.sync_status === "CREATING"
                ? `项目「${created.name}」已创建，正在后台进行首次同步`
                : `项目「${created.name}」已创建`,
              "success",
            );
            await onRefresh().catch((cause) => onNotice(errorText(cause)));
            broadcastWindowEvent({ type: "overview-changed", reason: "hosts" });
            handleOpenProject(created);
          }}
        />
      )}
    </>
  );
}
