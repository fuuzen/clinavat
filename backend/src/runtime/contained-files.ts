import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readlink, realpath, rename, rm, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isProtectedInternalSegment } from '../client-host/path-utils.js';

export interface ContainedFile {
  handle: FileHandle;
  /** The opened object's real path, read back from the descriptor. */
  actualPath: string;
  size: number;
  mtime: number;
}

export interface WorkspaceStatEntry {
  exists: boolean;
  kind?: 'file' | 'directory';
}

export interface ParsedStatPath {
  relPath: string;
  requireDirectory: boolean;
}

const MAX_STAT_PATH_BYTES = 1024;

/** Validates a project-relative path for existence/type queries, rejecting traversal, control chars, and `.git`/`.bin`. */
export function parseStatRelativePath(rawPath: string): ParsedStatPath | null {
  if (!rawPath || Buffer.byteLength(rawPath, 'utf8') > MAX_STAT_PATH_BYTES) return null;
  if (/[\x00-\x1f\x7f]/.test(rawPath) || rawPath !== rawPath.trim()) return null;
  if (rawPath.startsWith('/') || rawPath.includes('\\')) return null;
  const requireDirectory = rawPath.endsWith('/');
  const stripped = rawPath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!stripped) return null;
  const segments = stripped.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || isProtectedInternalSegment(segment)) return null;
  }
  return { relPath: segments.join('/'), requireDirectory };
}

/**
 * Resolves a project-relative path inside `root` without escaping `root` or touching protected internal segments.
 * Uses a non-blocking descriptor and `/proc/self/fd` containment check (aligned with `openContained`) so symlink
 * targets outside `root` or into `.git`/`.bin` are rejected and FIFOs cannot block the event loop.
 */
export async function statContained(
  root: string,
  path: string,
  options: { followLinks?: boolean; realRoot?: string } = {},
): Promise<WorkspaceStatEntry> {
  const realRoot = options.realRoot ?? await realpath(root);
  const target = resolve(realRoot, path);
  const initialChild = relative(realRoot, target);
  if (!initialChild || initialChild === '..' || initialChild.startsWith(`..${sep}`) || isAbsolute(initialChild)) {
    return { exists: false };
  }
  if (initialChild.split(sep).some(isProtectedInternalSegment)) return { exists: false };
  const followLinks = options.followLinks ?? true;
  let handle: FileHandle;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | (followLinks ? 0 : constants.O_NOFOLLOW));
  } catch {
    return { exists: false };
  }
  try {
    const actualPath = await readlink(`/proc/self/fd/${handle.fd}`);
    const child = relative(realRoot, actualPath);
    if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) return { exists: false };
    if (!followLinks && actualPath !== target) return { exists: false };
    if (child.split(sep).some(isProtectedInternalSegment)) return { exists: false };
    const metadata = await handle.stat();
    if (metadata.isFile()) return { exists: true, kind: 'file' };
    if (metadata.isDirectory()) return { exists: true, kind: 'directory' };
    return { exists: false };
  } catch {
    return { exists: false };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function runConcurrent<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index]!);
    }
  });
  await Promise.all(runners);
}

/** Validates, deduplicates, and resolves a batch of project-relative paths while preserving callers' original keys. */
export async function resolveStatEntries(
  paths: readonly string[],
  statSingle: (relPath: string) => Promise<WorkspaceStatEntry>,
  concurrency = 8,
): Promise<Record<string, WorkspaceStatEntry>> {
  if (!paths.length) return {};
  const uniqueRawPaths = [...new Set(paths)];
  const parsedByRaw = new Map<string, ParsedStatPath | null>();
  const uniqueRelPaths: string[] = [];
  const seenRel = new Set<string>();
  for (const rawPath of uniqueRawPaths) {
    const parsed = parseStatRelativePath(rawPath);
    parsedByRaw.set(rawPath, parsed);
    if (parsed && !seenRel.has(parsed.relPath)) {
      seenRel.add(parsed.relPath);
      uniqueRelPaths.push(parsed.relPath);
    }
  }
  const resolved = new Map<string, WorkspaceStatEntry>();
  if (uniqueRelPaths.length) {
    await runConcurrent(uniqueRelPaths, concurrency, async relPath => {
      resolved.set(relPath, await statSingle(relPath));
    });
  }
  return Object.fromEntries(uniqueRawPaths.map(rawPath => {
    const parsed = parsedByRaw.get(rawPath);
    const entry = parsed ? resolved.get(parsed.relPath) : undefined;
    if (!parsed || !entry?.exists || (parsed.requireDirectory && entry.kind !== 'directory')) return [rawPath, { exists: false }];
    return [rawPath, entry];
  }));
}

/**
 * Opens a path inside a tree that an execution environment can modify at any moment. The descriptor pins
 * the object, so checking what it refers to cannot race with a swapped symlink the way lstat-then-read can.
 * Non-blocking open keeps a planted FIFO from hanging the Hub.
 */
export async function openContained(root: string, path: string, options: { directory?: boolean; followLinks?: boolean } = {}): Promise<ContainedFile> {
  const realRoot = await realpath(root);
  const target = resolve(realRoot, path);
  const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK
    | (options.directory ? constants.O_DIRECTORY : 0) | (options.followLinks ? 0 : constants.O_NOFOLLOW));
  try {
    const actualPath = await readlink(`/proc/self/fd/${handle.fd}`);
    const child = relative(realRoot, actualPath);
    if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new Error('路径超出允许的目录范围');
    if (!options.followLinks && actualPath !== target) throw new Error('路径中不能包含符号链接');
    const metadata = await handle.stat();
    if (options.directory ? !metadata.isDirectory() : !metadata.isFile()) throw new Error('路径类型无效');
    return { handle, actualPath, size: metadata.size, mtime: Math.floor(metadata.mtimeMs) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Directory entries of an open directory; going through the descriptor keeps the path from being swapped. */
export function descriptorPath(handle: FileHandle): string {
  return join('/proc/self/fd', String(handle.fd));
}

/**
 * Opens a directory below root one component at a time, creating missing ones when asked. Each component is made
 * through its parent's descriptor and reopened with the symlink check, so a link planted mid-way is rejected, never followed.
 */
export async function openContainedDirectory(root: string, segments: string[], create: boolean): Promise<ContainedFile> {
  let directory = await openContained(root, '.', { directory: true });
  for (let depth = 1; depth <= segments.length; depth++) {
    try {
      if (create) {
        await mkdir(join(descriptorPath(directory.handle), segments[depth - 1]!)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
    } finally { await directory.handle.close(); }
    directory = await openContained(root, segments.slice(0, depth).join('/'), { directory: true });
  }
  return directory;
}

/**
 * Moves a finished file into an open directory. Without `replace`, link() refuses an existing entry instead of
 * overwriting it. A source on another filesystem is copied next to the target first, so the target never appears half-written.
 */
export async function placeFile(directory: FileHandle, name: string, source: string, replace: boolean): Promise<void> {
  const target = join(descriptorPath(directory), name);
  const move = (from: string) => replace ? rename(from, target) : link(from, target);
  try { return await move(source); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error; }
  const nearby = join(descriptorPath(directory), `.clinavat-${randomBytes(6).toString('hex')}.tmp`);
  try {
    await copyFile(source, nearby, constants.COPYFILE_EXCL);
    await move(nearby);
  } finally { await rm(nearby, { force: true }); }
}

function splitContainedRelPath(relPath: string): { parent: string[]; name: string } {
  const segments = relPath.split('/');
  if (!segments.length || segments.some(s => !s || s === '.' || s === '..' || isProtectedInternalSegment(s) || /[\\\0]/.test(s))) {
    throw new Error(`工作区相对路径无效或受保护：${relPath}`);
  }
  return { parent: segments.slice(0, -1), name: segments.at(-1)! };
}

/** Atomically writes a file inside `root` through descriptor-pinned directories, rejecting any symlink traversal or target. */
export async function writeContainedFile(
  root: string, relPath: string, content: Buffer, mtimeMs?: number,
): Promise<{ size: number; mtimeMs: number }> {
  const { parent, name } = splitContainedRelPath(relPath);
  const directory = await openContainedDirectory(root, parent, true);
  const dirFdPath = descriptorPath(directory.handle);
  const tmpPath = join(dirFdPath, `.clinavat-${randomBytes(6).toString('hex')}.tmp`);
  const targetPath = join(dirFdPath, name);
  try {
    const existing = await lstat(targetPath).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? undefined : Promise.reject(err)));
    if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
      throw new Error(`目标路径不能是符号链接或目录：${relPath}`);
    }
    const handle = await open(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      if (content.length) await handle.write(content, 0, content.length, 0);
      if (mtimeMs && Number.isFinite(mtimeMs)) await handle.utimes(mtimeMs / 1000, mtimeMs / 1000).catch(() => undefined);
    } finally { await handle.close(); }
    await rename(tmpPath, targetPath);
    const placed = await lstat(targetPath);
    if (!placed.isFile() || placed.isSymbolicLink()) throw new Error(`写入结果不是普通文件：${relPath}`);
    return { size: placed.size, mtimeMs: Math.floor(placed.mtimeMs) };
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  } finally { await directory.handle.close(); }
}

/** Deletes a regular file inside `root` through descriptor-pinned parent directories, never following symlinks. */
export async function removeContainedFile(root: string, relPath: string): Promise<void> {
  const { parent, name } = splitContainedRelPath(relPath);
  const directory = await openContainedDirectory(root, parent, false).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (!directory) return;
  try {
    const targetPath = join(descriptorPath(directory.handle), name);
    const existing = await lstat(targetPath).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? undefined : Promise.reject(err)));
    if (!existing || existing.isDirectory()) return;
    await unlink(targetPath);
  } finally { await directory.handle.close(); }
}
