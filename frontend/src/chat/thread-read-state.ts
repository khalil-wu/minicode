import { useAppStore } from "../stores";
import { formatSourceMessage, getAppLocale, type Locale } from "../i18n";
import type { ThreadReadState } from "../protocol/conversation-types";
import type { ConversationMeta } from "../stores/types";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { desktop, runtime } from "../desktop/runtime";
import { hasNativeLocalThreadReadState, nativeLocalThreadUnread } from "../desktop/native-thread-read-state";

export function canUpdateThreadReadState(conversation: { readState?: ThreadReadState; conversationType?: string; attachedToThreadId?: string; ephemeral?: boolean }) {
  if (conversation.ephemeral) return false;
  return hasNativeLocalThreadReadState()
    ? conversation.conversationType !== "side_chat" && !conversation.attachedToThreadId
    : conversation.readState !== undefined;
}

// An explicit unread mark or a conflicting acknowledgement requires a new
// reader action before automatic acknowledgement can resume in this window.
export const automaticReadHolds = new Set<string>();
const pendingReadUpdates = new Map<string, { previouslyHeld: boolean }>();

function holdAutomaticRead(conversationId: string) {
  pendingReadUpdates.delete(conversationId);
  automaticReadHolds.add(conversationId);
}

export function applyThreadReadState(conversationId: string, readState: ThreadReadState, expectedRevision?: string, metadataRevision?: number) {
  const target = useAppStore.getState().conversations.find(conversation => conversation.id === conversationId);
  if (target?.ephemeral) return;
  const nativeLocal = hasNativeLocalThreadReadState() && target?.conversationType !== "side_chat" && !target?.attachedToThreadId;
  // Completion attention is produced by the existing turn owner; the saved
  // desktop owner owns its local persistence and cross-window projection.
  let saveAttention = false;
  useAppStore.setState(state => {
    let changed = false;
    const conversations = state.conversations.map(conversation => {
      if (conversation.id !== conversationId || expectedRevision !== undefined
          && conversation.readState?.revision !== expectedRevision
          || metadataRevision !== undefined && conversation.revision !== undefined && metadataRevision < conversation.revision) return conversation;
      if (conversation.readState?.revision === readState.revision) return conversation;
      saveAttention = nativeLocal && readState.firstUnread?.type === "turn";
      if (!nativeLocal && readState.firstUnread?.type === "threadStart") holdAutomaticRead(conversationId);
      changed = true;
      return { ...conversation, readState, hasUnreadTurn: nativeLocal ? nativeLocalThreadUnread(conversationId) ?? false : readState.firstUnread !== null,
        ...(metadataRevision !== undefined ? { revision: metadataRevision } : {}) };
    });
    return changed ? { conversations } : state;
  });
  if (saveAttention) void desktop()!.threadReadState!.set(conversationId, true).catch(() => {});
}

export async function setThreadReadState(conversationId: string, unread: boolean, expectedRevision?: string) {
  const target = useAppStore.getState().conversations.find(conversation => conversation.id === conversationId);
  if (target?.ephemeral) throw new Error("Thread read state unavailable");
  // 49173 iNmZ: only the action that installed a temporary unread mark
  // can discard it. A later peer update or conflict owns a separate hold.
  const token = { previouslyHeld: pendingReadUpdates.get(conversationId)?.previouslyHeld ?? automaticReadHolds.has(conversationId) };
  pendingReadUpdates.set(conversationId, token);
  if (unread) automaticReadHolds.add(conversationId);
  let succeeded = false;
  try {
    const result = await writeThreadReadState(conversationId, unread, target, expectedRevision);
    succeeded = commandResultSucceeded(result);
    return result;
  } finally {
    if (pendingReadUpdates.get(conversationId) === token) {
      pendingReadUpdates.delete(conversationId);
      if (succeeded ? !unread : !token.previouslyHeld) automaticReadHolds.delete(conversationId);
    }
  }
}

async function writeThreadReadState(conversationId: string, unread: boolean, target: ConversationMeta | undefined, expectedRevision?: string) {
  if (hasNativeLocalThreadReadState()) {
    if (target && !canUpdateThreadReadState(target)) throw new Error("Thread read state unavailable");
    const result = await desktop()!.threadReadState!.set(conversationId, unread);
    return { type: "command.result" as const, command: "thread/readState/update", level: result.status === "ok" ? "success" as const : "error" as const,
      message: result.status === "ok" ? "Read state updated." : "Thread read state unavailable", data: { has_unread_turn: unread, status: result.status } };
  }
  if (!expectedRevision) throw new Error("Thread read state unavailable");
  const result = runtime()?.remoteHost?.id && target?.conversationType !== "side_chat" && !target?.attachedToThreadId
    ? await sendClientCommandAwaitResult({ type: "thread/readState/update", threadId: conversationId,
      operation: { type: unread ? "unread" : "read" }, expectedRevision }, "thread/readState/update")
    : await sendClientCommandAwaitResult({ type: "conversation.read_state.set", conversation_id: conversationId,
      has_unread_turn: unread, expected_revision: expectedRevision }, "conversation.read_state.set");
  const data = result.data as { reason?: string; readState?: ThreadReadState; revision?: number } | undefined;
  if (data?.reason === "readStateConflict") holdAutomaticRead(conversationId);
  if (data?.readState) applyThreadReadState(conversationId, data.readState, expectedRevision, data.revision);
  return result;
}

export function formatThreadReadStateError(
  result: { message?: string; data?: unknown },
  t: (key: "已读状态已变更，请先查看最新结果后再重试。") => string,
  fallback: string | { unread: boolean; locale?: Locale } = "",
): string {
  const reason = (result.data as { reason?: string } | undefined)?.reason;
  if (reason === "readStateConflict") {
    return t("已读状态已变更，请先查看最新结果后再重试。");
  }
  if (typeof fallback === "string") return result.message || fallback;
  // Preserve actionable server errors. The generic native unavailable
  // response and missing diagnostics use the localized menu message.
  if (result.message?.trim() && result.message !== "Thread read state unavailable") return result.message;
  // 49173, 509236.6d399853fc.js iNmZ → UkDD.m / sidebarElectron.markReadError.
  // The menu reports the requested action even if the native reply is empty.
  const { unread, locale = getAppLocale() } = fallback;
  return formatSourceMessage(locale, { id: unread ? "chatgptConversations.sidebar.markUnreadError" : "sidebarElectron.markReadError" });
}
