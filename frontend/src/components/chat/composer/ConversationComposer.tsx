import { useRef, useState, type ReactNode, type Ref } from "react";
import { errorText } from "../../../api";
import type {
  AccountSelection,
  AgentBehavior,
  AgentSelection,
  InputMode,
  PermissionMode,
  Project,
  Session,
} from "../../../types";
import ChatComposer, { type ComposerHandle } from "../ChatComposer";
import McpSessionPicker from "../../mcp/McpSessionPicker";
import { parseBtwInput } from "../native/btwTypes";
import type { ComposerCommand } from "./commands";
import { clearComposerDraft } from "./draftStorage";
import { maxComposerImages, prepareImage, type ComposerImage } from "./imageAttachments";
import { useComposerDraft } from "./useComposerDraft";
import type { ArmedWorkflow } from "./workflowModes";

interface Props {
  ref?: Ref<ComposerHandle>;
  userId: string;
  project: Project;
  session?: Session;
  maintenance: boolean;
  active: boolean;
  sending: boolean;
  controlsBlocked: boolean;
  permissionSaving: boolean;
  behaviorSaving: boolean;
  slotSaving: boolean;
  systemPromptSaving?: boolean;
  slotAvailable: boolean;
  syncReady: boolean;
  streamConnected: boolean;
  commands: ComposerCommand[];
  onHandleCommand: (content: string) => Promise<"message" | "handled" | "retained" | "blocked">;
  armedWorkflow?: ArmedWorkflow | null;
  onUpdateArmedWorkflow?: (next: ArmedWorkflow) => void;
  onClearArmedWorkflow?: () => void;
  onRunArmedWorkflow?: (armed: ArmedWorkflow, draft: string) => Promise<boolean>;
  selection: AgentSelection;
  permissionMode: PermissionMode;
  accountSelection: AccountSelection;
  behavior: AgentBehavior;
  systemPromptId?: string | null;
  composerWarning?: string;
  runStatus?: string;
  controlPending: boolean;
  stopPending: boolean;
  showScrollToBottom: boolean;
  status?: ReactNode;
  onToggleMode: () => void;
  onSend: (
    content: string,
    images: ComposerImage[],
    selection: AgentSelection,
    permissionMode: PermissionMode,
    account: AccountSelection,
    behavior: AgentBehavior,
    mode?: InputMode,
    systemPromptId?: string | null,
  ) => Promise<boolean>;
  onStickToBottom: () => void;
  onStop: () => void;
  onPause: () => void;
  onResume: () => void;
  onScrollToBottom: () => void;
  onManageMcp?: () => void;
  onNotice: (message: string, kind?: "error" | "success") => void;
  children: ReactNode;
}

/** Isolates keystroke-frequency draft and attachment state from the conversation message list. */
export default function ConversationComposer(props: Props) {
  const { draft, setDraft, draftKey, snapshot, storageError } = useComposerDraft(
    props.userId,
    props.project.id,
    props.session?.id,
  );
  const draftVersion = useRef({ key: "", draft: "", revision: 0 });
  if (draftVersion.current.key !== (draftKey ?? "") || draftVersion.current.draft !== draft) {
    draftVersion.current = { key: draftKey ?? "", draft, revision: draftVersion.current.revision + 1 };
  }
  // Attached images per draft, so that each conversation keeps its own while the page stays open.
  const [attachments, setAttachments] = useState<Record<string, ComposerImage[]>>({});
  const imageKey = draftKey ?? "";
  const images = attachments[imageKey] ?? [];
  const [sendMode, setSendMode] = useState<InputMode>("steer");
  // Locks the input from the moment a message is submitted until the server accepts it.
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  async function addImages(files: File[]) {
    const key = imageKey;
    const room = maxComposerImages - (attachments[key]?.length ?? 0);
    if (files.length > room) props.onNotice(`每条消息最多附带 ${maxComposerImages} 张图片`);
    const prepared = await Promise.allSettled(files.slice(0, Math.max(0, room)).map(prepareImage));
    const failure = prepared.find((result) => result.status === "rejected");
    if (failure) props.onNotice(errorText(failure.reason));
    const added = prepared.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    if (added.length) {
      setAttachments((current) => ({
        ...current,
        [key]: [...(current[key] ?? []), ...added].slice(0, maxComposerImages),
      }));
    }
  }

  function removeImages(key: string, ids: string[]) {
    setAttachments((current) => ({
      ...current,
      [key]: (current[key] ?? []).filter((image) => !ids.includes(image.id)),
    }));
  }

  async function send() {
    if (props.maintenance || (!draft.trim() && !images.length) || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await submit();
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  async function submit() {
    const version = draftVersion.current.revision;
    const command = await props.onHandleCommand(draft);
    if (command !== "message") {
      if (command === "handled") clearComposerDraft(draftKey, snapshot);
      return;
    }
    if (version !== draftVersion.current.revision) return;
    if (props.armedWorkflow && props.onRunArmedWorkflow) {
      if (!draft.trim()) return;
      if (props.permissionSaving || props.behaviorSaving || props.slotSaving || props.systemPromptSaving || props.controlsBlocked || !props.slotAvailable || !props.syncReady || !props.streamConnected) {
        return;
      }
      if (await props.onRunArmedWorkflow(props.armedWorkflow, draft)) {
        clearComposerDraft(draftKey, snapshot);
      }
      return;
    }
    // A running reply accepts messages too; the send mode decides how it takes them.
    const running = props.active && !!props.session && !props.sending;
    if (
      (!draft.trim() && !images.length) ||
      (props.active && !running) ||
      props.permissionSaving ||
      props.behaviorSaving ||
      props.slotSaving ||
      props.systemPromptSaving ||
      props.controlsBlocked ||
      !props.slotAvailable ||
      !props.syncReady ||
      !props.streamConnected
    ) {
      return;
    }
    const content = draft;
    const sentImages = images;
    const sentKey = imageKey;
    try {
      const stillSelected = await props.onSend(
        content,
        sentImages,
        props.selection,
        props.permissionMode,
        props.accountSelection,
        props.behavior,
        running ? sendMode : undefined,
        props.systemPromptId,
      );
      removeImages(sentKey, sentImages.map((image) => image.id));
      if (stillSelected) props.onStickToBottom();
    } catch {
      // The send handler reports failures and only clears drafts after server acceptance.
    }
  }

  const isBtwDraft = parseBtwInput(draft).isBtw;

  return (
    <ChatComposer
      ref={props.ref}
      projectId={props.project.id}
      commands={props.commands}
      onToggleMode={props.onToggleMode}
      draft={draft}
      onDraftChange={setDraft}
      images={images}
      onAddImages={(files) => void addImages(files)}
      onRemoveImage={(id) => removeImages(imageKey, [id])}
      onSend={() => void send()}
      sendMode={sendMode}
      onSendModeChange={setSendMode}
      status={props.status}
      onStop={props.onStop}
      onPause={props.onPause}
      onResume={props.onResume}
      runStatus={props.runStatus}
      controlPending={props.controlPending}
      stopPending={props.stopPending}
      connected={props.streamConnected}
      active={props.active}
      available={props.slotAvailable}
      readOnly={props.maintenance}
      locked={submitting || (!isBtwDraft && props.sending)}
      sendDisabled={
        props.maintenance ||
        (props.armedWorkflow ? !draft.trim() : (!draft.trim() && !images.length)) ||
        submitting ||
        !props.streamConnected ||
        (!isBtwDraft && (
          props.sending ||
          props.permissionSaving ||
          props.behaviorSaving ||
          props.slotSaving ||
          props.systemPromptSaving ||
          props.controlsBlocked ||
          !props.slotAvailable ||
          !props.syncReady
        ))
      }
      warning={[props.composerWarning, storageError].filter(Boolean).join(" ") || undefined}
      showScrollToBottom={props.showScrollToBottom}
      onScrollToBottom={props.onScrollToBottom}
      armedWorkflow={props.armedWorkflow}
      onUpdateArmedWorkflow={props.onUpdateArmedWorkflow}
      onClearArmedWorkflow={props.onClearArmedWorkflow}
    >
      {props.children}
      <McpSessionPicker
        projectId={props.project.id}
        sessionId={props.session?.id}
        disabled={props.maintenance || props.active || props.controlsBlocked}
        onNotice={props.onNotice}
        onManage={props.onManageMcp}
      />
    </ChatComposer>
  );
}
