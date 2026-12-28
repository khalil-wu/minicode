import type { VisualizationFollowUpContext } from "./visualization-host-handlers";

export interface VisualizationFollowUpConfirmation {
  prompt: string;
  context?: VisualizationFollowUpContext;
  title?: string;
}

export const visualizationFollowUpCanceledMessage = "Follow-up message was not confirmed";
const confirmationError = (message: string) => Object.assign(Error(message), { code: -32000 });

/** iIHp owns one editable request and cancels when its final consumer leaves. */
export class VisualizationConfirmationController {
  private pending: { confirmation: VisualizationFollowUpConfirmation;
    resolve: (prompt: string) => void; reject: (error: Error) => void; cleanup: () => void } | null = null;
  private listeners = new Set<() => void>();
  getSnapshot = () => this.pending?.confirmation ?? null;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); if (this.listeners.size === 0) this.cancel(); };
  };
  request = (confirmation: VisualizationFollowUpConfirmation, signal: AbortSignal): Promise<string> => {
    if (this.pending !== null) return Promise.reject(confirmationError("A follow-up message is already awaiting confirmation"));
    if (signal.aborted) return Promise.reject(confirmationError(visualizationFollowUpCanceledMessage));
    return new Promise((resolve, reject) => {
      const abort = () => this.cancel();
      this.pending = { confirmation, resolve, reject, cleanup: () => signal.removeEventListener("abort", abort) };
      signal.addEventListener("abort", abort, { once: true });
      this.notify();
    });
  };
  confirm = (prompt: string) => this.finish(prompt);
  cancel = () => this.finish(null);
  private finish(prompt: string | null) {
    const pending = this.pending;
    this.pending = null;
    if (pending === null) return;
    pending.cleanup();
    this.notify();
    if (prompt === null) pending.reject(confirmationError(visualizationFollowUpCanceledMessage));
    else pending.resolve(prompt);
  }
  private notify() { for (const listener of this.listeners) listener(); }
}
