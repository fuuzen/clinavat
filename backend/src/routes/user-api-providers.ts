import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import type { Context } from '../context.js';
import { HttpError } from '../models.js';
import { userApiHarnesses, userApiPresets, userApiProtocols, userApiRowToSlot } from '../accounts/user-api.js';
import { userSystemPromptModes, userSystemPromptPresets } from '../accounts/user-system-prompts.js';
import { refreshModelCatalog } from '../agent/model-catalog.js';

const modelSchema = z.object({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().max(200).optional(),
  description: z.string().max(1000).optional(),
  reasoning: z.boolean().optional(),
  reasoningEfforts: z.array(z.object({
    value: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(64),
    description: z.string().max(500).optional(),
  })).max(20).optional(),
  defaultReasoningEffort: z.string().trim().min(1).max(64).optional(),
  serviceTiers: z.array(z.object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(64),
    description: z.string().max(500).optional(),
  })).max(20).optional(),
  defaultServiceTier: z.string().trim().min(1).max(64).nullable().optional(),
  input: z.array(z.enum(['text', 'image'])).optional(),
  contextWindow: z.coerce.number().int().min(1024).max(10_000_000).optional(),
  maxTokens: z.coerce.number().int().min(128).max(1_000_000).optional(),
  cost: z.object({
    input: z.coerce.number().min(0).max(10_000),
    output: z.coerce.number().min(0).max(10_000),
    cacheRead: z.coerce.number().min(0).max(10_000).default(0),
    cacheWrite: z.coerce.number().min(0).max(10_000).default(0),
  }).optional(),
  compat: z.record(z.string(), z.unknown()).optional(),
});

const headersSchema = z.record(
  z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/, '请求头名称只能包含字母、数字、下划线和连字符'),
  z.string().max(4000),
);

const codexFeaturesSchema = z.object({
  webSearch: z.enum(['live', 'cached', 'disabled']).optional(),
  imageGeneration: z.boolean().optional(),
  responsesWebsocketsV2: z.boolean().optional(),
  apiKeyModelDiscovery: z.boolean().optional(),
  goals: z.boolean().optional(),
  sandboxNetworkAccess: z.boolean().optional(),
  wireApi: z.enum(['responses', 'chat']).optional(),
}).strict();

const createSchema = z.object({
  label: z.string().trim().min(1).max(80),
  harness: z.enum(userApiHarnesses).default('pi'),
  apiProtocol: z.enum(userApiProtocols),
  baseUrl: z.string().trim().min(1).max(500),
  modelCatalogUrl: z.string().trim().max(500).nullable().optional(),
  apiKey: z.string().max(4000).nullable().optional(),
  authHeader: z.boolean().optional(),
  supportsWebsockets: z.boolean().optional(),
  headers: headersSchema.nullable().optional(),
  codexFeatures: codexFeaturesSchema.nullable().optional(),
  systemPromptId: z.string().trim().min(1).max(64).nullable().optional(),
  models: z.array(modelSchema).max(250).optional(),
  status: z.enum(['IDLE', 'DISABLED']).optional(),
});

const updateSchema = createSchema.partial();

const probeDraftSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  apiProtocol: z.enum(userApiProtocols),
  baseUrl: z.string().trim().min(1).max(500),
  modelCatalogUrl: z.string().trim().max(500).nullable().optional(),
  apiKey: z.string().max(4000).nullable().optional(),
  clearApiKey: z.boolean().optional(),
  authHeader: z.boolean().optional(),
  headers: headersSchema.nullable().optional(),
});

const idParams = z.object({ id: z.string().trim().min(1).max(64) });

const adminSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  allowCustomBaseUrl: z.boolean().optional(),
  defaultWorkspaceEgressNode: z.string().trim().max(120).nullable().optional(),
});

const systemPromptCreateSchema = z.object({
  name: z.string().trim().min(1, '请输入模板名称').max(80),
  description: z.string().trim().max(200).nullable().optional(),
  mode: z.enum(userSystemPromptModes).default('append'),
  content: z.string().trim().min(1, '请输入 System Prompt 内容').max(32_000),
  isDefault: z.boolean().optional(),
}).strict();

const systemPromptUpdateSchema = systemPromptCreateSchema.partial().refine(
  value => Object.values(value).some(item => item !== undefined),
  { message: '请提供要更新的字段' },
);

export function userApiProviderRoutes(app: FastifyInstance, context: Context): void {
  app.get('/api/custom-api/providers', async (request) => {
    const user = request.user;
    return {
      settings: context.customApiSettings.view(),
      presets: userApiPresets,
      providers: context.userApiProviders.list(user.id),
    };
  });

  app.post('/api/custom-api/providers', async (request, reply) => {
    const user = request.user;
    const body = createSchema.parse(request.body);
    const created = context.userApiProviders.create(user.id, body, user.role === 'admin');
    context.events.broadcast(user.id, { type: 'slot', payload: { id: created.id } });
    return reply.code(201).send(created);
  });

  app.patch('/api/custom-api/providers/:id', async (request) => {
    const user = request.user;
    const { id } = idParams.parse(request.params);
    const body = updateSchema.parse(request.body);
    await context.agents.reclaimWhere({ slotId: id });
    const updated = context.userApiProviders.update(user.id, id, body, user.role === 'admin');
    context.events.broadcast(user.id, { type: 'slot', payload: { id: updated.id } });
    return updated;
  });

  app.delete('/api/custom-api/providers/:id', async (request) => {
    const user = request.user;
    const { id } = idParams.parse(request.params);
    await context.agents.reclaimWhere({ slotId: id });
    const running = context.store.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sessions WHERE user_id=? AND slot_id=? AND status IN ('running','waiting','pausing','paused')",
      user.id, id,
    )?.count ?? 0;
    if (running > 0) throw new HttpError(409, '有正在使用此 API 配置的对话，请先停止对话后再删除');
    context.userApiProviders.remove(user.id, id);
    context.events.broadcast(user.id, { type: 'slot', payload: { id } });
    return { deleted: true };
  });

  app.post('/api/custom-api/probe', async (request) => {
    const user = request.user;
    const body = probeDraftSchema.parse(request.body);
    return context.userApiProviders.probeDraft(
      user.id,
      body,
      context.config.execution,
      context.config.egress?.assertWorkspaceBound,
      user.role === 'admin',
    );
  });

  app.post('/api/custom-api/providers/:id/probe', async (request) => {
    const user = request.user;
    const { id } = idParams.parse(request.params);
    const row = context.userApiProviders.getRow(user.id, id);
    if (!row) throw new HttpError(404, '自定义 API 配置不存在');
    if (row.harness === 'codex') {
      const slot = userApiRowToSlot(row, context.config.dataDir);
      await refreshModelCatalog(context.config, { user, slot, session: { engine: 'codex' } });
      const updated = context.userApiProviders.get(user.id, id);
      context.events.broadcast(user.id, { type: 'slot', payload: { id } });
      return { provider: updated, models: updated.discoveredModels };
    }
    const result = await context.userApiProviders.probeModels(
      user.id,
      id,
      context.config.execution,
      context.config.egress?.assertWorkspaceBound,
    );
    context.events.broadcast(user.id, { type: 'slot', payload: { id } });
    return result;
  });

  app.get('/api/custom-api/system-prompts', async (request) => {
    const user = request.user;
    return {
      presets: userSystemPromptPresets,
      prompts: context.userSystemPrompts.list(user.id),
    };
  });

  app.post('/api/custom-api/system-prompts', async (request, reply) => {
    const user = request.user;
    const body = systemPromptCreateSchema.parse(request.body);
    const created = context.userSystemPrompts.create(user.id, body);
    if (created.isDefault) await context.agents.reclaimWhere({ userId: user.id });
    context.events.broadcast(user.id, { type: 'system-prompts', payload: { id: created.id } });
    return reply.code(201).send(created);
  });

  app.patch('/api/custom-api/system-prompts/:id', async (request) => {
    const user = request.user;
    const { id } = idParams.parse(request.params);
    const body = systemPromptUpdateSchema.parse(request.body);
    const updated = context.userSystemPrompts.update(user.id, id, body);
    await context.agents.reclaimWhere({ userId: user.id });
    context.events.broadcast(user.id, { type: 'system-prompts', payload: { id: updated.id } });
    return updated;
  });

  app.delete('/api/custom-api/system-prompts/:id', async (request) => {
    const user = request.user;
    const { id } = idParams.parse(request.params);
    const { affectedProviderIds } = context.userSystemPrompts.remove(user.id, id);
    await context.agents.reclaimWhere({ userId: user.id });
    for (const providerId of affectedProviderIds) {
      context.events.broadcast(user.id, { type: 'slot', payload: { id: providerId } });
    }
    context.events.broadcast(user.id, { type: 'system-prompts', payload: { id, deleted: true } });
    return { deleted: true };
  });

  app.get('/api/admin/custom-api/settings', async (request) => {
    requireAdmin(request);
    return context.customApiSettings.view();
  });

  app.put('/api/admin/custom-api/settings', async (request) => {
    requireAdmin(request);
    const body = adminSettingsSchema.parse(request.body);
    return context.customApiSettings.save(body);
  });
}
