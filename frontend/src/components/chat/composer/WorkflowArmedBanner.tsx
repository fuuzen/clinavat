import { Flame, Layers, Network, X } from "lucide-react";
import { workflowModes, type ArmedWorkflow, type ParsedWorkflowDraft, type WorkflowMode } from "./workflowModes";

const modeIcons: Record<WorkflowMode, typeof Flame> = {
  boost: Flame,
  swarm: Network,
  teamwork: Layers,
};

interface Props {
  armed: ArmedWorkflow | null;
  draftWorkflow: ParsedWorkflowDraft | null;
  onUpdateArmed?: (next: ArmedWorkflow) => void;
  onClearArmed?: () => void;
}

/** Visual banner shown above the composer when a workflow mode is armed via picker or typed via slash command. */
export default function WorkflowArmedBanner({ armed, draftWorkflow, onUpdateArmed, onClearArmed }: Props) {
  const mode = draftWorkflow?.mode ?? armed?.mode;
  if (!mode) return null;
  const meta = workflowModes[mode];
  const Icon = modeIcons[mode];
  const fromSlash = !!draftWorkflow;

  return (
    <div className={`workflow-armed-banner workflow-mode-${mode}`} role="status">
      <div className="workflow-armed-main">
        <Icon size={14} aria-hidden="true" />
        <strong>{meta.label}</strong>
        <span className="workflow-armed-hint">{meta.hint}</span>
      </div>
      <div className="workflow-armed-controls">
        {mode === "boost" && !fromSlash && armed && onUpdateArmed && (
          <div className="workflow-armed-options" role="group" aria-label="最多反证返工轮数">
            <span className="workflow-option-label">返工上限</span>
            {([1, 2, 3] as const).map((rounds) => (
              <button
                key={rounds}
                type="button"
                className={`workflow-round-pill${armed.boostRounds === rounds ? " is-active" : ""}`}
                onClick={() => onUpdateArmed({ ...armed, boostRounds: rounds })}
              >
                {rounds} 轮
              </button>
            ))}
          </div>
        )}
        {mode === "boost" && fromSlash && draftWorkflow?.boostRounds && (
          <span className="workflow-option-tag">最多 {draftWorkflow.boostRounds} 轮</span>
        )}
        {mode === "teamwork" && !fromSlash && armed && onUpdateArmed && (
          <label className="workflow-checkbox">
            <input
              type="checkbox"
              checked={armed.teamworkSkipInterview}
              onChange={(event) => onUpdateArmed({ ...armed, teamworkSkipInterview: event.target.checked })}
            />
            <span>跳过范围访谈</span>
          </label>
        )}
        {mode === "teamwork" && fromSlash && draftWorkflow?.teamworkSkipInterview && (
          <span className="workflow-option-tag">跳过范围访谈</span>
        )}
        {!fromSlash && onClearArmed && (
          <button
            type="button"
            className="icon-button workflow-armed-close"
            onClick={onClearArmed}
            title="取消专项工作流武装"
            aria-label="取消专项工作流武装"
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
