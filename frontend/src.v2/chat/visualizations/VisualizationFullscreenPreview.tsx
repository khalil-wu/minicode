import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight, Copy, Download, Image as ImageIcon } from "../../lib/icons";
import type { VisualizationLabels } from "./visualization-labels";
import type { VisualizationWindowChrome } from "./visualization-presentation";
import { VisualizationPortal } from "./VisualizationPortal";
import { VisualizationPreviewCloseIcon } from "./VisualizationSourceIcons";
import { imagePreviewAllowsKeyboardNavigation, retainImagePreviewContext } from "../../lib/image-preview-zoom";

/** qZc9 → JwGC classic/nonmodal preview with toolbar actions and sibling carousel navigation. */
export function VisualizationFullscreenPreview({ height, windowZoom, windowChrome, labels, style, suspended,
  onPlaceholder, onOpenFocus, onCloseFocus, onClose,
  onCopyCode, onCopyAsImage, onDownload,
  carouselIndex, carouselTotal, onPrevious, onNext }: {
  height: number;
  windowZoom: number;
  windowChrome: VisualizationWindowChrome;
  labels: VisualizationLabels;
  style: CSSProperties;
  suspended: boolean;
  onPlaceholder: (node: HTMLDivElement | null) => void;
  onOpenFocus: () => void;
  onCloseFocus: () => void;
  onClose: () => void;
  onCopyCode?: () => void;
  onCopyAsImage?: () => void;
  onDownload?: () => void;
  carouselIndex?: number;
  carouselTotal?: number;
  onPrevious?: () => void;
  onNext?: () => void;
}) {
  const latest = useRef({ suspended, onOpenFocus, onCloseFocus, onClose, onPrevious, onNext });
  latest.current = { suspended, onOpenFocus, onCloseFocus, onClose, onPrevious, onNext };
  useLayoutEffect(() => {
    const releasePreviewContext = retainImagePreviewContext();
    latest.current.onOpenFocus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (latest.current.suspended || event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (event.composedPath()[0] instanceof HTMLInputElement) { event.preventDefault(); return; }
        event.stopPropagation();
        latest.current.onClose();
        return;
      }
      if (!imagePreviewAllowsKeyboardNavigation(event.target)) return;
      if (event.key === "ArrowLeft" && latest.current.onPrevious) {
        event.preventDefault();
        event.stopPropagation();
        latest.current.onPrevious();
      } else if (event.key === "ArrowRight" && latest.current.onNext) {
        event.preventDefault();
        event.stopPropagation();
        latest.current.onNext();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => { document.removeEventListener("keydown", onKeyDown); releasePreviewContext(); latest.current.onCloseFocus(); };
  }, []);
  const hasCarousel = typeof carouselTotal === "number" && carouselTotal > 1;
  return <VisualizationPortal windowZoom={windowZoom} style={style}>
    <div role="dialog" aria-modal="false" aria-label={labels.preview} className="mc-visualization-preview"
      onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}
      onAuxClick={event => event.stopPropagation()}>
      <div className="mc-visualization-preview-window" data-platform={windowChrome.platform}
        data-right-window-controls={windowChrome.rightWindowControls ? "true" : undefined}
        data-compact-window={windowChrome.compactWindow ? "true" : undefined} onPointerDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}>
        <div className="mc-visualization-preview-actions" data-testid="visualization-preview-toolbar">
          {onCopyCode && (
            <button type="button" className="mc-visualization-preview-tool"
              aria-label={labels.copy ?? "Copy code"} title={labels.copy ?? "Copy code"}
              onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
              onClick={event => { event.stopPropagation(); onCopyCode(); }}>
              <Copy size={15} aria-hidden="true" />
            </button>
          )}
          {onCopyAsImage && (
            <button type="button" className="mc-visualization-preview-tool"
              aria-label={labels.copyAsImage ?? "Copy as image"} title={labels.copyAsImage ?? "Copy as image"}
              onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
              onClick={event => { event.stopPropagation(); onCopyAsImage(); }}>
              <ImageIcon size={15} aria-hidden="true" />
            </button>
          )}
          {onDownload && (
            <button type="button" className="mc-visualization-preview-tool"
              aria-label={labels.download ?? "Download"} title={labels.download ?? "Download"}
              onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
              onClick={event => { event.stopPropagation(); onDownload(); }}>
              <Download size={15} aria-hidden="true" />
            </button>
          )}
          <button type="button" aria-label={labels.closePreview}
            className="mc-visualization-preview-close" onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
            onClick={event => { event.stopPropagation(); onClose(); }}>
            <VisualizationPreviewCloseIcon className="mc-visualization-preview-close-icon" />
          </button>
        </div>
        <div className="mc-visualization-preview-scroll" onPointerDown={event => {
          if (event.target === event.currentTarget) onClose();
        }}>
          <div className="mc-visualization-preview-card"><div ref={onPlaceholder}
            className="mc-visualization-preview-placeholder" style={{ height }}>
            <div className="mc-visualization-preview-content-bounds" data-visualization-content-bounds="true" />
          </div></div>
        </div>
        <div className="mc-visualization-preview-footer">
          {hasCarousel && (
            <div className="mc-visualization-preview-carousel" data-testid="visualization-preview-carousel">
              <button type="button" className="mc-visualization-preview-tool"
                aria-label={labels.previousPreview ?? "Previous visualization"}
                title={labels.previousPreview ?? "Previous visualization"}
                disabled={!onPrevious}
                onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
                onClick={event => { event.stopPropagation(); onPrevious?.(); }}>
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <span className="mc-visualization-preview-counter" data-testid="visualization-preview-counter">
                {(carouselIndex ?? 0) + 1} / {carouselTotal}
              </span>
              <button type="button" className="mc-visualization-preview-tool"
                aria-label={labels.nextPreview ?? "Next visualization"}
                title={labels.nextPreview ?? "Next visualization"}
                disabled={!onNext}
                onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
                onClick={event => { event.stopPropagation(); onNext?.(); }}>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  </VisualizationPortal>;
}
