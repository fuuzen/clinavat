import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionHost } from '../execution/types.js';
import { atomicWrite, runCommand } from './process.js';
import type { DevHost } from './types.js';

export interface SshHandshakeOptions {
  userId: string;
  configPath: string;
  existingKnownHostsPath: string;
  host: DevHost;
  alias: string;
  jumps?: DevHost[];
  jumpAliases?: string[];
  sshBinary: string;
  sshKeygenBinary: string;
  execution?: ExecutionHost;
  containerKnownHostsPath?: string;
}

export interface SshHandshakeResult {
  knownHostsContent: string;
  hostLines: string[];
  jumpLines: string[];
  fingerprint: string;
  jumpFingerprint?: string;
  jumpFingerprints?: string[];
}

export function endpointAddress(endpoint: DevHost): string {
  return `${endpoint.username}@${endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`;
}

function knownHostsTarget(endpoint: DevHost): string {
  return endpoint.port === 22 ? endpoint.host : `[${endpoint.host}]:${endpoint.port}`;
}

export function fingerprintBuffers(keys: Buffer[]): string {
  return keys
    .map(key => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`)
    .join(', ');
}

export function parseKnownHostKeyLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#') && !line.startsWith('@'));
}

export function keyBuffersFromLines(lines: string[]): Buffer[] {
  return lines
    .map(line => {
      const fields = line.split(/\s+/);
      return Buffer.from(fields[2] ?? '', 'base64');
    })
    .filter(key => key.length > 0);
}

export async function lookupKnownHostLines(sshKeygenBinary: string, knownHostsFile: string, endpoint: DevHost): Promise<string[]> {
  const result = await runCommand(sshKeygenBinary, ['-F', knownHostsTarget(endpoint), '-f', knownHostsFile], { timeout: 10_000 });
  if (result.code !== 0) return [];
  return parseKnownHostKeyLines(result.stdout);
}

function jumpLabel(index: number, total: number): string {
  return total > 1 ? `第 ${index + 1} 级跳板机` : '跳板机';
}

function isForwardingFailure(output: string): boolean {
  return /stdio forwarding failed|administratively prohibited/i.test(output);
}

function formatHandshakeError(heading: string, output: string, hint = ''): Error {
  return new Error(`${heading}：\n${output}${hint}`);
}

const jumpExitCodeBase = 20;

const handshakeScript = [
  'set -u',
  'ssh_bin="$1"',
  'existing_kh="$2"',
  'kh="$3"',
  'cfg="$4"',
  'target_alias="$5"',
  'shift 5',
  'ctl_dir="$(mktemp -d /tmp/clinavat-probe-XXXXXX)" || exit 12',
  'ctls=()',
  'cleanup() {',
  '  if [ "${#ctls[@]}" -gt 0 ]; then',
  '    for entry in "${ctls[@]}"; do',
  '      ctl="${entry%%|*}"',
  '      alias="${entry#*|}"',
  '      "$ssh_bin" -F "$cfg" -o "ControlPath=$ctl" -O exit "$alias" </dev/null >/dev/null 2>&1 || true',
  '    done',
  '  fi',
  '  rm -rf -- "$ctl_dir"',
  '  rm -f -- "$kh"',
  '}',
  'trap cleanup EXIT',
  'umask 077',
  'if [ -r "$existing_kh" ]; then',
  '  cp -- "$existing_kh" "$kh" || exit 12',
  'else',
  '  : > "$kh" || exit 12',
  'fi',
  'chmod 600 "$kh" 2>/dev/null || true',
  'idx=0',
  'for jump_alias in "$@"; do',
  '  ctl="$ctl_dir/j${idx}.ctl"',
  '  err="$ctl_dir/j${idx}.err"',
  '  ctls+=("${ctl}|${jump_alias}")',
  '  # Use -N (no remote session channel) with ControlMaster + -f so forwarding-only jump hosts (e.g. MaxSessions 0) succeed.',
  '  if ! "$ssh_bin" -F "$cfg" -o ControlMaster=yes -o "ControlPath=$ctl" -o ControlPersist=no \\',
  '      -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$kh" \\',
  '      -f -N "$jump_alias" </dev/null >/dev/null 2>"$err"; then',
  '    cat -- "$err" >&2',
  '    exit $((20 + idx))',
  '  fi',
  '  "$ssh_bin" -F "$cfg" -o "ControlPath=$ctl" -O exit "$jump_alias" </dev/null >/dev/null 2>&1 || true',
  '  rm -f -- "$ctl" "$err"',
  '  idx=$((idx + 1))',
  'done',
  'if ! "$ssh_bin" -F "$cfg" -o ControlMaster=no -o ControlPath=none \\',
  '    -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$kh" \\',
  '    "$target_alias" \'exit 0\' </dev/null >/dev/null; then',
  '  exit 11',
  'fi',
  'cat -- "$kh"',
].join('\n') + '\n';

async function extractHandshakeResult(
  sshKeygenBinary: string,
  knownHostsContent: string,
  host: DevHost,
  jumps: DevHost[],
): Promise<SshHandshakeResult> {
  const hostTempKh = join(tmpdir(), `clinavat-kh-${randomUUID()}.kh`);
  try {
    await writeFile(hostTempKh, knownHostsContent, { mode: 0o600, flag: 'wx' });
    const hostLines = await lookupKnownHostLines(sshKeygenBinary, hostTempKh, host);
    const perJumpLines = await Promise.all(jumps.map(jump => lookupKnownHostLines(sshKeygenBinary, hostTempKh, jump)));
    const jumpLines = perJumpLines.flat();
    const jumpFingerprints = perJumpLines.map(lines => fingerprintBuffers(keyBuffersFromLines(lines)));
    return {
      knownHostsContent,
      hostLines,
      jumpLines,
      fingerprint: fingerprintBuffers(keyBuffersFromLines(hostLines)),
      ...(jumpFingerprints.length ? { jumpFingerprint: jumpFingerprints[0], jumpFingerprints } : {}),
    };
  } finally {
    await rm(hostTempKh, { force: true });
  }
}

export function temporaryContainerKnownHostsPath(prefix: 'probe' | 'connect'): string {
  return `/tmp/clinavat-${prefix}-${randomBytes(8).toString('hex')}.kh`;
}

function throwHandshakeScriptFailure(code: number, stderr: string, stdout: string, host: DevHost, jumps: DevHost[]): never {
  const output = (stderr || `ssh 退出码 ${code}`).trim().slice(0, 4000);
  if (code >= jumpExitCodeBase && code < jumpExitCodeBase + jumps.length) {
    const failedIndex = code - jumpExitCodeBase;
    const failedJump = jumps[failedIndex]!;
    const label = jumpLabel(failedIndex, jumps.length);
    const prevJump = failedIndex > 0 ? jumps[failedIndex - 1] : undefined;
    const prevLabel = failedIndex > 0 ? jumpLabel(failedIndex - 1, jumps.length) : undefined;
    // At LogLevel ERROR the previous jump host's refusal to open the forwarded connection is reported only as this line.
    const hint = prevJump && isForwardingFailure(output)
      ? `\n${prevLabel}（${endpointAddress(prevJump)}）已连接，但无法转发到${label}（${endpointAddress(failedJump)}），请确认目标地址和端口从上一级跳板机可达，且上一级跳板机允许端口转发。`
      : '';
    throw formatHandshakeError(
      `${label} ${endpointAddress(failedJump)} ${failedIndex > 0 ? '经前序跳板机连接失败' : '连接失败'}`,
      output,
      hint,
    );
  }
  if (code === 11) {
    const lastJump = jumps.length ? jumps[jumps.length - 1] : undefined;
    const lastLabel = jumps.length ? jumpLabel(jumps.length - 1, jumps.length) : undefined;
    const hint = lastJump && isForwardingFailure(output)
      ? `\n${lastLabel}（${endpointAddress(lastJump)}）已连接，但无法访问开发机地址和端口，请确认开发机地址填写的是跳板机可访问的地址、端口已开放，且跳板机允许端口转发。`
      : '';
    throw formatHandshakeError(
      `开发机 ${endpointAddress(host)} ${jumps.length ? '经跳板机连接失败' : '连接失败'}`,
      output,
      hint,
    );
  }
  throw new Error((stderr || stdout || `SSH 探测失败（退出码 ${code}）`).trim().slice(0, 4000));
}

/**
 * Executes an isolated SSH handshake (never mutating the user's production known_hosts).
 * Verifies each jump hop in order using a non-session ControlMaster handshake (-N) before verifying the target host.
 */
export async function runIsolatedHandshake(options: SshHandshakeOptions): Promise<SshHandshakeResult> {
  const { userId, configPath, existingKnownHostsPath, host, alias, sshBinary, sshKeygenBinary, execution } = options;
  const jumps = options.jumps ?? [];
  const jumpAliases = options.jumpAliases ?? [];
  const timeout = 30_000 + jumps.length * 15_000;

  if (execution?.kind === 'vm') {
    await execution.ensureWorkspace(userId);
    const containerKh = options.containerKnownHostsPath ?? temporaryContainerKnownHostsPath('probe');
    const result = await execution.run(
      '/bin/bash',
      ['-c', handshakeScript, 'clinavat-ssh-handshake', 'ssh', existingKnownHostsPath, containerKh, configPath, alias, ...jumpAliases],
      { scope: { userId, paths: [] }, timeout },
    );
    if (result.code !== 0) throwHandshakeScriptFailure(result.code, result.stderr, result.stdout, host, jumps);
    return extractHandshakeResult(sshKeygenBinary, result.stdout, host, jumps);
  }

  const hostKh = options.containerKnownHostsPath ?? join(tmpdir(), `clinavat-probe-${randomUUID()}.kh`);
  try {
    const result = await runCommand(
      '/bin/bash',
      ['-c', handshakeScript, 'clinavat-ssh-handshake', sshBinary, existingKnownHostsPath, hostKh, configPath, alias, ...jumpAliases],
      { timeout },
    );
    if (result.code !== 0) throwHandshakeScriptFailure(result.code, result.stderr, result.stdout, host, jumps);
    return extractHandshakeResult(sshKeygenBinary, result.stdout, host, jumps);
  } finally {
    await rm(hostKh, { force: true });
  }
}

const knownHostsLocks = new Map<string, Promise<void>>();

/** Merges verified known_hosts lines into the user's production known_hosts file atomically. */
export async function mergeKnownHostLines(knownHostsPath: string, newLines: string[]): Promise<void> {
  if (!newLines.length) return;
  const previous = knownHostsLocks.get(knownHostsPath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  knownHostsLocks.set(knownHostsPath, previous.then(() => current, () => current));
  await previous;
  try {
    const existing = await readFile(knownHostsPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const existingLines = new Set(existing.split('\n').map(line => line.trim()).filter(Boolean));
    const additions = newLines.filter(line => line.trim() && !existingLines.has(line.trim()));
    if (!additions.length) return;
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
    await atomicWrite(knownHostsPath, `${prefix}${additions.join('\n')}\n`, 0o600);
  } finally {
    release();
    if (knownHostsLocks.get(knownHostsPath) === current) knownHostsLocks.delete(knownHostsPath);
  }
}
