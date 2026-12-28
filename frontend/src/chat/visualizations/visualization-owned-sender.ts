import type { SendChatMessageOptions } from "../send-chat-message";
import type { VisualizationReadOwner } from "./visualization-service";
import type { VisualizationHostContext } from "./visualization-host-handlers";

export interface VisualizationConversationSenderBinding {
  owner: Readonly<VisualizationReadOwner>;
  /**
   * The caller owns the captured session transport, permission/materialization
   * work, queue/outbox and actual command receipt. This cannot be implemented
   * by reading MiniCode's current singleton WebSocket after an async wait.
   */
  send: (owner: Readonly<VisualizationReadOwner>, options: SendChatMessageOptions, signal: AbortSignal) => Promise<void>;
}

/** A widget follow-up and a user-confirmed repair have distinct source roles. */
export function createVisualizationOwnedSenders(binding: VisualizationConversationSenderBinding): {
  followUp: VisualizationHostContext["sendFollowUp"];
  repair: (prompt: string, signal: AbortSignal) => Promise<void>;
} {
  const owner = { ...binding.owner };
  const plainOptions = (prompt: string): SendChatMessageOptions => ({
    backendContent: prompt, displayContent: prompt, conversationId: owner.displayThreadId,
    attachments: [], attachmentRefs: [], contextRefs: [], quotedMessage: null, awaitAdmission: true,
  });
  return {
    followUp: (request, signal) => binding.send(owner, {
      ...plainOptions(request.prompt), untrustedAppMessage: request.untrustedAppMessage,
    }, signal),
    repair: (prompt, signal) => binding.send(owner, plainOptions(prompt), signal),
  };
}
