import { Fragment, memo, useCallback, useMemo, type ReactNode } from "react";
import type { Message, ToolEvent, Turn } from "../../types";
import ExecutionGroup from "./ExecutionGroup";
import MessageView, { AgentAvatar, Markdown } from "./MessageView";
import TurnProcess from "./TurnProcess";
import AutonomousRunGroup, { CycleNoticeFrame } from "./agents/AutonomousRunGroup";
import { buildConversationBlocks, type ConversationBlock } from "./agents/autonomousRuns";
import { planConversationTurns } from "./native/turnSegments";
import BtwExchangeCard from "./native/BtwPanel";
import type { BtwExchange } from "./native/btwTypes";
import { isActive, parseTimestamp } from "../../api";
import { engineLabel, type AgentEngine } from "../../engines";

interface Props {
  messages: Message[];
  turns: Turn[];
  btwExchanges?: BtwExchange[];
  btwReadOnly?: boolean;
  onCancelBtw?: (id: string) => void;
  onRemoveBtw?: (id: string) => void;
  streaming: string;
  tools: ToolEvent[];
  username: string;
  engine?: AgentEngine;
  onFork?: (turn: Turn) => void;
}

const finished = new Set<Turn["status"]>(["completed", "interrupted", "error"]);

type TimelineEntry =
  | { kind: "block"; key: string; block: ConversationBlock }
  | { kind: "turn"; key: string; turn: Turn }
  | { kind: "btw"; key: string; exchange: BtwExchange };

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
        <TurnProcess key={segment.key} turn={segment.turn} segment={segment} />
      ))}
      <MessageView
        message={message}
        username={username}
        agentName={agentName}
        engine={engine}
        pendingSteer={plan.pendingSteerMessageIds.has(message.id)}
        forkTurn={onFork ? forkable.get(message.id) : undefined}
        onFork={onFork}
      />
      {plan.afterMessage.get(message.id)?.map((segment) => (
        <TurnProcess key={segment.key} turn={segment.turn} segment={segment} />
      ))}
    </Fragment>
  ), [plan, username, agentName, engine, forkable, onFork]);

  return (
    <>
      {timeline.map((item) => {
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
              <TurnProcess turn={item.turn} />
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
  return (
    <>
      <ConversationHistory
        messages={props.messages}
        turns={props.turns}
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
