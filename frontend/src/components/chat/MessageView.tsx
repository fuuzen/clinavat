import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronUp, Copy, GitBranch, Workflow, Zap } from "lucide-react";
import { formatTime } from "../../api";
import type { Message, Turn } from "../../types";
import { messageImageIds } from "./composer/imageAttachments";
import type { AgentEngine } from "../../engines";
import AgentReports from "./agents/AgentReports";
import { ChatMarkdownBody } from "./markdown/MarkdownElements";
import type { TurnAuthorMeta } from "./turnMeta";

export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return <ChatMarkdownBody text={text} streaming={streaming} />;
});

// A pasted log or spec would otherwise push the rest of the conversation off screen.
const collapsedHeight = 220;
// Folding away only a few lines saves little, so slightly taller messages stay whole.
const collapseAbove = 320;

function mayExceedCollapseHeight(text: string) {
  if (text.length >= 100) return true;
  let newlines = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10 && ++newlines >= 4) return true;
  }
  return false;
}

function Collapsible({ children }: { children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      if (!element.isConnected) return;
      const next = element.scrollHeight > collapseAbove;
      setOverflowing((previous) => (previous === next ? previous : next));
    };
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    measure();
    // The inner content changes size with the column width and with diagrams finishing their rendering.
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(element.firstElementChild ?? element);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  const collapsed = overflowing && !expanded;
  function toggle() {
    setExpanded(!expanded);
    // Collapsing from the end of a long message would otherwise leave the reader far below it.
    if (expanded) requestAnimationFrame(() => content.current?.scrollIntoView({ block: "nearest" }));
  }
  return (
    <>
      <div ref={content} className={collapsed ? "message-collapsed" : undefined} style={collapsed ? { maxHeight: collapsedHeight } : undefined}>
        {children}
      </div>
      {overflowing && (
        <button type="button" className="message-expand" aria-expanded={expanded} onClick={toggle}>
          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </>
  );
}

// Copies the stored reply, which is the Markdown the agent wrote rather than the rendered text.
function CopyMarkdown({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    window.setTimeout(() => setState("idle"), 2000);
  }
  const label = state === "copied" ? "已复制 Markdown" : state === "failed" ? "复制失败，请手动选择文本" : "复制为 Markdown";
  return (
    <button type="button" className="icon-button message-action" onClick={() => void copy()} title={label} aria-label={label}>
      {state === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
    </button>
  );
}

function MessageImages({ message }: { message: Message }) {
  const ids = messageImageIds(message.images);
  if (!ids.length || !message.session_id) return null;
  return (
    <div className="message-images">
      {ids.map((id) => {
        const url = `/api/sessions/${message.session_id}/images/${id}`;
        return (
          <a key={id} href={url} target="_blank" rel="noreferrer" title="查看原图">
            <img src={url} alt="附带的图片" loading="lazy" />
          </a>
        );
      })}
    </div>
  );
}

export function AgentAvatar({ engine }: { engine: AgentEngine }) {
  return <span className="agent-avatar"><span className={`engine-logo engine-logo-${engine}`} aria-hidden="true" /></span>;
}

export function AuthorMetaBadges({ meta }: { meta?: TurnAuthorMeta }) {
  if (!meta) return null;
  const { modelLabel, effortLabel, tierLabel, tierFast, workModeLabel } = meta;
  if (!modelLabel && !effortLabel && !tierLabel && !workModeLabel) return null;
  return (
    <span className="message-author-meta">
      {modelLabel && <span className="message-meta-model">{modelLabel}</span>}
      {effortLabel && <span className="message-meta-pill message-meta-effort">{effortLabel}</span>}
      {tierLabel && (
        <span className={`message-meta-pill message-meta-tier${tierFast ? " is-fast" : ""}`}>
          {tierFast && <Zap size={10} aria-hidden="true" />}
          {tierLabel}
        </span>
      )}
      {workModeLabel && <span className="message-meta-pill message-meta-mode">{workModeLabel}</span>}
    </span>
  );
}

interface MessageViewProps {
  message: Message;
  username: string;
  agentName: string;
  engine: AgentEngine;
  authorMeta?: TurnAuthorMeta;
  /** True while this mid-turn steering message is waiting for the engine to finish its current step and consume it. */
  pendingSteer?: boolean;
  /** The finished turn that can be branched from this assistant message. */
  forkTurn?: Turn;
  onFork?: (turn: Turn) => void;
}

function sameAuthorMeta(a?: TurnAuthorMeta, b?: TurnAuthorMeta): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.modelLabel === b.modelLabel
    && a.effortLabel === b.effortLabel
    && a.tierLabel === b.tierLabel
    && a.tierFast === b.tierFast
    && a.workModeLabel === b.workModeLabel;
}

function areMessageViewPropsEqual(previous: MessageViewProps, next: MessageViewProps): boolean {
  return previous.message === next.message
    && previous.username === next.username
    && previous.agentName === next.agentName
    && previous.engine === next.engine
    && previous.pendingSteer === next.pendingSteer
    && previous.onFork === next.onFork
    && previous.forkTurn?.id === next.forkTurn?.id
    && previous.forkTurn?.native_ref === next.forkTurn?.native_ref
    && previous.forkTurn?.status === next.forkTurn?.status
    && sameAuthorMeta(previous.authorMeta, next.authorMeta);
}

const MessageView = memo(function MessageView({
  message,
  username,
  agentName,
  engine,
  authorMeta,
  pendingSteer,
  forkTurn,
  onFork,
}: MessageViewProps) {
  const user = message.role === "user";
  // A master's task to its child, or the children's reports to their master: written by agents, not by the user.
  const source = user ? message.source : undefined;
  return (
    <article id={`conversation-message-${message.id}`} className={`message message-${message.role}${source ? ` message-${source}` : ""}`} tabIndex={-1}>
      <div className="message-author">
        {source ? (
          <span className="mini-avatar agent-source-avatar"><Workflow size={12} aria-hidden="true" /></span>
        ) : user ? (
          <span className="mini-avatar">{username.slice(0, 1).toUpperCase()}</span>
        ) : (
          <AgentAvatar engine={engine} />
        )}
        <strong>{source === "delegation" ? "主智能体的任务" : source === "report" ? (message.content.includes("<clinavat_discussion") ? "讨论记录" : "子智能体汇报") : user ? "你" : message.role === "assistant" ? agentName : "系统"}</strong>
        {message.role === "assistant" && <AuthorMetaBadges meta={authorMeta} />}
        <time>{formatTime(message.created_at)}</time>
        {user && pendingSteer && <span className="steer-pending-badge">等待接入</span>}
        {message.role === "assistant" && (
          <span className="message-actions">
            <CopyMarkdown text={message.content} />
            {onFork && forkTurn && (
              <button type="button" className="icon-button message-action" onClick={() => onFork(forkTurn)} title="从这一轮创建分支对话" aria-label="从这一轮创建分支对话">
                <GitBranch size={13} aria-hidden="true" />
              </button>
            )}
          </span>
        )}
      </div>
      {source === "report" ? (
        <AgentReports content={message.content} />
      ) : user ? (
        // Shown as typed, like the CLIs do: Markdown would turn an unclosed fence or __init__ into something else.
        <>
          <MessageImages message={message} />
          {message.content && (
            mayExceedCollapseHeight(message.content) ? (
              <Collapsible>
                <div className="message-plain">{message.content}</div>
              </Collapsible>
            ) : (
              <div className="message-plain">{message.content}</div>
            )
          )}
        </>
      ) : (
        <Markdown text={message.content} />
      )}
    </article>
  );
}, areMessageViewPropsEqual);

export default MessageView;
