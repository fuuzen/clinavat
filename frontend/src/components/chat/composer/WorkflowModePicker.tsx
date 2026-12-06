import { Check, ChevronDown, Flame, Layers, Network, Sparkles } from "lucide-react";
import SettingsHelp from "../SettingsHelp";
import SettingsMenu from "../SettingsMenu";
import { workflowModeOrder, workflowModes, type ArmedWorkflow, type WorkflowMode } from "./workflowModes";

const modeIcons: Record<WorkflowMode, typeof Flame> = {
  boost: Flame,
  swarm: Network,
  teamwork: Layers,
};

interface Props {
  armed: ArmedWorkflow | null;
  disabled: boolean;
  planMode: boolean;
  onSelect: (mode: WorkflowMode | null) => void;
}

/** Composer toolbar picker for arming a one-shot `/boost`, `/swarm`, or `/teamwork` workflow. */
export default function WorkflowModePicker({ armed, disabled, planMode, onSelect }: Props) {
  const activeMeta = armed ? workflowModes[armed.mode] : null;
  const ActiveIcon = armed ? modeIcons[armed.mode] : Sparkles;

  return (
    <SettingsMenu
      label="专项工作流模式"
      width={256}
      disabled={disabled}
      className={`workflow-mode-trigger${armed ? " workflow-trigger-active" : ""}`}
      title={activeMeta ? `已武装：${activeMeta.label}（发送下一条消息后自动恢复普通输入）` : "选择专项工作流（Boost / Swarm / Teamwork），也可直接输入 /boost /swarm /teamwork"}
      trigger={<>
        <span className="behavior-mode-symbol" aria-hidden="true"><ActiveIcon size={15} /></span>
        <span className="settings-trigger-label">{activeMeta ? activeMeta.shortLabel : "工作流"}</span>
        <ChevronDown size={12} className="settings-trigger-chevron" aria-hidden="true" />
      </>}
    >
      {(close) => (
        <>
          <div className="settings-menu-heading">
            <span className="settings-menu-title"><span>专项工作流</span></span>
            <SettingsHelp menuItem text="仅作用于下一条发送的消息，发完自动恢复普通输入；与输入 /boost、/swarm、/teamwork 完全等价。" />
          </div>
          {planMode && (
            <div className="workflow-menu-notice">当前为 Plan 模式，请先切回 Normal 模式再启动专项工作流。</div>
          )}
          {workflowModeOrder.map((mode) => {
            const meta = workflowModes[mode];
            const Icon = modeIcons[mode];
            const checked = armed?.mode === mode;
            return (
              <div className="settings-menu-entry" key={mode}>
                <button
                  type="button"
                  className="settings-menu-item compact"
                  role="menuitemradio"
                  aria-checked={checked}
                  disabled={planMode}
                  tabIndex={-1}
                  onClick={() => {
                    onSelect(checked ? null : mode);
                    close();
                  }}
                >
                  <span className="settings-item-copy workflow-menu-item-label">
                    <Icon size={13} aria-hidden="true" />
                    <span>{meta.label}</span>
                    <code className="workflow-menu-slash">{meta.slash}</code>
                  </span>
                  <Check size={14} className="settings-item-check" />
                </button>
                <SettingsHelp text={meta.description} />
              </div>
            );
          })}
          {armed && (
            <div className="settings-menu-group">
              <div className="settings-menu-entry">
                <button
                  type="button"
                  className="settings-menu-item compact"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    onSelect(null);
                    close();
                  }}
                >
                  <span className="settings-item-copy">取消武装（恢复普通对话）</span>
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </SettingsMenu>
  );
}
