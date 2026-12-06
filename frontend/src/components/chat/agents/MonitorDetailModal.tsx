import { Activity, ExternalLink, Folder, RefreshCw, Square, Terminal } from "lucide-react";
import { formatTime } from "../../../api";
import type { MonitorView } from "../../../types";
import { CopyButton, Modal } from "../../Dialogs";

export const monitorStatusMeta: Record<MonitorView["status"], { label: string; tone: string }> = {
  running: { label: "巡检中", tone: "running" },
  completed: { label: "已完成", tone: "done" },
  stopped: { label: "已停止", tone: "idle" },
  error: { label: "出错", tone: "error" },
};

export const monitorVerdictMeta: Record<MonitorView["lastStatus"], { label: string; tone: string }> = {
  pending: { label: "等待首检", tone: "idle" },
  ok: { label: "正常静默", tone: "done" },
  alert: { label: "已告警", tone: "waiting" },
  done: { label: "目标完成", tone: "done" },
  error: { label: "检查异常", tone: "error" },
};

export const monitorProbeModeLabel: Record<MonitorView["probeMode"], string> = {
  always: "每次研判",
  on_failure: "失败时研判",
  on_change: "变化时研判",
};

export function formatMonitorInterval(seconds: number): string {
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

export function formatMonitorShortTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

interface Props {
  monitor: MonitorView;
  pending?: boolean;
  readOnly?: boolean;
  onClose: () => void;
  onOpenChild?: (sessionId: string) => void;
  onCheckNow?: (monitorId: string) => void;
  onStop?: (monitorId: string) => void;
}

/** Full-detail modal for a Hub-hosted monitor (especially useful on mobile or for long probe/goal text). */
export default function MonitorDetailModal({ monitor, pending, readOnly, onClose, onOpenChild, onCheckNow, onStop }: Props) {
  const state = monitor.checking ? { label: "检查中…", tone: "running" } : monitorStatusMeta[monitor.status];
  const verdict = monitorVerdictMeta[monitor.lastStatus];
  const canOperate = monitor.status === "running" && !readOnly;

  return (
    <Modal
      title={`巡检详情 · ${monitor.name}`}
      subtitle={`${formatMonitorInterval(monitor.intervalSeconds)} · ${monitor.stopOnAlert ? "告警后自动停止" : "持续巡检（相同告警去重）"}`}
      onClose={onClose}
      wide
    >
      <div className="agent-detail-body">
        <div className="agent-detail-badges">
          <span className={`agent-card-state agent-state-${state.tone}`}>
            <Activity size={11} aria-hidden="true" />
            {state.label}
          </span>
          <span className={`agent-card-state agent-state-${verdict.tone}`}>{verdict.label}</span>
          {monitor.monitorAgent && <span className="agent-detail-chip">巡检员 @{monitor.monitorAgent}</span>}
          {monitor.directory && (
            <span className="agent-detail-chip">
              <Folder size={11} aria-hidden="true" />
              {monitor.directory}
            </span>
          )}
        </div>

        <div className="agent-detail-stats">
          <div className="agent-detail-stat">
            <span>执行次数</span>
            <strong>{monitor.checksRun} / {monitor.maxChecks}</strong>
          </div>
          <div className="agent-detail-stat">
            <span>模型研判</span>
            <strong>{monitor.aiChecksRun} 次</strong>
          </div>
          <div className="agent-detail-stat">
            <span>触发告警</span>
            <strong>{monitor.alertCount} 次</strong>
          </div>
          <div className="agent-detail-stat">
            <span>巡检周期</span>
            <strong>{formatMonitorInterval(monitor.intervalSeconds)}</strong>
          </div>
        </div>

        <div className="agent-detail-meta-list">
          <div><span>创建时间</span><span>{formatTime(monitor.createdAt)}</span></div>
          {monitor.lastCheckedAt && <div><span>上次检查</span><span>{formatTime(monitor.lastCheckedAt)}</span></div>}
          {monitor.status === "running" && monitor.nextCheckAt && (
            <div><span>下次计划检查</span><span>{formatTime(monitor.nextCheckAt)}</span></div>
          )}
          {monitor.finishedAt && <div><span>结束时间</span><span>{formatTime(monitor.finishedAt)}</span></div>}
        </div>

        {(monitor.lastSummary || monitor.detail) && (
          <section className="agent-detail-section">
            <h3>最近巡检结果</h3>
            {monitor.lastSummary && <p className="agent-detail-text">{monitor.lastSummary}</p>}
            {monitor.detail && monitor.detail !== monitor.lastSummary && (
              <p className="agent-detail-text agent-detail-muted">{monitor.detail}</p>
            )}
          </section>
        )}

        {monitor.probe && (
          <section className="agent-detail-section">
            <div className="agent-detail-section-head">
              <h3>
                <Terminal size={13} aria-hidden="true" />
                <span>探针命令（{monitorProbeModeLabel[monitor.probeMode]}）</span>
              </h3>
              <CopyButton value={monitor.probe} label="复制命令" />
            </div>
            <pre className="agent-detail-code">{monitor.probe}</pre>
            {monitor.status === "running" && monitor.probeMode === "on_failure" && monitor.aiChecksRun === 0 && monitor.checksRun > 0 && (
              <p className="agent-detail-hint">
                探针持续返回退出码 0（零模型消耗），因此巡检子对话尚未唤醒；当探针失败或达到最大次数时将自动介入。
              </p>
            )}
          </section>
        )}

        <section className="agent-detail-section">
          <h3>巡检目标与研判标准</h3>
          <p className="agent-detail-text">{monitor.goal}</p>
        </section>
      </div>

      <footer className="agent-detail-footer">
        <div className="agent-detail-footer-actions">
          {monitor.monitorSessionId && onOpenChild && (
            <button
              type="button"
              className="button button-ghost"
              onClick={() => {
                onOpenChild(monitor.monitorSessionId!);
                onClose();
              }}
            >
              <ExternalLink size={13} aria-hidden="true" />
              打开子对话
            </button>
          )}
          {canOperate && onCheckNow && (
            <button
              type="button"
              className="button button-ghost"
              disabled={pending || monitor.checking}
              onClick={() => onCheckNow(monitor.id)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {monitor.checking ? "检查中…" : "立即巡检"}
            </button>
          )}
          {canOperate && onStop && (
            <button
              type="button"
              className="button button-danger"
              disabled={pending}
              onClick={() => onStop(monitor.id)}
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />
              停止巡检
            </button>
          )}
        </div>
        <button type="button" className="button button-secondary" onClick={onClose}>关闭</button>
      </footer>
    </Modal>
  );
}
