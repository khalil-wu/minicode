export type SendButtonState = "idle" | "sending" | "queue" | "offline-queue" | "stop" | "disabled" | "dictation";

export interface SendStateInputs {
  hasContent: boolean;
  isStreaming: boolean;
  isConnected: boolean;
  hasModel?: boolean;
  /** Codex composer.submit.threadHandoff disables sending while handing off. */
  handoffRunning?: boolean;
  /** Codex composer.dictation.submitInput: active dictation turns the send button into finish-and-submit. */
  dictationActive?: boolean;
}

export const deriveSendState = (i: SendStateInputs): SendButtonState => {
  if (i.handoffRunning) return "disabled";
  if (!i.isConnected) return i.hasContent && i.hasModel !== false ? "offline-queue" : "disabled";
  if (i.dictationActive) return i.hasModel === false ? "disabled" : "dictation";
  if (i.isStreaming) return i.hasContent ? "queue" : "stop";
  if (i.hasModel === false) return "disabled";
  if (i.hasContent) return "idle";
  return "disabled";
};
