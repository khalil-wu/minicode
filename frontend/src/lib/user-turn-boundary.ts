import type { ChatMessage } from "../stores/types";

/** A rejected local submission remains visible without starting a new turn. */
export const isUserTurnBoundary = (
  message: Pick<ChatMessage, "role" | "deliveryStatus" | "queueState" | "steeredIntoMessageId">,
): boolean => message.role === "user" && message.deliveryStatus !== "failed"
  && !message.queueState && !message.steeredIntoMessageId;
