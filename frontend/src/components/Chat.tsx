import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Command, LoaderCircle, ShieldCheck } from "lucide-react";
import { useChatAutoScroll } from "../hooks/useChatAutoScroll";
import Welcome from "./Welcome";
import MaintenanceBanner from "./MaintenanceBanner";
import ConversationTurns from "./chat/ConversationTurns";
import ModelPicker from "./chat/ModelPicker";
import SlotPicker from "./chat/SlotPicker";
import SystemPromptPicker, { useConversationSystemPrompt } from "./chat/SystemPromptPicker";
import { useConversationSlot } from "./chat/useConversationSlot";
import WorkspaceHeader from "./chat/WorkspaceHeader";
import ProjectWelcome from "./chat/ProjectWelcome";
import ClientPermissionDialog from "./chat/ClientPermissionDialog";
import { getComposerWarning } from "./chat/composer-warning";
import type { ComposerHandle } from "./chat/ChatComposer";
import ConversationComposer from "./chat/composer/ConversationComposer";
import ControlHub from "./chat/composer/ControlHub";
import { useModelCatalog } from "./chat/useModelCatalog";
import RuntimeStrip from "./chat/RuntimeStrip";
import RuntimeTaskDetail from "./chat/RuntimeTaskDetail";
import { useSessionRuntime } from "./chat/useSessionRuntime";
import { getComposerDraftKey, writeComposerDraft } from "./chat/composer/draftStorage";
import type { ComposerImage } from "./chat/composer/imageAttachments";
import ConversationOutline from "./chat/ConversationOutline";
import { useSessionBtw } from "./chat/native/useSessionBtw";
import GoalPanel from "./chat/native/GoalPanel";
import ArchivedNotice from "./chat/ArchivedNotice";
import ForkOrigin from "./chat/ForkOrigin";
import ActionInbox from "./chat/agents/ActionInbox";
import AgentOrigin from "./chat/agents/AgentOrigin";
import AgentPanel from "./chat/agents/AgentPanel";
import { useCodexGoal } from "./chat/native/useCodexGoal";
import { useAgentBehavior, useChatPermissionMode } from "./chat/native/useAgentBehavior";
import { useChatCommands } from "./chat/native/useChatCommands";
import { useModeLauncher } from "./chat/native/useModeLauncher";
import { MarkdownLinkProvider, type LocateProjectPathHandler } from "./chat/markdown/MarkdownLinkContext";
import { isClientHost, isProjectWorkspaceReady } from "./hosts/client-device";
import type {
  AccountSelection, AgentBehavior, AgentSelection, Approval, InputMode, Message, Overview,
  PermissionMode, Project, QuestionPreference, RuntimeTask, Session, SyncProgress, ToolEvent, Turn,
} from "../types";
import { isActive } from "../api";
import { engineProfiles } from "../engines";
import MascotWidget from "./chat/MascotWidget";
import { useChatMascot } from "./chat/useChatMascot";

interface Props {
  overview: Overview;
  project?: Project;
  session?: Session;
  syncProgress?: SyncProgress;
  messages: Message[];
  turns: Turn[];
  onLoadTurnItems?: (sessionId: string, turnId: string) => Promise<void>;
  streaming: string;
  tools: ToolEvent[];
  approvals: Approval[];
  loading: boolean;
  sending: boolean;
  standalone?: boolean;
  sidebarCollapsed?: boolean;
  inspectorOpen: boolean;
  streamConnected: boolean;
  onSidebar: () => void;
  onExpandSidebar?: () => void;
  onInspector: () => void;
  onNewHost: () => void;
  onNewProject: () => void;
  onSelectProject: (project: Project) => void;
  onProjectRefresh: () => Promise<void>;
  onSend: (content: string, images: ComposerImage[], selection: AgentSelection, permissionMode: PermissionMode, account: AccountSelection, behavior: AgentBehavior, mode?: InputMode, systemPromptId?: string | null) => Promise<boolean>;
  onBehaviorChange: (sessionId: string, value: AgentBehavior) => Promise<void>;
  onQuestionsChange: (sessionId: string, value: QuestionPreference) => Promise<void>;
  onNotice: (message: string, kind?: "error" | "success") => void;
  onDiff: () => void;
  onLocatePath?: LocateProjectPathHandler;
  onSlotChange: (sessionId: string, selection: AccountSelection) => Promise<void>;
  onSystemPromptChange: (sessionId: string, systemPromptId: string | null) => Promise<void>;
  onManageSystemPrompts?: () => void;
  onManageMcp?: () => void;
  onPermissionChange: (sessionId: string, mode: PermissionMode) => Promise<void>;
  onStop: () => void;
  onPause: () => Promise<boolean>;
  onResume: () => Promise<boolean>;
  onRestore: (session: Session) => Promise<void>;
  onFork: (turn: Turn) => void;
  onOpenSession: (session: Session | string) => void;
  controlPending: boolean;
  stopPending: boolean;
  onApproval: (id: string, decision: "allow" | "deny", reason?: string) => Promise<void>;
}

export default function Chat(props: Props) {
  const { project, session, overview } = props;
  const maintenance = !!overview.maintenance?.enabled;
  const [selection, setSelection] = useState<AgentSelection>({
    model: session?.model || null,
    reasoningEffort: session?.reasoning_effort || null,
    serviceTier: session?.service_tier || null,
  });
  const [inspectedTask, setInspectedTask] = useState<RuntimeTask | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const revealAnchorRef = useRef<((domId: string) => boolean) | null>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const sessionRuntime = useSessionRuntime(session?.id, props.streamConnected, props.onNotice);
  const btw = useSessionBtw(session?.id, props.streamConnected, props.onNotice);
  const switching = !!sessionRuntime.runtime.switching;
  const settling = !!sessionRuntime.runtime.settling;
  const controlsBlocked = switching || settling;
  const currentTurn = useMemo(
    () => [...props.turns].reverse().find((turn) => turn.session_id === session?.id && isActive(turn.status)),
    [props.turns, session?.id],
  );
  const runStatus = controlsBlocked ? "running" : isActive(session?.status) ? session!.status : currentTurn?.status;
  const active = controlsBlocked || props.sending || isActive(session?.status) || !!currentTurn;
  const { slot, slotId, accountSelection, catalogSlot, slotAvailable, slotSaving, changeSlot } = useConversationSlot(overview, project?.id, session, props.onSlotChange);
  const { systemPromptId, systemPromptSaving, changeSystemPrompt } = useConversationSystemPrompt(project?.id, session, slot, props.onSystemPromptChange);
  const host = overview.hosts.find((item) => item.id === project?.dev_host_id);
  const isClientProject = isClientHost(host);
  const syncReady = isProjectWorkspaceReady(project, host);
  const currentEngine = accountSelection.engine;
  const {
    permissionMode, permissionSaving, pendingUnsafePermission, setPendingUnsafePermission,
    applyPermissionChange, requestPermissionChange,
  } = useChatPermissionMode({
    session, projectId: project?.id, engine: currentEngine,
    personalPermission: overview.agentDefaults?.[currentEngine]?.permissionMode,
    isClientProject, active, onPermissionChange: props.onPermissionChange,
  });
  const { behavior, behaviorSaving, changeBehavior } = useAgentBehavior(session, project?.id, currentEngine, active, props.onBehaviorChange);
  const goal = useCodexGoal({ sessionId: session?.id, enabled: engineProfiles[currentEngine].goal && !session?.archived_at, connected: props.streamConnected, executing: active, onNotice: props.onNotice });
  const {
    stickToBottom, stickToBottomRef, stickBottom, unstickFromBottom, handleWheel, handleScroll,
  } = useChatAutoScroll({
    scrollRef, sessionId: session?.id, projectId: project?.id, loading: props.loading,
    followDeps: [
      props.messages, props.turns, props.streaming, props.tools, props.approvals,
      goal.goal, goal.visible, goal.editing, btw.exchanges,
    ],
  });
  const revealAnchor = useCallback((domId: string) => revealAnchorRef.current?.(domId) ?? false, []);
  const modeLauncher = useModeLauncher({
    project, session, accountSelection, selection, permissionMode, behavior,
    systemPromptId: slot?.is_user_api ? systemPromptId : undefined,
    onFocusComposer: () => composerRef.current?.focus(),
    onOpenSession: props.onOpenSession, onProjectRefresh: props.onProjectRefresh, onStickBottom: stickBottom, onNotice: props.onNotice,
  });
  const commands = useChatCommands({
    engine: currentEngine, session, active, switching, settling, busy: behaviorSaving || permissionSaving || slotSaving || systemPromptSaving,
    behavior, selection, permissionMode, onBehavior: changeBehavior,
    onNew: () => { if (project && !maintenance) props.onSelectProject(project); },
    onStop: props.onStop, onDiff: props.onDiff, onNotice: props.onNotice,
    onPause: props.onPause, onResume: props.onResume, onProjectRefresh: props.onProjectRefresh,
    onBtw: (question) => btw.ask(question, {
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      slotId: accountSelection.slotMode === "manual" ? accountSelection.slotId : undefined,
    }),
    runStatus,
    onGoalCommand: async (arguments_) => {
      const handled = await goal.handleCommand(arguments_);
      if (handled) stickBottom();
      return handled;
    },
    onBoostCommand: modeLauncher.startBoost,
    onSwarmCommand: modeLauncher.startSwarm,
    onTeamworkCommand: modeLauncher.startTeamwork,
  });
  const occupied = !!slot?.in_use && !slot.in_use_by_you;
  const slotKey = catalogSlot ? `${catalogSlot.id}:${catalogSlot.credential_revision}:${catalogSlot.updated_at}` : "unselected";
  // A refreshed catalog reloads the model list but keeps the selection being made.
  const accountKey = `${slotKey}:${catalogSlot?.model_catalog_at ?? ""}`;
  const catalogAvailable = catalogSlot?.status === "IDLE" && catalogSlot.engine === currentEngine;
  const { models: catalogModels } = useModelCatalog(currentEngine, accountKey, catalogSlot?.id || "", catalogAvailable);
  const selectionAccountKey = accountSelection.slotMode === "auto" ? "auto" : slotKey;
  useEffect(() => {
    setInspectedTask(null);
  }, [session?.id, project?.id]);
  useEffect(() => {
    setSelection({
      model: session?.model || null,
      reasoningEffort: session?.reasoning_effort || null,
      serviceTier: session?.service_tier || null,
    });
  }, [session?.id, project?.id, currentEngine, session?.model, session?.reasoning_effort, session?.service_tier, selectionAccountKey]);
  const composerWarning = getComposerWarning({
    maintenance, active, slotAvailable, accountSelection, occupied, slot, slotId, project, host, syncReady,
  });
  const isNewConversation = props.messages.length === 0
    && props.turns.length === 0
    && btw.exchanges.length === 0
    && !props.streaming
    && !(session && (session.parent_session_id || session.agent_name));
  const chatMascot = useChatMascot({
    project, session, turns: props.turns, engine: currentEngine, slot, catalogSlot, catalogModels,
    preference: overview.agentDefaults?.[currentEngine], selection, isNewConversation, active, runStatus,
    runtimeTasksCount: sessionRuntime.runtime.tasks.length, backgroundActivity: overview.backgroundActivity,
  });

  return (
    <main className="chat-panel">
      <WorkspaceHeader
        overview={overview}
        project={project}
        session={session}
        active={active}
        standalone={props.standalone}
        sidebarCollapsed={props.sidebarCollapsed}
        inspectorOpen={props.inspectorOpen}
        streamConnected={props.streamConnected}
        onSidebar={props.onSidebar}
        onExpandSidebar={props.onExpandSidebar}
        onInspector={props.onInspector}
        onProjectRefresh={props.onProjectRefresh}
        onNotice={props.onNotice}
      />
      {overview.maintenance?.enabled && <MaintenanceBanner maintenance={overview.maintenance} />}
      <div className="chat-timeline">
        <div
          className="chat-scroll"
          ref={scrollRef}
          onWheel={handleWheel}
          onScroll={handleScroll}
        >
          {!project ? (
            <Welcome
              overview={overview}
              onNewHost={props.onNewHost}
              onNewProject={props.onNewProject}
              onSelectProject={props.onSelectProject}
              onRefresh={props.onProjectRefresh}
              onNotice={props.onNotice}
            />
          ) : (
            <MarkdownLinkProvider
              project={project}
              session={session}
              host={host}
              onLocatePath={props.onLocatePath}
            >
              <div className="conversation">
                {props.loading ? (
                  <div className="loading-state">
                    <LoaderCircle className="spin" size={22} />
                    <span>正在加载对话…</span>
                  </div>
                ) : isNewConversation ? (
                  <ProjectWelcome
                    project={project}
                    host={host}
                    syncProgress={props.syncProgress}
                    maintenance={maintenance}
                    mascot={chatMascot.mascot}
                    modelLabel={chatMascot.modelLabel}
                    onPickPrompt={(text) => {
                      writeComposerDraft(getComposerDraftKey(overview.user.id, project.id, session?.id), text);
                      composerRef.current?.focus();
                    }}
                  />
                ) : (
                  <>
                    {session && <ForkOrigin session={session} sessions={overview.sessions} onOpen={props.onOpenSession} />}
                    {session && <AgentOrigin session={session} sessions={overview.sessions} connected={props.streamConnected} readOnly={maintenance || !!session.archived_at} onOpen={props.onOpenSession} onNotice={props.onNotice} />}
                    <ConversationTurns
                      messages={props.messages}
                      turns={props.turns}
                      onLoadTurnItems={props.onLoadTurnItems}
                      scrollRef={scrollRef}
                      stickToBottomRef={stickToBottomRef}
                      onUnstickBottom={unstickFromBottom}
                      revealAnchorRef={revealAnchorRef}
                      session={session}
                      models={catalogModels}
                      preference={overview.agentDefaults?.[session?.engine ?? currentEngine]}
                      btwExchanges={btw.exchanges}
                      btwReadOnly={maintenance || !!session?.archived_at}
                      onCancelBtw={btw.cancel}
                      onRemoveBtw={btw.remove}
                      streaming={props.streaming}
                      tools={props.tools}
                      username={overview.user.username}
                      engine={session?.engine}
                      hideContextRing={!!chatMascot.mascot}
                      onFork={session && !maintenance ? props.onFork : undefined}
                    />
                  </>
                )}
                <GoalPanel control={goal} />
                <ActionInbox
                  session={session}
                  sessions={overview.sessions}
                  approvals={props.approvals}
                  connected={props.streamConnected}
                  onApproval={props.onApproval}
                  onOpenSession={props.onOpenSession}
                />
                {active && runStatus !== "paused" && runStatus !== "pausing" && !props.streaming && !currentTurn && (
                  <div className="agent-working">
                    <span className="thinking-dots"><i /><i /><i /></span>
                    <span>智能体正在处理任务</span>
                  </div>
                )}
                {!props.loading && !isNewConversation && chatMascot.mascot && (
                  <MascotWidget
                    mascot={chatMascot.mascot}
                    variant="dock"
                    state={chatMascot.state}
                    modelLabel={chatMascot.modelLabel}
                    effortLabel={chatMascot.effortLabel}
                    tierLabel={chatMascot.tierLabel}
                    tierFast={chatMascot.tierFast}
                    contextUsage={chatMascot.contextUsage}
                    sessionUsage={chatMascot.sessionUsage}
                  />
                )}
              </div>
            </MarkdownLinkProvider>
          )}
        </div>
        {project && !props.loading && (
          <ConversationOutline
            key={`${project.id}:${session?.id || "new"}`}
            messages={props.messages}
            turns={props.turns}
            scrollRef={scrollRef}
            onNavigate={unstickFromBottom}
            onRevealAnchor={revealAnchor}
          />
        )}
      </div>
      {project && commands.help}
      {project && session?.archived_at && <ArchivedNotice session={session} onRestore={props.onRestore} readOnly={maintenance} />}
      {project && !session?.archived_at && (
        <ConversationComposer
          ref={composerRef}
          userId={overview.user.id}
          project={project}
          session={session}
          maintenance={maintenance}
          active={active}
          sending={props.sending}
          controlsBlocked={controlsBlocked}
          permissionSaving={permissionSaving}
          behaviorSaving={behaviorSaving}
          slotSaving={slotSaving}
          systemPromptSaving={systemPromptSaving}
          slotAvailable={slotAvailable}
          syncReady={syncReady}
          streamConnected={props.streamConnected}
          commands={commands.commands}
          onHandleCommand={commands.handleCommand}
          armedWorkflow={modeLauncher.armedWorkflow}
          onUpdateArmedWorkflow={modeLauncher.updateArmedWorkflow}
          onClearArmedWorkflow={modeLauncher.clearArmedWorkflow}
          onRunArmedWorkflow={modeLauncher.runArmedWorkflow}
          selection={selection}
          permissionMode={permissionMode}
          accountSelection={accountSelection}
          behavior={behavior}
          systemPromptId={slot?.is_user_api ? systemPromptId : undefined}
          composerWarning={composerWarning}
          runStatus={runStatus}
          controlPending={props.controlPending || controlsBlocked}
          stopPending={props.stopPending}
          showScrollToBottom={!stickToBottom}
          onToggleMode={() => {
            if (!maintenance && !active && !permissionSaving && !slotSaving && !behaviorSaving && !systemPromptSaving)
              void changeBehavior({ ...behavior, agentMode: behavior.agentMode === "plan" ? "normal" : "plan" });
          }}
          onSend={props.onSend}
          onStickToBottom={stickBottom}
          onStop={props.onStop}
          onPause={() => void props.onPause()}
          onResume={() => void props.onResume()}
          onScrollToBottom={stickBottom}
          onManageMcp={props.onManageMcp}
          onNotice={props.onNotice}
          status={<>
            <RuntimeStrip
              runtime={sessionRuntime.runtime}
              stoppingTaskIds={sessionRuntime.stoppingTaskIds}
              onCancelQueued={(id) => void sessionRuntime.cancelQueued(id)}
              onStopTask={(id) => void sessionRuntime.stopTask(id)}
              onInspectTask={setInspectedTask}
            />
            <AgentPanel session={session} sessions={overview.sessions} approvals={props.approvals} connected={props.streamConnected}
              onOpen={props.onOpenSession} onNotice={props.onNotice} />
          </>}
        >
          <SlotPicker
            slots={overview.slots}
            slotId={slotId}
            selection={accountSelection}
            engine={session?.engine}
            disabled={maintenance || active || permissionSaving || behaviorSaving || systemPromptSaving}
            saving={slotSaving}
            onChange={(value) => void changeSlot(value)}
          />
          <ControlHub
            key={`${project.id}:${session?.id || "new"}`}
            engine={currentEngine}
            session={session}
            permissionMode={permissionMode}
            permissionDisabled={maintenance || active || slotSaving || behaviorSaving || systemPromptSaving || !slotAvailable}
            permissionSaving={permissionSaving}
            permissionOpenRequest={commands.permissionRequest}
            clientHostWarning={isClientProject}
            onPermissionChange={requestPermissionChange}
            behavior={behavior}
            behaviorDisabled={maintenance || active || slotSaving || permissionSaving || systemPromptSaving || !slotAvailable}
            behaviorSaving={behaviorSaving}
            behaviorOpenRequest={commands.behaviorRequest}
            orchestrationLock={session?.parent_session_id
              ? { scope: "all", reason: "子智能体不能再派生子智能体。" }
              : currentEngine === "codex" && session?.native_session_id
                ? behavior.orchestrationMode === "off"
                  ? { scope: "all", reason: "Codex 对话在发送第一条消息后不能开启编排。" }
                  : { scope: "toggle", reason: "Codex 对话在发送第一条消息后不能关闭编排，但可在 Hybrid 与 Super Agent 之间切换。" }
                : undefined}
            roster={{ profiles: overview.agentProfiles ?? [], session }}
            onRollover={!maintenance && session && (session.native_session_id || props.messages.length > 0) ? () => void commands.rollover() : undefined}
            onBehaviorChange={(value) => void changeBehavior(value)}
            questionDefaults={overview.questionDefaults}
            onQuestionsChange={props.onQuestionsChange}
            workflowSupported={engineProfiles[currentEngine].orchestration && !session?.parent_session_id}
            workflowDisabled={maintenance || slotSaving || permissionSaving || behaviorSaving || systemPromptSaving || !slotAvailable}
            workflowDisabledHint={session?.parent_session_id ? "子智能体不可用" : !engineProfiles[currentEngine].orchestration ? "当前 CLI 不支持" : "暂不可用"}
            armedWorkflow={modeLauncher.armedWorkflow}
            onSelectWorkflow={modeLauncher.armWorkflow}
          />
          <ModelPicker
            openRequest={commands.modelRequest}
            engine={currentEngine}
            projectId={project.id}
            accountKey={accountKey}
            slotId={catalogSlot?.id || ""}
            accountAvailable={catalogAvailable}
            disabled={maintenance || active || slotSaving || permissionSaving || behaviorSaving || systemPromptSaving || !slotAvailable}
            value={selection}
            preference={overview.agentDefaults?.[currentEngine]}
            onChange={setSelection}
          />
          <SystemPromptPicker
            slot={slot}
            prompts={overview.systemPrompts ?? []}
            value={systemPromptId}
            disabled={maintenance || active || slotSaving || permissionSaving || behaviorSaving || !slotAvailable}
            saving={systemPromptSaving}
            onChange={(value) => void changeSystemPrompt(value)}
            onManage={props.onManageSystemPrompts}
          />
        </ConversationComposer>
      )}
      {!project && (
        <footer className="workspace-footer">
          <span><ShieldCheck size={12} />私有工作空间，原生智能体</span>
          <span><Command size={12} /> BUILD WITH INTENTION</span>
        </footer>
      )}
      {inspectedTask && (
        <RuntimeTaskDetail
          task={sessionRuntime.runtime.tasks.find((item) => item.id === inspectedTask.id) ?? inspectedTask}
          stillActive={sessionRuntime.runtime.tasks.some((item) => item.id === inspectedTask.id)}
          stopping={sessionRuntime.stoppingTaskIds.has(inspectedTask.id)}
          onFetchDetail={sessionRuntime.getTaskDetail}
          onStop={(id) => void sessionRuntime.stopTask(id)}
          onClose={() => setInspectedTask(null)}
        />
      )}
      {pendingUnsafePermission && (
        <ClientPermissionDialog
          mode={pendingUnsafePermission}
          onClose={() => setPendingUnsafePermission(null)}
          onConfirm={() => {
            const target = pendingUnsafePermission;
            setPendingUnsafePermission(null);
            void applyPermissionChange(target);
          }}
        />
      )}
    </main>
  );
}
