import { useAppStore } from "../stores";
import type { AppStore, PermissionMode, SideChatThread } from "../stores/types";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { hasLocalPendingPromptForConversation } from "../lib/pending-prompts";
import { cancelComposerUpload } from "../composer/uploads";
import { sendClientCommand, sendConversationDeleteCommand } from "../protocol/ws-outbox";
import { buildInterruptCommand } from "../lib/interrupt-command";
import { releasePreviewScope } from "./previewRequestScope";

export const newSideChatId = () => `side-${crypto.randomUUID()}`;

const createPromises = new Map<string, Promise<void>>();
const createdOnServerIds = new Set<string>();
const closingIds = new Set<string>();
const pendingComposerFocusIds = new Set<string>();
const pendingAutoSubmitPrompts = new Map<string, string>();
let pendingGenericComposerFocus = false;

export function registerSideChatAutoSubmitPrompt(id: string, prompt: string): void {
  const trimmed = prompt.trim();
  if (!id || !trimmed) return;
  pendingAutoSubmitPrompts.set(id, trimmed);
}

export function consumeSideChatAutoSubmitPrompt(id: string): string | null {
  const prompt = pendingAutoSubmitPrompts.get(id);
  if (prompt === undefined) return null;
  pendingAutoSubmitPrompts.delete(id);
  return prompt;
}

export function clearSideChatAutoSubmitPrompt(id: string): void {
  pendingAutoSubmitPrompts.delete(id);
}

export function requestSideChatComposerFocus(id?: string): void {
  if (id) {
    pendingComposerFocusIds.add(id);
  } else {
    pendingGenericComposerFocus = true;
  }
}

export function clearSideChatComposerFocus(id?: string): void {
  if (id) {
    pendingComposerFocusIds.delete(id);
    return;
  }
  pendingComposerFocusIds.clear();
  pendingGenericComposerFocus = false;
}

export function consumeSideChatComposerFocus(id: string): boolean {
  const targeted = pendingComposerFocusIds.delete(id);
  const generic = pendingGenericComposerFocus;
  pendingGenericComposerFocus = false;
  return targeted || generic;
}

export function registerSideChatCreatePromise(id: string, promise: Promise<void>): void {
  createPromises.set(id, promise);
}

export function clearSideChatCreatePromise(id: string, promise: Promise<void>): void {
  if (createPromises.get(id) === promise) createPromises.delete(id);
}

export function markSideChatCreatedOnServer(id: string): void {
  createdOnServerIds.add(id);
}

export function clearSideChatCreatedOnServer(id: string): void {
  createdOnServerIds.delete(id);
}

export function isSideChatCreatedOnServer(id: string): boolean {
  return createdOnServerIds.has(id);
}

export function isSideChatClosing(id: string): boolean {
  return closingIds.has(id);
}

export function sideChatMatchesOwner(
  thread: Pick<SideChatThread, "workspaceRoot" | "parentConversationId"> | undefined,
  workspaceRoot: string,
  parentConversationId?: string | null,
): boolean {
  if (!thread) return false;
  return workspaceRootsEqual(thread.workspaceRoot, workspaceRoot)
    && (thread.parentConversationId === parentConversationId
      || (parentConversationId ?? undefined) === undefined && thread.parentConversationId == null
      || thread.parentConversationId == null);
}

export function findOwnedSideChatId(
  state: Pick<AppStore, "activeSideChatId" | "sideChats">,
  workspaceRoot: string,
  parentConversationId?: string | null,
): string | undefined {
  const selected = state.activeSideChatId ? state.sideChats[state.activeSideChatId] : undefined;
  if (selected && sideChatMatchesOwner(selected, workspaceRoot, parentConversationId)) {
    return selected.id;
  }
  return Object.values(state.sideChats).find(
    (thread) => sideChatMatchesOwner(thread, workspaceRoot, parentConversationId),
  )?.id;
}

function hasPendingPromptsForSideChat(state: AppStore, id: string): boolean {
  return hasLocalPendingPromptForConversation([
    state.pendingApproval, ...state.approvalQueue,
    state.pendingAskUser, ...state.askUserQueue,
    state.pendingDiffReview, ...state.diffReviewQueue,
  ], id);
}

function hasQueuedSideChatMessages(thread: SideChatThread | undefined): boolean {
  return Boolean(thread?.messages.some((message) => message.role === "user" && message.queueState === "queued"));
}

export function sideChatHasRetainableState(
  thread: SideChatThread | undefined,
  hasPendingPrompts = false,
): boolean {
  if (!thread) return false;
  return Boolean(
    thread.draft
    || thread.attachments?.length
    || thread.contextRefs?.length
    || thread.selectedContext
    || thread.isStreaming
    || thread.messages.length > 0
    || thread.hasHistory
    || hasQueuedSideChatMessages(thread)
    || hasPendingPrompts,
  );
}

export function isSideChatUnsentDraftOnly(id: string, state: AppStore = useAppStore.getState()): boolean {
  const thread = state.sideChats[id];
  if (!thread) return false;
  const hasActiveOrSent = Boolean(
    thread.isStreaming
    || thread.messages.length > 0
    || thread.hasHistory
    || hasPendingPromptsForSideChat(state, id)
    || hasQueuedSideChatMessages(thread),
  );
  if (hasActiveOrSent) return false;
  return Boolean(thread.draft || thread.attachments?.length || thread.contextRefs?.length || thread.selectedContext);
}

export function clearSideChatLocalPrompts(id: string): void {
  const state = useAppStore.getState();
  const approvalIds = [state.pendingApproval, ...state.approvalQueue]
    .filter((request): request is NonNullable<typeof request> => request?.conversationId === id)
    .map((request) => request.requestId);
  if (approvalIds.length > 0) {
    state.clearApprovals(approvalIds, { conversationId: id });
  }
  const diffReviewIds = [state.pendingDiffReview, ...state.diffReviewQueue]
    .filter((request): request is NonNullable<typeof request> => request?.conversationId === id)
    .map((request) => request.requestId);
  if (diffReviewIds.length > 0) {
    state.clearDiffReviews(diffReviewIds, { conversationId: id });
  }
  const askUserIds = [state.pendingAskUser, ...state.askUserQueue]
    .filter((request): request is NonNullable<typeof request> => request?.conversationId === id)
    .map((request) => request.requestId);
  if (askUserIds.length > 0) {
    state.clearAskUsers(askUserIds, id);
  }
}

export async function discardSideChatThread(id: string): Promise<boolean> {
  if (closingIds.has(id)) return false;
  const initialState = useAppStore.getState();
  if (isSideChatUnsentDraftOnly(id, initialState)) return true;

  closingIds.add(id);
  try {
    const pendingCreate = createPromises.get(id);
    if (pendingCreate) {
      try {
        await pendingCreate;
      } catch {
        // Ignore creation failures here; local cleanup still proceeds if nothing reached the server.
      }
    }

    const latest = useAppStore.getState();
    const thread = latest.sideChats[id];
    const hasPendingPrompts = hasPendingPromptsForSideChat(latest, id);
    const hasQueued = hasQueuedSideChatMessages(thread);
    const hasActiveOrSent = Boolean(
      thread && (thread.isStreaming || thread.messages.length > 0 || thread.hasHistory || hasPendingPrompts || hasQueued),
    );

    if (isSideChatUnsentDraftOnly(id, latest)) return true;

    for (const attachment of thread?.attachments ?? []) {
      cancelComposerUpload(attachment.id);
    }

    if (thread?.isStreaming || hasPendingPrompts || hasQueued) {
      sendClientCommand(buildInterruptCommand(useAppStore.getState(), id), { silent: true });
    }

    if (createdOnServerIds.has(id) || hasActiveOrSent) {
      const deleted = await sendConversationDeleteCommand({
        type: "conversation.delete",
        conversation_id: id,
      });
      if (!deleted) return false;
    }

    const afterDelete = useAppStore.getState();
    for (const attachment of afterDelete.sideChats[id]?.attachments ?? []) {
      cancelComposerUpload(attachment.id);
      if (attachment.dataUrl?.startsWith("blob:")) URL.revokeObjectURL?.(attachment.dataUrl);
    }
    createdOnServerIds.delete(id);
    releasePreviewScope(id);
    if (afterDelete.previewOwnerConversationId === id) {
      afterDelete.restorePreviewState(afterDelete.conversationId || undefined);
    }
    clearSideChatLocalPrompts(id);
    clearSideChatAutoSubmitPrompt(id);
    afterDelete.removeSideChat(id);
    if (useAppStore.getState().activeSideChatId === id) {
      useAppStore.setState({ activeSideChatId: null });
    }
    return true;
  } finally {
    closingIds.delete(id);
  }
}

/** A header action creates a new ephemeral child; each existing side draft keeps its own owner. */
export function openNewSideChat(owner: {
  conversationId: string;
  workspaceRoot: string;
  permissionMode: PermissionMode;
  initialPrompt?: string;
}) {
  const state = useAppStore.getState();
  const id = newSideChatId();
  requestSideChatComposerFocus(id);
  state.ensureSideChat(id, {
    workspaceRoot: owner.workspaceRoot,
    permissionMode: owner.permissionMode,
    ...(owner.conversationId ? { parentConversationId: owner.conversationId } : {}),
  });
  const initialPrompt = owner.initialPrompt?.trim() || "";
  if (initialPrompt) {
    state.setSideChatDraft(id, initialPrompt);
    registerSideChatAutoSubmitPrompt(id, initialPrompt);
  }
  useAppStore.setState({ activeSideChatId: id });
  state.setRightStackTab("sidechat");
  return id;
}
