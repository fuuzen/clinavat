import {
  useId,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { AlertCircle, ArrowDown, ArrowUp, ImagePlus, LoaderCircle, MessageCircleQuestion, MessageSquare, Minus, Pause, Play, ShieldCheck, Square, X } from "lucide-react";
import CompletionMenu from "./composer/CompletionMenu";
import type { ComposerImage } from "./composer/imageAttachments";
import { useComposerCompletion } from "./composer/useComposerCompletion";
import type { ComposerCommand } from "./composer/commands";
import { parseBtwInput } from "./native/btwTypes";
import WorkflowArmedBanner from "./composer/WorkflowArmedBanner";
import { parseWorkflowDraft, workflowModes, type ArmedWorkflow } from "./composer/workflowModes";
import type { InputMode } from "../../types";
import "../../styles/completions.css";
import "../../styles/orchestration-modes.css";

const noCommands: ComposerCommand[] = [];
const sendModes: Record<InputMode, { label: string; title: string; next: InputMode }> = {
  steer: { label: "引导", title: "引导：把消息加入当前回复，智能体在下一步看到它", next: "queue" },
  queue: { label: "排队", title: "排队：当前回复结束后再发送", next: "interrupt" },
  interrupt: { label: "打断", title: "打断并发送：结束当前回复，立即处理这条消息", next: "steer" },
};

export interface ComposerHandle {
  focus: () => void;
}

interface Props {
  ref?: Ref<ComposerHandle>;
  projectId?: string;
  commands?: ComposerCommand[];
  draft: string;
  onDraftChange: (value: string) => void;
  /** Images attached to the draft; they are kept in memory only, not with the stored draft text. */
  images: ComposerImage[];
  onAddImages: (files: File[]) => void;
  onRemoveImage: (id: string) => void;
  onSend: () => void;
  /** How a message sent during a running reply is handled. */
  sendMode: InputMode;
  onSendModeChange: (mode: InputMode) => void;
  /** Queued messages and background tasks, shown above the input. */
  status?: ReactNode;
  onStop: () => void;
  onPause: () => void;
  onResume: () => void;
  runStatus?: string;
  controlPending: boolean;
  stopPending: boolean;
  connected: boolean;
  onToggleMode?: () => void;
  active: boolean;
  available: boolean;
  /** Maintenance or read-only mode: disables sending/attaching while keeping stop/pause/resume controls. */
  readOnly?: boolean;
  /** A submitted message is still on its way; keep the draft as sent. */
  locked: boolean;
  sendDisabled: boolean;
  warning?: string;
  showScrollToBottom: boolean;
  onScrollToBottom: () => void;
  armedWorkflow?: ArmedWorkflow | null;
  onUpdateArmedWorkflow?: (next: ArmedWorkflow) => void;
  onClearArmedWorkflow?: () => void;
  children: ReactNode;
}

const supportsFieldSizing =
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

function countNewlines(text: string) {
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) count++;
  }
  return count;
}

function resizeInput(input: HTMLTextAreaElement, mayShrink: boolean) {
  if (supportsFieldSizing || !input.clientWidth) return;
  if (!mayShrink && input.style.height) {
    if (input.scrollHeight > input.clientHeight) {
      input.style.height = `${input.scrollHeight}px`;
    }
    return;
  }
  input.style.height = "0px";
  input.style.height = `${input.scrollHeight}px`;
}

export default function ChatComposer(props: Props) {
  const contentId = useId();
  const [minimized, setMinimized] = useState(false);
  const [collapsing, setCollapsing] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const minimizeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLButtonElement>(null);
  const focusAfterExpand = useRef<"input" | "minimize" | null>(null);
  const hasDraft = !!props.draft.trim() || props.images.length > 0;
  const isBtwDraft = parseBtwInput(props.draft).isBtw;
  const draftWorkflow = isBtwDraft ? null : parseWorkflowDraft(props.draft);
  const activeWorkflowMode = isBtwDraft ? null : (draftWorkflow?.mode ?? props.armedWorkflow?.mode ?? null);
  const canAttach = props.available && !props.locked && !props.readOnly;
  const resumable = props.runStatus === "paused" || props.runStatus === "pausing";
  const pauseLabel = resumable ? "继续任务" : "暂停任务";
  const controlDisabled = props.controlPending || props.stopPending || !props.connected || !props.runStatus;
  const completion = useComposerCompletion({
    inputRef, draft: props.draft, onDraftChange: props.onDraftChange, projectId: props.projectId,
    commands: props.commands ?? noCommands, enabled: !minimized && props.available && !props.locked && !props.readOnly,
  });

  function focusInput() {
    const input = inputRef.current;
    if (input && !input.disabled) input.focus({ preventScroll: true });
    else minimizeRef.current?.focus({ preventScroll: true });
  }

  function expand(focusDraft = true) {
    if (!minimized) {
      if (focusDraft) focusInput();
      return;
    }
    setCollapsing(false);
    focusAfterExpand.current = focusDraft ? "input" : "minimize";
    setMinimized(false);
  }

  useImperativeHandle(props.ref, () => ({ focus: () => expand() }));

  useEffect(() => {
    if (!collapsing) return;
    const timeout = window.setTimeout(() => setCollapsing(false), 240);
    return () => window.clearTimeout(timeout);
  }, [collapsing]);

  useLayoutEffect(() => {
    if (minimized) restoreRef.current?.focus({ preventScroll: true });
    else if (focusAfterExpand.current) {
      if (focusAfterExpand.current === "input") focusInput();
      else minimizeRef.current?.focus({ preventScroll: true });
      focusAfterExpand.current = null;
    }
  }, [minimized]);

  const lastMeasuredDraft = useRef({ length: 0, newlines: 0, initialized: false });

  useLayoutEffect(() => {
    if (supportsFieldSizing) return;
    if (minimized || !inputRef.current) return;
    const nextLength = props.draft.length;
    const nextNewlines = countNewlines(props.draft);
    const prev = lastMeasuredDraft.current;
    const mayShrink = !prev.initialized || nextLength < prev.length || nextNewlines < prev.newlines;
    lastMeasuredDraft.current = { length: nextLength, newlines: nextNewlines, initialized: true };
    resizeInput(inputRef.current, mayShrink);
  }, [props.draft, minimized]);

  useLayoutEffect(() => {
    if (supportsFieldSizing) return;
    const input = inputRef.current;
    if (!input) return;
    let width = input.clientWidth;
    const resize = () => resizeInput(input, true);
    const observer = new ResizeObserver(() => {
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      resize();
    });
    observer.observe(input);
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
    };
  }, []);

  function keydown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || completion.composing || event.keyCode === 229) return;
    if (event.key === "Tab" && event.shiftKey && props.onToggleMode) {
      event.preventDefault();
      props.onToggleMode();
      return;
    }
    if (props.locked || props.readOnly) {
      if (event.key === "Enter" && !event.shiftKey) event.preventDefault();
      return;
    }
    if (completion.onKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      props.onSend();
    }
  }

  const stopButton = (
    <button className="send-button stop-button" type="button" disabled={props.stopPending} onClick={props.onStop} title="停止任务" aria-label="停止任务">
      <span className="send-button-symbol"><Square size={13} fill="currentColor" aria-hidden="true" /></span>
    </button>
  );
  const pauseButton = (
    <button className="send-button pause-button" type="button" disabled={controlDisabled}
      onClick={resumable ? props.onResume : props.onPause} title={pauseLabel} aria-label={pauseLabel}>
      <span className="send-button-symbol">{resumable ? <Play size={15} fill="currentColor" aria-hidden="true" /> : <Pause size={15} aria-hidden="true" />}</span>
    </button>
  );
  const mode = sendModes[props.sendMode];
  const runningSend = isBtwDraft ? (
    <>
      <span className="btw-send-badge" title="旁路提问不会进入排队、不会引导或打断当前主轮次">旁路</span>
      <button className="send-button" type="button" disabled={props.sendDisabled} onClick={props.onSend} title="发送旁路提问（不打断当前运行）" aria-label="发送旁路提问">
        <span className="send-button-symbol"><ArrowUp size={18} aria-hidden="true" /></span>
      </button>
    </>
  ) : activeWorkflowMode ? (
    <>
      <span className="btw-send-badge" title={`启动 ${workflowModes[activeWorkflowMode].label}`}>{workflowModes[activeWorkflowMode].shortLabel}</span>
      <button className="send-button" type="button" disabled={props.sendDisabled} onClick={props.onSend} title={`启动 ${workflowModes[activeWorkflowMode].label}`} aria-label={`启动 ${workflowModes[activeWorkflowMode].label}`}>
        <span className="send-button-symbol"><ArrowUp size={18} aria-hidden="true" /></span>
      </button>
    </>
  ) : (
    <>
      <button className="send-mode-button" type="button" onClick={() => props.onSendModeChange(mode.next)}
        title={`${mode.title}。点击切换`} aria-label={`发送方式：${mode.title}。点击切换`}>
        {mode.label}
      </button>
      <button className="send-button" type="button" disabled={props.sendDisabled} onClick={props.onSend} title={mode.title} aria-label={mode.title}>
        <span className="send-button-symbol"><ArrowUp size={18} aria-hidden="true" /></span>
      </button>
    </>
  );
  const latestButton = (
    <button className="scroll-bottom" type="button" onClick={props.onScrollToBottom} aria-label="最新消息" title="最新消息">
      <ArrowDown size={15} aria-hidden="true" />
    </button>
  );

  return (
    <div className={`composer-area${minimized ? " composer-area-minimized" : ""}`}>
      <div
        className="composer-pane"
        hidden={minimized && !collapsing}
        inert={minimized}
        aria-hidden={minimized}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget && minimized) setCollapsing(false);
        }}
      >
        {props.showScrollToBottom && !minimized && latestButton}
        {props.warning && <div className="composer-warning"><ShieldCheck size={14} aria-hidden="true" />{props.warning}</div>}
        {isBtwDraft && !props.readOnly && (
          <div className="btw-composer-hint" role="status">
            <MessageCircleQuestion size={14} aria-hidden="true" />
            <span>旁路提问 · 不打断当前运行、不计入主上下文</span>
          </div>
        )}
        {!isBtwDraft && !props.readOnly && (
          <WorkflowArmedBanner
            armed={props.armedWorkflow ?? null}
            draftWorkflow={draftWorkflow}
            onUpdateArmed={props.onUpdateArmedWorkflow}
            onClearArmed={props.onClearArmedWorkflow}
          />
        )}
        {props.status}
        <div
          className={`composer${props.active ? " composer-active" : ""}`}
          onDragOver={(event) => { if (canAttach && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            if (canAttach) props.onAddImages([...event.dataTransfer.files]);
          }}
        >
          <div id={contentId} className="composer-body">
            {completion.open && <CompletionMenu
              id={completion.listId}
              kind={completion.kind}
              options={completion.options}
              selectedIndex={completion.selectedIndex}
              loading={completion.loading}
              error={completion.error}
              truncated={completion.truncated}
              onSelect={completion.accept}
            />}
            <button
              ref={minimizeRef}
              className="composer-minimize"
              type="button"
              title="最小化输入框"
              aria-label="最小化输入框"
              aria-expanded="true"
              aria-controls={contentId}
              onClick={() => {
                setCollapsing(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
                setMinimized(true);
              }}
            >
              <Minus size={14} aria-hidden="true" />
            </button>
            {props.images.length > 0 && (
              <div className="composer-images">
                {props.images.map((image) => (
                  <figure key={image.id} className="composer-image">
                    <img src={image.url} alt={image.name} />
                    <button type="button" disabled={props.locked} onClick={() => props.onRemoveImage(image.id)}
                      title="移除图片" aria-label={`移除图片 ${image.name}`}>
                      <X size={12} aria-hidden="true" />
                    </button>
                  </figure>
                ))}
              </div>
            )}
            <textarea
              ref={inputRef}
              value={props.draft}
              onChange={(event) => { props.onDraftChange(event.target.value); completion.updateCursor(event.target); }}
              onSelect={(event) => completion.updateCursor(event.currentTarget)}
              onFocus={(event) => completion.updateCursor(event.currentTarget)}
              onBlur={() => completion.setFocused(false)}
              onCompositionStart={() => completion.setComposing(true)}
              onCompositionEnd={(event) => { completion.setComposing(false); completion.updateCursor(event.currentTarget); }}
              onKeyDown={keydown}
              onPaste={(event) => {
                const files = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
                // Content copied from a document also carries its text, which is what the user meant to paste.
                if (!files.length || event.clipboardData.getData("text/plain")) return;
                event.preventDefault();
                if (canAttach) props.onAddImages(files);
              }}
              placeholder={props.readOnly ? "系统维护中，当前为只读模式，暂不支持发送消息" : !props.available ? "等待可用账号…" : activeWorkflowMode ? workflowModes[activeWorkflowMode].placeholder : props.active ? "补充说明，或为下一轮排队…" : "描述任务… 输入 / 查看指令，@ 引用文件"}
              disabled={!props.available || props.readOnly}
              readOnly={props.locked}
              aria-busy={props.locked || undefined}
              rows={1}
              aria-label="对话消息"
              aria-description={props.active ? `Enter 以「${mode.label}」方式发送，Shift + Enter 换行；可粘贴或拖入图片` : "Enter 发送，Shift + Enter 换行；/ 查看指令，@ 引用文件，Tab 补全；可粘贴或拖入图片"}
              aria-autocomplete="list"
              aria-controls={completion.open ? completion.listId : undefined}
              aria-haspopup="listbox"
              aria-activedescendant={completion.activeDescendant}
            />
            <div className="composer-toolbar">
              <div className="composer-toolbar-controls">
                <button className="composer-attach" type="button" disabled={!canAttach} onClick={() => fileRef.current?.click()}
                  title="添加图片" aria-label="添加图片">
                  <ImagePlus size={15} aria-hidden="true" />
                </button>
                <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(event) => {
                  const files = [...(event.target.files ?? [])];
                  event.target.value = "";
                  if (files.length) props.onAddImages(files);
                }} />
                {props.children}
              </div>
              <div className="composer-toolbar-actions">
                {props.active ? <>{hasDraft && !props.readOnly && runningSend}{pauseButton}{stopButton}</> : (
                  <>
                    {activeWorkflowMode && !props.readOnly && (
                      <span className="btw-send-badge" title={`发送后将启动 ${workflowModes[activeWorkflowMode].label}`}>{workflowModes[activeWorkflowMode].shortLabel}</span>
                    )}
                    <button className="send-button" type="button" disabled={props.sendDisabled} onClick={props.onSend} title={props.readOnly ? "系统维护中，暂不支持发送消息" : activeWorkflowMode ? `启动 ${workflowModes[activeWorkflowMode].label}` : "发送消息"} aria-label={activeWorkflowMode ? `启动 ${workflowModes[activeWorkflowMode].label}` : "发送消息"}>
                      <span className="send-button-symbol"><ArrowUp size={17} aria-hidden="true" /></span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      {minimized && <div className="composer-floating-controls">
        {props.showScrollToBottom && latestButton}
        <div className="composer-dock">
          <button
            ref={restoreRef}
            className="composer-restore"
            data-has-draft={hasDraft || undefined}
            type="button"
            // Touch keyboards open after the layout settles and can cover the expanded composer.
            onClick={() => expand(!window.matchMedia("(pointer: coarse)").matches)}
            aria-label={`${hasDraft ? "展开输入框，继续编辑草稿" : "展开输入框"}${props.warning ? `。${props.warning}` : ""}`}
            aria-expanded="false"
            aria-controls={contentId}
            title={props.warning || (hasDraft ? "草稿已保留，点击继续编辑" : "展开输入框")}
          >
            {resumable ? <Pause size={20} aria-hidden="true" /> : props.active ? <LoaderCircle className="spin" size={20} aria-hidden="true" /> : <MessageSquare size={20} aria-hidden="true" />}
            {props.warning && <AlertCircle size={13} className="composer-dock-warning" aria-hidden="true" />}
          </button>
          {props.active && <>{pauseButton}{stopButton}</>}
        </div>
      </div>}
    </div>
  );
}
