import { useI18n } from "../i18n";
import { ChevronLeft, ChevronRight, Minus, Plus, RotateCw, ScanLine, TriangleAlert } from "../lib/icons";
import { useEffect, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import { EventBus, LinkTarget, PDFLinkService, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "pdfjs-dist/web/pdf_viewer.css";
import "./PdfAttachmentPreview.css";
import { withPreviewCacheBust } from "../lib/artifact-resource";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { SelectedTextOverlay } from "../chat/SelectedTextOverlay";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type PdfStatus = "loading" | "ready" | "error";

export const PdfAttachmentPreview = ({ url, name, onRetry }: { url: string; name: string; onRetry?: () => void }) => {
  const { t: tr } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const pdfViewerRef = useRef<PDFViewer | null>(null);
  const [status, setStatus] = useState<PdfStatus>("loading");
  const [error, setError] = useState("");
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [pageCount, setPageCount] = useState(0);
  const [scale, setScale] = useState("page-width");
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    const container = containerRef.current!;
    const viewerElement = viewerRef.current!;

    setStatus("loading");
    setError("");
    setPageNumber(1);
    setPageInput("1");
    setPageCount(0);
    setScale("page-width");

    let disposed = false;
    const viewerLifetime = new AbortController();
    const eventBus = new EventBus();
    const linkService = new PDFLinkService({
      eventBus,
      externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: "noopener noreferrer",
    });
    // pdf.js 4.10 accepts abortSignal at runtime; its options declaration
    // omits it. Keep the runtime lifecycle option in the concrete object.
    const viewerOptions = {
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
    const pdfViewer = new PDFViewer(viewerOptions);
    linkService.setViewer(pdfViewer);
    pdfViewerRef.current = pdfViewer;
    // The sidebar opens and resizes independently of the browser window.
    // pdf.js tracks its height, but the host owns reapplying fit presets.
    const resizeObserver = new ResizeObserver(() => {
      // Hidden workspace tabs have no layout. Preserve their scale and page
      // until the host becomes visible instead of scrolling a detached layout.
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
    eventBus.on("pagesinit", handlePagesInit);
    eventBus.on("pagechanging", handlePageChanging);
    eventBus.on("scalechanging", handleScaleChanging);

    const loadingTask = pdfjs.getDocument({ url: withPreviewCacheBust(url, retryNonce), rangeChunkSize: 64 * 1024, disableAutoFetch: false });
    loadingTask.promise
      .then((loadedDocument) => {
        if (disposed) return;
        setPageCount(loadedDocument.numPages);
        linkService.setDocument(loadedDocument, null);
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
      eventBus.off("pagesinit", handlePagesInit);
      eventBus.off("pagechanging", handlePageChanging);
      eventBus.off("scalechanging", handleScaleChanging);
      pdfViewer.cleanup();
      pdfViewer.setDocument(undefined as never);
      linkService.setDocument(null);
      pdfViewerRef.current = null;
      void loadingTask.destroy();
    };
  }, [url, retryNonce]);

  const setViewerScale = (next: string) => {
    const viewer = pdfViewerRef.current;
    if (!viewer) return;
    viewer.currentScaleValue = next;
    setScale(next);
  };

  const goToPage = (next: number) => {
    const viewer = pdfViewerRef.current;
    if (!viewer || pageCount === 0) return;
    const bounded = Math.min(pageCount, Math.max(1, Math.trunc(next)));
    viewer.currentPageNumber = bounded;
    setPageNumber(bounded);
    setPageInput(String(bounded));
  };

  useEffect(() => {
    const onGotoPage = (event: Event) => {
      const detail = (event as CustomEvent<{ pageNumber?: number; sourceLabel?: string }>).detail;
      if (!detail || typeof detail.pageNumber !== "number" || detail.pageNumber < 1) return;
      if (detail.sourceLabel && !detail.sourceLabel.includes(name) && !name.includes(detail.sourceLabel.replace(/\s*·\s*P\.\d+$/i, ""))) {
        // Still navigate when only one PDF preview is mounted; only skip if a clearly different filename is specified
        const normalizedLabel = detail.sourceLabel.replace(/\s*·\s*P\.\d+$/i, "").trim();
        if (normalizedLabel && normalizedLabel !== "PDF" && normalizedLabel !== name) return;
      }
      goToPage(detail.pageNumber);
    };
    window.addEventListener("pdf-viewer:goto-page", onGotoPage);
    return () => window.removeEventListener("pdf-viewer:goto-page", onGotoPage);
  }, [name, pageCount]);

  const commitPageInput = () => {
    const next = Number(pageInput);
    if (pageInput.trim() && Number.isFinite(next)) goToPage(next);
    else setPageInput(String(pageNumber));
  };

  return (
    <div className="mc-pdf-preview" aria-label={tr("PDF 预览 {v0}", { v0: name })}>
      <div className="mc-pdf-toolbar">
        <button type="button" className="mc-pdf-icon-button" title={tr("上一页")} aria-label={tr("上一页")} onClick={() => goToPage(pageNumber - 1)} disabled={status !== "ready" || pageNumber <= 1}>
          <ChevronLeft size={15} />
        </button>
        <label className="mc-pdf-page-control">
          <input aria-label={tr("当前页")} value={pageInput} onChange={(event) => setPageInput(event.target.value)} onBlur={commitPageInput}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isImeComposingEvent(event)) {
                event.preventDefault();
                commitPageInput();
              }
            }} inputMode="numeric" disabled={status !== "ready"} />
          <span>/ {pageCount || "--"}</span>
        </label>
        <button type="button" className="mc-pdf-icon-button" title={tr("下一页")} aria-label={tr("下一页")} onClick={() => goToPage(pageNumber + 1)} disabled={status !== "ready" || pageCount === 0 || pageNumber >= pageCount}>
          <ChevronRight size={15} />
        </button>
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
        <button type="button" className="mc-pdf-icon-button" title={tr("旋转")} aria-label={tr("旋转")} onClick={() => {
          const viewer = pdfViewerRef.current;
          if (viewer) viewer.pagesRotation = (viewer.pagesRotation + 90) % 360;
        }} disabled={status !== "ready"}>
          <RotateCw size={14} />
        </button>
      </div>
      {status === "error" && (
        <div className="mc-pdf-state mc-pdf-error" role="alert">
          <TriangleAlert size={18} />
          <span>{error || tr("无法加载 PDF 文件。")}</span>
          <button type="button" className="mc-pdf-scale" onClick={() => onRetry ? onRetry() : setRetryNonce((value) => value + 1)}>{tr("重试 PDF 预览")}</button>
        </div>
      )}
      {status === "loading" && <div className="mc-pdf-state">{tr("正在加载 PDF 预览...")}</div>}
      <div className="mc-pdf-viewer-viewport">
        <div ref={containerRef} className="mc-pdf-viewer-container" data-pdf-status={status}>
          <div ref={viewerRef} className="pdfViewer" />
        </div>
        <SelectedTextOverlay
          containerRef={containerRef}
          mode="pdf"
          disabled={status !== "ready"}
          resolveAnchor={(range) => {
            const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
            const detectedPage = Number(startEl?.closest<HTMLElement>(".page[data-page-number], [data-page-number]")?.dataset.pageNumber) || pageNumber;
            return {
              sourceLabel: name,
              pageNumber: detectedPage,
              editable: false,
            };
          }}
        />
      </div>
    </div>
  );
};
