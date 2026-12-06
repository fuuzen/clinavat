import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Context } from '../../context.js';
import type { Project } from '../../models.js';
import { execGitShell, isClientProject, shellQuote } from '../worktrees/git-shell.js';
import { orchestrationConstants } from '../limits.js';

export interface MonitorProbeOutcome {
  ok: boolean;
  exitCode: number;
  output: string;
  seconds: number;
  signature: string;
}

const probeOutputBytes = 12 * 1024;

function normalizeSignature(exitCode: number, output: string): string {
  const normalized = output.trim().replace(/\r\n/g, '\n');
  return createHash('sha256').update(`${exitCode}\0${normalized}`).digest('hex').slice(0, 24);
}

/** Extracts a compact 1–2 line tail preview from probe output for silent-skip summaries. */
export function summarizeProbeOutput(output: string, maxChars = 180): string {
  const lines = output
    .split(/\r\n|\n|\r/)
    .map(line => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
  if (!lines.length) return '';
  const tail = lines.slice(-2).map(line => (line.length > 96 ? `${line.slice(0, 95)}…` : line));
  const joined = tail.join(' | ');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

/** Runs a lightweight read-only probe command in the project's execution host with abort support. */
export async function runMonitorProbe(
  context: Context,
  project: Project,
  directory: string | null,
  command: string,
  signal: AbortSignal,
): Promise<MonitorProbeOutcome> {
  const started = Date.now();
  const timeoutMs = orchestrationConstants.monitorProbeTimeoutMs;
  const seconds = () => Math.max(0, Math.round((Date.now() - started) / 1000));
  if (signal.aborted) {
    return { ok: false, exitCode: 143, output: '已取消', seconds: seconds(), signature: normalizeSignature(143, '已取消') };
  }
  const client = isClientProject(context, project);
  const isWinClient = client && (context.workspaces.clientPlatform(project.dev_host_id) === 'windows' || /^[A-Za-z]:[\\/]/.test(project.remote_path));
  const cwd = directory
    ? (isWinClient
      ? `${project.remote_path.replace(/[\\/]+$/, '')}\\${directory.replace(/\//g, '\\')}`
      : path.posix.join(project.remote_path, directory))
    : project.remote_path;
  if (client) {
    const cancelled = new Promise<{ exitCode: number; stdout: string; stderr: string }>(resolve =>
      signal.addEventListener('abort', () => resolve({ exitCode: 143, stdout: '', stderr: '已取消' }), { once: true }));
    const result = await Promise.race([
      context.clientWorkspaceAdapter.execCommand(project.dev_host_id, {
        cwd, command, waitMs: timeoutMs,
      }, timeoutMs).catch((error: unknown) => ({ exitCode: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) })),
      cancelled,
    ]);
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().slice(-probeOutputBytes);
    return { ok: result.exitCode === 0, exitCode: result.exitCode, output, seconds: seconds(), signature: normalizeSignature(result.exitCode, output) };
  }
  const pidFile = `\${TMPDIR:-/tmp}/clinavat-monitor-${randomUUID()}.pid`;
  const timeoutSec = Math.max(10, Math.floor(timeoutMs / 1000) - 5);
  const script = `log=$(mktemp); pidfile="${pidFile}"; stop="$pidfile.stop"
set +e
cd -- ${shellQuote(cwd)} || exit 1
if [ -e "$stop" ]; then rm -f -- "$stop" "$log"; exit 143; fi
limit=''
if command -v timeout >/dev/null 2>&1; then limit="timeout -k 5 ${timeoutSec}"; fi
if command -v setsid >/dev/null 2>&1; then setsid $limit bash -lc ${shellQuote(command)} >"$log" 2>&1 & else $limit bash -lc ${shellQuote(command)} >"$log" 2>&1 & fi
pid=$!
printf '%s' "$pid" >"$pidfile"
wait "$pid"
code=$?
tail -c ${probeOutputBytes} "$log"
rm -f -- "$log" "$pidfile"
exit $code`;
  const cancel = () => {
    void execGitShell(context, project, `pidfile="${pidFile}"; : >"$pidfile.stop"
for i in 1 2 3 4 5; do [ -f "$pidfile" ] && break; sleep 1; done
p=$(cat "$pidfile" 2>/dev/null) || { rm -f -- "$pidfile.stop"; exit 0; }
rm -f -- "$pidfile.stop"
kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true`, 20_000).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const result = await execGitShell(context, project, script, timeoutMs)
    .catch((error: unknown) => ({ code: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) }))
    .finally(() => signal.removeEventListener('abort', cancel));
  const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`.trim().slice(-probeOutputBytes);
  return { ok: result.code === 0, exitCode: result.code, output, seconds: seconds(), signature: normalizeSignature(result.code, output) };
}
