import { useI18n } from "../i18n";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Crosshair,
  Minus,
  PanelLeft,
  Pencil,
  Plus,
  RotateCw,
  ScanLine,
  Search,
  Trash2,
  TriangleAlert,
  X,
} from "../lib/icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import * as pdfjsViewer from "pdfjs-dist/web/pdf_viewer.mjs";
import type { EventBus as PdfEventBusType, PDFViewer as PdfViewerType } from "pdfjs-dist/web/pdf_viewer.mjs";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "pdfjs-dist/web/pdf_viewer.css";
import "./PdfAttachmentPreview.css";
import { withPreviewCacheBust } from "../lib/artifact-resource";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import { SelectedTextOverlay } from "../chat/SelectedTextOverlay";
import {
  addSelectionQuote,
  removeSelectionQuote,
  selectSelectionQuotes,
  selectionQuoteOwnerKey,
  useSelectionQuoteStore,
  type PdfAnnotationGeometry,
  type SelectionQuoteItem,
} from "../chat/selection-quote-store";
import { useAppStore } from "../stores";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type PdfStatus = "loading" | "ready" | "error";

export interface PdfFindState {
  current: number;
  total: number;
  pending: boolean;
  query: string;
  pageNumber?: number;
}

export interface PdfFindCommand {
  nonce: number;
  action: "open" | "search" | "next" | "prev" | "close";
  query?: string;
}

export interface PdfAttachmentPreviewProps {
  url: string;
  name: string;
  onRetry?: () => void;
  filePath?: string | null;
  conversationId?: string | null;
  annotationsEnabled?: boolean;
  onSourceClick?: (pageNumber: number, xPt: number, yPt: number) => void;
  sourceClickRequiresModifier?: boolean;
  externalFindControlled?: boolean;
  findCommand?: PdfFindCommand | null;
  onFindStateChange?: (state: PdfFindState) => void;
}

interface PageSize {
  width: number;
  height: number;
}

interface PdfTextMatchHit {
  pageNumber: number;
  matchIndexOnPage: number;
  startOffset: number;
  length: number;
  globalIndex: number;
}

interface PdfAnnotationDraft {
  pageNumber: number;
  geometry: PdfAnnotationGeometry;
  nearbyText?: string;
}

interface PdfDragState {
  pointerId: number;
  startPt: { x: number; y: number };
  currentPt: { x: number; y: number };
  clientStart: { x: number; y: number };
  clientCurrent: { x: number; y: number };
}

interface MountedPdfPage {
  pageNumber: number;
  element: HTMLElement;
}

const DEFAULT_PAGE_SIZE: PageSize = { width: 612, height: 792 };
const MAX_CONCURRENT_THUMBNAIL_RENDERS = 3;
const FALLBACK_THUMBNAIL_WINDOW = 6;
const ANNOTATION_DRAG_THRESHOLD_PX = 6;

const isMacPlatform = (): boolean =>
  typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");

// ---------------------------------------------------------------------------
// Bounded concurrency queue for lazy PDF thumbnail rendering (FE-014)
// ---------------------------------------------------------------------------

class ThumbnailRenderQueue {
  private active = 0;
  private readonly queue: Array<{
    cancelled: boolean;
    run: () => Promise<void>;
  }> = [];

  constructor(private readonly maxConcurrency: number) {}

  enqueue(task: () => Promise<void>): () => void {
    const entry = { cancelled: false, run: task };
    this.queue.push(entry);
    this.pump();
    return () => {
      entry.cancelled = true;
      const idx = this.queue.indexOf(entry);
      if (idx >= 0) this.queue.splice(idx, 1);
    };
  }

  private pump(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.cancelled) continue;
      this.active += 1;
      void Promise.resolve()
        .then(() => {
          if (!next.cancelled) return next.run();
          return undefined;
        })
        .catch(() => {})
        .finally(() => {
          this.active = Math.max(0, this.active - 1);
          this.pump();
        });
    }
  }
}

function PdfThumbnailItem({
  document: pdfDocument,
  pageNumber,
  active,
  activePageNumber,
  scrollRoot,
  renderQueue,
  onSelect,
}: {
  document: PDFDocumentProxy | null;
  pageNumber: number;
  active: boolean;
  activePageNumber: number;
  scrollRoot: HTMLElement | null;
  renderQueue: ThumbnailRenderQueue;
  onSelect: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hasIO = typeof IntersectionObserver !== "undefined";
  const [visible, setVisible] = useState<boolean>(() =>
    !hasIO && Math.abs(pageNumber - activePageNumber) <= FALLBACK_THUMBNAIL_WINDOW,
  );
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    if (!hasIO) {
      setVisible(Math.abs(pageNumber - activePageNumber) <= FALLBACK_THUMBNAIL_WINDOW);
      return;
    }
    const el = buttonRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        setVisible(Boolean(entry && (entry.isIntersecting || entry.intersectionRatio > 0)));
      },
      { root: scrollRoot, rootMargin: "160px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasIO, pageNumber, activePageNumber, scrollRoot]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!visible || !pdfDocument || typeof pdfDocument.getPage !== "function") {
      if (!visible && canvas) {
        canvas.width = 0;
        canvas.height = 0;
        setRendered(false);
      }
      return;
    }
    setRendered(false);
    let cancelled = false;
    let cancelRender: (() => void) | undefined;
    const cancelQueued = renderQueue.enqueue(async () => {
      if (cancelled) return;
      const page = await pdfDocument.getPage(pageNumber);
      if (cancelled || !canvasRef.current) return;
      const targetCanvas = canvasRef.current;
      const context = targetCanvas.getContext("2d", { alpha: false });
      if (!context || typeof page.getViewport !== "function" || typeof page.render !== "function") return;
      const base = page.getViewport({ scale: 1 });
      const scale = base.width > 0 ? 76 / base.width : 0.2;
      const viewport = page.getViewport({ scale });
      targetCanvas.width = Math.max(1, Math.floor(viewport.width));
      targetCanvas.height = Math.max(1, Math.floor(viewport.height));
      const renderTask = page.render({ canvasContext: context, viewport });
      cancelRender = () => renderTask.cancel?.();
      await renderTask.promise;
      if (!cancelled) setRendered(true);
    });
    return () => {
      cancelled = true;
      cancelQueued();
      cancelRender?.();
    };
  }, [pdfDocument, pageNumber, visible, renderQueue]);

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={`pdf-thumbnail-${pageNumber}`}
      data-active={active ? "true" : undefined}
      data-thumbnail-rendered={rendered ? "true" : undefined}
      aria-current={active ? "page" : undefined}
      aria-label={`P.${pageNumber}`}
      onClick={onSelect}
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 4,
        padding: 6,
        borderRadius: 6,
        border: `1.5px solid ${active ? "var(--accent-primary)" : "var(--border-subtle)"}`,
        background: active ? "var(--surface-active, var(--surface-soft))" : "transparent",
        cursor: "pointer",
        width: "100%",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          width: 76,
          minHeight: 96,
          background: "#fff",
          borderRadius: 3,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
          boxShadow: "0 1px 2px rgba(0, 0, 0, 0.12)",
        }}
      >
        <canvas ref={canvasRef} style={{ display: rendered ? "block" : "none", maxWidth: "100%", height: "auto" }} />
        {!rendered && <span style={{ fontSize: 11, color: "#666" }}>{pageNumber}</span>}
      </div>
      <span style={{ fontSize: 11, color: active ? "var(--accent-primary)" : "var(--text-muted)", fontVariantNumeric: "tabular-nums" }}>
        {pageNumber}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// PDF Annotation Screenshot Crop & Numbered Badge Renderer (FE-002)
// Mirrors Codex Desktop 135668.a0a1a69e8c.js crop + numbered badge pipeline.
// ---------------------------------------------------------------------------

function clampRectToPage(
  rect: { x: number; y: number; width: number; height: number },
  pageSize: PageSize,
): { x: number; y: number; width: number; height: number } {
  const maxW = Math.max(1, pageSize.width);
  const maxH = Math.max(1, pageSize.height);
  const x = Math.max(0, Math.min(maxW - 1, rect.x));
  const y = Math.max(0, Math.min(maxH - 1, rect.y));
  const right = Math.max(x + 1, Math.min(maxW, rect.x + rect.width));
  const bottom = Math.max(y + 1, Math.min(maxH, rect.y + rect.height));
  return { x, y, width: right - x, height: bottom - y };
}

function drawAnnotationNumberBadge(
  ctx: CanvasRenderingContext2D,
  label: string,
  cx: number,
  cy: number,
): void {
  const radius = 12;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#ef4444";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 13px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, cx, cy);
  ctx.restore();
}

async function capturePdfAnnotationScreenshot({
  pdfDocument,
  pageElement,
  pageNumber,
  geometry,
  annotationNumber,
}: {
  pdfDocument: PDFDocumentProxy | null;
  pageElement: HTMLElement | null;
  pageNumber: number;
  geometry: PdfAnnotationGeometry;
  annotationNumber: number;
}): Promise<{ dataUrl: string; width: number; height: number } | undefined> {
  const { pageSize } = geometry;
  const rawCrop = geometry.kind === "region" && geometry.pageRect
    ? (() => {
        const pad = Math.max(24, Math.min(72, 0.25 * Math.min(geometry.pageRect.width, geometry.pageRect.height)));
        return {
          x: geometry.pageRect.x - pad,
          y: geometry.pageRect.y - pad,
          width: geometry.pageRect.width + pad * 2,
          height: geometry.pageRect.height + pad * 2,
        };
      })()
    : (() => {
        const pt = geometry.pagePoint ?? { x: pageSize.width / 2, y: pageSize.height / 2 };
        return { x: pt.x - 180, y: pt.y - 120, width: 360, height: 240 };
      })();

  const crop = clampRectToPage(rawCrop, pageSize);
  const scale = Math.min(2, Math.max(1, 1200 / Math.max(1, crop.width)));

  try {
    let sourceCanvas: HTMLCanvasElement | null = null;
    let sourceScaleX = scale;
    let sourceScaleY = scale;

    if (pdfDocument && typeof pdfDocument.getPage === "function") {
      try {
        const page: PDFPageProxy = await pdfDocument.getPage(pageNumber);
        if (typeof page.getViewport === "function" && typeof page.render === "function") {
          const renderCanvas = document.createElement("canvas");
          const viewport = page.getViewport({ scale });
          renderCanvas.width = Math.max(1, Math.ceil(viewport.width));
          renderCanvas.height = Math.max(1, Math.ceil(viewport.height));
          const renderCtx = renderCanvas.getContext("2d");
          if (renderCtx) {
            const task = page.render({ canvasContext: renderCtx, viewport });
            await task.promise;
            sourceCanvas = renderCanvas;
            sourceScaleX = renderCanvas.width / Math.max(1, pageSize.width);
            sourceScaleY = renderCanvas.height / Math.max(1, pageSize.height);
          }
        }
      } catch {
        // Fall through to rendered page canvas if available.
      }
    }

    if (!sourceCanvas && pageElement) {
      const existingCanvas = pageElement.querySelector<HTMLCanvasElement>(".canvasWrapper canvas, canvas");
      if (existingCanvas && existingCanvas.width > 0 && existingCanvas.height > 0) {
        sourceCanvas = existingCanvas;
        sourceScaleX = existingCanvas.width / Math.max(1, pageSize.width);
        sourceScaleY = existingCanvas.height / Math.max(1, pageSize.height);
      }
    }

    const cropCanvas = document.createElement("canvas");
    cropCanvas.width = Math.max(1, Math.ceil(crop.width * scale));
    cropCanvas.height = Math.max(1, Math.ceil(crop.height * scale));
    const cropCtx = cropCanvas.getContext("2d");
    if (!cropCtx) return undefined;

    cropCtx.fillStyle = "#ffffff";
    cropCtx.fillRect(0, 0, cropCanvas.width, cropCanvas.height);

    if (sourceCanvas) {
      cropCtx.drawImage(
        sourceCanvas,
        crop.x * sourceScaleX,
        crop.y * sourceScaleY,
        crop.width * sourceScaleX,
        crop.height * sourceScaleY,
        0,
        0,
        cropCanvas.width,
        cropCanvas.height,
      );
    }

    cropCtx.save();
    cropCtx.strokeStyle = "#ef4444";
    cropCtx.fillStyle = "rgba(239, 68, 68, 0.12)";
    cropCtx.lineWidth = 3;
    const label = String(annotationNumber);
    if (geometry.kind === "region" && geometry.pageRect) {
      const rx = (geometry.pageRect.x - crop.x) * scale;
      const ry = (geometry.pageRect.y - crop.y) * scale;
      const rw = geometry.pageRect.width * scale;
      const rh = geometry.pageRect.height * scale;
      cropCtx.fillRect(rx, ry, rw, rh);
      cropCtx.strokeRect(rx, ry, rw, rh);
      drawAnnotationNumberBadge(
        cropCtx,
        label,
        Math.min(cropCanvas.width - 14, Math.max(14, rx + rw)),
        Math.min(cropCanvas.height - 14, Math.max(14, ry)),
      );
    } else if (geometry.pagePoint) {
      const px = (geometry.pagePoint.x - crop.x) * scale;
      const py = (geometry.pagePoint.y - crop.y) * scale;
      drawAnnotationNumberBadge(
        cropCtx,
        label,
        Math.min(cropCanvas.width - 14, Math.max(14, px)),
        Math.min(cropCanvas.height - 14, Math.max(14, py)),
      );
    }
    cropCtx.restore();

    const dataUrl = cropCanvas.toDataURL("image/png");
    if (!dataUrl || !dataUrl.startsWith("data:image/")) return undefined;
    return {
      dataUrl,
      width: cropCanvas.width,
      height: cropCanvas.height,
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Text-layer DOM highlight helpers for PDF Find (FE-003)
// ---------------------------------------------------------------------------

function clearPdfFindMarks(root: HTMLElement | null): void {
  if (!root) return;
  const marks = root.querySelectorAll<HTMLElement>("mark.pdfFindMatch");
  const touchedParents = new Set<Node>();
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
    touchedParents.add(parent);
  });
  touchedParents.forEach((parent) => {
    if ("normalize" in parent && typeof parent.normalize === "function") {
      parent.normalize();
    }
  });
}

function highlightPageTextMatches(
  pageElement: HTMLElement,
  query: string,
  activeMatchIndexOnPage: number | null,
): HTMLElement | null {
  clearPdfFindMarks(pageElement);
  const needle = query.toLocaleLowerCase();
  if (!needle) return null;

  const searchRoot = pageElement.querySelector<HTMLElement>(".textLayer") ?? pageElement;
  const textNodes: Text[] = [];
  const walker = document.createTreeWalker(searchRoot, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const parentEl = node.parentElement;
    if (
      node.nodeValue
      && parentEl
      && !parentEl.closest("[data-pdf-annotation-ui], .mc-pdf-comment-layer")
    ) {
      textNodes.push(node as Text);
    }
    node = walker.nextNode();
  }

  let matchCounter = 0;
  let activeMark: HTMLElement | null = null;
  for (const textNode of textNodes) {
    const raw = textNode.nodeValue ?? "";
    const lower = raw.toLocaleLowerCase();
    if (!lower.includes(needle)) continue;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    let idx = lower.indexOf(needle, cursor);
    while (idx >= 0) {
      if (idx > cursor) {
        frag.appendChild(document.createTextNode(raw.slice(cursor, idx)));
      }
      const mark = document.createElement("mark");
      mark.className = "pdfFindMatch";
      mark.setAttribute("data-pdf-find-match", "true");
      mark.textContent = raw.slice(idx, idx + query.length);
      if (activeMatchIndexOnPage !== null && matchCounter === activeMatchIndexOnPage) {
        mark.setAttribute("data-active", "true");
        activeMark = mark;
      }
      frag.appendChild(mark);
      matchCounter += 1;
      cursor = idx + query.length;
      idx = lower.indexOf(needle, cursor);
    }
    if (cursor < raw.length) {
      frag.appendChild(document.createTextNode(raw.slice(cursor)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }
  return activeMark;
}

// ---------------------------------------------------------------------------
// Per-page interactive PDF Point & Region Annotation Layer (FE-002)
// ---------------------------------------------------------------------------

function PdfPageAnnotationLayer({
  pageNumber,
  pageElement,
  pageSize,
  annotationMode,
  items,
  draft,
  editingId,
  highlightedId,
  isEn,
  onDraftCreate,
  onDraftCancel,
  onDraftSubmit,
  onEditOpen,
  onEditClose,
  onEditSave,
  onDeleteItem,
  onRegisterMarker,
}: {
  pageNumber: number;
  pageElement: HTMLElement;
  pageSize: PageSize;
  annotationMode: boolean;
  items: SelectionQuoteItem[];
  draft: PdfAnnotationDraft | null;
  editingId: string | null;
  highlightedId: string | null;
  isEn: boolean;
  onDraftCreate: (draft: PdfAnnotationDraft) => void;
  onDraftCancel: () => void;
  onDraftSubmit: (draft: PdfAnnotationDraft, comment: string) => Promise<void>;
  onEditOpen: (id: string, trigger?: HTMLElement | null) => void;
  onEditClose: (options?: { deleted?: boolean }) => void;
  onEditSave: (id: string, comment: string) => void;
  onDeleteItem: (id: string) => void;
  onRegisterMarker?: (id: string, element: HTMLElement | null) => void;
}) {
  const [drag, setDrag] = useState<PdfDragState | null>(null);
  const [draftComment, setDraftComment] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState("");
  const editInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraftComment("");
    setSubmitting(false);
  }, [draft]);

  useEffect(() => {
    if (!editingId) {
      setEditBody("");
      return;
    }
    const target = items.find((item) => item.id === editingId);
    setEditBody(target?.comment ?? "");
  }, [editingId, items]);

  useEffect(() => {
    if (!editingId) return;
    queueMicrotask(() => {
      editInputRef.current?.focus({ preventScroll: true });
    });
  }, [editingId]);

  const clientToPagePoint = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = pageElement.getBoundingClientRect();
    const w = rect.width > 0 ? rect.width : pageSize.width;
    const h = rect.height > 0 ? rect.height : pageSize.height;
    const relX = rect.width > 0 ? (clientX - rect.left) / w : clientX / w;
    const relY = rect.height > 0 ? (clientY - rect.top) / h : clientY / h;
    return {
      x: Math.round(Math.max(0, Math.min(pageSize.width, relX * pageSize.width)) * 100) / 100,
      y: Math.round(Math.max(0, Math.min(pageSize.height, relY * pageSize.height)) * 100) / 100,
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!annotationMode || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest("[data-pdf-annotation-ui]")) return;
    event.preventDefault();
    event.stopPropagation();
    window.getSelection?.()?.removeAllRanges();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // jsdom does not implement pointer capture
    }
    const pt = clientToPagePoint(event.clientX, event.clientY);
    setDrag({
      pointerId: event.pointerId,
      startPt: pt,
      currentPt: pt,
      clientStart: { x: event.clientX, y: event.clientY },
      clientCurrent: { x: event.clientX, y: event.clientY },
    });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const pt = clientToPagePoint(event.clientX, event.clientY);
    setDrag((prev) =>
      prev
        ? {
            ...prev,
            currentPt: pt,
            clientCurrent: { x: event.clientX, y: event.clientY },
          }
        : null,
    );
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // ignore in jsdom
    }
    const endPt = clientToPagePoint(event.clientX, event.clientY);
    const dxPx = event.clientX - drag.clientStart.x;
    const dyPx = event.clientY - drag.clientStart.y;
    const distPx = Math.hypot(dxPx, dyPx);
    const dxPt = Math.abs(endPt.x - drag.startPt.x);
    const dyPt = Math.abs(endPt.y - drag.startPt.y);

    setDrag(null);
    if (distPx >= ANNOTATION_DRAG_THRESHOLD_PX || Math.hypot(dxPt, dyPt) >= ANNOTATION_DRAG_THRESHOLD_PX) {
      const rx = Math.min(drag.startPt.x, endPt.x);
      const ry = Math.min(drag.startPt.y, endPt.y);
      const rw = Math.max(4, Math.abs(endPt.x - drag.startPt.x));
      const rh = Math.max(4, Math.abs(endPt.y - drag.startPt.y));
      onDraftCreate({
        pageNumber,
        geometry: {
          kind: "region",
          pageRect: { x: rx, y: ry, width: rw, height: rh },
          pageSize,
        },
      });
    } else {
      onDraftCreate({
        pageNumber,
        geometry: {
          kind: "point",
          pagePoint: endPt,
          pageSize,
        },
      });
    }
  };

  const toPctX = (x: number, size: PageSize) => `${(x / Math.max(1, size.width)) * 100}%`;
  const toPctY = (y: number, size: PageSize) => `${(y / Math.max(1, size.height)) * 100}%`;

  const dragRect = drag && (
    Math.hypot(drag.clientCurrent.x - drag.clientStart.x, drag.clientCurrent.y - drag.clientStart.y) >= ANNOTATION_DRAG_THRESHOLD_PX
    || Math.hypot(drag.currentPt.x - drag.startPt.x, drag.currentPt.y - drag.startPt.y) >= ANNOTATION_DRAG_THRESHOLD_PX
  )
    ? {
        x: Math.min(drag.startPt.x, drag.currentPt.x),
        y: Math.min(drag.startPt.y, drag.currentPt.y),
        width: Math.abs(drag.currentPt.x - drag.startPt.x),
        height: Math.abs(drag.currentPt.y - drag.startPt.y),
      }
    : null;

  const editingItem = editingId ? items.find((item) => item.id === editingId) ?? null : null;
  const hoveredItem = hoveredId && hoveredId !== editingId ? items.find((item) => item.id === hoveredId) ?? null : null;

  const popoverAnchorFor = (geom: PdfAnnotationGeometry): { left: string; top: string } => {
    if (geom.kind === "region" && geom.pageRect) {
      const leftRatio = Math.min(0.65, geom.pageRect.x / Math.max(1, geom.pageSize.width));
      const topRatio = Math.min(0.82, (geom.pageRect.y + geom.pageRect.height) / Math.max(1, geom.pageSize.height));
      return { left: `${Math.max(2, leftRatio * 100)}%`, top: `${Math.max(4, topRatio * 100)}%` };
    }
    const pt = geom.pagePoint ?? { x: geom.pageSize.width / 2, y: geom.pageSize.height / 2 };
    const leftRatio = Math.min(0.65, pt.x / Math.max(1, geom.pageSize.width));
    const topRatio = Math.min(0.82, pt.y / Math.max(1, geom.pageSize.height));
    return { left: `${Math.max(2, leftRatio * 100)}%`, top: `${Math.max(4, topRatio * 100)}%` };
  };

  return (
    <div
      className="mc-pdf-comment-layer"
      data-testid="artifact-pdf-comment-layer"
      data-page-number={pageNumber}
      data-annotation-mode={annotationMode ? "true" : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={() => setDrag(null)}
    >
      {dragRect && (
        <div
          className="mc-pdf-annotation-drag-rect"
          data-testid="pdf-annotation-drag-rect"
          style={{
            left: toPctX(dragRect.x, pageSize),
            top: toPctY(dragRect.y, pageSize),
            width: toPctX(dragRect.width, pageSize),
            height: toPctY(dragRect.height, pageSize),
          }}
        />
      )}

      {items.map((item, idx) => {
        const geom = item.pdfGeometry;
        if (!geom) return null;
        const badgeLabel = String(item.annotationNumber ?? idx + 1);
        const isHighlighted = highlightedId === item.id;
        if (geom.kind === "region" && geom.pageRect) {
          return (
            <div
              key={item.id}
              ref={(el) => onRegisterMarker?.(item.id, el)}
              data-pdf-annotation-ui="true"
              data-testid={`pdf-annotation-region-${item.id}`}
              data-highlighted={isHighlighted ? "true" : undefined}
              className="mc-pdf-annotation-region"
              role="button"
              tabIndex={0}
              aria-label={isEn ? `Region annotation #${badgeLabel}` : `区域批注 #${badgeLabel}`}
              style={{
                left: toPctX(geom.pageRect.x, geom.pageSize),
                top: toPctY(geom.pageRect.y, geom.pageSize),
                width: toPctX(geom.pageRect.width, geom.pageSize),
                height: toPctY(geom.pageRect.height, geom.pageSize),
              }}
              onMouseEnter={() => setHoveredId(item.id)}
              onMouseLeave={() => setHoveredId((prev) => (prev === item.id ? null : prev))}
              onClick={(event) => {
                event.stopPropagation();
                onEditOpen(item.id, event.currentTarget);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  onEditOpen(item.id, event.currentTarget);
                }
              }}
            >
              <span className="mc-pdf-annotation-region-badge">{badgeLabel}</span>
            </div>
          );
        }
        if (geom.pagePoint) {
          return (
            <button
              key={item.id}
              ref={(el) => onRegisterMarker?.(item.id, el)}
              type="button"
              data-pdf-annotation-ui="true"
              data-testid={`pdf-annotation-marker-${item.id}`}
              data-highlighted={isHighlighted ? "true" : undefined}
              className="mc-pdf-annotation-point"
              aria-label={isEn ? `Point annotation #${badgeLabel}` : `点位批注 #${badgeLabel}`}
              style={{
                left: toPctX(geom.pagePoint.x, geom.pageSize),
                top: toPctY(geom.pagePoint.y, geom.pageSize),
              }}
              onMouseEnter={() => setHoveredId(item.id)}
              onMouseLeave={() => setHoveredId((prev) => (prev === item.id ? null : prev))}
              onClick={(event) => {
                event.stopPropagation();
                onEditOpen(item.id, event.currentTarget);
              }}
            >
              {badgeLabel}
            </button>
          );
        }
        return null;
      })}

      {hoveredItem?.pdfGeometry && (
        <div
          className="mc-pdf-annotation-hover-tip"
          data-testid="pdf-annotation-hover-tip"
          style={popoverAnchorFor(hoveredItem.pdfGeometry)}
        >
          {hoveredItem.comment || hoveredItem.text}
        </div>
      )}

      {draft && draft.pageNumber === pageNumber && (
        <>
          {draft.geometry.kind === "region" && draft.geometry.pageRect && (
            <div
              className="mc-pdf-annotation-drag-rect"
              style={{
                left: toPctX(draft.geometry.pageRect.x, draft.geometry.pageSize),
                top: toPctY(draft.geometry.pageRect.y, draft.geometry.pageSize),
                width: toPctX(draft.geometry.pageRect.width, draft.geometry.pageSize),
                height: toPctY(draft.geometry.pageRect.height, draft.geometry.pageSize),
              }}
            />
          )}
          {draft.geometry.kind === "point" && draft.geometry.pagePoint && (
            <span
              className="mc-pdf-annotation-point"
              style={{
                left: toPctX(draft.geometry.pagePoint.x, draft.geometry.pageSize),
                top: toPctY(draft.geometry.pagePoint.y, draft.geometry.pageSize),
                pointerEvents: "none",
              }}
            >
              +
            </span>
          )}
          <div
            className="mc-pdf-annotation-popover"
            role="dialog"
            aria-label={isEn ? "Add PDF annotation" : "添加 PDF 批注"}
            data-pdf-annotation-ui="true"
            data-testid="pdf-annotation-editor"
            style={popoverAnchorFor(draft.geometry)}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (isImeComposingEvent(event)) {
                if (event.key === "Escape") event.stopPropagation();
                return;
              }
              if (event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                onDraftCancel();
              }
            }}
          >
            <div style={{ fontWeight: 600, fontSize: 11 }}>
              {draft.geometry.kind === "region"
                ? (isEn ? `Region annotation · P.${pageNumber}` : `矩形区域批注 · 第 ${pageNumber} 页`)
                : (isEn ? `Point annotation · P.${pageNumber}` : `点位批注 · 第 ${pageNumber} 页`)}
            </div>
            <input
              type="text"
              autoFocus
              aria-label={isEn ? "PDF annotation comment" : "PDF 批注内容"}
              placeholder={isEn ? "Add comment for this PDF area…" : "输入针对此 PDF 位置的批注…"}
              value={draftComment}
              onChange={(event) => setDraftComment(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposingEvent(event)) return;
                if (event.key === "Enter" && draftComment.trim() && !submitting) {
                  event.preventDefault();
                  setSubmitting(true);
                  void onDraftSubmit(draft, draftComment.trim()).finally(() => setSubmitting(false));
                }
              }}
            />
            <div className="mc-pdf-annotation-popover-actions">
              <button type="button" className="mc-pdf-scale" onClick={onDraftCancel}>
                {isEn ? "Cancel" : "取消"}
              </button>
              <button
                type="button"
                className="mc-pdf-scale"
                disabled={!draftComment.trim() || submitting}
                onClick={() => {
                  if (!draftComment.trim() || submitting) return;
                  setSubmitting(true);
                  void onDraftSubmit(draft, draftComment.trim()).finally(() => setSubmitting(false));
                }}
              >
                {submitting ? (isEn ? "Saving…" : "保存中…") : (isEn ? "Add" : "添加")}
              </button>
            </div>
          </div>
        </>
      )}

      {editingItem?.pdfGeometry && (
        <div
          className="mc-pdf-annotation-popover"
          role="dialog"
          aria-label={isEn ? "Edit PDF annotation" : "编辑 PDF 批注"}
          data-pdf-annotation-ui="true"
          data-testid="pdf-annotation-edit-popover"
          style={popoverAnchorFor(editingItem.pdfGeometry)}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.key === "Escape" && !event.defaultPrevented) {
              event.preventDefault();
              event.stopPropagation();
              onEditClose();
            }
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
            <strong>#{editingItem.annotationNumber ?? "?"} · P.{pageNumber}</strong>
            <button
              type="button"
              className="mc-pdf-icon-button"
              aria-label={isEn ? "Delete annotation" : "删除批注"}
              onClick={() => {
                onDeleteItem(editingItem.id);
                onEditClose({ deleted: true });
              }}
            >
              <Trash2 size={12} />
            </button>
          </div>
          {editingItem.screenshotDataUrl && (
            <img
              src={editingItem.screenshotDataUrl}
              alt={editingItem.sourceLabel}
              style={{ width: "100%", maxHeight: 96, objectFit: "contain", borderRadius: 4, border: "1px solid var(--border-subtle)" }}
            />
          )}
          <input
            ref={editInputRef}
            type="text"
            aria-label={isEn ? "Edit annotation comment" : "编辑批注内容"}
            value={editBody}
            onChange={(event) => setEditBody(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposingEvent(event)) return;
              if (event.key === "Enter" && editBody.trim()) {
                event.preventDefault();
                onEditSave(editingItem.id, editBody.trim());
                onEditClose();
              }
            }}
          />
          <div className="mc-pdf-annotation-popover-actions">
            <button type="button" className="mc-pdf-scale" onClick={() => onEditClose()}>
              {isEn ? "Close" : "关闭"}
            </button>
            <button
              type="button"
              className="mc-pdf-scale"
              disabled={!editBody.trim()}
              onClick={() => {
                if (!editBody.trim()) return;
                onEditSave(editingItem.id, editBody.trim());
                onEditClose();
              }}
            >
              <Pencil size={12} />
              {isEn ? "Save" : "保存"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main PdfAttachmentPreview Component (FE-001 + FE-002 + FE-003 + FE-014)
// ---------------------------------------------------------------------------

export const PdfAttachmentPreview = ({
  url,
  name,
  onRetry,
  filePath = null,
  conversationId = null,
  annotationsEnabled = true,
  onSourceClick,
  sourceClickRequiresModifier = false,
  externalFindControlled = false,
  findCommand = null,
  onFindStateChange,
}: PdfAttachmentPreviewProps) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const rootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);

  const pdfViewerRef = useRef<PdfViewerType | null>(null);
  const eventBusRef = useRef<PdfEventBusType | null>(null);
  const findControllerRef = useRef<unknown>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const docEpochRef = useRef<number>(0);
  const pageViewportSizesRef = useRef<Map<number, PageSize>>(new Map());
  const thumbnailQueueRef = useRef<ThumbnailRenderQueue>(new ThumbnailRenderQueue(MAX_CONCURRENT_THUMBNAIL_RENDERS));

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [thumbnailsOpen, setThumbnailsOpen] = useState(false);
  const [status, setStatus] = useState<PdfStatus>("loading");
  const [error, setError] = useState("");
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [pageCount, setPageCount] = useState(0);
  const [scale, setScale] = useState("page-width");
  const [retryNonce, setRetryNonce] = useState(0);
  const [mountedPages, setMountedPages] = useState<MountedPdfPage[]>([]);

  // FE-002: PDF Point & Region Annotations state
  const [annotationMode, setAnnotationMode] = useState(false);
  const [annotationDraft, setAnnotationDraft] = useState<PdfAnnotationDraft | null>(null);
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [highlightedAnnotationId, setHighlightedAnnotationId] = useState<string | null>(null);
  const annotationToggleRef = useRef<HTMLButtonElement | null>(null);
  const annotationMarkerRefs = useRef<Map<string, HTMLElement>>(new Map());
  const annotationReturnFocusRef = useRef<HTMLElement | null>(null);

  const registerAnnotationMarker = useCallback((id: string, element: HTMLElement | null) => {
    if (element) annotationMarkerRefs.current.set(id, element);
    else annotationMarkerRefs.current.delete(id);
  }, []);

  const captureAnnotationReturnFocus = useCallback((trigger?: HTMLElement | null) => {
    if (trigger?.isConnected && trigger !== document.body) {
      annotationReturnFocusRef.current = trigger;
      return;
    }
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active !== document.body && !active.closest(".mc-pdf-annotation-popover")) {
      annotationReturnFocusRef.current = active;
    } else if (annotationToggleRef.current?.isConnected) {
      annotationReturnFocusRef.current = annotationToggleRef.current;
    } else {
      annotationReturnFocusRef.current = null;
    }
  }, []);

  const restoreAnnotationFocus = useCallback((preferred?: HTMLElement | null) => {
    const candidates = [preferred, annotationReturnFocusRef.current, annotationToggleRef.current, rootRef.current];
    annotationReturnFocusRef.current = null;
    queueMicrotask(() => {
      for (const target of candidates) {
        if (!target?.isConnected) continue;
        if (target instanceof HTMLButtonElement && target.disabled) continue;
        target.focus({ preventScroll: true });
        return;
      }
    });
  }, []);

  const closeAnnotationDraft = useCallback(() => {
    const preferred = annotationToggleRef.current?.isConnected && !annotationToggleRef.current.disabled
      ? annotationToggleRef.current
      : annotationReturnFocusRef.current;
    setAnnotationDraft(null);
    restoreAnnotationFocus(
      annotationReturnFocusRef.current?.isConnected
        && annotationReturnFocusRef.current !== rootRef.current
        && !annotationReturnFocusRef.current.closest(".mc-pdf-annotation-popover")
        ? annotationReturnFocusRef.current
        : preferred,
    );
  }, [restoreAnnotationFocus]);

  const closeAnnotationEdit = useCallback((options?: { deleted?: boolean }) => {
    const currentId = editingAnnotationId;
    const marker = !options?.deleted && currentId ? annotationMarkerRefs.current.get(currentId) ?? null : null;
    setEditingAnnotationId(null);
    restoreAnnotationFocus(options?.deleted ? annotationToggleRef.current : marker);
  }, [editingAnnotationId, restoreAnnotationFocus]);

  // FE-003: PDF Full-text Find state
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findState, setFindState] = useState<PdfFindState>({
    current: 0,
    total: 0,
    pending: false,
    query: "",
  });
  const fallbackMatchesRef = useRef<PdfTextMatchHit[]>([]);
  const fallbackHitIndexRef = useRef<number>(0);
  const fallbackFindAbortRef = useRef<AbortController | null>(null);
  const pageTextCacheRef = useRef<Map<number, string>>(new Map());
  const activeFindQueryRef = useRef<string>("");

  const storeConversationId = useAppStore((state) => state.conversationId);
  const storeDraftId = useAppStore((state) => state.activeConversationDraftId);
  const ownerKey = useMemo(
    () => selectionQuoteOwnerKey(conversationId ?? storeConversationId, storeDraftId),
    [conversationId, storeConversationId, storeDraftId],
  );
  const allQuotes = useSelectionQuoteStore(selectSelectionQuotes(ownerKey));

  const pdfVisualAnnotations = useMemo(
    () =>
      allQuotes.filter(
        (item) =>
          Boolean(item.pdfGeometry)
          && typeof item.pageNumber === "number"
          && (item.sourceLabel === name || (filePath && item.filePath === filePath)),
      ),
    [allQuotes, name, filePath],
  );

  const nextAnnotationNumber = useMemo(() => {
    let maxNum = 0;
    for (const item of pdfVisualAnnotations) {
      if (typeof item.annotationNumber === "number" && item.annotationNumber > maxNum) {
        maxNum = item.annotationNumber;
      }
    }
    return Math.max(maxNum, pdfVisualAnnotations.length) + 1;
  }, [pdfVisualAnnotations]);

  const reportFindState = useCallback(
    (next: PdfFindState) => {
      setFindState(next);
      onFindStateChange?.(next);
    },
    [onFindStateChange],
  );

  // Discover mounted `.page[data-page-number]` nodes inside viewerRef (supports both real PDF.js & test fixtures)
  const syncMountedPages = useCallback(() => {
    const viewerEl = viewerRef.current;
    if (!viewerEl) {
      setMountedPages([]);
      return;
    }
    const pageEls = Array.from(viewerEl.querySelectorAll<HTMLElement>(".page[data-page-number]"));
    const next: MountedPdfPage[] = [];
    for (const el of pageEls) {
      const num = Number(el.dataset.pageNumber);
      if (Number.isInteger(num) && num >= 1) {
        next.push({ pageNumber: num, element: el });
      }
    }
    setMountedPages((prev) => {
      if (
        prev.length === next.length
        && prev.every((item, idx) => item.pageNumber === next[idx].pageNumber && item.element === next[idx].element)
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const viewerEl = viewerRef.current;
    if (!viewerEl) return;
    syncMountedPages();
    const observer = new MutationObserver(() => {
      syncMountedPages();
    });
    observer.observe(viewerEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-page-number"] });
    return () => observer.disconnect();
  }, [syncMountedPages, url, retryNonce]);

  const resolvePageSize = useCallback(
    (targetPageNumber: number, pageEl?: HTMLElement | null): PageSize => {
      const cached = pageViewportSizesRef.current.get(targetPageNumber);
      if (cached) return cached;
      if (pageEl) {
        const rect = pageEl.getBoundingClientRect();
        const numericScale = Number(scale);
        const factor = Number.isFinite(numericScale) && numericScale > 0 ? numericScale : 1;
        if (rect.width > 0 && rect.height > 0) {
          return { width: rect.width / factor, height: rect.height / factor };
        }
      }
      return DEFAULT_PAGE_SIZE;
    },
    [scale],
  );

  // Pre-fetch 1x viewport size for mounted pages so SyncTeX & annotation coordinates use exact PDF points
  useEffect(() => {
    if (!pdfDoc || typeof pdfDoc.getPage !== "function" || mountedPages.length === 0) return;
    let alive = true;
    for (const { pageNumber: pNum } of mountedPages) {
      if (pageViewportSizesRef.current.has(pNum)) continue;
      void pdfDoc
        .getPage(pNum)
        .then((page) => {
          if (!alive || typeof page.getViewport !== "function") return;
          const vp = page.getViewport({ scale: 1 });
          if (vp.width > 0 && vp.height > 0) {
            pageViewportSizesRef.current.set(pNum, { width: vp.width, height: vp.height });
          }
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [pdfDoc, mountedPages]);

  const goToPage = useCallback(
    (next: number) => {
      const viewer = pdfViewerRef.current;
      const total = pageCount || pdfDocRef.current?.numPages || 0;
      if (!viewer || total === 0) return;
      const bounded = Math.min(total, Math.max(1, Math.trunc(next)));
      viewer.currentPageNumber = bounded;
      setPageNumber(bounded);
      setPageInput(String(bounded));
    },
    [pageCount],
  );

  // Apply fallback DOM text-layer highlights for the active query/hit
  const applyFallbackHighlights = useCallback((query: string, activeHit: PdfTextMatchHit | null) => {
    const viewerEl = viewerRef.current;
    if (!viewerEl) return;
    const pages = Array.from(viewerEl.querySelectorAll<HTMLElement>(".page[data-page-number]"));
    let activeMark: HTMLElement | null = null;
    for (const pageEl of pages) {
      const pNum = Number(pageEl.dataset.pageNumber);
      const hitIdx = activeHit && activeHit.pageNumber === pNum ? activeHit.matchIndexOnPage : null;
      const foundMark = highlightPageTextMatches(pageEl, query, hitIdx);
      if (foundMark) activeMark = foundMark;
    }
    if (activeMark) {
      activeMark.scrollIntoView?.({ block: "center", inline: "nearest" });
    }
  }, []);

  // Re-apply fallback highlights whenever new pages mount while a search query is active
  useEffect(() => {
    const q = activeFindQueryRef.current;
    if (!q || findControllerRef.current) return;
    const matches = fallbackMatchesRef.current;
    const currentHit = matches.length > 0 ? matches[fallbackHitIndexRef.current % matches.length] : null;
    applyFallbackHighlights(q, currentHit);
  }, [mountedPages, applyFallbackHighlights]);

  const runFallbackTextSearch = useCallback(
    async (rawQuery: string, direction: "new" | "next" | "prev") => {
      const query = rawQuery;
      activeFindQueryRef.current = query;
      fallbackFindAbortRef.current?.abort();

      if (!query) {
        fallbackMatchesRef.current = [];
        fallbackHitIndexRef.current = 0;
        clearPdfFindMarks(viewerRef.current);
        reportFindState({ current: 0, total: 0, pending: false, query: "" });
        return;
      }

      if (direction !== "new" && fallbackMatchesRef.current.length > 0) {
        const total = fallbackMatchesRef.current.length;
        const delta = direction === "prev" ? -1 : 1;
        const nextIdx = (fallbackHitIndexRef.current + delta + total) % total;
        fallbackHitIndexRef.current = nextIdx;
        const hit = fallbackMatchesRef.current[nextIdx];
        goToPage(hit.pageNumber);
        applyFallbackHighlights(query, hit);
        reportFindState({
          current: nextIdx + 1,
          total,
          pending: false,
          query,
          pageNumber: hit.pageNumber,
        });
        return;
      }

      const abort = new AbortController();
      fallbackFindAbortRef.current = abort;
      const epoch = docEpochRef.current;
      reportFindState({ current: 0, total: 0, pending: true, query });

      const doc = pdfDocRef.current;
      const totalPages = doc?.numPages || pageCount || 0;
      const needle = query.toLocaleLowerCase();
      const hits: PdfTextMatchHit[] = [];

      const extractPageText = async (pNum: number): Promise<string> => {
        const cached = pageTextCacheRef.current.get(pNum);
        if (cached !== undefined) return cached;
        if (doc && typeof doc.getPage === "function") {
          try {
            const page = await doc.getPage(pNum);
            if (typeof page.getTextContent === "function") {
              const tc = await page.getTextContent();
              const combined = (tc.items || [])
                .map((item) => ("str" in item && typeof item.str === "string" ? item.str : ""))
                .join(" ");
              pageTextCacheRef.current.set(pNum, combined);
              return combined;
            }
          } catch {
            // Fall through to mounted DOM text extraction
          }
        }
        const domPage = viewerRef.current?.querySelector<HTMLElement>(`.page[data-page-number="${pNum}"]`);
        if (domPage) {
          const textRoot = domPage.querySelector<HTMLElement>(".textLayer") ?? domPage;
          const text = textRoot.textContent ?? "";
          if (text) return text;
        }
        return "";
      };

      for (let p = 1; p <= totalPages; p += 1) {
        if (abort.signal.aborted || docEpochRef.current !== epoch) return;
        const text = await extractPageText(p);
        if (abort.signal.aborted || docEpochRef.current !== epoch) return;
        const lower = text.toLocaleLowerCase();
        let from = 0;
        let pageMatchIdx = 0;
        let found = lower.indexOf(needle, from);
        while (found >= 0) {
          hits.push({
            pageNumber: p,
            matchIndexOnPage: pageMatchIdx,
            startOffset: found,
            length: query.length,
            globalIndex: hits.length,
          });
          pageMatchIdx += 1;
          from = found + Math.max(1, query.length);
          found = lower.indexOf(needle, from);
        }
      }

      if (abort.signal.aborted || docEpochRef.current !== epoch) return;
      fallbackMatchesRef.current = hits;
      fallbackHitIndexRef.current = 0;

      if (hits.length === 0) {
        clearPdfFindMarks(viewerRef.current);
        reportFindState({ current: 0, total: 0, pending: false, query });
        return;
      }

      const firstHit = hits[0];
      goToPage(firstHit.pageNumber);
      applyFallbackHighlights(query, firstHit);
      reportFindState({
        current: 1,
        total: hits.length,
        pending: false,
        query,
        pageNumber: firstHit.pageNumber,
      });
    },
    [applyFallbackHighlights, goToPage, pageCount, reportFindState],
  );

  const dispatchPdfFind = useCallback(
    (query: string, direction: "new" | "next" | "prev") => {
      activeFindQueryRef.current = query;
      const bus = eventBusRef.current;
      const controller = findControllerRef.current;
      if (bus && controller) {
        if (!query) {
          bus.dispatch("findbarclose", {});
          reportFindState({ current: 0, total: 0, pending: false, query: "" });
          return;
        }
        bus.dispatch("find", {
          source: null,
          type: direction === "new" ? "" : "again",
          query,
          caseSensitive: false,
          entireWord: false,
          highlightAll: true,
          findPrevious: direction === "prev",
          matchDiacritics: false,
        });
        return;
      }
      void runFallbackTextSearch(query, direction);
    },
    [reportFindState, runFallbackTextSearch],
  );

  const closePdfFind = useCallback(() => {
    activeFindQueryRef.current = "";
    fallbackFindAbortRef.current?.abort();
    fallbackMatchesRef.current = [];
    fallbackHitIndexRef.current = 0;
    setFindOpen(false);
    setFindQuery("");
    if (eventBusRef.current && findControllerRef.current) {
      eventBusRef.current.dispatch("findbarclose", {});
    }
    clearPdfFindMarks(viewerRef.current);
    reportFindState({ current: 0, total: 0, pending: false, query: "" });
  }, [reportFindState]);

  // Synchronize external find commands (e.g. from FileViewerPanel) so PDF search uses a single source of truth
  useEffect(() => {
    if (!findCommand) return;
    if (findCommand.action === "close") {
      closePdfFind();
      return;
    }
    if (findCommand.action === "open") {
      if (!externalFindControlled) {
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus({ preventScroll: true });
          findInputRef.current?.select();
        });
      }
      return;
    }
    if (status !== "ready") return;
    if (findCommand.action === "search") {
      const nextQuery = findCommand.query ?? "";
      setFindQuery(nextQuery);
      dispatchPdfFind(nextQuery, "new");
      return;
    }
    if (findCommand.action === "next" || findCommand.action === "prev") {
      const targetQuery = findCommand.query !== undefined ? findCommand.query : activeFindQueryRef.current;
      if (targetQuery) {
        dispatchPdfFind(targetQuery, findCommand.action);
      }
    }
  }, [findCommand, status, externalFindControlled, closePdfFind, dispatchPdfFind]);

  // Primary PDF.js document & viewer lifecycle
  useEffect(() => {
    const container = containerRef.current!;
    const viewerElement = viewerRef.current!;
    const currentEpoch = ++docEpochRef.current;

    setStatus("loading");
    setError("");
    setPageNumber(1);
    setPageInput("1");
    setPageCount(0);
    setPdfDoc(null);
    pdfDocRef.current = null;
    setScale("page-width");
    setAnnotationDraft(null);
    setEditingAnnotationId(null);
    pageViewportSizesRef.current.clear();
    pageTextCacheRef.current.clear();
    fallbackFindAbortRef.current?.abort();
    fallbackMatchesRef.current = [];
    fallbackHitIndexRef.current = 0;
    activeFindQueryRef.current = "";
    reportFindState({ current: 0, total: 0, pending: false, query: "" });

    let disposed = false;
    const viewerLifetime = new AbortController();
    const { EventBus, LinkTarget, PDFLinkService, PDFViewer } = pdfjsViewer;
    let PDFFindControllerCtor: (new (opts: unknown) => {
      setDocument: (doc: PDFDocumentProxy | null) => void;
      selected?: { pageIdx?: number; matchIdx?: number };
    }) | undefined;
    let FindStateEnum: { PENDING?: number } | undefined;
    try {
      if ("PDFFindController" in pdfjsViewer) {
        PDFFindControllerCtor = (pdfjsViewer as unknown as {
          PDFFindController?: typeof PDFFindControllerCtor;
        }).PDFFindController;
      }
      if ("FindState" in pdfjsViewer) {
        FindStateEnum = (pdfjsViewer as unknown as {
          FindState?: typeof FindStateEnum;
        }).FindState;
      }
    } catch {
      PDFFindControllerCtor = undefined;
      FindStateEnum = undefined;
    }

    const eventBus = new EventBus();
    eventBusRef.current = eventBus;
    const linkService = new PDFLinkService({
      eventBus,
      externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: "noopener noreferrer",
    });

    const findController = typeof PDFFindControllerCtor === "function"
      ? new PDFFindControllerCtor({ eventBus, linkService })
      : null;
    findControllerRef.current = findController;

    // pdf.js 4.10 accepts abortSignal at runtime; its options declaration
    // omits it. Keep the runtime lifecycle option in the concrete object.
    const viewerOptions: Record<string, unknown> = {
      container,
      viewer: viewerElement,
      eventBus,
      linkService,
      removePageBorders: false,
      textLayerMode: 1,
      annotationMode: 1,
      maxCanvasPixels: 4096 * 4096,
      abortSignal: viewerLifetime.signal,
    };
    if (findController) {
      viewerOptions.findController = findController;
    }
    const pdfViewer = new PDFViewer(viewerOptions as ConstructorParameters<typeof PDFViewer>[0]);
    linkService.setViewer(pdfViewer);
    pdfViewerRef.current = pdfViewer;

    const resizeObserver = new ResizeObserver(() => {
      if (!container.clientWidth || !container.clientHeight) return;
      const preset = pdfViewer.currentScaleValue || "page-width";
      if (["page-width", "page-fit", "page-height", "auto"].includes(preset)) {
        pdfViewer.currentScaleValue = preset;
      }
      pdfViewer.update();
    });
    resizeObserver.observe(container);

    const handlePagesInit = () => {
      if (disposed) return;
      if (container.clientWidth && container.clientHeight) pdfViewer.currentScaleValue = "page-width";
      setScale("page-width");
      setStatus("ready");
      syncMountedPages();
    };
    const handlePageChanging = (event: { pageNumber?: number }) => {
      if (!disposed && typeof event.pageNumber === "number") {
        setPageNumber(event.pageNumber);
        setPageInput(String(event.pageNumber));
      }
    };
    const handleScaleChanging = (event: { scale: number; presetValue?: string }) => {
      if (!disposed) setScale(event.presetValue === "page-width" ? "page-width" : String(event.scale));
    };
    const handleFindMatchesCount = (event: { matchesCount?: { current?: number; total?: number } }) => {
      if (disposed || docEpochRef.current !== currentEpoch) return;
      const current = Number(event.matchesCount?.current ?? 0);
      const total = Number(event.matchesCount?.total ?? 0);
      const selPageIdx = findController?.selected?.pageIdx;
      reportFindState({
        current,
        total,
        pending: false,
        query: activeFindQueryRef.current,
        pageNumber: typeof selPageIdx === "number" && selPageIdx >= 0 ? selPageIdx + 1 : undefined,
      });
    };
    const handleFindControlState = (event: { state?: number; matchesCount?: { current?: number; total?: number } }) => {
      if (disposed || docEpochRef.current !== currentEpoch) return;
      const pendingState = FindStateEnum?.PENDING ?? 3;
      const current = Number(event.matchesCount?.current ?? 0);
      const total = Number(event.matchesCount?.total ?? 0);
      const selPageIdx = findController?.selected?.pageIdx;
      reportFindState({
        current,
        total,
        pending: event.state === pendingState,
        query: activeFindQueryRef.current,
        pageNumber: typeof selPageIdx === "number" && selPageIdx >= 0 ? selPageIdx + 1 : undefined,
      });
    };
    const tagNativeHighlights = () => {
      if (disposed) return;
      viewerElement.querySelectorAll<HTMLElement>(".textLayer .highlight").forEach((el) => {
        el.setAttribute("data-pdf-find-match", "true");
        if (el.classList.contains("selected")) {
          el.setAttribute("data-active", "true");
        } else {
          el.removeAttribute("data-active");
        }
      });
    };

    eventBus.on("pagesinit", handlePagesInit);
    eventBus.on("pagechanging", handlePageChanging);
    eventBus.on("scalechanging", handleScaleChanging);
    if (findController) {
      eventBus.on("updatefindmatchescount", handleFindMatchesCount);
      eventBus.on("updatefindcontrolstate", handleFindControlState);
      eventBus.on("updatetextlayermatches", tagNativeHighlights);
      eventBus.on("textlayerrendered", tagNativeHighlights);
    }

    const loadingTask = pdfjs.getDocument({
      url: withPreviewCacheBust(url, retryNonce),
      rangeChunkSize: 64 * 1024,
      disableAutoFetch: false,
    });
    loadingTask.promise
      .then((loadedDocument) => {
        if (disposed) return;
        pdfDocRef.current = loadedDocument;
        setPdfDoc(loadedDocument);
        setPageCount(loadedDocument.numPages);
        linkService.setDocument(loadedDocument, null);
        findController?.setDocument(loadedDocument);
        pdfViewer.setDocument(loadedDocument);
      })
      .catch((reason: unknown) => {
        if (disposed) return;
        setStatus("error");
        setError(reason instanceof Error ? reason.message : tr("无法加载 PDF 文件。"));
      });

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      viewerLifetime.abort();
      fallbackFindAbortRef.current?.abort();
      clearPdfFindMarks(viewerElement);
      eventBus.off("pagesinit", handlePagesInit);
      eventBus.off("pagechanging", handlePageChanging);
      eventBus.off("scalechanging", handleScaleChanging);
      if (findController) {
        eventBus.off("updatefindmatchescount", handleFindMatchesCount);
        eventBus.off("updatefindcontrolstate", handleFindControlState);
        eventBus.off("updatetextlayermatches", tagNativeHighlights);
        eventBus.off("textlayerrendered", tagNativeHighlights);
        findController.setDocument(null);
      }
      pdfViewer.cleanup();
      pdfViewer.setDocument(undefined as never);
      linkService.setDocument(null);
      pdfViewerRef.current = null;
      eventBusRef.current = null;
      findControllerRef.current = null;
      pdfDocRef.current = null;
      void loadingTask.destroy();
    };
  }, [url, retryNonce, reportFindState, syncMountedPages]);

  // FE-014: Scroll active page thumbnail into view whenever sidebar opens or current page changes
  useEffect(() => {
    if (!thumbnailsOpen || status !== "ready" || pageCount === 0) return;
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    const activeButton = sidebar.querySelector<HTMLElement>(`[data-testid="pdf-thumbnail-${pageNumber}"]`);
    activeButton?.scrollIntoView?.({ block: "nearest" });
  }, [thumbnailsOpen, pageNumber, status, pageCount]);

  // Cancel any open annotation draft when switching pages or turning off annotation mode
  useEffect(() => {
    setAnnotationDraft(null);
  }, [pageNumber, annotationMode]);

  // FE-001: Attach SyncTeX / source-map click & Enter navigation handlers to mounted PDF pages
  useEffect(() => {
    const enabled = Boolean(onSourceClick) && status === "ready" && !annotationMode;
    const cleanups: Array<() => void> = [];
    const mac = isMacPlatform();
    const modifierLabel = mac ? "⌘" : "Ctrl";

    for (const { pageNumber: pNum, element: pageEl } of mountedPages) {
      if (!enabled) {
        pageEl.removeAttribute("data-latex-source-nav");
        pageEl.removeAttribute("tabindex");
        continue;
      }

      pageEl.setAttribute("data-latex-source-nav", "true");
      pageEl.tabIndex = 0;
      pageEl.setAttribute(
        "aria-label",
        sourceClickRequiresModifier
          ? (isEn
            ? `PDF page ${pNum}. ${modifierLabel}-click to locate source, or press Enter to locate the middle of this page`
            : `PDF 第 ${pNum} 页。按住 ${modifierLabel} 点击定位源文件，或按 Enter 定位本页中央`)
          : (isEn
            ? `PDF page ${pNum}. Click to locate source, or press Enter to locate the middle of this page`
            : `PDF 第 ${pNum} 页。点击定位源文件，或按 Enter 定位本页中央`),
      );

      const handleClick = (event: MouseEvent) => {
        if (!onSourceClick) return;
        if (sourceClickRequiresModifier && !(mac ? event.metaKey : event.ctrlKey)) return;
        if (
          event.target instanceof Element
          && event.target.closest("a, button, input, textarea, select, [data-pdf-annotation-ui]")
        ) {
          return;
        }
        if (window.getSelection?.()?.toString().trim()) return;
        const rect = pageEl.getBoundingClientRect();
        const pageSize = resolvePageSize(pNum, pageEl);
        const xPt = rect.width > 0
          ? Math.round((((event.clientX - rect.left) / rect.width) * pageSize.width) * 100) / 100
          : pageSize.width / 2;
        const yPt = rect.height > 0
          ? Math.round((((event.clientY - rect.top) / rect.height) * pageSize.height) * 100) / 100
          : pageSize.height / 2;
        onSourceClick(pNum, Math.max(0, Math.min(pageSize.width, xPt)), Math.max(0, Math.min(pageSize.height, yPt)));
      };

      const handleKeyDown = (event: KeyboardEvent) => {
        if (!onSourceClick) return;
        if (event.key !== "Enter" || event.target !== pageEl) return;
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        const pageSize = resolvePageSize(pNum, pageEl);
        onSourceClick(pNum, pageSize.width / 2, pageSize.height / 2);
      };

      pageEl.addEventListener("click", handleClick);
      pageEl.addEventListener("keydown", handleKeyDown);
      cleanups.push(() => {
        pageEl.removeEventListener("click", handleClick);
        pageEl.removeEventListener("keydown", handleKeyDown);
        pageEl.removeAttribute("data-latex-source-nav");
      });
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [mountedPages, onSourceClick, sourceClickRequiresModifier, status, annotationMode, resolvePageSize, isEn]);

  // Listen to global `pdf-viewer:goto-page` (supports both page jump and annotation highlight)
  useEffect(() => {
    const onGotoPage = (event: Event) => {
      const detail = (event as CustomEvent<{
        pageNumber?: number;
        sourceLabel?: string;
        annotationId?: string;
      }>).detail;
      if (!detail || typeof detail.pageNumber !== "number" || detail.pageNumber < 1) return;
      if (detail.sourceLabel && !detail.sourceLabel.includes(name) && !name.includes(detail.sourceLabel.replace(/\s*·\s*P\.\d+$/i, ""))) {
        const normalizedLabel = detail.sourceLabel.replace(/\s*·\s*P\.\d+$/i, "").trim();
        if (normalizedLabel && normalizedLabel !== "PDF" && normalizedLabel !== name) return;
      }
      goToPage(detail.pageNumber);
      if (detail.annotationId) {
        setHighlightedAnnotationId(detail.annotationId);
        window.setTimeout(() => {
          setHighlightedAnnotationId((prev) => (prev === detail.annotationId ? null : prev));
        }, 2200);
      }
    };
    window.addEventListener("pdf-viewer:goto-page", onGotoPage);
    return () => window.removeEventListener("pdf-viewer:goto-page", onGotoPage);
  }, [name, goToPage]);

  const setViewerScale = (next: string) => {
    const viewer = pdfViewerRef.current;
    if (!viewer) return;
    viewer.currentScaleValue = next;
    setScale(next);
  };

  const commitPageInput = () => {
    const next = Number(pageInput);
    if (pageInput.trim() && Number.isFinite(next)) goToPage(next);
    else setPageInput(String(pageNumber));
  };

  const handleSubmitPdfAnnotation = useCallback(
    async (draft: PdfAnnotationDraft, comment: string) => {
      const capturedEpoch = docEpochRef.current;
      const number = nextAnnotationNumber;
      const pageEntry = mountedPages.find((p) => p.pageNumber === draft.pageNumber);
      const screenshot = await capturePdfAnnotationScreenshot({
        pdfDocument: pdfDocRef.current,
        pageElement: pageEntry?.element ?? null,
        pageNumber: draft.pageNumber,
        geometry: draft.geometry,
        annotationNumber: number,
      });
      // Lifecycle guard: abort if document changed or component unmounted during async capture.
      if (docEpochRef.current !== capturedEpoch) return;

      const summaryText = draft.nearbyText?.trim()
        || (draft.geometry.kind === "region" && draft.geometry.pageRect
          ? (isEn
            ? `PDF region on page ${draft.pageNumber} (${Math.round(draft.geometry.pageRect.x)}, ${Math.round(draft.geometry.pageRect.y)}, ${Math.round(draft.geometry.pageRect.width)}×${Math.round(draft.geometry.pageRect.height)}pt)`
            : `第 ${draft.pageNumber} 页矩形区域 (${Math.round(draft.geometry.pageRect.x)}, ${Math.round(draft.geometry.pageRect.y)}, ${Math.round(draft.geometry.pageRect.width)}×${Math.round(draft.geometry.pageRect.height)}pt)`)
          : draft.geometry.pagePoint
            ? (isEn
              ? `PDF point on page ${draft.pageNumber} (${Math.round(draft.geometry.pagePoint.x)}, ${Math.round(draft.geometry.pagePoint.y)}pt)`
              : `第 ${draft.pageNumber} 页点位 (${Math.round(draft.geometry.pagePoint.x)}, ${Math.round(draft.geometry.pagePoint.y)}pt)`)
            : `Page ${draft.pageNumber}`);

      addSelectionQuote(ownerKey, {
        kind: "pdf_comment",
        text: summaryText,
        comment,
        sourceLabel: name,
        filePath: filePath || undefined,
        pageNumber: draft.pageNumber,
        annotationNumber: number,
        pdfGeometry: draft.geometry,
        screenshotDataUrl: screenshot?.dataUrl,
        screenshotWidth: screenshot?.width,
        screenshotHeight: screenshot?.height,
      });
      closeAnnotationDraft();
    },
    [nextAnnotationNumber, mountedPages, isEn, ownerKey, name, filePath, closeAnnotationDraft],
  );

  const openLocalFind = () => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus({ preventScroll: true });
      findInputRef.current?.select();
    });
  };

  return (
    <div
      ref={rootRef}
      className="mc-pdf-preview"
      tabIndex={-1}
      aria-label={tr("PDF 预览 {v0}", { v0: name })}
      onKeyDown={(event) => {
        if (!externalFindControlled && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          event.stopPropagation();
          openLocalFind();
          return;
        }
        if (event.key === "Escape" && !event.defaultPrevented && !isImeComposingEvent(event) && !hasActiveFocusTrap()) {
          if (annotationDraft) {
            event.preventDefault();
            event.stopPropagation();
            closeAnnotationDraft();
          } else if (editingAnnotationId) {
            event.preventDefault();
            event.stopPropagation();
            closeAnnotationEdit();
          } else if (!externalFindControlled && findOpen) {
            event.stopPropagation();
            closePdfFind();
          }
        }
      }}
    >
      <div className="mc-pdf-toolbar">
        <button
          type="button"
          className="mc-pdf-icon-button"
          data-testid="pdf-thumbnails-toggle"
          title={isEn ? "Toggle page thumbnails" : "切换页面缩略图"}
          aria-label={isEn ? "Toggle page thumbnails" : "切换页面缩略图"}
          aria-pressed={thumbnailsOpen}
          onClick={() => setThumbnailsOpen((open) => !open)}
          disabled={status !== "ready" || pageCount === 0}
        >
          <PanelLeft size={15} />
        </button>
        <button type="button" className="mc-pdf-icon-button" title={tr("上一页")} aria-label={tr("上一页")} onClick={() => goToPage(pageNumber - 1)} disabled={status !== "ready" || pageNumber <= 1}>
          <ChevronLeft size={15} />
        </button>
        <label className="mc-pdf-page-control">
          <input
            aria-label={tr("当前页")}
            value={pageInput}
            onChange={(event) => setPageInput(event.target.value)}
            onBlur={commitPageInput}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isImeComposingEvent(event)) {
                event.preventDefault();
                commitPageInput();
              }
            }}
            inputMode="numeric"
            disabled={status !== "ready"}
          />
          <span>/ {pageCount || "--"}</span>
        </label>
        <button type="button" className="mc-pdf-icon-button" title={tr("下一页")} aria-label={tr("下一页")} onClick={() => goToPage(pageNumber + 1)} disabled={status !== "ready" || pageCount === 0 || pageNumber >= pageCount}>
          <ChevronRight size={15} />
        </button>

        {!externalFindControlled && (
          <button
            type="button"
            className="mc-pdf-icon-button"
            data-testid="pdf-find-toggle"
            title={isEn ? "Find in PDF (Cmd/Ctrl+F)" : "在 PDF 中查找 (Cmd/Ctrl+F)"}
            aria-label={isEn ? "Find in PDF" : "在 PDF 中查找"}
            aria-pressed={findOpen}
            onClick={() => (findOpen ? closePdfFind() : openLocalFind())}
            disabled={status !== "ready"}
          >
            <Search size={14} />
          </button>
        )}

        {annotationsEnabled && (
          <button
            ref={annotationToggleRef}
            type="button"
            className="mc-pdf-icon-button"
            data-testid="pdf-annotation-mode-toggle"
            title={isEn ? "Annotate PDF (click point or drag region)" : "PDF 视觉批注（点击点位或框选区域）"}
            aria-label={isEn ? "Annotate PDF" : "PDF 批注模式"}
            aria-pressed={annotationMode}
            onClick={() => setAnnotationMode((active) => !active)}
            disabled={status !== "ready"}
            style={{ width: "auto", padding: "0 6px" }}
          >
            <Crosshair size={14} />
            {pdfVisualAnnotations.length > 0 && (
              <span className="mc-pdf-badge-count" data-testid="pdf-annotation-count">
                {pdfVisualAnnotations.length}
              </span>
            )}
          </button>
        )}

        <span className="mc-pdf-toolbar-spacer" />
        <button type="button" className="mc-pdf-icon-button" title={tr("缩小")} aria-label={tr("缩小")} onClick={() => pdfViewerRef.current?.decreaseScale()} disabled={status !== "ready"}>
          <Minus size={14} />
        </button>
        <button type="button" className="mc-pdf-scale" title={tr("适合宽度")} aria-label={tr("适合宽度")} onClick={() => setViewerScale("page-width")} disabled={status !== "ready"}>
          <ScanLine size={14} />
          <span>{scale === "page-width" ? tr("适合宽度") : `${Math.round(Number(scale) * 100)}%`}</span>
        </button>
        <button type="button" className="mc-pdf-icon-button" title={tr("放大")} aria-label={tr("放大")} onClick={() => pdfViewerRef.current?.increaseScale()} disabled={status !== "ready"}>
          <Plus size={14} />
        </button>
        <button
          type="button"
          className="mc-pdf-icon-button"
          title={tr("旋转")}
          aria-label={tr("旋转")}
          onClick={() => {
            const viewer = pdfViewerRef.current;
            if (viewer) viewer.pagesRotation = (viewer.pagesRotation + 90) % 360;
          }}
          disabled={status !== "ready"}
        >
          <RotateCw size={14} />
        </button>
      </div>

      {!externalFindControlled && findOpen && (
        <div className="mc-pdf-find-bar" data-testid="pdf-find-bar">
          <Search size={13} aria-hidden="true" />
          <input
            ref={findInputRef}
            type="text"
            className="mc-pdf-find-input"
            aria-label={isEn ? "Find in PDF text" : "在 PDF 正文中搜索"}
            placeholder={isEn ? "Search PDF text…" : "搜索 PDF 正文…"}
            value={findQuery}
            onChange={(event) => {
              const next = event.target.value;
              setFindQuery(next);
              dispatchPdfFind(next, "new");
            }}
            onKeyDown={(event) => {
              if (isImeComposingEvent(event)) return;
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closePdfFind();
              } else if (event.key === "Enter" && findQuery) {
                event.preventDefault();
                dispatchPdfFind(findQuery, event.shiftKey ? "prev" : "next");
              }
            }}
          />
          <span className="mc-pdf-find-count" data-testid="pdf-find-count">
            {findState.pending
              ? "…"
              : findState.total > 0
                ? `${findState.current}/${findState.total}`
                : "0/0"}
          </span>
          <button
            type="button"
            className="mc-pdf-icon-button"
            aria-label={isEn ? "Previous match" : "上一个匹配项"}
            disabled={findState.total === 0}
            onClick={() => dispatchPdfFind(findQuery, "prev")}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="mc-pdf-icon-button"
            aria-label={isEn ? "Next match" : "下一个匹配项"}
            disabled={findState.total === 0}
            onClick={() => dispatchPdfFind(findQuery, "next")}
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            className="mc-pdf-icon-button"
            aria-label={isEn ? "Close search" : "关闭搜索"}
            onClick={closePdfFind}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {status === "error" && (
        <div className="mc-pdf-state mc-pdf-error" role="alert">
          <TriangleAlert size={18} />
          <span>{error || tr("无法加载 PDF 文件。")}</span>
          <button type="button" className="mc-pdf-scale" onClick={() => (onRetry ? onRetry() : setRetryNonce((value) => value + 1))}>
            {tr("重试 PDF 预览")}
          </button>
        </div>
      )}
      {status === "loading" && <div className="mc-pdf-state">{tr("正在加载 PDF 预览...")}</div>}
      <div className="mc-pdf-viewer-viewport" style={{ display: "flex", minHeight: 0 }}>
        {thumbnailsOpen && status === "ready" && pageCount > 0 && (
          <aside
            ref={sidebarRef}
            data-testid="pdf-thumbnails-sidebar"
            aria-label={isEn ? "PDF page thumbnails" : "PDF 页面缩略图"}
            style={{
              width: 108,
              flexShrink: 0,
              overflowY: "auto",
              borderRight: "1px solid var(--border-subtle)",
              background: "var(--surface-soft)",
              padding: 8,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            {Array.from({ length: pageCount }, (_, idx) => {
              const num = idx + 1;
              return (
                <PdfThumbnailItem
                  key={num}
                  document={pdfDoc}
                  pageNumber={num}
                  active={num === pageNumber}
                  activePageNumber={pageNumber}
                  scrollRoot={sidebarRef.current}
                  renderQueue={thumbnailQueueRef.current}
                  onSelect={() => goToPage(num)}
                />
              );
            })}
          </aside>
        )}
        <div ref={containerRef} className="mc-pdf-viewer-container" data-pdf-status={status} style={{ flex: 1, minWidth: 0 }}>
          <div ref={viewerRef} className="pdfViewer" />
        </div>

        {annotationsEnabled && status === "ready" && mountedPages.map(({ pageNumber: pNum, element: pageEl }) => {
          const pageItems = pdfVisualAnnotations.filter((item) => item.pageNumber === pNum);
          if (!annotationMode && pageItems.length === 0 && annotationDraft?.pageNumber !== pNum) {
            return null;
          }
          return createPortal(
            <PdfPageAnnotationLayer
              key={`pdf-ann-layer-${pNum}`}
              pageNumber={pNum}
              pageElement={pageEl}
              pageSize={resolvePageSize(pNum, pageEl)}
              annotationMode={annotationMode}
              items={pageItems}
              draft={annotationDraft?.pageNumber === pNum ? annotationDraft : null}
              editingId={editingAnnotationId}
              highlightedId={highlightedAnnotationId}
              isEn={isEn}
              onDraftCreate={(nextDraft) => {
                captureAnnotationReturnFocus(annotationToggleRef.current);
                setEditingAnnotationId(null);
                setAnnotationDraft(nextDraft);
              }}
              onDraftCancel={closeAnnotationDraft}
              onDraftSubmit={handleSubmitPdfAnnotation}
              onEditOpen={(id, trigger) => {
                captureAnnotationReturnFocus(trigger);
                setAnnotationDraft(null);
                setEditingAnnotationId(id);
              }}
              onEditClose={closeAnnotationEdit}
              onEditSave={(id, nextComment) => {
                useSelectionQuoteStore.getState().updateComment(ownerKey, id, nextComment);
              }}
              onDeleteItem={(id) => {
                removeSelectionQuote(ownerKey, id);
              }}
              onRegisterMarker={registerAnnotationMarker}
            />,
            pageEl,
          );
        })}

        <SelectedTextOverlay
          containerRef={containerRef}
          mode="pdf"
          conversationId={conversationId ?? undefined}
          disabled={status !== "ready" || annotationMode}
          resolveAnchor={(range) => {
            const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
            const detectedPage = Number(startEl?.closest<HTMLElement>(".page[data-page-number], [data-page-number]")?.dataset.pageNumber) || pageNumber;
            return {
              sourceLabel: name,
              filePath: filePath || undefined,
              pageNumber: detectedPage,
              editable: false,
            };
          }}
        />
      </div>
    </div>
  );
};
