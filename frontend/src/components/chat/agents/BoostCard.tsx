import { AlertCircle, CheckCircle2, ExternalLink, Flame, GitMerge, LoaderCircle, RotateCw, ShieldAlert, Square } from "lucide-react";
import type { BoostPhase, BoostRunView } from "../../../orchestration-types";
import "../../../styles/orchestration-modes.css";

const stages: { key: BoostPhase; label: string }[] = [
  { key: "investigating", label: "1. 深度取证" },
  { key: "implementing", label: "2. 隔离实施" },
  { key: "challenging", label: "3. 审查与反证" },
  { key: "finished", label: "4. 结项交付" },
];

const statusLabel: Record<BoostRunView["status"], string> = {
  running: "攻关中",
  completed: "已通过",
  escalated: "待裁决",
  stopped: "已停止",
  error: "失败",
};

const roleLabel: Record<string, string> = {
  explorer: "取证",
  coder: "编码",
  verifier: "验收",
  challenger: "反证",
  checks: "检查",
  system: "系统",
};

interface Props {
  boost: BoostRunView;
  pending: boolean;
  onOpen: (sessionId: string) => void;
  onStop: (boostId: string) => void;
  onResume: (boostId: string) => void;
  onMerge: (coderSessionId: string) => void;
}

export default function BoostCard({ boost, pending, onOpen, onStop, onResume, onMerge }: Props) {
  const phaseIndex = stages.findIndex((stage) => stage.key === boost.phase);
  const canResume = boost.status === "error" || boost.status === "stopped";
  const canMerge = boost.status !== "running" && !!boost.coderSessionId
    && !!boost.coderWorktreeState && ["changes", "resolving"].includes(boost.coderWorktreeState);

  const memberLinks = [
    boost.explorerSessionId ? { label: "取证子对话", id: boost.explorerSessionId } : null,
    boost.coderSessionId ? { label: "编码子对话", id: boost.coderSessionId } : null,
    boost.verifierSessionId ? { label: "验收子对话", id: boost.verifierSessionId } : null,
    boost.challengerSessionId ? { label: "对抗反证子对话", id: boost.challengerSessionId } : null,
  ].filter((item): item is { label: string; id: string } => !!item);

  return (
    <div className="mode-panel" aria-label="Boost 深度攻关">
      <div className="mode-header">
        <div className="mode-title-group">
          <div className="mode-title-row">
            <Flame size={14} aria-hidden="true" />
            <span>/boost 深度攻关</span>
            <span className={`agent-dock-badge ${boost.status === "completed" ? "badge-accent" : boost.status === "running" ? "badge-info" : boost.status === "escalated" ? "badge-warning" : "badge-danger"}`}>
              {statusLabel[boost.status]} · 第 {boost.round}/{boost.maxRounds} 轮
            </span>
          </div>
          <div className="mode-subtitle">{boost.problem}</div>
        </div>
        <div className="mode-actions">
          {canResume && (
            <button
              type="button"
              className="button button-primary button-small"
              disabled={pending}
              onClick={() => onResume(boost.id)}
              title="从当前失败或中断阶段继续，自动复用已完成的取证、编码工作区或单侧审查成果"
            >
              <RotateCw size={12} aria-hidden="true" />断点重试
            </button>
          )}
          {canMerge && boost.coderSessionId && (
            <button
              type="button"
              className={`button ${canResume ? "button-secondary" : "button-primary"} button-small`}
              disabled={pending}
              onClick={() => onMerge(boost.coderSessionId!)}
            >
              <GitMerge size={12} aria-hidden="true" />合并修复分支
            </button>
          )}
          {boost.status === "running" && (
            <button type="button" className="button button-small danger-text" disabled={pending} onClick={() => onStop(boost.id)}>
              <Square size={10} fill="currentColor" aria-hidden="true" />停止攻关
            </button>
          )}
        </div>
      </div>

      <div className="mode-steps" role="list" aria-label="攻关阶段">
        {stages.map((stage, index) => {
          const isCurrent = boost.phase === stage.key && boost.status === "running";
          const isHalted = boost.phase === stage.key && canResume;
          const isDone = index < phaseIndex || (stage.key === "finished" && boost.status === "completed");
          return (
            <div
              key={stage.key}
              role="listitem"
              className={`mode-step${isCurrent ? " is-active" : isHalted ? (boost.status === "error" ? " is-error" : " is-stopped") : isDone ? " is-done" : ""}`}
            >
              {isCurrent ? <LoaderCircle size={12} className="spin" aria-hidden="true" />
                : isHalted ? <AlertCircle size={12} aria-hidden="true" />
                  : isDone ? <CheckCircle2 size={12} aria-hidden="true" />
                    : stage.key === "finished" && boost.status === "escalated" ? <ShieldAlert size={12} aria-hidden="true" /> : null}
              <span>{stage.label}</span>
            </div>
          );
        })}
      </div>

      {boost.detail && (
        <div className={`mode-note${boost.status === "error" ? " is-danger" : boost.status === "escalated" ? " is-warning" : ""}`}>
          {boost.detail}{boost.coderBranch ? ` · 分支：${boost.coderBranch}` : ""}
        </div>
      )}

      {memberLinks.length > 0 && (
        <div className="mode-chips">
          {memberLinks.map((member) => (
            <button key={member.id} type="button" className="mode-chip-button" onClick={() => onOpen(member.id)}>
              <span>{member.label}</span>
              <ExternalLink size={11} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}

      {boost.events.length > 0 && (
        <div className="mode-log" aria-label="阶段记录">
          {boost.events.slice(-8).map((event, index) => (
            <div key={`${event.at}-${index}`} className="mode-log-item">
              <span className="mode-log-role">{roleLabel[event.role ?? "system"] ?? "系统"}</span>
              <span>{event.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
