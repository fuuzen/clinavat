import { AlertTriangle, CheckCircle2, Circle, ExternalLink, Eye, LoaderCircle, MinusCircle } from "lucide-react";
import { formatTime } from "../../../api";
import type { WorkItemStatus, WorkItemView } from "../../../types";
import { Modal } from "../../Dialogs";

export const taskStatusLabel: Record<WorkItemStatus, string> = {
  pending: "待处理",
  in_progress: "进行中",
  verifying: "待验收",
  blocked: "受阻",
  completed: "已完成",
  cancelled: "已取消",
};

export function TaskStatusIcon({ status }: { status: WorkItemStatus }) {
  if (status === "completed") return <CheckCircle2 size={13} className="task-icon-done" aria-hidden="true" />;
  if (status === "in_progress") return <LoaderCircle size={13} className="spin task-icon-running" aria-hidden="true" />;
  if (status === "verifying") return <Eye size={13} className="task-icon-verifying" aria-hidden="true" />;
  if (status === "blocked") return <AlertTriangle size={13} className="task-icon-blocked" aria-hidden="true" />;
  if (status === "cancelled") return <MinusCircle size={13} className="task-icon-muted" aria-hidden="true" />;
  return <Circle size={13} className="task-icon-muted" aria-hidden="true" />;
}

interface Props {
  task: WorkItemView;
  archived?: boolean;
  canOpenAssignee: boolean;
  onOpenAssignee: (name: string) => void;
  onClose: () => void;
}

/** Full-detail modal for a task board item so mobile and narrow screens can inspect all fields. */
export default function TaskDetailModal({ task, archived, canOpenAssignee, onOpenAssignee, onClose }: Props) {
  const codeText = archived ? `S${task.stage ?? 1}·${task.code}` : task.code;
  const statusTone =
    task.status === "completed" ? "done"
    : task.status === "in_progress" || task.status === "verifying" ? "running"
    : task.status === "blocked" ? "error"
    : "idle";

  return (
    <Modal
      title={`${codeText} · ${task.title}`}
      subtitle={`阶段 S${task.stage ?? 1}${archived ? " · 已归档" : ""}`}
      onClose={onClose}
    >
      <div className="agent-detail-body">
        <div className="agent-detail-badges">
          <span className={`agent-card-state agent-state-${statusTone}`}>
            <TaskStatusIcon status={task.status} />
            {taskStatusLabel[task.status]}
          </span>
          {task.assignedAgent && (
            canOpenAssignee ? (
              <button
                type="button"
                className="agent-detail-chip agent-detail-chip-action"
                onClick={() => {
                  onOpenAssignee(task.assignedAgent!);
                  onClose();
                }}
              >
                <span>指派 @{task.assignedAgent}</span>
                <ExternalLink size={11} aria-hidden="true" />
              </button>
            ) : (
              <span className="agent-detail-chip">指派 @{task.assignedAgent}</span>
            )
          )}
          {(task.reviewRounds ?? 0) > 0 && (
            <span className="agent-detail-chip">审查 {task.reviewRounds} 轮</span>
          )}
        </div>

        {task.dependsOn.length > 0 && (
          <section className="agent-detail-section">
            <h3>前置依赖</h3>
            <div className="agent-detail-badges">
              {task.dependsOn.map((dep) => (
                <code key={dep} className="task-code">{dep}</code>
              ))}
            </div>
          </section>
        )}

        {task.summary && (
          <section className="agent-detail-section">
            <h3>进展与结论</h3>
            <p className="agent-detail-text">{task.summary}</p>
          </section>
        )}

        {task.description && (
          <section className="agent-detail-section">
            <h3>任务描述</h3>
            <p className="agent-detail-text">{task.description}</p>
          </section>
        )}

        {task.acceptance && (
          <section className="agent-detail-section">
            <h3>验收标准</h3>
            <p className="agent-detail-text">{task.acceptance}</p>
          </section>
        )}

        <div className="agent-detail-meta-list">
          <div><span>最近更新</span><span>{formatTime(task.updatedAt)}</span></div>
          {task.archivedAt && <div><span>归档时间</span><span>{formatTime(task.archivedAt)}</span></div>}
        </div>
      </div>

      <footer className="agent-detail-footer">
        <div className="agent-detail-footer-actions">
          {task.assignedAgent && canOpenAssignee && (
            <button
              type="button"
              className="button button-ghost"
              onClick={() => {
                onOpenAssignee(task.assignedAgent!);
                onClose();
              }}
            >
              <ExternalLink size={13} aria-hidden="true" />
              打开 @{task.assignedAgent}
            </button>
          )}
        </div>
        <button type="button" className="button button-secondary" onClick={onClose}>关闭</button>
      </footer>
    </Modal>
  );
}
