import type { RefObject } from "react";
import { api, errorText, post } from "../../api";
import { engineProfiles } from "../../engines";
import type { AccountSelection, AgentBehavior, AgentSelection, InputMode, PermissionMode, Project, Session } from "../../types";
import { flushDraftSessionMcp } from "../mcp/api";
import { clearComposerDraft, getComposerDraftKey, moveComposerDraft, readComposerDraft } from "./composer/draftStorage";
import type { ComposerImage } from "./composer/imageAttachments";
import type { usePendingSends } from "./usePendingSends";

interface MessageSenderOptions {
  project?: Project;
  session?: Session;
  userId?: string;
  beginSend: ReturnType<typeof usePendingSends>["beginSend"];
  request: RefObject<number>;
  selectedProject: RefObject<string>;
  selectedSession: RefObject<string>;
  selectSession: (id: string) => void;
  receiveSession: (session: Session) => void;
  clearOutput: () => void;
  refresh: () => Promise<void>;
  reloadMessages: (sessionId: string) => Promise<void>;
  notify: (message: string) => void;
}

export function createMessageSender(options: MessageSenderOptions) {
  return async function send(content: string, images: ComposerImage[], selection: AgentSelection, permissionMode: PermissionMode,
    account: AccountSelection, behavior: AgentBehavior, mode?: InputMode, systemPromptId?: string | null): Promise<boolean> {
    const { project, session, userId } = options;
    if (!project || !userId) return false;
    if (/^\s*\/btw(?:\s|$)/i.test(content)) return false;
    const pending = options.beginSend(project.id, options.selectedSession.current);
    if (!pending) return false;
    const request = ++options.request.current;
    const originProjectId = project.id;
    const originSessionId = options.selectedSession.current;
    const originDraftKey = getComposerDraftKey(userId, originProjectId, originSessionId);
    const submittedDraft = readComposerDraft(originDraftKey);
    // Messages for a running reply keep its live output on screen.
    if (!mode) options.clearOutput();
    // Only engines with speed tiers take one; the others always follow their own speed.
    const agentSelection = { ...selection, serviceTier: engineProfiles[account.engine].serviceTier ? selection.serviceTier ?? null : null };
    try {
      let target = session;
      if (!target) {
        target = await post<Session>("/sessions", {
          projectId: project.id, engine: account.engine, slotMode: account.slotMode,
          ...(account.slotMode === "manual" ? { slotId: account.slotId } : {}),
          ...(systemPromptId !== undefined ? { systemPromptId } : {}),
          ...agentSelection, permissionMode, ...behavior, title: content.trim().slice(0, 40) || "图片",
        });
        await flushDraftSessionMcp(originProjectId, target.id).catch(() => undefined);
        moveComposerDraft(originDraftKey, getComposerDraftKey(userId, originProjectId, target.id),
          request === options.request.current ? undefined : submittedDraft);
        pending.useSession(target.id);
        options.receiveSession(target);
        if (request === options.request.current && options.selectedProject.current === originProjectId
          && options.selectedSession.current === originSessionId) {
          options.selectedSession.current = target.id;
          options.selectSession(target.id);
        }
      }
      // Each image is its own request: the reverse proxies take at most 1 MiB per request.
      const imagePath = `/sessions/${target.id}/images`;
      const imageIds = await Promise.all(images.map(async (image) => (await api<{ id: string }>(imagePath, {
        method: "POST", body: image.blob, headers: { "Content-Type": image.blob.type },
      })).id));
      await post(`/sessions/${target.id}/messages`, {
        content, images: imageIds, ...agentSelection, permissionMode, ...behavior, ...(mode ? { mode } : {}),
        ...(systemPromptId !== undefined ? { systemPromptId } : {}),
        // The backend owns the actual account in automatic mode; the view may still show the former one.
        ...(target.slot_mode === "manual" ? { slotId: account.slotId ?? target.slot_id } : {}),
      });
      clearComposerDraft(originDraftKey, submittedDraft);
      clearComposerDraft(getComposerDraftKey(userId, originProjectId, target.id), submittedDraft);
      await Promise.all([options.refresh(), options.reloadMessages(target.id)]);
      return request === options.request.current;
    } catch (cause) {
      options.notify(errorText(cause));
      if (request !== options.request.current) return false;
      throw cause;
    } finally { pending.finish(); }
  };
}
