import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Clock3, LoaderCircle, RefreshCw, Square, TerminalSquare, Workflow, X } from "lucide-react";
import { formatTime, parseTimestamp } from "../../api";
import type { RuntimeTask } from "../../types";

export function runtimeTaskKindLabel(type: string): string {
  if (type.includes("agent")) return "子智能体";
  if (type === "daemon") return "守护进程";
  if (type === "command") return "后台命令";
  if (type === "schedule") return "定时任务";
  if (type === "workflow") return "工作流";
  return "后台任务";
}

export function RuntimeTaskIcon({ type, size = 13 }: { type: string; size?: number }) {
  if (type.includes("agent")) return <Bot size={size} aria-hidden="true" />;
  if (type === "schedule") return <Clock3 size={size} aria-hidden="true" />;
  if (type === "workflow") return <Workflow size={size} aria-hidden="true" />;
  return <TerminalSquare size={size} aria-hidden="true" />;
}

function formatDuration(startedAt?: string): string {
  if (!startedAt) return "";
  const elapsedSec = Math.max(0, Math.floor((Date.now() - parseTimestamp(startedAt)) / 1000));
  if (elapsedSec < 60) return `${elapsedSec} 秒`;
  const minutes = Math.floor(elapsedSec / 60);
  const seconds = elapsedSec % 60;
  if (minutes < 60) return `${minutes} 分 ${seconds} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

interface Props {
  task: RuntimeTask;
  stillActive: boolean;
  stopping: boolean;
  onFetchDetail: (id: string, signal?: AbortSignal) => Promise<RuntimeTask | null>;
  onStop: (id: string) => void;
  onClose: () => void;
}

/** Modal displaying live metadata and log output of a background CLI task, with an interrupt button. */
export default function RuntimeTaskDetail({ task, stillActive, stopping, onFetchDetail, onStop, onClose }: Props) {
  const [detail, setDetail] = useState<RuntimeTask>(task);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const outputRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    setDetail((current) => (current.id === task.id ? { ...current, ...task, output: current.output ?? task.output } : task));
  }, [task]);

  const fetchLatest = useCallback(async (signal?: AbortSignal, manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const fresh = await onFetchDetail(task.id, signal);
      if (fresh && !signal?.aborted) setDetail(fresh);
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
        if (manual) setRefreshing(false);
      }
    }
  }, [onFetchDetail, task.id]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void fetchLatest(controller.signal);
    if (!stillActive) return () => controller.abort();
    const timer = window.setInterval(() => {
      void fetchLatest(controller.signal);
    }, 1500);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [fetchLatest, stillActive]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const pre = outputRef.current;
    if (pre) pre.scrollTop = pre.scrollHeight;
  }, [detail.output]);

  const isStopping = stopping || detail.status === "stopping";
  const label = runtimeTaskKindLabel(detail.type);
  const statusBadge = !stillActive ? "已结束" : isStopping ? "正在停止…" : "运行中";
  const statusClass = !stillActive ? "ended" : isStopping ? "stopping" : "running";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide runtime-task-modal" role="dialog" aria-modal="true" aria-label="后台任务详情" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <div className="runtime-task-modal-title">
            <RuntimeTaskIcon type={detail.type} size={18} />
            <div>
              <h2>{detail.description || detail.id}</h2>
              <p className="runtime-task-modal-subtitle">
                <span>{label}</span>
                <span className={`runtime-task-status-badge status-${statusClass}`}>
                  {stillActive && <LoaderCircle size={11} className="spin" aria-hidden="true" />}
                  {statusBadge}
                </span>
                {detail.startedAt && <span>启动于 {formatTime(detail.startedAt)}（已运行 {formatDuration(detail.startedAt)}）</span>}
              </p>
            </div>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        <div className="runtime-task-modal-body">
          <div className="runtime-task-meta">
            <div>
              <span>任务 ID</span>
              <code>{detail.id}</code>
            </div>
            {detail.cwd && (
              <div>
                <span>工作目录</span>
                <code>{detail.cwd}</code>
              </div>
            )}
            {detail.command && (
              <div className="runtime-task-meta-full">
                <span>执行命令</span>
                <pre className="runtime-task-command">{detail.command}</pre>
              </div>
            )}
          </div>

          <div className="runtime-task-output-section">
            <div className="runtime-task-output-head">
              <span>实时输出</span>
              {stillActive && (
                <button
                  type="button"
                  className="button button-small button-ghost"
                  disabled={refreshing}
                  onClick={() => void fetchLatest(undefined, true)}
                >
                  <RefreshCw size={12} className={refreshing ? "spin" : ""} aria-hidden="true" />
                  刷新
                </button>
              )}
            </div>
            <pre ref={outputRef} className="runtime-task-output">
              {loading && !detail.output
                ? "正在读取任务输出…"
                : detail.output || (stillActive ? "暂无标准输出或错误输出，任务仍在后台运行中。" : "任务已结束，无输出记录。")}
            </pre>
          </div>
        </div>

        <div className="modal-actions runtime-task-modal-actions">
          <button type="button" className="button button-ghost" onClick={onClose}>
            关闭
          </button>
          {stillActive && detail.canStop !== false && (
            <button
              type="button"
              className="button button-danger"
              disabled={isStopping}
              onClick={() => onStop(detail.id)}
            >
              {isStopping ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <Square size={12} fill="currentColor" aria-hidden="true" />}
              {isStopping ? "正在停止…" : "停止任务"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
