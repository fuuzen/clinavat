import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../database.js';
import { HttpError, type AgentProfile, type AgentProfileView, type Session } from '../../models.js';
import { agentEngines, type AgentEngine } from '../../agent/engines.js';
import { slotForUser } from '../../accounts/access.js';
import { parseMcpStringArray } from '../../mcp/types.js';
import {
  builtInProfileRank, builtInProfiles, findBuiltInProfile, isBuiltInCustomized, isBuiltInProfileName,
  pickBuiltInEngine, resolveBuiltInProfile,
} from './templates.js';

export const profileInput = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/, '名字只能包含字母、数字、- 和 _，最多 24 个字符'),
  engine: z.enum(agentEngines).nullable().default(null),
  slotId: z.string().trim().min(1).max(64).nullable().default(null),
  model: z.string().trim().min(1).max(200).nullable().default(null),
  reasoningEffort: z.string().trim().min(1).max(32).nullable().default(null),
  serviceTier: z.string().trim().min(1).max(64).nullable().default(null),
  access: z.enum(['read', 'write']).default('read'),
  instructions: z.string().trim().max(8000).nullable().default(null),
  mcpServers: z.array(z.string().trim().min(1).max(80)).max(100).nullable().optional(),
}).strict();

export type RosterProfileView = AgentProfileView & { mcpServers: string[] | null };

function parseProfileMcpServers(raw: string | null | undefined): string[] | null {
  return raw === null || raw === undefined ? null : parseMcpStringArray(raw);
}

/** What a roster entry decides for a child: anything the master set itself still wins. */
export interface ProfileChoice {
  profile?: string; engine?: AgentEngine; model?: string; effort?: string; serviceTier?: string | null; slot?: string;
  access?: 'read' | 'write';
}

function decorate(profile: AgentProfile): RosterProfileView {
  const template = findBuiltInProfile(profile.name);
  return {
    ...profile,
    instructions: profile.instructions ?? template?.instructions ?? null,
    mcpServers: parseProfileMcpServers(profile.mcp_servers_json),
    builtIn: !!template,
    customized: isBuiltInCustomized(profile) || (!!template && profile.mcp_servers_json != null),
    summary: template?.summary ?? null,
    ...(template?.preferCrossEngine ? { preferCrossEngine: true } : {}),
  };
}

function sortProfiles<T extends { name: string }>(profiles: T[]): T[] {
  return [...profiles].sort((left, right) => {
    const rankDiff = builtInProfileRank(left.name) - builtInProfileRank(right.name);
    return rankDiff !== 0 ? rankDiff : left.name.localeCompare(right.name);
  });
}

/** The user's agent roster: named child agents with their CLI, account, model, access and role. */
export class AgentRoster {
  constructor(private readonly store: Store) {}

  /** Ensures explorer/coder/verifier/monitor exist in the user's own roster so every user can view and customize them. */
  ensureBuiltIns(userId: string): void {
    const existing = new Set(
      this.store.all<{ name: string }>('SELECT name FROM agent_profiles WHERE user_id=?', userId).map(row => row.name),
    );
    const missing = builtInProfiles.filter(template => !existing.has(template.name));
    if (!missing.length) return;
    this.store.transaction(() => {
      for (const template of missing) {
        // Keep instructions NULL until customized so untouched built-ins track template updates cleanly.
        this.store.run(
          `INSERT OR IGNORE INTO agent_profiles(id,user_id,name,engine,slot_id,model,reasoning_effort,service_tier,access,instructions)
           VALUES(?,?,?,NULL,NULL,NULL,NULL,NULL,?,NULL)`,
          randomUUID(), userId, template.name, template.access,
        );
      }
    });
  }

  list(userId: string): RosterProfileView[] {
    this.ensureBuiltIns(userId);
    const rows = this.store.all<AgentProfile>('SELECT * FROM agent_profiles WHERE user_id=? ORDER BY name', userId);
    return sortProfiles(rows).map(decorate);
  }

  /** The profiles this master may start: the conversation's chosen ones, or the whole roster. */
  available(master: Session): RosterProfileView[] {
    const all = this.list(master.user_id);
    if (!master.agent_profiles) return all;
    const chosen = JSON.parse(master.agent_profiles) as string[];
    return all.filter(profile => chosen.includes(profile.id));
  }

  /** User profiles available to this master with auto-engine entries resolved against currently available engines. */
  effective(master: Session, availableEngines: readonly AgentEngine[] = []) {
    return this.available(master).map(profile => {
      const template = findBuiltInProfile(profile.name);
      const engine = profile.engine ?? pickBuiltInEngine(master.engine, availableEngines, template?.preferCrossEngine);
      return {
        name: profile.name,
        engine,
        engineAuto: profile.engine === null,
        model: profile.model ?? 'default',
        effort: profile.reasoning_effort,
        serviceTier: profile.service_tier,
        slot: profile.slot_id,
        access: profile.access,
        role: (profile.customized || !template ? profile.instructions : template.summary)?.slice(0, 300) ?? null,
        builtIn: profile.builtIn,
        ...(profile.mcpServers !== null ? { mcpServers: profile.mcpServers } : {}),
      };
    });
  }

  /** Fills a child's settings from the named profile (user roster first, then built-in templates when unrestricted); returns the role it brings, if any. */
  resolve<T extends ProfileChoice>(
    master: Session,
    choice: T,
    availableEngines: readonly AgentEngine[] = [],
  ): T & { engine: AgentEngine; access: 'read' | 'write'; instructions: string | null; mcpServersJson: string | null } {
    const profile = choice.profile ? this.available(master).find(item => item.name === choice.profile) : undefined;
    const builtInTemplate = choice.profile ? findBuiltInProfile(choice.profile) : undefined;
    const restricted = !!master.agent_profiles;
    const builtIn = !profile && !restricted && choice.profile ? resolveBuiltInProfile(choice.profile, master.engine, availableEngines) : undefined;
    if (choice.profile && !profile && !builtIn) throw new HttpError(404, `名册中没有本对话可用的 ${choice.profile}，请先用 list_agents 查看`);
    const engine = choice.engine
      ?? profile?.engine
      ?? (profile ? pickBuiltInEngine(master.engine, availableEngines, builtInTemplate?.preferCrossEngine) : builtIn?.engine);
    if (!engine) throw new HttpError(400, '请指定 engine，或选择名册中的 profile');
    // A profile's account and model belong to its CLI; they do not carry over to another one.
    const same = !!profile && profile.engine === engine;
    return {
      ...choice, engine, access: choice.access ?? profile?.access ?? builtIn?.access ?? 'read',
      model: choice.model ?? (same ? profile.model ?? undefined : undefined),
      effort: choice.effort ?? (same ? profile.reasoning_effort ?? undefined : undefined),
      serviceTier: choice.serviceTier !== undefined ? choice.serviceTier : same ? profile.service_tier : undefined,
      slot: choice.slot ?? (same ? profile.slot_id ?? undefined : undefined),
      instructions: profile?.instructions ?? builtIn?.instructions ?? null,
      mcpServersJson: profile?.mcp_servers_json ?? null,
    };
  }

  private encodeMcpServers(userId: string, mcpServers: string[] | null | undefined): string | null | undefined {
    if (mcpServers === undefined) return undefined;
    if (mcpServers === null) return null;
    const unique = [...new Set(mcpServers.map(item => item.trim()).filter(Boolean))];
    for (const serverId of unique) {
      const row = this.store.get<{ id: string }>(
        'SELECT id FROM mcp_servers WHERE id=? AND (owner_user_id=? OR owner_user_id IS NULL)',
        serverId, userId,
      );
      if (!row) throw new HttpError(404, `MCP 服务器 ${serverId} 不存在或无权访问`);
    }
    return JSON.stringify(unique);
  }

  save(userId: string, input: z.infer<typeof profileInput>, id?: string): RosterProfileView {
    this.ensureBuiltIns(userId);
    const engine = input.engine;
    const slotId = engine ? input.slotId : null;
    const model = engine ? input.model : null;
    const reasoningEffort = engine ? input.reasoningEffort : null;
    const serviceTier = engine === 'codex' ? input.serviceTier : null;
    if (!engine && (input.slotId || input.model || input.reasoningEffort || input.serviceTier)) {
      throw new HttpError(400, 'CLI 为「自动选择」时不能固定账号、模型、思考强度或速度档位，请先选择具体 CLI');
    }
    if (slotId && engine) slotForUser(this.store, slotId, userId, engine, false);
    if (input.serviceTier && engine && engine !== 'codex') throw new HttpError(400, '速度档位仅适用于 Codex');
    const encodedMcpServers = this.encodeMcpServers(userId, input.mcpServers);
    if (id) {
      const existing = this.find(userId, id);
      const template = findBuiltInProfile(existing.name);
      if (template && input.name !== existing.name) {
        throw new HttpError(400, `内置角色 ${existing.name} 不能改名`);
      }
      const clash = this.store.get<{ id: string }>('SELECT id FROM agent_profiles WHERE user_id=? AND name=?', userId, input.name);
      if (clash && clash.id !== id) throw new HttpError(409, `名册中已有 ${input.name}`);
      const storedInstructions = template && input.instructions?.trim() === template.instructions.trim() ? null : input.instructions;
      const nextMcpServersJson = encodedMcpServers === undefined ? (existing.mcp_servers_json ?? null) : encodedMcpServers;
      this.store.run(`UPDATE agent_profiles SET name=?,engine=?,slot_id=?,model=?,reasoning_effort=?,service_tier=?,access=?,instructions=?,mcp_servers_json=?
        WHERE id=? AND user_id=?`,
      input.name, engine, slotId, model, reasoningEffort, serviceTier, input.access, storedInstructions, nextMcpServersJson, id, userId);
      return decorate(this.find(userId, id));
    }
    const clash = this.store.get<{ id: string }>('SELECT id FROM agent_profiles WHERE user_id=? AND name=?', userId, input.name);
    if (clash) throw new HttpError(409, `名册中已有 ${input.name}`);
    const created = randomUUID();
    this.store.run(`INSERT INTO agent_profiles(name,engine,slot_id,model,reasoning_effort,service_tier,access,instructions,mcp_servers_json,id,user_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    input.name, engine, slotId, model, reasoningEffort, serviceTier, input.access, input.instructions, encodedMcpServers ?? null, created, userId);
    return decorate(this.find(userId, created));
  }

  /** Restores a built-in specialist profile in the user's roster back to its default settings. */
  reset(userId: string, id: string): RosterProfileView {
    const existing = this.find(userId, id);
    const template = findBuiltInProfile(existing.name);
    if (!template) throw new HttpError(400, '只有内置角色（explorer / coder / verifier / monitor）支持恢复默认');
    this.store.run(`UPDATE agent_profiles SET engine=NULL,slot_id=NULL,model=NULL,reasoning_effort=NULL,service_tier=NULL,access=?,instructions=NULL,mcp_servers_json=NULL
      WHERE id=? AND user_id=?`,
    template.access, id, userId);
    return decorate(this.find(userId, id));
  }

  remove(userId: string, id: string): void {
    const existing = this.find(userId, id);
    if (isBuiltInProfileName(existing.name)) {
      throw new HttpError(400, `内置角色 ${existing.name} 不可删除；如需还原配置请使用「恢复默认」`);
    }
    this.store.run('DELETE FROM agent_profiles WHERE id=? AND user_id=?', id, userId);
  }

  private find(userId: string, id: string): AgentProfile {
    const profile = this.store.get<AgentProfile>('SELECT * FROM agent_profiles WHERE id=? AND user_id=?', id, userId);
    if (!profile) throw new HttpError(404, '名册中没有这个智能体');
    return profile;
  }
}
