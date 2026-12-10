import type { Store } from '../database.js';
import type { Context } from '../context.js';
import { HttpError, type Slot } from '../models.js';
import { engineProfiles, type AgentEngine } from '../agent/engines.js';
import { isUserApiSlotId, userApiRowToSlot, type UserApiProviderRow } from './user-api.js';
import { config as appConfig } from '../config.js';

function customApiEnabled(store: Store): boolean {
  const row = store.get<{ enabled: number }>('SELECT enabled FROM custom_api_settings WHERE id=1');
  return row ? row.enabled === 1 : true;
}

export function availableSlots(store: Store, userId: string): Slot[] {
  const managed = store.all<Slot>(`SELECT account_slots.* FROM account_slots JOIN slot_user_access
    ON slot_user_access.slot_id=account_slots.id WHERE slot_user_access.user_id=? ORDER BY account_slots.label,account_slots.id`, userId);
  if (!customApiEnabled(store)) return managed;
  const custom = store.all<UserApiProviderRow>(
    'SELECT * FROM user_api_providers WHERE user_id=? ORDER BY label,created_at', userId,
  ).map(row => userApiRowToSlot(row, appConfig.dataDir));
  return [...managed, ...custom];
}

export function slotForUser(store: Store, slotId: string, userId: string, engine?: AgentEngine, requireUsable = true): Slot {
  if (isUserApiSlotId(slotId)) {
    if (!customApiEnabled(store)) throw new HttpError(403, '管理员已关闭自定义 API 引擎功能');
    const row = store.get<UserApiProviderRow>('SELECT * FROM user_api_providers WHERE id=? AND user_id=?', slotId, userId);
    if (!row) throw new HttpError(403, '无权使用该自定义 API 配置，请先在设置中添加');
    const slot = userApiRowToSlot(row, appConfig.dataDir);
    if (engine && slot.engine !== engine) throw new HttpError(409, '自定义 API 配置与当前对话的引擎不匹配');
    if (requireUsable && slot.status !== 'IDLE') throw new HttpError(409, '该自定义 API 配置已停用，请先启用或切换配置');
    return slot;
  }
  const slot = store.get<Slot>(`SELECT account_slots.* FROM account_slots JOIN slot_user_access
    ON slot_user_access.slot_id=account_slots.id WHERE account_slots.id=? AND slot_user_access.user_id=?`, slotId, userId);
  if (!slot) throw new HttpError(403, '无权使用该授权槽位，请联系管理员授予访问权限');
  if (engine && slot.engine !== engine) throw new HttpError(409, '授权槽位与当前对话的引擎不匹配');
  if (requireUsable && slot.status !== 'IDLE') throw new HttpError(409, slot.status === 'RATE_LIMITED' ? '该授权槽位额度受限，请切换槽位' : '该授权槽位已停用，请切换槽位');
  return slot;
}

export function serializeSlot(slot: Slot) {
  const { home_dir: _home, model_catalog: _catalog, ...publicSlot } = slot;
  return { ...publicSlot, members_can_reset: slot.members_can_reset === 1, max_concurrent_users: 1 as const, is_user_api: isUserApiSlotId(slot.id) };
}

export function canResetLimits(store: Store, slot: Slot, userId: string): boolean {
  return slot.members_can_reset === 1 || store.get<{ role: string }>('SELECT role FROM users WHERE id=?', userId)?.role === 'admin';
}

export function serializeUserSlot(context: Context, slot: Slot, userId: string) {
  if (isUserApiSlotId(slot.id)) {
    return { ...serializeSlot(slot), in_use: false, in_use_by_you: false, can_reset_limits: false };
  }
  const activeUserId = context.config.credentials.activeUserId(slot.id);
  return { ...serializeSlot(slot), in_use: activeUserId !== null, in_use_by_you: activeUserId === userId,
    can_reset_limits: engineProfiles[slot.engine].limitReset && canResetLimits(context.store, slot, userId) };
}

export function serializeAdminSlot(context: Context, slot: Slot) {
  return {
    ...serializeSlot(slot), home_dir: slot.home_dir,
    allowed_user_ids: context.store.all<{ user_id: string }>('SELECT user_id FROM slot_user_access WHERE slot_id=? ORDER BY user_id', slot.id).map(row => row.user_id),
    active_user_id: context.config.credentials.activeUserId(slot.id),
  };
}
