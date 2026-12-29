import type { BrowserAdjustmentState, BrowserDesignEdits, BrowserOverlayAnchor } from "../desktop/runtime";

export type CommentMessage = (message: { id: string }, values?: Record<string, string | number>) => string;
export type CommentOffset = { x: number; y: number };
export type CommentBaseline = { text: string; designChange?: BrowserDesignEdits & { comment: string } };

// The separate local view never needs a screenshot, document URL, selector,
// attachment, source path, or the originating conversation identifier.
export interface BrowserCommentView {
  anchor: Pick<BrowserOverlayAnchor, "rect" | "viewportPoint" | "viewportSize">;
  adjusting: BrowserAdjustmentState;
  offset: CommentOffset;
  editing: boolean;
  saved?: CommentBaseline;
  body: string;
  values: Record<string, string>;
  language: string;
  dark: boolean;
  antialias: boolean;
  labels: Record<string, string>;
  variables: Record<string, string>;
  canSend: boolean;
  busy: boolean;
  blocked: boolean;
  error: string;
  acknowledged: number;
}

export type BrowserCommentControl =
  | { action: "mounted" | "unavailable" | "cancel" | "delete-comment" | "toggle" }
  | { action: "move"; offset: CommentOffset }
  | { action: "update-text"; text: string }
  | { action: "preview-comment"; values: Record<string, string>; revision: number }
  | { action: "save" | "submit-direct"; text: string; revision: number };
