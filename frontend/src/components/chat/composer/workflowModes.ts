export type WorkflowMode = "boost" | "swarm" | "teamwork";

export interface ArmedWorkflow {
  mode: WorkflowMode;
  boostRounds: 1 | 2 | 3;
  teamworkSkipInterview: boolean;
}

export interface WorkflowModeMeta {
  mode: WorkflowMode;
  label: string;
  shortLabel: string;
  slash: string;
  description: string;
  hint: string;
  placeholder: string;
}

export const workflowModeOrder: readonly WorkflowMode[] = ["boost", "swarm", "teamwork"];

export const workflowModes: Record<WorkflowMode, WorkflowModeMeta> = {
  boost: {
    mode: "boost",
    label: "Boost 深度攻关",
    shortLabel: "Boost",
    slash: "/boost",
    description: "取证 → 隔离实施 → 常规验收与对抗反证，适合单点疑难问题。",
    hint: "发送后启动多阶段深度攻关，随后自动恢复普通输入",
    placeholder: "描述要深度攻关的难题、Bug 或高风险重构…",
  },
  swarm: {
    mode: "swarm",
    label: "Swarm 蜂群协作",
    shortLabel: "Swarm",
    slash: "/swarm",
    description: "共享消息板 + @mention 唤醒的多智能体并行协作，消耗更高额度。",
    hint: "发送后初始化共享消息板并启动并行蜂群，随后自动恢复普通输入",
    placeholder: "描述可拆分为多条并行轨迹的任务目标…",
  },
  teamwork: {
    mode: "teamwork",
    label: "Teamwork 工程团队",
    shortLabel: "Teamwork",
    slash: "/teamwork",
    description: "范围访谈 → 规格审批 → 里程碑推进与三方独立审计，支持断点恢复。",
    hint: "发送后启动里程碑工程团队流程，随后自动恢复普通输入",
    placeholder: "描述跨模块、多里程碑的大型改造或迁移目标…",
  },
};

export interface ParsedWorkflowDraft {
  mode: WorkflowMode;
  boostRounds?: 1 | 2 | 3;
  teamworkSkipInterview?: boolean;
  body: string;
}

/** Detects a leading `/boost`, `/swarm`, or `/teamwork` command in the composer draft. */
export function parseWorkflowDraft(draft: string): ParsedWorkflowDraft | null {
  const match = /^\s*\/(boost|swarm|teamwork)(?:\s+([\s\S]*))?$/i.exec(draft);
  if (!match) return null;
  const mode = match[1]!.toLowerCase() as WorkflowMode;
  const rest = (match[2] ?? "").trim();
  if (mode === "boost") {
    const roundsMatch = /^\[rounds=(\d+)\](?:\s+([\s\S]*))?$/i.exec(rest);
    if (roundsMatch) {
      const rounds = Math.min(3, Math.max(1, Number(roundsMatch[1]))) as 1 | 2 | 3;
      return { mode, boostRounds: rounds, body: (roundsMatch[2] ?? "").trim() };
    }
    return { mode, body: rest };
  }
  if (mode === "teamwork") {
    const skipMatch = /^\[skip-interview\](?:\s+([\s\S]*))?$/i.exec(rest);
    if (skipMatch) {
      return { mode, teamworkSkipInterview: true, body: (skipMatch[1] ?? "").trim() };
    }
    return { mode, teamworkSkipInterview: false, body: rest };
  }
  return { mode, body: rest };
}

export function defaultArmedWorkflow(mode: WorkflowMode): ArmedWorkflow {
  return { mode, boostRounds: 2, teamworkSkipInterview: false };
}

export function formatArmedArguments(armed: ArmedWorkflow, rawDraft: string): string {
  const body = rawDraft.trim();
  if (!body) return "";
  if (armed.mode === "boost") {
    return armed.boostRounds !== 2 ? `[rounds=${armed.boostRounds}] ${body}` : body;
  }
  if (armed.mode === "teamwork") {
    return armed.teamworkSkipInterview ? `[skip-interview] ${body}` : body;
  }
  return body;
}
