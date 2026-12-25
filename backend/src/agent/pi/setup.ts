import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveUserApiModelContextWindow, userPiHomeDir, type UserApiModelConfig } from '../../accounts/user-api.js';
import { HttpError } from '../../models.js';
import { vmProjectRoot, vmWorkingDirectory } from '../environment.js';
import {
  externalMcpServersFor, hubToolsFor, isClientDirect, isSuperAgent, nativeReadsEnabled, superNativeReadLimit, superReadModeOf,
} from '../orchestration-tools.js';
import { sanitizeToolSchemaForCompat } from '../../mcp/types.js';
import { getPermissionMode } from '../permissions.js';
import { conversationInstructions } from '../project-instructions.js';
import type { RunServices } from '../types.js';
import { buildPiExtensionSource } from './extension-program.js';

export interface PiRunSetup {
  agentDir: string;
  sessionDir: string;
  extensionPath: string;
  configPath: string;
  providerId: string;
  modelId: string;
  modelConfig: UserApiModelConfig;
  thinkingLevel: string | null;
  secrets: Record<string, string>;
  forkedSessionFile: string | null;
  close(): Promise<void>;
}

/**
 * Forks a Pi JSONL session file up to `anchorEntryId` (or full active leaf if omitted) into a fresh
 * session file for a branched conversation.
 */
async function materializeForkedSession(
  sourceFile: string,
  targetDir: string,
  cwd: string,
  anchorEntryId?: string | null,
): Promise<string | null> {
  let raw: string;
  try { raw = await readFile(sourceFile, 'utf8'); }
  catch { return null; }
  const lines = raw.split('\n').map(line => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  const entries: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try { entries.push(JSON.parse(line) as Record<string, unknown>); }
    catch { /* Skip corrupted trailing line if any. */ }
  }
  const byId = new Map<string, Record<string, unknown>>();
  let lastId: string | null = null;
  for (const entry of entries) {
    if (entry.type === 'session') continue;
    if (typeof entry.id === 'string') {
      byId.set(entry.id, entry);
      lastId = entry.id;
    }
  }
  const leafId = anchorEntryId && byId.has(anchorEntryId) ? anchorEntryId : lastId;
  if (!leafId) return null;
  const chain: Array<Record<string, unknown>> = [];
  let cursor: string | null = leafId;
  const visited = new Set<string>();
  while (cursor && byId.has(cursor) && !visited.has(cursor)) {
    visited.add(cursor);
    const entry: Record<string, unknown> = byId.get(cursor)!;
    chain.push(entry);
    cursor = typeof entry.parentId === 'string' ? entry.parentId : null;
  }
  chain.reverse();
  const newId = randomUUID();
  const timestamp = new Date().toISOString();
  const header = { type: 'session', version: 3, id: newId, timestamp, cwd, parentSession: sourceFile };
  const targetFile = path.join(targetDir, `${timestamp.replace(/[:.]/g, '-')}_${newId}.jsonl`);
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await writeFile(targetFile, `${[header, ...chain].map(item => JSON.stringify(item)).join('\n')}\n`, { mode: 0o600 });
  return targetFile;
}

function buildPiModelEntry(model: UserApiModelConfig, defaultApi: string) {
  return {
    id: model.id,
    name: model.name || model.id,
    api: defaultApi,
    reasoning: Boolean(model.reasoning),
    input: model.input?.length ? model.input : ['text'],
    contextWindow: resolveUserApiModelContextWindow(model),
    maxTokens: model.maxTokens && model.maxTokens > 0 ? model.maxTokens : 16_384,
    cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(model.compat ? { compat: model.compat } : {}),
  };
}

export async function preparePiRun(services: RunServices): Promise<PiRunSetup> {
  const { config, context } = services;
  if (!config.userApiProviders) throw new HttpError(500, '自定义 API 服务尚未初始化');
  const { provider, apiKey, headers, models } = config.userApiProviders.readSecrets(context.user.id, context.slot.id);

  const requestedModelId = context.session.model?.trim() || null;
  const selectedModel: UserApiModelConfig | undefined = requestedModelId
    ? (models.find(item => item.id === requestedModelId) ?? { id: requestedModelId, name: requestedModelId, reasoning: false, input: ['text'] })
    : models[0];
  if (!selectedModel) {
    throw new HttpError(400, `自定义 API「${provider.label}」尚未配置可用模型，请先在「设置 → 自定义 API」添加模型或点击刷新模型列表`);
  }

  const allModels = models.some(item => item.id === selectedModel.id) ? models : [selectedModel, ...models];
  const piHome = userPiHomeDir(config.dataDir, context.user.id);
  const runSuffix = `${context.session.id}-${randomBytes(4).toString('hex')}`;
  const agentDir = path.join(piHome, 'runtime', runSuffix);
  const sessionDir = path.join(piHome, 'sessions', context.session.id);
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });

  const secrets: Record<string, string> = {};
  if (apiKey) secrets.CLINAVAT_PI_API_KEY = apiKey;
  const headerRefs: Record<string, string> = {};
  let headerIdx = 0;
  for (const [key, value] of Object.entries(headers)) {
    const varName = `CLINAVAT_PI_HDR_${headerIdx++}`;
    secrets[varName] = value;
    headerRefs[key] = `$${varName}`;
  }

  const modelsJson = {
    providers: {
      [provider.id]: {
        name: provider.label,
        baseUrl: provider.base_url,
        api: provider.api_protocol,
        apiKey: apiKey ? '$CLINAVAT_PI_API_KEY' : 'not-needed',
        authHeader: provider.auth_header === 1,
        ...(Object.keys(headerRefs).length ? { headers: headerRefs } : {}),
        models: allModels.map(item => buildPiModelEntry(item, provider.api_protocol)),
      },
    },
  };

  const thinkingLevel = selectedModel.reasoning
    ? (context.session.reasoning_effort || 'medium')
    : null;

  const settingsJson = {
    quietStartup: true,
    defaultProvider: provider.id,
    defaultModel: selectedModel.id,
    ...(thinkingLevel ? { defaultThinkingLevel: thinkingLevel } : {}),
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 3 },
  };

  const clientDirect = isClientDirect(context);
  const projectRoot = vmProjectRoot(context, config.workspaceDir);
  const cwd = vmWorkingDirectory(context, config.workspaceDir);
  const allowedWriteRoot = context.session.agent_directory
    ? path.posix.join(projectRoot, context.session.agent_directory)
    : projectRoot;
  const shell = clientDirect
    ? null
    : context.project.execution_mode === 'local'
      ? (context.project.host_shell ?? null)
      : path.posix.join(projectRoot, '.bin', 'remote-shell');
  const allowLocalBash = !clientDirect
    && context.project.execution_mode === 'local'
    && !context.project.host_shell
    && config.execution.kind === 'process';

  const systemAppend = await conversationInstructions(
    context,
    'pi',
    config.orchestration?.briefing?.(context),
    config.workspaces,
  );
  const customSystemPrompt = config.userSystemPrompts?.resolve(context.user.id, {
    sessionPromptId: context.session.system_prompt_id,
    providerPromptId: provider.system_prompt_id,
  }) ?? null;
  const hubTools = [...hubToolsFor(config, context)];
  const seenToolNames = new Set(hubTools.map(item => item.name));
  for (const entry of externalMcpServersFor(config, context)) {
    for (const tool of entry.tools) {
      const qualifiedName = `${entry.server.slug}__${tool.name}`;
      if (seenToolNames.has(qualifiedName)) continue;
      seenToolNames.add(qualifiedName);
      hubTools.push({
        name: qualifiedName,
        description: tool.description ? `[MCP ${entry.server.slug}] ${tool.description}` : `[MCP ${entry.server.slug}] ${tool.name}`,
        inputSchema: sanitizeToolSchemaForCompat(tool.inputSchema),
      });
    }
  }

  const extensionConfig = {
    projectRoot,
    cwd,
    allowedWriteRoot,
    readOnly: context.session.agent_access === 'read' || context.session.agent_mode === 'plan' || isSuperAgent(context),
    planMode: context.session.agent_mode === 'plan',
    superAgent: isSuperAgent(context),
    superReadMode: superReadModeOf(context.session),
    nativeReadsEnabled: nativeReadsEnabled(context),
    superNativeReadLimit,
    permissionMode: getPermissionMode(context.session),
    clientDirect,
    shell,
    allowLocalBash,
    systemAppend,
    userSystemPrompt: customSystemPrompt?.content || null,
    userSystemPromptMode: customSystemPrompt?.mode || null,
    hubTools,
  };

  const extensionPath = path.join(agentDir, 'extension.mjs');
  const configPath = path.join(agentDir, 'config.json');
  await writeFile(path.join(agentDir, 'models.json'), JSON.stringify(modelsJson, null, 2), { mode: 0o600 });
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify(settingsJson, null, 2), { mode: 0o600 });
  await writeFile(configPath, JSON.stringify(extensionConfig), { mode: 0o600 });
  await writeFile(extensionPath, buildPiExtensionSource(), { mode: 0o600 });

  let forkedSessionFile: string | null = null;
  if (!context.session.native_session_id && context.session.fork_native_id && context.session.jsonl_file_path) {
    forkedSessionFile = await materializeForkedSession(
      context.session.jsonl_file_path,
      sessionDir,
      cwd,
      context.session.fork_native_anchor,
    );
  }

  return {
    agentDir,
    sessionDir,
    extensionPath,
    configPath,
    providerId: provider.id,
    modelId: selectedModel.id,
    modelConfig: selectedModel,
    thinkingLevel,
    secrets,
    forkedSessionFile,
    close: async () => {
      void config.mcp?.closeSession(context.session.id);
      await rm(agentDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
