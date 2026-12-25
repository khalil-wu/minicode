import { useAppStore } from "../stores";
import { composerDraftOf, emptyComposerDraft, type ComposerDraft, type QueuedMessageEdit } from "../stores/composer-drafts";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import { uniqueMessageId } from "../stores/shared-helpers";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { captureSteerTurnId } from "../lib/steer-command";
import type { UserMessageQueueAddCommand } from "../protocol/conversation-types";
import type { ChatMessage, ComposerAttachment } from "../stores/types";
import type { SendChatMessageOptions } from "../chat/sendChatMessage";
import { userMessageAttachmentsForTransport as transportAttachments } from "../chat/userMessageInput";
import { pushToast } from "../overlays/ToastContainer";
import { getDiffCommentScope, readComposerDiffCommentState, setComposerDiffComments, subscribeDiffComments } from "../lib/diff-comment-storage";
import { recordQueuedMessageUndo } from "./queued-message-undo";
import { deleteDraftUploadedAttachment } from "./uploads";
import { currentSettingsHost } from "../protocol/settings-host";
import { saveLocalUserMessageFormat } from "../chat/localUserMessageFormats";
import { restoreComposerDocument, richDocumentState } from "./rich-composer-document";

// The captured original stays stable while uploads replace the mutable backup.
const editUndoActions = new WeakMap<ChatMessage, ReturnType<typeof recordQueuedMessageUndo>>();
const pendingCancelEdits = new WeakSet<ChatMessage>();
const cancelModifiedOwners = new WeakSet<ChatMessage>();

const shallowEqualRecord = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const leftKeys = Object.keys(left as Record<string, unknown>);
  const rightKeys = Object.keys(right as Record<string, unknown>);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) =>
    Object.prototype.hasOwnProperty.call(right, key)
    && Object.is((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
  );
};

const shallowEqualList = <T,>(left: readonly T[], right: readonly T[]): boolean => (
  left === right || (left.length === right.length && left.every((item, index) => shallowEqualRecord(item, right[index])))
);

const hasOwnerDraftChanged = (before: ComposerDraft, after: ComposerDraft) => (
  after.draft !== before.draft
  || after.richDraft !== before.richDraft
  || !shallowEqualList(before.attachments, after.attachments)
  || !shallowEqualList(before.selectedMentions, after.selectedMentions)
  || !shallowEqualList(before.selectedSkills, after.selectedSkills)
  || !shallowEqualRecord(before.quotedMessage, after.quotedMessage)
  || after.goalMode !== before.goalMode
  || after.retainedInputEdit !== before.retainedInputEdit
  || after.queuedEdit?.original !== before.queuedEdit?.original
  || after.agentMode !== before.agentMode
  || !shallowEqualList(before.allowedRemoteImageDomains, after.allowedRemoteImageDomains)
);

const isOwnerDraftEmpty = (draft: ComposerDraft, edit: QueuedMessageEdit) => (
  !draft.goalMode && !draft.draft && !draft.attachments.length && !draft.quotedMessage
  && !draft.selectedMentions.length && !draft.selectedSkills.length
  && !readComposerDiffCommentState(commentScope(edit)).comments.length
);

const ownerDraft = (ownerId: string): ComposerDraft => {
  const state = useAppStore.getState();
  const sideChat = state.sideChats[ownerId];
  if (sideChat) {
    const cached = state.conversationWorkbenchStates[ownerId];
    return {
      ...emptyComposerDraft(),
      ...cached,
      draft: sideChat.draft || "",
      richDraft: sideChat.richDraft,
      attachments: sideChat.attachments ?? [],
    };
  }
  return state.conversationId === ownerId ? composerDraftOf(state)
    : state.conversationWorkbenchStates[ownerId] ?? emptyComposerDraft();
};

const writeOwnerDraft = (ownerId: string, draft: ComposerDraft) => useAppStore.setState(state => {
  const existingSide = state.sideChats[ownerId];
  if (existingSide) {
    return {
      sideChats: {
        ...state.sideChats,
        [ownerId]: {
          ...existingSide,
          draft: draft.draft,
          richDraft: draft.richDraft,
          attachments: draft.attachments,
        },
      },
      conversationWorkbenchStates: {
        ...state.conversationWorkbenchStates,
        [ownerId]: {
          ...emptyConversationWorkbenchState(),
          ...state.conversationWorkbenchStates[ownerId],
          ...draft,
          richDraft: draft.richDraft,
          queuedEdit: draft.queuedEdit,
          retainedInputEdit: draft.retainedInputEdit,
        },
      },
    };
  }
  return {
    ...(state.conversationId === ownerId ? { ...draft, richDraft: draft.richDraft, queuedEdit: draft.queuedEdit, retainedInputEdit: draft.retainedInputEdit } : {}),
    conversationWorkbenchStates: { ...state.conversationWorkbenchStates,
      [ownerId]: { ...emptyConversationWorkbenchState(), ...state.conversationWorkbenchStates[ownerId],
        ...draft, richDraft: draft.richDraft, queuedEdit: draft.queuedEdit, retainedInputEdit: draft.retainedInputEdit } },
  };
});

const commentScope = (edit: QueuedMessageEdit) => getDiffCommentScope(edit.ownerId, edit.workspaceRoot);
const restoreBackup = (edit: QueuedMessageEdit) => {
  writeOwnerDraft(edit.ownerId, edit.backup);
  setComposerDiffComments(commentScope(edit), edit.backupDiffComments);
};

const restoredAttachments = (message: ChatMessage, ownerId: string, workspaceRoot: string): ComposerAttachment[] =>
  (message.attachmentRefs ?? []).map((ref, index) => ({ id: `queued-edit-${message.id}-${index}`,
    name: ref.name, type: ref.mediaType, size: ref.sizeBytes ?? 0, status: "ready", conversationId: ownerId,
    workspaceRoot, artifactId: ref.artifactId, docId: ref.docId, dataUrl: ref.dataUrl,
    attachment: transportAttachments(message)[index], inputSource: ref.inputSource, sourceCharCount: ref.sourceCharCount,
  }));

const addMessage = async (ownerId: string, message: ChatMessage) => {
  const command: UserMessageQueueAddCommand = { type: "user_message.queue.add", conversation_id: ownerId,
    message_id: message.queueMessageId!, user_message_id: message.id, content: message.backendContent ?? message.content,
    display_content: message.content, attachments: transportAttachments(message), context_refs: message.contextRefs ?? [],
    quoted_message: message.quotedMessage ?? null, ...(message.codeReview ? { code_review: message.codeReview } : {}) };
  const result = await sendClientCommandAwaitResult(command, command.type, { silent: true });
  if (!commandResultSucceeded(result) || result.data?.queued !== true) throw new Error(result.message);
};

const ownerMessages = (ownerId: string): ChatMessage[] => {
  const state = useAppStore.getState();
  return state.sideChats[ownerId]?.messages ?? state.getVisibleMessages(ownerId);
};

const restorePosition = async (edit: QueuedMessageEdit, messageId: string) => {
  const ids = ownerMessages(edit.ownerId)
    .filter(message => message.role === "user" && message.queueState === "queued")
    .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
    .map(message => message.queueMessageId!).filter(id => id !== messageId);
  const next = edit.nextMessageId ? ids.indexOf(edit.nextMessageId) : -1;
  const previous = edit.previousMessageId ? ids.indexOf(edit.previousMessageId) : -1;
  ids.splice(next >= 0 ? next : previous >= 0 ? previous + 1 : Math.min((edit.original.queuePosition ?? 1) - 1, ids.length), 0, messageId);
  const result = await sendClientCommandAwaitResult({ type: "user_message.queue.reorder", conversation_id: edit.ownerId,
    message_ids: ids }, "user_message.queue.reorder", { silent: true });
  if (!commandResultSucceeded(result)) throw new Error(result.message);
};

const removeQueuedMessage = async (ownerId: string, message: ChatMessage) => {
  const result = await sendClientCommandAwaitResult({ type: "user_message.queue.cancel", conversation_id: ownerId,
    message_id: message.queueMessageId!, user_message_id: message.id }, "user_message.queue.cancel", { silent: true });
  if (!commandResultSucceeded(result) || result.data?.cancelled !== true) throw new Error(result.message || "Queued message is no longer available");
};

const restoreQueuedMessage = async (edit: QueuedMessageEdit) => {
  await addMessage(edit.ownerId, edit.original);
  try { await restorePosition(edit, edit.original.queueMessageId!); }
  catch (error) { pushToast(error instanceof Error ? error.message : String(error), "error"); }
};

export const deleteQueuedMessage = async (
  ownerId: string,
  message: ChatMessage,
  options?: { preserveAttachments?: boolean },
): Promise<boolean> => {
  const state = useAppStore.getState();
  const messages = ownerMessages(ownerId).filter(item => item.role === "user" && item.queueState === "queued")
    .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
  const index = messages.findIndex(item => item.id === message.id);
  const draft = ownerDraft(ownerId);
  const edit: QueuedMessageEdit = { ownerId, workspaceRoot: ownerId === state.conversationId ? state.workingDirectory
    : state.sideChats[ownerId]?.workspaceRoot ?? state.conversations.find(item => item.id === ownerId)?.workspaceRoot ?? "", original: message,
    backup: draft, backupDiffComments: [], previousMessageId: messages[index - 1]?.queueMessageId,
    nextMessageId: messages[index + 1]?.queueMessageId };
  try {
    await removeQueuedMessage(ownerId, message);
    let restoredByUndo = false;
    recordQueuedMessageUndo({
      ownerId,
      expiresAfterMs: 60_000,
      undo: async () => {
        restoredByUndo = true;
        await restoreQueuedMessage(edit);
      },
      redo: async () => {
        restoredByUndo = false;
        await removeQueuedMessage(ownerId, message);
      },
      onFinalize: () => {
        if (restoredByUndo || options?.preserveAttachments) return;
        for (const ref of message.attachmentRefs ?? []) {
          if (ref.artifactId) {
            deleteDraftUploadedAttachment({
              artifactId: ref.artifactId,
              conversationId: ownerId,
              workspaceRoot: edit.workspaceRoot,
            });
          }
        }
      },
    });
    return true;
  } catch (error) {
    pushToast(error instanceof Error ? error.message : String(error), "error");
    return false;
  }
};

export const beginQueuedMessageEdit = async (ownerId: string, message: ChatMessage) => {
  const state = useAppStore.getState();
  const sideChat = state.sideChats[ownerId];
  const isSideChatOwner = Boolean(sideChat);
  if ((!isSideChatOwner && state.conversationId !== ownerId) || !message.queueMessageId) return;
  const workspaceRoot = (isSideChatOwner ? sideChat!.workspaceRoot : state.workingDirectory) || "";
  const backup = isSideChatOwner ? ownerDraft(ownerId) : composerDraftOf(state);
  const sourceMessages = isSideChatOwner ? sideChat!.messages : state.messages;
  const ordered = sourceMessages.filter(item => item.role === "user" && item.queueState === "queued")
    .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
  const index = ordered.findIndex(item => item.id === message.id);
  const edit: QueuedMessageEdit = { ownerId, workspaceRoot, original: { ...message }, backup,
    previousMessageId: ordered[index - 1]?.queueMessageId, nextMessageId: ordered[index + 1]?.queueMessageId,
    backupDiffComments: readComposerDiffCommentState(getDiffCommentScope(ownerId, workspaceRoot)).comments };
  let changed = false;
  const unsubscribe = useAppStore.subscribe((current, previous) => {
    if (isSideChatOwner) {
      const nextSide = current.sideChats[ownerId];
      const prevSide = previous.sideChats[ownerId];
      if (!nextSide || nextSide.draft !== prevSide?.draft || nextSide.richDraft !== prevSide?.richDraft
        || nextSide.attachments !== prevSide?.attachments
        || current.conversationWorkbenchStates[ownerId]?.queuedEdit !== previous.conversationWorkbenchStates[ownerId]?.queuedEdit) {
        changed = true;
      }
      return;
    }
    if (current.conversationId !== previous.conversationId || current.pendingConversationSwitchId !== previous.pendingConversationSwitchId
      || current.draft !== previous.draft || current.richDraft !== previous.richDraft || current.attachments !== previous.attachments
      || current.selectedMentions !== previous.selectedMentions || current.selectedSkills !== previous.selectedSkills
      || current.quotedMessage !== previous.quotedMessage || current.goalMode !== previous.goalMode
      || current.retainedInputEdit !== previous.retainedInputEdit || current.queuedEdit !== previous.queuedEdit
      || current.agentMode !== previous.agentMode || current.allowedRemoteImageDomains !== previous.allowedRemoteImageDomains) changed = true;
  });
  const unsubscribeComments = subscribeDiffComments(() => { changed = true; });
  try {
    await removeQueuedMessage(ownerId, message);
    if (changed) { await addMessage(ownerId, message); await restorePosition(edit, message.queueMessageId); return; }
    const refs = message.contextRefs ?? [];
    // i5AJ restores through setPromptText in the current composer mode. Seed
    // the document as well as its text, including when the text is unchanged.
    const plainTextMode = useAppStore.getState().composerPlainTextMode;
    const richDraft = richDocumentState(restoreComposerDocument(message.content, undefined, plainTextMode), plainTextMode);
    setComposerDiffComments(commentScope(edit), refs.flatMap(ref => ref.kind === "diff_comment" ? [ref.comment] : []));
    writeOwnerDraft(ownerId, { ...emptyComposerDraft(), agentMode: backup.agentMode, queuedEdit: edit,
      draft: richDraft.markdown, richDraft, attachments: restoredAttachments(message, ownerId, edit.workspaceRoot),
      quotedMessage: message.quotedMessage ?? null,
      selectedMentions: refs.filter(ref => ["file", "folder", "url", "plugin", "browser_annotation", "workbench"].includes(ref.kind)) as ComposerDraft["selectedMentions"],
      selectedSkills: refs.filter((ref): ref is ComposerDraft["selectedSkills"][number] => ref.kind === "skill"),
      allowedRemoteImageDomains: backup.allowedRemoteImageDomains });
    let editedDraft = ownerDraft(ownerId);
    let editedComments = readComposerDiffCommentState(commentScope(edit)).comments;
    let phase: "editing" | "undone" = "editing";
    let undoneFingerprint = "";
    const fingerprint = () => {
      const draft = ownerDraft(ownerId);
      return JSON.stringify([draft.draft, draft.attachments.map(attachment => attachment.id), draft.quotedMessage,
        draft.selectedMentions, draft.selectedSkills.map(skill => [skill.name, skill.path]), draft.goalMode,
        readComposerDiffCommentState(commentScope(edit)).comments]);
    };
    let unsubscribeEdit: (() => void) | undefined;
    let unsubscribeUndoComments: (() => void) | undefined;
    if (backup.queuedEdit) editUndoActions.get(backup.queuedEdit.original)?.invalidate();
    const action = recordQueuedMessageUndo({ ownerId, expiresAfterMs: 30 * 60_000,
      undo: async () => {
        editedDraft = ownerDraft(ownerId);
        editedComments = readComposerDiffCommentState(commentScope(edit)).comments;
        await restoreQueuedMessage(edit);
        const current = ownerDraft(ownerId);
        if (current.queuedEdit?.original === edit.original) {
          editedDraft = current;
          editedComments = readComposerDiffCommentState(commentScope(edit)).comments;
          restoreBackup(current.queuedEdit);
        }
        undoneFingerprint = fingerprint();
        phase = "undone";
      },
      redo: async () => {
        await removeQueuedMessage(ownerId, message);
        phase = "editing";
        writeOwnerDraft(ownerId, { ...editedDraft, queuedEdit: { ...editedDraft.queuedEdit!,
          backup: ownerDraft(ownerId), backupDiffComments: readComposerDiffCommentState(commentScope(edit)).comments } });
        setComposerDiffComments(commentScope(edit), editedComments);
      },
      onFinalize: () => { unsubscribeEdit?.(); unsubscribeUndoComments?.(); },
    });
    const invalidateBranch = () => { if (phase === "undone" && fingerprint() !== undoneFingerprint) action.invalidate(); };
    unsubscribeEdit = useAppStore.subscribe(invalidateBranch);
    unsubscribeUndoComments = subscribeDiffComments(invalidateBranch);
    editUndoActions.set(edit.original, action);
    window.dispatchEvent(new Event("composer:focus"));
  } catch (error) {
    pushToast(error instanceof Error ? error.message : String(error), "error");
  } finally { unsubscribe(); unsubscribeComments(); }
};

export const cancelQueuedMessageEdit = async (ownerIdOverride?: string) => {
  const state = useAppStore.getState();
  const edit = ownerIdOverride
    ? state.conversationWorkbenchStates[ownerIdOverride]?.queuedEdit
    : state.queuedEdit;
  const targetOwnerId = ownerIdOverride || state.conversationId;
  if (!edit || edit.completed || !targetOwnerId || pendingCancelEdits.has(edit.original)) return false;
  pendingCancelEdits.add(edit.original);
  const initialDraft = ownerDraft(edit.ownerId);
  const initialComments = readComposerDiffCommentState(commentScope(edit)).comments;
  let ownerChanged = cancelModifiedOwners.has(edit.original);
  const markOwnerChanged = () => {
    ownerChanged = true;
    cancelModifiedOwners.add(edit.original);
  };
  const unsubscribe = useAppStore.subscribe(() => {
    if (hasOwnerDraftChanged(initialDraft, ownerDraft(edit.ownerId))) markOwnerChanged();
  });
  const unsubscribeComments = subscribeDiffComments(() => {
    if (readComposerDiffCommentState(commentScope(edit)).comments !== initialComments) markOwnerChanged();
  });
  try {
    await restoreQueuedMessage(edit);
    cancelModifiedOwners.delete(edit.original);
    editUndoActions.get(edit.original)?.invalidate();
    const current = ownerDraft(edit.ownerId);
    if (current.queuedEdit?.original === edit.original) {
      if (!ownerChanged || isOwnerDraftEmpty(current, edit)) restoreBackup(current.queuedEdit);
      else writeOwnerDraft(edit.ownerId, { ...current, queuedEdit: { ...current.queuedEdit, completed: true } });
    }
    return true;
  } catch (error) {
    pushToast(error instanceof Error ? error.message : String(error), "error");
    return false;
  } finally {
    pendingCancelEdits.delete(edit.original);
    unsubscribe();
    unsubscribeComments();
  }
};

export const submitQueuedMessageEdit = async (options: SendChatMessageOptions): Promise<boolean> => {
  const edit = options.queuedEdit!;
  const messageId = uniqueMessageId("a");
  const userMessageId = options.userMessageId ?? uniqueMessageId("u");
  if (options.userMessageFormat != null) {
    await saveLocalUserMessageFormat(currentSettingsHost().id, userMessageId, options.userMessageFormat);
    options.signal?.throwIfAborted();
    if (options.active?.() === false) return false;
  }
  try {
    const result = await sendClientCommandAwaitResult({ type: "user_message.queue.add", conversation_id: edit.ownerId,
      message_id: messageId, user_message_id: userMessageId, content: options.backendContent ?? options.displayContent ?? "",
      display_content: options.displayContent, attachments: options.attachments ?? [], context_refs: options.contextRefs ?? [],
      quoted_message: options.quotedMessage ?? null,
      ...((options.codeReview ?? edit.original.codeReview) ? { code_review: options.codeReview ?? edit.original.codeReview } : {}) },
    "user_message.queue.add", { silent: true });
    if (!commandResultSucceeded(result) || result.data?.queued !== true) throw new Error(result.message);
    const retainedArtifactIds = new Set(
      (options.attachments ?? [])
        .map((item) => String((item as Record<string, unknown>)?.artifact_id ?? (item as Record<string, unknown>)?.artifactId ?? "").trim())
        .filter(Boolean),
    );
    for (const ref of edit.original.attachmentRefs ?? []) {
      if (ref.artifactId && !retainedArtifactIds.has(ref.artifactId)) {
        deleteDraftUploadedAttachment({
          artifactId: ref.artifactId,
          conversationId: edit.ownerId,
          workspaceRoot: edit.workspaceRoot,
        });
      }
    }
    cancelModifiedOwners.delete(edit.original);
    editUndoActions.get(edit.original)?.invalidate();
    options.onAdmission?.(result);
    options.onModelAccepted?.();
    options.onReceived?.();
    const current = ownerDraft(edit.ownerId);
    if (current.queuedEdit?.original === edit.original) {
      // A newer draft typed during acceptance stays visible. Its predecessor
      // remains durable and returns when that newer draft has been consumed.
      const empty = !current.goalMode && !current.draft && !current.attachments.length && !current.quotedMessage
        && !current.selectedMentions.length && !current.selectedSkills.length && !readComposerDiffCommentState(commentScope(edit)).comments.length;
      if (empty) restoreBackup(current.queuedEdit);
      else writeOwnerDraft(edit.ownerId, { ...current, queuedEdit: { ...current.queuedEdit, completed: true } });
    }
    try { await restorePosition(edit, messageId); }
    catch (error) { pushToast(error instanceof Error ? error.message : String(error), "error"); }
    // The task may have finished while the message was being edited. Re-queuing
    // into an idle conversation must start the queue exactly like Send does; a
    // running turn drains it by itself.
    if (captureSteerTurnId(useAppStore.getState(), edit.ownerId) === undefined) {
      sendClientCommand({ type: "user_message.queue.start", conversation_id: edit.ownerId, message_id: messageId, user_message_id: userMessageId });
    }
    return true;
  } catch (error) {
    pushToast(error instanceof Error ? error.message : String(error), "error");
    return false;
  }
};

export const installQueuedEditRecovery = () => {
  const restore = () => {
    const state = useAppStore.getState();
    const edit = state.queuedEdit;
    if (edit?.completed && !state.goalMode && !state.draft && !state.attachments.length && !state.quotedMessage
      && !state.selectedMentions.length && !state.selectedSkills.length && !readComposerDiffCommentState(commentScope(edit)).comments.length) restoreBackup(edit);
  };
  restore();
  const observe = () => queueMicrotask(restore);
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.queuedEdit?.completed && (state.queuedEdit !== previous.queuedEdit || state.draft !== previous.draft
      || state.attachments !== previous.attachments || state.quotedMessage !== previous.quotedMessage
      || state.selectedMentions !== previous.selectedMentions || state.selectedSkills !== previous.selectedSkills
      || state.goalMode !== previous.goalMode)) observe();
  });
  const unsubscribeComments = subscribeDiffComments(() => { if (useAppStore.getState().queuedEdit?.completed) observe(); });
  return () => { unsubscribe(); unsubscribeComments(); };
};
