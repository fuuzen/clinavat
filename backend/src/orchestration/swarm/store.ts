import { randomUUID } from 'node:crypto';
import type { Context } from '../../context.js';
import type { Project, Session } from '../../models.js';
import type { AgentEngine } from '../../agent/engines.js';

export type SwarmStatus = 'running' | 'completed' | 'stopped';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmThreadStatus = 'working' | 'review' | 'waiting' | 'blocked' | 'done' | 'failed';

export interface SwarmThreadView {
  id: string;
  title: string;
  owner: string | null;
  status: SwarmThreadStatus;
  summary: string | null;
}

export interface SwarmOverview {
  done: number;
  total: number;
  blocked: number;
  threads: SwarmThreadView[];
}

export interface SwarmRow {
  id: string;
  master_session_id: string;
  title: string;
  goal: string;
  status: SwarmStatus;
  overview_json: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface SwarmMemberRow {
  swarm_id: string;
  name: string;
  session_id: string;
  role: string;
  state: SwarmMemberState;
  added_by: string;
  brief: string;
  last_read_seq: number;
  created_at: string;
  updated_at: string;
}

export interface SwarmPostRow {
  id: string;
  swarm_id: string;
  seq: number;
  author: string;
  mentions: string;
  content: string;
  created_at: string;
}

export interface SwarmMemberView {
  name: string;
  sessionId: string;
  role: string;
  state: SwarmMemberState;
  engine: AgentEngine;
  model: string | null;
  access: 'read' | 'write';
  isolation: 'shared' | 'worktree';
  branch: string | null;
  worktreeState: string | null;
  brief: string;
  lastReadSeq: number;
  updatedAt: string;
}

export interface SwarmPostView {
  id: string;
  seq: number;
  author: string;
  mentions: string[];
  content: string;
  createdAt: string;
}

export interface SwarmView {
  id: string;
  title: string;
  goal: string;
  status: SwarmStatus;
  overview: SwarmOverview;
  members: SwarmMemberView[];
  posts: SwarmPostView[];
  totalPosts: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

const emptyOverview: SwarmOverview = { done: 0, total: 0, blocked: 0, threads: [] };

export function parseSwarmOverview(raw: string | null | undefined): SwarmOverview {
  if (!raw) return { ...emptyOverview, threads: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<SwarmOverview>;
    const threads = Array.isArray(parsed.threads)
      ? parsed.threads.slice(0, 6).map((item, index) => ({
          id: typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : `t-${index + 1}`,
          title: typeof item?.title === 'string' ? item.title.slice(0, 120) : '工作流',
          owner: typeof item?.owner === 'string' && item.owner.trim() ? item.owner.trim() : null,
          status: (['working', 'review', 'waiting', 'blocked', 'done', 'failed'].includes(String(item?.status))
            ? item.status : 'working') as SwarmThreadStatus,
          summary: typeof item?.summary === 'string' && item.summary.trim() ? item.summary.trim().slice(0, 200) : null,
        }))
      : [];
    return {
      done: typeof parsed.done === 'number' && Number.isFinite(parsed.done) ? Math.max(0, Math.trunc(parsed.done)) : 0,
      total: typeof parsed.total === 'number' && Number.isFinite(parsed.total) ? Math.max(0, Math.trunc(parsed.total)) : threads.length,
      blocked: typeof parsed.blocked === 'number' && Number.isFinite(parsed.blocked) ? Math.max(0, Math.trunc(parsed.blocked)) : 0,
      threads,
    };
  } catch {
    return { ...emptyOverview, threads: [] };
  }
}

export function getSwarmRow(context: Context, id: string): SwarmRow | undefined {
  return context.store.get<SwarmRow>('SELECT * FROM swarms WHERE id=?', id);
}

export function latestSwarmRow(context: Context, masterId: string): SwarmRow | undefined {
  return context.store.get<SwarmRow>('SELECT * FROM swarms WHERE master_session_id=? ORDER BY rowid DESC LIMIT 1', masterId);
}

export function runningSwarmRow(context: Context, masterId: string): SwarmRow | undefined {
  return context.store.get<SwarmRow>(
    "SELECT * FROM swarms WHERE master_session_id=? AND status='running' ORDER BY rowid DESC LIMIT 1",
    masterId,
  );
}

export function listSwarmMembers(context: Context, swarmId: string): SwarmMemberRow[] {
  return context.store.all<SwarmMemberRow>('SELECT * FROM swarm_members WHERE swarm_id=? ORDER BY created_at ASC, name ASC', swarmId);
}

export function findMemberBySession(context: Context, sessionId: string): SwarmMemberRow | undefined {
  return context.store.get<SwarmMemberRow>('SELECT * FROM swarm_members WHERE session_id=? LIMIT 1', sessionId);
}

export function listSwarmPosts(context: Context, swarmId: string, options?: { sinceSeq?: number; member?: string; limit?: number }): SwarmPostView[] {
  const since = Math.max(0, options?.sinceSeq ?? 0);
  const limit = Math.min(100, Math.max(1, options?.limit ?? 50));
  const rows = context.store.all<SwarmPostRow>(
    'SELECT * FROM swarm_posts WHERE swarm_id=? AND seq>? ORDER BY seq ASC',
    swarmId, since,
  );
  const memberFilter = options?.member?.trim().toLowerCase();
  const mapped = rows.map(row => ({
    id: row.id,
    seq: row.seq,
    author: row.author,
    mentions: parseMentionsColumn(row.mentions),
    content: row.content,
    createdAt: row.created_at,
  }));
  const filtered = memberFilter
    ? mapped.filter(post => post.author.toLowerCase() === memberFilter || post.mentions.includes(memberFilter) || post.mentions.includes('all'))
    : mapped;
  return filtered.slice(-limit);
}

export function countSwarmPosts(context: Context, swarmId: string): number {
  return context.store.get<{ count: number }>('SELECT COUNT(*) AS count FROM swarm_posts WHERE swarm_id=?', swarmId)?.count ?? 0;
}

export function insertSwarmPost(context: Context, swarmId: string, author: string, mentions: string[], content: string): SwarmPostView {
  let created!: SwarmPostView;
  context.store.transaction(() => {
    const seq = (context.store.get<{ max: number | null }>('SELECT MAX(seq) AS max FROM swarm_posts WHERE swarm_id=?', swarmId)?.max ?? 0) + 1;
    const id = randomUUID();
    context.store.run(
      'INSERT INTO swarm_posts(id,swarm_id,seq,author,mentions,content) VALUES(?,?,?,?,?,?)',
      id, swarmId, seq, author, JSON.stringify(mentions), content,
    );
    context.store.run("UPDATE swarms SET updated_at=datetime('now') WHERE id=?", swarmId);
    const row = context.store.get<SwarmPostRow>('SELECT * FROM swarm_posts WHERE id=?', id)!;
    created = { id: row.id, seq: row.seq, author: row.author, mentions, content: row.content, createdAt: row.created_at };
  });
  return created;
}

function parseMentionsColumn(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function toSwarmView(context: Context, row: SwarmRow): SwarmView {
  const memberRows = listSwarmMembers(context, row.id);
  const members: SwarmMemberView[] = memberRows.map(member => {
    const session = context.store.get<Pick<Session, 'engine' | 'model' | 'agent_access' | 'agent_isolation' | 'project_id'>>(
      'SELECT engine,model,agent_access,agent_isolation,project_id FROM sessions WHERE id=?',
      member.session_id,
    );
    let branch: string | null = null;
    let worktreeState: string | null = null;
    if (session?.agent_isolation === 'worktree') {
      const worktree = context.store.get<Pick<Project, 'sync_status' | 'worktree_branch' | 'worktree_state'>>(
        'SELECT sync_status,worktree_branch,worktree_state FROM projects WHERE id=?',
        session.project_id,
      );
      if (worktree) {
        branch = worktree.sync_status === 'DORMANT' ? null : worktree.worktree_branch ?? null;
        worktreeState = worktree.sync_status === 'DORMANT' ? 'clean' : worktree.worktree_state ?? 'working';
      }
    }
    return {
      name: member.name,
      sessionId: member.session_id,
      role: member.role,
      state: member.state,
      engine: session?.engine ?? 'claude',
      model: session?.model ?? null,
      access: session?.agent_access ?? 'write',
      isolation: session?.agent_isolation ?? 'shared',
      branch,
      worktreeState,
      brief: member.brief,
      lastReadSeq: member.last_read_seq,
      updatedAt: member.updated_at,
    };
  });
  return {
    id: row.id,
    title: row.title,
    goal: row.goal,
    status: row.status,
    overview: parseSwarmOverview(row.overview_json),
    members,
    posts: listSwarmPosts(context, row.id, { limit: 60 }),
    totalPosts: countSwarmPosts(context, row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}
