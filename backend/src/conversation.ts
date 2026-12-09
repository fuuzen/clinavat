import { randomUUID } from 'node:crypto';
import type { Store } from './database.js';
import { copyImages } from './message-images.js';
import { sanitizeBase64InText, sanitizeToolOutput, sanitizeTurnItems, summarizeTurnItems, truncatedBanner } from './db/conversation-items.js';

export interface ActivityItem {
  id: string;
  /** `notice` reports the CLI retrying an API request; it is replaced in place, never part of the answer. */
  kind: 'text' | 'reasoning' | 'notice' | 'tool' | 'steer';
  text?: string;
  final?: boolean;
  /** Set on `steer` markers: the persisted user message consumed mid-turn, and when the engine consumed it. */
  messageId?: string;
  at?: string;
  /** `agent` names the subagent that made the call; absent for the conversation's own agent. */
  tool?: { id: string; name: string; input?: unknown; output?: string; status?: string; agent?: string };
}

export interface TurnMetadata {
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  agentMode?: string | null;
  orchestrationMode?: string | null;
}

export interface ConversationTurn {
  id: string;
  session_id: string;
  user_message_id: string;
  assistant_message_id: string | null;
  started_at: string;
  completed_at: string | null;
  duration_ms: number | null;
  paused_at: string | null;
  paused_ms: number;
  slot_id: string | null;
  credential_revision: number | null;
  model: string | null;
  reasoning_effort: string | null;
  service_tier: string | null;
  agent_mode: string | null;
  orchestration_mode: string | null;
  native_ref: string | null;
  native_session_id: string | null;
  native_inspect_tools: number;
  status: 'running' | 'pausing' | 'paused' | 'completed' | 'interrupted' | 'error';
  items: ActivityItem[];
  /** False when historical turn items were omitted from a summary list and should be loaded on demand. */
  items_loaded?: boolean;
}

type StoredTurn = Omit<ConversationTurn, 'items' | 'items_loaded'> & { items: string };
type StoredSummaryTurn = Omit<ConversationTurn, 'items' | 'items_loaded'> & {
  items: string | null;
  user_message_source: string | null;
  user_message_missing: number;
  items_empty: number;
};
interface PendingTurn { turn: ConversationTurn; timer?: NodeJS.Timeout }
const outputLimit = 128 * 1024;
const turnTextLimit = 2 * 1024 * 1024;
const truncated = truncatedBanner;
const tail = (text: string, limit: number) => text.length > limit ? truncated + text.slice(-limit) : text;
/** Turn-level singleton items that always stay at the end of a turn, never sealed inside an earlier steer segment. */
const isTurnTailItem = (item: Pick<ActivityItem, 'id'>) => item.id === 'turn-diff' || item.id === 'native-plan';

function upsertActivityItem(items: ActivityItem[], next: ActivityItem): void {
  const index = items.findIndex(item => item.id === next.id);
  if (isTurnTailItem(next)) {
    if (index >= 0) items.splice(index, 1);
    items.push(next);
    return;
  }
  if (index >= 0) {
    Object.assign(items[index], next);
    return;
  }
  let insertAt = items.length;
  while (insertAt > 0 && isTurnTailItem(items[insertAt - 1])) insertAt--;
  items.splice(insertAt, 0, next);
}

function keepTurnTailAtEnd(items: ActivityItem[]): void {
  const head: ActivityItem[] = [];
  const trailing: ActivityItem[] = [];
  for (const item of items) (isTurnTailItem(item) ? trailing : head).push(item);
  if (!trailing.length) return;
  items.length = 0;
  items.push(...head, ...trailing);
}

export class ConversationStore {
  private active = new Map<string, PendingTurn>();

  constructor(private store: Store, private emit: (turn: ConversationTurn) => void) {}

  list(sessionId: string): ConversationTurn[] {
    return this.store.all<StoredTurn>('SELECT * FROM session_turns WHERE session_id=? ORDER BY rowid', sessionId)
      .map(row => this.active.get(sessionId)?.turn.id === row.id
        ? this.active.get(sessionId)!.turn : { ...row, items: JSON.parse(row.items) as ActivityItem[] });
  }

  /** Returns only the latest turn (preferring live in-memory items) without parsing historical turns. */
  latest(sessionId: string): ConversationTurn | undefined {
    const active = this.active.get(sessionId)?.turn;
    if (active) return active;
    const row = this.store.get<StoredTurn>('SELECT * FROM session_turns WHERE session_id=? ORDER BY rowid DESC LIMIT 1', sessionId);
    return row ? { ...row, items: JSON.parse(row.items) as ActivityItem[] } : undefined;
  }

  /**
   * Lists turns for initial UI hydration without shipping multi-megabyte tool payloads for collapsed historical turns.
   * Active turns keep full items; steered, report-linked, or unanchored finished turns keep only lightweight structural metadata.
   */
  listSummaries(sessionId: string): ConversationTurn[] {
    const activeTurn = this.active.get(sessionId)?.turn;
    const rows = this.store.all<StoredSummaryTurn>(
      `SELECT
        t.id, t.session_id, t.user_message_id, t.assistant_message_id,
        t.started_at, t.completed_at, t.duration_ms, t.paused_at, t.paused_ms,
        t.slot_id, t.credential_revision, t.model, t.reasoning_effort, t.service_tier,
        t.agent_mode, t.orchestration_mode, t.native_ref, t.native_session_id,
        t.native_inspect_tools, t.status,
        m.source AS user_message_source,
        CASE WHEN m.id IS NULL THEN 1 ELSE 0 END AS user_message_missing,
        CASE WHEN length(t.items) <= 2 THEN 1 ELSE 0 END AS items_empty,
        CASE
          WHEN t.status IN ('running', 'pausing', 'paused')
            OR instr(t.items, '"steer"') > 0
            OR m.source = 'report'
            OR m.id IS NULL
            OR t.assistant_message_id IS NULL
          THEN t.items
          ELSE NULL
        END AS items
      FROM session_turns t
      LEFT JOIN messages m ON m.id = t.user_message_id
      WHERE t.session_id = ?
      ORDER BY t.rowid`,
      sessionId,
    );
    return rows.map(({ user_message_source, user_message_missing, items_empty, items, ...base }) => {
      if (activeTurn?.id === base.id) return { ...activeTurn, items_loaded: true };
      if (base.status === 'running' || base.status === 'pausing' || base.status === 'paused') {
        return { ...base, items: items ? (JSON.parse(items) as ActivityItem[]) : [], items_loaded: true };
      }
      if (items_empty) return { ...base, items: [], items_loaded: true };
      if (items === null) return { ...base, items: [], items_loaded: false };
      const parsed = JSON.parse(items) as ActivityItem[];
      return {
        ...base,
        items: summarizeTurnItems(parsed, {
          isReport: user_message_source === 'report',
          needsPreview: Boolean(user_message_missing) || !base.assistant_message_id,
        }),
        items_loaded: false,
      };
    });
  }

  get(sessionId: string, turnId: string): ConversationTurn | null {
    const activeTurn = this.active.get(sessionId)?.turn;
    if (activeTurn?.id === turnId) return { ...activeTurn, items_loaded: true };
    const row = this.store.get<StoredTurn>('SELECT * FROM session_turns WHERE id=? AND session_id=?', turnId, sessionId);
    if (!row) return null;
    return {
      ...row,
      items: sanitizeTurnItems(JSON.parse(row.items) as ActivityItem[]),
      items_loaded: true,
    };
  }

  start(
    sessionId: string,
    userMessageId: string,
    authorization: { slotId: string; credentialRevision: number },
    turnId = userMessageId,
    metadata: TurnMetadata = {},
  ): ConversationTurn {
    const turn: ConversationTurn = {
      id: turnId, session_id: sessionId, user_message_id: userMessageId,
      assistant_message_id: null, started_at: new Date().toISOString(),
      completed_at: null, duration_ms: null, paused_at: null, paused_ms: 0, status: 'running', items: [],
      model: metadata.model ?? null,
      reasoning_effort: metadata.reasoningEffort ?? null,
      service_tier: metadata.serviceTier ?? null,
      agent_mode: metadata.agentMode ?? null,
      orchestration_mode: metadata.orchestrationMode ?? null,
      native_ref: null, native_session_id: null, native_inspect_tools: 0,
      slot_id: authorization.slotId, credential_revision: authorization.credentialRevision,
    };
    this.store.run(
      `INSERT INTO session_turns(id,session_id,user_message_id,started_at,slot_id,credential_revision,
        model,reasoning_effort,service_tier,agent_mode,orchestration_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      turn.id, sessionId, userMessageId, turn.started_at, turn.slot_id, turn.credential_revision,
      turn.model, turn.reasoning_effort, turn.service_tier, turn.agent_mode, turn.orchestration_mode,
    );
    this.active.set(sessionId, { turn });
    this.emit(turn);
    return turn;
  }

  /** Fills or updates resolved model/effort/tier metadata discovered by the CLI once the turn starts. */
  updateMetadata(sessionId: string, turnId: string | undefined, patch: TurnMetadata): void {
    const pending = this.active.get(sessionId);
    const targetId = turnId || pending?.turn.id;
    if (!targetId) return;
    const fields: string[] = [];
    const values: (string | null)[] = [];
    const apply = (column: 'model' | 'reasoning_effort' | 'service_tier' | 'agent_mode' | 'orchestration_mode', value: string | null | undefined) => {
      if (value === undefined) return;
      if (pending?.turn.id === targetId) {
        if (pending.turn[column] === value) return;
        pending.turn[column] = value;
      }
      fields.push(`${column}=?`);
      values.push(value);
    };
    apply('model', patch.model);
    apply('reasoning_effort', patch.reasoningEffort);
    apply('service_tier', patch.serviceTier);
    apply('agent_mode', patch.agentMode);
    apply('orchestration_mode', patch.orchestrationMode);
    if (!fields.length) return;
    this.store.run(`UPDATE session_turns SET ${fields.join(',')} WHERE id=? AND session_id=?`, ...values, targetId, sessionId);
    if (pending?.turn.id === targetId) this.emit(pending.turn);
  }

  record(sessionId: string, type: string, value: unknown): boolean {
    const pending = this.active.get(sessionId);
    if (!pending || !value || typeof value !== 'object') return false;
    const payload = value as Record<string, unknown>;
    if (typeof payload.turnId === 'string' && payload.turnId !== pending.turn.id) return false;
    if (type !== 'tool' && type !== 'activity') return false;
    const id = String(payload.id || randomUUID());
    const existing = pending.turn.items.find(item => item.id === id);
    if (type === 'tool') {
      const previous = existing?.tool;
      const update = sanitizeToolOutput(payload.output);
      const combined = payload.append === true && update !== undefined
        ? sanitizeBase64InText((previous?.output || '') + update) : update ?? previous?.output;
      const tool: ActivityItem['tool'] = {
        id, name: String(payload.name || payload.tool || previous?.name || '工具调用'),
        input: payload.input ?? previous?.input,
        output: combined === undefined ? undefined : tail(combined, outputLimit),
        status: typeof payload.status === 'string' ? payload.status : previous?.status,
        agent: typeof payload.agent === 'string' ? payload.agent : previous?.agent,
      };
      const item: ActivityItem = { id, kind: 'tool', tool };
      upsertActivityItem(pending.turn.items, item);
    } else if (payload.kind === 'text' || payload.kind === 'reasoning' || payload.kind === 'notice') {
      const update = typeof payload.text === 'string' ? payload.text : '';
      const text = payload.append === true ? (existing?.text || '') + update : update || existing?.text || '';
      const item: ActivityItem = {
        id, kind: payload.kind, text: tail(text, 256 * 1024),
        final: typeof payload.final === 'boolean' ? payload.final : existing?.final,
      };
      upsertActivityItem(pending.turn.items, item);
    } else return false;
    const textSize = this.limitStoredText(pending.turn);
    if (!pending.timer) pending.timer = setTimeout(() => this.flush(sessionId), textSize > 128 * 1024 ? 500 : 250);
    return true;
  }

  /** Marks the exact point in the running turn where the engine consumed a mid-turn steering message. */
  steer(sessionId: string, messageId: string, turnId?: string): boolean {
    const pending = this.active.get(sessionId);
    if (!pending || !messageId || (turnId && pending.turn.id !== turnId)) return false;
    if (messageId === pending.turn.user_message_id) return false;
    const id = `steer:${messageId}`;
    if (pending.turn.items.some(item => item.id === id || (item.kind === 'steer' && item.messageId === messageId))) return false;
    upsertActivityItem(pending.turn.items, { id, kind: 'steer', messageId, at: new Date().toISOString() });
    this.flush(sessionId);
    return true;
  }

  /** Records where the running turn ends in the CLI's history, so that a branch can start there. */
  anchor(sessionId: string, turnId: string, ref: string, nativeSessionId: string, nativeInspectTools: number): void {
    const pending = this.active.get(sessionId);
    if (pending?.turn.id === turnId) Object.assign(pending.turn,
      { native_ref: ref, native_session_id: nativeSessionId, native_inspect_tools: nativeInspectTools });
    this.store.run('UPDATE session_turns SET native_ref=?,native_session_id=?,native_inspect_tools=? WHERE id=? AND session_id=?',
      ref, nativeSessionId, nativeInspectTools, turnId, sessionId);
  }

  clearNativeSession(sessionId: string): void {
    this.store.run(`UPDATE sessions SET native_session_id=NULL,fork_native_id=NULL,fork_native_anchor=NULL,jsonl_file_path=NULL,
      native_inspect_tools=0,token_usage_cursor=NULL,last_context_tokens=0,last_context_window=0,updated_at=datetime('now') WHERE id=?`, sessionId);
  }

  /** Copies the messages and turns up to and including `turnId` into another conversation, under new IDs. */
  copyHistory(sourceId: string, targetId: string, turnId: string): void {
    const turns = this.store.all<StoredTurn>('SELECT * FROM session_turns WHERE session_id=? ORDER BY rowid', sourceId);
    const index = turns.findIndex(turn => turn.id === turnId);
    if (index < 0) throw new Error('轮次不存在');
    const next = turns[index + 1];
    const boundary = next ? this.store.get<{ rowid: number }>('SELECT rowid FROM messages WHERE id=?', next.user_message_id)?.rowid ?? null : null;
    const messages = this.store.all<{ id: string; role: string; content: string; images: string | null; created_at: string }>(`SELECT
      id,role,content,images,created_at FROM messages WHERE session_id=? AND (?2 IS NULL OR rowid<?2) ORDER BY rowid`, sourceId, boundary);
    const copies = new Map<string, string>();
    for (const message of messages) {
      copies.set(message.id, randomUUID());
      this.store.run('INSERT INTO messages(id,session_id,role,content,images,created_at) VALUES(?,?,?,?,?,?)',
        copies.get(message.id)!, targetId, message.role, message.content, copyImages(this.store, message.images, targetId), message.created_at);
    }
    for (const turn of turns.slice(0, index + 1)) {
      const userMessageId = copies.get(turn.user_message_id);
      if (!userMessageId) continue;
      const items = (JSON.parse(turn.items) as ActivityItem[]).flatMap(item => {
        if (item.kind !== 'steer') return [item];
        const mapped = item.messageId ? copies.get(item.messageId) : undefined;
        return mapped && mapped !== userMessageId ? [{ ...item, id: `steer:${mapped}`, messageId: mapped }] : [];
      });
      keepTurnTailAtEnd(items);
      this.store.run(`INSERT INTO session_turns(id,session_id,user_message_id,assistant_message_id,started_at,completed_at,duration_ms,
        status,items,slot_id,credential_revision,paused_at,paused_ms,model,reasoning_effort,service_tier,agent_mode,orchestration_mode,
        native_ref,native_session_id,native_inspect_tools) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(), targetId, userMessageId, turn.assistant_message_id ? copies.get(turn.assistant_message_id) ?? null : null,
      turn.started_at, turn.completed_at, turn.duration_ms, turn.status, JSON.stringify(items), turn.slot_id, turn.credential_revision,
      turn.paused_at, turn.paused_ms, turn.model, turn.reasoning_effort, turn.service_tier, turn.agent_mode, turn.orchestration_mode,
      turn.native_ref, turn.native_session_id, turn.native_inspect_tools);
    }
  }

  attachAnswer(sessionId: string, messageId: string): void {
    const pending = this.active.get(sessionId);
    if (pending) pending.turn.assistant_message_id = messageId;
  }

  setState(sessionId: string, status: 'running' | 'pausing' | 'paused', turnId?: string): void {
    const pending = this.active.get(sessionId);
    if (!pending || (turnId && pending.turn.id !== turnId)) return;
    const turn = pending.turn;
    const now = Date.now();
    if (turn.paused_at && status !== 'paused') {
      turn.paused_ms += Math.max(0, now - Date.parse(turn.paused_at));
      turn.paused_at = null;
    }
    if (status === 'paused' && !turn.paused_at) turn.paused_at = new Date(now).toISOString();
    turn.status = status;
    turn.duration_ms = status === 'paused'
      ? Math.max(0, Date.parse(turn.paused_at!) - Date.parse(turn.started_at) - turn.paused_ms) : null;
    this.flush(sessionId);
  }

  finish(sessionId: string, status: ConversationTurn['status'], turnId?: string): void {
    const pending = this.active.get(sessionId);
    if (!pending || (turnId && pending.turn.id !== turnId)) return;
    if (pending.turn.paused_at) {
      pending.turn.paused_ms += Math.max(0, Date.now() - Date.parse(pending.turn.paused_at));
      pending.turn.paused_at = null;
    }
    pending.turn.status = status;
    pending.turn.completed_at = new Date().toISOString();
    pending.turn.duration_ms = Math.max(0, Date.now() - Date.parse(pending.turn.started_at) - pending.turn.paused_ms);
    for (const item of pending.turn.items) {
      if (item.tool && ['running', 'waiting'].includes(item.tool.status || ''))
        item.tool.status = status === 'completed' ? 'completed' : status;
    }
    this.cleanSteerMarkers(sessionId, pending.turn);
    keepTurnTailAtEnd(pending.turn.items);
    this.flush(sessionId);
    this.active.delete(sessionId);
  }

  /**
   * Removes invalid or orphan `steer` markers while keeping valid ones whenever the turn recorded any activity,
   * including when a steer occurred right before the final reply so pre-steer items stay above the steer message.
   */
  private cleanSteerMarkers(sessionId: string, turn: ConversationTurn): void {
    const candidateIds = [...new Set(turn.items
      .filter(item => item.kind === 'steer' && typeof item.messageId === 'string' && item.messageId && item.messageId !== turn.user_message_id)
      .map(item => item.messageId!))];
    if (!candidateIds.length && !turn.items.some(item => item.kind === 'steer')) return;
    const hasActivity = turn.items.some(item => item.kind !== 'steer');
    if (!hasActivity) {
      turn.items = [];
      return;
    }
    const existingIds = candidateIds.length
      ? new Set(this.store.all<{ id: string }>(
        `SELECT id FROM messages WHERE session_id=? AND id IN (${candidateIds.map(() => '?').join(',')})`,
        sessionId, ...candidateIds,
      ).map(row => row.id))
      : new Set<string>();
    const seen = new Set<string>();
    turn.items = turn.items.filter(item => {
      if (item.kind !== 'steer') return true;
      if (!item.messageId || item.messageId === turn.user_message_id || !existingIds.has(item.messageId) || seen.has(item.messageId)) {
        return false;
      }
      seen.add(item.messageId);
      return true;
    });
  }

  private flush(sessionId: string): void {
    const pending = this.active.get(sessionId);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = undefined;
    const turn = pending.turn;
    this.store.run('UPDATE session_turns SET assistant_message_id=?,completed_at=?,duration_ms=?,paused_at=?,paused_ms=?,status=?,items=? WHERE id=?',
      turn.assistant_message_id, turn.completed_at, turn.duration_ms, turn.paused_at, turn.paused_ms, turn.status, JSON.stringify(turn.items), turn.id);
    this.emit(turn);
  }

  private limitStoredText(turn: ConversationTurn): number {
    const textSize = turn.items.reduce((size, item) => size + (item.text?.length || 0) + (item.tool?.output?.length || 0), 0);
    let excess = textSize - turnTextLimit;
    for (const item of turn.items) {
      if (excess <= 0) break;
      if (item.tool?.output && item.tool.output.length > truncated.length) {
        const removed = Math.min(excess + truncated.length, item.tool.output.length);
        item.tool.output = truncated + item.tool.output.slice(removed);
        excess -= removed - truncated.length;
      } else if (item.text && item.text.length > truncated.length) {
        const removed = Math.min(excess + truncated.length, item.text.length);
        item.text = truncated + item.text.slice(removed);
        excess -= removed - truncated.length;
      }
    }
    return Math.min(textSize, turnTextLimit);
  }
}
