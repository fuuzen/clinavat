/**
 * Python wrapper executed by Antigravity's PreToolUse command hook.
 * Keeps child commands in their own process group, tees stdout/stderr to a tail-capped log file,
 * and watches for Hub-written `.stop` / `.abort` marker files so background tasks can be inspected
 * and terminated across VM/container boundaries without spending LLM turns.
 */
export const taskRunnerProgram = String.raw`
import json
import os
import signal
import subprocess
import sys
import threading
import time

LOG_MAX_BYTES = 128 * 1024
LOG_TRIM_BYTES = 96 * 1024
# The Hub treats a pid file that stops being refreshed as a runner killed before it could write its exit record.
HEARTBEAT_SECONDS = 5

def write_file(file_path, text):
    tmp = file_path + '.tmp.' + str(os.getpid())
    try:
        with open(tmp, 'w', encoding='utf-8') as handle:
            handle.write(text)
        os.replace(tmp, file_path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass

def append_log(log_path, lock, data):
    with lock:
        try:
            with open(log_path, 'ab') as handle:
                handle.write(data)
                size = handle.tell()
            if size > LOG_MAX_BYTES:
                with open(log_path, 'rb') as handle:
                    handle.seek(max(0, size - LOG_TRIM_BYTES))
                    tail = handle.read()
                tmp = log_path + '.trim.' + str(os.getpid())
                with open(tmp, 'wb') as handle:
                    handle.write(tail)
                os.replace(tmp, log_path)
        except Exception:
            pass

def pump_stream(pipe, target, log_path, lock):
    fd = pipe.fileno()
    try:
        while True:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            try:
                target.write(chunk)
                target.flush()
            except Exception:
                pass
            append_log(log_path, lock, chunk)
    except Exception:
        pass
    finally:
        try:
            pipe.close()
        except Exception:
            pass

def terminate_group(proc):
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    deadline = time.monotonic() + 2.0
    while proc.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

def main():
    if len(sys.argv) < 7:
        sys.stderr.write('clinavat-task-runner: invalid arguments\n')
        return 64
    task_dir, token, directory, shell, is_daemon, command = sys.argv[1:7]
    os.chdir(directory)
    if shell:
        argv = [shell, '--background', '-c', command] if is_daemon == '1' else [shell, '-c', command]
    else:
        argv = ['/bin/bash', '-c', command]

    pid_file = os.path.join(task_dir, token + '.pid')
    stop_file = os.path.join(task_dir, token + '.stop')
    abort_file = os.path.join(task_dir, '.abort')
    exit_file = os.path.join(task_dir, token + '.exit')
    log_file = os.path.join(task_dir, token + '.log')

    proc = subprocess.Popen(
        argv,
        stdin=sys.stdin,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    write_file(pid_file, str(proc.pid))

    log_lock = threading.Lock()
    threads = [
        threading.Thread(target=pump_stream, args=(proc.stdout, sys.stdout.buffer, log_file, log_lock), daemon=True),
        threading.Thread(target=pump_stream, args=(proc.stderr, sys.stderr.buffer, log_file, log_lock), daemon=True),
    ]
    for thread in threads:
        thread.start()

    stopped = False
    signal_requested = False

    def on_signal(_signum, _frame):
        nonlocal signal_requested
        signal_requested = True

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    exit_code = 0
    last_heartbeat = time.monotonic()
    try:
        while True:
            code = proc.poll()
            if code is not None:
                exit_code = code
                break
            if signal_requested or os.path.exists(stop_file) or os.path.exists(abort_file):
                stopped = True
                terminate_group(proc)
                code = proc.poll()
                exit_code = 143 if code is None else code
                break
            if time.monotonic() - last_heartbeat >= HEARTBEAT_SECONDS:
                last_heartbeat = time.monotonic()
                try:
                    os.utime(pid_file, None)
                except Exception:
                    pass
            time.sleep(0.2)
    finally:
        if proc.poll() is None:
            terminate_group(proc)
        for thread in threads:
            thread.join(timeout=1.0)
        write_file(exit_file, json.dumps({
            'exitCode': exit_code,
            'stopped': stopped,
            'finishedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        }))
        try:
            os.unlink(pid_file)
        except Exception:
            pass
    return 143 if stopped and exit_code == 0 else exit_code

if __name__ == '__main__':
    sys.exit(main())
`;

function parsePosixShellArgs(input: string): string[] | null {
  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < input.length) current += input[++i];
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (ch === '\\' && i + 1 < input.length) {
      current += input[++i];
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) return null;
  if (inToken) args.push(current);
  return args;
}

/** Extracts the original CommandLine when agy surfaces a PreToolUse-rewritten task runner invocation. */
export function unwrapTaskRunnerCommand(raw: string): string {
  if (!raw.includes('clinavat-task-runner.py')) return raw;
  const parts = parsePosixShellArgs(raw);
  if (!parts || parts.length < 9) return raw;
  if (parts[0] === 'python3' && parts[1] === '-I' && parts[2].endsWith('/clinavat-task-runner.py')) {
    return parts[8];
  }
  return raw;
}
