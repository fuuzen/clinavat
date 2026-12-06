import { projectFor, sessionFor, type Context } from '../../context.js';
import { HttpError, type Session, type User } from '../../models.js';
import { assertChildRoom, assertNewName, availableEngines, childDirectory, createChild, worktreeView, type Placement } from '../children.js';
import type { AgentRoster } from '../profiles/roster.js';
import type { AgentTask, AgentTasks } from '../tasks.js';
import { toolInputs } from '../tools.js';
import { validateSwarmMemberName } from './mentions.js';
import { swarmMemberInstructions, swarmMemberWakePrompt } from './prompts.js';
import { insertSwarmPost, listSwarmMembers, type SwarmRow } from './store.js';
import type { SwarmManageInput } from './service.js';

export interface SwarmMemberDeps {
  context: Context;
  tasks: AgentTasks;
  roster: AgentRoster;
  dispatch(user: User, master: Session, child: Session, text: string, mode: 'queue', notify: boolean): Promise<{ task: AgentTask }>;
  stopChild(user: User, child: Session): Promise<void>;
  publish(masterId: string): void;
}

/** Adds one named member or a sharded group (`<name>-1..k`) to an active swarm and wakes them via the board. */
export async function addSwarmMembers(
  deps: SwarmMemberDeps,
  user: User,
  master: Session,
  swarm: SwarmRow,
  input: SwarmManageInput,
  planning: boolean,
) {
  if (!input.name || !input.brief?.trim()) throw new HttpError(400, 'add 需要提供 name 和 brief');
  const baseName = validateSwarmMemberName(input.name);
  const slices = input.tasks?.length ? input.tasks.slice(0, 4) : [null];
  const names = slices.length > 1
    ? slices.map((_, index) => validateSwarmMemberName(`${baseName}-${index + 1}`))
    : [baseName];
  const existingNames = new Set(listSwarmMembers(deps.context, swarm.id).map(item => item.name));
  for (const name of names) {
    if (existingNames.has(name)) throw new HttpError(409, `蜂群已存在名为 ${name} 的成员`);
    assertNewName(deps.context, master, name);
  }

  const main = projectFor(deps.context, master.project_id, user.id);
  const directory = await childDirectory(main, input.directory, deps.context.workspaces);
  const engines = availableEngines(deps.context, user.id);
  const added: { name: string; sessionId: string; engine: string; model: string; branch: string | null }[] = [];

  for (let index = 0; index < names.length; index++) {
    const memberName = names[index]!;
    const slice = slices[index];
    const memberBrief = slice ? `${input.brief.trim()}\n\nAssigned slice:\n${slice}` : input.brief.trim();
    const resolved = deps.roster.resolve(master, toolInputs.start_agent.parse({
      name: memberName,
      profile: input.profile,
      engine: input.engine,
      model: input.model,
      effort: input.effort,
      serviceTier: input.serviceTier,
      slot: input.slot,
      access: input.access,
      isolation: input.isolation,
      directory: input.directory,
      prompt: memberBrief,
      notify: false,
    }), engines);
    if (planning && resolved.access === 'write') throw new HttpError(409, 'Plan 模式下不能添加可写蜂群成员');
    const requestedIsolation = resolved.access === 'write' ? resolved.isolation ?? 'worktree' : 'shared';
    assertChildRoom(deps.context, deps.tasks, user, master, {
      access: resolved.access, isolation: requestedIsolation, directory,
    });
    let placement: Placement = { project: main, directory, isolation: 'shared' };
    let branch: string | null = null;
    if (requestedIsolation === 'worktree' && deps.context.worktrees) {
      const worktree = await deps.context.worktrees.create(main, master, memberName, directory);
      if (worktree) {
        placement = { project: worktree.project, directory: worktree.directory, isolation: 'worktree' };
        branch = worktree.project.worktree_branch ?? null;
      } else {
        assertChildRoom(deps.context, deps.tasks, user, master, { access: resolved.access, isolation: 'shared', directory });
      }
    }
    const combinedInstructions = [
      resolved.instructions ?? '',
      swarmMemberInstructions(swarm.title, memberName, memberBrief),
    ].filter(Boolean).join('\n\n');
    const child = await createChild(deps.context, user, master, { ...resolved, instructions: combinedInstructions }, placement)
      .catch(async (error: unknown) => {
        if (placement.isolation === 'worktree' && deps.context.worktrees) {
          await deps.context.worktrees.release(placement.project).catch(() => undefined);
          deps.context.store.run('DELETE FROM projects WHERE id=?', placement.project.id);
        }
        throw error;
      });
    deps.context.store.run('UPDATE sessions SET swarm_id=? WHERE id=?', swarm.id, child.id);
    const role = input.role?.trim() || input.profile || (resolved.access === 'read' ? 'verifier' : 'worker');
    deps.context.store.run(
      `INSERT INTO swarm_members(swarm_id,name,session_id,role,state,added_by,brief)
       VALUES(?,?,?,?,'working','coordinator',?)`,
      swarm.id, memberName, child.id, role, memberBrief,
    );
    const post = insertSwarmPost(deps.context, swarm.id, 'coordinator', [memberName], `@${memberName} 分配任务：\n${memberBrief}`);
    deps.context.store.run('UPDATE swarm_members SET last_read_seq=? WHERE swarm_id=? AND name=?', post.seq, swarm.id, memberName);
    const freshChild = sessionFor(deps.context, child.id, user.id);
    await deps.dispatch(user, master, freshChild, swarmMemberWakePrompt(swarm, {
      swarm_id: swarm.id, name: memberName, session_id: child.id, role, state: 'working',
      added_by: 'coordinator', brief: memberBrief, last_read_seq: post.seq, created_at: post.createdAt, updated_at: post.createdAt,
    }, [post]), 'queue', false);
    added.push({ name: memberName, sessionId: child.id, engine: child.engine, model: child.model ?? 'default', branch });
  }
  deps.publish(master.id);
  return { swarmId: swarm.id, added };
}

/** Permanently marks a swarm member killed and stops its child conversation if active. */
export async function killSwarmMember(
  deps: SwarmMemberDeps,
  user: User,
  master: Session,
  swarm: SwarmRow,
  name: string | undefined,
) {
  if (!name) throw new HttpError(400, 'kill 需要指定成员 name');
  const targetName = name.trim().toLowerCase();
  const member = listSwarmMembers(deps.context, swarm.id).find(item => item.name === targetName);
  if (!member) throw new HttpError(404, `蜂群中没有名为 ${targetName} 的成员`);
  const child = deps.context.store.get<Session>('SELECT * FROM sessions WHERE id=?', member.session_id);
  let unmergedWarning: string | undefined;
  if (child) {
    if (deps.tasks.running(child.id).length || deps.context.agents.isBusy(child.id)) {
      await deps.stopChild(user, child).catch(() => undefined);
    }
    if (child.agent_isolation === 'worktree') {
      const wt = worktreeView(deps.context, child);
      if (wt && wt.state !== 'clean') {
        unmergedWarning = `注意：成员 ${member.name} 的分支 ${wt.branch ?? ''} 仍有未合并改动（${wt.state}），请用 merge_agent 或 discard_agent 处理。`;
      }
    }
  }
  deps.context.store.run("UPDATE swarm_members SET state='killed',updated_at=datetime('now') WHERE swarm_id=? AND name=?", swarm.id, member.name);
  insertSwarmPost(deps.context, swarm.id, 'system', [], `成员 @${member.name} 已由协调者终止。${unmergedWarning ? ` ${unmergedWarning}` : ''}`);
  deps.publish(master.id);
  return { swarmId: swarm.id, killed: member.name, ...(unmergedWarning ? { warning: unmergedWarning } : {}) };
}
