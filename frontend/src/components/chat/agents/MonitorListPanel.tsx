import { useEffect, useState, type KeyboardEvent } from "react";
import { Activity, ChevronRight, ExternalLink, RefreshCw, Square, Terminal } from "lucide-react";
import { isMaintenanceMode, onMaintenanceChange } from "../../../api";
import type { MonitorView } from "../../../types";
import MonitorDetailModal, {
  formatMonitorInterval,
  formatMonitorShortTime,
  monitorProbeModeLabel,
  monitorStatusMeta,
  monitorVerdictMeta,
} from "./MonitorDetailModal";

interface Props {
  monitors: MonitorView[];
  pending: boolean;
  readOnly?: boolean;
  onOpen: (sessionId: string) => void;
  onCheckNow: (monitorId: string) => void;
  onStop: (monitorId: string) => void;
}

/** Hub-hosted periodic monitors for the current master conversation. */
export default function MonitorListPanel({ monitors, pending, readOnly, onOpen, onCheckNow, onStop }: Props) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [maintenance, setMaintenance] = useState<boolean>(() => isMaintenanceMode());
  useEffect(() => onMaintenanceChange(setMaintenance), []);
  const isReadOnly = Boolean(readOnly) || maintenance;
  const selected = selectedId ? monitors.find((item) => item.id === selectedId) ?? null : null;

  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>, id: string) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setSelectedId(id);
    }
  };

  return (
    <div className="agent-tray-section">
      <div className="agent-tray-scroll">
        {monitors.length === 0 ? (
          <div className="agent-tray-empty">暂无后台巡检任务</div>
        ) : (
          monitors.map((monitor) => {
            const state = monitor.checking
              ? { label: "检查中…", tone: "running" }
              : monitorStatusMeta[monitor.status];
            const verdict = monitorVerdictMeta[monitor.lastStatus];
            const nextTime = formatMonitorShortTime(monitor.nextCheckAt);
            const lastTime = formatMonitorShortTime(monitor.lastCheckedAt);
            const meta = [
              formatMonitorInterval(monitor.intervalSeconds),
              `已检 ${monitor.checksRun}/${monitor.maxChecks}`,
              monitor.aiChecksRun > 0 ? `研判 ${monitor.aiChecksRun}` : null,
              monitor.alertCount > 0 ? `告警 ${monitor.alertCount}` : null,
              lastTime ? `上次 ${lastTime}` : null,
              monitor.status === "running" && nextTime ? `下次 ${nextTime}` : null,
            ].filter(Boolean).join(" · ");
            return (
              <div
                key={monitor.id}
                role="button"
                tabIndex={0}
                className={`agent-card monitor-card is-clickable${monitor.status !== "running" ? " agent-card-archived" : ""}`}
                onClick={() => setSelectedId(monitor.id)}
                onKeyDown={(event) => handleCardKeyDown(event, monitor.id)}
                aria-label={`查看巡检详情 ${monitor.name}`}
              >
                <div className="agent-card-row monitor-card-head">
                  <Activity size={13} className="monitor-card-icon" aria-hidden="true" />
                  <strong className="monitor-card-name" title={monitor.name}>{monitor.name}</strong>
                  <span className="agent-card-meta" title={meta}>{meta}</span>
                  <span className={`agent-card-state agent-state-${verdict.tone}`}>{verdict.label}</span>
                  <span className={`agent-card-state agent-state-${state.tone}`}>{state.label}</span>
                  <div className="monitor-card-actions">
                    {monitor.monitorSessionId && (
                      <button
                        type="button"
                        className="agent-card-stop"
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpen(monitor.monitorSessionId!);
                        }}
                        title={`打开巡检子对话 ${monitor.monitorAgent ?? ""}`}
                        aria-label={`打开巡检子对话 ${monitor.name}`}
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                      </button>
                    )}
                    {monitor.status === "running" && !isReadOnly && (
                      <>
                        <button
                          type="button"
                          className="agent-card-stop"
                          disabled={pending || monitor.checking}
                          onClick={(event) => {
                            event.stopPropagation();
                            onCheckNow(monitor.id);
                          }}
                          title="立即执行一次巡检"
                          aria-label={`立即巡检 ${monitor.name}`}
                        >
                          <RefreshCw size={12} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="agent-card-stop"
                          disabled={pending}
                          onClick={(event) => {
                            event.stopPropagation();
                            onStop(monitor.id);
                          }}
                          title={`停止巡检 ${monitor.name}`}
                          aria-label={`停止巡检 ${monitor.name}`}
                        >
                          <Square size={10} fill="currentColor" aria-hidden="true" />
                        </button>
                      </>
                    )}
                  </div>
                  <ChevronRight size={13} className="agent-card-chevron" aria-hidden="true" />
                </div>
                {monitor.probe && (
                  <div className="agent-card-branch">
                    <Terminal size={12} aria-hidden="true" />
                    <span className="agent-card-branch-name" title={monitor.probe}>
                      探针（{monitorProbeModeLabel[monitor.probeMode]}）：<code>{monitor.probe}</code>
                    </span>
                  </div>
                )}
                {(monitor.lastSummary || monitor.detail || monitor.goal) && (
                  <div className="monitor-card-summary" title={monitor.lastSummary ?? monitor.detail ?? monitor.goal}>
                    {monitor.lastSummary ?? monitor.detail ?? monitor.goal}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      {selected && (
        <MonitorDetailModal
          monitor={selected}
          pending={pending}
          readOnly={isReadOnly}
          onClose={() => setSelectedId(null)}
          onOpenChild={onOpen}
          onCheckNow={onCheckNow}
          onStop={onStop}
        />
      )}
    </div>
  );
}
