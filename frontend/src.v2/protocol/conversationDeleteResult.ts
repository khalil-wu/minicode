import type { CommandResultEvent } from "./events";

/** A cleanup warning is terminal only when the server confirms the committed deletion. */
export function confirmedConversationDeleteId(event: CommandResultEvent): string | undefined {
  const id = event.data?.conversation_id;
  return event.command === "conversation.delete" && (event.level === "success" || event.level === "warning")
    && event.data?.deleted === true && typeof id === "string" && id.trim()
    && (!event.conversation_id || event.conversation_id === id) ? id : undefined;
}
