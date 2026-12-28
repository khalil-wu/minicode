import { visualizationFollowUpContext, visualizationFollowUpPrompt,
  type VisualizationFollowUpContext } from "./visualization-host-handlers";
import type { VisualizationFollowUpConfirmation } from "./visualization-confirmation";

export interface VisualizationConfirmationDraftSnapshot {
  page: "prompt" | "widget-state";
  prompt: string;
  context: VisualizationFollowUpContext | undefined;
  contextDraft: string;
  parsedContext: VisualizationFollowUpContext | undefined;
}

const serialize = (context: VisualizationFollowUpContext | undefined) => context == null ? "" : JSON.stringify(context, null, 2);
function parseContext(draft: string): VisualizationFollowUpContext | undefined {
  try { return visualizationFollowUpContext.safeParse(JSON.parse(draft)).data; }
  catch { return undefined; }
}

/** v7ut keeps prompt, applied context and the current JSON page draft separate. */
export class VisualizationConfirmationDraft {
  private listeners = new Set<() => void>();
  private snapshot: VisualizationConfirmationDraftSnapshot;
  readonly originalContext: string;
  constructor(confirmation: VisualizationFollowUpConfirmation) {
    this.originalContext = serialize(confirmation.context);
    this.snapshot = { page: "prompt", prompt: confirmation.prompt, context: confirmation.context,
      contextDraft: this.originalContext, parsedContext: parseContext(this.originalContext) };
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  setPrompt = (prompt: string) => this.patch({ prompt });
  setContextDraft = (contextDraft: string) => this.patch({ contextDraft, parsedContext: parseContext(contextDraft) });
  viewContext = () => {
    const contextDraft = serialize(this.snapshot.context);
    this.patch({ page: "widget-state", contextDraft, parsedContext: parseContext(contextDraft) });
  };
  resetContext = () => this.setContextDraft(this.originalContext);
  back = () => {
    const contextDraft = serialize(this.snapshot.context);
    this.patch({ page: "prompt", contextDraft, parsedContext: parseContext(contextDraft) });
  };
  apply = () => {
    if (this.snapshot.parsedContext === undefined) return;
    this.patch({ context: this.snapshot.parsedContext, page: "prompt" });
  };
  outgoingPrompt = () => visualizationFollowUpPrompt(this.snapshot.prompt.trim(), this.snapshot.context);
  private patch(update: Partial<VisualizationConfirmationDraftSnapshot>) {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of this.listeners) listener();
  }
}
