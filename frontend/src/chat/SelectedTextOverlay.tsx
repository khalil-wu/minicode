import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Copy, MessageCirclePlus, MessageSquare, Pencil, Quote, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { copyText } from "../lib/clipboard";
import { useAppStore } from "../stores";
import { useCodeSourceThemeStyle } from "../shell/code-source-theme";
import {
  addSelectionQuote,
  focusQuotedSourceAnchor,
  removeSelectionQuote,
  selectSelectionQuotes,
  selectionQuoteOwnerKey,
  useSelectionQuoteStore,
  type PdfAnnotationGeometry,
  type SelectionQuoteItem,
  type SelectionQuoteKind,
} from "./selection-quote-store";
import "./SelectedTextOverlay.css";

export interface ResolvedSelectionAnchor {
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
  editable?: boolean;
}

export interface SelectedTextOverlayProps {
  containerRef: RefObject<HTMLElement | null>;
  mode: "chat" | "file" | "pdf";
  conversationId?: string | null;
  disabled?: boolean;
  resolveAnchor?: (range: Range, text: string) => ResolvedSelectionAnchor | null;
  onAskInSideChat?: (text: string, anchor: ResolvedSelectionAnchor) => void;
  onInlineEdit?: (instruction: string, text: string, anchor: ResolvedSelectionAnchor) => void;
}

interface SelectionSnapshot {
  text: string;
  top: number;
  left: number;
  anchor: ResolvedSelectionAnchor;
}

const focusMainComposer = () => {
  requestAnimationFrame(() => {
    const input = document.querySelector<HTMLElement>("[data-composer-input]");
    input?.focus({ preventScroll: true });
  });
};

function computeOverlayCoords(rect: DOMRect): { top: number; left: number } {
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 768;
  const footer = document.querySelector<HTMLElement>('[data-thread-scroll-footer="true"], .composer-container');
  const footerTop = footer ? footer.getBoundingClientRect().top : viewportHeight;
  const maxBottom = Math.min(viewportHeight - 12, footerTop > 120 ? footerTop - 8 : viewportHeight - 12);
  const estimatedHeight = 42;
  const estimatedWidth = 320;
  let top = rect.top - estimatedHeight - 8;
  if (top < 12) {
    top = Math.min(rect.bottom + 8, Math.max(12, maxBottom - estimatedHeight));
  }
  const centerX = rect.left + rect.width / 2;
  const left = Math.max(12, Math.min(centerX - estimatedWidth / 2, viewportWidth - estimatedWidth - 12));
  return { top, left };
}

function defaultResolveAnchor(mode: "chat" | "file" | "pdf", range: Range): ResolvedSelectionAnchor {
  const startElement = range.startContainer instanceof Element
    ? range.startContainer
    : range.startContainer.parentElement;
  if (mode === "chat") {
    const wrap = startElement?.closest<HTMLElement>("[data-message-id]");
    const messageId = wrap?.dataset.messageId || undefined;
    const isUser = Boolean(startElement?.closest(".user-cell-wrap, [data-cell-kind='user_message']"));
    return {
      sourceLabel: isUser ? "用户消息" : "助手回复",
      messageId,
      role: isUser ? "user" : "assistant",
    };
  }
  if (mode === "pdf") {
    const pageEl = startElement?.closest<HTMLElement>(".page[data-page-number], [data-page-number]");
    const pageNumber = Number(pageEl?.dataset.pageNumber) || 1;
    return { sourceLabel: `PDF · P.${pageNumber}`, pageNumber };
  }
  const startLineEl = startElement?.closest<HTMLElement>("[data-line-number]");
  const endElement = range.endContainer instanceof Element
    ? range.endContainer
    : range.endContainer.parentElement;
  const endLineEl = endElement?.closest<HTMLElement>("[data-line-number]");
  const startLine = Number(startLineEl?.dataset.lineNumber) || undefined;
  const endLine = Number(endLineEl?.dataset.lineNumber) || startLine;
  return {
    sourceLabel: startLine ? `L${startLine}${endLine && endLine !== startLine ? `-L${endLine}` : ""}` : "文件选区",
    startLine,
    endLine,
  };
}

function isNodeWithinContainer(container: HTMLElement, node: Node | null): boolean {
  let current: Node | null = node;
  while (current) {
    if (current === container) return true;
    if (current.parentNode) {
      current = current.parentNode;
    } else if (typeof ShadowRoot !== "undefined" && current instanceof ShadowRoot) {
      current = current.host;
    } else {
      return false;
    }
  }
  return false;
}

function collectShadowRoots(container: HTMLElement): ShadowRoot[] {
  const roots: ShadowRoot[] = [];
  if (container.shadowRoot) roots.push(container.shadowRoot);
  container.querySelectorAll<HTMLElement>("*").forEach((el) => {
    if (el.shadowRoot) roots.push(el.shadowRoot);
  });
  return roots;
}

function readContainerSelection(container: HTMLElement): { text: string; range: Range } | null {
  const shadowRoots = collectShadowRoots(container);
  for (const root of shadowRoots) {
    const shadowSel = (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.();
    if (shadowSel && !shadowSel.isCollapsed && shadowSel.rangeCount > 0) {
      const text = shadowSel.toString().trim();
      const range = shadowSel.getRangeAt(0);
      if (text.length >= 2 && isNodeWithinContainer(container, range.commonAncestorContainer)) {
        return { text, range };
      }
    }
  }

  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed) return null;
  const text = selection.toString().trim();
  if (text.length < 2) return null;

  const getComposedRanges = (selection as Selection & {
    getComposedRanges?: (...roots: ShadowRoot[]) => StaticRange[];
  }).getComposedRanges;
  if (typeof getComposedRanges === "function" && shadowRoots.length > 0) {
    try {
      const composed = getComposedRanges.call(selection, ...shadowRoots);
      if (composed && composed.length > 0 && !composed[0].collapsed) {
        const staticRange = composed[0];
        if (
          isNodeWithinContainer(container, staticRange.startContainer)
          && isNodeWithinContainer(container, staticRange.endContainer)
        ) {
          const range = document.createRange();
          range.setStart(staticRange.startContainer, staticRange.startOffset);
          range.setEnd(staticRange.endContainer, staticRange.endOffset);
          return { text, range };
        }
      }
    } catch {
      // Fallback to standard getRangeAt below.
    }
  }

  if (selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!isNodeWithinContainer(container, range.commonAncestorContainer)) return null;
  return { text, range };
}

function clearAllSelections(container: HTMLElement | null) {
  window.getSelection?.()?.removeAllRanges();
  if (!container) return;
  for (const root of collectShadowRoots(container)) {
    (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.()?.removeAllRanges();
  }
}

export function SelectedTextOverlay({
  containerRef,
  mode,
  conversationId,
  disabled = false,
  resolveAnchor,
  onAskInSideChat,
  onInlineEdit,
}: SelectedTextOverlayProps) {
  const sourceThemeStyle = useCodeSourceThemeStyle();
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const overlayRef = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<SelectionSnapshot | null>(null);
  const [inputMode, setInputMode] = useState<"comment" | "edit" | null>(null);
  const [note, setNote] = useState("");
  const inputModeRef = useRef(inputMode);
  inputModeRef.current = inputMode;

  const dismiss = useCallback(() => {
    setSnapshot(null);
    setInputMode(null);
    setNote("");
  }, []);

  const readSelection = useCallback(() => {
    if (disabled) {
      dismiss();
      return;
    }
    if (inputModeRef.current) return;
    const container = containerRef.current;
    if (!container) return;
    const active = document.activeElement;
    if (active && overlayRef.current?.contains(active)) return;
    const found = readContainerSelection(container);
    if (!found) {
      setSnapshot(null);
      return;
    }
    const { text, range } = found;
    const startEl = range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
    if (startEl?.closest("input, textarea, [contenteditable='true'], [data-composer-input]")) {
      setSnapshot(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const resolvedAnchor = resolveAnchor?.(range, text) ?? defaultResolveAnchor(mode, range);
    if (!resolvedAnchor) {
      setSnapshot(null);
      return;
    }
    const coords = computeOverlayCoords(rect);
    setSnapshot({
      text,
      top: coords.top,
      left: coords.left,
      anchor: resolvedAnchor,
    });
  }, [containerRef, disabled, dismiss, mode, resolveAnchor]);

  useEffect(() => {
    if (disabled) {
      dismiss();
      return;
    }
    const onSelectionChange = () => {
      if (inputModeRef.current) return;
      const container = containerRef.current;
      if (!container || !readContainerSelection(container)) {
        setSnapshot(null);
      }
    };
    const onPointerUp = (event: MouseEvent) => {
      if (event.target instanceof Node && overlayRef.current?.contains(event.target)) return;
      requestAnimationFrame(readSelection);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismiss();
        return;
      }
      if (event.target instanceof Node && overlayRef.current?.contains(event.target)) return;
      if (event.shiftKey || event.key === "a" || event.key === "A") {
        requestAnimationFrame(readSelection);
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Node && overlayRef.current?.contains(event.target)) return;
      if (inputModeRef.current) dismiss();
    };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mouseup", onPointerUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mouseup", onPointerUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [disabled, dismiss, readSelection]);

  if (!snapshot) return null;

  const ownerKey = () => {
    const state = useAppStore.getState();
    return selectionQuoteOwnerKey(conversationId ?? state.conversationId, state.activeConversationDraftId);
  };

  const commitQuote = (kind: SelectionQuoteKind, comment?: string) => {
    addSelectionQuote(ownerKey(), {
      kind,
      text: snapshot.text,
      comment,
      sourceLabel: snapshot.anchor.sourceLabel,
      messageId: snapshot.anchor.messageId,
      role: snapshot.anchor.role,
      filePath: snapshot.anchor.filePath,
      startLine: snapshot.anchor.startLine,
      endLine: snapshot.anchor.endLine,
      pageNumber: snapshot.anchor.pageNumber,
      annotationNumber: snapshot.anchor.annotationNumber,
      pdfGeometry: snapshot.anchor.pdfGeometry,
      screenshotDataUrl: snapshot.anchor.screenshotDataUrl,
      screenshotWidth: snapshot.anchor.screenshotWidth,
      screenshotHeight: snapshot.anchor.screenshotHeight,
    });
    clearAllSelections(containerRef.current);
    dismiss();
    focusMainComposer();
  };

  const quoteKind: SelectionQuoteKind = mode === "file" ? "file_quote" : mode === "pdf" ? "pdf_quote" : "chat_quote";
  const commentKind: SelectionQuoteKind = mode === "file" ? "file_comment" : mode === "pdf" ? "pdf_comment" : "chat_comment";

  const handleSubmitNote = () => {
    const trimmed = note.trim();
    if (!trimmed) return;
    if (inputMode === "edit") {
      if (onInlineEdit) {
        onInlineEdit(trimmed, snapshot.text, snapshot.anchor);
      } else {
        commitQuote("file_edit", trimmed);
        return;
      }
      clearAllSelections(containerRef.current);
      dismiss();
      focusMainComposer();
      return;
    }
    commitQuote(commentKind, trimmed);
  };

  const anchorBadge = snapshot.anchor.filePath
    ? `${snapshot.anchor.filePath.split(/[\\/]/).pop()}${snapshot.anchor.startLine ? `:${snapshot.anchor.startLine}${snapshot.anchor.endLine && snapshot.anchor.endLine !== snapshot.anchor.startLine ? `-${snapshot.anchor.endLine}` : ""}` : ""}`
    : snapshot.anchor.pageNumber
      ? `P.${snapshot.anchor.pageNumber}`
      : "";

  return createPortal(
    <div
      ref={overlayRef}
      className="mc-selected-text-overlay"
      role="toolbar"
      aria-label={isEn ? "Selection actions" : "选区操作"}
      data-selected-text-overlay={mode}
      data-source-code-theme={sourceThemeStyle ? "true" : undefined}
      style={{ ...sourceThemeStyle, top: `${snapshot.top}px`, left: `${snapshot.left}px` }}
      onMouseDown={(event) => {
        if (!(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
        }
      }}
    >
      <div className="mc-selected-text-actions">
        {anchorBadge && (
          <span className="mc-selected-text-anchor-pill" title={snapshot.anchor.sourceLabel}>
            {anchorBadge}
          </span>
        )}
        <button
          type="button"
          className="mc-selected-text-btn"
          data-selection-action="add-to-chat"
          onClick={() => commitQuote(quoteKind)}
        >
          <Quote size={13} aria-hidden="true" />
          <span>{isEn ? "Add to chat" : "添加到聊天"}</span>
        </button>
        <button
          type="button"
          className="mc-selected-text-btn"
          data-selection-action="comment"
          onClick={() => { setInputMode("comment"); setNote(""); }}
        >
          <MessageSquare size={13} aria-hidden="true" />
          <span>{isEn ? "Comment" : "批注"}</span>
        </button>
        {mode === "chat" && onAskInSideChat && (
          <button
            type="button"
            className="mc-selected-text-btn"
            data-selection-action="side-chat"
            onClick={() => {
              onAskInSideChat(snapshot.text, snapshot.anchor);
              clearAllSelections(containerRef.current);
              dismiss();
            }}
          >
            <MessageCirclePlus size={13} aria-hidden="true" />
            <span>{isEn ? "Ask in side chat" : "侧聊提问"}</span>
          </button>
        )}
        {mode === "file" && snapshot.anchor.editable !== false && (
          <button
            type="button"
            className="mc-selected-text-btn"
            data-selection-action="edit"
            onClick={() => { setInputMode("edit"); setNote(""); }}
          >
            <Pencil size={13} aria-hidden="true" />
            <span>{isEn ? "Edit" : "修改"}</span>
          </button>
        )}
        <button
          type="button"
          className="mc-selected-text-btn"
          data-selection-action="copy"
          aria-label={isEn ? "Copy selection" : "复制选中文本"}
          onClick={() => {
            void copyText(snapshot.text, isEn ? "Selected text" : "选中文本");
            dismiss();
          }}
        >
          <Copy size={13} aria-hidden="true" />
          <span>{isEn ? "Copy" : "复制"}</span>
        </button>
      </div>
      {inputMode && (
        <div className="mc-selected-text-input-row">
          <input
            type="text"
            autoFocus
            className="mc-selected-text-input"
            aria-label={inputMode === "edit"
              ? (isEn ? "Describe the edit" : "描述修改内容")
              : (isEn ? "Add a comment" : "添加批注说明")}
            placeholder={inputMode === "edit"
              ? (isEn ? "Describe the edit…" : "描述需要修改的内容…")
              : (isEn ? "Add comment for this selection…" : "输入针对此选区的批注…")}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                dismiss();
              } else if (event.key === "Enter") {
                event.preventDefault();
                handleSubmitNote();
              }
            }}
          />
          <button
            type="button"
            className="mc-selected-text-submit"
            disabled={!note.trim()}
            onClick={handleSubmitNote}
          >
            {inputMode === "edit" ? (isEn ? "Apply" : "应用") : (isEn ? "Add" : "添加")}
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}

export function SelectionQuoteStrip({ ownerKey }: { ownerKey: string }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const items = useSelectionQuoteStore(selectSelectionQuotes(ownerKey));
  if (items.length === 0) return null;

  const chipLabel = (item: SelectionQuoteItem): string => {
    if (typeof item.pageNumber === "number") {
      const base = item.sourceLabel || item.filePath?.split(/[\\/]/).pop() || "PDF";
      const prefix = typeof item.annotationNumber === "number" ? `#${item.annotationNumber} · ` : "";
      const geom = item.pdfGeometry
        ? item.pdfGeometry.kind === "region" && item.pdfGeometry.pageRect
          ? isEn
            ? ` · Region ${Math.round(item.pdfGeometry.pageRect.width)}×${Math.round(item.pdfGeometry.pageRect.height)}`
            : ` · 区域 ${Math.round(item.pdfGeometry.pageRect.width)}×${Math.round(item.pdfGeometry.pageRect.height)}`
          : item.pdfGeometry.pagePoint
            ? isEn
              ? ` · Point (${Math.round(item.pdfGeometry.pagePoint.x)}, ${Math.round(item.pdfGeometry.pagePoint.y)})`
              : ` · 点位 (${Math.round(item.pdfGeometry.pagePoint.x)}, ${Math.round(item.pdfGeometry.pagePoint.y)})`
            : ""
        : "";
      return `${prefix}${base} · P.${item.pageNumber}${geom}`;
    }
    if (item.filePath) {
      const base = item.filePath.split(/[\\/]/).pop() || item.filePath;
      if (typeof item.startLine === "number") {
        const range = typeof item.endLine === "number" && item.endLine !== item.startLine
          ? `${item.startLine}-${item.endLine}`
          : String(item.startLine);
        return `${base}:${range}`;
      }
      return base;
    }
    return item.sourceLabel;
  };

  return (
    <div
      className="mc-selection-quote-strip"
      role="list"
      aria-label={isEn ? "Selected quotes and annotations" : "已选引用与批注"}
      data-testid="selection-quote-strip"
    >
      {items.map((item) => (
        <div
          key={item.id}
          className="mc-selection-quote-chip"
          role="listitem"
          data-quote-kind={item.kind}
          data-pdf-annotation-kind={item.pdfGeometry?.kind}
        >
          {item.screenshotDataUrl ? (
            <button
              type="button"
              onClick={() => focusQuotedSourceAnchor({ id: item.id, messageId: item.messageId })}
              title={isEn ? "Jump to PDF annotation" : "跳转到 PDF 批注位置"}
              style={{ border: "none", background: "transparent", padding: 0, cursor: "pointer", flexShrink: 0 }}
            >
              <img
                src={item.screenshotDataUrl}
                alt={chipLabel(item)}
                data-testid="selection-quote-screenshot"
                style={{
                  width: 44,
                  height: 32,
                  objectFit: "cover",
                  borderRadius: 4,
                  border: "1px solid var(--border-subtle)",
                  display: "block",
                }}
              />
            </button>
          ) : (
            <Quote size={12} aria-hidden="true" />
          )}
          <div className="mc-selection-quote-chip-body">
            <span className="mc-selection-quote-chip-source">{chipLabel(item)}</span>
            {item.text && (
              <span className="mc-selection-quote-chip-text" title={item.text}>
                “{item.text.length > 72 ? `${item.text.slice(0, 72)}…` : item.text}”
              </span>
            )}
            {item.comment && (
              <span className="mc-selection-quote-chip-comment" title={item.comment}>
                {item.kind === "file_edit"
                  ? (isEn ? `Edit: ${item.comment}` : `修改：${item.comment}`)
                  : (isEn ? `Note: ${item.comment}` : `批注：${item.comment}`)}
              </span>
            )}
          </div>
          <button
            type="button"
            className="mc-selection-quote-chip-remove"
            aria-label={isEn ? "Remove quote" : "移除引用"}
            onClick={() => removeSelectionQuote(ownerKey, item.id)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}
