import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveUserApiModelContextWindow, userPiHomeDir } from '../../accounts/user-api.js';
import { agentEnvironment, agentScope, observeProcessClose, terminateProcess, vmWorkingDirectory } from '../environment.js';
import { readJsonLines } from '../ndjson.js';
import type { BtwEngineInput } from './types.js';

/** Cold read-only `/btw` side question runner for Pi custom API providers (no tools, no session). */
export async function runPiBtw(input: BtwEngineInput): Promise<string> {
  const { config, context, question, snapshot, signal, onDelta } = input;
  if (signal.aborted) throw new Error('旁路提问已取消');
  if (!config.userApiProviders) throw new Error('自定义 API 服务尚未初始化');
  const { provider, apiKey, headers, models } = config.userApiProviders.readSecrets(context.user.id, context.slot.id);
  const modelId = context.session.model?.trim() || models[0]?.id;
  if (!modelId) throw new Error('该自定义 API 未配置模型');
  const modelEntry = models.find(item => item.id === modelId) ?? { id: modelId, name: modelId, reasoning: false, input: ['text' as const] };

  const piHome = userPiHomeDir(config.dataDir, context.user.id);
  const agentDir = path.join(piHome, 'runtime', `btw-${randomBytes(4).toString('hex')}`);
  await mkdir(agentDir, { recursive: true, mode: 0o700 });

  const secrets: Record<string, string> = {};
  if (apiKey) secrets.CLINAVAT_PI_API_KEY = apiKey;
  const headerRefs: Record<string, string> = {};
  let idx = 0;
  for (const [key, value] of Object.entries(headers)) {
    const name = `CLINAVAT_PI_HDR_${idx++}`;
    secrets[name] = value;
    headerRefs[key] = `$${name}`;
  }

  await writeFile(path.join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      [provider.id]: {
        name: provider.label,
        baseUrl: provider.base_url,
        api: provider.api_protocol,
        apiKey: apiKey ? '$CLINAVAT_PI_API_KEY' : 'not-needed',
        authHeader: provider.auth_header === 1,
        ...(Object.keys(headerRefs).length ? { headers: headerRefs } : {}),
        models: [{
          id: modelEntry.id,
          name: modelEntry.name || modelEntry.id,
          api: provider.api_protocol,
          reasoning: Boolean(modelEntry.reasoning),
          input: ['text'],
          contextWindow: resolveUserApiModelContextWindow(modelEntry),
          maxTokens: modelEntry.maxTokens || 8_192,
          cost: modelEntry.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      },
    },
  }), { mode: 0o600 });

  const scope = agentScope(context, config.workspaceDir);
  const cwd = vmWorkingDirectory(context, config.workspaceDir);
  const binary = await config.execution.binary(scope, 'pi');
  const promptText = [
    'Answer the following brief side question using only the conversation snapshot below. Do not invoke any tools.',
    snapshot ? `\n<conversation_snapshot>\n${snapshot}\n</conversation_snapshot>` : '',
    `\nQuestion:\n${question}`,
  ].join('\n');

  const args = [
    '--mode', 'rpc',
    '--no-session',
    '--agent-dir', agentDir,
    '--provider', provider.id,
    '--model', modelId,
    '--no-extensions', '--no-tools', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline',
  ];

  const child = await config.execution.spawn(binary, args, {
    scope,
    cwd,
    env: { ...agentEnvironment(config.execution, context, scope), PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir },
    secrets,
  }).catch(async (error: unknown) => {
    await rm(agentDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  });

  const closed = observeProcessClose(child);
  child.stderr.resume();
  const abort = () => terminateProcess(child);
  signal.addEventListener('abort', abort, { once: true });

  let answer = '';
  let failure: string | null = null;
  let settledResolve!: () => void;
  const settled = new Promise<void>(resolve => { settledResolve = resolve; });

  const lines = readJsonLines(child.stdout, value => {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, any>;
    if (record.type === 'message_update' && record.assistantMessageEvent?.type === 'text_delta' && typeof record.assistantMessageEvent.delta === 'string') {
      answer += record.assistantMessageEvent.delta;
      onDelta(record.assistantMessageEvent.delta);
    } else if (record.type === 'message_end' && record.message?.role === 'assistant' && record.message.stopReason === 'error') {
      failure = String(record.message.errorMessage || 'Pi 旁路提问失败');
    } else if (record.type === 'agent_settled') {
      settledResolve();
    }
  }, () => settledResolve());

  try {
    child.stdin.write(`${JSON.stringify({ id: 'btw-1', type: 'prompt', message: promptText })}\n`);
    await Promise.race([settled, closed]);
    if (!child.stdin.destroyed) child.stdin.end();
    await closed.catch(() => undefined);
    if (signal.aborted) throw new Error('旁路提问已取消');
    if (failure) throw new Error(failure);
    return answer.trim() || '（无回答内容）';
  } finally {
    lines.close();
    signal.removeEventListener('abort', abort);
    terminateProcess(child);
    await rm(agentDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
