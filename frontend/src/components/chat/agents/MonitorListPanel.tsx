import { Activity, ExternalLink, RefreshCw, Square, Terminal } from "lucide-react";
import type { MonitorView } from "../../../types";

const statusLabel: Record<MonitorView["status"], { label: string; tone: string }> = {
  running: { label: "巡检中", tone: "running" },
  completed: { label: "已完成", tone: "done" },
  stopped: { label: "已停止", tone: "idle" },
  error: { label: "出错", tone: "error" },
};

const verdictLabel: Record<MonitorView["lastStatus"], { label: string; tone: string }> = {
  pending: { label: "等待首检", tone: "idle" },
  ok: { label: "正常静默", tone: "done" },
  alert: { label: "已告警", tone: "waiting" },
  done: { label: "目标完成", tone: "done" },
  error: { label: "检查异常", tone: "error" },
};

const probeModeLabel: Record<MonitorView["probeMode"], string> = {
  always: "每次研判",
  on_failure: "失败时研判",
  on_change: "变化时研判",
};

function formatInterval(seconds: number): string {
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

function formatShortTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

interface Props {
  monitors: MonitorView[];
  pending: boolean;
  onOpen: (sessionId: string) => void;
  onCheckNow: (monitorId: string) => void;
  onStop: (monitorId: string) => void;
}

/** Hub-hosted periodic monitors for the current master conversation. */
export default function MonitorListPanel({ monitors, pending, onOpen, onCheckNow, onStop }: Props) {
  return (
    <div className="agent-tray-section">
      <div className="agent-tray-scroll">
        {monitors.length === 0 ? (
          <div className="agent-tray-empty">暂无后台巡检任务</div>
        ) : (
          monitors.map((monitor) => {
            const state = monitor.checking
              ? { label: "检查中…", tone: "running" }
              : statusLabel[monitor.status];
            const verdict = verdictLabel[monitor.lastStatus];
            const nextTime = formatShortTime(monitor.nextCheckAt);
            const lastTime = formatShortTime(monitor.lastCheckedAt);
            const meta = [
              formatInterval(monitor.intervalSeconds),
              `已检 ${monitor.checksRun}/${monitor.maxChecks}`,
              monitor.aiChecksRun > 0 ? `研判 ${monitor.aiChecksRun}` : null,
              monitor.alertCount > 0 ? `告警 ${monitor.alertCount}` : null,
              lastTime ? `上次 ${lastTime}` : null,
              monitor.status === "running" && nextTime ? `下次 ${nextTime}` : null,
            ].filter(Boolean).join(" · ");
            return (
              <div key={monitor.id} className={`agent-card monitor-card${monitor.status !== "running" ? " agent-card-archived" : ""}`}>
                <div className="agent-card-row">
                  <Activity size={13} className="monitor-card-icon" aria-hidden="true" />
                  <strong className="monitor-card-name">{monitor.name}</strong>
                  <span className="agent-card-meta" title={meta}>{meta}</span>
                  <span className={`agent-card-state agent-state-${verdict.tone}`}>{verdict.label}</span>
                  <span className={`agent-card-state agent-state-${state.tone}`}>{state.label}</span>
                  {monitor.monitorSessionId && (
                    <button
                      type="button"
                      className="agent-card-stop"
                      onClick={() => onOpen(monitor.monitorSessionId!)}
                      title={`打开巡检子对话 ${monitor.monitorAgent ?? ""}`}
                      aria-label={`打开巡检子对话 ${monitor.name}`}
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                    </button>
                  )}
                  {monitor.status === "running" && (
                    <>
                      <button
                        type="button"
                        className="agent-card-stop"
                        disabled={pending || monitor.checking}
                        onClick={() => onCheckNow(monitor.id)}
                        title="立即执行一次巡检"
                        aria-label={`立即巡检 ${monitor.name}`}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="agent-card-stop"
                        disabled={pending}
                        onClick={() => onStop(monitor.id)}
                        title={`停止巡检 ${monitor.name}`}
                        aria-label={`停止巡检 ${monitor.name}`}
                      >
                        <Square size={10} fill="currentColor" aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
                {monitor.probe && (
                  <div className="agent-card-branch">
                    <Terminal size={12} aria-hidden="true" />
                    <span className="agent-card-branch-name" title={monitor.probe}>
                      探针（{probeModeLabel[monitor.probeMode]}）：<code>{monitor.probe}</code>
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
    </div>
  );
}
