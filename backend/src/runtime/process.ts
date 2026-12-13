import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import type { CommandResult } from './types.js';

interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBytes?: number;
  input?: string;
  signal?: AbortSignal;
}

// An allowlist, so secrets loaded into the Hub's environment never reach child processes.
const childVariables = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SSL_CERT_FILE', 'SSL_CERT_DIR'];

export function childEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of childVariables) if (process.env[name]) environment[name] = process.env[name];
  return {...environment, ...extra};
}

export async function atomicWrite(path: string, content: string, mode = 0o600): Promise<void> {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, content, {mode, flag: 'wx'});
    await rename(temporary, path);
  } finally { await rm(temporary, {force: true}); }
}

export function runCommand(binary: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const abortError = () => (options.signal?.reason instanceof Error
      ? options.signal.reason
      : new Error(typeof options.signal?.reason === 'string' ? options.signal.reason : `${binary} 已中止`));
    if (options.signal?.aborted) return reject(abortError());
    const child = spawn(binary, args, {
      cwd: options.cwd, env: options.env ?? childEnvironment(),
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true,
    });
    if (options.input !== undefined) {
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(options.input);
    }
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const terminate = (signal: NodeJS.Signals = 'SIGKILL') => {
      if (child.pid) {
        try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      failure ??= abortError();
      terminate('SIGTERM');
      killTimer = setTimeout(() => terminate('SIGKILL'), 1000);
      killTimer.unref();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      failure = new Error(`${binary} 执行超时`);
      terminate();
    }, options.timeout ?? 30_000);
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxBytes ?? 8 * 1024 * 1024)) {
        failure = new Error(`${binary} 输出超过大小限制`);
        terminate();
      } else target.push(chunk);
    };
    child.stdout!.on('data', collect(output));
    child.stderr!.on('data', collect(errors));
    child.on('error', error => { cleanup(); reject(error); });
    child.on('close', code => {
      cleanup();
      if (failure) return reject(failure);
      resolve({stdout: Buffer.concat(output).toString(), stderr: Buffer.concat(errors).toString(), code: code ?? 1});
    });
  });
}

export async function checkedCommand(binary: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
  const result = await runCommand(binary, args, options);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || `${binary} 退出码 ${result.code}`).trim().slice(0, 4000));
  return result;
}
