import { z } from 'zod';
import type { MonitorProbeOutcome } from './probe.js';

export const monitorProbeModes = ['always', 'on_failure', 'on_change'] as const;
export type MonitorProbeMode = typeof monitorProbeModes[number];
export type MonitorVerdictStatus = 'ok' | 'alert' | 'done';

export interface MonitorVerdict {
  status: MonitorVerdictStatus;
  summary: string;
  action?: string;
}

const statusAliases: Record<string, MonitorVerdictStatus> = {
  normal: 'ok', healthy: 'ok', silent: 'ok', pass: 'ok', running: 'ok',
  warn: 'alert', warning: 'alert', error: 'alert', fail: 'alert', failed: 'alert', stalled: 'alert', escalate: 'alert',
  complete: 'done', completed: 'done', finished: 'done', resolved: 'done',
};

const verdictSchema = z.object({
  status: z.string().trim().toLowerCase().transform(value => statusAliases[value] ?? value).pipe(z.enum(['ok', 'alert', 'done'])),
  summary: z.string().trim().max(2000).default(''),
  action: z.string().trim().max(2000).optional(),
});

const attribute = (value: string) => value.replace(/["<>\n]/g, ' ').slice(0, 200);
const clip = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit)}\n[... ${text.length - limit} characters omitted]`;

const verdictFormat = `End your response with this block, exactly once:
<monitor_verdict>
{"status": "ok", "summary": "concise factual status in 1-2 sentences", "action": "optional recommended action for master when alert or done"}
</monitor_verdict>
- status "ok": target is healthy / progressing normally, OR nothing worsened since the last alert already sent to the master. The Hub keeps this check silent and does NOT wake the master.
- status "alert": concrete anomaly, stall, failure, crash, resource problem, or milestone that requires the master agent's attention now.
- status "done": the monitored job/process/goal has definitively finished (succeeded or terminated permanently) and monitoring should end.`;

/** Extracts the last <monitor_verdict> block from a monitor child's reply. */
export function parseMonitorVerdict(text: string): MonitorVerdict | undefined {
  const blocks = [...text.matchAll(/<monitor_verdict>([\s\S]*?)<\/monitor_verdict>/gi)];
  const raw = blocks.at(-1)?.[1]?.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (!raw) return undefined;
  try {
    const parsed = verdictSchema.parse(JSON.parse(raw));
    return { status: parsed.status, summary: parsed.summary, ...(parsed.action ? { action: parsed.action } : {}) };
  } catch {
    return undefined;
  }
}

export function monitorCheckPrompt(input: {
  name: string;
  goal: string;
  checkNumber: number;
  maxChecks: number;
  intervalSeconds: number;
  probeCommand: string | null;
  probeResult?: MonitorProbeOutcome;
  previousSummary: string | null;
  lastAlertSummary: string | null;
  orchestrationSnapshot: string[];
}): string {
  const sections: string[] = [
    `Background monitor "${input.name}" — check #${input.checkNumber}/${input.maxChecks} (interval: ${input.intervalSeconds}s). Do not modify any project files, and do not start your own schedule timers: the Hub schedules your next check automatically.`,
    `## Monitoring Goal\n${clip(input.goal, 6000)}`,
  ];
  if (input.previousSummary) {
    sections.push(`## Previous Check Baseline\n${clip(input.previousSummary, 1500)}`);
  }
  if (input.lastAlertSummary) {
    sections.push(`## Last Alert Already Sent To Master\n${clip(input.lastAlertSummary, 1500)}\nAvoid repeating the same alert if nothing has worsened or changed; emit status="ok" while waiting for recovery unless a new issue appears.`);
  }
  if (input.probeCommand && input.probeResult) {
    sections.push([
      `## Hub Probe Result (\`${input.probeCommand}\`)`,
      `Exit code: ${input.probeResult.exitCode} (${input.probeResult.seconds}s)`,
      input.probeResult.output
        ? `<probe_output>\n${clip(input.probeResult.output, 8000)}\n</probe_output>`
        : '(no output)',
    ].join('\n'));
  }
  if (input.orchestrationSnapshot.length) {
    sections.push(`## Master Orchestration Snapshot\n${input.orchestrationSnapshot.join('\n')}`);
  }
  sections.push(
    'Inspect only what is needed to verify the goal against the previous baseline. Be concise and factual.',
    verdictFormat,
  );
  return sections.join('\n\n');
}

export function monitorMasterReport(input: {
  name: string;
  monitorAgent: string | null;
  status: 'alert' | 'done' | 'error';
  checksRun: number;
  maxChecks: number;
  alertCount: number;
  summary: string;
  action?: string;
  detail?: string;
  rawReport?: string;
}): string {
  const lines = [
    `Status: ${input.status} (check ${input.checksRun}/${input.maxChecks}, alerts: ${input.alertCount})`,
    `Summary: ${input.summary}`,
  ];
  if (input.action) lines.push(`Recommended action: ${input.action}`);
  if (input.detail) lines.push(`Note: ${input.detail}`);
  if (input.rawReport && input.rawReport.trim()) {
    const cleaned = input.rawReport.replace(/<monitor_verdict>[\s\S]*?<\/monitor_verdict>/gi, '').trim();
    if (cleaned && cleaned !== input.summary.trim()) {
      lines.push('', clip(cleaned, 3500));
    }
  }
  if (input.monitorAgent) {
    lines.push('', `Full monitor log is in child session "${input.monitorAgent}" (use read_agent if deeper detail is needed).`);
  }
  return `<clinavat_monitor_report monitor="${attribute(input.name)}" agent="${attribute(input.monitorAgent ?? '')}" status="${input.status}" check="${input.checksRun}/${input.maxChecks}">\n${lines.join('\n')}\n</clinavat_monitor_report>`;
}
