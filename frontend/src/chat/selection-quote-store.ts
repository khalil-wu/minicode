import { create } from "zustand";

export type SelectionQuoteKind =
  | "chat_quote"
  | "chat_comment"
  | "file_quote"
  | "file_comment"
  | "file_edit"
  | "pdf_quote"
  | "pdf_comment";

export interface PdfAnnotationGeometry {
  kind: "point" | "region";
  pagePoint?: { x: number; y: number };
  pageRect?: { x: number; y: number; width: number; height: number };
  pageSize: { width: number; height: number };
}

export interface SelectionQuoteItem {
  id: string;
  kind: SelectionQuoteKind;
  text: string;
  comment?: string;
  sourceLabel: string;
  messageId?: string;
  role?: "user" | "assistant";
  filePath?: string;
  startLine?: number;
  endLine?: number;
  pageNumber?: number;
  annotationNumber?: number;
  pdfGeometry?: PdfAnnotationGeometry;
  screenshotDataUrl?: string;
  screenshotWidth?: number;
  screenshotHeight?: number;
  createdAt: number;
}

interface SelectionQuoteStoreState {
  byOwner: Record<string, SelectionQuoteItem[]>;
  activeHighlightId: string | null;
  addItem: (ownerKey: string, item: Omit<SelectionQuoteItem, "id" | "createdAt"> & { id?: string }) => SelectionQuoteItem;
  restoreItems: (ownerKey: string, items: readonly SelectionQuoteItem[]) => void;
  transferOwner: (fromOwnerKey: string, toOwnerKey: string) => void;
  updateComment: (ownerKey: string, id: string, comment: string) => void;
  removeItem: (ownerKey: string, id: string) => void;
  clearOwner: (ownerKey: string) => void;
  setActiveHighlightId: (id: string | null) => void;
}

const DEFAULT_OWNER = "__draft__";
const EMPTY_ITEMS: SelectionQuoteItem[] = [];
const MAX_ANNOTATION_ANCHORS = 500;
interface RegisteredAnnotationAnchor {
  messageId?: string;
  quote: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  pageNumber?: number;
  sourceLabel?: string;
  annotationNumber?: number;
  pdfGeometry?: PdfAnnotationGeometry;
}
const annotationAnchorRegistry = new Map<string, RegisteredAnnotationAnchor>();

function registerAnnotationAnchor(id: string, anchor: RegisteredAnnotationAnchor): void {
  if (!id) return;
  if (annotationAnchorRegistry.has(id)) {
    annotationAnchorRegistry.delete(id);
  }
  annotationAnchorRegistry.set(id, anchor);
  while (annotationAnchorRegistry.size > MAX_ANNOTATION_ANCHORS) {
    const oldest = annotationAnchorRegistry.keys().next().value;
    if (oldest === undefined) break;
    annotationAnchorRegistry.delete(oldest);
  }
}

export const selectionQuoteOwnerKey = (
  conversationId?: string | null,
  draftId?: string | null,
): string => (conversationId && conversationId.trim()) || (draftId && draftId.trim()) || DEFAULT_OWNER;

let quoteSeq = 0;
const nextQuoteId = (): string => `ann_${Date.now().toString(36)}_${(++quoteSeq).toString(36)}`;

export const useSelectionQuoteStore = create<SelectionQuoteStoreState>((set) => ({
  byOwner: {},
  activeHighlightId: null,
  addItem: (rawOwner, draft) => {
    const owner = rawOwner.trim() || DEFAULT_OWNER;
    const item: SelectionQuoteItem = {
      ...draft,
      id: draft.id || nextQuoteId(),
      text: draft.text.trim(),
      comment: draft.comment?.trim() || undefined,
      createdAt: Date.now(),
    };
    registerAnnotationAnchor(item.id, {
      messageId: item.messageId,
      quote: item.text,
      filePath: item.filePath,
      startLine: item.startLine,
      endLine: item.endLine,
      pageNumber: item.pageNumber,
      sourceLabel: item.sourceLabel,
      annotationNumber: item.annotationNumber,
      pdfGeometry: item.pdfGeometry,
    });
    set((state) => {
      const current = state.byOwner[owner] ?? [];
      return {
        byOwner: {
          ...state.byOwner,
          [owner]: [...current, item],
        },
      };
    });
    return item;
  },
  restoreItems: (rawOwner, items) => {
    if (!items.length) return;
    const owner = rawOwner.trim() || DEFAULT_OWNER;
    for (const item of items) {
      registerAnnotationAnchor(item.id, {
        messageId: item.messageId,
        quote: item.text,
        filePath: item.filePath,
        startLine: item.startLine,
        endLine: item.endLine,
        pageNumber: item.pageNumber,
        sourceLabel: item.sourceLabel,
        annotationNumber: item.annotationNumber,
        pdfGeometry: item.pdfGeometry,
      });
    }
    set((state) => {
      const current = state.byOwner[owner] ?? [];
      const seen = new Set(current.map((item) => item.id));
      const merged = [...items.filter((item) => !seen.has(item.id)), ...current];
      return {
        byOwner: {
          ...state.byOwner,
          [owner]: merged,
        },
      };
    });
  },
  transferOwner: (rawFrom, rawTo) => {
    const from = rawFrom.trim() || DEFAULT_OWNER;
    const to = rawTo.trim() || DEFAULT_OWNER;
    if (from === to) return;
    set((state) => {
      const source = state.byOwner[from];
      if (!source || source.length === 0) return state;
      const existing = state.byOwner[to] ?? [];
      const seen = new Set(existing.map((item) => item.id));
      const merged = [...existing, ...source.filter((item) => !seen.has(item.id))];
      const { [from]: _removed, ...rest } = state.byOwner;
      return {
        byOwner: {
          ...rest,
          [to]: merged,
        },
      };
    });
  },
  updateComment: (rawOwner, id, comment) => {
    const owner = rawOwner.trim() || DEFAULT_OWNER;
    const trimmed = comment.trim() || undefined;
    set((state) => {
      const current = state.byOwner[owner];
      if (!current) return state;
      return {
        byOwner: {
          ...state.byOwner,
          [owner]: current.map((item) => (item.id === id ? { ...item, comment: trimmed } : item)),
        },
      };
    });
  },
  removeItem: (rawOwner, id) => {
    const owner = rawOwner.trim() || DEFAULT_OWNER;
    set((state) => {
      const current = state.byOwner[owner];
      if (!current) return state;
      const next = current.filter((item) => item.id !== id);
      if (next.length === 0) {
        const { [owner]: _, ...rest } = state.byOwner;
        return { byOwner: rest };
      }
      return { byOwner: { ...state.byOwner, [owner]: next } };
    });
  },
  clearOwner: (rawOwner) => {
    const owner = rawOwner.trim() || DEFAULT_OWNER;
    set((state) => {
      if (!(owner in state.byOwner)) return state;
      const { [owner]: _, ...rest } = state.byOwner;
      return { byOwner: rest };
    });
  },
  setActiveHighlightId: (id) => set({ activeHighlightId: id }),
}));

export const getSelectionQuotes = (ownerKey: string): SelectionQuoteItem[] =>
  useSelectionQuoteStore.getState().byOwner[ownerKey.trim() || DEFAULT_OWNER] ?? EMPTY_ITEMS;

export const selectSelectionQuotes = (ownerKey: string) => (state: SelectionQuoteStoreState): SelectionQuoteItem[] =>
  state.byOwner[ownerKey.trim() || DEFAULT_OWNER] ?? EMPTY_ITEMS;

export const addSelectionQuote = (
  ownerKey: string,
  item: Omit<SelectionQuoteItem, "id" | "createdAt"> & { id?: string },
): SelectionQuoteItem => useSelectionQuoteStore.getState().addItem(ownerKey, item);

export const restoreSelectionQuotes = (ownerKey: string, items: readonly SelectionQuoteItem[]): void =>
  useSelectionQuoteStore.getState().restoreItems(ownerKey, items);

export const transferSelectionQuotes = (fromOwnerKey: string, toOwnerKey: string): void =>
  useSelectionQuoteStore.getState().transferOwner(fromOwnerKey, toOwnerKey);

export const removeSelectionQuote = (ownerKey: string, id: string): void =>
  useSelectionQuoteStore.getState().removeItem(ownerKey, id);

export const clearSelectionQuotes = (ownerKey: string): void =>
  useSelectionQuoteStore.getState().clearOwner(ownerKey);

export const summarizeSelectionQuotesForDisplay = (items: readonly SelectionQuoteItem[]): {
  quoteSummary: string;
  commentSummary: string;
} => {
  if (!items.length) return { quoteSummary: "", commentSummary: "" };
  const quoteParts = items.map((item) => {
    const geomLabel = item.pdfGeometry
      ? item.pdfGeometry.kind === "region" && item.pdfGeometry.pageRect
        ? ` [Region ${Math.round(item.pdfGeometry.pageRect.x)},${Math.round(item.pdfGeometry.pageRect.y)} ${Math.round(item.pdfGeometry.pageRect.width)}x${Math.round(item.pdfGeometry.pageRect.height)}]`
        : item.pdfGeometry.pagePoint
          ? ` [Point ${Math.round(item.pdfGeometry.pagePoint.x)},${Math.round(item.pdfGeometry.pagePoint.y)}]`
          : ""
      : "";
    const excerpt = item.text.length > 140 ? `${item.text.slice(0, 140)}…` : item.text;
    const prefix = item.annotationNumber ? `#${item.annotationNumber} ` : "";
    return `[${prefix}${item.sourceLabel}${geomLabel}] ${excerpt || item.comment || ""}`.trim();
  });
  const commentParts = items
    .filter((item) => Boolean(item.comment?.trim()))
    .map((item) => (item.kind === "file_edit" ? `${item.sourceLabel}: ${item.comment}` : item.comment!));
  return {
    quoteSummary: quoteParts.join("\n"),
    commentSummary: commentParts.join("\n"),
  };
};

export const formatSelectionQuotesForBackend = (items: readonly SelectionQuoteItem[]): string => {
  if (!items.length) return "";
  const structured = items.map((item, idx) => ({
    index: idx + 1,
    id: item.id,
    kind: item.kind,
    source: item.sourceLabel,
    ...(item.messageId ? { messageId: item.messageId } : {}),
    ...(item.filePath ? { filePath: item.filePath } : {}),
    ...(typeof item.startLine === "number" ? { startLine: item.startLine } : {}),
    ...(typeof item.endLine === "number" ? { endLine: item.endLine } : {}),
    ...(typeof item.pageNumber === "number" ? { pageNumber: item.pageNumber } : {}),
    ...(typeof item.annotationNumber === "number" ? { annotationNumber: item.annotationNumber } : {}),
    ...(item.pdfGeometry ? { localPdfCommentMetadata: item.pdfGeometry } : {}),
    ...(item.screenshotDataUrl
      ? {
          screenshot: {
            dataUrl: item.screenshotDataUrl,
            ...(typeof item.screenshotWidth === "number" ? { width: item.screenshotWidth } : {}),
            ...(typeof item.screenshotHeight === "number" ? { height: item.screenshotHeight } : {}),
          },
        }
      : {}),
    quote: item.text,
    ...(item.comment ? { comment: item.comment } : {}),
  }));
  const lines = items.map((item, idx) => {
    const index = idx + 1;
    const anchorParts: string[] = [];
    if (item.filePath && typeof item.pageNumber !== "number") {
      const range = typeof item.startLine === "number"
        ? typeof item.endLine === "number" && item.endLine !== item.startLine
          ? `L${item.startLine}-L${item.endLine}`
          : `L${item.startLine}`
        : "";
      anchorParts.push(range ? `${item.filePath}:${range}` : item.filePath);
    } else if (typeof item.pageNumber === "number") {
      const pdfRef = item.filePath ? `${item.filePath} (Page ${item.pageNumber})` : `${item.sourceLabel} (Page ${item.pageNumber})`;
      anchorParts.push(pdfRef);
      if (item.pdfGeometry?.kind === "point" && item.pdfGeometry.pagePoint) {
        anchorParts.push(
          `point (${Math.round(item.pdfGeometry.pagePoint.x)}, ${Math.round(item.pdfGeometry.pagePoint.y)}) on ${Math.round(item.pdfGeometry.pageSize.width)}x${Math.round(item.pdfGeometry.pageSize.height)}pt`,
        );
      } else if (item.pdfGeometry?.kind === "region" && item.pdfGeometry.pageRect) {
        const r = item.pdfGeometry.pageRect;
        anchorParts.push(
          `region (${Math.round(r.x)}, ${Math.round(r.y)}, ${Math.round(r.width)}x${Math.round(r.height)}) on ${Math.round(item.pdfGeometry.pageSize.width)}x${Math.round(item.pdfGeometry.pageSize.height)}pt`,
        );
      }
      if (item.screenshotDataUrl) {
        anchorParts.push(
          `cropped screenshot${item.screenshotWidth && item.screenshotHeight ? ` ${item.screenshotWidth}x${item.screenshotHeight}px` : ""}`,
        );
      }
    } else {
      anchorParts.push(item.sourceLabel);
    }
    const header = `[${index}] (${item.id}) ${anchorParts.join(" · ")}`;
    const body = item.text ? `> ${item.text.replace(/\r?\n/g, "\n> ")}` : "";
    const note = item.comment
      ? item.kind === "file_edit"
        ? `Requested edit: ${item.comment}`
        : `Comment: ${item.comment}`
      : "";
    return [header, body, note].filter(Boolean).join("\n");
  });
  return [
    "Referenced selections and annotations (you may cite items inline with :codex-annotation{index=\"N\" id=\"ID\"}):",
    "```json",
    JSON.stringify({ responseTextAnnotations: structured }, null, 2),
    "```",
    lines.join("\n\n"),
  ].join("\n");
};

export const focusQuotedSourceAnchor = (target: { id?: string; messageId?: string }): boolean => {
  if (typeof document === "undefined") return false;
  const registered = target.id ? annotationAnchorRegistry.get(target.id) : undefined;
  const messageId = target.messageId || registered?.messageId;
  if (messageId) {
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(messageId)
      : messageId.replace(/["\\]/g, "\\$&");
    const node = document.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
    if (node) {
      node.scrollIntoView?.({ block: "center", behavior: "smooth" });
      node.setAttribute("data-annotation-highlight", "true");
      useSelectionQuoteStore.getState().setActiveHighlightId(target.id ?? messageId);
      window.setTimeout(() => {
        node.removeAttribute("data-annotation-highlight");
        if (useSelectionQuoteStore.getState().activeHighlightId === (target.id ?? messageId)) {
          useSelectionQuoteStore.getState().setActiveHighlightId(null);
        }
      }, 2200);
      return true;
    }
  }
  if (registered?.filePath) {
    useSelectionQuoteStore.getState().setActiveHighlightId(target.id ?? registered.filePath);
    void Promise.all([import("../stores"), import("./open-attachment-preview")]).then(([{ useAppStore }, { openWorkspaceFilePreview }]) => {
      const state = useAppStore.getState();
      openWorkspaceFilePreview({
        path: registered.filePath!,
        line: registered.startLine,
        endLine: registered.endLine,
        workspaceRoot: state.workingDirectory || undefined,
        conversationId: state.conversationId,
      });
    }).catch(() => {});
    return true;
  }
  if (typeof registered?.pageNumber === "number" && registered.pageNumber > 0) {
    const pageNumber = registered.pageNumber;
    useSelectionQuoteStore.getState().setActiveHighlightId(target.id ?? `pdf:${pageNumber}`);
    void import("../stores").then(({ useAppStore }) => {
      const state = useAppStore.getState();
      if (state.previewArtifact) {
        state.setRightStackTab("preview");
      }
    }).catch(() => {});
    window.dispatchEvent(new CustomEvent("pdf-viewer:goto-page", {
      detail: {
        pageNumber,
        sourceLabel: registered.sourceLabel,
        ...(registered.pdfGeometry
          ? {
              ...(target.id ? { annotationId: target.id } : {}),
              pdfGeometry: registered.pdfGeometry,
            }
          : {}),
      },
    }));
    const pageEl = document.querySelector<HTMLElement>(`.page[data-page-number="${pageNumber}"]`);
    pageEl?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    return true;
  }
  return false;
};

export const getRegisteredAnnotationAnchorCountForTests = (): number => annotationAnchorRegistry.size;
