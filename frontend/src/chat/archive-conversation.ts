import { translateApp as tr } from "../i18n";
import { useAppStore } from "../stores";
import { incomingConversationMetaIsStale, isSavedSideChat, normalizedConversationRevision } from "./active-conversation";
import { archiveScope } from "./archive-scope";
import { clearSideChatTabRequests, projectSideChatDirectory } from "./open-side-chat";
import { isDesktop } from "../desktop/runtime";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";

/** Archive acknowledgement follows the host's scoped resource shutdown. */
export const setConversationArchived = (
  conversationId: string,
  archived: boolean,
  archiveNavigation?: "home",
  options?: { restorePin?: boolean; beforeConversationId?: string | null },
) => {
  const command = archived ? "conversation.archive" : "conversation.unarchive";
  const initial = useAppStore.getState();
  const side = isSavedSideChat(initial.conversations.find(row => row.id === conversationId), initial.sideChats[conversationId]);
  const scope = side ? archiveScope() : undefined;
  const pending = sendClientCommandAwaitResult({
    type: command,
    conversation_id: conversationId,
    archived,
    ...(archived && archiveNavigation ? { archive_navigation: archiveNavigation } : {}),
    ...(!archived && options?.restorePin ? { restore_pin: true } : {}),
    ...(!archived && options?.beforeConversationId ? { before_conversation_id: options.beforeConversationId } : {}),
    ...(archived && isDesktop() ? { client_resource_cleanup: true } : {}),
  }, command);
  if (!side) return pending;
  return pending.then(result => {
    if (result.level === "error" || result.level === "failed") return result;
    // The directory broadcast may have been missed, or arrived before this receipt.
    // Only the host that issued the request can advance the local saved row.
    const live = useAppStore.getState();
    const row = live.conversations.find(item => item.id === conversationId);
    const thread = live.sideChats[conversationId];
    const revision = normalizedConversationRevision(result.data?.revision);
    const change = { id: conversationId, archived, revision };
    if (archiveScope() !== scope || !isSavedSideChat(row, thread)
      || (result.level !== "success" && result.level !== "warning")
      || result.data?.conversation_id !== conversationId || result.data.archived !== archived
      || (result.conversation_id && result.conversation_id !== conversationId) || revision === undefined
      || (row && incomingConversationMetaIsStale(change, row))
      || (thread && incomingConversationMetaIsStale(change, thread))) {
      return { ...result, level: "error", message: tr("聊天操作未完成，请重试。") };
    }
    if (archived) clearSideChatTabRequests(conversationId);
    useAppStore.setState({
      ...projectSideChatDirectory(live, [change]),
      ...(row && { conversations: live.conversations.map(item => item === row ? { ...row, ...change } : item) }),
    });
    return result;
  });
};
