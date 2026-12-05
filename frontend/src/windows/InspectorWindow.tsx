import { useEffect, useState } from "react";
import { AlertCircle } from "lucide-react";
import { useSiteSettings } from "../site/store";
import type { Overview } from "../types";
import Inspector, { type InspectorTabRequest } from "../components/Inspector";
import { subscribeWindowEvents } from "./channel";
import { closeCurrentWindow, focusMainWindow } from "./launcher";
import type { InspectorWindowTarget } from "./types";

interface Props {
  target: InspectorWindowTarget;
  overview: Overview;
  onRefresh: () => Promise<void>;
}

export default function InspectorWindow({ target, overview, onRefresh }: Props) {
  const siteSettings = useSiteSettings();
  const [refreshTick, setRefreshTick] = useState(0);
  const [tabRequest, setTabRequest] = useState<InspectorTabRequest>();

  const project = overview.projects.find((item) => item.id === target.projectId);
  const host = overview.hosts.find((item) => item.id === project?.dev_host_id);
  const titleName = project?.name || target.projectName || "工作区";

  useEffect(() => {
    document.title = `工作区 · ${titleName} — ${siteSettings.name}`;
  }, [titleName, siteSettings.name]);

  useEffect(() => {
    return subscribeWindowEvents((message) => {
      if (message.type === "file-saved" && message.projectId === target.projectId) {
        setRefreshTick((value) => value + 1);
      } else if (message.type === "locate-file" && message.projectId === target.projectId) {
        setTabRequest({
          tab: "files",
          path: message.path,
          kind: message.kind,
          line: message.line,
          endLine: message.endLine,
          id: Date.now() + Math.random(),
        });
      } else if (message.type === "overview-changed") {
        void onRefresh().catch(() => undefined);
      }
    });
  }, [target.projectId, onRefresh]);

  if (!project) {
    return (
      <div className="detached-window-state">
        <AlertCircle size={24} />
        <strong>找不到对应项目</strong>
        <p>项目「{target.projectName || target.projectId}」可能已被移除或当前账号无权访问。</p>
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
    <div className="detached-inspector-container">
      <Inspector
        standalone
        initialTab={target.tab}
        tabRequest={tabRequest}
        project={project}
        host={host}
        refresh={refreshTick}
        onClose={() => closeCurrentWindow()}
      />
    </div>
  );
}
