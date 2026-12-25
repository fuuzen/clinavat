import { http, HttpResponse } from "msw";
import type { AgentPanelView, OrchestrationMode, Session, Slot, SlotMode } from "../../src/types";
import type { CodexGoal } from "../../src/components/chat/native/useCodexGoal";
import { answerQuestion, asPayload, controlRun, decideApproval, isRunning, startRun } from "../agent";
import { emit } from "../events";
import { db, findSession, timestamp, touchSession } from "../store";
import { fail, ok, readBody } from "./respond";

interface SessionInput {
  projectId?: string;
  engine?: Session["engine"];
  slotId?: string;
  slotMode?: SlotMode;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  permissionMode?: Session["permission_mode"];
  agentMode?: Session["agent_mode"];
  rolePreset?: Session["role_preset"];
  orchestration?: boolean;
  orchestrationMode?: OrchestrationMode;
  agentProfiles?: string[] | null;
  questionMode?: Session["question_mode"];
  questionTimeoutMs?: Session["question_timeout_ms"];
  title?: string;
  content?: string;
  images?: string[];
  mode?: "steer" | "queue" | "interrupt";
}

const goals = new Map<string, CodexGoal>();
const images = new Map<string, Blob>();
const busyMessage = "对话仍在运行，请等待结束或先停止后修改";

function chooseSlot(engine: Session["engine"], mode: SlotMode, slotId?: string | null): Slot | undefined {
  const usable = db.slots.filter(slot => slot.engine === engine && slot.status === "IDLE" && (!slot.in_use || slot.in_use_by_you));
  const selected = usable.find(slot => slot.id === slotId);
  return mode === "auto" ? selected ?? usable[0] : selected;
}

function invalidMode(engine: Session["engine"], mode: SlotMode): boolean {
  return !["manual", "auto"].includes(mode) || mode === "auto" && engine !== "claude";
}

function goalAction(sessionId: string, action: string, objective?: string): CodexGoal | null {
  const current = goals.get(sessionId);
  const now = Math.floor(Date.now() / 1000);
  if (action === "create" || (action === "edit" && current)) {
    goals.set(sessionId, {
      threadId: sessionId, objective: objective || current?.objective || "", status: "active", tokenBudget: null,
      tokensUsed: current?.tokensUsed ?? 0, timeUsedSeconds: current?.timeUsedSeconds ?? 0, createdAt: current?.createdAt ?? now, updatedAt: now,
    });
  } else if (current && (action === "pause" || action === "resume")) {
    Object.assign(current, { status: action === "pause" ? "paused" : "active", updatedAt: now });
  }
  const goal = goals.get(sessionId) ?? null;
  emit({ type: "goal", sessionId, payload: { goal } });
  return goal;
}

function agentPanelOf(sessionId: string): AgentPanelView {
  const panel = db.agentPanels[sessionId];
  if (!panel) return { agents: [], tasks: [], memories: [], discussions: [], pendingReports: 0, reportsPaused: false };
  return {
    ...panel,
    agents: panel.agents.map((agent) => {
      const child = findSession(agent.sessionId);
      return child ? { ...agent, archived: Boolean(child.archived_at), status: child.status } : agent;
    }),
  };
}

export const sessionHandlers = [
  http.post("/api/sessions", async ({ request }) => {
    const input = await readBody<SessionInput>(request);
    if (!db.projects.some((project) => project.id === input.projectId)) return fail(400, "项目不存在");
    const engine = input.engine ?? "claude";
    const slotMode = input.slotMode ?? "manual";
    if (invalidMode(engine, slotMode)) return fail(400, "自动选择仅适用于 Claude 对话");
    if (slotMode === "auto" && input.slotId !== undefined) return fail(400, "自动选择时无需指定账号");
    const slot = chooseSlot(engine, slotMode, input.slotId);
    if (!slot) return fail(409, "当前没有可用的授权账号");
    const orchestrationMode: OrchestrationMode = input.orchestrationMode ?? (input.orchestration ? "hybrid" : "off");
    const session: Session = {
      id: crypto.randomUUID(), project_id: input.projectId!, engine, slot_mode: slotMode, slot_id: slot.id,
      title: input.title || "新对话", status: "idle", updated_at: timestamp(), model: input.model ?? null,
      reasoning_effort: input.reasoningEffort ?? null, service_tier: input.serviceTier ?? null, permission_mode: input.permissionMode ?? db.agentDefaults[engine].permissionMode ?? "auto",
      agent_mode: input.agentMode ?? "normal", role_preset: input.rolePreset ?? "default",
      orchestration: orchestrationMode !== "off" ? 1 : 0,
      orchestration_mode: orchestrationMode,
    };
    db.sessions.unshift(session);
    return HttpResponse.json(session, { status: 201 });
  }),
  http.patch("/api/sessions/:id", async ({ params, request }) => {
    const id = String(params.id);
    const input = await readBody<SessionInput>(request);
    const current = findSession(id);
    if (!current) return fail(404, "对话不存在");
    const settingsChanged = [input.permissionMode, input.agentMode, input.rolePreset, input.slotId, input.slotMode].some((value) => value !== undefined);
    if (settingsChanged && isRunning(id)) return fail(409, busyMessage);
    const slotMode = input.slotMode ?? (input.slotId !== undefined ? "manual" : current.slot_mode);
    if (invalidMode(current.engine, slotMode)) return fail(400, "自动选择仅适用于 Claude 对话");
    if (slotMode === "auto" && input.slotId !== undefined) return fail(400, "自动选择时无需指定账号");
    if (slotMode === "manual" && (input.slotId !== undefined || input.slotMode !== undefined)
      && !chooseSlot(current.engine, slotMode, input.slotId ?? current.slot_id)) return fail(409, "所选授权账号不可用");
    const changedSlot = input.slotId !== undefined && input.slotId !== current.slot_id;
    const nextOrchMode: OrchestrationMode | undefined = input.orchestrationMode
      ?? (input.orchestration === undefined ? undefined : input.orchestration ? "hybrid" : "off");
    const session = touchSession(id, Object.fromEntries(Object.entries({
      title: input.title, permission_mode: input.permissionMode, agent_mode: input.agentMode,
      role_preset: input.rolePreset, slot_id: input.slotId, slot_mode: slotMode,
      question_mode: input.questionMode, question_timeout_ms: input.questionTimeoutMs,
      orchestration: nextOrchMode === undefined ? undefined : nextOrchMode !== "off" ? 1 : 0,
      orchestration_mode: nextOrchMode,
      agent_profiles: input.agentProfiles === undefined ? undefined : input.agentProfiles ? JSON.stringify(input.agentProfiles) : null,
      ...(changedSlot ? { model: null, reasoning_effort: null, service_tier: null } : {}),
    }).filter(([, value]) => value !== undefined)));
    emit({ type: "session", sessionId: id, payload: asPayload(session!) });
    return HttpResponse.json(session);
  }),
  http.delete("/api/sessions/:id", ({ params }) => {
    if (isRunning(String(params.id))) return fail(409, "请等待会话结束，或先停止会话");
    db.sessions = db.sessions.filter((session) => session.id !== params.id);
    return ok();
  }),
  ...(["archive", "unarchive"] as const).map((action) => http.post(`/api/sessions/:id/${action}`, ({ params }) => {
    const session = findSession(String(params.id));
    if (!session) return fail(404, "对话不存在");
    if (action === "archive" && isRunning(session.id)) return fail(409, "请等待会话结束，或先停止会话");
    session.archived_at = action === "archive" ? session.archived_at ?? timestamp() : null;
    if (session.parent_session_id) {
      emit({ type: "agents", sessionId: session.parent_session_id, payload: asPayload(agentPanelOf(session.parent_session_id)) });
    }
    return HttpResponse.json(session);
  })),
  // Mirrors the Hub: a branch copies the messages and turns through the chosen turn under new IDs.
  http.post("/api/sessions/:id/fork", async ({ params, request }) => {
    const source = findSession(String(params.id));
    if (!source) return fail(404, "对话不存在");
    const { turnId } = await readBody<{ turnId?: string }>(request);
    const turns = db.turns.filter((turn) => turn.session_id === source.id);
    const index = turns.findIndex((turn) => turn.id === turnId);
    if (index < 0) return fail(404, "轮次不存在");
    if (!["completed", "interrupted", "error"].includes(turns[index].status)) return fail(409, "请等这一轮结束后再从这里分支");
    const fork: Session = { ...source, id: crypto.randomUUID(), title: `${source.title} · 分支`, status: "idle",
      updated_at: timestamp(), archived_at: null, forked_from_session_id: source.id, forked_from_turn_id: turns[index].id };
    const messages = db.messages.filter((message) => message.session_id === source.id);
    const next = turns[index + 1];
    const boundary = next ? messages.findIndex((message) => message.id === next.user_message_id) : messages.length;
    const copies = new Map(messages.slice(0, boundary < 0 ? messages.length : boundary).map((message) => [message.id, crypto.randomUUID()]));
    for (const message of messages) {
      if (copies.has(message.id)) db.messages.push({ ...message, id: copies.get(message.id)!, session_id: fork.id });
    }
    for (const turn of turns.slice(0, index + 1)) {
      const userMessageId = copies.get(turn.user_message_id);
      if (!userMessageId) continue;
      db.turns.push({ ...turn, id: crypto.randomUUID(), session_id: fork.id, user_message_id: userMessageId,
        assistant_message_id: turn.assistant_message_id ? copies.get(turn.assistant_message_id) ?? null : null });
    }
    db.sessions.unshift(fork);
    return HttpResponse.json(fork, { status: 201 });
  }),
  // Uploaded images live in page memory, like the rest of the demo data.
  http.post("/api/sessions/:id/images", async ({ params, request }) => {
    if (!findSession(String(params.id))) return fail(404, "对话不存在");
    const id = crypto.randomUUID();
    images.set(id, await request.blob());
    return HttpResponse.json({ id });
  }),
  http.get("/api/sessions/:id/images/:imageId", ({ params }) => {
    const image = images.get(String(params.imageId));
    return image ? new HttpResponse(image, { headers: { "Content-Type": image.type } }) : fail(404, "图片不存在或已删除");
  }),
  http.get("/api/sessions/:id/messages", ({ params }) =>
    HttpResponse.json(db.messages.filter((message) => message.session_id === params.id))),
  http.get("/api/sessions/:id/runtime", ({ params }) => {
    const id = String(params.id);
    // Demo reviewSession keeps a background integration-test job so the sleeping mascot state can be previewed directly.
    if (id === "00000000-0000-4000-8000-000000000402") {
      return HttpResponse.json({
        resident: true,
        turnActive: false,
        queue: [],
        tasks: [
          {
            id: "demo-bg-job-1",
            type: "shell",
            description: "npm run test:integration -- --watch",
            command: "npm run test:integration -- --watch",
            status: "running",
            startedAt: timestamp(-12),
            canStop: true,
          },
        ],
      });
    }
    return HttpResponse.json({ resident: false, turnActive: false, queue: [], tasks: [] });
  }),
  http.get("/api/sessions/:id/agents", ({ params }) => HttpResponse.json(agentPanelOf(String(params.id)))),
  http.delete("/api/sessions/:id/agents/memories/:key", ({ params }) => {
    const id = String(params.id);
    const key = decodeURIComponent(String(params.key));
    const panel = db.agentPanels[id];
    if (panel) panel.memories = panel.memories.filter((entry) => entry.key !== key);
    const next = agentPanelOf(id);
    emit({ type: "agents", sessionId: id, payload: asPayload(next) });
    return HttpResponse.json(next);
  }),
  http.get("/api/agent-profiles", () => HttpResponse.json(db.agentProfiles)),
  http.post("/api/agent-profiles", async ({ request }) => {
    const body = await readBody<{
      name: string; engine: Session["engine"] | null; slotId: string | null; model: string | null;
      reasoningEffort: string | null; serviceTier?: string | null; access: "read" | "write";
      instructions: string | null; mcpServers?: string[] | null;
    }>(request);
    const created = {
      id: crypto.randomUUID(), name: body.name, engine: body.engine, slot_id: body.slotId, model: body.model,
      reasoning_effort: body.reasoningEffort, service_tier: body.serviceTier ?? null, access: body.access,
      instructions: body.instructions, mcpServers: body.mcpServers ?? null,
    };
    db.agentProfiles.push(created);
    return HttpResponse.json(created, { status: 201 });
  }),
  http.put("/api/agent-profiles/:id", async ({ params, request }) => {
    const profile = db.agentProfiles.find((item) => item.id === params.id);
    if (!profile) return fail(404, "名册中没有这个智能体");
    const body = await readBody<{
      name: string; engine: Session["engine"] | null; slotId: string | null; model: string | null;
      reasoningEffort: string | null; serviceTier?: string | null; access: "read" | "write";
      instructions: string | null; mcpServers?: string[] | null;
    }>(request);
    Object.assign(profile, {
      name: body.name, engine: body.engine, slot_id: body.slotId, model: body.model,
      reasoning_effort: body.reasoningEffort, service_tier: body.serviceTier ?? null,
      access: body.access, instructions: body.instructions,
      ...(body.mcpServers !== undefined ? { mcpServers: body.mcpServers } : {}),
      customized: Boolean(profile.builtIn),
    });
    return HttpResponse.json(profile);
  }),
  http.delete("/api/agent-profiles/:id", ({ params }) => {
    db.agentProfiles = db.agentProfiles.filter((item) => item.id !== params.id);
    return ok();
  }),
  // The preview runs no CLIs, so there is nobody to discuss with.
  http.post("/api/projects/:id/discussions", () => fail(409, "在线预览中无法启动参与讨论的 CLI")),
  http.post("/api/discussions/:id/stop", () => fail(404, "讨论不存在")),
  http.post("/api/sessions/:id/rollover", () => HttpResponse.json({ ok: true })),
  http.post("/api/sessions/:id/agents/stop", () => HttpResponse.json({ ok: true })),
  http.post("/api/sessions/:id/agents/deliver", ({ params }) => HttpResponse.json(agentPanelOf(String(params.id)))),
  http.post("/api/sessions/:id/agents/:childId/:action", ({ params }) => {
    const id = String(params.id);
    const childId = String(params.childId);
    const action = String(params.action);
    const panel = db.agentPanels[id];
    const agent = panel?.agents.find((item) => item.sessionId === childId);
    if (!panel || !agent) return fail(404, "子智能体不存在");
    if (action === "merge") {
      if (agent.worktree) agent.worktree = { ...agent.worktree, state: "clean", conflicts: [] };
      const next = agentPanelOf(id);
      emit({ type: "agents", sessionId: id, payload: asPayload(next) });
      return HttpResponse.json({ status: "merged", detail: `已合并 ${agent.name} 的演示分支`, files: [] });
    }
    if (action === "discard") {
      if (agent.worktree) agent.worktree = { ...agent.worktree, state: "clean", conflicts: [] };
      const next = agentPanelOf(id);
      emit({ type: "agents", sessionId: id, payload: asPayload(next) });
      return HttpResponse.json(next);
    }
    return HttpResponse.json(agentPanelOf(id));
  }),
  http.get("/api/sessions/:id/turns", ({ params }) =>
    HttpResponse.json(db.turns.filter((turn) => turn.session_id === params.id))),
  http.get("/api/sessions/:id/turns/:turnId", ({ params }) => {
    const turn = db.turns.find((item) => item.session_id === params.id && item.id === params.turnId);
    return turn ? HttpResponse.json({ ...turn, items_loaded: true }) : fail(404, "轮次不存在");
  }),
  http.post("/api/sessions/:id/messages", async ({ params, request }) => {
    const session = findSession(String(params.id));
    if (!session) return fail(404, "对话不存在");
    const input = await readBody<SessionInput>(request);
    if (!input.content?.trim() && !input.images?.length) return fail(400, "请输入消息内容");
    if (input.images?.some((id) => !images.has(id))) return fail(409, "图片已失效，请重新添加后发送");
    const attached = input.images?.length ? JSON.stringify(input.images) : null;
    if (session.archived_at) return fail(409, "对话已归档，请先恢复后再继续");
    if (session.slot_mode === "auto" && input.slotId !== undefined) return fail(400, "自动选择时无需指定账号");
    if (isRunning(session.id)) {
      // The demo agent follows a script, so it only records guidance sent during a reply.
      if (input.mode && input.mode !== "steer") return fail(409, "演示环境仅支持以「引导」方式在运行中发送。");
      const message = { id: crypto.randomUUID(), session_id: session.id, role: "user" as const, content: input.content?.trim() ?? "", images: attached, created_at: timestamp() };
      db.messages.push(message);
      emit({ type: "message", sessionId: session.id, payload: message });
      return HttpResponse.json({ sessionId: session.id, status: "steered" });
    }
    const slot = chooseSlot(session.engine, session.slot_mode, input.slotId ?? session.slot_id);
    if (!slot) return fail(409, "当前没有可用的授权账号");
    Object.assign(session, {
      slot_id: slot.id,
      model: input.model === undefined ? session.model : input.model,
      reasoning_effort: input.reasoningEffort === undefined ? session.reasoning_effort : input.reasoningEffort,
      service_tier: input.serviceTier === undefined ? session.service_tier : input.serviceTier,
      permission_mode: input.permissionMode ?? session.permission_mode,
      agent_mode: input.agentMode ?? session.agent_mode, role_preset: input.rolePreset ?? session.role_preset,
    });
    startRun(session, input.content?.trim() ?? "", attached);
    return HttpResponse.json({ ok: true }, { status: 202 });
  }),
  ...(["pause", "resume", "stop"] as const).map((action) => http.post(`/api/sessions/:id/${action}`, ({ params }) => {
    const status = controlRun(String(params.id), action);
    return HttpResponse.json(action === "stop" ? { ok: true } : { status });
  })),
  http.get("/api/sessions/:id/usage", ({ params }) => {
    const session = findSession(String(params.id));
    if (!session) return fail(404, "对话不存在");
    const baseContext = session.last_context_tokens ?? 0;
    const turnCount = Math.max(1, db.turns.filter((turn) => turn.session_id === session.id).length);
    if (baseContext <= 0 && turnCount === 0) {
      return HttpResponse.json({
        input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
        output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, cost_usd: null, unpriced: 0,
      });
    }
    const effectiveBase = baseContext > 0 ? baseContext : turnCount * 18_500;
    const input = Math.round(effectiveBase * 0.42);
    const cacheRead = Math.round(effectiveBase * 1.15);
    const cacheWrite = Math.round(effectiveBase * 0.18);
    const output = Math.round(effectiveBase * 0.12);
    const total = input + cacheRead + cacheWrite + output;
    const isCodex = session.engine === "codex";
    const costUsd = isCodex
      ? (input * 2.5 + cacheRead * 0.625 + output * 10) / 1_000_000
      : (input * 3 + cacheRead * 0.3 + cacheWrite * 3.75 + output * 15) / 1_000_000;
    return HttpResponse.json({
      input_tokens: input,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      output_tokens: output,
      reasoning_tokens: Math.round(output * 0.35),
      total_tokens: total,
      cost_usd: Number(costUsd.toFixed(6)),
      unpriced: 0,
    });
  }),
  http.get("/api/sessions/:id/questions", ({ params }) =>
    HttpResponse.json(db.questions.filter((question) => question.session_id === params.id))),
  http.post("/api/sessions/:id/questions/:requestId", async ({ params, request }) => {
    const { answers = {} } = await readBody<{ answers?: Record<string, string[]> }>(request);
    return answerQuestion(String(params.requestId), answers) ? ok() : fail(404, "问题已失效");
  }),
  http.get("/api/sessions/:id/goal", ({ params }) => HttpResponse.json({ goal: goals.get(String(params.id)) ?? null })),
  http.post("/api/sessions/:id/goal", async ({ params, request }) => {
    const { action = "create", objective } = await readBody<{ action?: string; objective?: string }>(request);
    return HttpResponse.json({ goal: goalAction(String(params.id), action, objective) });
  }),
  http.get("/api/approvals", () => HttpResponse.json(db.approvals)),
  http.post("/api/approvals/:id", async ({ params, request }) => {
    const { decision, reason } = await readBody<{ decision?: string; reason?: string }>(request);
    return decideApproval(String(params.id), decision === "allow", reason) ? ok() : fail(404, "审批已失效");
  }),
];
