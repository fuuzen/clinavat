import type { ReactNode } from "react";
import { Check, Flame, Layers, Network, Sparkles, X, type LucideIcon } from "lucide-react";
import SettingsHelp from "../SettingsHelp";
import { workflowModeOrder, workflowModes, type ArmedWorkflow, type WorkflowMode } from "./workflowModes";

const modeIcons: Record<WorkflowMode, LucideIcon> = {
  boost: Flame,
  swarm: Network,
  teamwork: Layers,
};

export function workflowModeIcon(mode?: WorkflowMode | null): LucideIcon {
  return mode ? modeIcons[mode] : Sparkles;
}

export interface WorkflowMenuProps {
  armed: ArmedWorkflow | null;
  planMode: boolean;
  onSelect: (mode: WorkflowMode | null) => void;
  close: () => void;
  headingPrefix?: ReactNode;
}

/** Sub-panel inside ControlHub for arming a one-shot `/boost`, `/swarm`, or `/teamwork` workflow. */
export function WorkflowMenuBody({ armed, planMode, onSelect, close, headingPrefix }: WorkflowMenuProps) {
  return (
    <>
      <div className="settings-menu-heading">
        <span className="settings-menu-title">{headingPrefix}<span>专项工作流</span></span>
        <SettingsHelp menuItem text="仅作用于下一条发送的消息，发完自动恢复普通输入；与直接输入 /boost、/swarm、/teamwork 完全等价。" />
      </div>
      {planMode && (
        <div className="workflow-menu-notice" role="note">当前为 Plan 模式，请先切回 Normal 模式再启动专项工作流。</div>
      )}
      <div className="workflow-menu-list" role="group" aria-label="专项工作流列表">
        {workflowModeOrder.map((mode) => {
          const meta = workflowModes[mode];
          const Icon = modeIcons[mode];
          const checked = armed?.mode === mode;
          return (
            <button
              key={mode}
              type="button"
              className={`settings-menu-item workflow-menu-item${checked ? " is-selected" : ""}`}
              role="menuitemradio"
              aria-checked={checked}
              disabled={planMode}
              tabIndex={-1}
              onClick={() => {
                onSelect(checked ? null : mode);
                close();
              }}
            >
              <span className="workflow-option-symbol" aria-hidden="true">
                <Icon size={15} />
              </span>
              <span className="settings-item-copy">
                <span className="workflow-option-head">
                  <span className="workflow-option-title">{meta.label}</span>
                  <code className="workflow-menu-slash">{meta.slash}</code>
                </span>
                <small className="workflow-option-desc">{meta.description}</small>
              </span>
              <Check size={14} className="settings-item-check" aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {armed && (
        <div className="settings-menu-group">
          <button
            type="button"
            className="settings-menu-item compact workflow-menu-disarm"
            role="menuitem"
            tabIndex={-1}
            onClick={() => {
              onSelect(null);
              close();
            }}
          >
            <X size={14} aria-hidden="true" />
            <span className="settings-item-copy">取消武装（恢复普通对话）</span>
          </button>
        </div>
      )}
    </>
  );
}
