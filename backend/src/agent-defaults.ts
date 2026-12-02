import { z } from 'zod';
import type { Store } from './database.js';
import { HttpError, type Slot } from './models.js';
import type { AgentModel, AgentPreference } from './agent/model-catalog.js';
import { availableSlots } from './accounts/access.js';
import { permissionModes, validatePermissionMode, type PermissionMode } from './agent/permissions.js';
import { agentEngines, type AgentEngine } from './agent/engines.js';

export const agentPreferenceSchema = z.object({
  model: z.string().trim().min(1).max(200).nullable(),
  reasoningEffort: z.string().trim().min(1).max(32).nullable(),
  serviceTier: z.string().trim().min(1).max(64).nullable().default(null),
  permissionMode: z.enum(permissionModes).nullable(),
}).strict();
/** A field left null follows the CLI's default, or for the permission mode the site's. */
export type AgentDefaultsEntry = AgentPreference & { permissionMode: PermissionMode | null };
export type AgentPreferences = Record<AgentEngine, AgentDefaultsEntry>;

interface StoredPreference {
  engine: AgentEngine; model: string | null; reasoning_effort: string | null; service_tier: string | null;
  permission_mode: PermissionMode | null;
}

/** The models a user can choose from: those saved for the slots of this engine the user may use. */
export function userModels(store: Store, userId: string, engine: AgentEngine): { models: AgentModel[]; slots: Pick<Slot, 'id' | 'label' | 'model_catalog_at'>[] } {
  const slots = availableSlots(store, userId).filter(slot => slot.engine === engine);
  const models = new Map<string, AgentModel>();
  for (const slot of slots) {
    for (const model of slot.model_catalog ? JSON.parse(slot.model_catalog) as AgentModel[] : []) {
      const known = models.get(model.id);
      if (!known) { models.set(model.id, model); continue; }
      // The same model may offer different efforts on different accounts; any of them can be a default.
      const efforts = new Map([...known.reasoningEfforts, ...model.reasoningEfforts].map(effort => [effort.value, effort]));
      const tiers = new Map([...known.serviceTiers ?? [], ...model.serviceTiers ?? []].map(tier => [tier.id, tier]));
      models.set(model.id, {
        ...known, reasoningEfforts: [...efforts.values()],
        ...(tiers.size ? { serviceTiers: [...tiers.values()] } : {}),
        defaultServiceTier: known.defaultServiceTier ?? model.defaultServiceTier ?? null,
      });
    }
  }
  return { models: [...models.values()], slots: slots.map(({ id, label, model_catalog_at }) => ({ id, label, model_catalog_at })) };
}

/**
 * Each user's own model, reasoning effort, and Codex speed tier for conversations that leave them to the default, and the
 * permission mode their new conversations start with.
 */
export class AgentDefaults {
  constructor(private readonly store: Store) {}

  user(userId: string): AgentPreferences {
    const unset = { model: null, reasoningEffort: null, serviceTier: null, permissionMode: null };
    const preferences = Object.fromEntries(agentEngines.map(engine => [engine, { ...unset }])) as AgentPreferences;
    for (const row of this.store.all<StoredPreference>(
      'SELECT engine,model,reasoning_effort,service_tier,permission_mode FROM user_agent_defaults WHERE user_id=?', userId)) {
      preferences[row.engine] = {
        model: row.model, reasoningEffort: row.reasoning_effort, serviceTier: row.service_tier, permissionMode: row.permission_mode,
      };
    }
    return preferences;
  }

  forUser(userId: string, engine: AgentEngine): AgentDefaultsEntry {
    return this.user(userId)[engine];
  }

  update(userId: string, engine: AgentEngine, preference: AgentDefaultsEntry): AgentPreferences {
    if (preference.permissionMode) validatePermissionMode(engine, preference.permissionMode);
    const { models } = userModels(this.store, userId, engine);
    const model = preference.model ? models.find(item => item.id === preference.model) : undefined;
    if (preference.model && !model) throw new HttpError(400, '所选模型不在你可用槽位的模型列表中，请先刷新模型列表');
    const efforts = model ? model.reasoningEfforts : models.flatMap(item => item.reasoningEfforts);
    if (preference.reasoningEffort && !efforts.some(effort => effort.value === preference.reasoningEffort)) {
      throw new HttpError(400, '所选模型不支持该思考强度');
    }
    if (preference.serviceTier && engine !== 'codex') throw new HttpError(400, '速度档位仅适用于 Codex');
    const tiers = model ? model.serviceTiers ?? [] : models.flatMap(item => item.serviceTiers ?? []);
    if (preference.serviceTier && preference.serviceTier !== 'default' && !tiers.some(tier => tier.id === preference.serviceTier)) {
      throw new HttpError(400, '所选模型不支持该速度档位');
    }
    this.store.run(`INSERT INTO user_agent_defaults(user_id,engine,model,reasoning_effort,service_tier,permission_mode) VALUES(?,?,?,?,?,?)
      ON CONFLICT(user_id,engine) DO UPDATE SET model=excluded.model,reasoning_effort=excluded.reasoning_effort,
        service_tier=excluded.service_tier,permission_mode=excluded.permission_mode`,
    userId, engine, preference.model, preference.reasoningEffort, preference.serviceTier, preference.permissionMode);
    return this.user(userId);
  }
}
