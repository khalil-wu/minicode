import { visualizationFollowUpCanceledMessage, type VisualizationConfirmationController } from "./visualization-confirmation";

interface VisualizationRepairOptions {
  confirmation: VisualizationConfirmationController;
  signal: () => AbortSignal;
  prompt: (file: string, error: string) => string;
  sender: () => ((prompt: string, signal: AbortSignal) => Promise<void>) | null;
  sent: (failure: Error) => void;
  diagnostic: (operation: string, error: unknown) => void;
}

/** tD keeps the confirmed repair draft for retry and clears only after receipt. */
export class VisualizationRepairController {
  private inFlight: Error | null = null;
  private draft: { failure: Error; prompt: string } | null = null;
  constructor(private options: VisualizationRepairOptions) {}

  request = async (failure: Error, file: string): Promise<void> => {
    if (this.inFlight === failure) return;
    const send = this.options.sender();
    if (send === null) return;
    const signal = this.options.signal();
    this.inFlight = failure;
    const prompt = this.draft?.failure === failure ? this.draft.prompt
      : this.options.prompt(file, `${failure.name}: ${failure.message}`);
    try {
      const confirmed = await this.options.confirmation.request({ prompt }, signal);
      this.draft = { failure, prompt: confirmed };
      await send(confirmed, signal);
      if (this.draft?.failure === failure) this.draft = null;
      this.options.sent(failure);
    } catch (error) {
      if (this.inFlight === failure) this.inFlight = null;
      if (!(error instanceof Error && error.message === visualizationFollowUpCanceledMessage)) {
        this.options.diagnostic("visualization_repair.submit_failed", error);
      }
    }
  };
}
