import { superAntigravityModel } from '../model-catalog.js';
import { isSuperAgent } from '../orchestration-tools.js';
import { getPermissionMode } from '../permissions.js';
import type { RpcClient } from '../rpc.js';
import type { AgentContext } from '../types.js';

export interface AcpConfigOption {
  id: string;
  category?: string;
  currentValue?: unknown;
  options?: { value?: unknown }[];
}

/** Healthy agy 1.5.x startups advertise 13 slash commands; upstream config fetch failures drop it to 6 or 0. */
export const MIN_HEALTHY_SLASH_COMMANDS = 7;
export const STARTUP_COMMANDS_OBSERVE_MS = 1_500;
export const STARTUP_COMMANDS_SETTLE_MS = 400;
export const DEGRADED_STARTUP_MAX_ATTEMPTS = 2;
export const DEGRADED_STARTUP_RETRY_DELAY_MS = 1_500;

/** Raised before the first prompt is sent when agy boots into a degraded config that can recover on a clean restart. */
export class DegradedStartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DegradedStartupError';
  }
}

export interface StartupCommandMonitor {
  observe(update: Record<string, unknown>): void;
  /** Returns false only when agy explicitly advertises a degraded slash-command set; returns true when healthy or silent. */
  isHealthy(signal: AbortSignal): Promise<boolean>;
  close(): void;
}

export function createStartupCommandMonitor(
  observeMs = STARTUP_COMMANDS_OBSERVE_MS,
  settleMs = STARTUP_COMMANDS_SETTLE_MS,
): StartupCommandMonitor {
  let latestCount: number | null = null;
  let closed = false;
  let settleWaiter: ((healthy: boolean) => void) | undefined;
  let rescheduleSettle: (() => void) | undefined;

  return {
    observe(update) {
      if (closed || update?.sessionUpdate !== 'available_commands_update') return;
      const commands = Array.isArray(update.availableCommands) ? update.availableCommands
        : Array.isArray(update.available_commands) ? update.available_commands : null;
      if (!commands) return;
      latestCount = commands.length;
      if (latestCount >= MIN_HEALTHY_SLASH_COMMANDS) {
        settleWaiter?.(true);
      } else {
        rescheduleSettle?.();
      }
    },
    isHealthy(signal) {
      if (closed) return Promise.resolve(true);
      if (signal.aborted) return Promise.resolve(false);
      if (latestCount !== null && latestCount >= MIN_HEALTHY_SLASH_COMMANDS) return Promise.resolve(true);
      return new Promise<boolean>(resolve => {
        let timer: NodeJS.Timeout | undefined;
        let done = false;
        let settlingDegraded = latestCount !== null;
        const finish = (healthy: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          if (settleWaiter === finish) settleWaiter = undefined;
          rescheduleSettle = undefined;
          resolve(healthy);
        };
        const onAbort = () => finish(false);
        const schedule = (delayMs: number) => {
          clearTimeout(timer);
          timer = setTimeout(() => finish(latestCount === null || latestCount >= MIN_HEALTHY_SLASH_COMMANDS), delayMs);
        };
        settleWaiter = finish;
        rescheduleSettle = () => {
          if (settlingDegraded) return;
          settlingDegraded = true;
          schedule(settleMs);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        schedule(settlingDegraded ? settleMs : observeMs);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      settleWaiter?.(true);
      settleWaiter = undefined;
      rescheduleSettle = undefined;
    },
  };
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('会话已停止'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Error('会话已停止')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Applies requested model, thought level and mode options, treating empty model catalogs as a degraded startup. */
export async function configureAntigravitySession(
  rpc: RpcClient,
  sessionId: string,
  context: AgentContext,
  initialOptions: unknown,
  planning: boolean,
): Promise<{ model: string; resolvedEffort: string | null }> {
  let options: AcpConfigOption[] = Array.isArray(initialOptions) ? initialOptions : [];
  const choose = async (category: string, value: string, required: string) => {
    const option = options.find(item => item.category === category);
    if (option?.currentValue === value) return;
    if (!option?.options?.some(item => item.value === value)) throw new Error(required);
    const changed = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value }, 30_000);
    if (Array.isArray(changed?.configOptions)) options = changed.configOptions;
  };
  const superAgent = isSuperAgent(context);
  const modelOption = options.find(item => item.category === 'model');
  const available = modelOption?.options?.flatMap(item => typeof item.value === 'string' ? [item.value] : []) ?? [];
  if (modelOption ? !available.length : !options.length) {
    throw new DegradedStartupError('Antigravity 启动时未能拉取可用模型列表（上游网络异常），请重试');
  }
  const nativeModel = typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined;
  let selectedModel = context.session.model;
  if (superAgent && !(context.session.model_is_explicit ?? !!selectedModel)) {
    const fallback = selectedModel && available.includes(selectedModel) ? selectedModel : nativeModel;
    if (fallback) selectedModel = superAntigravityModel(fallback, available);
  }
  if (selectedModel) await choose('model', selectedModel, `当前账号不提供模型 ${selectedModel}，请刷新模型列表后重新选择`);
  const efforts = options.find(item => item.category === 'thought_level')?.options;
  let effort = context.session.reasoning_effort;
  if (superAgent && !(context.session.reasoning_effort_is_explicit ?? !!effort)) {
    effort = efforts?.some(item => item.value === 'medium') ? 'medium'
      : efforts?.find(item => item.value === effort) ? effort : null;
  }
  if (effort) await choose('thought_level', effort, '所选模型不支持该思考强度');
  const mode = planning ? 'plan' : getPermissionMode(context.session) === 'accept-edits' ? 'accept-edits' : 'default';
  await choose('mode', mode, `Antigravity 不提供 ${mode} 模式`);
  const model = String(options.find(item => item.category === 'model')?.currentValue ?? (context.session.model || 'unknown'));
  const currentThought = options.find(item => item.category === 'thought_level')?.currentValue;
  const resolvedEffort = typeof currentThought === 'string' && currentThought ? currentThought : (context.session.reasoning_effort ?? null);
  return { model, resolvedEffort };
}
