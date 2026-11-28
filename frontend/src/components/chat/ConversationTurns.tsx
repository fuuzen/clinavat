import { Fragment, memo, useCallback, useMemo, type ReactNode } from "react";
import type { Message, ToolEvent, Turn } from "../../types";
import ExecutionGroup from "./ExecutionGroup";
import MessageView, { AgentAvatar, Markdown } from "./MessageView";
import TurnProcess from "./TurnProcess";
import AutonomousRunGroup, { CycleNoticeFrame } from "./agents/AutonomousRunGroup";
import { buildConversationBlocks } from "./agents/autonomousRuns";
import { planConversationTurns } from "./native/turnSegments";
import { isActive } from "../../api";
import { engineLabel, type AgentEngine } from "../../engines";

interface Props {
  messages: Message[];
  turns: Turn[];
  streaming: string;
  tools: ToolEvent[];
  username: string;
  engine?: AgentEngine;
  onFork?: (turn: Turn) => void;
}

const finished = new Set<Turn["status"]>(["completed", "interrupted", "error"]);

const ConversationHistory = memo(function ConversationHistory({
  messages,
  turns,
  username,
  engine,
  agentName,
  onFork,
}: {
  messages: Message[];
  turns: Turn[];
  username: string;
  engine: AgentEngine;
  agentName: string;
  onFork?: (turn: Turn) => void;
}) {
  const plan = useMemo(() => planConversationTurns(messages, turns), [messages, turns]);
  const blocks = useMemo(() => buildConversationBlocks(messages, plan.turnsByMessage), [messages, plan.turnsByMessage]);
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
      {blocks.map((block) => {
        const key = block.kind === "run" ? block.cycles[0].messages[0].id : block.messages[0].id;
        if (block.kind === "run") {
          return <AutonomousRunGroup key={key} cycles={block.cycles} renderMessage={renderMessage} />;
        }
        return block.notice
          ? <CycleNoticeFrame key={key} notice={block.notice}>{block.messages.map(renderMessage)}</CycleNoticeFrame>
          : <Fragment key={key}>{block.messages.map(renderMessage)}</Fragment>;
      })}
      {plan.unanchoredTurns.map((turn) => (
        <div key={turn.id} id={`conversation-turn-${turn.id}`} className="conversation-turn-anchor" tabIndex={-1}>
          <TurnProcess turn={turn} />
        </div>
      ))}
    </>
  );
});

const ConversationTurns = memo(function ConversationTurns(props: Props) {
  const engine = props.engine ?? "claude";
  const agentName = engineLabel(engine);
  const liveTurn = useMemo(() => props.turns.some((turn) => isActive(turn.status)), [props.turns]);
  return (
    <>
      <ConversationHistory
        messages={props.messages}
        turns={props.turns}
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
          <Markdown text={props.streaming} />
        </article>
      )}
      {props.turns.length === 0 && props.tools.length > 0 && (
        <div className="tools-list"><ExecutionGroup tools={props.tools} /></div>
      )}
    </>
  );
});

export default ConversationTurns;
