import { useEffect, useState } from "react";
import { Activity, RefreshCw, Terminal, Workflow } from "lucide-react";
import { api, errorText, post } from "../../../api";
import { useLinkedSession } from "../../../hooks/useSelectedSession";
import type { AgentPanelView, MonitorView, Session } from "../../../types";
import MonitorDetailModal, {
  formatMonitorInterval,
  formatMonitorShortTime,
  monitorProbeModeLabel,
  monitorStatusMeta,
  monitorVerdictMeta,
} from "./MonitorDetailModal";

function pickChildMonitor(monitors: MonitorView[] | undefined, sessionId: string): MonitorView | null {
  if (!monitors?.length) return null;
  const matched = monitors.filter((item) => item.monitorSessionId === sessionId);
  if (!matched.length) return null;
  return matched.find((item) => item.status === "running") ?? matched[0] ?? null;
}

/** Heads a child agent's conversation: who started it, what it may do, and live Hub monitor state if bound to a monitor. */
export default function AgentOrigin({
  session,
  sessions,
  connected = true,
  readOnly,
  onOpen,
  onNotice,
}: {
  session: Session;
  sessions: Session[];
  connected?: boolean;
  readOnly?: boolean;
  onOpen: (master: Session | string) => void;
  onNotice?: (message: string) => void;
}) {
  const { session: master, missing } = useLinkedSession(session.parent_session_id, sessions);
  const [monitor, setMonitor] = useState<MonitorView | null>(null);
  const [pending, setPending] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);

  const parentId = session.parent_session_id;
  useEffect(() => {
    setMonitor(null);
    setDetailOpen(false);
  }, [parentId, session.id]);

  useEffect(() => {
    if (!parentId || missing || !connected) return;
    let disposed = false;
    let live = false;
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; agents?: AgentPanelView }>).detail;
      if (detail.sessionId !== parentId || !detail.agents) return;
      live = true;
      setMonitor(pickChildMonitor(detail.agents.monitors, session.id));
    };
    window.addEventListener("clinavat:agents", receive);
    void api<AgentPanelView>(`/sessions/${parentId}/agents`).then((view) => {
      if (!disposed && !live) setMonitor(pickChildMonitor(view.monitors, session.id));
    }).catch(() => undefined);
    return () => {
      disposed = true;
      window.removeEventListener("clinavat:agents", receive);
    };
  }, [parentId, session.id, missing, connected]);

  if (!parentId && !session.agent_name) return null;

  const effectiveReadOnly = Boolean(readOnly) || !!master?.archived_at;
  const masterLabel = master
    ? `「${master.title}」${master.archived_at ? "（已归档）" : ""}`
    : missing || !parentId
      ? "一个已删除的对话"
      : "主对话";

  const checkNow = async (monitorId: string) => {
    if (!parentId || pending) return;
    setPending(true);
    try {
      const result = await post<{ triggered: boolean; view: AgentPanelView }>(`/sessions/${parentId}/monitors/${monitorId}/check`, {});
      setMonitor(pickChildMonitor(result.view.monitors, session.id));
    } catch (cause) {
      onNotice?.(errorText(cause));
    } finally {
      setPending(false);
    }
  };

  const stopMonitor = async (monitorId: string) => {
    if (!parentId || pending) return;
    setPending(true);
    try {
      const view = await post<AgentPanelView>(`/sessions/${parentId}/monitors/${monitorId}/stop`, {});
      setMonitor(pickChildMonitor(view.monitors, session.id));
    } catch (cause) {
      onNotice?.(errorText(cause));
    } finally {
      setPending(false);
    }
  };

  const monitorState = monitor
    ? (monitor.checking ? { label: "检查中…", tone: "running" } : monitorStatusMeta[monitor.status])
    : null;
  const monitorVerdict = monitor ? monitorVerdictMeta[monitor.lastStatus] : null;
  const nextTime = monitor ? formatMonitorShortTime(monitor.nextCheckAt) : null;
  const lastTime = monitor ? formatMonitorShortTime(monitor.lastCheckedAt) : null;
  const monitorMeta = monitor
    ? [
        formatMonitorInterval(monitor.intervalSeconds),
        `已检 ${monitor.checksRun}/${monitor.maxChecks}`,
        monitor.aiChecksRun > 0 ? `研判 ${monitor.aiChecksRun}` : null,
        lastTime ? `上次 ${lastTime}` : null,
        monitor.status === "running" && nextTime ? `下次 ${nextTime}` : null,
      ].filter(Boolean).join(" · ")
    : "";

  return (
    <div className="agent-origin-stack">
      <div className="fork-origin agent-origin">
        <Workflow size={13} aria-hidden="true" />
        <span>
          子智能体「{session.agent_name}」，{session.agent_access === "read" ? "只读" : session.agent_isolation === "worktree"
            ? "在自己的 Git worktree 和分支中修改，完成后由主智能体或你合并" : "直接修改项目文件"}
          {session.agent_directory ? `，只能修改 ${session.agent_directory} 中的文件` : ""}，
          由{masterLabel}的主智能体派生。它的最终回复会作为汇报交给主智能体；
          你也可以直接在这里与它对话，主智能体发来的消息不代表你的授权。
        </span>
        {parentId && !missing && (
          <button type="button" className="text-button" onClick={() => onOpen(master ?? parentId)}>打开主对话</button>
        )}
      </div>

      {monitor && monitorState && monitorVerdict && (
        <div className={`monitor-origin-card${monitor.status === "running" ? " is-running" : ""}`}>
          <div className="monitor-origin-head">
            <Activity size={13} className="monitor-card-icon" aria-hidden="true" />
            <strong>Hub 后台巡检「{monitor.name}」</strong>
            <span className={`agent-card-state agent-state-${monitorVerdict.tone}`}>{monitorVerdict.label}</span>
            <span className={`agent-card-state agent-state-${monitorState.tone}`}>{monitorState.label}</span>
            <div className="monitor-origin-actions">
              {monitor.status === "running" && !effectiveReadOnly && (
                <button
                  type="button"
                  className="text-button"
                  disabled={pending || monitor.checking}
                  onClick={() => void checkNow(monitor.id)}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  {monitor.checking ? "检查中…" : "立即巡检"}
                </button>
              )}
              <button type="button" className="text-button" onClick={() => setDetailOpen(true)}>
                查看详情
              </button>
            </div>
          </div>
          <div className="monitor-origin-meta">{monitorMeta}</div>
          {monitor.probe && (
            <div className="monitor-origin-probe">
              <Terminal size={12} aria-hidden="true" />
              <span>探针（{monitorProbeModeLabel[monitor.probeMode]}）：<code>{monitor.probe}</code></span>
            </div>
          )}
          {(monitor.lastSummary || monitor.detail) && (
            <div className="monitor-origin-summary">{monitor.lastSummary ?? monitor.detail}</div>
          )}
          {monitor.status === "running" && monitor.probe && monitor.probeMode !== "always" && monitor.aiChecksRun === 0 && (
            <div className="monitor-origin-hint">
              定时调度由 Hub 服务端托管；探针通过时跳过模型研判（零 token 消耗），因此对话区暂无消息，出现异常、变化或完成时会自动唤醒本巡检员。
            </div>
          )}
        </div>
      )}

      {detailOpen && monitor && (
        <MonitorDetailModal
          monitor={monitor}
          pending={pending}
          readOnly={effectiveReadOnly}
          onClose={() => setDetailOpen(false)}
          onCheckNow={monitor.status === "running" && !effectiveReadOnly ? (id) => void checkNow(id) : undefined}
          onStop={monitor.status === "running" && !effectiveReadOnly ? (id) => void stopMonitor(id) : undefined}
        />
      )}
    </div>
  );
}
