import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { AlertCircle } from "lucide-react";
import { api, ApiError, errorText, fetchSessionById, post } from "../api";
import { useSiteSettings } from "../site/store";
import type { Approval, MaintenanceState, Overview, Session, ToolEvent, Turn } from "../types";
import type { Notice } from "../components/AppNotices";
import Chat from "../components/Chat";
import Inspector, { type InspectorTabRequest } from "../components/Inspector";
import { usePendingSends } from "../components/chat/usePendingSends";
import { createMessageSender } from "../components/chat/send-message";
import { useSyncProgress } from "../components/projects/useSyncProgress";
import { useWorkbenchLayout } from "../hooks/useWorkbenchLayout";
import { useConversationHistory } from "../useConversationHistory";
import { useSessionBehavior, useSessionPermissions, useSessionQuestions, useSessionSlot, useSessionSystemPrompt } from "../useSessionPermissions";
import { useSessionRunControl } from "../useSessionRunControl";
import { useWorkspaceEvents } from "../useWorkspaceEvents";
import { broadcastWindowEvent, subscribeWindowEvents } from "./channel";
import { closeCurrentWindow, focusMainWindow, openDetachedWindow } from "./launcher";
import { buildDetachedWindowUrl, type SessionWindowTarget } from "./types";

interface Props {
  target: SessionWindowTarget;
  overview: Overview;
  setOverview: React.Dispatch<React.SetStateAction<Overview | null>>;
  onRefresh: () => Promise<void>;
  onNotice: (message: string, kind?: Notice["kind"]) => void;
}

export default function SessionWindow({ target, overview, setOverview, onRefresh, onNotice }: Props) {
  const siteSettings = useSiteSettings();
  const [sessionId, setSessionId] = useState(target.sessionId);
  const [projectId, setProjectId] = useState(target.projectId ?? "");
  const [fetchedSession, setFetchedSession] = useState<Session | null>(null);
  const [missing, setMissing] = useState(false);
  const [streaming, setStreaming] = useState("");
  const [tools, setTools] = useState<ToolEvent[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [streamConnected, setStreamConnected] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorRefresh, setInspectorRefresh] = useState(0);
  const [inspectorRequest, setInspectorRequest] = useState<InspectorTabRequest>();
  const layout = useWorkbenchLayout(inspectorOpen, { hasSidebar: false });
  const sendRequestRef = useRef(0);
  const forking = useRef(false);
  const selectedProjectRef = useRef(projectId);
  const selectedSessionRef = useRef(sessionId);

  const activeSession = overview.sessions.find((item) => item.id === sessionId);
  const session = activeSession ?? (fetchedSession?.id === sessionId ? fetchedSession : undefined);
  const resolvedProjectId = session?.project_id || projectId;
  const project = overview.projects.find((item) => item.id === resolvedProjectId);
  selectedProjectRef.current = resolvedProjectId;
  selectedSessionRef.current = sessionId;

  useEffect(() => {
    setSessionId(target.sessionId);
    if (target.projectId) setProjectId(target.projectId);
    setMissing(false);
  }, [target.sessionId, target.projectId]);

  useEffect(() => {
    if (!sessionId || activeSession) {
      setFetchedSession(null);
      setMissing(false);
      return;
    }
    if (fetchedSession?.id === sessionId) return;
    const controller = new AbortController();
    void fetchSessionById(sessionId, controller.signal)
      .then(({ session: loaded }) => {
        if (controller.signal.aborted) return;
        setFetchedSession(loaded);
        setProjectId(loaded.project_id);
        setMissing(false);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 404) setMissing(true);
        else onNotice(errorText(cause));
      });
    return () => controller.abort();
  }, [sessionId, activeSession, fetchedSession?.id, onNotice]);

  useEffect(() => {
    const title = session?.title || target.title || "对话";
    const suffix = project?.name ? `${project.name} · ${siteSettings.name}` : siteSettings.name;
    document.title = `${title} — ${suffix}`;
  }, [session?.title, target.title, project?.name, siteSettings.name]);

  const { sending, beginSend } = usePendingSends(resolvedProjectId, sessionId);
  const { messages, turns, reloadMessages, loadTurnItems, receiveTurn, resetHistory } = useConversationHistory(selectedSessionRef);
  const receiveMaintenance = useCallback((maintenance: MaintenanceState) => {
    setOverview((current) => (current ? { ...current, maintenance } : current));
  }, [setOverview]);
  const syncProgress = useSyncProgress(overview.projects, onNotice, onRefresh);
  const changePermission = useSessionPermissions(setOverview, onNotice);
  const changeSlot = useSessionSlot(setOverview, onNotice);
  const changeSystemPrompt = useSessionSystemPrompt(setOverview, onNotice);
  const changeBehavior = useSessionBehavior(setOverview, onNotice);
  const changeQuestions = useSessionQuestions(setOverview, onNotice);
  const runControl = useSessionRunControl(session, selectedSessionRef, setOverview, onRefresh, reloadMessages, onNotice);

  const refreshApprovals = useCallback(async () => {
    try {
      setApprovals(await api<Approval[]>("/approvals"));
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 401)) onNotice(errorText(cause));
    }
  }, [onNotice]);

  useEffect(() => {
    resetHistory();
    setStreaming("");
    setTools([]);
    if (!sessionId) return;
    let disposed = false;
    setLoadingMessages(true);
    void reloadMessages(sessionId)
      .catch((cause) => { if (!disposed) onNotice(errorText(cause)); })
      .finally(() => { if (!disposed) setLoadingMessages(false); });
    return () => { disposed = true; };
  }, [sessionId, reloadMessages, resetHistory, onNotice]);

  useWorkspaceEvents({
    userId: overview.user.id,
    selectedSessionRef,
    refresh: onRefresh,
    refreshApprovals,
    reloadMessages,
    receiveTurn,
    receiveMaintenance,
    notify: onNotice,
    setStreamConnected,
    setStreaming,
    setTools,
    setInspectorRefresh,
  });

  useEffect(() => {
    return subscribeWindowEvents((message) => {
      if (message.type === "file-saved" && message.projectId === resolvedProjectId) {
        setInspectorRefresh((value) => value + 1);
      }
    });
  }, [resolvedProjectId]);

  const switchSession = useCallback((next: Session | string) => {
    const nextId = typeof next === "string" ? next : next.id;
    const nextProjectId = typeof next === "string"
      ? (overview.sessions.find((item) => item.id === next)?.project_id ?? resolvedProjectId)
      : next.project_id;
    const nextTitle = typeof next === "string"
      ? overview.sessions.find((item) => item.id === next)?.title
      : next.title;
    setSessionId(nextId);
    if (nextProjectId) setProjectId(nextProjectId);
    setMissing(false);
    const nextUrl = buildDetachedWindowUrl({
      kind: "session",
      sessionId: nextId,
      projectId: nextProjectId || undefined,
      title: nextTitle,
    });
    window.history.replaceState(null, "", nextUrl);
  }, [overview.sessions, resolvedProjectId]);

  const send = createMessageSender({
    project,
    session,
    userId: overview.user.id,
    beginSend,
    request: sendRequestRef,
    selectedProject: selectedProjectRef,
    selectedSession: selectedSessionRef,
    selectSession: setSessionId,
    receiveSession: (created) => setOverview((prev) => (prev ? { ...prev, sessions: [created, ...prev.sessions] } : prev)),
    clearOutput: () => { setStreaming(""); setTools([]); },
    refresh: onRefresh,
    reloadMessages,
    notify: onNotice,
  });

  const decide = useCallback(async (id: string, decision: "allow" | "deny", reason?: string) => {
    try {
      await post(`/approvals/${id}`, { decision, reason });
      await refreshApprovals();
    } catch (cause) {
      onNotice(errorText(cause));
    }
  }, [refreshApprovals, onNotice]);

  const restoreSession = useCallback(async (targetSession: Session) => {
    try {
      const updated = await post<Session>(`/sessions/${targetSession.id}/unarchive`);
      setFetchedSession(null);
      await onRefresh();
      broadcastWindowEvent({ type: "overview-changed", reason: "archived" });
      onNotice(`已恢复「${updated.title}」`, "success");
    } catch (cause) {
      onNotice(errorText(cause));
    }
  }, [onRefresh, onNotice]);

  const fork = useCallback((turn: Turn) => {
    if (!project || !session || forking.current) return;
    forking.current = true;
    void post<Session>(`/sessions/${session.id}/fork`, { turnId: turn.id })
      .then((created) => {
        setOverview((current) => current
          ? { ...current, sessions: [created, ...current.sessions.filter((item) => item.id !== created.id)] } : current);
        broadcastWindowEvent({ type: "overview-changed", reason: "hosts" });
        switchSession(created);
        onNotice("已创建分支，发送消息后从这一轮继续", "success");
      })
      .catch((cause) => {
        onNotice(errorText(cause));
      })
      .finally(() => {
        forking.current = false;
      });
  }, [project, session, setOverview, switchSession, onNotice]);

  const locateInInspector = useCallback(
    (targetPath: string, kind: "file" | "directory", line?: number, endLine?: number) => {
      if (!resolvedProjectId) return;
      setInspectorOpen(true);
      setInspectorRequest({ tab: "files", path: targetPath, kind, line, endLine, id: Date.now() + Math.random() });
      broadcastWindowEvent({
        type: "locate-file",
        projectId: resolvedProjectId,
        path: targetPath,
        kind,
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      });
    },
    [resolvedProjectId],
  );

  if (missing || (!session && !loadingMessages && fetchedSession === null && !activeSession)) {
    return (
      <div className="detached-window-state">
        <AlertCircle size={24} />
        <strong>找不到对应对话</strong>
        <p>对话「{target.title || target.sessionId}」可能已被删除或当前账号无权访问。</p>
        <div className="detached-window-state-actions">
          <button type="button" className="button button-secondary" onClick={() => focusMainWindow()}>
            回到主窗口
          </button>
          <button type="button" className="button button-ghost" onClick={() => closeCurrentWindow()}>
            关闭窗口
          </button>
        </div>
      </div>
    );
  }

  const shellStyle = {
    "--inspector-width": `${layout.inspectorWidth}px`,
  } as CSSProperties;

  return (
    <div
      className={`detached-session-shell${inspectorOpen ? " with-inspector" : ""}${layout.resizing ? " is-resizing" : ""}`}
      style={shellStyle}
    >
      <Chat
        standalone
        overview={overview}
        project={project}
        session={session}
        syncProgress={project && syncProgress[project.id]}
        messages={messages}
        turns={turns}
        onLoadTurnItems={loadTurnItems}
        streaming={streaming}
        tools={tools}
        approvals={approvals}
        loading={loadingMessages}
        sending={sending}
        inspectorOpen={inspectorOpen}
        streamConnected={streamConnected}
        onSidebar={() => focusMainWindow()}
        onInspector={() => setInspectorOpen((open) => !open)}
        onNewHost={() => focusMainWindow()}
        onNewProject={() => focusMainWindow()}
        onSelectProject={() => focusMainWindow()}
        onProjectRefresh={onRefresh}
        onSend={send}
        onPermissionChange={changePermission}
        onBehaviorChange={changeBehavior}
        onQuestionsChange={changeQuestions}
        onNotice={onNotice}
        onDiff={() => { setInspectorRequest({ tab: "changes", id: Date.now() }); setInspectorOpen(true); }}
        onLocatePath={locateInInspector}
        onSlotChange={changeSlot}
        onSystemPromptChange={changeSystemPrompt}
        onManageSystemPrompts={() => openDetachedWindow({ kind: "settings", tab: "custom-api" })}
        onManageMcp={() => openDetachedWindow({ kind: "settings", tab: "mcp" })}
        onPause={runControl.pause}
        onResume={runControl.resume}
        onRestore={restoreSession}
        onFork={fork}
        onOpenSession={switchSession}
        controlPending={runControl.controlPending}
        stopPending={runControl.stopPending}
        onStop={() => void runControl.stop()}
        onApproval={decide}
      />
      {inspectorOpen && (
        <Inspector
          project={project}
          host={overview.hosts.find((item) => item.id === project?.dev_host_id)}
          refresh={inspectorRefresh}
          tabRequest={inspectorRequest}
          resizing={layout.resizing === "inspector"}
          onResizeStart={layout.startResizeInspector}
          onResizeReset={layout.resetInspectorWidth}
          onClose={() => setInspectorOpen(false)}
        />
      )}
    </div>
  );
}
