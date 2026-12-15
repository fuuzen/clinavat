import { openContained } from '../../runtime/contained-files.js';
import { antigravityProbe } from '../../accounts/usage-probes.js';
import { AntigravityPromptRounds, antigravityUsage } from '../../token-usage/meters.js';
import { agentEnvironment, agentScope, observeProcessClose, terminateProcess, vmWorkingDirectory } from '../environment.js';
import { getPermissionMode } from '../permissions.js';
import { conversationInstructions } from '../project-instructions.js';
import { superAntigravityModel } from '../model-catalog.js';
import { assertWritable, hasHubMcp, isClientDirect, isSuperAgent } from '../orchestration-tools.js';
import { isHookRoutedCommand, isStrictlyInBrain } from './guards.js';
import { isHubToolCall, isUnknownHubToolError, startToolBridge } from './tool-bridge.js';
import { RpcClient, type RpcMessage } from '../rpc.js';
import type { AgentPrompt, AgentRun, RunServices, TurnOutcome } from '../types.js';
import { prepareAntigravityHome, rewrittenCommandNotice } from './setup.js';
import { AntigravityTaskTracker } from './task-runner.js';
import { AntigravityStream, describeToolCall, formContent, formQuestions, toolOutput, toolStatus, type AcpToolCall } from './updates.js';

// How long a CLI told to finish may take before it is stopped.
const EXIT_GRACE_MS = 10_000;
// A prompt lasts as long as its turn; the RunControl timer leaves out paused time.
const PROMPT_TIMEOUT_MS = 7 * 24 * 3_600_000;
// How long a finished prompt waits for the Stop hook to record whether agy still runs commands in the background.
const STOP_RECORD_WAIT_MS = 3_000;
const STOP_READ_LIMIT = 1024 * 1024;
// How long startup waits for agy's eager MCP preload to connect to the Hub bridge.
const MCP_HANDSHAKE_TIMEOUT_MS = 8_000;

interface ConfigOption { id: string; category?: string; currentValue?: unknown; options?: { value?: unknown }[] }
interface ActiveAcpPrompt { rounds: AntigravityPromptRounds; steerMessageId?: string; consumed: boolean; reportedLiveContext?: boolean }

export async function startAntigravity(services: RunServices, prompt: AgentPrompt, signal: AbortSignal): Promise<AgentRun> {
  if (signal.aborted) throw new Error('会话已停止');
  const { execution, workspaceDir } = services.config;
  const { context } = services;
  const scope = agentScope(context, workspaceDir);
  const vmCwd = vmWorkingDirectory(context, workspaceDir);
  const binary = await execution.binary(scope, 'agy');
  const home = await prepareAntigravityHome(context, workspaceDir);
  if (signal.aborted) throw new Error('会话已停止');
  // Hub tools (orchestration and/or client-direct) reach agy as a stdio MCP server, through a bridge back to the Hub.
  const tools = hasHubMcp(context) ? await startToolBridge(services, home.toolShim, signal) : undefined;
  const child = await home.resetReadBudget().then(() => execution.spawn(binary, ['acp', '--disable-telemetry'], {
    scope, cwd: vmCwd, env: { ...agentEnvironment(execution, context, scope), ...home.hookEnvironment },
  })).catch(async (error: unknown) => { tools?.close(); await home.close().catch(() => undefined); throw error; });
  services.control.track(child);
  const closed = observeProcessClose(child);
  void closed.then(() => { tools?.close(); return home.close(); }).catch(() => undefined);
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-16 * 1024); });

  let sessionId = '';
  let model = context.session.model || 'unknown';
  let resolvedEffort: string | null = context.session.reasoning_effort ?? null;
  let turnActive = true;
  // Prompts still awaiting their response: a prompt sent while a turn runs steers it and takes over its response.
  let prompts = 0;
  let latestPrompt: AntigravityPromptRounds | undefined;
  const activePrompts: ActiveAcpPrompt[] = [];
  let inUserMessageChunk = false;
  let interruptRequested = false;
  let failure = '';
  // The turn began without a prompt, when agy resumed after a background command; its end comes from the Stop hook.
  let autonomous = false;
  let fullyIdle = true;
  // Stop records read for this conversation, and how many there were when the current turn began.
  let stops = 0;
  let turnStops = 0;
  let closing = false;
  let stopped = false;
  let exitGrace: NodeJS.Timeout | undefined;
  let turnAbort = new AbortController();
  let turnHadText = false;
  let turnFailureHint = '';
  const turnCompletedTools = new Set<string>();
  const turnFailedTools = new Set<string>();
  const runningCommands = new Set<string>();
  const stream = new AntigravityStream(services);
  const tracker = new AntigravityTaskTracker(home.taskDir);
  const syncTasks = () => {
    void tracker.sync().then((changed) => { if (changed) services.activityChanged(); }).catch(() => undefined);
  };

  const fail = (error: Error) => { failure ||= error.message; terminateProcess(child); };
  const consumeSteerPrompt = (entry: ActiveAcpPrompt | undefined) => {
    if (!entry?.steerMessageId || entry.consumed || !turnActive) return;
    entry.consumed = true;
    stream.steer();
    services.steered(entry.steerMessageId);
  };
  const endTurn = (outcome: TurnOutcome['status'], error?: string) => {
    if (!turnActive) return;
    turnActive = false;
    autonomous = false;
    interruptRequested = false;
    inUserMessageChunk = false;
    activePrompts.length = 0;
    turnAbort.abort();
    const output = stream.finish();
    tracker.setTurnActive(false);
    services.turnEnded(outcome === 'error' ? { status: 'error', error: error || 'Antigravity 运行失败', output } : { status: outcome, output });
    services.activityChanged();
    syncTasks();
  };
  const beginTurn = () => {
    turnActive = true;
    tracker.setTurnActive(true);
    turnAbort = new AbortController();
    inUserMessageChunk = false;
    turnHadText = false;
    turnFailureHint = '';
    turnCompletedTools.clear();
    turnFailedTools.clear();
    stream.reset();
    turnStops = stops;
  };

  const append = (kind: 'text' | 'reasoning', text: string) => {
    if (kind === 'text' && text.trim()) turnHadText = true;
    if (!stream.append(kind, text)) fail(new Error('CLI 文本输出超过 8 MiB，已停止会话'));
  };

  const onTool = (call: AcpToolCall) => {
    if (!call.toolCallId) return;
    stream.breakBlocks();
    const status = toolStatus(call.status);
    if (status === 'completed') { turnCompletedTools.add(call.toolCallId); turnFailedTools.delete(call.toolCallId); }
    else if (status === 'failed') { turnFailedTools.add(call.toolCallId); turnCompletedTools.delete(call.toolCallId); }
    if (call.name === 'run_command') {
      if (status === 'running') runningCommands.add(call.toolCallId);
      else if (runningCommands.delete(call.toolCallId)) services.activityChanged();
    }
    const output = toolOutput(call);
    // Every command must have gone through the routing hook; one that did not ran in the slot's machine instead.
    if (home.shell && call.name === 'run_command' && call.status === 'completed' && output !== undefined
      && !output.startsWith(rewrittenCommandNotice)) {
      fail(new Error('命令未经过开发机路由，已停止会话'));
      return;
    }
    const { tool, input } = describeToolCall(call);
    if (tracker.observeTool(call, status, output)) services.activityChanged();
    if (call.name === 'run_command') syncTasks();
    services.event('tool', { id: call.toolCallId, tool, input, status, ...(output !== undefined ? { output } : {}) });
    // If agy fell back to a degraded config that skipped CustomizationDiscovery, recycle the broken process immediately.
    if (tools && status === 'failed' && isUnknownHubToolError(output)) {
      turnFailureHint = 'Antigravity 未加载平台工具（MCP），可能是启动时上游配置拉取失败触发了降级，已重启该会话进程，请重试';
      fail(new Error(turnFailureHint));
    }
  };

  const onUpdate = (update: Record<string, any>) => {
    const kind = update?.sessionUpdate;
    if (kind === 'user_message_chunk') {
      if (!inUserMessageChunk && turnActive) {
        consumeSteerPrompt(activePrompts.find(entry => entry.steerMessageId && !entry.consumed));
      }
      inUserMessageChunk = true;
      return;
    }
    inUserMessageChunk = false;
    latestPrompt?.observe(kind, update.toolCallId, update.status);
    const content = ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(kind);
    if (content && !turnActive && !closing && !stopped) {
      beginTurn();
      autonomous = true;
      if (tracker.observeAutonomousTurn()) services.activityChanged();
      services.automaticTurn({ summary: 'Antigravity 在后台任务结束后继续执行' });
    }
    if (kind === 'usage_update') {
      const used = typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0 ? Math.round(update.used) : 0;
      const size = typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0 ? Math.round(update.size) : null;
      if (used > 0) {
        const latest = activePrompts.at(-1);
        if (latest) latest.reportedLiveContext = true;
        services.recordTokenUsage({ context: { tokens: used, window: size, model: model !== 'unknown' ? model : null } });
      }
      return;
    }
    if (kind === 'agent_message_chunk' && update.content?.type === 'text') append('text', String(update.content.text ?? ''));
    else if (kind === 'agent_thought_chunk' && update.content?.type === 'text') append('reasoning', String(update.content.text ?? ''));
    else if (kind === 'tool_call' || kind === 'tool_call_update') onTool(update);
    else if (kind === 'plan' && Array.isArray(update.entries)) {
      const steps = update.entries.map((entry: Record<string, unknown>) =>
        `${entry.status === 'completed' ? '☑' : entry.status === 'in_progress' ? '◉' : '○'} ${String(entry.content ?? '')}`);
      services.event('activity', { id: 'native-plan', kind: 'text', text: steps.join('\n') });
    }
  };

  const onRequest = async (message: RpcMessage) => {
    const params = message.params ?? {};
    if (message.method === 'session/request_permission') {
      const options: { optionId?: string; kind?: string }[] = Array.isArray(params.options) ? params.options : [];
      const pick = (kind: string) => options.find(option => option.kind === kind)?.optionId;
      const requestSignal = turnAbort.signal;
      const { tool, input } = describeToolCall(params.toolCall ?? {});
      if (tools && isHubToolCall(params.toolCall ?? {}, services)) {
        const optionId = pick('allow_once');
        rpc.send({ id: message.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
        return;
      }
      const rawInput = params.toolCall?.rawInput && typeof params.toolCall.rawInput === 'object'
        ? params.toolCall.rawInput as Record<string, unknown> : {};
      if (tool === 'Bash' && home.shell && !isSuperAgent(context) && !isClientDirect(context)) {
        const routed = await isHookRoutedCommand(home, rawInput.CommandLine,
          typeof params.toolCall?.toolCallId === 'string' ? params.toolCall.toolCallId : undefined);
        if (!routed) {
          const rejectId = requestSignal.aborted ? undefined : pick('reject_once');
          rpc.send({ id: message.id, result: { outcome: rejectId ? { outcome: 'selected', optionId: rejectId } : { outcome: 'cancelled' } } });
          fail(new Error('Antigravity 本次启动未加载钩子（命令未经过开发机路由），已停止会话，请重试'));
          return;
        }
        await services.verifyShell();
      }
      // Full access lets the CLI's own rules decide; agy has no mode that skips its asks, so the Hub allows them.
      const leavingPlan = params.toolCall?.name === 'exit_plan_mode';
      const writes = !leavingPlan && (['edit', 'delete', 'move'].includes(String(params.toolCall?.kind ?? '')) || ['Write', 'Edit'].includes(tool));
      const executes = !leavingPlan && (params.toolCall?.kind === 'execute' || tool === 'Bash');
      // A child confined to a directory may change only paths agy names inside it; a change naming none is refused.
      const targets = [
        input.file_path,
        rawInput.Path, rawInput.TargetFile, rawInput.AbsolutePath, rawInput.FilePath, rawInput.DirectoryPath,
        ...(Array.isArray(params.toolCall?.locations) ? params.toolCall.locations.map((location: { path?: unknown }) => location.path) : []),
      ].filter((target): target is string => typeof target === 'string');
      const brainRoot = home.hookEnvironment.CLINAVAT_AGY_BRAIN_ROOT;
      const allTargetsInBrain = targets.length > 0
        && (await Promise.all(targets.map(target => isStrictlyInBrain(brainRoot, vmCwd, target)))).every(Boolean);
      const outside = writes && !!context.session.agent_directory && !allTargetsInBrain && (!targets.length
        || (await Promise.all(targets.map(target => assertWritable(context, target).then(() => false, () => true)))).some(Boolean));
      const blockedBySuper = isSuperAgent(context) && (writes || executes);
      const blockedByDirect = isClientDirect(context) && (executes || (writes && !allTargetsInBrain));
      if (blockedBySuper) turnFailureHint ||= 'Super Agent 禁止直接执行本地命令或修改文件，本轮工具被拒绝后提前结束，请重试';
      const decision = blockedBySuper || blockedByDirect || (context.session.agent_access === 'read' && writes) || outside ? { decision: 'deny' as const }
        : getPermissionMode(context.session) === 'full-access' && context.session.agent_mode !== 'plan'
          ? { decision: 'allow' as const } : await services.approve(tool, input, requestSignal);
      const optionId = requestSignal.aborted ? undefined : pick(decision.decision === 'allow' ? 'allow_once' : 'reject_once');
      rpc.send({ id: message.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
      return;
    }
    if (message.method === 'elicitation/create') {
      const questions = formQuestions(params.requestedSchema);
      if (!questions.length) { rpc.send({ id: message.id, result: { action: 'decline' } }); return; }
      const outcome = await services.ask(questions, turnAbort.signal);
      rpc.send({ id: message.id, result: { action: 'accept', content: formContent(params.requestedSchema, questions, outcome) } });
      return;
    }
    rpc.send({ id: message.id, error: { code: -32601, message: '当前工作台不支持此交互请求，请通过对话向用户说明。' } });
  };

  const rpc = new RpcClient(child, async message => {
    if (message.id !== undefined && message.method) await onRequest(message);
    else if (message.method === 'session/update' && message.params?.sessionId === sessionId) onUpdate(message.params.update ?? {});
  }, fail, services.control, { name: 'Antigravity', connection: 'Antigravity ACP', jsonrpc: true });

  const promptEnded = (entry: ActiveAcpPrompt, result: any, error?: Error) => {
    prompts--;
    const index = activePrompts.indexOf(entry);
    if (index >= 0) activePrompts.splice(index, 1);
    const { rounds } = entry;
    const record = result?.usage ? antigravityUsage(model, result.usage) : null;
    const rawWindow = result?.usage?.size ?? result?.usage?.contextWindow ?? result?.usage?.maxContextTokens;
    const contextWindow = typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0 ? Math.round(rawWindow) : null;
    // A steer takes over the stream. A late reply from the previous prompt still contributes its billing record.
    if (record) {
      services.recordTokenUsage({
        records: [record],
        contextTokens: rounds === latestPrompt && !entry.reportedLiveContext ? rounds.estimate(record) : null,
        contextWindow,
        contextModel: model !== 'unknown' ? model : null,
      });
    }
    if (rounds === latestPrompt) latestPrompt = undefined;
    if (prompts > 0) {
      // When the preceding prompt yields, the next queued steer prompt takes over the stream.
      if (turnActive && index === 0) consumeSteerPrompt(activePrompts[0]);
      return;
    }
    if (!turnActive) return;
    const reason = result?.stopReason;
    if (error) endTurn('error', failure || error.message);
    else if (interruptRequested || reason === 'cancelled') endTurn('interrupted');
    else if (reason === 'end_turn') {
      // agy also ends a turn while a command it moved to the background runs, and resumes when it finishes. Only the Stop
      // hook tells the two apart, so the turn ends once its record is read and the process can say whether it is idle.
      const key = stream.turnKey;
      void awaitTurnStop().then(() => {
        if (stream.turnKey !== key || prompts !== 0) return;
        if (!turnHadText && turnCompletedTools.size === 0 && turnFailedTools.size > 0) {
          endTurn('error', turnFailureHint || 'Antigravity 本轮工具调用全部失败且未返回回复，请重试');
          return;
        }
        endTurn('completed');
      });
    }
    else endTurn('error', reason === 'refusal' ? '模型拒绝了这次请求' : `Antigravity 本轮提前结束（${String(reason)}）`);
  };
  const sendPrompt = (input: AgentPrompt, steerMessageId?: string) => {
    prompts++;
    const rounds = new AntigravityPromptRounds();
    const entry: ActiveAcpPrompt = { rounds, ...(steerMessageId ? { steerMessageId } : {}), consumed: !steerMessageId };
    activePrompts.push(entry);
    latestPrompt = rounds;
    const textBlocks = input.text ? [{ type: 'text', text: input.text }] : [];
    const imageBlocks = input.images.map(image => ({ type: 'image', mimeType: image.mediaType, data: image.data }));
    // Keep leading slash commands (e.g. `/goal ...`) in the first content block so ACP command parsing recognizes them with images attached.
    const blocks = input.text?.startsWith('/') ? [...textBlocks, ...imageBlocks] : [...imageBlocks, ...textBlocks];
    void rpc.request('session/prompt', { sessionId, prompt: blocks }, PROMPT_TIMEOUT_MS)
      .then(result => promptEnded(entry, result), (error: unknown) => promptEnded(entry, undefined, error instanceof Error ? error : new Error(String(error))));
  };

  // The Stop hook marks every end of agy's loop; it is the only sign that a turn agy began by itself is over.
  // Every agy on the slot appends to the same log, so this run reads from where the log ended when it started.
  let stopOffset = home.stopOffset;
  const readStops = async () => {
    const opened = await openContained(context.runtime_home, '.clinavat-agy-stop.jsonl').catch(() => undefined);
    if (!opened) return;
    let chunk = '';
    try {
      // A later run on the slot started the log over.
      if (opened.size < stopOffset) stopOffset = 0;
      if (opened.size === stopOffset) return;
      const buffer = Buffer.alloc(Math.min(opened.size - stopOffset, STOP_READ_LIMIT));
      await opened.handle.read(buffer, 0, buffer.length, stopOffset);
      chunk = buffer.toString('utf8');
    } finally { await opened.handle.close(); }
    const complete = chunk.lastIndexOf('\n') + 1;
    stopOffset += Buffer.byteLength(chunk.slice(0, complete));
    for (const line of chunk.slice(0, complete).split('\n').filter(Boolean)) {
      let stop: Record<string, unknown>;
      try { stop = JSON.parse(line); } catch { continue; }
      if (stop.conversationId !== sessionId) continue;
      stops++;
      fullyIdle = stop.fullyIdle !== false;
      tracker.observeStop(fullyIdle);
      // agy states that nothing runs any more, including commands an interrupt ended without a final update.
      if (fullyIdle) runningCommands.clear();
      if (autonomous && turnActive && prompts === 0) {
        await tracker.sync();
        if (autonomous && turnActive && prompts === 0) endTurn('completed');
      }
      services.activityChanged();
    }
  };
  // Reads run one at a time: two at once would handle the same records twice.
  let stopReads = Promise.resolve();
  const refreshStops = () => (stopReads = stopReads.then(async () => {
    await readStops();
    if (await tracker.sync()) services.activityChanged();
  }).catch(() => undefined));
  const awaitTurnStop = async () => {
    const deadline = Date.now() + STOP_RECORD_WAIT_MS;
    await refreshStops();
    while (stops === turnStops && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      await refreshStops();
    }
  };
  const stopWatch = setInterval(() => { void refreshStops(); }, 1000);
  stopWatch.unref();

  const abort = () => {
    stopped = true;
    turnAbort.abort();
    void tracker.abortAll();
    if (sessionId) rpc.send({ method: 'session/cancel', params: { sessionId } });
    terminateProcess(child);
  };
  signal.addEventListener('abort', abort, { once: true });
  const completion = new Promise<void>((resolve, reject) => {
    child.once('close', (code, exitSignal) => {
      clearInterval(stopWatch);
      clearTimeout(exitGrace);
      signal.removeEventListener('abort', abort);
      turnAbort.abort();
      rpc.close();
      const reason = failure || diagnostics.trim() || `Antigravity CLI 已退出（${code ?? exitSignal}）`;
      if (!stopped && (turnActive || failure || (!closing && code !== 0))) reject(new Error(reason));
      else resolve();
    });
  }).finally(() => closed);
  void completion.catch(() => undefined);

  const emitTurnMeta = () => {
    if (model !== 'unknown' || resolvedEffort) {
      services.event('turn-meta', { model: model !== 'unknown' ? model : null, reasoningEffort: resolvedEffort });
    }
  };
  try {
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    await services.verifyShell();
    const initialized = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'clinavat', title: 'Clinavat', version: '0.1.0' } }, 60_000);
    if (initialized?.protocolVersion !== 1) throw new Error('ACP 协议版本不兼容');
    const planning = context.session.agent_mode === 'plan';
    const instructions = await conversationInstructions(context, 'antigravity', services.config.orchestration?.briefing?.(context), services.config.workspaces) + (planning
      ? '\nThe user selected Plan mode in the web UI. When the plan is complete, present the whole plan in your final response: the user cannot open files outside the project.' : '');
    // agy >= 1.5.26 loads client MCP servers lazily by default; keep the Hub's orchestration/client tools eager.
    const opening = { cwd: vmCwd, mcpServers: tools ? [tools.server] : [],
      _meta: { antigravity: { systemPrompt: { append: instructions }, ...(tools ? { eagerMcpServers: [tools.server.name] } : {}) } } };
    const nativeId = context.session.native_session_id;
    const session = nativeId ? await rpc.request('session/resume', { ...opening, sessionId: nativeId }, 120_000)
      : await rpc.request('session/new', opening, 120_000);
    sessionId = nativeId ?? String(session?.sessionId ?? '');
    if (!sessionId) throw new Error('Antigravity 未返回会话 ID');
    if (signal.aborted) throw new Error('会话已停止');
    await services.update({ native_session_id: sessionId });
    let options: ConfigOption[] = Array.isArray(session?.configOptions) ? session.configOptions : [];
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
    model = String(options.find(item => item.category === 'model')?.currentValue ?? model);
    const currentThought = options.find(item => item.category === 'thought_level')?.currentValue;
    if (typeof currentThought === 'string' && currentThought) resolvedEffort = currentThought;
    if (tools && !(await tools.waitForHandshake(MCP_HANDSHAKE_TIMEOUT_MS, signal))) {
      throw new Error('Antigravity 未加载平台编排工具（MCP），可能是启动时上游配置拉取失败触发了降级，请重试');
    }
    emitTurnMeta();
    sendPrompt(prompt);
  } catch (error) {
    signal.removeEventListener('abort', abort);
    clearInterval(stopWatch);
    rpc.close();
    terminateProcess(child);
    await closed;
    await completion.catch(() => undefined);
    throw new Error(`Antigravity 启动失败：${error instanceof Error ? error.message : '协议不兼容'}`);
  }

  return {
    process: child, completion, stop: abort,
    readUsage: () => antigravityProbe({ execution, scope, home: context.runtime_home, binary }),
    startTurn: async (input) => {
      if (closing || stopped) throw new Error('Antigravity CLI 正在退出');
      await home.resetReadBudget();
      beginTurn();
      emitTurnMeta();
      if (tracker.observeUserTurn()) services.activityChanged();
      sendPrompt(input);
    },
    steer: async (input, messageId) => {
      if (!turnActive || autonomous || stopped) return false;
      sendPrompt(input, messageId);
      return true;
    },
    interruptTurn: async () => {
      if (!turnActive) return;
      interruptRequested = true;
      turnAbort.abort();
      rpc.send({ method: 'session/cancel', params: { sessionId } });
      // A turn agy began by itself has no prompt whose response would end it.
      if (prompts === 0) endTurn('interrupted');
    },
    isIdle: () => !turnActive && prompts === 0 && !runningCommands.size && fullyIdle && !tracker.hasActiveTasks(),
    close: () => {
      if (closing) return;
      closing = true;
      // Closing stdin lets agy finish saving the conversation before it exits.
      child.stdin.end();
      exitGrace = setTimeout(() => terminateProcess(child), EXIT_GRACE_MS);
      exitGrace.unref();
    },
    tasks: () => tracker.list(),
    taskDetail: (taskId) => tracker.detail(taskId),
    stopTask: async (taskId) => {
      await tracker.stop(taskId, async (task) => {
        if (!sessionId || closing || stopped) return;
        const instruction = `用户请求立即停止后台任务「${task.description}」（ID: ${task.id}）。请立即调用 manage_task（先 list 如不确定内部 TaskId，再 kill）终止该后台任务，不要启动新的任务，完成后简短回复确认。`;
        if (!turnActive) {
          beginTurn();
          autonomous = true;
          services.automaticTurn({ summary: `停止后台任务：${task.description}` });
        }
        sendPrompt({ text: instruction, images: [] });
      });
      services.activityChanged();
      syncTasks();
    },
  };
}
