import { useCallback, useEffect, useState } from "react";
import { errorText, post } from "../../../api";
import { engineProfiles } from "../../../engines";
import type { AccountSelection, AgentBehavior, AgentSelection, PermissionMode, Project, Session } from "../../../types";
import {
  defaultArmedWorkflow, formatArmedArguments, type ArmedWorkflow, type WorkflowMode,
} from "../composer/workflowModes";

interface Props {
  project?: Project;
  session?: Session;
  accountSelection: AccountSelection;
  selection: AgentSelection;
  permissionMode: PermissionMode;
  behavior: AgentBehavior;
  systemPromptId?: string | null;
  onFocusComposer?: () => void;
  onOpenSession: (session: Session | string) => void;
  onProjectRefresh: () => Promise<void>;
  onStickBottom: () => void;
  onNotice: (message: string, kind?: "error" | "success") => void;
}

/** Parses optional `[rounds=N]` prefix from `/boost` arguments. */
function parseBoostArguments(raw: string): { problem: string; maxRounds?: number } {
  const match = /^\[rounds=(\d+)\]\s+([\s\S]+)$/i.exec(raw.trim());
  if (!match) return { problem: raw.trim() };
  return { maxRounds: Math.min(3, Math.max(1, Number(match[1]))), problem: match[2]!.trim() };
}

/** Parses optional `[skip-interview]` prefix from `/teamwork` arguments. */
function parseTeamworkArguments(raw: string): { objective: string; skipInterview: boolean } {
  const match = /^\[skip-interview\]\s+([\s\S]+)$/i.exec(raw.trim());
  if (!match) return { objective: raw.trim(), skipInterview: false };
  return { objective: match[1]!.trim(), skipInterview: true };
}

/** Launches Clinavat high-level orchestration modes (`/boost`, `/swarm`, `/teamwork`), creating a session first if needed. */
export function useModeLauncher(props: Props) {
  const [armedWorkflow, setArmedWorkflow] = useState<ArmedWorkflow | null>(null);

  useEffect(() => {
    setArmedWorkflow(null);
  }, [props.project?.id, props.session?.id]);

  useEffect(() => {
    if (props.behavior.agentMode === "plan") setArmedWorkflow(null);
  }, [props.behavior.agentMode]);

  const armWorkflow = useCallback((mode: WorkflowMode | null) => {
    if (!mode) {
      setArmedWorkflow(null);
      return;
    }
    if (props.session?.parent_session_id) {
      props.onNotice("子智能体对话不能启动专项工作流。");
      return;
    }
    if (props.behavior.agentMode === "plan") {
      props.onNotice("请先切换到 Normal 模式，再选择专项工作流。");
      return;
    }
    setArmedWorkflow((current) => (current?.mode === mode ? current : defaultArmedWorkflow(mode)));
    props.onFocusComposer?.();
  }, [props]);

  const ensureSession = useCallback(async (title: string, requireOrchestration = false): Promise<Session | null> => {
    if (props.session) return props.session;
    if (!props.project) {
      props.onNotice("请先选择一个项目。");
      return null;
    }
    const agentSelection = {
      ...props.selection,
      serviceTier: engineProfiles[props.accountSelection.engine].serviceTier ? props.selection.serviceTier ?? null : null,
    };
    const nextBehavior: AgentBehavior = requireOrchestration && props.behavior.orchestrationMode === "off"
      ? { ...props.behavior, orchestration: true, orchestrationMode: "super" }
      : props.behavior;
    const created = await post<Session>("/sessions", {
      projectId: props.project.id,
      engine: props.accountSelection.engine,
      slotMode: props.accountSelection.slotMode,
      ...(props.accountSelection.slotMode === "manual" ? { slotId: props.accountSelection.slotId } : {}),
      ...(props.systemPromptId !== undefined ? { systemPromptId: props.systemPromptId } : {}),
      ...agentSelection,
      permissionMode: props.permissionMode,
      ...nextBehavior,
      title: title.slice(0, 40),
    });
    props.onOpenSession(created);
    return created;
  }, [props]);

  const startBoost = useCallback(async (arguments_: string): Promise<boolean> => {
    const parsed = parseBoostArguments(arguments_);
    if (!parsed.problem) {
      props.onNotice("请输入要攻关的问题描述，例如：/boost 修复并发写入时的数据竞争");
      return false;
    }
    try {
      const target = await ensureSession(`/boost ${parsed.problem}`);
      if (!target) return false;
      await post(`/sessions/${target.id}/boost`, {
        problem: parsed.problem,
        ...(parsed.maxRounds ? { maxRounds: parsed.maxRounds } : {}),
      });
      setArmedWorkflow(null);
      await props.onProjectRefresh();
      props.onStickBottom();
      props.onNotice("已启动 /boost 深度攻关（取证 → 实施 → 常规验收与对抗反证）", "success");
      return true;
    } catch (cause) {
      props.onNotice(errorText(cause));
      return false;
    }
  }, [ensureSession, props]);

  const startSwarm = useCallback(async (arguments_: string): Promise<boolean> => {
    const goal = arguments_.trim();
    if (!goal) {
      props.onNotice("请输入蜂群协作目标，例如：/swarm 并行重构前后端权限校验并做独立验收");
      return false;
    }
    try {
      const target = await ensureSession(`/swarm ${goal}`, true);
      if (!target) return false;
      await post(`/sessions/${target.id}/swarm`, { goal });
      setArmedWorkflow(null);
      await props.onProjectRefresh();
      props.onStickBottom();
      props.onNotice("已启动 /swarm 蜂群协作，可在上方「蜂群」面板实时查看共享消息板", "success");
      return true;
    } catch (cause) {
      props.onNotice(errorText(cause));
      return false;
    }
  }, [ensureSession, props]);

  const startTeamwork = useCallback(async (arguments_: string): Promise<boolean> => {
    const parsed = parseTeamworkArguments(arguments_);
    if (!parsed.objective) {
      props.onNotice("请输入团队任务目标，例如：/teamwork 将后端路由全面迁移至新版权限架构");
      return false;
    }
    try {
      const target = await ensureSession(`/teamwork ${parsed.objective}`);
      if (!target) return false;
      await post(`/sessions/${target.id}/teamwork`, {
        objective: parsed.objective,
        ...(parsed.skipInterview ? { skipInterview: true } : {}),
      });
      setArmedWorkflow(null);
      await props.onProjectRefresh();
      props.onStickBottom();
      props.onNotice(
        parsed.skipInterview
          ? "已启动 /teamwork，正在起草规格书与里程碑规划（可在「团队」面板审批）"
          : "已启动 /teamwork，正在生成范围访谈问题（可在「团队」面板答复）",
        "success",
      );
      return true;
    } catch (cause) {
      props.onNotice(errorText(cause));
      return false;
    }
  }, [ensureSession, props]);

  const runArmedWorkflow = useCallback(async (armed: ArmedWorkflow, rawDraft: string): Promise<boolean> => {
    if (props.session?.parent_session_id) {
      props.onNotice("子智能体对话不能启动专项工作流。");
      return false;
    }
    if (props.session?.archived_at) {
      props.onNotice("对话已归档，请先恢复后再使用专项工作流。");
      return false;
    }
    if (props.behavior.agentMode === "plan") {
      props.onNotice("请先切换到 Normal 模式，再启动专项工作流。");
      return false;
    }
    const formatted = formatArmedArguments(armed, rawDraft);
    if (armed.mode === "boost") return startBoost(formatted);
    if (armed.mode === "swarm") return startSwarm(formatted);
    return startTeamwork(formatted);
  }, [props, startBoost, startSwarm, startTeamwork]);

  return {
    armedWorkflow,
    armWorkflow,
    updateArmedWorkflow: setArmedWorkflow,
    clearArmedWorkflow: () => setArmedWorkflow(null),
    runArmedWorkflow,
    startBoost,
    startSwarm,
    startTeamwork,
  };
}
