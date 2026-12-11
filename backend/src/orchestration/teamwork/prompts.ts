import type {
  InterviewQuestion, MilestoneAuditEntry, MilestoneAuditReport,
  TeamworkAuditRole, TeamworkMilestoneRow, TeamworkRunRow,
} from './store.js';

export interface PlannedMilestone {
  title: string;
  scope: string;
  acceptance: string;
  checks?: string | null;
}

export interface TeamworkPlan {
  specMarkdown: string;
  milestones: PlannedMilestone[];
}

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, Math.floor(limit * 0.7))}\n\n[... 已截断 ${text.length - limit} 字符 ...]\n\n${text.slice(-Math.floor(limit * 0.25))}`;

export function teamworkInterviewPrompt(objective: string): string {
  return [
    'You are the **Scoping Interviewer** for a Clinavat `/teamwork` project (read-only).',
    'Inspect the project structure quickly, then craft 3 to 5 concise, high-leverage scoping questions to eliminate ambiguity before planning milestones.',
    '',
    '## User Objective',
    objective,
    '',
    '## Required Output',
    'Output a `<teamwork_interview>` JSON array of 3–5 questions covering scope boundaries, non-goals, compatibility constraints, and verification expectations:',
    '<teamwork_interview>',
    '[{"id":"scope","question":"...","hint":"...","defaultAnswer":"..."}]',
    '</teamwork_interview>',
  ].join('\n');
}

export function parseInterviewQuestions(text: string): InterviewQuestion[] {
  const match = /<teamwork_interview>\s*([\s\S]*?)\s*<\/teamwork_interview>/i.exec(text);
  if (match) {
    const raw = match[1]!.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const items = parsed
          .map((item, idx): InterviewQuestion | null => {
            if (!item || typeof item !== 'object') return null;
            const record = item as Record<string, unknown>;
            const question = typeof record.question === 'string' ? record.question.trim() : '';
            if (!question) return null;
            return {
              id: typeof record.id === 'string' && record.id.trim() ? record.id.trim().slice(0, 32) : `q${idx + 1}`,
              question: question.slice(0, 500),
              ...(typeof record.hint === 'string' && record.hint.trim() ? { hint: record.hint.trim().slice(0, 300) } : {}),
              ...(typeof record.defaultAnswer === 'string' && record.defaultAnswer.trim() ? { defaultAnswer: record.defaultAnswer.trim().slice(0, 300) } : {}),
            };
          })
          .filter((item): item is InterviewQuestion => !!item)
          .slice(0, 6);
        if (items.length) return items;
      }
    } catch {
      // Fallback below.
    }
  }
  return [
    { id: 'boundaries', question: '本次改造的核心边界与明确不改动的范围是什么？', hint: '列出必须保留的接口、数据结构或模块', defaultAnswer: '保持现有公开 API 兼容，不做范围外重构' },
    { id: 'acceptance', question: '每个里程碑必须通过哪些验收条件或构建命令？', hint: '例如类型检查、构建命令、关键端到端行为', defaultAnswer: '类型检查与前后端构建通过' },
    { id: 'risks', question: '是否有需要重点规避的兼容、迁移或安全约束？', hint: '例如数据库存量数据迁移、权限隔离等', defaultAnswer: '确保旧数据平滑迁移且不放宽权限边界' },
  ];
}

export function teamworkPlanPrompt(
  objective: string,
  questions: InterviewQuestion[],
  answers: Record<string, string>,
  revisionFeedback?: string,
  previousSpec?: string | null,
): string {
  const qaLines = questions.map(q => `- **${q.question}**\n  Answer: ${answers[q.id]?.trim() || q.defaultAnswer || '(user left default)'}`);
  return [
    'You are the **Principal Architect** for a Clinavat `/teamwork` project (read-only).',
    'Inspect the codebase and design a concrete formal specification and an ordered list of 2 to 6 self-contained milestones (M1..Mn).',
    'Each milestone must leave the repository in a clean, buildable state after merge.',
    '',
    '## User Objective',
    objective,
    ...(qaLines.length ? ['', '## Scoping Interview Answers', ...qaLines] : []),
    ...(previousSpec ? ['', '## Previous Specification Draft', clip(previousSpec, 8_000)] : []),
    ...(revisionFeedback ? ['', '## User Revision Feedback (MUST address every point)', revisionFeedback] : []),
    '',
    '## Required Output',
    'Output a `<teamwork_plan>` JSON object using this exact schema:',
    '<teamwork_plan>',
    '{"specMarkdown":"# 规格说明\\n...","milestones":[{"title":"M1 标题","scope":"具体改动文件与职责","acceptance":"逐条可验证验收标准","checks":"可选检查命令或 null"}]}',
    '</teamwork_plan>',
  ].join('\n');
}

export function parseTeamworkPlan(text: string, objective: string): TeamworkPlan {
  const match = /<teamwork_plan>\s*([\s\S]*?)\s*<\/teamwork_plan>/i.exec(text);
  if (match) {
    const raw = match[1]!.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const specMarkdown = typeof parsed.specMarkdown === 'string' && parsed.specMarkdown.trim()
        ? parsed.specMarkdown.trim().slice(0, 30_000)
        : `# 实施规格\n\n目标：${objective}`;
      const rawMilestones = Array.isArray(parsed.milestones) ? parsed.milestones : [];
      const milestones: PlannedMilestone[] = rawMilestones
        .map((item, idx): PlannedMilestone | null => {
          if (!item || typeof item !== 'object') return null;
          const record = item as Record<string, unknown>;
          const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim().slice(0, 140) : `里程碑 M${idx + 1}`;
          const scope = typeof record.scope === 'string' && record.scope.trim() ? record.scope.trim().slice(0, 4000) : '';
          const acceptance = typeof record.acceptance === 'string' && record.acceptance.trim() ? record.acceptance.trim().slice(0, 2000) : '';
          if (!scope && !acceptance) return null;
          return {
            title,
            scope: scope || title,
            acceptance: acceptance || '代码改动完整且通过构建检查',
            checks: typeof record.checks === 'string' && record.checks.trim() ? record.checks.trim().slice(0, 1000) : null,
          };
        })
        .filter((item): item is PlannedMilestone => !!item)
        .slice(0, 8);
      if (milestones.length) return { specMarkdown, milestones };
    } catch {
      // Fallback below.
    }
  }
  return {
    specMarkdown: text.trim().slice(0, 20_000) || `# 实施规格\n\n目标：${objective}`,
    milestones: [{
      title: '端到端实施与验证',
      scope: objective.slice(0, 3000),
      acceptance: '完成目标核心功能并确保项目构建与类型检查通过。',
      checks: null,
    }],
  };
}

export function teamworkMilestonePrompt(
  run: TeamworkRunRow,
  milestone: TeamworkMilestoneRow,
  priorSummaries: string[],
  reworkFeedback?: string,
  guidance?: string,
): string {
  const parts = [
    `You are the implementation engineer executing **Milestone M${milestone.seq}: ${milestone.title}** of a Clinavat \`/teamwork\` campaign.`,
    'Implement ONLY this milestone cleanly in your isolated worktree, verify locally before finishing, and leave the branch clean and ready for multi-gate auditing.',
    '',
    '## Overall Objective',
    run.objective,
    ...(run.spec_markdown ? ['', '## Approved Specification', clip(run.spec_markdown, 12_000)] : []),
    ...(priorSummaries.length ? ['', '## Completed Earlier Milestones', ...priorSummaries] : []),
    '',
    `## Current Milestone (M${milestone.seq})`,
    `- **Title**: ${milestone.title}`,
    `- **Scope**: ${milestone.scope}`,
    `- **Acceptance Criteria**: ${milestone.acceptance}`,
    ...(milestone.checks ? [`- **Milestone Checks**: \`${milestone.checks}\``] : []),
  ];
  if (reworkFeedback) {
    parts.push(
      '',
      '## Blocking Findings From Independent Audit Gates (Critic / Challenger / Auditor)',
      'Fix EVERY Blocker and High finding below:',
      '<teamwork_audit_rework>',
      clip(reworkFeedback, 16_000),
      '</teamwork_audit_rework>',
    );
  }
  if (guidance) {
    parts.push(
      '',
      '## Orchestrator Guidance',
      '<teamwork_orchestrator_guidance>',
      clip(guidance, 6_000),
      '</teamwork_orchestrator_guidance>',
    );
  }
  parts.push('', 'Return a concise report: changed files & symbols, verification commands + exact outputs, and any caveats.');
  return parts.join('\n');
}

/** Concise continuation prompt sent to an existing milestone coder for checkpoint resume or audit rework. */
export function teamworkResumeMilestonePrompt(
  milestone: TeamworkMilestoneRow,
  round: number,
  reworkFeedback?: string,
  resuming = true,
  guidance?: string,
): string {
  const opener = !resuming && reworkFeedback
    ? `Continuing **Milestone M${milestone.seq}: ${milestone.title}** (round ${round}) in your existing session to address audit findings.`
    : `Resuming **Milestone M${milestone.seq}: ${milestone.title}** (round ${round}) in your existing session after a pause or interruption.`;
  const parts = [
    opener,
    '**CRITICAL**: Do NOT restart from scratch or re-run already completed long-running experiments, training jobs, or test suites.',
    '1. First inspect your previous turn(s), current workspace files/artifacts, and `git status`.',
    reworkFeedback || guidance
      ? '2. Address EVERY Blocker/High finding and the orchestrator guidance below, reusing existing outputs where valid.'
      : `2. If Milestone M${milestone.seq} is **already complete and verified** based on your prior completed report and workspace artifacts, do NOT redo the work—simply confirm everything is clean and output a concise readiness summary for three-gate audit.`,
    '3. Otherwise, finish ONLY the remaining incomplete parts and return a concise completion report (changed files, verification outputs, caveats).',
    ...(milestone.checks ? [`- **Milestone Checks**: \`${milestone.checks}\``] : []),
  ];
  if (reworkFeedback) {
    parts.push(
      '',
      '## Blocking Findings From Independent Audit Gates (Critic / Challenger / Auditor)',
      '<teamwork_audit_rework>',
      clip(reworkFeedback, 16_000),
      '</teamwork_audit_rework>',
    );
  }
  if (guidance) {
    parts.push(
      '',
      '## Orchestrator Guidance',
      '<teamwork_orchestrator_guidance>',
      clip(guidance, 6_000),
      '</teamwork_orchestrator_guidance>',
    );
  }
  return parts.join('\n');
}

export function teamworkAuditPrompt(
  role: TeamworkAuditRole,
  run: TeamworkRunRow,
  milestone: TeamworkMilestoneRow,
  branch: string | null,
  base: string | null,
  checksNote?: string,
): string {
  const roleMission: Record<TeamworkAuditRole, string> = {
    critic: 'Audit architecture consistency, API/type contracts, code cleanliness, modularity, and adherence to the approved specification.',
    challenger: 'Actively try to falsify/break this milestone: probe edge cases, race conditions, failure recovery, state corruption, and security/boundary bypasses.',
    auditor: 'Check EVERY acceptance criterion item by item against real files and real build/check command execution output. Reject unverified claims or missing deliverables.',
  };
  const inspectInstruction = branch && base
    ? `Inspect the milestone branch using \`git diff ${base}...${branch}\` and \`git log --oneline ${base}..${branch}\` (read-only; do NOT modify files or checkout branches).`
    : 'Inspect the working tree changes using `git status` and `git diff` (read-only; do NOT modify files).';

  return [
    `You are the independent **${role.toUpperCase()}** auditor for Milestone M${milestone.seq} (${milestone.title}) of a Clinavat \`/teamwork\` run.`,
    inspectInstruction,
    '',
    '## Audit Mission',
    roleMission[role],
    '',
    '## Milestone Scope & Acceptance Criteria',
    `- **Scope**: ${milestone.scope}`,
    `- **Acceptance**: ${milestone.acceptance}`,
    ...(checksNote ? ['', '## Hub Delivery Check Outcome', checksNote] : []),
    ...(run.spec_markdown ? ['', '## Approved Specification Excerpt', clip(run.spec_markdown, 8_000)] : []),
    '',
    'End your reply with a `<teamwork_audit>` JSON block:',
    '<teamwork_audit>',
    '{"verdict":"PASS","summary":"1-2 sentence audit verdict","blockers":[],"highs":[],"mediums":[]}',
    '</teamwork_audit>',
    'Use `"verdict": "NEEDS FIX"` if and only if `blockers` or `highs` is non-empty, citing concrete file paths and line numbers.',
  ].join('\n');
}

function listStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean).slice(0, 20);
}

export function parseAuditVerdict(role: TeamworkAuditRole, sessionId: string | null, text: string): MilestoneAuditEntry {
  const match = /<teamwork_audit>\s*([\s\S]*?)\s*<\/teamwork_audit>/i.exec(text);
  if (match) {
    const raw = match[1]!.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const blockers = listStrings(parsed.blockers);
      const highs = listStrings(parsed.highs);
      const mediums = listStrings(parsed.mediums);
      const rawVerdict = String(parsed.verdict ?? '').trim().toUpperCase();
      const verdict: 'PASS' | 'NEEDS FIX' = blockers.length > 0 || highs.length > 0 || rawVerdict === 'NEEDS FIX'
        ? 'NEEDS FIX' : 'PASS';
      const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim()
        : verdict === 'PASS' ? '审计通过' : '发现阻断性问题';
      return { role, sessionId, verdict, summary, blockers, highs, mediums };
    } catch {
      // Fall through.
    }
  }
  const hasFix = /\bNEEDS\s+FIX\b|\bBlocker\b|\bFAIL\b/i.test(text);
  return {
    role,
    sessionId,
    verdict: hasFix ? 'NEEDS FIX' : 'PASS',
    summary: hasFix ? '缺少结构化审计块且存在阻断信号' : '审计完成',
    blockers: hasFix ? [`${role} 输出缺少结构化 <teamwork_audit> 且包含阻断信号，请核查详情。`] : [],
    highs: [],
    mediums: [],
  };
}

export function formatAuditRework(report: MilestoneAuditReport): string {
  const lines: string[] = [];
  for (const entry of report.entries) {
    if (entry.verdict !== 'NEEDS FIX') continue;
    lines.push(`### ${entry.role.toUpperCase()} (${entry.summary})`);
    for (const item of entry.blockers) lines.push(`- [Blocker] ${item}`);
    for (const item of entry.highs) lines.push(`- [High] ${item}`);
  }
  return lines.join('\n');
}

export function teamworkWorkflowReportPrompt(options: {
  runId: string;
  event: 'completed' | 'audit_failed' | 'merge_conflict' | 'error';
  milestoneSeq?: number | null;
  milestoneTitle?: string | null;
  coderName?: string | null;
  coderBranch?: string | null;
  passedCount?: number;
  totalCount?: number;
  summary: string;
  autoResumesRemaining?: number;
  auditEntries?: Array<{ role: TeamworkAuditRole; verdict: string; blockers: number; highs: number; summary: string }>;
}): string {
  const lines = [
    `<clinavat_workflow_report workflow="teamwork" runId="${options.runId}" event="${options.event}"${options.milestoneSeq ? ` milestone="M${options.milestoneSeq}"` : ''}>`,
    `Summary: ${options.summary}`,
    ...(options.totalCount ? [`Progress: ${options.passedCount ?? 0}/${options.totalCount} milestones passed`] : []),
    ...(options.milestoneSeq && options.milestoneTitle ? [`Milestone: M${options.milestoneSeq} — ${options.milestoneTitle}`] : []),
    ...(options.coderName ? [`Coder: ${options.coderName}${options.coderBranch ? ` (branch: ${options.coderBranch})` : ''}`] : []),
    ...(options.auditEntries ?? []).map(entry =>
      `- ${entry.role.toUpperCase()} (${entry.verdict}, blockers=${entry.blockers}, highs=${entry.highs}): ${clip(entry.summary, 220)}`),
    '',
    options.event === 'completed'
      ? `Next: call teamwork_read(run="${options.runId}") if you need a full recap, and deliver a concise completion summary to the user.`
      : options.event === 'audit_failed'
        ? `Next: call teamwork_read(run="${options.runId}", milestone=${options.milestoneSeq ?? 1}, include=["audit","scope"]) to inspect the exact blocking findings. Then decide: ${
            (options.autoResumesRemaining ?? 0) > 0
              ? `1) teamwork_manage(action="resume", run="${options.runId}", guidance="...") (${options.autoResumesRemaining} auto-resume(s) left for M${options.milestoneSeq}), 2) hand off this hard blocker to /boost via boost_manage(action="start", fromTeamwork={run:"${options.runId}", milestone:${options.milestoneSeq ?? 1}}, problem="..."), or 3) report the trade-off to the user.`
              : `auto-resume cap reached for M${options.milestoneSeq}; hand off to /boost via boost_manage(action="start", fromTeamwork={run:"${options.runId}", milestone:${options.milestoneSeq ?? 1}}, problem="...") or escalate to the user.`
          }`
        : options.event === 'merge_conflict'
          ? `Next: call teamwork_read(run="${options.runId}", milestone=${options.milestoneSeq ?? 1}) and coordinate resolving the conflict on ${options.coderName ?? 'the milestone coder'} before calling teamwork_manage(action="resume", run="${options.runId}", guidance="...").`
          : `Next: call teamwork_read(run="${options.runId}") to inspect the paused checkpoint and decide whether to resume with teamwork_manage(action="resume", run="${options.runId}", guidance="...") or report to the user.`,
    '</clinavat_workflow_report>',
  ];
  return lines.join('\n');
}
