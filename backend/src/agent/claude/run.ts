import { randomUUID } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { ClaudeControl } from './control.js';
import { agentEnvironment, agentScope, observeProcessClose, terminateProcess, vmProjectRoot, vmWorkingDirectory } from '../environment.js';
import { readJsonLines } from '../ndjson.js';
import { claudePermissionMode } from '../permissions.js';
import { conversationInstructions } from '../project-instructions.js';
import { isClientDirect, isSuperAgent, nativeReadsEnabled, sessionMcpServerNames } from '../orchestration-tools.js';
import { ClaudeQuotaTracker } from './quota.js';
import { ClaudeRetries } from './retries.js';
import { ClaudeUsageMeter } from '../../token-usage/meters.js';
import { parseClaudeUsage } from '../../accounts/usage-parsers.js';
import { ClaudeSubagents } from './subagents.js';
import { runClaudeResidentSideQuestion } from '../btw/claude.js';
import type { AgentPrompt, AgentRun, RunServices, RunTask } from '../types.js';

// How long a CLI told to finish may take, including stopping its background tasks.
const EXIT_GRACE_MS = 10_000;

/** Formats Claude tool_result content blocks for UI/history without storing raw base64 media data. */
function formatClaudeToolResult(content: unknown): string {
  if (typeof content === 'string') return content.slice(0, 128 * 1024);
  if (!Array.isArray(content)) return JSON.stringify(content ?? '').slice(0, 128 * 1024);
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') {
      if (raw !== undefined && raw !== null) parts.push(String(raw));
      continue;
    }
    const block = raw as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image') {
      const source = block.source && typeof block.source === 'object' ? block.source as Record<string, unknown> : undefined;
      const mime = typeof source?.media_type === 'string' ? source.media_type
        : typeof block.mimeType === 'string' ? block.mimeType : 'image';
      parts.push(`[image: ${mime}]`);
    } else if (block.type === 'audio') {
      const mime = typeof block.mimeType === 'string' ? block.mimeType : 'audio';
      parts.push(`[audio: ${mime}]`);
    } else {
      parts.push(JSON.stringify(block));
    }
  }
  return parts.join('\n').slice(0, 128 * 1024);
}

async function transcriptPath(home: string, nativeId: string): Promise<string | undefined> {
  const projects = path.join(home, '.claude', 'projects');
  for (const directory of await readdir(projects, { withFileTypes: true }).catch(() => [])) {
    if (!directory.isDirectory()) continue;
    const files = await readdir(path.join(projects, directory.name)).catch((): string[] => []);
    if (files.includes(`${nativeId}.jsonl`)) return path.join(projects, directory.name, `${nativeId}.jsonl`);
  }
  return undefined;
}

export async function startClaude(services: RunServices, prompt: AgentPrompt, signal?: AbortSignal): Promise<AgentRun> {
  if (signal?.aborted) throw new Error('会话已停止');
  const { execution, workspaceDir } = services.config;
  const scope = agentScope(services.context, workspaceDir);
  const vmRoot = vmProjectRoot(services.context, workspaceDir);
  const vmCwd = vmWorkingDirectory(services.context, workspaceDir);
  const binary = await execution.binary(scope, 'claude');
  const plansDirectory = path.join(services.context.runtime_home, '.claude', 'plans');
  await mkdir(plansDirectory, { recursive: true, mode: 0o700 });
  if (signal?.aborted) throw new Error('会话已停止');
  const nativeId = services.context.session.native_session_id || randomUUID();
  const permissionMode = services.context.session.agent_mode === 'plan' ? 'plan' : claudePermissionMode(services.context.session);
  const settings = {
    plansDirectory,
    permissions: { deny: ['.bin', '.git', '.claude', '.codex'].flatMap((directory) => {
      const root = `/${vmRoot}`;
      return [`${root}/${directory}/**`, `${root}/**/${directory}/**`]
        .flatMap((pattern) => [`Read(${pattern})`, `Edit(${pattern})`]);
    }) },
  };
  const superAgent = isSuperAgent(services.context);
  const direct = isClientDirect(services.context);
  const systemPrompt = await conversationInstructions(
    services.context, 'claude', services.config.orchestration?.briefing?.(services.context), services.config.workspaces,
  ) + (permissionMode === 'plan'
    ? '\nThe user selected Plan mode in the web UI. Stay in Plan mode for this turn. When the plan is complete, present it in your final response and tell the user they can switch to Normal to implement it. Do not use ExitPlanMode to change the selected mode.' : '');
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    // Without summarized display the API streams thinking blocks with empty text.
    '--thinking-display', 'summarized',
    ...(permissionMode === 'bypassPermissions' ? [] : ['--restricted']),
    '--permission-mode', permissionMode, '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
    '--setting-sources', '', '--settings', JSON.stringify(settings),
    '--append-system-prompt', systemPrompt,
    '--tools', superAgent
      ? `${nativeReadsEnabled(services.context) ? 'Read,Glob,Grep,' : ''}WebFetch,WebSearch,AskUserQuestion,ExitPlanMode`
      : direct
        ? 'WebFetch,WebSearch,AskUserQuestion,ExitPlanMode'
        : 'Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch,Agent,AskUserQuestion,ExitPlanMode',
    // The Hub and external MCP tools run as in-process SDK servers: the CLI reaches them through control requests on stdio.
    '--strict-mcp-config', '--mcp-config', JSON.stringify({
      mcpServers: Object.fromEntries(sessionMcpServerNames(services.config, services.context).map(name => [name, { type: 'sdk', name }])),
    }),
    '--model', services.context.session.model || 'default',
    ...(services.context.session.reasoning_effort ? ['--effort', services.context.session.reasoning_effort] : []),
    ...(services.context.session.native_session_id ? ['--resume', nativeId]
      // A branch's first run copies its source's history up to the anchor into this new native session.
      : services.context.session.fork_native_id ? ['--resume', services.context.session.fork_native_id, '--fork-session',
        ...(services.context.session.fork_native_anchor ? ['--resume-session-at', services.context.session.fork_native_anchor] : []),
        '--session-id', nativeId]
        : ['--session-id', nativeId])];
  const child = await execution.spawn(binary, args, {
    scope, cwd: vmCwd, env: agentEnvironment(execution, services.context, scope),
    secrets: await services.config.credentials.secretEnvironment(services.context.slot.id),
  });
  services.control.track(child);
  const closed = observeProcessClose(child);
  let diagnostics = '';
  let resultError = '';
  const quota = new ClaudeQuotaTracker();
  const tokenUsage = new ClaudeUsageMeter();
  let messageId = '';
  // The turn's last transcript message, where a branch from this turn resumes.
  let lastAssistantUuid = '';
  let activeTextIndex: number | undefined;
  const thinkingBlocks = new Set<number>();
  let textSize = 0;
  let steerEpoch = 0;
  const messages = new Map<string, string>();
  const messageGroups = new Map<string, string>();
  const unreconciledTextIds: string[] = [];
  let stopped = false;
  let nativeSessionReceived = false;
  let turnActive = true;
  let interruptRequested = false;
  let closing = false;
  let exitGrace: NodeJS.Timeout | undefined;
  let lastTaskSummary = '';
  // Only a finished task makes the CLI begin a turn by itself; a background subagent's requests must not.
  let taskNotified = false;
  let tasks: RunTask[] = [];
  let activeSideQuestions = 0;
  const subagents = new ClaudeSubagents();
  const retries = new ClaudeRetries(services);
  // Steering sent while a turn was ending starts its own turn; its message already exists.
  const pendingSteers = new Map<string, string>();
  const epochPrefix = () => steerEpoch ? `s${steerEpoch}:` : '';
  const resetSegmentText = () => {
    messageId = '';
    activeTextIndex = undefined;
    thinkingBlocks.clear();
    messages.clear();
    messageGroups.clear();
    unreconciledTextIds.length = 0;
  };
  const consumeSteer = (commandUuid: string) => {
    const steeredMessageId = pendingSteers.get(commandUuid);
    if (!steeredMessageId) return;
    pendingSteers.delete(commandUuid);
    if (!turnActive) {
      turnActive = true;
      steerEpoch = 0;
      services.automaticTurn({ messageId: steeredMessageId });
    } else {
      steerEpoch += 1;
      resetSegmentText();
      services.steered(steeredMessageId);
    }
    services.activityChanged();
  };
  const inputError = (error: Error) => { resultError = error.message; control.close(error); terminateProcess(child); };
  const control = new ClaudeControl(child, services, inputError);
  const stop = () => { stopped = true; control.close(new Error('会话已停止')); terminateProcess(child); };
  child.stdin.on('error', (error) => { if (!control.closed) inputError(error); });
  const endTurn = (result?: Record<string, unknown>) => {
    if (!turnActive) return;
    turnActive = false;
    const failure = resultError;
    const exhaustion = result ? quota.finish(result) : undefined;
    if (!result) quota.reset();
    const wasInterrupted = interruptRequested;
    retries.settle(wasInterrupted ? 'stopped' : failure ? 'failed' : 'recovered');
    const finalGroup = !failure ? messageGroups.get([...messages.keys()].at(-1) || '') : undefined;
    const finalIds = finalGroup ? [...messages.keys()].filter(id => messageGroups.get(id) === finalGroup) : [];
    const finalTexts = finalIds.map(id => ({ id, text: messages.get(id) || '' }));
    // The next turn may begin immediately, so its text must never mix with this one's.
    resultError = '';
    interruptRequested = false;
    textSize = 0;
    steerEpoch = 0;
    resetSegmentText();
    for (const { id, text } of finalTexts) services.event('activity', { id, kind: 'text', text, final: true });
    const output = finalTexts.map(item => item.text).join('\n\n').trim()
      || (services.context.session.command === 'compact' && !failure ? '原生上下文已压缩。网页中的历史消息仍会保留。' : '');
    services.turnEnded(wasInterrupted ? { status: 'interrupted', output }
      : failure ? { status: 'error', error: failure, output, quota: exhaustion } : { status: 'completed', output });
    if (nativeSessionReceived) void transcriptPath(services.context.runtime_home, nativeId)
      .then(transcript => transcript ? services.update({ jsonl_file_path: transcript }) : undefined).catch(() => undefined);
  };
  const lines = readJsonLines(child.stdout, (event) => {
    if (control.handle(event)) return;
    const agent = subagents.source(event);
    if (event.type === 'command_lifecycle' && event.state === 'started' && typeof event.command_uuid === 'string' && pendingSteers.has(event.command_uuid)) {
      consumeSteer(event.command_uuid);
    } else if (event.type === 'command_lifecycle' && ['started', 'completed', 'cancelled'].includes(event.state)) {
      pendingSteers.delete(event.command_uuid);
      services.activityChanged();
    }
    if (event.type === 'system' && event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
      tasks = event.tasks.map((task: Record<string, unknown>) => ({
        id: String(task.task_id),
        description: String(task.description ?? ''),
        type: String(task.task_type ?? ''),
        status: typeof task.status === 'string' ? task.status : 'running',
        ...(typeof task.command === 'string' ? { command: task.command } : {}),
        ...(typeof task.output === 'string' ? { output: task.output } : {}),
        canStop: true,
      }));
      services.activityChanged();
    }
    if (event.type === 'system' && event.subtype === 'task_notification') {
      lastTaskSummary = String(event.summary ?? '');
      taskNotified = true;
    }
    // After a background task the CLI may emit an empty init/result pair first; only a model request is a real turn.
    if (event.type === 'system' && event.subtype === 'status' && event.status === 'requesting' && !turnActive && taskNotified) {
      turnActive = true;
      taskNotified = false;
      services.automaticTurn({ summary: lastTaskSummary });
    }
    if (event.type === 'system' && event.subtype === 'api_retry' && !agent && turnActive) retries.observe(event);
    if (event.type === 'rate_limit_event') services.config.usage?.observe(services.context.slot, 'claude-event',
      event.rate_limit_info, services.context.account_identity);
    if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
      nativeSessionReceived = true;
      void services.update({ native_session_id: String(event.session_id) }).catch((error: unknown) => {
        resultError = error instanceof Error ? error.message : '原生会话状态保存失败';
        terminateProcess(child);
      });
    }
    if (event.type === 'stream_event' && !agent) {
      const nested = event.event;
      if (nested?.type === 'message_start') {
        retries.settle();
        messageId = String(nested.message?.id || randomUUID());
        activeTextIndex = undefined;
        thinkingBlocks.clear();
        unreconciledTextIds.length = 0;
      }
      if (nested?.type === 'content_block_start' && nested.content_block?.type === 'text') {
        activeTextIndex = nested.index;
      }
      if (nested?.type === 'content_block_start' && nested.content_block?.type === 'thinking') thinkingBlocks.add(nested.index);
      if (nested?.type === 'content_block_delta' && nested.delta?.type === 'thinking_delta' && thinkingBlocks.has(nested.index)) {
        const text = String(nested.delta.thinking ?? '');
        if (text) {
          if (textSize + text.length > 8 * 1024 * 1024) {
            inputError(new Error('CLI 文本输出超过 8 MiB，已停止会话')); return;
          }
          textSize += text.length;
          services.event('activity', { id: `${epochPrefix()}${messageId}:thinking:${nested.index}`, kind: 'reasoning', text, append: true });
        }
      }
      if (nested?.type === 'content_block_stop' && nested.index === activeTextIndex) activeTextIndex = undefined;
      if (nested?.type === 'content_block_delta' && nested.delta?.type === 'text_delta') {
        const text = String(nested.delta.text ?? '');
        if (textSize + text.length > 8 * 1024 * 1024) {
          inputError(new Error('CLI 文本输出超过 8 MiB，已停止会话')); return;
        }
        if (!messageId) messageId = randomUUID();
        const prefix = epochPrefix();
        const id = `${prefix}${messageId}:block:${nested.index ?? activeTextIndex ?? 0}`;
        textSize += text.length;
        if (!messages.has(id)) unreconciledTextIds.push(id);
        messages.set(id, (messages.get(id) || '') + text);
        messageGroups.set(id, `${prefix}${messageId}`);
        services.event('activity', { id, kind: 'text', text, append: true });
      }
    }
    if (event.type === 'assistant') {
      const observed = tokenUsage.observeAssistant(event);
      if (observed) {
        services.recordTokenUsage({ context: { tokens: observed.contextTokens, model: observed.model } });
        if (observed.model) services.event('turn-meta', { model: observed.model });
      }
    }
    if (event.type === 'assistant' && agent) {
      for (const entry of Array.isArray(event.message?.content) ? event.message.content : []) {
        if (entry.type === 'tool_use') services.event('tool', { id: entry.id, tool: entry.name, input: entry.input, status: 'running', agent });
      }
    }
    if (event.type === 'assistant' && !agent) {
      quota.observeAssistant(event);
      if (typeof event.uuid === 'string') lastAssistantUuid = event.uuid;
      const contents = Array.isArray(event.message?.content) ? event.message.content : [];
      const nativeMessageId = String(event.message?.id || messageId || randomUUID());
      const prefix = epochPrefix();
      const groupId = `${prefix}${nativeMessageId}`;
      for (const [index, entry] of contents.entries()) {
        if (entry.type !== 'text' || !entry.text) continue;
        const text = String(entry.text);
        // The CLI emits one assistant frame per completed block, sharing the API message ID.
        // Reconcile against the streamed block ID even if `content_block_stop` arrived first.
        let id: string;
        if (nativeMessageId === messageId && activeTextIndex !== undefined && contents.length === 1) {
          id = `${prefix}${nativeMessageId}:block:${activeTextIndex}`;
          const pos = unreconciledTextIds.indexOf(id);
          if (pos >= 0) unreconciledTextIds.splice(pos, 1);
        } else if (nativeMessageId === messageId && unreconciledTextIds.length) {
          id = unreconciledTextIds.shift()!;
        } else {
          id = `${prefix}${nativeMessageId}:frame:${event.uuid || randomUUID()}:${index}`;
        }
        textSize += text.length - (messages.get(id)?.length ?? 0);
        if (textSize > 8 * 1024 * 1024) {
          inputError(new Error('CLI 文本输出超过 8 MiB，已停止会话')); return;
        }
        messages.set(id, text);
        messageGroups.set(id, groupId);
        services.event('activity', { id, kind: 'text', text });
      }
      for (const entry of contents) {
        if (entry.type === 'tool_use' && entry.name === 'Agent') subagents.launched(entry.id, entry.input);
        if (entry.type === 'tool_use') services.event('tool', { id: entry.id, tool: entry.name, input: entry.input, status: 'running' });
      }
    }
    if (event.type === 'user' && typeof event.uuid === 'string' && pendingSteers.has(event.uuid)) {
      consumeSteer(event.uuid);
    }
    if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const entry of event.message.content) {
        if (entry.type === 'tool_result' && !entry.is_error && !control.wasChecked(String(entry.tool_use_id))) {
          inputError(new Error('工具调用未经过平台审批校验，已停止会话')); return;
        }
        if (entry.type === 'tool_result') services.event('tool', {
          id: entry.tool_use_id, status: entry.is_error ? 'failed' : 'completed',
          output: formatClaudeToolResult(entry.content),
        });
      }
    }
    if (event.type === 'result') {
      services.recordTokenUsage(tokenUsage.finish(event));
      if (lastAssistantUuid && nativeSessionReceived) services.event('turn-anchor', { ref: lastAssistantUuid, nativeSessionId: nativeId });
      lastAssistantUuid = '';
      if (event.is_error || (event.subtype && event.subtype !== 'success')) {
        const errors = Array.isArray(event.errors) ? event.errors.join('\n') : '';
        resultError = errors || String(event.result || event.api_error || event.subtype || 'CLI 返回失败结果');
      } else if (!messages.size && event.result) {
        const id = `${epochPrefix()}${randomUUID()}`;
        const text = String(event.result);
        if (text.length > 8 * 1024 * 1024) { inputError(new Error('CLI 文本输出超过 8 MiB，已停止会话')); return; }
        messages.set(id, text);
        messageGroups.set(id, id);
        services.event('activity', { id, kind: 'text', text });
      }
      endTurn(event);
    }
  }, inputError);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk.toString()).slice(-16 * 1024); });
  const completion = new Promise<void>((resolve, reject) => {
    child.once('error', error => { resultError = error.message; });
    child.once('close', (code, exitSignal) => {
      clearTimeout(exitGrace);
      void services.config.mcp?.closeSession(services.context.session.id);
      control.close(new Error(resultError || diagnostics.trim() || `Claude CLI 已退出（${code ?? exitSignal}）`));
      signal?.removeEventListener('abort', stop);
      lines.close();
      // An unexpected exit between turns must still block hand-over after a quota error.
      if (!stopped && (turnActive || (!closing && code !== 0))) {
        reject(new Error(resultError || diagnostics.trim() || `Claude CLI 已退出（${code ?? exitSignal}）`));
      } else resolve();
    });
  }).finally(() => closed);
  // Attach the rejection handler before awaiting spawn: an unavailable binary can fail immediately.
  void completion.catch(() => undefined);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    await control.start(prompt);
  } catch (error) {
    signal?.removeEventListener('abort', stop);
    control.close();
    terminateProcess(child);
    await closed;
    await completion.catch(() => undefined);
    throw error;
  }
  return {
    process: child, completion, stop,
    readUsage: async () => parseClaudeUsage(await control.request({ subtype: 'get_usage', skip_behaviors: true }, 30_000)),
    startTurn: async (input) => {
      if (closing) throw new Error('Claude CLI 正在退出');
      quota.reset();
      steerEpoch = 0;
      turnActive = true;
      control.sendUser(input);
    },
    steer: async (input, id) => {
      if (!turnActive) return false;
      const uuid = randomUUID();
      pendingSteers.set(uuid, id);
      control.sendUser(input, { uuid, priority: 'next' });
      return true;
    },
    interruptTurn: async () => {
      if (!turnActive) return;
      interruptRequested = true;
      control.sendControl({ subtype: 'interrupt' });
    },
    isIdle: () => !turnActive && !tasks.length && !pendingSteers.size && activeSideQuestions === 0,
    close: () => {
      if (closing) return;
      closing = true;
      control.close();
      exitGrace = setTimeout(() => terminateProcess(child), EXIT_GRACE_MS);
      exitGrace.unref();
    },
    tasks: () => tasks,
    stopTask: async (taskId) => { control.sendControl({ subtype: 'stop_task', task_id: taskId }); },
    sideQuestion: async (question, sideSignal, options) => {
      activeSideQuestions++;
      try { return await runClaudeResidentSideQuestion(control, question, sideSignal, options); }
      finally { activeSideQuestions--; services.activityChanged(); }
    },
  };
}
