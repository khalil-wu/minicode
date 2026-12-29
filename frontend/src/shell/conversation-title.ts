import type { ConversationMeta } from "../stores/types";

// The repository uses "New chat" to trigger automatic naming on the first
// user message. Translate only its empty-thread label, never the stored name.
// Codex 26.1218.102019, codex.taskRow.title and localConversationPage.newChat.
export function isNewChatPlaceholder(conversation?: Pick<ConversationMeta, "title" | "messageCount">): boolean {
  return conversation?.title === "New chat" && conversation.messageCount === 0;
}
