import type { ReactNode } from "react";
import { Check, ChevronDown, ClipboardList, Code2, FolderTree, LoaderCircle, RotateCw, UserRound, Workflow } from "lucide-react";
import type { AgentBehavior, AgentProfile, OrchestrationMode, RolePreset, Session, SuperReadMode } from "../../../types";
import { api } from "../../../api";
import SettingsHelp from "../SettingsHelp";
import SettingsMenu from "../SettingsMenu";
import { engineProfiles, type AgentEngine } from "../../../engines";

export const rolePresets: { value: RolePreset; label: string; description: string }[] = [
  { value: "default", label: "默认助手", description: "按任务需要分析、实现和验证。" },
  { value: "reviewer", label: "代码审阅", description: "优先检查缺陷、回归风险和验证缺口。" },
  { value: "architect", label: "架构设计", description: "优先梳理约束、设计方案和实现步骤。" },
];

const orchestrationOptions: { value: OrchestrationMode; label: string; description: string }[] = [
  { value: "off", label: "关闭", description: "普通对话，不派生子智能体。" },
  { value: "hybrid", label: "Hybrid 协作编排", description: "主智能体可直接读写与执行，也可派生子智能体协作。" },
  { value: "super", label: "Super Agent", description: "只读统筹模式：保留只读查验，所有代码修改与命令执行均委派子智能体实施。" },
];

const superReadOptions: { value: SuperReadMode; label: string; short: string; description: string }[] = [
  { value: "overview", label: "目录与文档（默认）", short: "目录与文档", description: "仅可查看限深目录树、文档与根包清单，源码细节交由子智能体" },
  { value: "off", label: "关闭自主读取", short: "关闭自主读取", description: "仅依据看板、记忆、子智能体汇报与你显式附带的 @文件 决策" },
  { value: "full", label: "项目内只读抽检", short: "只读抽检", description: "允许按单轮配额抽检项目源码，修改与命令执行仍委派子智能体" },
];

export interface OrchestrationLock {
  scope: "all" | "toggle";
  reason: string;
}

export interface BehaviorMenuProps {
  engine: AgentEngine;
  value: AgentBehavior;
  orchestrationLock?: OrchestrationLock;
  roster?: { profiles: AgentProfile[]; session?: Session };
  onRollover?: () => void;
  onChange: (value: AgentBehavior) => void;
}

export function behaviorSummary(engine: AgentEngine, value: AgentBehavior) {
  const planning = value.agentMode === "plan";
  const roleSelectable = engineProfiles[engine].rolePresets;
  const orchestrationMode = engineProfiles[engine].orchestration ? value.orchestrationMode : "off";
  const orchestrating = orchestrationMode !== "off";
  const superMode = orchestrationMode === "super";
  const role = rolePresets.find((item) => item.value === value.rolePreset) || rolePresets[0];
  const orchestrationBadge = superMode ? " · Super Agent" : orchestrating ? " · Hybrid" : "";
  const superRead = superReadOptions.find((item) => item.value === (value.superReadMode ?? "overview")) || superReadOptions[0];
  const label = `${planning ? "Plan" : "Normal"}${roleSelectable && role.value !== "default" ? ` · ${role.label}` : ""}${orchestrationBadge}`;
  const shortTag = superMode ? "Super" : planning ? "Plan" : orchestrating ? "Hybrid" : roleSelectable && role.value !== "default" ? role.label : null;
  const title = `${planning ? "Plan · 先规划" : "Normal · 执行任务"}${roleSelectable ? ` · ${role.label}` : ""}${orchestrationBadge}${superMode ? `（${superRead.short}）` : ""}`;
  const highlighted = planning || orchestrating || (roleSelectable && role.value !== "default");
  const icon = planning ? ClipboardList : superMode ? Workflow : Code2;
  return { planning, roleSelectable, orchestrationMode, orchestrating, superMode, superRead, role, label, shortTag, title, highlighted, icon };
}

export function BehaviorMenuBody(props: BehaviorMenuProps & { close: () => void; headingPrefix?: ReactNode }) {
  const { roleSelectable, orchestrationMode, orchestrating, superMode, superRead, role } = behaviorSummary(props.engine, props.value);
  const modes = [
    { value: "normal", label: "Normal", description: "执行任务，操作遵循当前授权模式。" },
    { value: "plan", label: "Plan", description: "先分析并制定计划，确认后再切换 Normal 实施。" },
  ] as const;
  return <>
    <div className="settings-menu-heading">
      <span className="settings-menu-title">{props.headingPrefix}<span>工作模式</span></span>
      <SettingsHelp menuItem text="保存到当前对话，下次发送生效。Shift + Tab 切换工作模式。" />
    </div>
    {modes.map((mode) => <div className="settings-menu-entry" key={mode.value}>
      <button className="settings-menu-item compact" role="menuitemradio" aria-checked={props.value.agentMode === mode.value}
        aria-description={mode.description} tabIndex={-1} type="button" onClick={() => {
        props.onChange({ ...props.value, agentMode: mode.value }); props.close();
      }}>
        <span className="settings-item-copy">{mode.label}</span>
        <Check size={14} className="settings-item-check" />
      </button>
      <SettingsHelp text={mode.description} />
    </div>)}
    {roleSelectable && <div className="settings-menu-group" role="group" aria-label="角色预设">
      <div className="settings-menu-heading"><span><UserRound size={13} />角色预设</span></div>
      {rolePresets.map((preset) => <div className="settings-menu-entry" key={preset.value}>
        <button className="settings-menu-item compact" role="menuitemradio" aria-checked={role.value === preset.value}
          aria-description={preset.description} tabIndex={-1} type="button" onClick={() => {
          props.onChange({ ...props.value, rolePreset: preset.value }); props.close();
        }}>
          <span className="settings-item-copy">{preset.label}</span>
          <Check size={14} className="settings-item-check" />
        </button>
        <SettingsHelp text={preset.description} />
      </div>)}
    </div>}
    {engineProfiles[props.engine].orchestration && <div className="settings-menu-group" role="group" aria-label="编排模式">
      <div className="settings-menu-heading"><span><Workflow size={13} />编排模式</span>
        <SettingsHelp menuItem text={props.orchestrationLock?.reason ?? (props.engine === "codex"
          ? "协作编排或 Super Agent 可派生子智能体。Codex 对话只能在发送第一条消息之前开启或关闭编排。"
          : "Super Agent 保留只读查验，强制将代码修改与命令执行委派给子智能体，下次发送生效。")} /></div>
      {orchestrationOptions.map((option) => {
        const optionDisabled = props.orchestrationLock?.scope === "all"
          || (props.orchestrationLock?.scope === "toggle" && option.value === "off");
        return <div className="settings-menu-entry" key={option.value}>
          <button className="settings-menu-item compact" role="menuitemradio" aria-checked={orchestrationMode === option.value}
            disabled={optionDisabled} aria-description={option.description} tabIndex={-1} type="button" onClick={() => {
            props.onChange({ ...props.value, orchestration: option.value !== "off", orchestrationMode: option.value }); props.close();
          }}>
            <span className="settings-item-copy">{option.label}</span>
            <Check size={14} className="settings-item-check" />
          </button>
          <SettingsHelp text={option.description} />
        </div>;
      })}
      {superMode && <>
        <div className="settings-menu-heading"><span><FolderTree size={13} />项目读取范围</span>
          <SettingsHelp menuItem text="控制 Super Agent 自主读取项目文件的范围，避免陷入代码细节；任何档位下你手动输入的 @文件 引用均正常生效。" /></div>
        {superReadOptions.map((option) => <div className="settings-menu-entry" key={option.value}>
          {/* Only the "all" lock applies: a "toggle" lock keeps orchestration on, so the read scope stays adjustable. */}
          <button className="settings-menu-item compact" role="menuitemradio" aria-checked={superRead.value === option.value}
            disabled={props.orchestrationLock?.scope === "all"} aria-description={option.description} tabIndex={-1} type="button" onClick={() => {
            props.onChange({ ...props.value, superReadMode: option.value }); props.close();
          }}>
            <span className="settings-item-copy">{option.label}</span>
            <Check size={14} className="settings-item-check" />
          </button>
          <SettingsHelp text={option.description} />
        </div>)}
      </>}
      {orchestrating && props.roster?.profiles.length && props.roster.session ? (() => {
        const { profiles, session } = props.roster;
        const chosen: string[] | null = session.agent_profiles ? JSON.parse(session.agent_profiles) : null;
        // An empty choice would hide the whole roster, so unticking the last one goes back to all of it.
        const toggle = (id: string) => {
          const current = chosen ?? profiles.map((profile) => profile.id);
          const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
          void api(`/sessions/${session.id}`, { method: "PATCH", body: JSON.stringify({ agentProfiles: next.length && next.length < profiles.length ? next : null }) });
        };
        return <>
          <div className="settings-menu-heading"><span>可用名册</span><SettingsHelp menuItem text="主智能体可以按名字派生的名册智能体（含内置 explorer / coder / verifier / challenger / critic / auditor / monitor）；全部勾选时使用整个名册。" /></div>
          {profiles.map((profile) => <div className="settings-menu-entry" key={profile.id}>
            <button className="settings-menu-item compact" role="menuitemcheckbox" aria-checked={!chosen || chosen.includes(profile.id)}
              tabIndex={-1} type="button" onClick={() => toggle(profile.id)}>
              <span className="settings-item-copy">{profile.name}</span>
              <Check size={14} className="settings-item-check" />
            </button>
          </div>)}
        </>;
      })() : null}
    </div>}
    {props.onRollover && <div className="settings-menu-group" role="group" aria-label="长对话维护">
      <div className="settings-menu-heading"><span><RotateCw size={13} />长对话维护</span>
        <SettingsHelp menuItem text="保持当前网页对话不中断，重置底层 CLI 上下文并自动继承持久记忆、任务看板、子智能体与近期摘要（也可输入 /rollover 备注）。" /></div>
      <div className="settings-menu-entry">
        <button className="settings-menu-item compact" role="menuitem" tabIndex={-1} type="button" onClick={() => {
          props.onRollover?.(); props.close();
        }}>
          <span className="settings-item-copy">无感续接新上下文</span>
        </button>
      </div>
    </div>}
  </>;
}

export default function BehaviorPicker(props: BehaviorMenuProps & {
  disabled: boolean;
  saving: boolean;
  openRequest?: number;
}) {
  const summary = behaviorSummary(props.engine, props.value);
  const Icon = summary.icon;
  return <SettingsMenu
    label="工作模式与角色"
    width={224}
    className={`behavior-trigger${summary.highlighted ? " behavior-trigger-active" : ""}`}
    title={summary.title}
    openRequest={props.openRequest}
    disabled={props.disabled || props.saving}
    trigger={<>
      <span className="behavior-mode-symbol" aria-hidden="true">
        {props.saving ? <LoaderCircle className="spin" size={18} /> : <Icon size={18} />}
      </span>
      <span className="settings-trigger-label">{summary.label}</span>
      <ChevronDown className="settings-trigger-chevron" size={12} aria-hidden="true" />
    </>}
  >{(close) => <BehaviorMenuBody {...props} close={close} />}</SettingsMenu>;
}
