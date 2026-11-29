import { Clock3, Eye, LoaderCircle, Square, X } from "lucide-react";
import type { RuntimeTask, SessionRuntime } from "../../types";
import { RuntimeTaskIcon, runtimeTaskKindLabel } from "./RuntimeTaskDetail";

interface Props {
  runtime: SessionRuntime;
  stoppingTaskIds?: Set<string>;
  onCancelQueued: (id: string) => void;
  onStopTask: (id: string) => void;
  onInspectTask?: (task: RuntimeTask) => void;
}

/** Messages waiting for the running reply, and background tasks that will continue the conversation when they end. */
export default function RuntimeStrip({ runtime, stoppingTaskIds, onCancelQueued, onStopTask, onInspectTask }: Props) {
  if (!runtime.switching && !runtime.settling && !runtime.queue.length && !runtime.tasks.length) return null;
  return (
    <div className="runtime-strip" aria-label="运行队列">
      {(runtime.switching || runtime.settling) && (
        <div className="runtime-item" role="status">
          <LoaderCircle size={13} className="spin" aria-hidden="true" />
          <span className="runtime-item-text">{runtime.settling ? "正在结束当前执行，待发消息已保留…" : "额度已用尽，正在切换账号…"}</span>
        </div>
      )}
      {runtime.queue.map((item, index) => (
        <div key={item.id} className="runtime-item">
          <Clock3 size={13} aria-hidden="true" />
          <span className="runtime-item-label">排队 {index + 1}</span>
          <span className="runtime-item-text" title={item.content}>
            {item.images ? `[图片 ×${item.images}] ` : ""}{item.content}
          </span>
          <button type="button" onClick={() => onCancelQueued(item.id)} title="取消发送" aria-label={`取消排队消息 ${index + 1}`}>
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
      {runtime.tasks.map((task) => {
        const label = runtimeTaskKindLabel(task.type);
        const stopping = task.status === "stopping" || !!stoppingTaskIds?.has(task.id);
        return (
          <div key={task.id} className={`runtime-item runtime-task-item${stopping ? " is-stopping" : ""}`}>
            <span className="runtime-task-dot" aria-hidden="true" />
            <RuntimeTaskIcon type={task.type} size={13} />
            <span className="runtime-item-label">{label}</span>
            {onInspectTask ? (
              <button
                type="button"
                className="runtime-item-trigger"
                onClick={() => onInspectTask(task)}
                title={`${task.description || task.id} — 点击查看详情`}
              >
                <span className="runtime-item-text">{task.description || task.id}</span>
                {stopping && <span className="runtime-task-state">正在停止…</span>}
              </button>
            ) : (
              <span className="runtime-item-text" title={task.description}>{task.description || task.id}</span>
            )}
            {onInspectTask && (
              <button
                type="button"
                onClick={() => onInspectTask(task)}
                title={`查看${label}详情`}
                aria-label={`查看${label} ${task.description || task.id} 详情`}
              >
                <Eye size={13} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              disabled={stopping || task.canStop === false}
              onClick={() => onStopTask(task.id)}
              title={stopping ? "正在停止…" : `停止${label}`}
              aria-label={`停止${label} ${task.description || task.id}`}
            >
              {stopping ? <LoaderCircle size={12} className="spin" aria-hidden="true" /> : <Square size={11} fill="currentColor" aria-hidden="true" />}
            </button>
          </div>
        );
      })}
    </div>
  );
}
