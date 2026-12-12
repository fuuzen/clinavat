import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readJsonLines } from '../agent/ndjson.js';
import type { ClientExecBarrierReply, ClientExecBarrierRequest } from '../client-host/exec-barrier.js';
import { parseSkippedLinks, type SkippedLinks } from '../runtime/sync-status.js';
import type { Machine } from './lxd-host.js';

interface BarrierHooks {
  /** Starts the relay in a slot machine; its stdio carries barrier requests. */
  relay(machine: Machine): ChildProcessWithoutNullStreams;
  /** Starts the user's flush worker in their workspace machine. */
  worker(userId: string): Promise<ChildProcessWithoutNullStreams>;
  project(userId: string, syncName: string): string | undefined;
  /** Makes the project directory visible in the workspace machine before Mutagen flushes it. */
  prepareProject(userId: string, path: string): Promise<void>;
  /** Records the links the sync skips after a command, returning a notice about new ones for the command's output. */
  skippedLinks(userId: string, syncName: string, skipped: SkippedLinks): string | undefined;
  /** Runs a Mode 2 (`mirrored`) client command with pre/post sync barriers. */
  clientExec?(userId: string, request: ClientExecBarrierRequest): Promise<ClientExecBarrierReply>;
}
interface Request {
  id: number;
  op: 'ready' | 'begin' | 'end' | 'abort' | 'client_exec';
  conn?: number;
  sync?: string;
  lock?: boolean;
  projectId?: string;
  command?: string;
  cwd?: string;
  background?: boolean;
}
interface Relay { child: ChildProcessWithoutNullStreams; userId: string; closed: boolean; connections: Map<number, { sync: string; release?: () => void }> }
interface Worker { child: Promise<ChildProcessWithoutNullStreams>; pending: Map<number, { resolve(session?: string): void; reject(error: Error): void }> }

const LOCK_TIMEOUT_MS = 120_000;
const FLUSH_TIMEOUT_MS = 130_000;
const CLOSE_TIMEOUT_MS = 2_000;

function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  try {
    if (child.pid && process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* The child process may already have exited. */ }
}

function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signalGroup(child, 'SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve();
    }, CLOSE_TIMEOUT_MS);
    timer.unref();
    child.once('close', finish);
    child.stdin.end();
    signalGroup(child, 'SIGTERM');
  });
}

/** One project command at a time, across every machine that runs commands for the project. */
class ProjectLocks {
  private tails = new Map<string, Promise<void>>();

  acquire(key: string, timeoutMs: number): Promise<() => void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => mine);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return new Promise((resolve, reject) => {
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        reject(new Error('another project command is still running; lock acquisition timed out'));
      }, timeoutMs);
      // A caller that gave up still takes its turn, and passes it on immediately.
      void previous.then(() => {
        clearTimeout(timer);
        if (expired) { release(); return; }
        let released = false;
        resolve(() => { if (!released) { released = true; release(); } });
      });
    });
  }
}

/**
 * Sync barriers for commands that run in slot machines while the user's Mutagen daemon runs in their workspace
 * machine. Machines never talk to each other: each request travels over the Hub's own exec channels.
 */
export class SyncBarriers {
  private readonly relays = new Map<string, Relay>();
  private readonly workers = new Map<string, Worker>();
  private readonly locks = new ProjectLocks();
  private sequence = 0;
  private closing = false;

  constructor(private readonly hooks: BarrierHooks) {}

  /** Keeps a relay running in the slot machine for its current user. */
  ensure(machine: Machine, userId: string): void {
    if (this.closing) return;
    const existing = this.relays.get(machine.name);
    if (existing && !existing.closed && existing.userId === userId) return;
    if (existing) this.stop(existing);
    const relay: Relay = { child: this.hooks.relay(machine), userId, closed: false, connections: new Map() };
    this.relays.set(machine.name, relay);
    relay.child.stdin.on('error', () => undefined);
    relay.child.on('error', () => relay.child.kill());
    const lines = readJsonLines(relay.child.stdout, message => { void this.handle(relay, message as Request); }, () => relay.child.kill());
    relay.child.stderr.resume();
    relay.child.once('close', () => {
      lines.close();
      for (const connection of relay.connections.values()) connection.release?.();
      relay.connections.clear();
      if (this.relays.get(machine.name) !== relay) return;
      this.relays.delete(machine.name);
      // An unexpected exit while the user still holds the machine would fail every later remote command.
      const stillOwned = () => machine.kind === 'workspace' ? machine.owner === userId : machine.occupant === userId;
      if (!relay.closed && !this.closing && stillOwned()) {
        setTimeout(() => { if (!this.closing && stillOwned()) this.ensure(machine, userId); }, 1000).unref();
      }
    });
  }

  /** Stops the relay before the machine changes hands. */
  close(machine: Machine): void {
    const relay = this.relays.get(machine.name);
    if (relay) this.stop(relay);
    this.relays.delete(machine.name);
  }

  /** Stops all barrier relays and flush workers so the Hub can exit cleanly on shutdown. */
  async closeAll(): Promise<void> {
    this.closing = true;
    const stops: Promise<void>[] = [];
    for (const relay of this.relays.values()) {
      relay.closed = true;
      for (const connection of relay.connections.values()) connection.release?.();
      relay.connections.clear();
      stops.push(stopChild(relay.child));
    }
    this.relays.clear();
    const shutdownError = new Error('服务正在关闭');
    for (const worker of this.workers.values()) {
      for (const entry of worker.pending.values()) entry.reject(shutdownError);
      worker.pending.clear();
      stops.push(Promise.race([
        worker.child.then(child => stopChild(child), () => undefined),
        new Promise<void>(resolve => { setTimeout(resolve, CLOSE_TIMEOUT_MS).unref(); }),
      ]));
    }
    this.workers.clear();
    await Promise.allSettled(stops);
  }

  private stop(relay: Relay): void {
    relay.closed = true;
    signalGroup(relay.child, 'SIGTERM');
  }

  private reply(relay: Relay, id: number, error?: unknown, notice?: string): void {
    if (relay.closed || relay.child.stdin.destroyed) return;
    relay.child.stdin.write(JSON.stringify(error === undefined ? { id, ok: true, ...(notice ? { notice } : {}) }
      : { id, ok: false, error: error instanceof Error ? error.message : String(error) }) + '\n');
  }

  private replyRaw(relay: Relay, id: number, payload: Record<string, unknown>): void {
    if (relay.closed || relay.child.stdin.destroyed) return;
    relay.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
  }

  private async handle(relay: Relay, message: Request): Promise<void> {
    const conn = Number(message.conn);
    if (message.op === 'abort') {
      relay.connections.get(conn)?.release?.();
      relay.connections.delete(conn);
      return;
    }
    if (message.op === 'client_exec') {
      if (!this.hooks.clientExec) {
        this.reply(relay, message.id, new Error('客户端命令执行屏障尚未启用'));
        return;
      }
      const reply = await this.hooks.clientExec(relay.userId, {
        projectId: String(message.projectId ?? ''),
        command: String(message.command ?? ''),
        cwd: String(message.cwd ?? ''),
        background: message.background === true,
      });
      this.replyRaw(relay, message.id, reply as unknown as Record<string, unknown>);
      return;
    }
    if (message.op !== 'begin' && message.op !== 'end') return;
    let notice: string | undefined;
    try {
      if (message.op === 'begin') {
        const sync = String(message.sync ?? '');
        const path = this.hooks.project(relay.userId, sync);
        if (!path) throw new Error('同步会话不属于当前用户');
        const connection: { sync: string; release?: () => void } = { sync };
        relay.connections.set(conn, connection);
        if (message.lock) connection.release = await this.locks.acquire(sync, LOCK_TIMEOUT_MS);
        if (relay.closed || !relay.connections.has(conn)) { connection.release?.(); return; }
        try { await this.flush(relay.userId, sync, path); }
        catch (error) { connection.release?.(); relay.connections.delete(conn); throw error; }
      } else {
        const connection = relay.connections.get(conn);
        if (!connection) throw new Error('同步屏障尚未开始');
        relay.connections.delete(conn);
        let session: string | undefined;
        try { session = await this.flush(relay.userId, connection.sync, this.hooks.project(relay.userId, connection.sync)!, true); }
        finally { connection.release?.(); }
        // The command already ran; a status that cannot be read only costs the notice.
        try { if (session) notice = this.hooks.skippedLinks(relay.userId, connection.sync, parseSkippedLinks(session)); }
        catch { notice = undefined; }
      }
      this.reply(relay, message.id, undefined, notice);
    } catch (error) {
      this.reply(relay, message.id, error);
    }
  }

  private worker(userId: string): Worker {
    let worker = this.workers.get(userId);
    if (worker) return worker;
    const pending: Worker['pending'] = new Map();
    const created: Worker = { pending, child: this.hooks.worker(userId) };
    worker = created;
    this.workers.set(userId, worker);
    const forget = (error: Error) => {
      if (this.workers.get(userId) === created) this.workers.delete(userId);
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    };
    created.child.then(child => {
      if (this.closing) {
        void stopChild(child);
        forget(new Error('服务正在关闭'));
        return;
      }
      child.stdin.on('error', () => undefined);
      child.on('error', () => child.kill());
      const lines = readJsonLines(child.stdout, value => {
        const message = value as { id: number; ok: boolean; error?: string; session?: string };
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (message.ok) entry?.resolve(message.session);
        else entry?.reject(new Error(`synchronization barrier failed: ${(message.error ?? '').trim().slice(-500)}`));
      }, () => child.kill());
      child.stderr.resume();
      child.once('close', () => { lines.close(); forget(new Error('同步服务已退出，请重试')); });
    }, (error: unknown) => forget(error instanceof Error ? error : new Error('无法启动同步服务')));
    return worker;
  }

  /** With `list`, also returns the session status read after the flush. */
  private async flush(userId: string, sync: string, path: string, list = false): Promise<string | undefined> {
    if (this.closing) throw new Error('服务正在关闭');
    await this.hooks.prepareProject(userId, path);
    const worker = this.worker(userId);
    const child = await worker.child;
    const id = ++this.sequence;
    return new Promise<string | undefined>((resolve, reject) => {
      const timer = setTimeout(() => { worker.pending.delete(id); reject(new Error('synchronization barrier timed out')); }, FLUSH_TIMEOUT_MS);
      worker.pending.set(id, {
        resolve: session => { clearTimeout(timer); resolve(session); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      child.stdin.write(JSON.stringify({ id, sync, list }) + '\n');
    });
  }
}
