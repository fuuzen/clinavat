import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AntigravityHome } from './setup.js';
import { unwrapTaskRunnerCommand } from './task-runner.js';

/** Resolves symlinks along existing ancestors while rejecting dangling symlinks. */
async function resolveExistingRealpath(candidate: string): Promise<string | null> {
  const missing: string[] = [];
  let cursor = path.resolve(candidate);
  while (true) {
    try {
      const actual = await realpath(cursor);
      return missing.length ? path.join(actual, ...missing.reverse()) : actual;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      if ((await lstat(cursor).catch(() => undefined))?.isSymbolicLink()) return null;
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export async function isStrictlyInBrain(brainRoot: string | undefined, cwd: string, target: string): Promise<boolean> {
  if (!brainRoot || !target || /[\0\r\n]/.test(target)) return false;
  const lexicalBrain = path.resolve(brainRoot);
  if ((await lstat(lexicalBrain).catch(() => undefined))?.isSymbolicLink()) return false;
  const realBrain = await resolveExistingRealpath(lexicalBrain);
  if (!realBrain) return false;
  const lexicalTarget = path.resolve(cwd, target);
  const realTarget = await resolveExistingRealpath(lexicalTarget);
  if (!realTarget) return false;
  const inLexical = isWithinRoot(lexicalBrain, lexicalTarget) || isWithinRoot(realBrain, lexicalTarget);
  return inLexical && isWithinRoot(realBrain, realTarget);
}

/**
 * Verifies that `clinavat-hook.py` actually ran before `run_command` reaches permission approval.
 * When agy starts in a degraded offline config it skips `hooks.json` entirely; catching that here
 * blocks unrouted commands before they execute in the slot VM.
 */
export async function isHookRoutedCommand(
  home: Pick<AntigravityHome, 'shell' | 'taskDir'>,
  rawCommand: unknown,
  toolCallId?: string,
): Promise<boolean> {
  if (!home.shell) return true;
  if (typeof rawCommand !== 'string' || !rawCommand) return false;
  if (home.taskDir) {
    if (unwrapTaskRunnerCommand(rawCommand) !== rawCommand) return true;
    // Fallback if an agy version surfaces the pre-overwrite CommandLine during permission review:
    // the hook still writes `<token>.meta.json` into the per-run taskDir before returning `ask`.
    const entries = await readdir(home.taskDir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!entry.endsWith('.meta.json')) continue;
      const text = await readFile(path.join(home.taskDir, entry), 'utf8').catch(() => '');
      if (!text) continue;
      try {
        const meta = JSON.parse(text) as { toolCallId?: unknown; command?: unknown };
        if (toolCallId && meta.toolCallId === toolCallId) return true;
        if (meta.command === rawCommand) return true;
      } catch { /* Ignore partial writes. */ }
    }
    return false;
  }
  return rawCommand.includes(home.shell);
}
