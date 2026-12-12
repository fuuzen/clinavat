import { Fragment, memo, useCallback, useMemo, type ReactNode, type RefObject } from "react";
import { ChevronUp } from "lucide-react";
import type { AgentModel, AgentPreference, Message, Session, ToolEvent, Turn } from "../../types";
import ExecutionGroup from "./ExecutionGroup";
import MessageView, { AgentAvatar, AuthorMetaBadges, Markdown } from "./MessageView";
import TurnProcess, { type TurnContextUsage } from "./TurnProcess";
import AutonomousRunGroup, { CycleNoticeFrame } from "./agents/AutonomousRunGroup";
import { buildConversationBlocks, type ConversationBlock } from "./agents/autonomousRuns";
import { planConversationTurns } from "./native/turnSegments";
import { useTimelineWindow, type TimelineEntry } from "./native/useTimelineWindow";
import BtwExchangeCard from "./native/BtwPanel";
import type { BtwExchange } from "./native/btwTypes";
import { inferFallbackContextWindow, resolveTurnAuthorMeta, type TurnAuthorMeta } from "./turnMeta";
import { isActive, parseTimestamp } from "../../api";
import { engineLabel, type AgentEngine } from "../../engines";

interface Props {
  messages: Message[];
  turns: Turn[];
  onLoadTurnItems?: (sessionId: string, turnId: string) => Promise<void>;
  scrollRef?: RefObject<HTMLDivElement | null>;
  stickToBottomRef?: RefObject<boolean>;
  onUnstickBottom?: () => void;
  revealAnchorRef?: RefObject<((domId: string) => boolean) | null>;
  session?: Session;
  models?: AgentModel[];
  preference?: AgentPreference;
  btwExchanges?: BtwExchange[];
  btwReadOnly?: boolean;
  onCancelBtw?: (id: string) => void;
  onRemoveBtw?: (id: string) => void;
  streaming: string;
  tools: ToolEvent[];
  username: string;
  engine?: AgentEngine;
  hideContextRing?: boolean;
  onFork?: (turn: Turn) => void;
}

const finished = new Set<Turn["status"]>(["completed", "interrupted", "error"]);

function blockTimestamp(block: ConversationBlock): number {
  const first = block.kind === "run" ? block.cycles[0]?.messages[0] : block.messages[0];
  return first ? parseTimestamp(first.created_at) : 0;
}

function buildChronologicalTimeline(
  blocks: ConversationBlock[],
  unanchoredTurns: Turn[],
  btwExchanges: BtwExchange[],
): TimelineEntry[] {
  const spine: Array<{ time: number; entry: TimelineEntry }> = [
    ...blocks.map((block) => ({
      time: blockTimestamp(block),
      entry: {
        kind: "block" as const,
        key: block.kind === "run" ? block.cycles[0].messages[0].id : block.messages[0].id,
        block,
      },
    })),
    ...unanchoredTurns.map((turn) => ({
      time: parseTimestamp(turn.started_at),
      entry: { kind: "turn" as const, key: `turn:${turn.id}`, turn },
    })),
  ];
  if (!btwExchanges.length) return spine.map((item) => item.entry);

  const sortedBtw = [...btwExchanges]
    .map((exchange, index) => ({ exchange, time: parseTimestamp(exchange.created_at), index }))
    .sort((a, b) => (a.time !== b.time ? a.time - b.time : a.index - b.index));

  const merged: TimelineEntry[] = [];
  let btwCursor = 0;
  for (const item of spine) {
    while (btwCursor < sortedBtw.length && sortedBtw[btwCursor].time < item.time) {
      const next = sortedBtw[btwCursor++];
      merged.push({ kind: "btw", key: `btw:${next.exchange.id}`, exchange: next.exchange });
    }
    merged.push(item.entry);
  }
  while (btwCursor < sortedBtw.length) {
    const next = sortedBtw[btwCursor++];
    merged.push({ kind: "btw", key: `btw:${next.exchange.id}`, exchange: next.exchange });
  }
  return merged;
}

const ConversationHistory = memo(function ConversationHistory({
  messages,
  turns,
  onLoadTurnItems,
  scrollRef,
  stickToBottomRef,
  onUnstickBottom,
  revealAnchorRef,
  session,
  models,
  preference,
  contextUsage,
  btwExchanges,
  btwReadOnly,
  onCancelBtw,
  onRemoveBtw,
  username,
  engine,
  agentName,
  onFork,
}: {
  messages: Message[];
  turns: Turn[];
  onLoadTurnItems?: (sessionId: string, turnId: string) => Promise<void>;
  scrollRef?: RefObject<HTMLDivElement | null>;
  stickToBottomRef?: RefObject<boolean>;
  onUnstickBottom?: () => void;
  revealAnchorRef?: RefObject<((domId: string) => boolean) | null>;
  session?: Session;
  models?: AgentModel[];
  preference?: AgentPreference;
  contextUsage?: TurnContextUsage;
  btwExchanges: BtwExchange[];
  btwReadOnly?: boolean;
  onCancelBtw?: (id: string) => void;
  onRemoveBtw?: (id: string) => void;
  username: string;
  engine: AgentEngine;
  agentName: string;
  onFork?: (turn: Turn) => void;
}) {
  const plan = useMemo(() => planConversationTurns(messages, turns), [messages, turns]);
  const blocks = useMemo(() => buildConversationBlocks(messages, plan.turnsByMessage), [messages, plan.turnsByMessage]);
  const timeline = useMemo(
    () => buildChronologicalTimeline(blocks, plan.unanchoredTurns, btwExchanges),
    [blocks, plan.unanchoredTurns, btwExchanges],
  );
  const { visibleTimeline, hiddenCount, nextBatchCount, loadEarlier } = useTimelineWindow({
    sessionId: session?.id,
    timeline,
    scrollRef,
    stickToBottomRef,
    onUnstickBottom,
    revealAnchorRef,
  });
  const latestTurnProcessKey = useMemo(() => {
    let latest: string | null = null;
    for (const item of timeline) {
      if (item.kind === "turn") {
        latest = `unanchored:${item.turn.id}`;
        continue;
      }
      if (item.kind !== "block") continue;
      const blockMessages = item.block.kind === "run"
        ? item.block.cycles.flatMap((cycle) => cycle.messages)
        : item.block.messages;
      for (const message of blockMessages) {
        const before = plan.beforeMessage.get(message.id);
        if (before?.length) latest = before[before.length - 1].key;
        const after = plan.afterMessage.get(message.id);
        if (after?.length) latest = after[after.length - 1].key;
      }
    }
    return latest;
  }, [timeline, plan]);
  const authorMetaByMessage = useMemo(() => {
    const turnByAssistant = new Map<string, Turn>();
    for (const turn of turns) {
      if (turn.assistant_message_id) turnByAssistant.set(turn.assistant_message_id, turn);
    }
    const map = new Map<string, TurnAuthorMeta>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      map.set(message.id, resolveTurnAuthorMeta({
        engine,
        turn: turnByAssistant.get(message.id),
        session,
        models,
        preference,
      }));
    }
    return map;
  }, [messages, turns, engine, session, models, preference]);
  const forkable = useMemo(
    () => new Map(
      turns
        .filter((turn) => turn.assistant_message_id && turn.native_ref && finished.has(turn.status))
        .map((turn) => [turn.assistant_message_id!, turn]),
    ),
    [turns],
  );
  const renderMessage = useCallback((message: Message): ReactNode => (
    <Fragment key={message.id}>
      {plan.beforeMessage.get(message.id)?.map((segment) => (
        <TurnProcess
          key={segment.key}
          turn={segment.turn}
          segment={segment}
          contextUsage={segment.key === latestTurnProcessKey ? contextUsage : undefined}
          onLoadItems={onLoadTurnItems}
        />
      ))}
      <MessageView
        message={message}
        username={username}
        agentName={agentName}
        engine={engine}
        authorMeta={authorMetaByMessage.get(message.id)}
        pendingSteer={plan.pendingSteerMessageIds.has(message.id)}
        forkTurn={onFork ? forkable.get(message.id) : undefined}
        onFork={onFork}
      />
      {plan.afterMessage.get(message.id)?.map((segment) => (
        <TurnProcess
          key={segment.key}
          turn={segment.turn}
          segment={segment}
          contextUsage={segment.key === latestTurnProcessKey ? contextUsage : undefined}
          onLoadItems={onLoadTurnItems}
        />
      ))}
    </Fragment>
  ), [plan, latestTurnProcessKey, contextUsage, onLoadTurnItems, username, agentName, engine, authorMetaByMessage, forkable, onFork]);

  return (
    <>
      {hiddenCount > 0 && (
        <div className="history-window-bar">
          <button type="button" className="history-window-button" onClick={() => loadEarlier()}>
            <ChevronUp size={13} aria-hidden="true" />
            <span>显示更早的 {nextBatchCount} 条记录（还有 {hiddenCount} 条）</span>
          </button>
        </div>
      )}
      {visibleTimeline.map((item) => {
        if (item.kind === "btw") {
          return (
            <BtwExchangeCard
              key={item.key}
              item={item.exchange}
              readOnly={btwReadOnly}
              onCancel={onCancelBtw}
              onRemove={onRemoveBtw}
            />
          );
        }
        if (item.kind === "turn") {
          return (
            <div key={item.key} id={`conversation-turn-${item.turn.id}`} className="conversation-turn-anchor" tabIndex={-1}>
              <TurnProcess
                turn={item.turn}
                contextUsage={`unanchored:${item.turn.id}` === latestTurnProcessKey ? contextUsage : undefined}
                onLoadItems={onLoadTurnItems}
              />
            </div>
          );
        }
        const { block } = item;
        if (block.kind === "run") {
          return <AutonomousRunGroup key={item.key} cycles={block.cycles} renderMessage={renderMessage} />;
        }
        return block.notice
          ? <CycleNoticeFrame key={item.key} notice={block.notice}>{block.messages.map(renderMessage)}</CycleNoticeFrame>
          : <Fragment key={item.key}>{block.messages.map(renderMessage)}</Fragment>;
      })}
    </>
  );
});

const emptyBtw: BtwExchange[] = [];

const ConversationTurns = memo(function ConversationTurns(props: Props) {
  const engine = props.engine ?? "claude";
  const agentName = engineLabel(engine);
  const liveTurn = useMemo(() => props.turns.some((turn) => isActive(turn.status)), [props.turns]);
  const contextTokens = props.session?.last_context_tokens ?? 0;
  const latestTurnModel = props.turns.at(-1)?.model ?? props.session?.model;
  const contextWindow = (props.session?.last_context_window ?? 0) > 0
    ? props.session!.last_context_window!
    : inferFallbackContextWindow(latestTurnModel, engine);
  const contextUsage = useMemo<TurnContextUsage | undefined>(
    () => (!props.hideContextRing && contextTokens > 0 ? { tokens: contextTokens, window: contextWindow } : undefined),
    [props.hideContextRing, contextTokens, contextWindow],
  );
  const streamingMeta = useMemo(
    () => resolveTurnAuthorMeta({ engine, session: props.session, models: props.models, preference: props.preference }),
    [engine, props.session, props.models, props.preference],
  );
  return (
    <>
      <ConversationHistory
        messages={props.messages}
        turns={props.turns}
        onLoadTurnItems={props.onLoadTurnItems}
        scrollRef={props.scrollRef}
        stickToBottomRef={props.stickToBottomRef}
        onUnstickBottom={props.onUnstickBottom}
        revealAnchorRef={props.revealAnchorRef}
        session={props.session}
        models={props.models}
        preference={props.preference}
        contextUsage={contextUsage}
        btwExchanges={props.btwExchanges ?? emptyBtw}
        btwReadOnly={props.btwReadOnly}
        onCancelBtw={props.onCancelBtw}
        onRemoveBtw={props.onRemoveBtw}
        username={props.username}
        engine={engine}
        agentName={agentName}
        onFork={props.onFork}
      />
      {!liveTurn && props.streaming && (
        <article className="message message-assistant">
          <div className="message-author">
            <AgentAvatar engine={engine} />
            <strong>{agentName}</strong>
            <AuthorMetaBadges meta={streamingMeta} />
            <span className="stream-indicator">正在生成</span>
          </div>
          <Markdown text={props.streaming} streaming />
        </article>
      )}
      {props.turns.length === 0 && props.tools.length > 0 && (
        <div className="tools-list"><ExecutionGroup tools={props.tools} /></div>
      )}
    </>
  );
});

export default ConversationTurns;
