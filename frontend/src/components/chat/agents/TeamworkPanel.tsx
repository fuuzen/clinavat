import { useEffect, useState, type FormEvent } from "react";
import { Check, CheckCircle2, ExternalLink, Layers, LoaderCircle, Pause, Play, RefreshCw, Square } from "lucide-react";
import type { MilestoneStatus, TeamworkRunView, TeamworkStatus } from "../../../orchestration-types";
import "../../../styles/orchestration-modes.css";

const statusLabels: Record<TeamworkStatus, string> = {
  interviewing: "范围访谈",
  planning: "生成规划",
  awaiting_approval: "待审批规划",
  executing: "里程碑推进",
  auditing: "三方审计中",
  paused: "已暂停（可恢复）",
  completed: "已验收完成",
  stopped: "已停止",
  error: "失败",
};

const milestoneStatusLabel: Record<MilestoneStatus, string> = {
  pending: "待执行",
  executing: "实施中",
  auditing: "审计中",
  passed: "已通过",
  failed: "审计未通过",
  skipped: "已跳过",
};

const phaseOrder: { key: string; label: string }[] = [
  { key: "interview", label: "1. 范围访谈" },
  { key: "plan", label: "2. 规格与审批" },
  { key: "execute", label: "3. 里程碑实施" },
  { key: "audit", label: "4. 三方审计交付" },
];

function phaseIndexOf(status: TeamworkStatus): number {
  if (status === "interviewing") return 0;
  if (status === "planning" || status === "awaiting_approval") return 1;
  if (status === "executing") return 2;
  if (status === "auditing" || status === "completed") return 3;
  return 2;
}

interface Props {
  teamwork: TeamworkRunView;
  pending: boolean;
  onOpen: (sessionId: string) => void;
  onSubmitInterview: (runId: string, answers: Record<string, string>) => Promise<boolean>;
  onApprovePlan: (runId: string, input: { action: "approve" | "revise"; feedback?: string }) => Promise<boolean>;
  onPause: (runId: string) => void;
  onResume: (runId: string) => void;
  onStop: (runId: string) => void;
}

export default function TeamworkPanel({
  teamwork, pending, onOpen, onSubmitInterview, onApprovePlan, onPause, onResume, onStop,
}: Props) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [revisionFeedback, setRevisionFeedback] = useState("");
  const [revising, setRevising] = useState(false);

  useEffect(() => {
    const initial: Record<string, string> = {};
    for (const q of teamwork.interviewQuestions) {
      initial[q.id] = teamwork.interviewAnswers[q.id] ?? q.defaultAnswer ?? "";
    }
    setAnswers(initial);
  }, [teamwork.id, teamwork.interviewQuestions, teamwork.interviewAnswers]);

  const activeIndex = phaseIndexOf(teamwork.status);
  const passedCount = teamwork.milestones.filter((item) => item.status === "passed").length;
  const canPause = ["planning", "executing", "auditing"].includes(teamwork.status);
  const canStop = !["completed", "stopped", "error"].includes(teamwork.status);
  const showInterviewForm = teamwork.status === "interviewing" && teamwork.interviewQuestions.length > 0;

  async function handleInterviewSubmit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    await onSubmitInterview(teamwork.id, answers);
  }

  async function handleReviseSubmit(event: FormEvent) {
    event.preventDefault();
    if (!revisionFeedback.trim() || pending) return;
    if (await onApprovePlan(teamwork.id, { action: "revise", feedback: revisionFeedback.trim() })) {
      setRevisionFeedback("");
      setRevising(false);
    }
  }

  return (
    <div className="mode-panel" aria-label="Teamwork 工程团队工作台">
      <div className="mode-header">
        <div className="mode-title-group">
          <div className="mode-title-row">
            <Layers size={14} aria-hidden="true" />
            <span>/teamwork 工程团队</span>
            <span className={`agent-dock-badge ${teamwork.status === "completed" ? "badge-accent" : teamwork.status === "paused" || teamwork.status === "awaiting_approval" || teamwork.status === "interviewing" ? "badge-warning" : teamwork.status === "stopped" || teamwork.status === "error" ? "badge-danger" : "badge-info"}`}>
              {statusLabels[teamwork.status]}
            </span>
            {teamwork.milestones.length > 0 && (
              <span className="agent-dock-badge badge-accent">里程碑 {passedCount}/{teamwork.milestones.length}</span>
            )}
          </div>
          <div className="mode-subtitle">{teamwork.objective}</div>
        </div>
        <div className="mode-actions">
          {teamwork.status === "paused" && (
            <button type="button" className="button button-primary button-small" disabled={pending} onClick={() => onResume(teamwork.id)}>
              <Play size={11} fill="currentColor" aria-hidden="true" />断点继续
            </button>
          )}
          {canPause && (
            <button type="button" className="button button-small" disabled={pending} onClick={() => onPause(teamwork.id)}>
              <Pause size={11} aria-hidden="true" />暂停
            </button>
          )}
          {canStop && (
            <button type="button" className="button button-small danger-text" disabled={pending} onClick={() => onStop(teamwork.id)}>
              <Square size={10} fill="currentColor" aria-hidden="true" />停止
            </button>
          )}
        </div>
      </div>

      <div className="mode-steps" role="list" aria-label="团队阶段">
        {phaseOrder.map((step, index) => {
          const isRunningPhase = ["planning", "executing", "auditing"].includes(teamwork.status)
            || (teamwork.status === "interviewing" && teamwork.interviewQuestions.length === 0);
          const isCurrent = index === activeIndex && teamwork.status !== "completed" && teamwork.status !== "stopped";
          const isDone = index < activeIndex || teamwork.status === "completed";
          return (
            <div key={step.key} role="listitem" className={`mode-step${isCurrent ? " is-active" : isDone ? " is-done" : ""}`}>
              {isCurrent && isRunningPhase ? <LoaderCircle size={12} className="spin" aria-hidden="true" />
                : isDone ? <CheckCircle2 size={12} aria-hidden="true" /> : null}
              <span>{step.label}</span>
            </div>
          );
        })}
      </div>

      {teamwork.detail && (
        <div className={`mode-note${teamwork.status === "error" ? " is-danger" : teamwork.status === "paused" || teamwork.status === "awaiting_approval" ? " is-warning" : ""}`}>
          {teamwork.detail}
        </div>
      )}

      {showInterviewForm && (
        <form className="mode-form" onSubmit={(event) => void handleInterviewSubmit(event)}>
          {teamwork.interviewQuestions.map((question) => (
            <div key={question.id} className="mode-form-field">
              <label htmlFor={`tw-q-${question.id}`}>{question.question}</label>
              {question.hint && <small>{question.hint}</small>}
              <textarea
                id={`tw-q-${question.id}`}
                rows={2}
                disabled={pending}
                value={answers[question.id] ?? ""}
                onChange={(event) => setAnswers((current) => ({ ...current, [question.id]: event.target.value }))}
              />
            </div>
          ))}
          <div className="mode-actions">
            <button type="submit" className="button button-primary button-small" disabled={pending}>
              <Check size={12} aria-hidden="true" />提交访谈并生成规划
            </button>
          </div>
        </form>
      )}

      {teamwork.specMarkdown && (
        <details open={teamwork.status === "awaiting_approval"}>
          <summary style={{ fontSize: "12px", fontWeight: 600, cursor: "pointer", marginBottom: "6px" }}>
            规格说明书（{teamwork.status === "awaiting_approval" ? "待审批" : "已固化"}）
          </summary>
          <div className="mode-spec-preview">{teamwork.specMarkdown}</div>
        </details>
      )}

      {teamwork.status === "awaiting_approval" && (
        <div className="mode-form">
          <div className="mode-actions">
            <button
              type="button"
              className="button button-primary button-small"
              disabled={pending}
              onClick={() => void onApprovePlan(teamwork.id, { action: "approve" })}
            >
              <Check size={12} aria-hidden="true" />批准规格并启动执行
            </button>
            <button type="button" className="button button-small" disabled={pending} onClick={() => setRevising((value) => !value)}>
              <RefreshCw size={11} aria-hidden="true" />要求修订
            </button>
          </div>
          {revising && (
            <form className="mode-input-row" onSubmit={(event) => void handleReviseSubmit(event)}>
              <input
                type="text"
                value={revisionFeedback}
                disabled={pending}
                placeholder="输入对规格书或里程碑拆分的修订要求…"
                onChange={(event) => setRevisionFeedback(event.target.value)}
              />
              <button type="submit" className="button button-primary button-small" disabled={pending || !revisionFeedback.trim()}>
                提交修订
              </button>
            </form>
          )}
        </div>
      )}

      {teamwork.milestones.length > 0 && (
        <div className="mode-milestone-list" aria-label="里程碑清单">
          {teamwork.milestones.map((milestone) => (
            <div key={milestone.id} className={`mode-milestone${teamwork.currentMilestoneSeq === milestone.seq ? " is-active" : ""}`}>
              <div className="mode-milestone-head">
                <span>M{milestone.seq}. {milestone.title}</span>
                <span className="mode-actions">
                  {milestone.coderSessionId && (
                    <button type="button" className="mode-chip-button" onClick={() => onOpen(milestone.coderSessionId!)}>
                      编码子对话<ExternalLink size={10} aria-hidden="true" />
                    </button>
                  )}
                  <span className={`agent-dock-badge ${milestone.status === "passed" ? "badge-accent" : milestone.status === "failed" ? "badge-danger" : milestone.status === "executing" || milestone.status === "auditing" ? "badge-info" : "badge-warning"}`}>
                    {milestoneStatusLabel[milestone.status]}
                  </span>
                </span>
              </div>
              <div className="mode-subtitle">范围：{milestone.scope}</div>
              <div className="mode-subtitle">验收：{milestone.acceptance}</div>
              {milestone.auditReport && (
                <div className="mode-chips" aria-label="三方审计结论">
                  {milestone.auditReport.entries.map((entry) => (
                    <span
                      key={entry.role}
                      className={`agent-dock-badge ${entry.verdict === "PASS" ? "badge-accent" : "badge-danger"}`}
                      title={entry.summary}
                    >
                      {entry.role.toUpperCase()}: {entry.verdict}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
