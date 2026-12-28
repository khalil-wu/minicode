import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import { Tip } from "../Tooltip";
import { useFocusTrap, useEscapeKey } from "../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../../i18n";
import {
  imagePreviewAllowsKeyboardNavigation,
  registerImagePreviewZoomHandler,
  retainImagePreviewContext,
  type ImagePreviewZoomCommand,
} from "../../lib/image-preview-zoom";
import {
  computeFitZoomPercent,
  computeZoomRamp,
  pinchPoints,
  wheelZoomPoint,
  type ImageDimensions,
} from "./image-preview-zoom-core";
import { downloadImageView } from "./image-view-dialog-download";
import { useImageViewWindowLayout } from "./image-view-dialog-window";
import {
  ImageViewCloseIcon,
  ImageViewDownloadIcon,
  ImageViewMinusIcon,
  ImageViewPlusIcon,
  ImageViewPreviousIcon,
} from "./image-view-dialog-icons";
import "./image-view-dialog.css";

type Point = { clientX: number; clientY: number };
type Pan = Point & { pointerId: number; scrollLeft: number; scrollTop: number };
type Pinch = { distance: number; zoomPercent: number };

export interface ImageViewDialogProps {
  occurrenceKey: string;
  src: string;
  alt: string;
  downloadFileName: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onImageError: () => void;
  onPreviousImage?: () => void;
  onNextImage?: () => void;
}

function unitRatio(value: number) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : .5;
}

/** GL6x image-view uses JwGC.C's classic, view-only branch. */
export function ImageViewDialog({
  occurrenceKey, src, alt, downloadFileName, returnFocusRef, onClose, onImageError, onPreviousImage, onNextImage,
}: ImageViewDialogProps) {
  const { locale, t } = useI18n();
  const windowLayout = useImageViewWindowLayout();
  const dialogRef = useFocusTrap(true, returnFocusRef);
  useWorkbenchFocusGuard(true);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState<ImageDimensions | null>(null);
  const [loadedSize, setLoadedSize] = useState<(ImageDimensions & { src: string }) | null>(null);
  const [customZoom, setCustomZoom] = useState<{ src: string; percent: number } | null>(null);
  const pointerPoint = useRef<Point | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const pan = useRef<Pan | null>(null);
  const pinch = useRef<Pinch | null>(null);

  const naturalSize = loadedSize?.src === src ? loadedSize : null;
  const fitZoom = computeFitZoomPercent(naturalSize, viewportSize);
  const zoomPercent = (customZoom?.src === src ? customZoom.percent : null) ?? fitZoom;
  const ramp = computeZoomRamp(fitZoom);
  const minimumZoom = ramp[0];
  const maximumZoom = ramp[ramp.length - 1];

  const measureViewport = useCallback((element: HTMLDivElement) => {
    const bounds = element.getBoundingClientRect();
    const cssZoom = (element as HTMLDivElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
    const width = bounds.width / cssZoom;
    const height = bounds.height / cssZoom;
    setViewportSize(previous => previous?.width === width && previous.height === height
      ? previous : { width, height });
  }, []);

  const recordImageSize = useCallback((image: HTMLImageElement) => {
    if (image.naturalWidth === 0 || image.naturalHeight === 0) return;
    if (viewport) measureViewport(viewport);
    setLoadedSize({ src, width: image.naturalWidth, height: image.naturalHeight });
  }, [measureViewport, src, viewport]);

  const attachImage = useCallback((image: HTMLImageElement | null) => {
    imageRef.current = image;
    if (image?.decode) {
      void image.decode().then(() => {
        if (image.isConnected && image.getAttribute("src") === src) recordImageSize(image);
      }, () => undefined);
    }
  }, [recordImageSize, src]);

  const resetInteractions = () => {
    pointers.current.clear();
    pan.current = null;
    pinch.current = null;
    setCustomZoom(null);
  };

  const close = () => {
    resetInteractions();
    onClose();
  };
  useEscapeKey(close, true, dialogRef);

  const zoomAtPoint = ({ clientX, clientY, percent }: Point & { percent: number }) => {
    const image = imageRef.current;
    if (!viewport || !image) {
      setCustomZoom({ src, percent });
      return;
    }
    const before = image.getBoundingClientRect();
    const horizontal = before.width > 0 ? unitRatio((clientX - before.left) / before.width) : .5;
    const vertical = before.height > 0 ? unitRatio((clientY - before.top) / before.height) : .5;
    flushSync(() => setCustomZoom({ src, percent }));
    if (!viewport.isConnected || !image.isConnected) return;
    const after = image.getBoundingClientRect();
    viewport.scrollLeft += after.left + after.width * horizontal - clientX;
    viewport.scrollTop += after.top + after.height * vertical - clientY;
  };

  const zoomAtCenter = (percent: number) => {
    if (!viewport) {
      setCustomZoom({ src, percent });
      return;
    }
    const bounds = viewport.getBoundingClientRect();
    zoomAtPoint({ clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2, percent });
  };

  const stepZoom = (direction: "in" | "out") => {
    if (zoomPercent === null) return;
    let next = zoomPercent;
    if (direction === "in") next = ramp.find(value => value > zoomPercent) ?? maximumZoom;
    else {
      for (let index = ramp.length - 1; index >= 0; index -= 1) {
        if (ramp[index] < zoomPercent) {
          next = ramp[index];
          break;
        }
      }
    }
    zoomAtCenter(next);
  };

  const resetFit = () => {
    setCustomZoom(null);
    if (viewport) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
  };

  useEffect(() => {
    if (!viewport) return;
    viewport.scrollLeft = 0;
    viewport.scrollTop = 0;
  }, [occurrenceKey, src, viewport]);

  const zoomCommand = useRef<(command: ImagePreviewZoomCommand) => void>(() => {});
  zoomCommand.current = command => {
    if (command.type === "reset-zoom") resetFit();
    else stepZoom(command.delta > 0 ? "in" : "out");
  };
  useEffect(() => {
    const releaseContext = retainImagePreviewContext();
    const releaseHandler = registerImagePreviewZoomHandler(command => zoomCommand.current(command));
    return () => { releaseHandler(); releaseContext(); };
  }, []);

  const clampZoom = (percent: number) => Number.isFinite(percent)
    ? Math.min(maximumZoom, Math.max(minimumZoom, percent)) : null;

  const wheelHandler = useRef<(event: WheelEvent) => void>(() => {});
  wheelHandler.current = event => {
    if (!event.ctrlKey || zoomPercent === null || !viewport) return;
    event.preventDefault();
    event.stopPropagation();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1);
    const percent = clampZoom(zoomPercent * Math.exp(-delta / 200));
    if (percent === null || percent === zoomPercent) return;
    zoomAtPoint({ ...wheelZoomPoint(event, pointerPoint.current, viewport.getBoundingClientRect()), percent });
  };

  useEffect(() => {
    if (!viewport) return;
    measureViewport(viewport);
    const onWheel = (event: WheelEvent) => wheelHandler.current(event);
    viewport.addEventListener("wheel", onWheel, { passive: false });
    if (typeof ResizeObserver === "undefined") {
      return () => viewport.removeEventListener("wheel", onWheel);
    }
    const observer = new ResizeObserver(() => measureViewport(viewport));
    observer.observe(viewport);
    return () => { observer.disconnect(); viewport.removeEventListener("wheel", onWheel); };
  }, [measureViewport, viewport]);

  const releasePointer = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") return;
    pointers.current.delete(event.pointerId);
    if (typeof event.currentTarget.hasPointerCapture === "function"
      && typeof event.currentTarget.releasePointerCapture === "function"
      && event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (pointers.current.size === 0) {
      pan.current = null;
      pinch.current = null;
      return;
    }
    const first = pointers.current.entries().next().value;
    if (pointers.current.size === 1 && first) {
      const [pointerId, point] = first;
      pan.current = viewport ? { pointerId, ...point, scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop } : null;
      pinch.current = null;
      return;
    }
    const pair = pinchPoints(pointers.current);
    pan.current = null;
    pinch.current = pair && zoomPercent !== null ? { distance: pair.distance, zoomPercent } : null;
  };

  const navigate = (callback: (() => void) | undefined) => {
    if (!callback) return;
    resetInteractions();
    if (viewport) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
    callback();
  };

  const sized = naturalSize !== null && zoomPercent !== null;
  return createPortal(
    <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("图片预览")}
      className="mc-image-view-dialog" data-presentation="classic" data-disable-open-animation="true"
      data-image-view-occurrence={occurrenceKey}
      data-windows-electron={windowLayout.windowsElectron || undefined}
      style={{ "--codex-window-zoom": windowLayout.windowZoom } as CSSProperties}
      onClick={event => event.stopPropagation()}
      onAuxClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === "Escape" && event.nativeEvent.composedPath()[0] instanceof HTMLInputElement) {
          event.preventDefault();
          return;
        }
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || event.nativeEvent.isComposing || !imagePreviewAllowsKeyboardNavigation(event.target)) return;
        const callback = event.key === "ArrowLeft" ? onPreviousImage : event.key === "ArrowRight" ? onNextImage : undefined;
        if (callback) {
          event.preventDefault();
          event.stopPropagation();
          navigate(callback);
        }
      }}
      onPointerDown={event => { if (event.target === event.currentTarget) close(); }}
    >
      <div className="mc-image-view-dialog-frame" data-has-navigation={Boolean(onPreviousImage || onNextImage)}
        data-right-window-controls={windowLayout.rightWindowControls || undefined}
        onPointerDown={event => { if (event.target === event.currentTarget) close(); }}>
        <div className="mc-image-view-dialog-actions">
          <Tip content={t("下载图片")}>
            <button type="button" className="mc-image-view-dialog-control" aria-label={t("下载图片")}
              onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
              onClick={event => { event.stopPropagation(); void downloadImageView(src, downloadFileName); }}>
              <ImageViewDownloadIcon size={16} />
            </button>
          </Tip>
          <button type="button" className="mc-image-view-dialog-control" aria-label={t("关闭图片预览")}
            onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
            onClick={event => { event.stopPropagation(); close(); }}>
            <ImageViewCloseIcon size={18} />
          </button>
        </div>
        {onPreviousImage && <button type="button"
          className="mc-image-view-dialog-control mc-image-view-dialog-previous" aria-label={t("上一张图片")}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); navigate(onPreviousImage); }}>
          <ImageViewPreviousIcon size={18} />
        </button>}
        {onNextImage && <button type="button"
          className="mc-image-view-dialog-control mc-image-view-dialog-next" aria-label={t("下一张图片")}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); navigate(onNextImage); }}>
          <ImageViewPreviousIcon size={18} className="mc-image-view-dialog-next-icon" />
        </button>}
        <div ref={setViewport} className="mc-image-view-dialog-viewport" data-testid="image-preview-dismiss-area"
          onPointerDownCapture={event => {
            pointerPoint.current = { clientX: event.clientX, clientY: event.clientY };
            if (event.pointerType !== "touch") return;
            if (typeof event.currentTarget.setPointerCapture === "function") event.currentTarget.setPointerCapture(event.pointerId);
            pointers.current.set(event.pointerId, pointerPoint.current);
            if (pointers.current.size === 1 && viewport) {
              pan.current = { pointerId: event.pointerId, ...pointerPoint.current,
                scrollLeft: viewport.scrollLeft, scrollTop: viewport.scrollTop };
              return;
            }
            pan.current = null;
            const pair = pinchPoints(pointers.current);
            pinch.current = pair && zoomPercent !== null ? { distance: pair.distance, zoomPercent } : null;
          }}
          onPointerMoveCapture={event => {
            pointerPoint.current = { clientX: event.clientX, clientY: event.clientY };
            if (event.pointerType !== "touch" || !pointers.current.has(event.pointerId)) return;
            pointers.current.set(event.pointerId, pointerPoint.current);
            if (pointers.current.size > 1) {
              event.preventDefault();
              event.stopPropagation();
              pan.current = null;
              const start = pinch.current;
              const pair = pinchPoints(pointers.current);
              if (!start || !pair) return;
              const percent = clampZoom(start.zoomPercent * pair.distance / start.distance);
              if (percent !== null && percent !== zoomPercent) zoomAtPoint({ ...pair, percent });
            } else if (viewport && pan.current?.pointerId === event.pointerId) {
              event.preventDefault();
              event.stopPropagation();
              viewport.scrollLeft = pan.current.scrollLeft - (event.clientX - pan.current.clientX);
              viewport.scrollTop = pan.current.scrollTop - (event.clientY - pan.current.clientY);
            }
          }}
          onPointerUpCapture={releasePointer} onPointerCancelCapture={releasePointer}
          onPointerDown={event => { if (event.target === event.currentTarget) close(); }}
        >
          <h2 className="mc-image-view-dialog-sr-only">{t("图片预览")}</h2>
          <img key={src} ref={attachImage} src={src} alt={alt} referrerPolicy="no-referrer"
            className="mc-image-view-dialog-image" data-sized={sized}
            style={sized ? { width: naturalSize.width * zoomPercent / 100, height: naturalSize.height * zoomPercent / 100 } : undefined}
            onLoad={event => recordImageSize(event.currentTarget)} onError={onImageError}
            onPointerDown={event => event.stopPropagation()} />
        </div>
        <div className="mc-image-view-dialog-bottom">
          <div className="mc-image-view-dialog-zoom">
            <button type="button" className="mc-image-view-dialog-zoom-button" aria-label={t("缩小图片")}
              disabled={zoomPercent === null || zoomPercent <= minimumZoom} onClick={() => stepZoom("out")}>
              <ImageViewMinusIcon size={16} />
            </button>
            <div className="mc-image-view-dialog-zoom-value">
              <span>{zoomPercent === null ? null : new Intl.NumberFormat(locale, {
                style: "percent", maximumFractionDigits: 0,
              }).format(zoomPercent / 100)}</span>
            </div>
            <button type="button" className="mc-image-view-dialog-zoom-button" aria-label={t("放大图片")}
              disabled={zoomPercent === null || zoomPercent >= maximumZoom} onClick={() => stepZoom("in")}>
              <ImageViewPlusIcon size={16} />
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
