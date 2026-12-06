import { useState, type FormEvent } from "react";
import { ExternalLink, GitMerge, Network, Send, Square } from "lucide-react";
import type { SwarmMemberState, SwarmThreadStatus, SwarmView } from "../../../orchestration-types";
import "../../../styles/orchestration-modes.css";

const memberStateLabel: Record<SwarmMemberState, string> = {
  working: "运行中",
  waiting: "等待",
  stopped: "已停止",
  killed: "已终止",
};

const threadStatusLabel: Record<SwarmThreadStatus, string> = {
  working: "执行中",
  review: "审查中",
  waiting: "等待中",
  blocked: "受阻",
  done: "完成",
  failed: "失败",
};

interface Props {
  swarm: SwarmView;
  pending: boolean;
  onOpen: (sessionId: string) => void;
  onPost: (swarmId: string, content: string) => Promise<boolean>;
  onStop: (swarmId: string) => void;
  onMerge: (childSessionId: string) => void;
}

export default function SwarmBoardPanel({ swarm, pending, onOpen, onPost, onStop, onMerge }: Props) {
  const [filterMember, setFilterMember] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const posts = filterMember
    ? swarm.posts.filter((post) => post.author === filterMember || post.mentions.includes(filterMember) || post.mentions.includes("all"))
    : swarm.posts;

  async function submitPost(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || pending) return;
    if (await onPost(swarm.id, text)) setDraft("");
  }

  return (
    <div className="mode-panel" aria-label="Swarm 蜂群消息板">
      <div className="mode-header">
        <div className="mode-title-group">
          <div className="mode-title-row">
            <Network size={14} aria-hidden="true" />
            <span>{swarm.title}</span>
            <span className={`agent-dock-badge ${swarm.status === "running" ? "badge-info" : swarm.status === "completed" ? "badge-accent" : "badge-danger"}`}>
              {swarm.status === "running" ? "协作中" : swarm.status === "completed" ? "已完成" : "已停止"}
            </span>
            {swarm.overview.total > 0 && (
              <span className="agent-dock-badge badge-accent">
                进度 {swarm.overview.done}/{swarm.overview.total}
              </span>
            )}
            {swarm.overview.blocked > 0 && (
              <span className="agent-dock-badge badge-danger">受阻 {swarm.overview.blocked}</span>
            )}
          </div>
          <div className="mode-subtitle">{swarm.goal}</div>
        </div>
        <div className="mode-actions">
          {swarm.status === "running" && (
            <button type="button" className="button button-small danger-text" disabled={pending} onClick={() => onStop(swarm.id)}>
              <Square size={10} fill="currentColor" aria-hidden="true" />结束蜂群
            </button>
          )}
        </div>
      </div>

      {swarm.overview.threads.length > 0 && (
        <div className="mode-chips" aria-label="工作流线程">
          {swarm.overview.threads.map((thread) => (
            <span key={thread.id} className="mode-chip-button" title={thread.summary ?? thread.title}>
              <strong>{thread.title}</strong>
              {thread.owner && <span>@{thread.owner}</span>}
              <span className={`agent-dock-badge ${thread.status === "done" ? "badge-accent" : thread.status === "blocked" || thread.status === "failed" ? "badge-danger" : "badge-info"}`}>
                {threadStatusLabel[thread.status]}
              </span>
            </span>
          ))}
        </div>
      )}

      <div className="mode-chips" aria-label="蜂群成员">
        <button
          type="button"
          className={`mode-chip-button${filterMember === null ? " is-selected" : ""}`}
          onClick={() => setFilterMember(null)}
        >
          全部消息 ({swarm.totalPosts})
        </button>
        {swarm.members.map((member) => {
          const mergeable = member.state !== "working" && member.worktreeState && ["changes", "resolving"].includes(member.worktreeState);
          return (
            <span key={member.name} className="mode-chips">
              <button
                type="button"
                className={`mode-chip-button${filterMember === member.name ? " is-selected" : ""}`}
                onClick={() => setFilterMember((current) => (current === member.name ? null : member.name))}
                title={`${member.role} · ${member.engine}${member.model ? ` / ${member.model}` : ""}`}
              >
                <span>@{member.name}</span>
                <span className={`agent-dock-badge ${member.state === "working" ? "badge-info" : member.state === "killed" ? "badge-danger" : "badge-accent"}`}>
                  {memberStateLabel[member.state]}
                </span>
              </button>
              <button type="button" className="mode-chip-button" onClick={() => onOpen(member.sessionId)} title={`打开 @${member.name} 子对话`}>
                <ExternalLink size={11} aria-hidden="true" />
              </button>
              {mergeable && (
                <button type="button" className="mode-chip-button" disabled={pending} onClick={() => onMerge(member.sessionId)} title={`合并 @${member.name} 分支`}>
                  <GitMerge size={11} aria-hidden="true" />
                </button>
              )}
            </span>
          );
        })}
      </div>

      <div className="mode-posts" aria-label="共享消息板">
        {posts.length === 0 ? (
          <div className="mode-note">暂无符合筛选条件的消息板记录。</div>
        ) : (
          posts.map((post) => (
            <article key={post.id} className="mode-post">
              <div className="mode-post-meta">
                <span><strong>#{post.seq} @{post.author}</strong>{post.mentions.length > 0 ? ` → ${post.mentions.map((item) => `@${item}`).join(" ")}` : ""}</span>
                <span>{post.createdAt.slice(11, 19) || post.createdAt}</span>
              </div>
              <div className="mode-post-body">{post.content}</div>
            </article>
          ))
        )}
      </div>

      {swarm.status === "running" && (
        <form className="mode-input-row" onSubmit={(event) => void submitPost(event)}>
          <input
            type="text"
            value={draft}
            disabled={pending}
            placeholder="在蜂群消息板插话，例如：@coordinator 优先合并后端分支，或 @worker-1 补充边界校验…"
            aria-label="蜂群消息板输入"
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" className="button button-primary button-small" disabled={pending || !draft.trim()}>
            <Send size={12} aria-hidden="true" />发帖
          </button>
        </form>
      )}
    </div>
  );
}
