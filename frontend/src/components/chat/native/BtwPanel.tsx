import { memo } from "react";
import { LoaderCircle, MessageCircleQuestion, Square, X } from "lucide-react";
import { formatTime } from "../../../api";
import { engineLabel } from "../../../engines";
import { Markdown } from "../MessageView";
import type { BtwExchange, BtwStatus } from "./btwTypes";

const statusText: Record<BtwStatus, string> = {
  running: "回答中",
  completed: "已完成",
  error: "出错",
  cancelled: "已取消",
};

interface Props {
  item: BtwExchange;
  readOnly?: boolean;
  onCancel?: (id: string) => void;
  onRemove?: (id: string) => void;
}

/** Renders a single `/btw` side-question record inline at its chronological spot in conversation history. */
const BtwExchangeCard = memo(function BtwExchangeCard({ item, readOnly, onCancel, onRemove }: Props) {
  return (
    <article className={`btw-item btw-inline btw-status-${item.status}`} aria-label="旁路提问">
      <div className="btw-item-head">
        <div className="btw-item-meta">
          <span className="btw-inline-title">
            <MessageCircleQuestion size={13} aria-hidden="true" />
            旁路提问
          </span>
          <span className="btw-panel-badge">不计入主上下文</span>
          <span className={`btw-status-pill btw-pill-${item.status}`}>
            {item.status === "running" && <LoaderCircle size={11} className="spin" aria-hidden="true" />}
            {statusText[item.status]}
          </span>
          <span className="btw-item-engine">
            {engineLabel(item.engine)}{item.model ? ` · ${item.model}` : ""}
          </span>
          <time>{formatTime(item.created_at)}</time>
        </div>
        <div className="btw-item-actions">
          {item.status === "running" && onCancel ? (
            <button
              type="button"
              className="button button-small"
              onClick={() => onCancel(item.id)}
              title="取消此旁路提问"
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />取消
            </button>
          ) : !readOnly && onRemove ? (
            <button
              type="button"
              className="icon-button"
              onClick={() => onRemove(item.id)}
              title="删除此条旁路记录"
              aria-label="删除此条旁路记录"
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="btw-question">
        <span className="btw-q-tag">/btw</span>
        <p>{item.question}</p>
      </div>
      <div className="btw-answer">
        {item.answer ? (
          <Markdown text={item.answer} streaming={item.status === "running"} />
        ) : item.status === "running" ? (
          <div className="btw-thinking">
            <span className="thinking-dots"><i /><i /><i /></span>
            <span>正在基于当前上下文快速回答…</span>
          </div>
        ) : item.status === "cancelled" ? (
          <p className="btw-muted">已取消此次旁路提问。</p>
        ) : null}
        {item.error && <p className="btw-error" role="alert">{item.error}</p>}
      </div>
    </article>
  );
});

export default BtwExchangeCard;
