import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HttpError } from '../models.js';
import { openContained } from '../runtime/contained-files.js';
import { atomicWrite } from '../runtime/process.js';
import { credentialPath } from './paths.js';
import type { AgentEngine } from '../agent/engines.js';

export async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('账号运行目录必须是实际目录');
  await chmod(directory, 0o700);
}

/**
 * Creates `relative` below `root` one level at a time. Every level must be a real directory: an execution environment
 * can replace any of them with a link to somewhere else.
 */
export async function privateSubdirectory(root: string, relative: string): Promise<string> {
  let directory = root;
  for (const part of relative.split('/')) {
    directory = join(directory, part);
    await privateDirectory(directory);
  }
  return directory;
}

/** Fails when a level of `relative` below `root` that exists is not a real directory; missing levels stay missing. */
export async function assertRealDirectories(root: string, relative: string): Promise<void> {
  let directory = root;
  for (const part of relative.split('/')) {
    directory = join(directory, part);
    const metadata = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!metadata) return;
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('账号运行目录必须是实际目录');
  }
}

/** Reads a JSON document that may live in a tree writable by an execution environment; `root` is the trusted boundary. */
export async function readPrivateJson(file: string, root = dirname(file)): Promise<string | undefined> {
  const opened = await openContained(root, file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw new HttpError(409, '认证或运行状态文件类型无效');
  });
  if (!opened) return undefined;
  let content: string;
  try {
    if (opened.size > 4 * 1024 * 1024) throw new HttpError(409, '认证或运行状态文件类型无效');
    content = await opened.handle.readFile('utf8');
  } finally { await opened.handle.close(); }
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
  } catch { throw new HttpError(409, '认证或运行状态文件不是有效的 JSON 对象'); }
  return content;
}

export function credentialHash(content: string | undefined): string | null {
  return content === undefined ? null : createHash('sha256').update(content).digest('hex');
}

export async function writePrivateJson(file: string, content: string): Promise<void> {
  await privateDirectory(dirname(file));
  await atomicWrite(file, content);
}

const claudeConfigFiles = ['.claude.json', join('.claude', '.claude.json')];
const codexAccountKeys = ['auth_mode', 'OPENAI_API_KEY', 'tokens', 'last_refresh'];

type Document = Record<string, unknown>;

/** The part of each CLI's login file that identifies the account; empty when the file holds no usable login. */
const accountFields: Record<AgentEngine, (document: Document) => Document> = {
  claude(document) {
    if (document.claudeAiOauth === undefined) return {};
    const oauth = document.claudeAiOauth;
    if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)
      || typeof (oauth as Document).accessToken !== 'string') {
      throw new HttpError(409, 'Claude OAuth 凭据格式无效，请重新登录');
    }
    return { claudeAiOauth: oauth };
  },
  codex(document) {
    if (document.auth_mode !== undefined && !['apikey', 'chatgpt'].includes(String(document.auth_mode))) {
      throw new HttpError(409, '当前槽位仅支持 Codex 文件登录凭据，请使用 codex login 登录');
    }
    const fields = Object.fromEntries(codexAccountKeys.filter(key => key in document).map(key => [key, document[key]]));
    const tokens = fields.tokens;
    const hasToken = tokens && typeof tokens === 'object' && !Array.isArray(tokens)
      && typeof (tokens as Document).access_token === 'string';
    if (!hasToken && !(typeof fields.OPENAI_API_KEY === 'string' && fields.OPENAI_API_KEY)) return {};
    return fields;
  },
  antigravity(document) {
    if (document.token === undefined) return {};
    const token = document.token;
    if (!token || typeof token !== 'object' || Array.isArray(token) || typeof (token as Document).refresh_token !== 'string') {
      throw new HttpError(409, 'Antigravity 登录凭据格式无效，请重新登录');
    }
    if (document.auth_method !== 'consumer') throw new HttpError(409, '当前仅支持 Google 账号订阅登录 Antigravity，请改用个人 Google 账号重新登录');
    return { token, auth_method: document.auth_method, id_token_email: document.id_token_email };
  },
  pi() {
    return {};
  },
};

export async function readAccountCredential(home: string, engine: AgentEngine): Promise<string | undefined> {
  const content = await readPrivateJson(credentialPath(home, engine), home);
  const fields = accountFields[engine](content ? JSON.parse(content) as Document : {});
  if (engine === 'claude' && !fields.claudeAiOauth) {
    for (const relative of claudeConfigFiles) {
      const settings = await readPrivateJson(join(home, relative), home);
      if (settings && (JSON.parse(settings) as Record<string, unknown>).primaryApiKey) {
        throw new HttpError(409, '此槽位使用 Claude Console API key，当前仅支持 Claude OAuth；原凭据已保留，请先完成 claude auth login');
      }
    }
  }
  return Object.keys(fields).length ? JSON.stringify(fields) : undefined;
}

/** Drops a browser login from a Claude slot so that only its long-lived token can authenticate the CLI. */
export async function clearClaudeLogin(home: string): Promise<void> {
  for (const [relative, key] of [[join('.claude', '.credentials.json'), 'claudeAiOauth'],
    ...claudeConfigFiles.map(file => [file, 'oauthAccount'])]) {
    const file = join(home, relative);
    const content = await readPrivateJson(file, home);
    if (content === undefined) continue;
    const { [key]: _removed, ...rest } = JSON.parse(content) as Record<string, unknown>;
    if (Object.keys(rest).length) await writePrivateJson(file, JSON.stringify(rest));
    else await rm(file, { force: true });
  }
}
