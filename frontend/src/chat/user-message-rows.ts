import { messageTopologyKey } from "../lib/message-changes";
import type { ChatMessage } from "../stores/types";

export const isThreadPrompt = (message: ChatMessage) =>
  message.role === "user" && !message.queueState && !message.asyncRequestId;

type UserMessageRows = { prompts: ChatMessage[]; queued: ChatMessage[] };
const rowsByTopology = new WeakMap<object, UserMessageRows>();

// Assistant-only deltas retain user rows. Edits, admissions and queue changes
// produce a new topology, even when the conversation ID stays the same.
export function userMessageRows(messages: ChatMessage[]): UserMessageRows {
  const key = messageTopologyKey(messages);
  const cached = rowsByTopology.get(key);
  if (cached) return cached;
  const rows: UserMessageRows = { prompts: [], queued: [] };
  for (const message of messages) {
    if (isThreadPrompt(message)) rows.prompts.push(message);
    else if (message.queueState === "queued" && message.role === "user") rows.queued.push(message);
  }
  rowsByTopology.set(key, rows);
  return rows;
}
