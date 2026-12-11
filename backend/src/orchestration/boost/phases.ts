import { projectFor, type Context } from '../../context.js';
import type { Project, Session, User } from '../../models.js';
import { runDeliveryChecks } from '../review/checks.js';
import {
  boostChallengePrompt, boostChecksFailedPrompt, boostInvestigatePrompt,
  boostVerifyPrompt, formatReworkFeedback, parseBoostVerdict,
} from './prompts.js';
import {
  ensureChildUnarchived, findBoostRoundReviewer, getBoostChildSession, latestCompletedChildReport,
  retireBoostReadChild, runAndReadBoostChild, spawnBoostChild, waitForBoostChild, type BoostRunnerDeps,
} from './runner.js';
import { appendBoostEvent, type BoostPhase, type BoostRunRow } from './store.js';

const maxCheckRetries = 2;

export function setBoostPhase(context: Context, id: string, phase: BoostPhase, round: number): void {
  context.store.run(
    "UPDATE boost_runs SET phase=?,round=?,updated_at=datetime('now') WHERE id=?",
    phase, round, id,
  );
}

/** Phase 1: Deep root-cause investigation; reuses a completed explorer report or attaches to a live explorer on resume. */
export async function resolveBoostDiagnosis(
  deps: BoostRunnerDeps,
  options: {
    user: User; master: Session; main: Project; boostId: string; childIds: Set<string>;
    initialRow: BoostRunRow; tag: string; isResume: boolean; guidance?: string; signal: AbortSignal;
  },
): Promise<string> {
  const { user, master, main, boostId, childIds, initialRow, tag, isResume, guidance, signal } = options;
  const existing = getBoostChildSession(deps.context, initialRow.explorer_session_id);
  if (isResume && existing) {
    const checked = latestCompletedChildReport(deps.context, deps.tasks, existing.id);
    if (checked.completed) {
      appendBoostEvent(deps.context, boostId, {
        phase: 'investigating',
        role: 'explorer',
        round: 1,
        message: `复用已完成取证结论（${existing.agent_name}）`,
      });
      deps.publish(master.id);
      return checked.report;
    }
    const runningTask = deps.tasks.running(existing.id)[0];
    if (runningTask && deps.context.agents.isBusy(existing.id)) {
      childIds.add(existing.id);
      setBoostPhase(deps.context, boostId, 'investigating', 1);
      appendBoostEvent(deps.context, boostId, {
        phase: 'investigating',
        role: 'explorer',
        round: 1,
        message: `接入仍在运行中的取证子对话 ${existing.agent_name}`,
      });
      deps.publish(master.id);
      const diagnosis = await waitForBoostChild(deps, user, existing, runningTask.id, signal);
      retireBoostReadChild(deps.context, user, existing.id);
      appendBoostEvent(deps.context, boostId, { phase: 'investigating', role: 'explorer', round: 1, message: '根因取证完成，进入隔离实施阶段' });
      return diagnosis;
    }
  }

  setBoostPhase(deps.context, boostId, 'investigating', 1);
  const explorer = await spawnBoostChild(deps, user, master, main, {
    name: `boost-exp-${tag}`,
    profile: 'explorer',
    access: 'read',
    isolation: 'shared',
    ephemeral: true,
    prompt: initialRow.problem,
  });
  childIds.add(explorer.id);
  deps.context.store.run("UPDATE boost_runs SET explorer_session_id=?,updated_at=datetime('now') WHERE id=?", explorer.id, boostId);
  appendBoostEvent(deps.context, boostId, { phase: 'investigating', role: 'explorer', round: 1, message: `已派发 ${explorer.agent_name} 深度取证` });
  deps.publish(master.id);

  const diagnosis = await runAndReadBoostChild(deps, user, master, explorer, boostInvestigatePrompt(initialRow.problem, guidance), signal);
  retireBoostReadChild(deps.context, user, explorer.id);
  if (signal.aborted) throw new Error('已取消');
  appendBoostEvent(deps.context, boostId, { phase: 'investigating', role: 'explorer', round: 1, message: '根因取证完成，进入隔离实施阶段' });
  return diagnosis;
}

/** Reuses the existing coder session and worktree if still live; otherwise spawns a fresh isolated coder. */
export async function ensureBoostCoder(
  deps: BoostRunnerDeps,
  options: {
    user: User; master: Session; main: Project; boostId: string; childIds: Set<string>;
    initialRow: BoostRunRow; tag: string;
  },
): Promise<{ coder: Session; reused: boolean }> {
  const { user, master, main, boostId, childIds, initialRow, tag } = options;
  const existing = getBoostChildSession(deps.context, initialRow.coder_session_id);
  const existingProject = existing
    ? deps.context.store.get<Pick<Project, 'id' | 'sync_status'>>('SELECT id,sync_status FROM projects WHERE id=?', existing.project_id)
    : undefined;
  if (existing && existingProject && (existing.agent_isolation !== 'worktree' || existingProject.sync_status !== 'DORMANT')) {
    const restored = await ensureChildUnarchived(deps.context, user, existing);
    childIds.add(restored.id);
    return { coder: restored, reused: true };
  }
  const coder = await spawnBoostChild(deps, user, master, main, {
    name: `boost-code-${tag}`,
    profile: 'coder',
    access: 'write',
    isolation: 'worktree',
    ephemeral: false,
    prompt: initialRow.problem,
  });
  childIds.add(coder.id);
  deps.context.store.run("UPDATE boost_runs SET coder_session_id=?,updated_at=datetime('now') WHERE id=?", coder.id, boostId);
  return { coder, reused: false };
}

export function coderCompletedBoostRound(
  deps: Pick<BoostRunnerDeps, 'context' | 'tasks'>,
  coder: Session,
  masterId: string,
  tag: string,
  round: number,
): boolean {
  const latest = latestCompletedChildReport(deps.context, deps.tasks, coder.id);
  if (!latest.completed || !latest.task) return false;
  if (round <= 1) return true;
  if (latest.task.prompt.includes(`(round ${round})`)) return true;
  const prevVerifier = findBoostRoundReviewer(deps.context, masterId, tag, 'ver', round - 1, null);
  const prevChallenger = findBoostRoundReviewer(deps.context, masterId, tag, 'chal', round - 1, null);
  const prevTimes = [prevVerifier, prevChallenger]
    .map(session => session ? deps.tasks.latest(session.id)?.finished_at : null)
    .filter((value): value is string => !!value);
  if (!prevTimes.length) return false;
  const latestPrev = prevTimes.sort().at(-1)!;
  return latest.task.created_at >= latestPrev;
}

export function reconstructBoostReworkFeedback(
  deps: Pick<BoostRunnerDeps, 'context' | 'tasks'>,
  masterId: string,
  tag: string,
  prevRound: number,
): string | undefined {
  const prevVer = findBoostRoundReviewer(deps.context, masterId, tag, 'ver', prevRound, null);
  const prevChal = findBoostRoundReviewer(deps.context, masterId, tag, 'chal', prevRound, null);
  const verReport = latestCompletedChildReport(deps.context, deps.tasks, prevVer?.id ?? null);
  const chalReport = latestCompletedChildReport(deps.context, deps.tasks, prevChal?.id ?? null);
  if (!verReport.completed && !chalReport.completed) return undefined;
  const verText = verReport.completed ? verReport.report : '';
  const chalText = chalReport.completed ? chalReport.report : '';
  const emptyVerdict = { verdict: 'PASS' as const, blockers: [], highs: [], mediums: [], lows: [], summary: '', parsed: true };
  const verVerdict = verText ? parseBoostVerdict(verText) : emptyVerdict;
  const chalVerdict = chalText ? parseBoostVerdict(chalText) : emptyVerdict;
  const feedback = formatReworkFeedback(verVerdict, chalVerdict, verText, chalText);
  return feedback.trim() || undefined;
}

export async function runBoostChecksWithFix(
  deps: BoostRunnerDeps,
  options: {
    user: User; master: Session; coder: Session; boostId: string; round: number;
    checksCommand: string | null; signal: AbortSignal; onReport: (report: string) => void;
  },
): Promise<string | undefined> {
  const { user, master, coder, boostId, round, checksCommand, signal, onReport } = options;
  if (!checksCommand) return undefined;
  const coderProject = projectFor(deps.context, coder.project_id, user.id);
  for (let attempt = 0; attempt <= maxCheckRetries; attempt++) {
    appendBoostEvent(deps.context, boostId, { phase: 'implementing', role: 'checks', round, message: `执行交付检查：${checksCommand}` });
    deps.publish(master.id);
    const outcome = await runDeliveryChecks(deps.context, coderProject, checksCommand, signal);
    if (signal.aborted) throw new Error('已取消');
    if (outcome.ok) {
      appendBoostEvent(deps.context, boostId, { phase: 'implementing', role: 'checks', round, message: `交付检查通过（${outcome.seconds}s）` });
      return `Passed \`${checksCommand}\` in ${outcome.seconds}s.`;
    }
    appendBoostEvent(deps.context, boostId, {
      phase: 'implementing',
      role: 'checks',
      round,
      message: `交付检查失败（exit ${outcome.exitCode}）${attempt < maxCheckRetries ? '，退回编码返工' : ''}`,
    });
    deps.publish(master.id);
    if (attempt >= maxCheckRetries) {
      return `Failed \`${checksCommand}\` (exit ${outcome.exitCode}):\n${outcome.output.slice(-2000)}`;
    }
    onReport(await runAndReadBoostChild(deps, user, master, coder, boostChecksFailedPrompt(checksCommand, outcome), signal));
  }
  return undefined;
}

/** Runs independent Verifier and Challenger in parallel via allSettled, reusing either completed side on resume. */
export async function runBoostChallengeRound(
  deps: BoostRunnerDeps,
  options: {
    user: User; master: Session; main: Project; childIds: Set<string>; boostId: string; tag: string;
    problem: string; diagnosis: string; round: number; branch: string | null; base: string | null; checksNote?: string;
    existingVerifier?: Session; existingChallenger?: Session; signal: AbortSignal;
  },
): Promise<{ verifierText: string; challengerText: string }> {
  const { user, master, main, childIds, boostId, tag, problem, diagnosis, round, branch, base, checksNote, signal } = options;

  const resolveSide = async (
    kind: 'ver' | 'chal',
    role: 'verifier' | 'challenger',
    column: 'verifier_session_id' | 'challenger_session_id',
    existing: Session | undefined,
    prompt: string,
  ): Promise<{ text: string; reused: boolean }> => {
    if (existing) {
      const checked = latestCompletedChildReport(deps.context, deps.tasks, existing.id);
      if (checked.completed) {
        appendBoostEvent(deps.context, boostId, {
          phase: 'challenging',
          role,
          round,
          message: `复用已完成${role === 'verifier' ? '常规验收' : '对抗反证'}结果（${existing.agent_name}）`,
        });
        deps.publish(master.id);
        return { text: checked.report, reused: true };
      }
      const liveTask = deps.tasks.running(existing.id)[0];
      if (liveTask && deps.context.agents.isBusy(existing.id)) {
        childIds.add(existing.id);
        appendBoostEvent(deps.context, boostId, {
          phase: 'challenging',
          role,
          round,
          message: `接入仍在运行的 ${existing.agent_name}`,
        });
        deps.publish(master.id);
        const text = await waitForBoostChild(deps, user, existing, liveTask.id, signal);
        retireBoostReadChild(deps.context, user, existing.id);
        return { text, reused: false };
      }
    }

    const child = await spawnBoostChild(deps, user, master, main, {
      name: `boost-${kind}-${tag}-r${round}`,
      profile: role,
      access: 'read',
      isolation: 'shared',
      ephemeral: true,
      prompt: problem,
    });
    childIds.add(child.id);
    deps.context.store.run(`UPDATE boost_runs SET ${column}=?,updated_at=datetime('now') WHERE id=?`, child.id, boostId);
    appendBoostEvent(deps.context, boostId, {
      phase: 'challenging',
      role,
      round,
      message: `启动${role === 'verifier' ? '独立验收' : '对抗反证'}（${child.agent_name}）`,
    });
    deps.publish(master.id);
    const text = await runAndReadBoostChild(deps, user, master, child, prompt, signal);
    retireBoostReadChild(deps.context, user, child.id);
    return { text, reused: false };
  };

  const [verifierResult, challengerResult] = await Promise.allSettled([
    resolveSide('ver', 'verifier', 'verifier_session_id', options.existingVerifier, boostVerifyPrompt(problem, branch, base, checksNote)),
    resolveSide('chal', 'challenger', 'challenger_session_id', options.existingChallenger, boostChallengePrompt(problem, branch, base, diagnosis)),
  ]);

  if (signal.aborted) throw new Error('已取消');
  if (verifierResult.status === 'fulfilled' && !verifierResult.value.reused) {
    const verdict = parseBoostVerdict(verifierResult.value.text);
    appendBoostEvent(deps.context, boostId, { phase: 'challenging', role: 'verifier', round, message: `Verifier：${verdict.verdict} — ${verdict.summary}` });
  }
  if (challengerResult.status === 'fulfilled' && !challengerResult.value.reused) {
    const verdict = parseBoostVerdict(challengerResult.value.text);
    appendBoostEvent(deps.context, boostId, { phase: 'challenging', role: 'challenger', round, message: `Challenger：${verdict.verdict} — ${verdict.summary}` });
  }
  if (verifierResult.status === 'rejected') throw verifierResult.reason;
  if (challengerResult.status === 'rejected') throw challengerResult.reason;
  return { verifierText: verifierResult.value.text, challengerText: challengerResult.value.text };
}
