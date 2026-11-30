import { shellQuote, type WorkspaceProject } from './types.js';
import { relayedCommand, renderRemoteRunner } from './remote-paths.js';
import { detachGuard } from './detach-guard.js';
import { projectJobsFunction } from '../jobs/script.js';
import { barrierClientProgram } from '../execution/guest-scripts.js';

/**
 * How remote-shell waits for synchronization. `local`: Mutagen and the project lock are on the same machine.
 * `relay`: commands run in a slot machine while Mutagen runs in the user's workspace machine, so the Hub holds the
 * project lock and runs the flush on the command's behalf.
 */
export type BarrierMode = 'local' | 'relay';

const localBarrier = String.raw`
# A single CLI turn may issue parallel commands; keep both synchronization barriers in one critical section.
# A background command must not hold the lock for its whole life, or every later command would time out waiting.
if [[ "$background" == false ]]; then
  exec 9>"$LOCAL_ROOT/.bin/command.lock" || {
    printf '%s\n' 'remote-shell: unable to create the project command lock' >&2
    exit 73
  }
  flock -w 120 9 || {
    printf '%s\n' 'remote-shell: another project command is still running; lock acquisition timed out' >&2
    exit 75
  }
fi
flush_sync() {
  timeout --signal=TERM --kill-after=5s 120s "$MUTAGEN_BINARY" sync flush "$SYNC_NAME" >/dev/null || {
    timeout --signal=TERM --kill-after=2s 10s "$MUTAGEN_BINARY" sync list "$SYNC_NAME" >&2 || true
    printf '%s\n' 'remote-shell: synchronization barrier failed; execution stopped' >&2
    return 74
  }
}
# Mutagen skips symbolic links it cannot sync; tell the agent about the ones that appeared since the last command.
readonly skipped_links_template='{{range .}}{{range .Alpha.ScanProblems}}dev machine{{"\t"}}{{.Path}}{{"\t"}}{{.Error}}{{"\n"}}{{end}}{{range .Beta.ScanProblems}}local mirror{{"\t"}}{{.Path}}{{"\t"}}{{.Error}}{{"\n"}}{{end}}{{end}}'
report_skipped_links() {
  local known="$LOCAL_ROOT/.bin/skipped-links" listing fresh
  listing=$(timeout --signal=TERM --kill-after=2s 10s "$MUTAGEN_BINARY" sync list "$SYNC_NAME" --template "$skipped_links_template" 2>/dev/null \
    | grep -F $'\tinvalid symbolic link: ') || listing=''
  if [[ -s "$known" ]]; then fresh=$(grep -vxF -f "$known" <<<"$listing" || true); else fresh=$listing; fi
  printf '%s\n' "$listing" >"$known" 2>/dev/null || true
  [[ -n "$fresh" ]] || return 0
  printf '%s\n' "remote-shell: these symbolic links cannot be synced and are missing on the other side; only relative links that stay inside the project are synced. Recreate them with 'ln -sfr', or ask the user to add their build directory to the project's sync ignore rules:" >&2
  awk -F '\t' 'NR <= 5 { sub(/^invalid symbolic link: /, "", $3); printf "  %s (%s: %s)\n", $2, $1, $3 } END { if (NR > 5) printf "  and %d more\n", NR - 5 }' <<<"$fresh" >&2
}
barrier_begin() { flush_sync; }
barrier_end() { flush_sync && report_skipped_links; }
`;

// The connection stays open for the whole command: if this script dies, the Hub releases the project lock.
const relayBarrier = String.raw`
barrier_begin() {
  local mode=lock reply=''
  [[ "$background" == true ]] && mode=nolock
  coproc BARRIER { exec python3 -I -c "$BARRIER_CLIENT" "$SYNC_NAME" "$mode"; }
  read -r -u "\${BARRIER[0]}" reply || true
  [[ "$reply" == ready ]] && return 0
  printf 'remote-shell: synchronization barrier failed; execution stopped: %s\n' "\${reply:-relay closed}" >&2
  [[ "$reply" == *'lock acquisition timed out'* ]] && return 75
  return 74
}
barrier_end() {
  local reply=''
  printf 'end\n' >&"\${BARRIER[1]}"
  read -r -u "\${BARRIER[0]}" reply || true
  # The Hub may append a notice after a tab, such as symbolic links the command left unsynced.
  if [[ "$reply" == done || "$reply" == done$'\t'* ]]; then
    [[ "$reply" == done$'\t'* ]] && printf '%s\n' "\${reply#done$'\t'}" >&2
    return 0
  fi
  printf 'remote-shell: synchronization barrier failed after the command: %s\n' "\${reply:-relay closed}" >&2
  return 74
}
`.replaceAll('\\${', '${');

/** Parses the arguments a CLI passes to its shell; sets command_mode, background and command_text. */
const shellArguments = (name: string) => `command_mode=false
background=false
while (($#)); do
  case "$1" in
    --background) background=true; shift ;;
    -c|-lc|-cl) command_mode=true; shift; break ;;
    -l|--login|--noprofile|--norc) shift ;;
    *) printf '%s\\n' '${name}: unsupported shell arguments' >&2; exit 64 ;;
  esac
done
if [[ "$command_mode" == true ]]; then
  (($#)) || { printf '%s\\n' '${name}: missing command' >&2; exit 64; }
  command_text="$1"
  shift
  case "$command_text" in
    env|printenv|'export -p') exec /bin/bash -c "$command_text" "$@" ;;
  esac
fi
`;

/**
 * Runs the runner script in $runner on the SSH target with the directory in $directory, then the command, and sets
 * command_status. The login shell there may be fish, so the payload travels base64-encoded and only Bash decodes it.
 */
const sshExecution = (runner: string, directory: string) => `printf -v quoted_runner '%q' "$${runner}"
printf -v quoted_directory '%q' "$${directory}"
remote_command="bash -c $quoted_runner -- $quoted_directory $command_mode"
if [[ "$command_mode" == true ]]; then
  printf -v quoted_command '%q' "$command_text"
  remote_command+=" $quoted_command"
  for argument in "$@"; do
    printf -v quoted_argument '%q' "$argument"
    remote_command+=" $quoted_argument"
  done
  # CLIs run commands on a terminal, which ssh -T would turn into a pipe that never closes: programs that read a
  # non-terminal stdin, such as rg without a path, would wait forever. The command gets no input instead.
  if [[ -t 0 ]]; then
    remote_command+=' </dev/null'
    exec </dev/null
  fi
fi
# Project jobs record the conversation that started them, and the project they belong to.
for forwarded in CLINAVAT_SESSION_ID CLINAVAT_PROJECT_ROOT; do
  if [[ -n "\${!forwarded:-}" ]]; then
    printf -v quoted_value '%q' "\${!forwarded}"
    remote_command="$forwarded=$quoted_value $remote_command"
  fi
done
encoded_remote="$(printf '%s' "$remote_command" | base64 | tr -d '\\n')"
remote_entry="bash -c 'eval "
remote_entry+='"$(printf %s '
remote_entry+="$encoded_remote"
remote_entry+=' | base64 -d)"'
remote_entry+="'"
if [[ "$command_mode" == true ]]; then
  "$SSH_BINARY" -F "$SSH_CONFIG" -T "$SSH_TARGET" "$remote_entry"
  command_status=$?
else
  "$SSH_BINARY" -F "$SSH_CONFIG" -tt "$SSH_TARGET" "$remote_entry"
  command_status=$?
fi`;

// Runs on the host as the SSH user: $1 the absolute directory, $2 whether a command follows, then the command.
const hostRunner = String.raw`set -uo pipefail
command_cwd="$1"; command_mode="$2"; shift 2
cd -L -- "$command_cwd" || exit 72
export PWD="$command_cwd"
unset SSH_CLIENT SSH_CONNECTION SSH_TTY
[[ "$command_mode" == true ]] || exec /bin/bash -l
command_text="$1"; shift
${projectJobsFunction}
${relayedCommand}
run_relayed /bin/bash -l -c "$command_text" "$@"`;

export function renderRemoteShell(binaries: { ssh: string; mutagen: string }, project: WorkspaceProject, sshConfig: string, sshTarget: string,
  environment: NodeJS.ProcessEnv, barrier: BarrierMode = 'local'): string {
  const variables = {
    LOCAL_ROOT: project.local_path, REMOTE_RUNNER: renderRemoteRunner(project),
    SYNC_NAME: project.sync_name, SSH_CONFIG: sshConfig, SSH_TARGET: sshTarget,
    SSH_BINARY: binaries.ssh, MUTAGEN_BINARY: binaries.mutagen,
    MUTAGEN_DATA_DIRECTORY: environment.MUTAGEN_DATA_DIRECTORY ?? '',
    MUTAGEN_SSH_PATH: environment.MUTAGEN_SSH_PATH ?? '',
    ...(barrier === 'relay' ? { BARRIER_CLIENT: barrierClientProgram } : {}),
  };
  return `#!/bin/bash
set -uo pipefail
${Object.entries(variables).map(([key, value]) => `readonly ${key}=${shellQuote(value)}`).join('\n')}
export MUTAGEN_DATA_DIRECTORY MUTAGEN_SSH_PATH

${shellArguments('remote-shell')}
${detachGuard('remote-shell')}
local_cwd="$(pwd -P)" || exit 72
case "$local_cwd" in
  "$LOCAL_ROOT") relative_cwd='' ;;
  "$LOCAL_ROOT/"*) relative_cwd="\${local_cwd#"$LOCAL_ROOT/"}" ;;
  *) printf '%s\\n' 'remote-shell: working directory is outside the project' >&2; exit 72 ;;
esac

umask 077
${barrier === 'relay' ? relayBarrier : localBarrier}
barrier_begin || exit $?
${sshExecution('REMOTE_RUNNER', 'relative_cwd')}
barrier_end || exit 74
exit "$command_status"
`;
}

/**
 * Runs a local project's commands on the Hub's own machine. The CLI stays in the slot machine, where the project is
 * mounted at its real path, and each command goes back to the host over SSH in the same directory.
 */
export function renderHostShell(sshBinary: string, sshConfig: string, sshTarget: string): string {
  const variables = { HOST_RUNNER: hostRunner, SSH_CONFIG: sshConfig, SSH_TARGET: sshTarget, SSH_BINARY: sshBinary };
  return `#!/bin/bash
set -uo pipefail
${Object.entries(variables).map(([key, value]) => `readonly ${key}=${shellQuote(value)}`).join('\n')}

${shellArguments('host-shell')}
${detachGuard('host-shell')}
command_cwd="$(pwd -P)" || exit 72
${sshExecution('HOST_RUNNER', 'command_cwd')}
exit "$command_status"
`;
}

const clientExecBridgeProgram = String.raw`
import json, os, socket, sys
sock_path, project_id, cwd, bg, command = sys.argv[1:6]
# Read the project-scoped HMAC token from stdin so it never appears in /proc/*/cmdline or environ.
token = sys.stdin.readline().rstrip('\r\n')
conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
try:
    conn.connect(sock_path)
except OSError as err:
    sys.stderr.write('remote-shell: client barrier unavailable: ' + str(err) + '\n')
    sys.exit(74)
payload = {'op': 'client_exec', 'projectId': project_id, 'cwd': cwd, 'command': command, 'background': bg == 'true'}
if token:
    payload['token'] = token
stream = conn.makefile('rwb')
stream.write((json.dumps(payload) + '\n').encode('utf-8'))
stream.flush()
line = stream.readline()
if not line:
    sys.stderr.write('remote-shell: client barrier closed unexpectedly\n')
    sys.exit(74)
reply = json.loads(line)
if not reply.get('ok'):
    msg = str(reply.get('error') or 'client execution failed')
    sys.stderr.write('remote-shell: ' + msg + '\n')
    sys.exit(75 if 'lock acquisition timed out' in msg else 74)
if reply.get('stdout'):
    sys.stdout.write(reply['stdout'])
    sys.stdout.flush()
if reply.get('stderr'):
    sys.stderr.write(reply['stderr'])
    sys.stderr.flush()
if reply.get('notice'):
    sys.stderr.write(str(reply['notice']) + '\n')
    sys.stderr.flush()
sys.exit(int(reply.get('exitCode', 0)))
`;

/**
 * Renders `.bin/remote-shell` for Mode 2 (`mirrored`) client projects.
 * Sends `client_exec` over the Hub barrier socket (`/run/clinavat-relay/barrier.sock` in LXD or local Unix socket in process mode).
 */
export function renderClientRemoteShell(project: WorkspaceProject, socketPath: string, token?: string): string {
  const vmRoot = project.vm_path || project.local_path;
  const variables = {
    PROJECT_ID: project.id,
    LOCAL_ROOT: project.local_path,
    VM_ROOT: vmRoot,
    BARRIER_SOCKET: socketPath,
    BARRIER_TOKEN: token ?? '',
    CLIENT_EXEC_BRIDGE: clientExecBridgeProgram,
  };
  return `#!/bin/bash
set -uo pipefail
${Object.entries(variables).map(([key, value]) => `readonly ${key}=${shellQuote(value)}`).join('\n')}

${shellArguments('remote-shell')}
if [[ "$command_mode" != true ]]; then
  printf '%s\\n' 'remote-shell: interactive shell requires a command in client mirrored mode' >&2
  exit 64
fi
local_cwd="$(pwd -P)" || exit 72
case "$local_cwd" in
  "$VM_ROOT"|"$VM_ROOT/"*|"$LOCAL_ROOT"|"$LOCAL_ROOT/"*) ;;
  *) printf '%s\\n' 'remote-shell: working directory is outside the project' >&2; exit 72 ;;
esac
printf '%s\\n' "$BARRIER_TOKEN" | python3 -I -c "$CLIENT_EXEC_BRIDGE" "$BARRIER_SOCKET" "$PROJECT_ID" "$local_cwd" "$background" "$command_text"
exit $?
`;
}
