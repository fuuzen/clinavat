import { HttpError } from '../../models.js';
import type { SwarmMemberRow } from './store.js';

const reservedNames = new Set(['all', 'coordinator', 'system', 'user']);
const placeholderMentions = new Set(['mention', 'name', 'worker', 'member', 'agent', 'target', 'recipient', 'someone']);
const memberNamePattern = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const mentionPattern = /(?:^|[\s([{"'，。！？；：、])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?=$|[\s.,;:!?)\]}"'，。！？；：、])/g;

/** Removes fenced code blocks and inline code spans so decorators or backticked examples are never parsed as mentions. */
function stripCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
}

export function validateSwarmMemberName(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (!memberNamePattern.test(normalized) || reservedNames.has(normalized) || normalized.startsWith('coordinator-')) {
    throw new HttpError(400, `无效的蜂群成员名称「${name}」：须以小写字母或数字开头，长度 1–24（仅限 a-z、0-9、-、_），且不能为 all/coordinator/system/user`);
  }
  return normalized;
}

export interface ParsedSwarmMentions {
  rawMentions: string[];
  targetMembers: SwarmMemberRow[];
  mentionsCoordinator: boolean;
  mentionsAll: boolean;
  warnings: string[];
}

export function parseSwarmMentions(
  content: string,
  author: string,
  members: SwarmMemberRow[],
  allowAll: boolean,
): ParsedSwarmMentions {
  const cleaned = stripCode(content);
  const seen = new Set<string>();
  const rawMentions: string[] = [];
  for (const match of cleaned.matchAll(mentionPattern)) {
    const token = match[1]!.toLowerCase();
    if (placeholderMentions.has(token)) {
      throw new HttpError(400, `帖子包含未替换的占位符 @${token}；请使用真实成员名称（如 @coordinator 或具体 worker 名），若仅作示例请用反引号包裹。`);
    }
    if (!seen.has(token)) {
      seen.add(token);
      rawMentions.push(token);
    }
  }

  const byName = new Map(members.map(member => [member.name.toLowerCase(), member]));
  const targetMembers: SwarmMemberRow[] = [];
  const warnings: string[] = [];
  let mentionsCoordinator = false;
  let mentionsAll = false;

  for (const token of rawMentions) {
    if (token === author.toLowerCase()) continue;
    if (token === 'coordinator') {
      mentionsCoordinator = true;
      continue;
    }
    if (token === 'all') {
      if (allowAll) {
        mentionsAll = true;
      } else {
        warnings.push('仅协调者或用户可使用 @all 广播，已忽略 @all。');
      }
      continue;
    }
    const member = byName.get(token);
    if (!member) {
      warnings.push(`未知成员 @${token}，未被唤醒（当前成员：${members.map(item => item.name).join('、') || '无'}）。`);
      continue;
    }
    if (member.state === 'killed') {
      warnings.push(`成员 @${token} 已被终止（killed），无法唤醒。`);
      continue;
    }
    targetMembers.push(member);
  }

  if (mentionsAll) {
    const existing = new Set(targetMembers.map(member => member.name));
    for (const member of members) {
      if (member.state !== 'killed' && member.name !== author.toLowerCase() && !existing.has(member.name)) {
        targetMembers.push(member);
      }
    }
  }

  return { rawMentions, targetMembers, mentionsCoordinator, mentionsAll, warnings };
}
