import { create } from "zustand";

export type SelectionQuoteKind =
  | "chat_quote"
  | "chat_comment"
  | "file_quote"
  | "file_comment"
  | "file_edit"
  | "pdf_quote"
  | "pdf_comment";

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
  createdAt: number;
}

interface SelectionQuoteStoreState {
  byOwner: Record<string, SelectionQuoteItem[]>;
  activeHighlightId: string | null;
  addItem: (ownerKey: string, item: Omit<SelectionQuoteItem, "id" | "createdAt"> & { id?: string }) => SelectionQuoteItem;
  updateComment: (ownerKey: string, id: string, comment: string) => void;
  removeItem: (ownerKey: string, id: string) => void;
  clearOwner: (ownerKey: string) => void;
  setActiveHighlightId: (id: string | null) => void;
}

const DEFAULT_OWNER = "__draft__";
const EMPTY_ITEMS: SelectionQuoteItem[] = [];
const annotationAnchorRegistry = new Map<string, { messageId?: string; quote: string; filePath?: string; startLine?: number; pageNumber?: number }>();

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
    annotationAnchorRegistry.set(item.id, {
      messageId: item.messageId,
      quote: item.text,
      filePath: item.filePath,
      startLine: item.startLine,
      pageNumber: item.pageNumber,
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

export const removeSelectionQuote = (ownerKey: string, id: string): void =>
  useSelectionQuoteStore.getState().removeItem(ownerKey, id);

export const clearSelectionQuotes = (ownerKey: string): void =>
  useSelectionQuoteStore.getState().clearOwner(ownerKey);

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
    quote: item.text,
    ...(item.comment ? { comment: item.comment } : {}),
  }));
  const lines = items.map((item, idx) => {
    const index = idx + 1;
    const anchorParts: string[] = [];
    if (item.filePath) {
      const range = typeof item.startLine === "number"
        ? typeof item.endLine === "number" && item.endLine !== item.startLine
          ? `L${item.startLine}-L${item.endLine}`
          : `L${item.startLine}`
        : "";
      anchorParts.push(range ? `${item.filePath}:${range}` : item.filePath);
    } else if (typeof item.pageNumber === "number") {
      anchorParts.push(`${item.sourceLabel} (Page ${item.pageNumber})`);
    } else {
      anchorParts.push(item.sourceLabel);
    }
    const header = `[${index}] (${item.id}) ${anchorParts.join(" · ")}`;
    const body = `> ${item.text.replace(/\r?\n/g, "\n> ")}`;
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
  if (!messageId) return false;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(messageId)
    : messageId.replace(/["\\]/g, "\\$&");
  const node = document.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
  if (!node) return false;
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
};
