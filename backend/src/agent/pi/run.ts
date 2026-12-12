import { resolveUserApiModelContextWindow } from '../../accounts/user-api.js';
import { agentEnvironment, agentScope, observeProcessClose, terminateProcess, vmWorkingDirectory } from '../environment.js';
import { readJsonLines } from '../ndjson.js';
import type { AgentPrompt, AgentRun, RunServices, TurnOutcome } from '../types.js';
import { handlePiUiRequest, type PiUiRequest } from './bridge.js';
import { preparePiRun } from './setup.js';
import { PiStream } from './stream.js';

const EXIT_GRACE_MS = 10_000;
const RPC_TIMEOUT_MS = 30_000;
const COMPACT_TIMEOUT_MS = 180_000;

interface PendingCommand {
  resolve: (data: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function toPiImages(prompt: AgentPrompt) {
  return prompt.images.length
    ? prompt.images.map(image => ({ type: 'image', data: image.data, mimeType: image.mediaType }))
    : undefined;
}

export async function startPi(services: RunServices, prompt: AgentPrompt, signal: AbortSignal): Promise<AgentRun> {
  if (signal.aborted) throw new Error('会话已停止');
  const { execution, workspaceDir } = services.config;
  const { context } = services;
  const setup = await preparePiRun(services);
  if (signal.aborted) {
    await setup.close();
    throw new Error('会话已停止');
  }

  const scope = agentScope(context, workspaceDir);
  const vmCwd = vmWorkingDirectory(context, workspaceDir);
  const binary = await execution.binary(scope, 'pi').catch(async (error: unknown) => {
    await setup.close();
    throw error;
  });

  const args = [
    '--mode', 'rpc',
    '--agent-dir', setup.agentDir,
    '--session-dir', setup.sessionDir,
    '--provider', setup.providerId,
    '--model', setup.modelId,
    ...(setup.thinkingLevel ? ['--thinking', setup.thinkingLevel] : []),
    '--no-extensions', '-e', setup.extensionPath,
    '--no-builtin-tools',
    '--no-mcp',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-approve',
    '--offline',
  ];

  const resumeFile = setup.forkedSessionFile
    || (context.session.native_session_id && context.session.jsonl_file_path ? context.session.jsonl_file_path : null);
  if (resumeFile) args.push('--session', resumeFile);
  else if (context.session.native_session_id) args.push('--session', context.session.native_session_id);

  const env = {
    ...agentEnvironment(execution, context, scope),
    PI_OFFLINE: '1',
    PI_CODING_AGENT_DIR: setup.agentDir,
    PI_CODING_AGENT_SESSION_DIR: setup.sessionDir,
    CLINAVAT_PI_CONFIG: setup.configPath,
  };

  const child = await execution.spawn(binary, args, {
    scope, cwd: vmCwd, env, secrets: setup.secrets,
  }).catch(async (error: unknown) => {
    await setup.close();
    throw error;
  });

  services.control.track(child);
  const closed = observeProcessClose(child);
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-16 * 1024); });
  child.stdin.on('error', () => undefined);

  let reqSeq = 0;
  const pending = new Map<string, PendingCommand>();
  let nativeSessionId = context.session.native_session_id ?? '';
  let sessionFile = resumeFile ?? '';
  let turnActive = true;
  let interruptRequested = false;
  let closing = false;
  let stopped = false;
  let failure = '';
  let exitGrace: NodeJS.Timeout | undefined;
  let turnAbort = new AbortController();
  const pendingSteers: string[] = [];

  const fail = (error: Error) => {
    failure ||= error.message;
    terminateProcess(child);
  };

  const contextWindow = resolveUserApiModelContextWindow(setup.modelConfig);
  const stream = new PiStream(services, setup.modelId, contextWindow, () => fail(new Error('CLI 文本输出超过 8 MiB，已停止会话')));

  const writeRecord = (record: Record<string, unknown>) => {
    if (child.stdin.destroyed || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(record)}\n`);
  };

  const sendCommand = (command: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<any> => {
    if (child.exitCode !== null || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error(failure || 'Pi CLI 进程已退出'));
    }
    const id = `req_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Pi RPC 命令 ${String(command.type)} 超时`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        writeRecord({ ...command, id });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const rejectAllPending = (error: Error) => {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  };

  const endTurn = (outcome: TurnOutcome['status'], error?: string) => {
    if (!turnActive) return;
    turnActive = false;
    interruptRequested = false;
    pendingSteers.length = 0;
    turnAbort.abort();
    const output = stream.finish();
    services.turnEnded(outcome === 'error'
      ? { status: 'error', error: error || stream.lastError || 'Pi 运行失败', output }
      : { status: outcome, output });
    services.activityChanged();
  };

  const beginTurn = () => {
    turnActive = true;
    interruptRequested = false;
    pendingSteers.length = 0;
    turnAbort = new AbortController();
    stream.reset();
  };

  const recordAnchor = async () => {
    if (!nativeSessionId) return;
    try {
      const state = await sendCommand({ type: 'get_entries' }, 5_000);
      if (typeof state?.leafId === 'string' && state.leafId) {
        services.event('turn-anchor', { ref: state.leafId, nativeSessionId });
      }
    } catch { /* Non-fatal: branching simply requires an anchored turn. */ }
  };

  const handleRecord = (record: Record<string, any>) => {
    if (record.type === 'response' && typeof record.id === 'string' && pending.has(record.id)) {
      const item = pending.get(record.id)!;
      pending.delete(record.id);
      clearTimeout(item.timer);
      if (record.success) item.resolve(record.data);
      else item.reject(new Error(typeof record.error === 'string' ? record.error : `Pi 命令 ${String(record.command)} 失败`));
      return;
    }

    if (record.type === 'extension_ui_request') {
      void handlePiUiRequest(record as PiUiRequest, services, turnAbort.signal, reply => writeRecord(reply));
      return;
    }

    if (record.type === 'message_start' && record.message?.role === 'user' && pendingSteers.length && turnActive) {
      const steeredId = pendingSteers.shift()!;
      stream.steer();
      services.steered(steeredId);
      return;
    }

    if (record.type === 'agent_settled') {
      if (!turnActive) return;
      const aborted = Boolean(record.aborted) || interruptRequested;
      const errorText = stream.lastError;
      if (aborted) {
        endTurn('interrupted');
      } else if (errorText) {
        endTurn('error', errorText);
      } else {
        void recordAnchor().finally(() => endTurn('completed'));
      }
      return;
    }

    stream.observe(record);
  };

  const lines = readJsonLines(
    child.stdout,
    value => { if (value && typeof value === 'object') handleRecord(value as Record<string, any>); },
    error => fail(error),
  );

  const stop = () => {
    stopped = true;
    turnAbort.abort();
    if (exitGrace) clearTimeout(exitGrace);
    terminateProcess(child);
  };
  signal.addEventListener('abort', stop, { once: true });

  const close = () => {
    if (closing || stopped) return;
    closing = true;
    if (!child.stdin.destroyed) child.stdin.end();
    exitGrace = setTimeout(() => terminateProcess(child), EXIT_GRACE_MS);
    exitGrace.unref();
  };

  const completion = closed.then(async () => {
    lines.close();
    if (exitGrace) clearTimeout(exitGrace);
    signal.removeEventListener('abort', stop);
    rejectAllPending(new Error(failure || 'Pi CLI 进程已退出'));
    await setup.close();
    if (turnActive) {
      if (stopped || signal.aborted) endTurn('interrupted');
      else if (failure) endTurn('error', failure);
      else if (diagnostics.trim()) endTurn('error', `Pi 意外退出：${diagnostics.trim().slice(-400)}`);
      else endTurn('error', 'Pi 进程意外退出');
    }
  }, async error => {
    lines.close();
    if (exitGrace) clearTimeout(exitGrace);
    signal.removeEventListener('abort', stop);
    const err = error instanceof Error ? error : new Error(String(error));
    rejectAllPending(err);
    await setup.close();
    if (turnActive) endTurn('error', failure || err.message);
  });

  try {
    const state = await sendCommand({ type: 'get_state' }, 20_000);
    nativeSessionId = typeof state?.sessionId === 'string' && state.sessionId ? state.sessionId : nativeSessionId;
    sessionFile = typeof state?.sessionFile === 'string' && state.sessionFile ? state.sessionFile : sessionFile;
    if (nativeSessionId || sessionFile) {
      await services.update({
        ...(nativeSessionId ? { native_session_id: nativeSessionId } : {}),
        ...(sessionFile ? { jsonl_file_path: sessionFile } : {}),
      });
    }

    if (context.session.command === 'compact') {
      const result = await sendCommand({
        type: 'compact',
        ...(prompt.text.trim() ? { customInstructions: prompt.text.trim() } : {}),
      }, COMPACT_TIMEOUT_MS);
      const summary = typeof result?.summary === 'string' && result.summary.trim()
        ? `上下文压缩完成。\n\n${result.summary.trim()}`
        : '上下文压缩完成。';
      services.event('activity', { id: `compact-result:${Date.now()}`, kind: 'text', text: summary, final: true });
      endTurn('completed');
    } else {
      const images = toPiImages(prompt);
      const res = await sendCommand({
        type: 'prompt',
        message: prompt.text || (images?.length ? '请查看附带的图片。' : ''),
        ...(images ? { images } : {}),
      });
      if (res?.disposition === 'handled') endTurn('completed');
    }
  } catch (error) {
    stop();
    await completion.catch(() => undefined);
    const detail = diagnostics.trim() ? `\n${diagnostics.trim().slice(-300)}` : '';
    throw new Error(`${error instanceof Error ? error.message : String(error)}${detail}`);
  }

  return {
    process: child,
    completion,
    stop,
    close,
    isIdle: () => !turnActive,
    tasks: () => [],
    stopTask: async () => undefined,
    readUsage: async () => ({ windows: [], unavailable: '自定义 API 引擎按模型调用计费，无订阅窗口额度' }),
    startTurn: async nextPrompt => {
      if (turnActive) throw new Error('当前轮次尚未结束');
      beginTurn();
      const images = toPiImages(nextPrompt);
      const res = await sendCommand({
        type: 'prompt',
        message: nextPrompt.text || (images?.length ? '请查看附带的图片。' : ''),
        ...(images ? { images } : {}),
      });
      if (res?.disposition === 'handled') endTurn('completed');
    },
    steer: async (nextPrompt, messageId) => {
      if (!turnActive) return false;
      const images = toPiImages(nextPrompt);
      pendingSteers.push(messageId);
      try {
        await sendCommand({
          type: 'steer',
          message: nextPrompt.text || (images?.length ? '请查看附带的图片。' : ''),
          ...(images ? { images } : {}),
        });
        return true;
      } catch {
        const idx = pendingSteers.indexOf(messageId);
        if (idx >= 0) pendingSteers.splice(idx, 1);
        return false;
      }
    },
    interruptTurn: async () => {
      if (!turnActive) return;
      interruptRequested = true;
      try {
        await sendCommand({ type: 'clear_queue' }, 5_000).catch(() => undefined);
        await sendCommand({ type: 'abort' }, 15_000);
      } catch {
        if (turnActive) endTurn('interrupted');
      }
    },
  };
}
