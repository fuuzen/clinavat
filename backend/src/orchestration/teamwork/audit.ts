import { randomUUID } from 'node:crypto';
import type { Project, Session, User } from '../../models.js';
import type { Context } from '../../context.js';
import type { AgentTasks } from '../tasks.js';
import { parseAuditVerdict, teamworkAuditPrompt } from './prompts.js';
import type {
  MilestoneAuditEntry, MilestoneAuditReport, TeamworkAuditRole,
  TeamworkMilestoneRow, TeamworkRunRow,
} from './store.js';

export interface AuditRunnerDeps {
  context: Context;
  tasks: AgentTasks;
  spawnReadChild: (user: User, master: Session, main: Project, name: string, profile: TeamworkAuditRole, prompt: string) => Promise<Session>;
  runAndRead: (user: User, master: Session, child: Session, prompt: string, signal: AbortSignal) => Promise<string>;
  retireReadChild: (user: User, childId: string) => void;
  trackChild: (childId: string) => void;
}

const auditRoles: readonly TeamworkAuditRole[] = ['critic', 'challenger', 'auditor'];

/**
 * Executes the three-gate independent audit (`critic` + `challenger` + `auditor`) for a Teamwork milestone.
 * Runs all three in parallel when concurrency limits allow, otherwise falls back seamlessly to batched execution.
 */
export async function runMilestoneAudit(
  deps: AuditRunnerDeps,
  options: {
    user: User;
    master: Session;
    main: Project;
    run: TeamworkRunRow;
    milestone: TeamworkMilestoneRow;
    round: number;
    branch: string | null;
    base: string | null;
    checksNote?: string;
    signal: AbortSignal;
  },
): Promise<MilestoneAuditReport> {
  const { user, master, main, run, milestone, round, branch, base, checksNote, signal } = options;
  const tag = run.id.slice(0, 6);
  const limits = deps.context.orchestrationSettings.view();
  const busyMaster = deps.tasks.busyChildren({ masterId: master.id }).length;
  const busyUser = deps.tasks.busyChildren({ userId: user.id }).length;
  const room = Math.min(limits.runningPerMaster - busyMaster, limits.runningPerUser - busyUser);
  const canParallelAll = room >= auditRoles.length;

  const runOne = async (role: TeamworkAuditRole): Promise<MilestoneAuditEntry> => {
    const prompt = teamworkAuditPrompt(role, run, milestone, branch, base, checksNote);
    const childName = `tw-m${milestone.seq}-${role.slice(0, 4)}-${tag}-r${round}-${randomUUID().slice(0, 4)}`.slice(0, 32);
    const child = await deps.spawnReadChild(user, master, main, childName, role, prompt);
    deps.trackChild(child.id);
    try {
      const text = await deps.runAndRead(user, master, child, prompt, signal);
      return parseAuditVerdict(role, child.id, text);
    } finally {
      deps.retireReadChild(user, child.id);
    }
  };

  let entries: MilestoneAuditEntry[];
  if (canParallelAll) {
    entries = await Promise.all(auditRoles.map(role => runOne(role)));
  } else {
    entries = [];
    for (const role of auditRoles) {
      if (signal.aborted) throw new Error('已取消');
      entries.push(await runOne(role));
    }
  }
  return {
    round,
    passed: entries.every(entry => entry.verdict === 'PASS'),
    entries,
  };
}
