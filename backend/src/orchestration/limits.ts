import { z } from 'zod';
import type { Store } from '../database.js';

const count = (min: number, max: number) => z.number().int().min(min, `不能少于 ${min}`).max(max, `不能超过 ${max}`);

/** What a master agent may do with its children; administrators change these in the panel. */
export const orchestrationSettingsSchema = z.object({
  /** Children with a task in progress, per master and per user. */
  runningPerMaster: count(1, 16),
  runningPerUser: count(1, 64),
  /** Writing children that share the project directory, per master; their directories must not contain each other. */
  sharedWritersPerMaster: count(0, 8),
  /** Writing children in their own Git worktree, per master; each costs a mirror and a sync session. */
  worktreeWritersPerMaster: count(0, 8),
  /** Automatic report turns after the user's last message; later reports wait for the user. */
  reportTurnsPerMessage: count(1, 100),
  /** Participants of one discussion; they run at the same time, outside the per-master limit. */
  discussionParticipants: count(2, 8),
  /** Rounds a debate may take before it ends without agreement. */
  debateRounds: count(1, 10),
}).strict();
export type OrchestrationSettings = z.infer<typeof orchestrationSettingsSchema>;

export const orchestrationDefaults: OrchestrationSettings = {
  runningPerMaster: 4, runningPerUser: 8, sharedWritersPerMaster: 1, worktreeWritersPerMaster: 4, reportTurnsPerMessage: 20,
  discussionParticipants: 5, debateRounds: 4,
};

const rawRolloverTokens = process.env.CLINAVAT_SUPER_AUTO_ROLLOVER_TOKENS?.trim();
const configuredRolloverTokens = rawRolloverTokens ? Number(rawRolloverTokens) : NaN;
const rawRolloverRatio = process.env.CLINAVAT_SUPER_AUTO_ROLLOVER_RATIO?.trim();
const configuredRolloverRatio = rawRolloverRatio ? Number(rawRolloverRatio) : NaN;
const configuredBoostHardTimeoutMs = Number(process.env.CLINAVAT_BOOST_HARD_TIMEOUT_MS);
const configuredTeamworkHardTimeoutMs = Number(process.env.CLINAVAT_TEAMWORK_HARD_TIMEOUT_MS);

function boundedDurationMs(value: number, fallbackMs: number, minMs: number, maxMs: number): number {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(maxMs, Math.max(minMs, value)) : fallbackMs;
}

export const orchestrationConstants = {
  /** Optional hard token ceiling for Super Agent auto-rollover (unset by default so native CLI auto-compaction runs first). */
  superAutoRolloverTokens: Number.isSafeInteger(configuredRolloverTokens) && configuredRolloverTokens > 0
    ? Math.max(32_000, configuredRolloverTokens) : null,
  /** Ratio of model context window at which Super Agent falls back to auto-rollover when native compaction did not keep usage below it. */
  superAutoRolloverRatio: Number.isFinite(configuredRolloverRatio) && configuredRolloverRatio > 0 && configuredRolloverRatio < 1
    ? Math.min(0.99, Math.max(0.5, configuredRolloverRatio)) : 0.95,
  /** Fallback Super Agent auto-rollover token threshold when the model's context window is unknown. */
  superAutoRolloverFallbackTokens: 400_000,
  /** Max silence without observed progress or live background tasks before an orchestrated child is treated as stalled. */
  childInactivityTimeoutMs: 30 * 60_000,
  /** Interval between activity-fingerprint checks while waiting; task completion still wakes immediately. */
  childActivityCheckSliceMs: 60_000,
  /** Hard wall-clock ceiling for a single /boost subagent phase (default 6h, configurable via env). */
  boostHardTimeoutMs: boundedDurationMs(configuredBoostHardTimeoutMs, 6 * 60 * 60_000, 60 * 60_000, 72 * 60 * 60_000),
  /** Hard wall-clock ceiling for a single /teamwork subagent phase (default 12h, configurable via env). */
  teamworkHardTimeoutMs: boundedDurationMs(configuredTeamworkHardTimeoutMs, 12 * 60 * 60_000, 60 * 60_000, 72 * 60 * 60_000),
  /** Hard ceiling on total /boost rounds including Super Agent extra-round resumes. */
  maxBoostTotalRounds: 5,
  /** Hard ceiling on autonomous Super Agent resumes per /teamwork milestone before requiring manual intervention. */
  maxTeamworkAutoResumesPerMilestone: 2,
  /** A report longer than this is cut; the master can read the rest with read_agent. */
  reportCharacters: 16 * 1024,
  /** Compact report budget injected into a Super Agent's prompt; full text stays available via read_agent. */
  superReportCharacters: 6 * 1024,
  maxSuperReviewRounds: 2,
  /** Review rounds of all Hub-run loops on one coder since the user's last message. */
  maxLoopReviewRounds: 3,
  /** Automatic returns to the coder for failed delivery checks within one loop before it comes back to the master. */
  maxCheckRetries: 2,
  /** How long a loop waits for one review round. */
  reviewRoundTimeoutMs: 45 * 60_000,
  /** ask_peer calls each side of a review loop may make in one round. */
  peerQuestionsPerRound: 3,
  /** Compact per-statement budget injected into a Super Agent's discussion digest; full text stays via read_discussion. */
  superStatementCharacters: 2 * 1024,
  /** wait_agents returns after this at the latest; both CLIs keep a tool call open at least this long. */
  waitSeconds: 600,
  /** All wait_agents calls of one master turn together; past it the master should end the turn and take reports as messages. */
  waitBudgetPerTurnMs: 15 * 60_000,
  /** Reports finishing within this window reach the master as one message. */
  deliveryDelayMs: 2000,
  /**
   * Short grace period after a deferred child's background work finishes and its CLI becomes idle:
   * if the CLI does not start an autonomous follow-up turn within this window, deliver the report right away.
   */
  deferredIdleGraceMs: 5_000,
  /** Automatic retries when delivering a report to the master hits a transient lock/busy error. */
  deliveryRetryDelaysMs: [3_000, 6_000, 12_000] as readonly number[],
  /**
   * How long a child's report waits after its turn ends while its CLI still runs background work; it is sent as soon
   * as a later turn ends or the process exits, and after this with a note that the work was still running.
   */
  backgroundReportWaitMs: 30 * 60_000,
  /** Statements of the others in one participant's prompt, shared out so that shorter ones stay whole. */
  discussionPromptCharacters: 64 * 1024,
  /** Statements in the host's prompt when the host is not a Super Agent. */
  discussionHostCharacters: 48 * 1024,
  /** Statements in the saved record, which must fit one message. */
  discussionRecordCharacters: 80_000,
  /** Concurrent running Hub-managed monitors allowed per master conversation. */
  maxMonitorsPerMaster: 3,
  minMonitorIntervalSeconds: 30,
  maxMonitorIntervalSeconds: 86_400,
  defaultMonitorMaxChecks: 48,
  maxMonitorChecks: 200,
  monitorCheckTimeoutMs: 10 * 60_000,
  monitorProbeTimeoutMs: 60_000,
  monitorRolloverChecks: 10,
  monitorRolloverTokens: 80_000,
  monitorMaxConsecutiveErrors: 3,
} as const;

export class OrchestrationSettingsStore {
  private cached?: OrchestrationSettings;

  constructor(private readonly store: Store) {}

  view(): OrchestrationSettings {
    if (this.cached) return this.cached;
    const row = this.store.get<{ config: string }>('SELECT config FROM orchestration_settings WHERE id=1');
    // A stored value from an older version keeps what it has and takes today's defaults for the rest.
    const parsed = row ? orchestrationSettingsSchema.partial().safeParse(JSON.parse(row.config)) : undefined;
    this.cached = { ...orchestrationDefaults, ...(parsed?.success ? parsed.data : {}) };
    return this.cached;
  }

  update(settings: OrchestrationSettings): OrchestrationSettings {
    this.store.run(`INSERT INTO orchestration_settings(id,config) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET config=excluded.config`, JSON.stringify(orchestrationSettingsSchema.parse(settings)));
    this.cached = undefined;
    return this.view();
  }
}
