import { create } from "zustand";
import type { LlmModelUpdatedEvent } from "../protocol/events";
import { useAppStore } from "../stores";
import { archiveScope } from "./archive-scope";
import { currentSettingsHost } from "../protocol/settings-host";
import { copyThreadReferences, setSideChatParentBoundary } from "../lib/thread-references";
import type { AppStore, ComposerAttachment, ComposerQuote, ConversationMeta, EffortLevel, MessageContextRef, PermissionMode, SideChatThread } from "../stores/types";
import { cloneDiffComment } from "../lib/diff-comments";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { hasLocalPendingPromptForConversation } from "../lib/pending-prompts";
import { cancelComposerUpload } from "../composer/uploads";
import { sendClientCommand, sendConversationDeleteCommand } from "../protocol/ws-outbox";
import { buildInterruptCommand } from "../lib/interrupt-command";
import { releasePreviewScope } from "./preview-request-scope";
import { incomingConversationMetaIsStale } from "./active-conversation";

export const newSideChatId = () => `side-${crypto.randomUUID()}`;
export const SIDE_CHAT_TAB_PREFIX = "sidechat:";
export const SIDE_CHAT_SKIP_CLOSE_CONFIRM_KEY = "minicode.sideChat.skipCloseConfirm";

export const sideChatTabKey = (id: string): string => `${SIDE_CHAT_TAB_PREFIX}${id}`;

const createPromises = new Map<string, Promise<void>>();
const createdOnServerScopes = new Map<string, string>();
const closingIds = new Set<string>();
const pendingComposerFocusIds = new Set<string>();
const pendingAutoSubmits = new Map<string, { prompt: string }>();
const sideChatPendingQuotes = new Map<string, ComposerQuote>();
let pendingGenericComposerFocus = false;

interface SideChatMetaState {
  efforts: Record<string, EffortLevel>;
  modelSelections: Record<string, LlmModelUpdatedEvent>;
  unreadIds: Record<string, boolean>;
  expiredIds: Record<string, string>;
  markUnread: (id: string) => void;
  markRead: (id: string) => void;
  markExpired: (id: string, reason: string) => void;
  clearExpired: (id: string) => void;
}

export const useSideChatMetaStore = create<SideChatMetaState>((set) => ({
  efforts: {},
  modelSelections: {},
  unreadIds: {},
  expiredIds: {},
  markUnread: (id) => set((state) => ({ unreadIds: { ...state.unreadIds, [id]: true } })),
  markRead: (id) => set((state) => {
    if (!state.unreadIds[id]) return state;
    const { [id]: _, ...rest } = state.unreadIds;
    return { unreadIds: rest };
  }),
  markExpired: (id, reason) => set((state) => ({ expiredIds: { ...state.expiredIds, [id]: reason } })),
  clearExpired: (id) => set((state) => {
    if (!(id in state.expiredIds)) return state;
    const { [id]: _, ...rest } = state.expiredIds;
    return { expiredIds: rest };
  }),
}));

export function markSideChatUnread(id: string): void {
  if (!id) return;
  const state = useAppStore.getState();
  if (state.rightPanelOpen && state.rightStackTab === "sidechat" && state.activeSideChatId === id) {
    return;
  }
  useSideChatMetaStore.getState().markUnread(id);
}

export function markSideChatRead(id: string): void {
  if (!id) return;
  useSideChatMetaStore.getState().markRead(id);
}

export function markSideChatExpired(id: string, reason: string): void {
  if (!id) return;
  useSideChatMetaStore.getState().markExpired(id, reason);
}

export function clearSideChatExpired(id: string): void {
  if (!id) return;
  useSideChatMetaStore.getState().clearExpired(id);
}

export function reopenSideChatThread(id: string, options?: { dockQuickChat: boolean }): void {
  if (!id) return;
  const state = useAppStore.getState();
  const existing = state.sideChats[id];
  const conv = state.conversations.find((item) => item.id === id);
  const dock = options?.dockQuickChat && !conv?.attachedToThreadId && conv?.conversationType !== "side_chat"
    ? { workspaceRoot: state.workingDirectory, conversationId: state.conversationId } : undefined;
  if ((!dock && !existing && !conv) || existing?.archived || conv?.archived || closingIds.has(id)) return;
  if (!existing) {
    state.ensureSideChat(id, {
      workspaceRoot: conv?.worktreePath || conv?.workspaceRoot || (dock ? "" : state.workingDirectory),
      permissionMode: state.permissionMode,
      ...(conv?.attachedToThreadId || conv?.parentConversationId
        ? { parentConversationId: conv.attachedToThreadId || conv.parentConversationId }
        : state.conversationId ? { parentConversationId: state.conversationId } : {}),
    });
  }
  useAppStore.setState(current => {
    const thread = current.sideChats[id];
    if (!thread) return current;
    return { ...(dock && !existing ? { sideChatPendingContext: state.sideChatPendingContext } : {}),
      activeSideChatId: id, sideChats: { ...current.sideChats, [id]: {
      ...thread,
      ...(dock ? { quickChatDock: dock, parentConversationId: undefined, ephemeral: false,
        workspaceRoot: conv?.worktreePath || conv?.workspaceRoot || "",
        selectedContext: existing?.selectedContext } : {}),
      tabClosed: false,
      ...(typeof conv?.ephemeral === "boolean" && thread.ephemeral === undefined ? { ephemeral: conv.ephemeral } : {}),
      ...(typeof conv?.revision === "number" && thread.revision === undefined ? { revision: conv.revision } : {}),
    } } };
  });
  markSideChatRead(id);
  requestSideChatComposerFocus(id);
  state.setRightStackTab("sidechat");
}

export function buildParentDiffContextSnippet(state: Pick<AppStore, "messages" | "workspaceGit">): string {
  const diffLines: string[] = [];
  if (state.workspaceGit?.branch) {
    diffLines.push(`Branch: ${state.workspaceGit.branch}`);
  }
  for (let i = state.messages.length - 1; i >= 0 && diffLines.length < 6; i -= 1) {
    const msg = state.messages[i];
    if (!msg?.blocks) continue;
    for (const block of msg.blocks) {
      if (block.type === "tool_call" && block.record?.diff?.patch) {
        const filePath = String(block.record.args?.file_path || block.record.args?.path || "").trim();
        const header = filePath ? `Diff (${filePath}):` : "Latest diff:";
        const patchSnippet = block.record.diff.patch.slice(0, 1200);
        diffLines.push(`${header}\n\`\`\`diff\n${patchSnippet}\n\`\`\``);
        break;
      }
    }
  }
  return diffLines.join("\n");
}

export function registerSideChatAutoSubmitPrompt(id: string, prompt: string): void {
  const trimmed = prompt.trim();
  if (!id || !trimmed) return;
  pendingAutoSubmits.set(id, { prompt: trimmed });
}

export function registerSideChatAutoSubmit(id: string, prompt = ""): void {
  if (!id) return;
  pendingAutoSubmits.set(id, { prompt: prompt.trim() });
}

export function hasPendingSideChatAutoSubmit(id: string): boolean {
  return Boolean(id && pendingAutoSubmits.has(id));
}

export function consumeSideChatAutoSubmit(id: string): { prompt: string } | null {
  const pending = pendingAutoSubmits.get(id);
  if (pending === undefined) return null;
  pendingAutoSubmits.delete(id);
  return pending;
}

export function consumeSideChatAutoSubmitPrompt(id: string): string | null {
  const pending = consumeSideChatAutoSubmit(id);
  return pending && pending.prompt ? pending.prompt : null;
}

export function clearSideChatAutoSubmitPrompt(id: string): void {
  pendingAutoSubmits.delete(id);
}

export function getSideChatQuotedMessage(id: string): ComposerQuote | undefined {
  return sideChatPendingQuotes.get(id);
}

export function setSideChatQuotedMessage(id: string, quote: ComposerQuote | null | undefined): void {
  if (!id) return;
  if (!quote) {
    sideChatPendingQuotes.delete(id);
    return;
  }
  sideChatPendingQuotes.set(id, { ...quote });
}

export function clearSideChatQuotedMessage(id: string, expected?: ComposerQuote): void {
  if (!id) return;
  if (expected && sideChatPendingQuotes.get(id) !== expected) return;
  sideChatPendingQuotes.delete(id);
}

export function getSideChatEffort(id: string): EffortLevel | undefined {
  return useSideChatMetaStore.getState().efforts[id];
}

/** Preserve the side owner's authoritative model projection independently of the main composer. */
export function setSideChatModelSelection(id: string, selection: LlmModelUpdatedEvent): void {
  useSideChatMetaStore.setState(state => {
    const effort = typeof selection.effective_reasoning_effort === "string"
      ? selection.effective_reasoning_effort.trim().toLowerCase() : "";
    const { [id]: _previousEffort, ...efforts } = state.efforts;
    return {
      // _llm_selection_payload sends an authoritative snapshot. Merging it
      // would retain the previous model/provider's capabilities on sparse
      // compatibility frames, including an effort the new model cleared.
      modelSelections: { ...state.modelSelections, [id]: selection },
      efforts: effort ? { ...efforts, [id]: effort as EffortLevel } : efforts,
    };
  });
}

export function clearSideChatEffort(id: string): void {
  useSideChatMetaStore.setState(state => {
    const { [id]: _effort, ...efforts } = state.efforts;
    const { [id]: _selection, ...modelSelections } = state.modelSelections;
    return { efforts, modelSelections };
  });
}

export function shouldConfirmSideChatClose(): boolean {
  try {
    return window.localStorage.getItem(SIDE_CHAT_SKIP_CLOSE_CONFIRM_KEY) !== "1";
  } catch {
    return true;
  }
}

export function setSkipSideChatCloseConfirm(skip: boolean): void {
  try {
    if (skip) {
      window.localStorage.setItem(SIDE_CHAT_SKIP_CLOSE_CONFIRM_KEY, "1");
    } else {
      window.localStorage.removeItem(SIDE_CHAT_SKIP_CLOSE_CONFIRM_KEY);
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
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
  createdOnServerScopes.set(id, archiveScope());
}

export function clearSideChatCreatedOnServer(id: string): void {
  createdOnServerScopes.delete(id);
}

export function isSideChatCreatedOnServer(id: string): boolean {
  return createdOnServerScopes.get(id) === archiveScope();
}

export function isSideChatClosing(id: string): boolean {
  return closingIds.has(id);
}

export function isAnySideChatClosing(): boolean {
  return closingIds.size > 0;
}

export function sideChatMatchesOwner(
  thread: Pick<SideChatThread, "workspaceRoot" | "parentConversationId" | "quickChatDock"> | undefined,
  workspaceRoot: string,
  parentConversationId?: string | null,
): boolean {
  if (!thread) return false;
  if (thread.quickChatDock) return workspaceRootsEqual(thread.quickChatDock.workspaceRoot, workspaceRoot)
    && thread.quickChatDock.conversationId === (parentConversationId ?? null);
  return workspaceRootsEqual(thread.workspaceRoot, workspaceRoot)
    && (thread.parentConversationId === parentConversationId
      || (parentConversationId ?? undefined) === undefined && thread.parentConversationId == null
      || thread.parentConversationId == null);
}

export function listOwnedSideChatThreads(
  state: Pick<AppStore, "sideChats">,
  workspaceRoot: string,
  parentConversationId?: string | null,
): SideChatThread[] {
  return Object.values(state.sideChats).filter(
    (thread) => sideChatMatchesOwner(thread, workspaceRoot, parentConversationId),
  );
}

export function listOpenSideChatThreads(
  state: Pick<AppStore, "sideChats">,
  workspaceRoot: string,
  parentConversationId?: string | null,
): SideChatThread[] {
  return listOwnedSideChatThreads(state, workspaceRoot, parentConversationId)
    .filter(thread => !thread.tabClosed && !thread.archived);
}

export function sideChatIsEphemeral(id: string, state: AppStore = useAppStore.getState()): boolean {
  const record = state.conversations.find(item => item.id === id);
  const thread = state.sideChats[id];
  return (thread?.ephemeral ?? record?.ephemeral) === true;
}

type SideChatTabs = Pick<AppStore, "sideChats" | "activeSideChatId" | "sideChatOpen">;
type SideChatTabOwner = SideChatTabs & Pick<AppStore, "workingDirectory" | "conversationId">;

export function resetSideChatDirectoryRevisions(sideChats: AppStore["sideChats"]): AppStore["sideChats"] {
  return Object.fromEntries(Object.entries(sideChats).map(([id, thread]) =>
    [id, thread.revision === undefined ? thread : { ...thread, revision: undefined }]));
}

function closeSideChatTab(state: SideChatTabOwner, id: string): SideChatTabs {
  const thread = state.sideChats[id];
  if (!thread || thread.tabClosed) return state;
  const siblings = listOpenSideChatThreads(state, thread.workspaceRoot ?? state.workingDirectory, thread.parentConversationId);
  const remaining = siblings.filter(item => item.id !== id);
  const index = Math.max(siblings.findIndex(item => item.id === id), 0);
  const fallback = remaining[Math.min(index, remaining.length - 1)]?.id ?? null;
  const isCurrentOwner = sideChatMatchesOwner(thread, state.workingDirectory, state.conversationId);
  return {
    sideChats: { ...state.sideChats, [id]: { ...thread, tabClosed: true } },
    activeSideChatId: id === state.activeSideChatId ? (isCurrentOwner ? fallback : null) : state.activeSideChatId,
    sideChatOpen: isCurrentOwner && !fallback ? false : state.sideChatOpen,
  };
}

export function clearSideChatTabRequests(id: string): void {
  clearSideChatComposerFocus(id);
  clearSideChatAutoSubmitPrompt(id);
}

export function hideSideChatTab(id: string): void {
  clearSideChatTabRequests(id);
  useAppStore.setState(state => closeSideChatTab(state, id));
}

/** Project durable directory fields without replacing the renderer's composer. */
type SideChatDirectoryRow = Pick<ConversationMeta, "id" | "archived" | "ephemeral" | "revision">;
export function projectSideChatDirectory(state: SideChatTabOwner, rows: readonly SideChatDirectoryRow[],
  removedIds: ReadonlySet<string> = new Set(), resetRevisions = false): SideChatTabs {
  let tabs: SideChatTabs = { sideChats: resetRevisions ? resetSideChatDirectoryRevisions(state.sideChats) : state.sideChats,
    activeSideChatId: state.activeSideChatId, sideChatOpen: state.sideChatOpen };
  const owner = { workingDirectory: state.workingDirectory, conversationId: state.conversationId };
  for (const id of removedIds) {
    if (tabs.sideChats[id]) {
      tabs = closeSideChatTab({ ...tabs, ...owner }, id);
      const { [id]: _removed, ...sideChats } = tabs.sideChats;
      tabs = { ...tabs, sideChats };
    }
    if (tabs.activeSideChatId === id) tabs = { ...tabs, activeSideChatId: null, sideChatOpen: false };
  }
  for (const row of rows) {
    const thread = tabs.sideChats[row.id];
    if (!thread || incomingConversationMetaIsStale(row, thread)) continue;
    const archived = row.archived ?? thread.archived;
    const ephemeral = row.ephemeral ?? thread.ephemeral;
    if (archived && !thread.tabClosed) tabs = closeSideChatTab({ ...tabs, ...owner }, row.id);
    if (archived !== thread.archived || ephemeral !== thread.ephemeral || row.revision !== thread.revision) {
      tabs = { ...tabs, sideChats: { ...tabs.sideChats, [row.id]: {
        ...tabs.sideChats[row.id], archived, ephemeral, revision: row.revision,
      } } };
    }
  }
  return { sideChats: tabs.sideChats, activeSideChatId: tabs.activeSideChatId, sideChatOpen: tabs.sideChatOpen };
}

export function releaseRemovedSideChatResources(id: string): void {
  const state = useAppStore.getState();
  for (const attachment of state.sideChats[id]?.attachments ?? []) {
    cancelComposerUpload(attachment.id);
    if (attachment.dataUrl?.startsWith("blob:")) URL.revokeObjectURL?.(attachment.dataUrl);
  }
  clearSideChatCreatedOnServer(id);
  releasePreviewScope(id);
  if (state.previewOwnerConversationId === id) state.restorePreviewState(state.conversationId || undefined);
  clearSideChatTabRequests(id);
  clearSideChatQuotedMessage(id);
  clearSideChatEffort(id);
  markSideChatRead(id);
  clearSideChatExpired(id);
}

export async function waitForSideChatCreation(id: string): Promise<void> {
  try {
    await createPromises.get(id);
  } catch {
    // An unsuccessful create cannot authorize later destructive cleanup.
  }
}

export function findOwnedSideChatId(
  state: Pick<AppStore, "activeSideChatId" | "sideChats">,
  workspaceRoot: string,
  parentConversationId?: string | null,
): string | undefined {
  const selected = state.activeSideChatId ? state.sideChats[state.activeSideChatId] : undefined;
  if (selected && !selected.tabClosed && !selected.archived && sideChatMatchesOwner(selected, workspaceRoot, parentConversationId)) {
    return selected.id;
  }
  return listOpenSideChatThreads(state, workspaceRoot, parentConversationId)[0]?.id;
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

export function sideChatHasActiveTurn(id: string, state: AppStore = useAppStore.getState()): boolean {
  const thread = state.sideChats[id];
  if (!thread) return false;
  return Boolean(
    thread.isStreaming
    || hasPendingPromptsForSideChat(state, id)
    || hasQueuedSideChatMessages(thread),
  );
}

export function sideChatNeedsCloseConfirmation(id: string, state: AppStore = useAppStore.getState()): boolean {
  const thread = state.sideChats[id];
  if (!thread) return false;
  return Boolean(
    thread.isStreaming
    || thread.messages.length > 0
    || thread.hasHistory
    || hasPendingPromptsForSideChat(state, id)
    || hasQueuedSideChatMessages(thread),
  );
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
  if (sideChatNeedsCloseConfirmation(id, state)) return false;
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

export async function discardSideChatThread(id: string, options?: { keepDraft?: boolean; blankOnly?: boolean; closingTab?: boolean }): Promise<boolean> {
  if (closingIds.has(id)) return false;
  const initialState = useAppStore.getState();
  const initialThread = initialState.sideChats[id];
  const scope = archiveScope();

  closingIds.add(id);
  try {
    if (createPromises.has(id)) await waitForSideChatCreation(id);
    const latest = useAppStore.getState();
    const thread = latest.sideChats[id];
    const persistedConv = latest.conversations.find((item) => item.id === id);
    if (archiveScope() !== scope || (initialThread && !thread && !persistedConv)) return false;
    const temporary = sideChatIsEphemeral(id, latest);
    const retainable = sideChatHasRetainableState(thread, hasPendingPromptsForSideChat(latest, id));
    if (options?.blankOnly && (retainable || pendingAutoSubmits.has(id))) return false;
    if ((options?.keepDraft && retainable) || (!temporary && (thread?.ephemeral === false || persistedConv
      || isSideChatCreatedOnServer(id) || retainable))) {
      hideSideChatTab(id);
      return true;
    }
    const ownerWorkspaceRoot = thread?.workspaceRoot ?? persistedConv?.worktreePath ?? persistedConv?.workspaceRoot ?? latest.workingDirectory;
    const ownerParentConversationId = thread?.parentConversationId ?? persistedConv?.attachedToThreadId ?? persistedConv?.parentConversationId;
    const ownedBeforeRemove = listOpenSideChatThreads(latest, ownerWorkspaceRoot, ownerParentConversationId);
    const removedIndex = ownedBeforeRemove.findIndex((item) => item.id === id);
    const hasPendingPrompts = hasPendingPromptsForSideChat(latest, id);
    const hasQueued = hasQueuedSideChatMessages(thread);
    const hasActiveOrSent = Boolean(
      thread && (thread.isStreaming || thread.messages.length > 0 || thread.hasHistory || hasPendingPrompts || hasQueued),
    );

    if (temporary && (thread?.isStreaming || hasPendingPrompts || hasQueued)) {
      sendClientCommand(buildInterruptCommand(useAppStore.getState(), id), { silent: true });
    }

    if (temporary && (isSideChatCreatedOnServer(id) || hasActiveOrSent || Boolean(persistedConv))) {
      const deleted = await sendConversationDeleteCommand({
        type: "conversation.delete",
        conversation_id: id,
      });
      if (!deleted || archiveScope() !== scope) return false;
    }

    releaseRemovedSideChatResources(id);
    clearSideChatLocalPrompts(id);
    if (options?.closingTab) hideSideChatTab(id);
    useAppStore.getState().removeSideChat(id);
    if (persistedConv) {
      useAppStore.setState((state) => ({
        conversations: state.conversations.filter((item) => item.id !== id),
      }));
    }
    const afterRemove = useAppStore.getState();
    if (afterRemove.activeSideChatId === id) {
      const remainingOwned = listOpenSideChatThreads(afterRemove, ownerWorkspaceRoot, ownerParentConversationId);
      const fallback = remainingOwned.length > 0
        ? remainingOwned[Math.min(Math.max(removedIndex, 0), remainingOwned.length - 1)].id
        : null;
      useAppStore.setState({ activeSideChatId: fallback });
    }
    return true;
  } finally {
    closingIds.delete(id);
  }
}

function cloneSideChatContextRef(ref: MessageContextRef): MessageContextRef {
  if (ref.kind === "diff_comment") {
    return { ...ref, comment: cloneDiffComment(ref.comment) };
  }
  if (ref.kind === "file" && ref.range) {
    return { ...ref, range: { ...ref.range } };
  }
  return { ...ref };
}

/** Open a new child and retire blank tabs without deleting durable records. */
export function openNewSideChat(owner: {
  conversationId: string;
  workspaceRoot: string;
  permissionMode: PermissionMode;
  initialPrompt?: string;
  initialAttachments?: ComposerAttachment[];
  initialContextRefs?: MessageContextRef[];
  initialQuotedMessage?: ComposerQuote | null;
  autoSubmit?: boolean;
}) {
  const state = useAppStore.getState();
  const emptyShellIds = listOpenSideChatThreads(state, owner.workspaceRoot, owner.conversationId || undefined)
    .filter((thread) =>
      !closingIds.has(thread.id)
      && !pendingAutoSubmits.has(thread.id)
      && !sideChatHasRetainableState(thread, hasPendingPromptsForSideChat(state, thread.id)),
    )
    .map((thread) => thread.id);
  const id = newSideChatId();
  requestSideChatComposerFocus(id);
  state.ensureSideChat(id, {
    workspaceRoot: owner.workspaceRoot,
    permissionMode: owner.permissionMode,
    ...(owner.conversationId ? { parentConversationId: owner.conversationId } : {}),
  });
  if (owner.conversationId) {
    copyThreadReferences(owner.conversationId, id, id);
    setSideChatParentBoundary(id, owner.conversationId, currentSettingsHost().id || "local");
  }
  const initialPrompt = owner.initialPrompt?.trim() || "";
  const initialContextRefs = owner.initialContextRefs?.length
    ? owner.initialContextRefs.map(cloneSideChatContextRef)
    : undefined;
  const hasAttachments = Boolean(owner.initialAttachments && owner.initialAttachments.length > 0);
  const hasContextRefs = Boolean(initialContextRefs && initialContextRefs.length > 0);
  if (hasAttachments || hasContextRefs) {
    useAppStore.setState((current) => {
      const side = current.sideChats[id];
      if (!side) return current;
      return {
        sideChats: {
          ...current.sideChats,
          [id]: {
            ...side,
            ...(hasAttachments ? { attachments: owner.initialAttachments! } : {}),
            ...(hasContextRefs ? { contextRefs: initialContextRefs! } : {}),
          },
        },
      };
    });
  }
  if (owner.initialQuotedMessage) {
    setSideChatQuotedMessage(id, owner.initialQuotedMessage);
  }
  if (initialPrompt) {
    state.setSideChatDraft(id, initialPrompt);
    if (owner.autoSubmit !== false) {
      registerSideChatAutoSubmit(id, initialPrompt);
    }
  } else if (owner.autoSubmit && (hasAttachments || hasContextRefs || Boolean(owner.initialQuotedMessage))) {
    registerSideChatAutoSubmit(id, "");
  }
  useAppStore.setState({ activeSideChatId: id });
  state.setRightStackTab("sidechat");
  for (const emptyId of emptyShellIds) {
    void discardSideChatThread(emptyId, { blankOnly: true });
  }
  return id;
}

/** Reuse an idle owned side chat (unless forceNew is requested) when sending selected text or queued follow-ups to side chat. */
export function openOrReuseSideChatWithPrompt(owner: {
  conversationId: string;
  workspaceRoot: string;
  permissionMode: PermissionMode;
  prompt: string;
  autoSubmit?: boolean;
  forceNew?: boolean;
}): string {
  const state = useAppStore.getState();
  const prompt = owner.prompt.trim();
  if (!owner.forceNew) {
    const reusable = listOpenSideChatThreads(state, owner.workspaceRoot, owner.conversationId || undefined)
      .find((thread) =>
        !closingIds.has(thread.id)
        && !thread.isStreaming
        && !thread.draft.trim()
        && !hasPendingPromptsForSideChat(state, thread.id)
        && !useSideChatMetaStore.getState().expiredIds[thread.id],
      );
    if (reusable) {
      markSideChatRead(reusable.id);
      if (prompt) {
        state.setSideChatDraft(reusable.id, prompt);
        if (owner.autoSubmit) registerSideChatAutoSubmitPrompt(reusable.id, prompt);
      }
      requestSideChatComposerFocus(reusable.id);
      useAppStore.setState({ activeSideChatId: reusable.id });
      state.setRightStackTab("sidechat");
      return reusable.id;
    }
  }
  const id = openNewSideChat({
    conversationId: owner.conversationId,
    workspaceRoot: owner.workspaceRoot,
    permissionMode: owner.permissionMode,
    ...(owner.autoSubmit && prompt ? { initialPrompt: prompt } : {}),
  });
  if (!owner.autoSubmit && prompt) {
    useAppStore.getState().setSideChatDraft(id, prompt);
  }
  return id;
}
