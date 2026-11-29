import { useLayoutEffect, useRef, useState } from "react";
import { FolderOpen, Menu, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { isActive } from "../../api";
import type { Overview, Project, Session } from "../../types";
import ProjectPathSettings from "./ProjectPathSettings";

interface Props {
  overview: Overview;
  project?: Project;
  session?: Session;
  active: boolean;
  standalone?: boolean;
  sidebarCollapsed?: boolean;
  inspectorOpen: boolean;
  streamConnected: boolean;
  onSidebar: () => void;
  onExpandSidebar?: () => void;
  onInspector: () => void;
  onProjectRefresh: () => Promise<void>;
  onNotice?: (message: string, kind?: "error" | "success") => void;
}

function FadingName({ children, className }: { children: string; className: string }) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const measure = () => setOverflowing(text.scrollWidth > text.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [children]);

  return (
    <span ref={textRef} className={`fading-name ${className}`} data-overflow={overflowing} title={children}>
      {children}
    </span>
  );
}

export default function WorkspaceHeader(props: Props) {
  const { overview, project, session } = props;
  const host = overview.hosts.find((item) => item.id === project?.dev_host_id);

  return (
    <header className="workspace-header">
      {!props.standalone && (
        <>
          <button className="icon-button mobile-only" onClick={props.onSidebar} aria-label="打开导航" title="打开导航">
            <Menu size={18} aria-hidden="true" />
          </button>
          {props.sidebarCollapsed && props.onExpandSidebar && (
            <button
              className="icon-button desktop-only"
              onClick={props.onExpandSidebar}
              aria-label="展开侧边栏"
              title="展开侧边栏"
            >
              <PanelLeftOpen size={17} aria-hidden="true" />
            </button>
          )}
        </>
      )}
      <div className="workspace-context">
        <div className="breadcrumb">
          <span className="breadcrumb-project">
            <FolderOpen size={15} aria-hidden="true" />
            <FadingName className="breadcrumb-project-name">{project?.name || "工作台"}</FadingName>
          </span>
          {session && (
            <>
              <span className="breadcrumb-divider" aria-hidden="true">/</span>
              <strong title={session.title}>{session.title}</strong>
            </>
          )}
        </div>
      </div>
      <div className="header-actions">
        {project && (
          <ProjectPathSettings
            project={project}
            host={host}
            active={overview.sessions.some((item) => item.project_id === project.id && isActive(item.status)) || props.active}
            onRefresh={props.onProjectRefresh}
            onNotice={props.onNotice}
          />
        )}
        <button
          className={`icon-button ${props.inspectorOpen ? "is-active" : ""}`}
          onClick={props.onInspector}
          aria-label={props.inspectorOpen ? "关闭工作区检查器" : "打开工作区检查器"}
          title="工作区检查器"
        >
          {props.inspectorOpen ? <PanelRightClose size={17} aria-hidden="true" /> : <PanelRightOpen size={17} aria-hidden="true" />}
        </button>
      </div>
    </header>
  );
}
