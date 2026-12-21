import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { agentHostInfo, projectFor, sessionFor, withResourceLocks, type Context } from '../context.js';
import { HttpError, type Session, type User } from '../models.js';
import { resolveAgentSelection, validateAgentSelection } from '../agent/model-catalog.js';
import { permissionModes, validatePermissionMode } from '../agent/permissions.js';
import { slotForUser } from '../accounts/access.js';
import { isUserApiSlotId } from '../accounts/user-api.js';
import { nativeSessionLost } from '../accounts/session-state/index.js';
import { agentModes, rolePresets, validateSessionSettings } from '../agent/session-settings.js';
import { expandProjectReferences } from '../runtime/project-references.js';
import { imageTypes, maxImagesPerMessage, messageImages, readImage, saveImage, storedImages } from '../message-images.js';
import { engineProfiles } from '../agent/engines.js';
import { orchestrationModeOf } from '../agent/orchestration-tools.js';
import type { MessageSource } from '../agent/types.js';
import { codexInspectToolsChanged } from '../agent/codex/goal.js';
import { resetReviewsForUserMessage } from '../orchestration/board.js';

export const selectedSlotId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
export const selectionFields = {
  model: z.string().trim().min(1).max(200).nullable().optional(),
  reasoningEffort: z.string().trim().min(1).max(32).nullable().optional(),
  // Codex only: "default" is standard speed, null follows the model's or CLI's default.
  serviceTier: z.string().trim().min(1).max(64).nullable().optional(),
  permissionMode: z.enum(permissionModes).optional(),
  agentMode: z.enum(agentModes).optional(),
  rolePreset: z.enum(rolePresets).optional(),
  systemPromptId: z.string().trim().min(1).max(64).nullable().optional(),
};

export const messageInput = z.object({ content: z.string().trim().max(100000), slotId: selectedSlotId.optional(),
  // z.object strips extra composer settings. Orchestration policy changes are applied through PATCH before sending.
  // IDs from the conversation's image uploads.
  images: z.array(z.uuid()).max(maxImagesPerMessage, `每条消息最多附带 ${maxImagesPerMessage} 张图片`).default([]),
  // How a message sent during a running reply is handled; ignored when the conversation is idle.
  mode: z.enum(['steer', 'queue', 'interrupt']).default('steer'), ...selectionFields })
  .refine(input => input.content || input.images.length, '消息不能为空');

export function sessionMessageRoutes(app: FastifyInstance, context: Context) {
  // Uploads stay below the proxies' 1 MiB request limit; the browser scales larger images down first.
  app.addContentTypeParser(imageTypes, { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.post('/api/sessions/:id/messages', async request => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    return sendSessionMessage(context, request.user, id, messageInput.parse(request.body));
  });
  app.post('/api/sessions/:id/images', async request => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    if (sessionFor(context, id, request.user.id).archived_at) throw new HttpError(409, '对话已归档，请先恢复后再继续');
    if (!Buffer.isBuffer(request.body)) throw new HttpError(415, '仅支持上传 PNG、JPEG、GIF 和 WebP 图片');
    const mediaType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    return { id: saveImage(context.store, id, mediaType, request.body) };
  });
  app.get('/api/sessions/:id/images/:imageId', async (request, reply) => {
    const { id, imageId } = z.object({ id: z.uuid(), imageId: z.uuid() }).parse(request.params);
    sessionFor(context, id, request.user.id);
    const image = readImage(context.store, id, imageId);
    if (!image) throw new HttpError(404, '图片不存在或已删除');
    return reply.type(image.media_type).send(Buffer.from(image.data));
  });
  app.get('/api/sessions/:id/btw', async request => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    sessionFor(context, id, request.user.id);
    return context.btw.list(id);
  });
  app.post('/api/sessions/:id/btw', async (request, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const input = z.object({
      question: z.string().trim().min(1, '请输入旁路提问内容').max(20000),
      slotId: selectedSlotId.nullable().optional(),
      model: selectionFields.model,
      reasoningEffort: selectionFields.reasoningEffort,
    }).strict().parse(request.body);
    return reply.code(201).send(await context.btw.ask(request.user, id, input.question, input));
  });
  app.post('/api/sessions/:id/btw/:btwId/cancel', async request => {
    const { id, btwId } = z.object({ id: z.uuid(), btwId: z.uuid() }).parse(request.params);
    sessionFor(context, id, request.user.id);
    return context.btw.cancel(request.user.id, id, btwId);
  });
  app.delete('/api/sessions/:id/btw/:btwId', async request => {
    const { id, btwId } = z.object({ id: z.uuid(), btwId: z.uuid() }).parse(request.params);
    sessionFor(context, id, request.user.id);
    context.btw.remove(request.user.id, id, btwId);
    return { ok: true };
  });
}

/** How the Hub sends on a master agent's behalf: who wrote the message, and what the CLI receives for it. */
export interface MessageDelivery {
  source?: MessageSource;
  /** Wraps the expanded content into the prompt the CLI receives; the saved message keeps the content. */
  prompt(expanded: string): string;
}

const nativeLostNotice = '原生会话文件已不存在，无法恢复原会话。已自动续接上下文：本条消息将启动全新底层会话，并附带近期对话记录。';

/** Whether the native conversation this run would resume or fork from has disappeared from the engine's store. */
async function nativeHistoryLost(dataDir: string, userId: string, session: Session): Promise<boolean> {
  if (session.native_session_id) {
    return nativeSessionLost(dataDir, userId, session.engine, session.native_session_id, session.jsonl_file_path);
  }
  return !!session.fork_native_id && nativeSessionLost(dataDir, userId, session.engine, session.fork_native_id);
}

/** Sends a message as the user would from the composer: it starts a turn, or joins the running one. */
export async function sendSessionMessage(context: Context, user: User, id: string, input: z.infer<typeof messageInput>,
  delivery?: MessageDelivery) {
  const { store, events, agents, workspaces, turns, config } = context;
  const original = sessionFor(context, id, user.id);
  return withResourceLocks(context, [`session:${id}`], async () => {
    const session = sessionFor(context, id, user.id);
    if (session.archived_at) throw new HttpError(409, '对话已归档，请先恢复后再继续');
    let project = projectFor(context, session.project_id, user.id);
    // A child agent's worktree is removed while it has nothing to merge, and comes back for its next message.
    if (project.parent_project_id && project.sync_status === 'DORMANT') {
      if (!context.worktrees) throw new HttpError(503, 'worktree 服务尚未就绪');
      project = await context.worktrees.revive(project);
    }
    if (session.slot_mode === 'auto' && input.slotId !== undefined) throw new HttpError(400, '当前对话自动选择账号，请勿指定固定账号');
    const currentRuntime = agents.view(id);
    if (currentRuntime.switching) throw new HttpError(409, '正在切换账号，请等待完成或停止对话');
    if (currentRuntime.settling) throw new HttpError(409, '正在回收账号状态，请等待完成或停止对话');
    const auto = session.slot_mode === 'auto';
    const host = agentHostInfo(context, project.dev_host_id, user.id);
    const isClientDirect = host.kind === 'client' && project.client_mode !== 'mirrored';
    if (!isClientDirect && (project.execution_mode === 'local' ? project.sync_status !== 'LOCAL' : project.sync_status !== 'WATCHING')) {
      throw new HttpError(409, project.execution_mode === 'local' ? '请先检查本机项目目录是否可访问' : '请先恢复项目同步');
    }
    const resetModel = !auto && input.slotId !== undefined && input.slotId !== session.slot_id;
    const model = input.model === undefined ? resetModel ? null : session.model : input.model;
    const reasoningEffort = input.reasoningEffort === undefined ? resetModel ? null : session.reasoning_effort : input.reasoningEffort;
    const serviceTier = input.serviceTier === undefined ? resetModel ? null : session.service_tier : input.serviceTier;
    const permissionMode = validatePermissionMode(session.engine, input.permissionMode ?? session.permission_mode);
    const { agentMode, rolePreset } = validateSessionSettings(session.engine,
      input.agentMode ?? session.agent_mode ?? 'normal', input.rolePreset ?? session.role_preset ?? 'default');
    const canSelect = !currentRuntime.resident
      || (!currentRuntime.turnActive && !currentRuntime.tasks.length && !currentRuntime.queue.length);
    const slotId = auto && canSelect
      ? (await context.slots.select({ userId: user.id, engine: session.engine,
        model, preferredSlotId: session.slot_id }, candidate => validateAgentSelection(config,
        { user, slot: candidate, session: { engine: session.engine } }, { model, reasoningEffort, serviceTier }))).id
      : input.slotId ?? session.slot_id;
    if (!slotId) throw new HttpError(409, '请先为当前对话选择授权槽位');
    const slot = slotForUser(store, slotId, user.id, session.engine);
    const isCustomSlot = isUserApiSlotId(slot.id);
    const rawSystemPromptId = input.systemPromptId === undefined
      ? (isCustomSlot ? (session.system_prompt_id ?? null) : null)
      : context.userSystemPrompts.validateBinding(user.id, input.systemPromptId);
    if (rawSystemPromptId !== null && !isCustomSlot) {
      throw new HttpError(400, '自定义 System Prompt 仅适用于自定义 API 引擎');
    }
    const systemPromptId = isCustomSlot ? rawSystemPromptId : null;
    const resolvedSystemPrompt = isCustomSlot
      ? context.userSystemPrompts.resolveForSlot(user.id, slot.id, systemPromptId)
      : null;
    const systemPromptSignature = context.userSystemPrompts.signature(resolvedSystemPrompt);
    // The conversation keeps what it chose; the run also applies the user's defaults for what it left open.
    const resolved = await resolveAgentSelection(config, { user, slot, session },
      { model, reasoningEffort, serviceTier }, context.agentDefaults.forUser(user.id, session.engine), true);
    const slashMatch = !delivery ? /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(input.content) : null;
    const slashName = slashMatch?.[1]?.toLowerCase() ?? null;
    const slashArgs = slashMatch?.[2]?.trim() ?? '';
    const compact = slashName === 'compact';
    if (compact) input.content = input.content.replace(/^\/compact/i, '/compact');
    const nativeSlash = !compact && !!slashName && engineProfiles[session.engine].nativeSlashCommands.includes(slashName);
    if (nativeSlash && slashName) input.content = input.content.replace(/^\/[a-z][\w-]*/i, `/${slashName}`);
    if (slashName && !compact && !nativeSlash) {
      throw new HttpError(400, '当前网页端不支持这个命令，请输入 / 查看可用命令');
    }
    if (nativeSlash && slashName === 'goal') {
      if (!slashArgs) throw new HttpError(400, '请输入目标内容，例如：/goal 完成接口重构并确保构建通过');
      if (agentMode === 'plan') throw new HttpError(409, '请先切换到 Normal 模式，再使用 /goal');
    }
    if (compact && !engineProfiles[session.engine].compact) throw new HttpError(400, `${engineProfiles[session.engine].label} 暂不支持 /compact`);
    if (compact && !session.native_session_id) throw new HttpError(409, '请先开始一次对话，再压缩原生上下文');
    if (compact && session.engine === 'codex' && input.content !== '/compact') {
      throw new HttpError(400, 'Codex 的 /compact 暂不接受附加参数');
    }
    if (compact && input.images.length) throw new HttpError(400, '/compact 不能附带图片');
    const images = messageImages(store, id, input.images);
    // A resident process already holds its native conversation; only a fresh process resumes from the store.
    const nativeLost = !agents.view(id).resident && await nativeHistoryLost(config.dataDir, user.id, session);
    if (compact && nativeLost) throw new HttpError(409, '原生会话文件已不存在，无法压缩；请直接发送消息以续接上下文');
    const renewThread = !compact && (nativeLost || codexInspectToolsChanged(session, project, host));
    const runContext = {
      runtime_home: slot.home_dir,
      runtime_kind: 'conversation' as const,
      user, project, host, slot,
      session: { ...session, slot_id: slot.id, model: resolved.model, reasoning_effort: resolved.reasoningEffort,
        service_tier: resolved.serviceTier, permission_mode: permissionMode,
        model_is_explicit: !!model, reasoning_effort_is_explicit: !!reasoningEffort, agent_mode: agentMode, role_preset: rolePreset,
        system_prompt_id: systemPromptId, system_prompt_signature: systemPromptSignature,
        ...(renewThread ? { native_session_id: null, jsonl_file_path: null, fork_native_id: null, fork_native_anchor: null } : {}),
        ...(compact ? { command: 'compact' as const } : {}) },
    };
    const runtime = agents.view(id);
    const messageId = randomUUID();
    if (runtime.resident && (runtime.turnActive || agents.accepts(id, runContext))) {
      // The resident process keeps the settings it started with; the composer locks them while a reply runs.
      if (compact) throw new HttpError(409, '请等待当前回复结束后再压缩上下文');
      if (nativeSlash && runtime.turnActive && input.mode === 'steer') {
        throw new HttpError(409, `当前对话正在执行，请等待结束或切换为「排队 / 打断」后再发送 /${slashName}`);
      }
      try { await workspaces.flush(project); }
      catch (error) {
        store.run("UPDATE projects SET sync_status='ERROR' WHERE id=?", project.id);
        events.emit(user.id, { type: 'project', payload: { id: project.id, sync_status: 'ERROR' } });
        throw error;
      }
      const expanded = await expandProjectReferences(workspaces, project, input.content);
      const prompt = delivery ? delivery.prompt(expanded) : expanded;
      return { sessionId: id, messageId, status: await agents.send(id, input.mode, input.content, prompt, images, delivery?.source, messageId) };
    }
    // Different settings or a command need a new process; an idle one exits first.
    await agents.reclaim(id);
    if (agents.isBusy(id) || ['running', 'waiting', 'pausing', 'paused'].includes(session.status) || config.credentials.isSessionBusy(id)) {
      throw new HttpError(409, agents.isBusy(id) ? '后台任务仍在运行，请先停止后台任务再更换设置' : '当前对话仍在运行或回收状态，请等待结束或先停止');
    }
    // Reserve before persisting a turn, including model validation and workspace preparation.
    const release = await config.credentials.acquire(runContext);
    try {
      try { await workspaces.flush(project); }
      catch (error) {
        store.run("UPDATE projects SET sync_status='ERROR' WHERE id=?", project.id);
        events.emit(user.id, { type: 'project', payload: { id: project.id, sync_status: 'ERROR' } });
        throw error;
      }
      const expanded = compact ? input.content : await expandProjectReferences(workspaces, project, input.content);
      const expandedContent = delivery ? delivery.prompt(expanded) : expanded;
      if (auto) await context.slots.ensureEligible(slot, user.id, model);
      const noticeId = nativeLost ? randomUUID() : undefined;
      store.transaction(() => {
        if (renewThread) turns.clearNativeSession(id);
        if (noticeId) store.run("INSERT INTO messages(id,session_id,role,content) VALUES(?,?,'system',?)", noticeId, id, nativeLostNotice);
        store.run(`UPDATE sessions SET slot_id=?,model=?,reasoning_effort=?,service_tier=?,permission_mode=?,agent_mode=?,role_preset=?,system_prompt_id=?,
          status='running',updated_at=datetime('now') WHERE id=?`,
          slot.id, model, reasoningEffort, serviceTier, permissionMode, agentMode, rolePreset, systemPromptId, id);
        store.run("INSERT INTO messages(id,session_id,role,content,images,source) VALUES(?,?,'user',?,?,?)", messageId, id, input.content,
          storedImages(images), delivery?.source ?? null);
      });
      if (!delivery?.source) resetReviewsForUserMessage(context, session);
      turns.start(id, messageId, { slotId: slot.id, credentialRevision: slot.credential_revision }, messageId, {
        model: resolved.model,
        reasoningEffort: resolved.reasoningEffort,
        serviceTier: resolved.serviceTier,
        agentMode,
        orchestrationMode: orchestrationModeOf(session),
      });
      for (const shown of noticeId ? [noticeId, messageId] : [messageId]) {
        events.emit(user.id, { type: 'message', sessionId: id, payload: store.get('SELECT * FROM messages WHERE id=?', shown) });
      }
      try {
        // A branch's first run forks its source's native history, which already holds the copied messages.
        // On rollover / native restart, skip raw child report dumps since synthesis replies, task board and memories already carry the state.
        const previousMessages = !runContext.session.native_session_id && !runContext.session.fork_native_id
          ? store.all<{ role: string; content: string }>(
              `SELECT role,substr(content,1,2000) AS content FROM (
                 SELECT rowid,role,content FROM messages
                 WHERE session_id=? AND id NOT IN (?,?) AND (source IS NULL OR source<>'report')
                 ORDER BY rowid DESC LIMIT 14
               ) ORDER BY rowid`,
              id, messageId, noticeId ?? messageId,
            )
          : [];
        const prompt = previousMessages.length
          ? expandedContent.startsWith('/')
            ? `${expandedContent}\n\nThe native session was restarted. The following is saved conversation history for context; file paths may refer to the former workspace location. Use the current project working directory.\n<previous_conversation>\n${JSON.stringify(previousMessages)}\n</previous_conversation>`
            : `The native session was restarted. The following is saved conversation history for context; file paths may refer to the former workspace location. Use the current project working directory.\n<previous_conversation>\n${JSON.stringify(previousMessages)}\n</previous_conversation>\n\nCurrent user request:\n${expandedContent}`
          : expandedContent;
        await agents.start({ ...runContext, session: { ...runContext.session, turn_id: messageId } }, prompt, undefined, images);
        return { sessionId: id, messageId, status: 'running' };
      } catch (error) {
        turns.finish(id, 'error');
        store.run("UPDATE sessions SET status='error',updated_at=datetime('now') WHERE id=?", id);
        const message = error instanceof Error ? error.message : String(error);
        events.emit(user.id, { type: 'error', sessionId: id, payload: { message } });
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, message);
      }
    } finally { await release(); }
  }, [`project:${original.project_id}`]);
}
