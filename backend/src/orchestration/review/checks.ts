import { randomUUID } from 'node:crypto';
import type { Context } from '../../context.js';
import type { Project } from '../../models.js';
import { execGitShell, isClientProject, shellQuote } from '../worktrees/git-shell.js';
import type { CheckOutcome } from './prompts.js';

const checksTimeoutMs = 15 * 60_000;
/** Bytes of the checks' combined output kept for the coder and the reviewer. */
const outputBytes = 16 * 1024;

/** The checks a loop runs when the master names none: the main project's delivery checks. */
export function projectChecks(context: Context, project: Project): string | null {
  const main = project.parent_project_id
    ? context.store.get<Pick<Project, 'review_checks'>>('SELECT review_checks FROM projects WHERE id=?', project.parent_project_id)
    : project;
  return main?.review_checks?.trim() || null;
}

/**
 * Runs the checks at the root of the coder's checkout, where its own commands run: the host, the dev host or the client.
 * An abort kills them on hosts with setsid, so they cannot change a worktree that is being merged or discarded.
 */
export async function runDeliveryChecks(context: Context, project: Project, command: string, signal: AbortSignal): Promise<CheckOutcome> {
  const started = Date.now();
  await context.workspaces.flush(project).catch(() => undefined);
  const seconds = () => Math.round((Date.now() - started) / 1000);
  if (signal.aborted) return { ok: false, exitCode: 143, output: '已取消', seconds: seconds() };
  if (isClientProject(context, project)) {
    // The client's command RPC cannot be cancelled: a stop returns at once and the command ends on its own timeout.
    const cancelled = new Promise<{ exitCode: number; stdout: string; stderr: string }>(resolve =>
      signal.addEventListener('abort', () => resolve({ exitCode: 143, stdout: '', stderr: '已取消' }), { once: true }));
    const result = await Promise.race([context.clientWorkspaceAdapter.execCommand(project.dev_host_id, {
      cwd: project.remote_path, command, waitMs: checksTimeoutMs,
    }, checksTimeoutMs).catch((error: unknown) => ({ exitCode: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) })), cancelled]);
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
    return { ok: result.exitCode === 0, exitCode: result.exitCode, output: output.slice(-outputBytes), seconds: seconds() };
  }
  const pidFile = `\${TMPDIR:-/tmp}/clinavat-checks-${randomUUID()}.pid`;
  // The inner timeout ends the checks themselves, which setsid takes out of reach of the outer command's timeout.
  const script = `log=$(mktemp); pidfile="${pidFile}"; stop="$pidfile.stop"
set +e
cd -- ${shellQuote(project.remote_path)} || exit 1
if [ -e "$stop" ]; then rm -f -- "$stop" "$log"; exit 143; fi
limit=''
if command -v timeout >/dev/null 2>&1; then limit="timeout -k 10 ${Math.floor(checksTimeoutMs / 1000) - 30}"; fi
if command -v setsid >/dev/null 2>&1; then setsid $limit bash -lc ${shellQuote(command)} >"$log" 2>&1 & else $limit bash -lc ${shellQuote(command)} >"$log" 2>&1 & fi
pid=$!
printf '%s' "$pid" >"$pidfile"
wait "$pid"
code=$?
tail -c ${outputBytes} "$log"
rm -f -- "$log" "$pidfile"
exit $code`;
  const cancel = () => {
    // The stop file keeps checks that have not started yet from starting; a started run is found by its pid file.
    void execGitShell(context, project, `pidfile="${pidFile}"; : >"$pidfile.stop"
for i in 1 2 3 4 5 6 7 8 9 10; do [ -f "$pidfile" ] && break; sleep 1; done
p=$(cat "$pidfile" 2>/dev/null) || exit 0
rm -f -- "$pidfile.stop"
kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true`, 30_000).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const result = await execGitShell(context, project, script, checksTimeoutMs)
    .catch((error: unknown) => ({ code: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) }))
    .finally(() => signal.removeEventListener('abort', cancel));
  const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`.trim();
  return { ok: result.code === 0, exitCode: result.code, output, seconds: seconds() };
}
