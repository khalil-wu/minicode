import { useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import type { ChatMessage, ComposerAttachment, MessageAttachmentRef, MessageContextRef } from "../stores/types";
import { getWebSocket } from "../hooks/useWebSocket";
import { composerReferenceKey, composerReferenceMarkdown, type InlineComposerReference } from "../composer/composer-references";
import { buildContextNativeAttachments, buildContextPayload } from "../composer/context-payload";
import { inlineComposerReferences, type RichComposerDocument } from "../composer/rich-composer-document";
import { composerAttachmentToTransportAndRef } from "../composer/uploads";
import { getChatSendBlockReason, sendChatMessage } from "./send-chat-message";
import { replaceAuthoredUserMessage, userMessageAttachmentsForTransport } from "./user-message-input";
import type { LocalUserMessageFormat } from "./local-user-message-formats";
import { isPlanImplementationMessage } from "./PlanImplementationPrompt";
import { userMessageRows } from "./user-message-rows";

const pendingUserMessageEdits = new Map<string, Promise<boolean>>();
const pendingEditListeners = new Set<() => void>();

function editSubmissionKey(conversationId: string, messageId: string): string {
  return `${conversationId}\0${messageId}`;
}

function notifyPendingEdits(): void {
  for (const listener of pendingEditListeners) listener();
}

export function isUserMessageEditPending(conversationId: string, messageId: string): boolean {
  return Boolean(conversationId && messageId) && pendingUserMessageEdits.has(editSubmissionKey(conversationId, messageId));
}

export function subscribePendingUserMessageEdits(listener: () => void): () => void {
  pendingEditListeners.add(listener);
  return () => { pendingEditListeners.delete(listener); };
}

export function useUserMessageEditPending(conversationId: string, messageId: string): boolean {
  return useSyncExternalStore(
    subscribePendingUserMessageEdits,
    () => isUserMessageEditPending(conversationId, messageId),
    () => false,
  );
}

export function resetPendingUserMessageEditsForTests(): void {
  pendingUserMessageEdits.clear();
  notifyPendingEdits();
}

// Thinking can start without changing the prompt rows. Only share the turn
// status for this exact immutable message snapshot and requested turn.
const editTurnStatus = new WeakMap<ChatMessage[], { turnId: string; streaming: boolean }>();

export function editableUserMessage(
  state: ReturnType<typeof useAppStore.getState>, conversationId: string, messageId: string, turnId?: string,
): ChatMessage | undefined {
  if (!conversationId || !turnId || !state.composerDraftsReady) return;
  const streaming = conversationId === state.conversationId ? state.isStreaming
    : state.sideChats[conversationId]?.isStreaming ?? state.conversationStreaming[conversationId];
  if (streaming) return;
  const messages = state.getVisibleMessages(conversationId);
  const latest = userMessageRows(messages).prompts.at(-1);
  if (!latest || latest.id !== messageId || latest.deliveryStatus === "sending"
    || latest.messageSource?.kind === "codex_delegation" || latest.messageSource?.kind === "scheduled_task"
    || isPlanImplementationMessage(latest.content)) return;
  let status = editTurnStatus.get(messages);
  if (status?.turnId !== turnId) {
    status = { turnId, streaming: messages.some(message => message.turnId === turnId && (message.isStreaming || message.isThinkingStreaming)) };
    editTurnStatus.set(messages, status);
  }
  return status.streaming ? undefined : latest;
}

const isInlineContextRef = (reference: MessageContextRef): reference is InlineComposerReference =>
  reference.kind !== "diff_comment" && reference.kind !== "browser_annotation";

function resolveEditedContextRefs(
  original: ChatMessage,
  document?: RichComposerDocument,
): { mergedContextRefs: MessageContextRef[] | undefined; addedRefs: InlineComposerReference[] } {
  const originalRefs = original.contextRefs ?? [];
  const docRefs = document ? inlineComposerReferences(document) : [];
  if (!document) {
    return { mergedContextRefs: original.contextRefs, addedRefs: [] };
  }

  const docKeys = new Set(docRefs.map(composerReferenceKey));
  const originalKeys = new Set<string>();
  const merged: MessageContextRef[] = [];

  for (const ref of originalRefs) {
    if (!isInlineContextRef(ref)) {
      merged.push(ref);
      continue;
    }
    const key = composerReferenceKey(ref);
    originalKeys.add(key);
    const wasInlineInContent = Boolean(original.content && original.content.includes(composerReferenceMarkdown(ref)));
    if (!wasInlineInContent || docKeys.has(key)) {
      merged.push(ref);
    }
  }

  const addedRefs: InlineComposerReference[] = [];
  const mergedInlineKeys = new Set(
    merged.filter(isInlineContextRef).map(composerReferenceKey),
  );
  for (const ref of docRefs) {
    const key = composerReferenceKey(ref);
    const alreadyInOriginalContent = Boolean(original.content && original.content.includes(composerReferenceMarkdown(ref)));
    if (!originalKeys.has(key) && alreadyInOriginalContent) {
      continue;
    }
    if (!mergedInlineKeys.has(key)) {
      mergedInlineKeys.add(key);
      merged.push(ref);
    }
    if (!originalKeys.has(key)) {
      addedRefs.push(ref);
    }
  }

  return {
    mergedContextRefs: merged.length > 0 ? merged : undefined,
    addedRefs,
  };
}

export async function submitEditedUserMessage({ conversationId, messageId, turnId, message, userMessageFormat, document, newAttachments, workspaceRoot, onAccepted }: {
  conversationId: string;
  messageId: string;
  turnId: string;
  message: string;
  userMessageFormat: LocalUserMessageFormat;
  document?: RichComposerDocument;
  newAttachments?: ComposerAttachment[];
  workspaceRoot?: string;
  onAccepted(): void;
}): Promise<boolean> {
  const key = editSubmissionKey(conversationId, messageId);
  if (pendingUserMessageEdits.has(key)) return false;
  const initialState = useAppStore.getState();
  const original = editableUserMessage(initialState, conversationId, messageId, turnId);
  if (!original || getChatSendBlockReason(conversationId)) return false;
  const effectiveWorkspaceRoot = workspaceRoot
    ?? initialState.conversations.find((item) => item.id === conversationId)?.workspaceRoot
    ?? initialState.workingDirectory;
  let admitted = false;
  let submission!: Promise<boolean>;
  submission = (async () => {
    try {
      const { mergedContextRefs, addedRefs } = resolveEditedContextRefs(original, document);
      let addedContextPayload = "";
      let addedNativeAttachments: Record<string, unknown>[] = [];
      let addedNativeAttachmentRefs: MessageAttachmentRef[] = [];
      let addedNativeNotes = "";
      if (addedRefs.length > 0) {
        const hasCodebaseRef = addedRefs.some((ref) => ref.kind === "workbench" && ref.source === "codebase");
        addedContextPayload = hasCodebaseRef
          ? await buildContextPayload(addedRefs, { query: message, workspaceRoot: effectiveWorkspaceRoot })
          : await buildContextPayload(addedRefs);
        const nativeContext = await buildContextNativeAttachments(
          addedRefs,
          getWebSocket()?.sessionId,
          conversationId,
          effectiveWorkspaceRoot,
        );
        addedNativeAttachments = nativeContext.attachments;
        addedNativeAttachmentRefs = nativeContext.attachmentRefs;
        addedNativeNotes = nativeContext.notes;
      }

      const readyDraftEntries = (newAttachments ?? [])
        .map(composerAttachmentToTransportAndRef)
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      const mergedAttachmentRefs: MessageAttachmentRef[] | undefined =
        readyDraftEntries.length > 0 || addedNativeAttachmentRefs.length > 0
          ? [
              ...(original.attachmentRefs ?? []),
              ...readyDraftEntries.map((entry) => entry.ref),
              ...addedNativeAttachmentRefs,
            ]
          : original.attachmentRefs;
      const mergedTransportAttachments = [
        ...userMessageAttachmentsForTransport(original),
        ...readyDraftEntries.map((entry) => entry.transport),
        ...addedNativeAttachments,
      ];

      const baseBackendContent = replaceAuthoredUserMessage(original, message);
      const addedPrefix = [addedContextPayload, addedNativeNotes].filter(Boolean).join("\n\n");
      const backendContent = addedPrefix
        ? [addedPrefix, baseBackendContent].filter(Boolean).join("\n\n")
        : baseBackendContent;

      await sendChatMessage({
        conversationId,
        displayContent: message,
        backendContent,
        quotedMessage: original.quotedMessage,
        contextRefs: mergedContextRefs,
        attachmentRefs: mergedAttachmentRefs,
        attachments: mergedTransportAttachments,
        codeReview: original.codeReview,
        retryFromMessageId: original.id,
        turnTrigger: "edit_user_message",
        userMessageFormat,
        awaitAdmission: true,
        active: () => Boolean(editableUserMessage(useAppStore.getState(), conversationId, messageId, turnId))
          && !getChatSendBlockReason(conversationId),
        onModelAccepted: () => {
          admitted = true;
          onAccepted();
        },
      });
      return admitted;
    } finally {
      if (pendingUserMessageEdits.get(key) === submission) {
        pendingUserMessageEdits.delete(key);
        notifyPendingEdits();
      }
    }
  })();
  pendingUserMessageEdits.set(key, submission);
  notifyPendingEdits();
  return submission;
}
