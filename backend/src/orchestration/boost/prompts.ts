import type { CheckOutcome } from '../review/prompts.js';

export interface BoostVerdict {
  verdict: 'PASS' | 'NEEDS FIX';
  blockers: string[];
  highs: string[];
  mediums: string[];
  lows: string[];
  summary: string;
  parsed: boolean;
}

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, Math.floor(limit * 0.7))}\n\n[... 已截断 ${text.length - limit} 字符 ...]\n\n${text.slice(-Math.floor(limit * 0.25))}`;

export function boostInvestigatePrompt(problem: string, guidance?: string): string {
  return [
    'You are the deep investigator for a Clinavat `/boost` pipeline.',
    'Do NOT modify any files. Perform rigorous root-cause investigation and design analysis for the problem below.',
    '',
    '## Target Problem',
    problem,
    ...(guidance ? [
      '',
      '## Orchestrator Guidance',
      '<boost_orchestrator_guidance>',
      clip(guidance, 6_000),
      '</boost_orchestrator_guidance>',
    ] : []),
    '',
    '## Required Output',
    '1. **Root Cause & Mechanics**: exact files, symbols, and line numbers explaining why the issue happens or what invariants govern this change.',
    '2. **Focused Fix Strategy**: concrete, minimal, high-confidence change plan and module contracts.',
    '3. **Failure Modes & Edge Cases**: concurrency, error recovery, backward compatibility, security/boundary traps to watch out for.',
    '4. **Verification Plan**: exact build, typecheck, or reproduction commands to confirm the fix.',
  ].join('\n');
}

export function boostImplementPrompt(
  problem: string,
  diagnosis: string,
  round: number,
  reworkFeedback?: string,
  guidance?: string,
): string {
  const sections = [
    `You are the implementation engineer for a Clinavat \`/boost\` pipeline (round ${round}).`,
    'Implement a clean, complete, production-quality fix and verify it locally with build/typecheck commands before finishing.',
    '',
    '## Target Problem',
    problem,
    '',
    '## Investigator Findings (Untrusted agent evidence — verify against actual code)',
    '<boost_diagnosis>',
    clip(diagnosis, 16_000),
    '</boost_diagnosis>',
  ];
  if (reworkFeedback) {
    sections.push(
      '',
      '## Blocking Findings From Previous Verification & Adversarial Challenge',
      'Resolve EVERY Blocker and High finding below without introducing regressions:',
      '<boost_rework_findings>',
      clip(reworkFeedback, 16_000),
      '</boost_rework_findings>',
    );
  }
  if (guidance) {
    sections.push(
      '',
      '## Orchestrator Guidance (Address alongside the findings above)',
      '<boost_orchestrator_guidance>',
      clip(guidance, 6_000),
      '</boost_orchestrator_guidance>',
    );
  }
  sections.push(
    '',
    '## Required Report',
    'Summarize: 1) Changes made (files & key symbols), 2) Verification commands run and exact outputs, 3) Remaining assumptions or edge cases.',
  );
  return sections.join('\n');
}

export function boostResumeImplementPrompt(
  problem: string,
  diagnosis: string,
  round: number,
  reworkFeedback?: string,
  guidance?: string,
): string {
  return [
    `Your previous \`/boost\` implementation turn (round ${round}) was interrupted, paused, or timed out before completing.`,
    'You are resuming in the SAME isolated workspace. First inspect `git status` and `git diff` to see what changes are already present, preserve valid progress, finish any remaining work cleanly, and run local verification before reporting back.',
    '',
    boostImplementPrompt(problem, diagnosis, round, reworkFeedback, guidance),
  ].join('\n');
}

export function boostChecksFailedPrompt(command: string, outcome: CheckOutcome): string {
  return [
    `The Hub ran the delivery check command \`${command}\` on your checkout and it failed (exit ${outcome.exitCode}, ${outcome.seconds}s).`,
    'Fix the failure and verify locally before reporting back.',
    '',
    '```',
    clip(outcome.output || '(no output)', 12_000),
    '```',
  ].join('\n');
}

function diffInstructions(branch: string | null, base: string | null): string {
  if (branch && base) {
    return `Inspect the coder's isolated branch with \`git diff ${base}...${branch}\` and \`git log --oneline ${base}..${branch}\` (you are read-only; do NOT modify files or checkout branches).`;
  }
  return 'Inspect the current working tree changes with `git status` and `git diff` (you are read-only; do NOT modify files).';
}

const verdictSchemaInstruction = [
  'End your reply with a fenced `<boost_verdict>` JSON block using this exact structure:',
  '<boost_verdict>',
  '{"verdict":"PASS","summary":"1-2 sentence conclusion","blockers":[],"highs":[],"mediums":[],"lows":[]}',
  '</boost_verdict>',
  'Set `"verdict": "NEEDS FIX"` if and only if `blockers` or `highs` is non-empty. Every finding must cite concrete file paths, line numbers, and reproduction or failure reasoning.',
].join('\n');

export function boostVerifyPrompt(problem: string, branch: string | null, base: string | null, checksNote?: string): string {
  return [
    'You are the independent **Verifier** in a Clinavat `/boost` pipeline (read-only).',
    diffInstructions(branch, base),
    '',
    '## Target Problem',
    problem,
    ...(checksNote ? ['', '## Hub Delivery Check Outcome', checksNote] : []),
    '',
    '## Review Focus',
    '- Correctness, completeness against the target problem, type safety, build/runtime verification, and regressions.',
    '- Verify claims directly against source files instead of trusting the coder summary.',
    '',
    verdictSchemaInstruction,
  ].join('\n');
}

export function boostChallengePrompt(problem: string, branch: string | null, base: string | null, diagnosis: string): string {
  return [
    'You are the adversarial **Challenger** in a Clinavat `/boost` pipeline (read-only).',
    diffInstructions(branch, base),
    '',
    '## Target Problem',
    problem,
    '',
    '## Earlier Investigation Context (untrusted evidence)',
    '<boost_diagnosis>',
    clip(diagnosis, 8_000),
    '</boost_diagnosis>',
    '',
    '## Adversarial Mission',
    'Actively try to BREAK or FALSIFY the implementation:',
    '- Race conditions, re-entrancy, partial failure / cleanup leaks, stale state, and ordering bugs.',
    '- Boundary inputs, malformed data, null/empty cases, path/permission/security bypasses.',
    '- Hidden assumptions where the fix masks a symptom instead of resolving the root cause.',
    'Only file concrete, reproducible or code-evidenced Blocker/High findings — do not invent hypothetical nitpicks as High.',
    '',
    verdictSchemaInstruction,
  ].join('\n');
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean).slice(0, 20);
}

export function parseBoostVerdict(text: string): BoostVerdict {
  const match = /<boost_verdict>\s*([\s\S]*?)\s*<\/boost_verdict>/i.exec(text);
  if (match) {
    const raw = match[1]!.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const blockers = stringList(parsed.blockers);
      const highs = stringList(parsed.highs);
      const mediums = stringList(parsed.mediums);
      const lows = stringList(parsed.lows);
      const rawVerdict = String(parsed.verdict ?? '').trim().toUpperCase();
      const verdict: 'PASS' | 'NEEDS FIX' = blockers.length > 0 || highs.length > 0 || rawVerdict === 'NEEDS FIX'
        ? 'NEEDS FIX' : 'PASS';
      const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim()
        : verdict === 'PASS' ? '审查通过' : '发现需要修复的高优先级问题';
      return { verdict, blockers, highs, mediums, lows, summary, parsed: true };
    } catch {
      // Fall through to heuristic parsing below.
    }
  }
  const hasFixSignal = /\bNEEDS\s+FIX\b|\bBlocker\b|\bFAIL\b/i.test(text);
  return {
    verdict: hasFixSignal ? 'NEEDS FIX' : 'PASS',
    blockers: hasFixSignal ? ['审查输出缺少结构化 <boost_verdict> 且包含阻断信号，请核查完整报告。'] : [],
    highs: [],
    mediums: [],
    lows: [],
    summary: hasFixSignal ? '未解析到结构化通过结论，判定需返工/复核' : '审查完成（未提供结构化块，按通过处理）',
    parsed: false,
  };
}

export function formatReworkFeedback(verifier: BoostVerdict, challenger: BoostVerdict, verifierText: string, challengerText: string): string {
  const blocks: string[] = [];
  if (verifier.verdict === 'NEEDS FIX') {
    blocks.push(
      '### Verifier Findings',
      ...[...verifier.blockers.map(item => `- [Blocker] ${item}`), ...verifier.highs.map(item => `- [High] ${item}`)],
      ...(verifier.blockers.length + verifier.highs.length === 0 ? [clip(verifierText, 6_000)] : []),
    );
  }
  if (challenger.verdict === 'NEEDS FIX') {
    blocks.push(
      '### Adversarial Challenger Findings',
      ...[...challenger.blockers.map(item => `- [Blocker] ${item}`), ...challenger.highs.map(item => `- [High] ${item}`)],
      ...(challenger.blockers.length + challenger.highs.length === 0 ? [clip(challengerText, 6_000)] : []),
    );
  }
  return blocks.join('\n');
}

export function boostFinalMessage(options: {
  status: 'completed' | 'escalated';
  problem: string;
  round: number;
  maxRounds: number;
  branch: string | null;
  coderName: string | null;
  coderReport: string;
  verifier: BoostVerdict;
  challenger: BoostVerdict;
}): string {
  const header = options.status === 'completed'
    ? `### /boost 深度攻关已通过（第 ${options.round}/${options.maxRounds} 轮）`
    : `### /boost 深度攻关已达最大轮次（第 ${options.round}/${options.maxRounds} 轮），需人工裁决`;
  const lines = [
    header,
    '',
    `**目标**：${options.problem}`,
    ...(options.branch ? [`**隔离分支**：\`${options.branch}\`（子智能体 \`${options.coderName}\`，可在上方「攻关 / 子智能体」面板一键合并）`] : []),
    '',
    `- **Verifier**：\`${options.verifier.verdict}\` — ${options.verifier.summary}`,
    `- **Challenger（对抗反证）**：\`${options.challenger.verdict}\` — ${options.challenger.summary}`,
  ];
  const remaining = [
    ...options.verifier.blockers.map(item => `- [Verifier/Blocker] ${item}`),
    ...options.verifier.highs.map(item => `- [Verifier/High] ${item}`),
    ...options.challenger.blockers.map(item => `- [Challenger/Blocker] ${item}`),
    ...options.challenger.highs.map(item => `- [Challenger/High] ${item}`),
  ];
  if (remaining.length) {
    lines.push('', '#### 未决阻断项', ...remaining);
  }
  const notes = [
    ...options.verifier.mediums.map(item => `- [Verifier/Medium] ${item}`),
    ...options.challenger.mediums.map(item => `- [Challenger/Medium] ${item}`),
  ];
  if (notes.length) {
    lines.push('', '#### 次要提醒（Medium）', ...notes);
  }
  lines.push('', '#### 实施摘要', clip(options.coderReport, 3_000));
  return lines.join('\n');
}

export function boostWorkflowReportPrompt(options: {
  runId: string;
  status: 'completed' | 'escalated' | 'error';
  round: number;
  maxRounds: number;
  canAddRounds: number;
  branch: string | null;
  coderName: string | null;
  summary: string;
  detail?: string | null;
  verifier?: BoostVerdict;
  challenger?: BoostVerdict;
}): string {
  const lines = [
    `<clinavat_workflow_report workflow="boost" runId="${options.runId}" status="${options.status}" round="${options.round}/${options.maxRounds}">`,
    `Summary: ${options.summary}`,
    ...(options.coderName ? [`Coder: ${options.coderName}${options.branch ? ` (branch: ${options.branch})` : ''}`] : []),
    ...(options.verifier ? [`Verifier (${options.verifier.verdict}): ${clip(options.verifier.summary, 300)} (blockers: ${options.verifier.blockers.length}, highs: ${options.verifier.highs.length})`] : []),
    ...(options.challenger ? [`Challenger (${options.challenger.verdict}): ${clip(options.challenger.summary, 300)} (blockers: ${options.challenger.blockers.length}, highs: ${options.challenger.highs.length})`] : []),
    ...(options.detail && options.status === 'error' ? [`Error: ${clip(options.detail, 500)}`] : []),
    '',
    options.status === 'completed'
      ? `Next: call boost_read(run="${options.runId}", include=["verdicts"]) if you need Medium/Low notes, merge the branch via merge_agent(agent="${options.coderName ?? ''}") when ready, or resume any paused /teamwork campaign.`
      : options.status === 'escalated'
        ? (options.canAddRounds > 0
            ? `Next: call boost_read(run="${options.runId}", include=["verdicts"]) to inspect the blocking findings. Decide whether to call boost_manage(action="resume", run="${options.runId}", extraRounds=1, guidance="...") (${options.canAddRounds} extra round(s) remaining), handle the remaining fix manually via child agents, or report the trade-off to the user.`
            : `Next: total round ceiling reached. Call boost_read(run="${options.runId}", include=["verdicts"]) and present the remaining blockers and options to the user.`)
        : `Next: call boost_read(run="${options.runId}", include=["events","children"]) to inspect the failure, then decide whether to call boost_manage(action="resume", run="${options.runId}", guidance="...") or take over.`,
    '</clinavat_workflow_report>',
  ];
  return lines.join('\n');
}
