import { useRef, type ReactNode } from "react";
import { Archive, ExternalLink, MessageCircleQuestion, MoreHorizontal, Pause, Trash2 } from "lucide-react";
import { isActive } from "../../api";
import type { Session } from "../../types";
import SidebarContextMenu from "./SidebarContextMenu";

interface Props {
  session: Session;
  selected: boolean;
  waiting: boolean;
  readOnly?: boolean;
  menuOpen: boolean;
  openStandaloneLabel: string;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onSelect: () => void;
  onOpenStandalone: () => void;
  onRename: () => void;
  onArchive: () => void;
  onDelete: () => void;
  /** Shown beside the title, such as the toggle of a master's child agents. */
  accessory?: ReactNode;
}

export default function SessionRow({
  session,
  selected,
  waiting,
  readOnly,
  menuOpen,
  openStandaloneLabel,
  onToggleMenu,
  onCloseMenu,
  onSelect,
  onOpenStandalone,
  onRename,
  onArchive,
  onDelete,
  accessory,
}: Props) {
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const readOnlyTip = "系统维护中，暂不支持修改对话";
  return (
    <div className={`session-row ${selected ? "selected" : ""}${menuOpen ? " menu-open" : ""}`}>
      <button className="tree-row" onClick={onSelect}>
        {session.status === "paused" ? (
          <Pause size={13} aria-label="已暂停" />
        ) : isActive(session.status) ? (
          <span className="running-dot" />
        ) : waiting ? (
          <MessageCircleQuestion size={13} className="session-waiting" aria-label="有待回答的问题" />
        ) : null}
        <span>{session.agent_name && session.parent_session_id ? <><strong className="session-agent-name">{session.agent_name}</strong> {session.title.replace(`${session.agent_name} · `, "")}</> : session.title}</span>
        {session.orchestration_mode === "super" && !session.parent_session_id && <span className="session-super-badge">Super</span>}
      </button>
      {accessory}
      <div className="row-menu-anchor">
        <button
          ref={menuButtonRef}
          className="icon-button hover-action"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          onClick={onToggleMenu}
          aria-label="对话操作"
        >
          <MoreHorizontal size={13} />
        </button>
        {menuOpen && (
          <SidebarContextMenu anchorRef={menuButtonRef} onClose={onCloseMenu}>
            <button role="menuitem" onClick={onOpenStandalone}>
              <ExternalLink size={14} />
              {openStandaloneLabel}
            </button>
            <button role="menuitem" disabled={readOnly} title={readOnly ? readOnlyTip : undefined} onClick={onRename}>重命名</button>
            <button role="menuitem" disabled={readOnly || isActive(session.status)} title={readOnly ? readOnlyTip : isActive(session.status) ? "请先停止对话再归档" : undefined} onClick={onArchive}>
              <Archive size={14} />
              归档对话
            </button>
            <button role="menuitem" className="danger-text" disabled={readOnly} title={readOnly ? readOnlyTip : undefined} onClick={onDelete}>
              <Trash2 size={14} />
              删除对话
            </button>
          </SidebarContextMenu>
        )}
      </div>
    </div>
  );
}
