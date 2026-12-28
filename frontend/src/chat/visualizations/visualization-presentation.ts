import type { VisualizationPromptCodec } from "./VisualizationPromptEditor";
import type { VisualizationLabels } from "./visualization-labels";
import type { VisualizationChromeVariables } from "./visualization-theme";

export interface VisualizationExternalLinkDialogBinding {
  getSnapshot: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

/** JwGC.D reads the native window-controls owner; platform is never inferred from a URL. */
export interface VisualizationWindowChrome {
  platform: "mac" | "windows" | "other";
  rightWindowControls: boolean;
  compactWindow: boolean;
}

/** Resolved native chrome and live dialog state remain owned by the app shell. */
export interface OrdinaryVisualizationPresentation {
  labels: VisualizationLabels;
  promptCodec: VisualizationPromptCodec;
  chromeVariables: VisualizationChromeVariables;
  windowChrome: VisualizationWindowChrome;
  externalLinkDialog: VisualizationExternalLinkDialogBinding | null;
  /** Captured owner transport must perform real active admission and return the send receipt. */
  sendRepair: ((prompt: string, signal: AbortSignal) => Promise<void>) | null;
}
