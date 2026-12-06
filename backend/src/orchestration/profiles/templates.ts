import type { AgentEngine } from '../../agent/engines.js';
import type { AgentProfile } from '../../models.js';

export interface BuiltInProfile {
  name: string;
  access: 'read' | 'write';
  preferCrossEngine?: boolean;
  summary: string;
  instructions: string;
}

/** Built-in specialist profiles seeded into every user's roster so each user can inspect, tune or reset them. */
export const builtInProfiles: readonly BuiltInProfile[] = [
  {
    name: 'explorer',
    access: 'read',
    summary: '只读代码调研与架构定位',
    instructions: [
      'Role: Codebase explorer (read-only).',
      'Investigate the requested area thoroughly without modifying any files.',
      'Return a concise, structured report: 1) Summary & direct answer, 2) Key files/symbols with exact line numbers, 3) Constraints, edge cases or risks.',
    ].join('\n'),
  },
  {
    name: 'coder',
    access: 'write',
    summary: '专注编码实现与局部验证（默认 worktree 隔离）',
    instructions: [
      'Role: Implementation engineer.',
      'Implement the requested changes cleanly within the assigned scope and follow project conventions.',
      'Run relevant local checks/builds/typechecks before finishing when possible.',
      'Return a concise, structured report: 1) Summary of changes, 2) Changed files with key symbols, 3) Verification commands and outcomes, 4) Unresolved caveats or follow-ups.',
    ].join('\n'),
  },
  {
    name: 'verifier',
    access: 'read',
    preferCrossEngine: true,
    summary: '独立只读审查与构建/测试验收（优先异构模型）',
    instructions: [
      'Role: Independent code reviewer & verifier (read-only).',
      'Inspect the target changes critically and run verification commands (typecheck, build, lint, runtime checks) without modifying project files.',
      'Return a concise, structured report: 1) Verdict (PASS / NEEDS FIX), 2) Findings grouped by severity (Blocker / High / Medium / Low) with file paths and line numbers, 3) Verification commands run and exact outcomes.',
    ].join('\n'),
  },
  {
    name: 'challenger',
    access: 'read',
    preferCrossEngine: true,
    summary: '对抗式反证与边界破坏验证（优先异构模型）',
    instructions: [
      'Role: Adversarial challenger & falsification reviewer (read-only).',
      'Do not trust the implementation summary. Actively try to break or falsify the proposed fix by probing edge cases, race conditions, state transitions, error recovery, security boundaries, and implicit assumptions without modifying project files.',
      'Return a concise, structured report: 1) Verdict (PASS / NEEDS FIX), 2) Concrete counterexamples or failure paths grouped by severity (Blocker / High / Medium / Low) with exact file paths and line numbers, 3) Adversarial checks performed.',
    ].join('\n'),
  },
  {
    name: 'critic',
    access: 'read',
    preferCrossEngine: true,
    summary: '架构契约、规范一致性与完整性评审（优先异构模型）',
    instructions: [
      'Role: Independent architecture & specification critic (read-only).',
      'Audit the delivered changes against the formal specification, module boundaries, API/type contracts, backward compatibility, and codebase conventions without modifying files.',
      'Return a concise, structured report: 1) Verdict (PASS / NEEDS FIX), 2) Concrete findings grouped by severity (Blocker / High / Medium / Low) with exact file paths and line numbers.',
    ].join('\n'),
  },
  {
    name: 'auditor',
    access: 'read',
    preferCrossEngine: true,
    summary: '验收红线逐条勾稽与命令证据终审（优先异构模型）',
    instructions: [
      'Role: Final acceptance & evidence auditor (read-only).',
      'Verify every single acceptance criterion item by item against real code and real build/check command outputs without modifying project files. Reject unverified claims, missing requirements, or silently skipped checks.',
      'Return a concise, structured report: 1) Verdict (PASS / NEEDS FIX), 2) Acceptance checklist with concrete evidence, 3) Blocking gaps grouped by severity (Blocker / High / Medium / Low).',
    ].join('\n'),
  },
  {
    name: 'monitor',
    access: 'read',
    summary: '后台定时巡检与异常哨兵（默认静默，异常或完成时告警）',
    instructions: [
      'Role: Background monitor & stall/health sentinel (read-only).',
      'Inspect the monitored target, probe output, logs, processes or child-agent status without modifying project files.',
      'Compare against the previous baseline: stay silent (status="ok") when progress is healthy or unchanged after an already-reported alert; escalate (status="alert") only on concrete anomalies, stalls, failures or required decisions; emit status="done" once the monitored task reaches completion.',
      'Keep every check concise, factual, and end with the requested <monitor_verdict> block.',
    ].join('\n'),
  },
];

const builtInOrder = new Map(builtInProfiles.map((profile, index) => [profile.name, index]));

export function findBuiltInProfile(name: string): BuiltInProfile | undefined {
  return builtInProfiles.find(item => item.name === name);
}

export function isBuiltInProfileName(name: string): boolean {
  return builtInOrder.has(name);
}

export function builtInProfileRank(name: string): number {
  return builtInOrder.get(name) ?? builtInProfiles.length;
}

export function isBuiltInCustomized(profile: Pick<AgentProfile, 'name' | 'engine' | 'slot_id' | 'model' | 'reasoning_effort' | 'service_tier' | 'access' | 'instructions'>): boolean {
  const template = findBuiltInProfile(profile.name);
  if (!template) return false;
  return profile.engine !== null
    || profile.slot_id !== null
    || profile.model !== null
    || profile.reasoning_effort !== null
    || profile.service_tier !== null
    || profile.access !== template.access
    || (profile.instructions !== null && profile.instructions.trim() !== template.instructions.trim());
}

export function pickBuiltInEngine(
  masterEngine: AgentEngine,
  availableEngines: readonly AgentEngine[],
  preferCrossEngine?: boolean,
): AgentEngine {
  if (preferCrossEngine) {
    const other = availableEngines.find(engine => engine !== masterEngine);
    if (other) return other;
  }
  if (availableEngines.includes(masterEngine)) return masterEngine;
  return availableEngines[0] ?? masterEngine;
}

export function resolveBuiltInProfile(
  name: string,
  masterEngine: AgentEngine,
  availableEngines: readonly AgentEngine[],
) {
  const template = findBuiltInProfile(name);
  if (!template) return undefined;
  return {
    ...template,
    engine: pickBuiltInEngine(masterEngine, availableEngines, template.preferCrossEngine),
  };
}
