import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { Columns2, Layers, ListChecks, Sparkles } from "../../lib/icons";
import { useEscapeKey, useFocusTrap } from "../../hooks/useFocusTrap";
import { useI18n } from "../../i18n";
import { useImagePreviewI18n } from "./image-preview-i18n";
import {
  imagePreviewAllowsKeyboardNavigation,
  registerImagePreviewZoomHandler,
  retainImagePreviewContext,
  type ImagePreviewZoomCommand,
} from "../../lib/image-preview-zoom";
import { pushToast } from "../../overlays/ToastContainer";
import { useAppStore } from "../../stores";
import { ImagePreviewHeader } from "./ImagePreviewHeader";
import { ImagePreviewToolbar, type ImageEditingMode } from "./ImagePreviewToolbar";
import { uploadComposerFiles } from "../../composer/uploads";
import {
  captureImagePreviewOwner,
  fetchPreviewImageBlobForItem,
  submitImageCommentsToConversation,
  suggestedImageFilename,
  type ImageCommentEntry,
} from "./image-preview-composer-bridge";
import type {
  ImageEditingCapabilities,
  ImagePreviewItem,
} from "./image-preview-state";
import {
  formatBatchPlaygroundPrompt,
  resolveAnimationVariants,
  selectPlaygroundTargetItems,
  type AnimationDisplayVariant,
  type PlaygroundViewMode,
  type SpatialLayerAction,
} from "./image-playground-model";

function resolveImageEditingCapabilities(): ImageEditingCapabilities {
  return {
    localMarkup: true,
    localComment: true,
    localEraseMask: true,
    serverRemoveBackground: false,
    serverResize: false,
    serverEraseInpaint: false,
  };
}
import {
  computeFitZoomPercent,
  computeZoomRamp,
  pinchPoints,
  wheelZoomPoint,
  type ImageDimensions,
} from "./image-preview-zoom-core";
import "./image-preview.css";

const LazyImageCommentLayer = lazy(() =>
  import("./ImageCommentLayer").then((mod) => ({ default: mod.ImageCommentLayer })),
);
const LazyImageEraseLayer = lazy(() =>
  import("./ImageEraseLayer").then((mod) => ({ default: mod.ImageEraseLayer })),
);
const LazyImageMarkupEditor = lazy(() =>
  import("./ImageMarkupEditor").then((mod) => ({ default: mod.ImageMarkupEditor })),
);
const LazyImagePlaygroundCanvas = lazy(() =>
  import("./ImagePlaygroundCanvas").then((mod) => ({ default: mod.ImagePlaygroundCanvasView })),
);
const LazyImageSpatialLayerPanel = lazy(() =>
  import("./ImagePlaygroundCanvas").then((mod) => ({ default: mod.ImageSpatialLayerPanel })),
);
const LazyImageSpritesheetPreview = lazy(() =>
  import("./ImagePlaygroundCanvas").then((mod) => ({ default: mod.ImageSpritesheetPreview })),
);

export interface ImagePreviewWorkspaceProps {
  item: ImagePreviewItem;
  items?: ImagePreviewItem[];
  onSelectItem?: (index: number) => void;
  presentation: "overlay" | "panel";
  className?: string;
  hideToolbar?: boolean;
  hideHostOpenActions?: boolean;
  navigationDisabled?: boolean;
  onOpenInSidePanel?: () => void;
  onOpenOverlay?: () => void;
  onClose?: () => void;
  onError?: () => void;
  onEditingModeChange?: (mode: ImageEditingMode) => void;
  extraTrailing?: ReactNode;
  errorFallback?: ReactNode;
  registerEscapeCancel?: (handler: (() => boolean) | null) => void;
}

interface OverlaySurfaceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const MIN_ZOOM_PERCENT = 25;
const MAX_ZOOM_PERCENT = 500;
const BACKDROP_CLICK_MAX_DRAG_PX = 5;

function readElementDimensions(node: HTMLElement | null): ImageDimensions | null {
  if (!node) return null;
  const bounds = node.getBoundingClientRect();
  const cssZoom = (node as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
  if (bounds.width > 0 && bounds.height > 0) {
    return { width: bounds.width / cssZoom, height: bounds.height / cssZoom };
  }
  if (node.clientWidth > 0 && node.clientHeight > 0) {
    return { width: node.clientWidth, height: node.clientHeight };
  }
  return null;
}

export function ImagePreviewWorkspace({
  item,
  items,
  onSelectItem,
  presentation,
  className = "",
  hideToolbar = false,
  hideHostOpenActions = false,
  navigationDisabled = false,
  onOpenInSidePanel,
  onOpenOverlay,
  onClose,
  onError,
  onEditingModeChange,
  extraTrailing,
  errorFallback,
  registerEscapeCancel,
}: ImagePreviewWorkspaceProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const { t: tr } = useImagePreviewI18n();
  const isConnected = useAppStore((s) => s.isConnected);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const playgroundItems = useMemo(() => (items && items.length > 0 ? items : [item]), [items, item]);
  const animationInfo = useMemo(() => resolveAnimationVariants(item), [item]);
  const [viewMode, setViewMode] = useState<PlaygroundViewMode>("focused");
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([item.id]);
  const [batchAnnotations, setBatchAnnotations] = useState<Record<string, string>>({});
  const [layerPanelOpen, setLayerPanelOpen] = useState(false);
  const [spatialActions, setSpatialActions] = useState<SpatialLayerAction[]>([]);
  const [animationVariant, setAnimationVariant] = useState<AnimationDisplayVariant>("original");

  const validPlaygroundIdsKey = useMemo(
    () => playgroundItems.map((entry) => entry.id).join("\0"),
    [playgroundItems],
  );

  useEffect(() => {
    setAnimationVariant("original");
  }, [item.id, item.src]);

  useEffect(() => {
    const validIds = new Set(playgroundItems.map((entry) => entry.id));
    setSelectedItemIds((current) => {
      const cleaned = current.filter((id) => validIds.has(id));
      return cleaned.length > 0 ? cleaned : [item.id];
    });
  }, [validPlaygroundIdsKey, item.id, playgroundItems]);

  const toggleSelectedItem = useCallback((id: string) => {
    setSelectedItemIds((current) =>
      current.includes(id) ? current.filter((itemId) => itemId !== id) : [...current, id],
    );
  }, []);

  const applyPlaygroundToComposer = useCallback(() => {
    const validIds = new Set(playgroundItems.map((entry) => entry.id));
    const effectiveSelectedIds = multiSelectMode
      ? selectedItemIds.filter((id) => validIds.has(id))
      : [item.id];
    const prompt = formatBatchPlaygroundPrompt({
      items: playgroundItems,
      selectedIds: effectiveSelectedIds.length > 0 ? effectiveSelectedIds : [item.id],
      annotationsByItem: batchAnnotations,
      spatialActions,
    });
    if (!prompt) return;
    const state = useAppStore.getState();
    const nextDraft = state.draft.trim() ? `${state.draft.trimEnd()}\n\n${prompt}` : prompt;
    state.setDraft(nextDraft);

    const targetItems = selectPlaygroundTargetItems({
      items: playgroundItems,
      selectedIds: effectiveSelectedIds.length > 0 ? effectiveSelectedIds : [item.id],
      annotationsByItem: batchAnnotations,
      spatialActions,
    });
    const owner = captureImagePreviewOwner(item);
    if (targetItems.length > 0) {
      void Promise.all(
        targetItems.map(async (target) => {
          try {
            const blob = await fetchPreviewImageBlobForItem(target, {
              conversationId: owner.composerOwner.conversationId,
            });
            if (!blob) return null;
            const mime = blob.type || target.mediaType || "image/png";
            if (!mime.startsWith("image/")) return null;
            return new File([blob], suggestedImageFilename(target), { type: mime });
          } catch {
            return null;
          }
        }),
      ).then((resolved) => {
        const files = resolved.filter((file): file is File => file !== null);
        if (files.length > 0) {
          uploadComposerFiles(files, owner.sideConversationId, owner.composerOwner);
        }
      });
    }

    pushToast(
      isEn ? "Structured image edit instructions added to composer." : "已将结构化图像编辑指令填入对话框。",
      "info",
      2600,
    );
    if (presentation === "overlay") {
      onClose?.();
    }
  }, [playgroundItems, multiSelectMode, selectedItemIds, item, batchAnnotations, spatialActions, isEn, presentation, onClose]);

  const displayedSrc =
    animationVariant === "gif"
      ? animationInfo.gifSrc
      : animationVariant === "spritesheet"
        ? animationInfo.spritesheetSrc
        : item.src;

  const capabilities = useMemo(
    () => resolveImageEditingCapabilities(),
    [isConnected, runtimeCapabilities],
  );

  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const lastMousePosRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const previewSessionRef = useRef(0);
  const commentAbortRef = useRef<AbortController | null>(null);
  const markupRequestCancelRef = useRef<(() => void) | null>(null);
  const eraseRequestCancelRef = useRef<(() => void) | null>(null);
  const reducedMotion = useAppStore((s) => s.reducedMotion);
  const activePointersRef = useRef(new Map<number, { clientX: number; clientY: number }>());
  const pinchSessionRef = useRef<{ startDistance: number; startZoom: number } | null>(null);
  const panSessionRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
    moved: boolean;
  } | null>(null);
  const viewportBackdropPressRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressClickCloseRef = useRef(false);

  const abortPendingCommentSubmit = useCallback(() => {
    commentAbortRef.current?.abort();
    commentAbortRef.current = null;
  }, []);

  const handleRequestClose = useMemo(
    () => (
      onClose
        ? () => {
            previewSessionRef.current += 1;
            abortPendingCommentSubmit();
            onClose();
          }
        : undefined
    ),
    [abortPendingCommentSubmit, onClose],
  );

  const [loadedSizeEntry, setLoadedSizeEntry] = useState<{ src: string; width: number; height: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<ImageDimensions | null>(null);
  const [zoomEntry, setZoomEntry] = useState<{ src: string; percent: number } | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [mode, setMode] = useState<ImageEditingMode>("view");
  const [comments, setComments] = useState<ImageCommentEntry[]>([]);
  const [submittingComments, setSubmittingComments] = useState(false);
  const [confirmingDiscardComments, setConfirmingDiscardComments] = useState(false);
  const [toolbarPortalTarget, setToolbarPortalTarget] = useState<HTMLDivElement | null>(null);
  const [editingSurfaceRect, setEditingSurfaceRect] = useState<OverlaySurfaceRect | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  const naturalSize = useMemo(
    () => (loadedSizeEntry && loadedSizeEntry.src === item.src
      ? { width: loadedSizeEntry.width, height: loadedSizeEntry.height }
      : null),
    [item.src, loadedSizeEntry],
  );
  const customZoom = zoomEntry && zoomEntry.src === item.src ? zoomEntry.percent : null;
  const loadFailed = failedSrc === item.src;

  const setNaturalSize = useCallback(
    (dims: ImageDimensions | null) => {
      setLoadedSizeEntry((current) => {
        if (!dims) return current === null ? current : null;
        if (current && current.src === item.src && current.width === dims.width && current.height === dims.height) {
          return current;
        }
        return { src: item.src, width: dims.width, height: dims.height };
      });
    },
    [item.src],
  );
  const setCustomZoom = useCallback(
    (percent: number | null) => {
      setZoomEntry((current) => {
        if (percent === null) return current === null ? current : null;
        if (current && current.src === item.src && current.percent === percent) return current;
        return { src: item.src, percent };
      });
    },
    [item.src],
  );

  // Reset image-specific view state and abort pending submissions whenever target changes or unmounts.
  useEffect(() => {
    previewSessionRef.current += 1;
    abortPendingCommentSubmit();
    setMode("view");
    setComments([]);
    setSubmittingComments(false);
    setConfirmingDiscardComments(false);
    setEditingSurfaceRect(null);
    return () => {
      previewSessionRef.current += 1;
      abortPendingCommentSubmit();
    };
  }, [abortPendingCommentSubmit, item.id, item.src]);

  useEffect(() => {
    onEditingModeChange?.(mode);
  }, [mode, onEditingModeChange]);

  const discardCommentsNow = useCallback(() => {
    previewSessionRef.current += 1;
    abortPendingCommentSubmit();
    setSubmittingComments(false);
    setConfirmingDiscardComments(false);
    setComments([]);
    setMode("view");
  }, [abortPendingCommentSubmit]);

  const requestCancelComments = useCallback(() => {
    if (comments.length === 0) {
      discardCommentsNow();
      return;
    }
    setConfirmingDiscardComments(true);
  }, [comments.length, discardCommentsNow]);

  const commentDiscardDialogRef = useFocusTrap(confirmingDiscardComments);
  useEscapeKey(
    useCallback(() => setConfirmingDiscardComments(false), []),
    confirmingDiscardComments,
    commentDiscardDialogRef,
  );

  const handleWorkspaceEscape = useCallback((): boolean => {
    if (mode === "view") return false;
    if (mode === "markup" && markupRequestCancelRef.current) {
      markupRequestCancelRef.current();
      return true;
    }
    if (mode === "erase" && eraseRequestCancelRef.current) {
      eraseRequestCancelRef.current();
      return true;
    }
    if (mode === "comment") {
      requestCancelComments();
      return true;
    }
    setMode("view");
    return true;
  }, [mode, requestCancelComments]);

  useEffect(() => {
    if (registerEscapeCancel) {
      registerEscapeCancel(handleWorkspaceEscape);
      return () => registerEscapeCancel(null);
    }
    if (mode === "view") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target as HTMLElement | null;
      const workspace = stageRef.current;
      if (
        target
        && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
        && !workspace?.contains(target)
        && !toolbarPortalTarget?.contains(target)
      ) {
        return;
      }
      if (handleWorkspaceEscape()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleWorkspaceEscape, mode, registerEscapeCancel, toolbarPortalTarget]);

  const measureViewport = useCallback(() => {
    const dims = readElementDimensions(viewportRef.current);
    if (!dims) return;
    setViewportSize((current) =>
      current?.width === dims.width && current.height === dims.height ? current : dims,
    );
  }, []);

  const syncEditingSurfaceRect = useCallback(() => {
    const img = imageRef.current;
    if (!img) {
      setEditingSurfaceRect((current) => (current === null ? current : null));
      return;
    }
    const width = img.offsetWidth || img.clientWidth;
    const height = img.offsetHeight || img.clientHeight;
    if (width > 0 && height > 0) {
      const left = img.offsetLeft;
      const top = img.offsetTop;
      setEditingSurfaceRect((current) => (
        current && current.left === left && current.top === top && current.width === width && current.height === height
          ? current
          : { left, top, width, height }
      ));
    } else {
      setEditingSurfaceRect((current) => (current === null ? current : null));
    }
  }, []);

  useLayoutEffect(() => {
    measureViewport();
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    let rafId: number | null = null;
    const observer = new ResizeObserver(() => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measureViewport();
        syncEditingSurfaceRect();
      });
    });
    observer.observe(viewport);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [measureViewport, syncEditingSurfaceRect]);

  useLayoutEffect(() => {
    syncEditingSurfaceRect();
  }, [customZoom, mode, naturalSize, syncEditingSurfaceRect, viewportSize]);

  // Handle already-cached images (including data:image SVGs) whose load completed before effect attach.
  useEffect(() => {
    const img = imageRef.current;
    if (!img || !img.complete || loadFailed) return;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      if (!naturalSize || naturalSize.width !== img.naturalWidth || naturalSize.height !== img.naturalHeight) {
        setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
      }
    } else if (!naturalSize) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setNaturalSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    }
  }, [item.src, loadFailed, naturalSize, setNaturalSize]);

  const fitZoomPercent = useMemo(
    () => computeFitZoomPercent(naturalSize, viewportSize),
    [naturalSize, viewportSize],
  );

  const effectiveZoomPercent = customZoom ?? fitZoomPercent;

  const isScrollable = useMemo(() => {
    const viewport = viewportRef.current;
    if (viewport && (viewport.scrollWidth > viewport.clientWidth + 1 || viewport.scrollHeight > viewport.clientHeight + 1)) {
      return true;
    }
    if (!naturalSize || !viewportSize || effectiveZoomPercent === null) return false;
    const scaledW = (naturalSize.width * effectiveZoomPercent) / 100;
    const scaledH = (naturalSize.height * effectiveZoomPercent) / 100;
    return scaledW > viewportSize.width + 1 || scaledH > viewportSize.height + 1;
  }, [effectiveZoomPercent, naturalSize, viewportSize]);

  const applyZoomWithAnchor = useCallback(
    (nextZoom: number | null, anchor?: { clientX: number; clientY: number }) => {
      const viewport = viewportRef.current;
      const img = imageRef.current;
      if (!viewport || !img) {
        setCustomZoom(nextZoom);
        return;
      }
      const viewportRect = viewport.getBoundingClientRect();
      const imageRect = img.getBoundingClientRect();
      const focalX = anchor?.clientX ?? viewportRect.left + viewportRect.width / 2;
      const focalY = anchor?.clientY ?? viewportRect.top + viewportRect.height / 2;
      const relX = imageRect.width > 0 ? (focalX - imageRect.left) / imageRect.width : 0.5;
      const relY = imageRect.height > 0 ? (focalY - imageRect.top) / imageRect.height : 0.5;

      flushSync(() => {
        setCustomZoom(nextZoom);
      });

      const nextImageRect = img.getBoundingClientRect();
      if (nextImageRect.width > 0 && nextImageRect.height > 0) {
        const deltaX = nextImageRect.left + relX * nextImageRect.width - focalX;
        const deltaY = nextImageRect.top + relY * nextImageRect.height - focalY;
        viewport.scrollLeft = Math.max(0, viewport.scrollLeft + deltaX);
        viewport.scrollTop = Math.max(0, viewport.scrollTop + deltaY);
      }
      syncEditingSurfaceRect();
    },
    [setCustomZoom, syncEditingSurfaceRect],
  );

  const handleStepZoom = useCallback(
    (delta: number, anchor?: { clientX: number; clientY: number }) => {
      const current = effectiveZoomPercent;
      if (current === null) return;
      const ramp = computeZoomRamp(fitZoomPercent);
      if (delta > 0) {
        const next = ramp.find((value) => value > current + 0.5) ?? ramp[ramp.length - 1];
        applyZoomWithAnchor(next, anchor);
      } else if (delta < 0) {
        const reversed = [...ramp].reverse();
        const next = reversed.find((value) => value < current - 0.5) ?? ramp[0];
        applyZoomWithAnchor(next, anchor);
      }
    },
    [applyZoomWithAnchor, effectiveZoomPercent, fitZoomPercent],
  );

  const handleZoomCommand = useCallback(
    (command: ImagePreviewZoomCommand) => {
      if (loadFailed || !naturalSize || effectiveZoomPercent === null) return;
      if (command.type === "reset-zoom") {
        flushSync(() => {
          setCustomZoom(null);
        });
        if (viewportRef.current) {
          viewportRef.current.scrollLeft = 0;
          viewportRef.current.scrollTop = 0;
        }
        syncEditingSurfaceRect();
      } else {
        handleStepZoom(command.delta);
      }
    },
    [effectiveZoomPercent, handleStepZoom, loadFailed, naturalSize, syncEditingSurfaceRect],
  );

  const handleZoomCommandRef = useRef(handleZoomCommand);
  handleZoomCommandRef.current = handleZoomCommand;

  useEffect(() => {
    if (presentation !== "overlay") return;
    const releaseContext = retainImagePreviewContext();
    const unregisterHandler = registerImagePreviewZoomHandler((command) => {
      handleZoomCommandRef.current(command);
    });
    return () => {
      unregisterHandler();
      releaseContext();
    };
  }, [presentation]);

  useEffect(() => {
    if (presentation !== "overlay" || mode !== "view" || loadFailed) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented
        || event.altKey
        || event.isComposing
        || !imagePreviewAllowsKeyboardNavigation(event.target)
      ) {
        return;
      }
      const hasModifier = event.ctrlKey || event.metaKey;
      if (hasModifier && window.__MINICODE_RUNTIME__?.desktop) {
        return;
      }
      if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        handleZoomCommand({ type: "step-zoom", delta: 1 });
      } else if (event.key === "-") {
        event.preventDefault();
        handleZoomCommand({ type: "step-zoom", delta: -1 });
      } else if (event.key === "0") {
        event.preventDefault();
        handleZoomCommand({ type: "reset-zoom" });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleZoomCommand, loadFailed, mode, presentation]);

  // Wheel / trackpad pinch zoom handler (passive: false so browser page zoom is suppressed).
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const handleWheel = (event: WheelEvent) => {
      if (mode !== "view" || loadFailed) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const current = effectiveZoomPercent;
      if (current === null) return;
      event.preventDefault();
      event.stopPropagation();
      const bounds = viewport.getBoundingClientRect();
      const point = wheelZoomPoint(event, lastMousePosRef.current, bounds);
      const delta = event.deltaMode === 1
        ? 16 * event.deltaY
        : event.deltaMode === 2
          ? 800 * event.deltaY
          : event.deltaY;
      const clamped = Math.max(
        MIN_ZOOM_PERCENT,
        Math.min(MAX_ZOOM_PERCENT, current * Math.exp(-delta / 200)),
      );
      if (clamped !== current) {
        applyZoomWithAnchor(clamped, point);
      }
    };
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleWheel);
  }, [applyZoomWithAnchor, effectiveZoomPercent, loadFailed, mode]);

  const handleViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    lastMousePosRef.current = { clientX: event.clientX, clientY: event.clientY };

    if (mode !== "view" || loadFailed) return;

    if (event.pointerType === "touch") {
      viewportRef.current?.setPointerCapture?.(event.pointerId);
      activePointersRef.current.set(event.pointerId, {
        clientX: event.clientX,
        clientY: event.clientY,
      });
      if (activePointersRef.current.size === 2) {
        const pinch = pinchPoints(activePointersRef.current);
        if (pinch && effectiveZoomPercent !== null) {
          pinchSessionRef.current = {
            startDistance: pinch.distance,
            startZoom: effectiveZoomPercent,
          };
          panSessionRef.current = null;
          setIsPanning(false);
        }
        return;
      }
      if (activePointersRef.current.size === 1 && viewportRef.current) {
        panSessionRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startScrollLeft: viewportRef.current.scrollLeft,
          startScrollTop: viewportRef.current.scrollTop,
          moved: false,
        };
        setIsPanning(true);
      }
      return;
    }

    viewportBackdropPressRef.current = null;
    if (!event.isPrimary || event.button !== 0 || event.defaultPrevented) return;

    const target = event.target as HTMLElement | null;
    if (presentation === "overlay" && target === viewportRef.current) {
      viewportBackdropPressRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      suppressClickCloseRef.current = false;
      return;
    }
    if (presentation === "overlay") {
      suppressClickCloseRef.current = true;
    }

    if (!isScrollable || !viewportRef.current) return;
    if (target !== imageRef.current && target !== viewportRef.current) return;

    panSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startScrollLeft: viewportRef.current.scrollLeft,
      startScrollTop: viewportRef.current.scrollTop,
      moved: false,
    };
    suppressClickCloseRef.current = false;
    viewportRef.current.setPointerCapture?.(event.pointerId);
    setIsPanning(true);
  };

  const handleViewportPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    lastMousePosRef.current = { clientX: event.clientX, clientY: event.clientY };

    const backdropPress = viewportBackdropPressRef.current;
    if (backdropPress && backdropPress.pointerId === event.pointerId) {
      if (Math.hypot(event.clientX - backdropPress.x, event.clientY - backdropPress.y) > BACKDROP_CLICK_MAX_DRAG_PX) {
        viewportBackdropPressRef.current = null;
        suppressClickCloseRef.current = true;
      }
    }

    if (activePointersRef.current.has(event.pointerId)) {
      activePointersRef.current.set(event.pointerId, {
        clientX: event.clientX,
        clientY: event.clientY,
      });
      const pinchSession = pinchSessionRef.current;
      if (pinchSession && activePointersRef.current.size >= 2) {
        const pinch = pinchPoints(activePointersRef.current);
        if (pinch) {
          const ratio = pinch.distance / pinchSession.startDistance;
          const next = Math.max(
            MIN_ZOOM_PERCENT,
            Math.min(MAX_ZOOM_PERCENT, pinchSession.startZoom * ratio),
          );
          applyZoomWithAnchor(next, { clientX: pinch.clientX, clientY: pinch.clientY });
          return;
        }
      }
    }

    const pan = panSessionRef.current;
    const viewport = viewportRef.current;
    if (!pan || !viewport || pan.pointerId !== event.pointerId) return;
    const dx = event.clientX - pan.startX;
    const dy = event.clientY - pan.startY;
    if (Math.hypot(dx, dy) > 3) {
      pan.moved = true;
      suppressClickCloseRef.current = true;
    }
    viewport.scrollLeft = pan.startScrollLeft - dx;
    viewport.scrollTop = pan.startScrollTop - dy;
  };

  const handleViewportPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const backdropPress = viewportBackdropPressRef.current;
    if (backdropPress && backdropPress.pointerId === event.pointerId) {
      if (
        event.type === "pointercancel"
        || Math.hypot(event.clientX - backdropPress.x, event.clientY - backdropPress.y) > BACKDROP_CLICK_MAX_DRAG_PX
      ) {
        viewportBackdropPressRef.current = null;
        suppressClickCloseRef.current = true;
      }
    }

    const hadTouch = activePointersRef.current.has(event.pointerId);
    if (hadTouch) {
      activePointersRef.current.delete(event.pointerId);
      if (viewportRef.current?.hasPointerCapture?.(event.pointerId)) {
        viewportRef.current.releasePointerCapture(event.pointerId);
      }
      if (activePointersRef.current.size < 2) {
        pinchSessionRef.current = null;
      }
      const remaining = activePointersRef.current.entries().next().value;
      if (activePointersRef.current.size === 1 && remaining && viewportRef.current) {
        const [remId, remPt] = remaining;
        panSessionRef.current = {
          pointerId: remId,
          startX: remPt.clientX,
          startY: remPt.clientY,
          startScrollLeft: viewportRef.current.scrollLeft,
          startScrollTop: viewportRef.current.scrollTop,
          moved: false,
        };
      }
    }

    const pan = panSessionRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    panSessionRef.current = null;
    setIsPanning(false);
    if (!hadTouch && viewportRef.current?.hasPointerCapture?.(event.pointerId)) {
      viewportRef.current.releasePointerCapture(event.pointerId);
    }
    if (pan.moved) {
      queueMicrotask(() => {
        suppressClickCloseRef.current = false;
      });
    }
  };

  const handleBackdropClick = (event: ReactPointerEvent<HTMLDivElement> | React.MouseEvent<HTMLDivElement>) => {
    const backdropPress = viewportBackdropPressRef.current;
    viewportBackdropPressRef.current = null;
    const suppressed = suppressClickCloseRef.current;
    suppressClickCloseRef.current = false;
    if (presentation !== "overlay" || mode !== "view" || event.defaultPrevented) return;
    if (suppressed || event.target !== viewportRef.current) {
      return;
    }
    if (backdropPress) {
      if (Math.hypot(event.clientX - backdropPress.x, event.clientY - backdropPress.y) > BACKDROP_CLICK_MAX_DRAG_PX) {
        return;
      }
    } else if (event.detail !== 0) {
      return;
    }
    handleRequestClose?.();
  };

  const handleImageDoubleClick = (event: React.MouseEvent<HTMLImageElement>) => {
    if (mode !== "view" || loadFailed) return;
    event.stopPropagation();
    const anchor = { clientX: event.clientX, clientY: event.clientY };
    if (customZoom !== null) {
      applyZoomWithAnchor(null, anchor);
    } else {
      const target = fitZoomPercent !== null && fitZoomPercent < 95 ? 100 : 200;
      applyZoomWithAnchor(target, anchor);
    }
  };

  const handleImageLoad = (event: React.SyntheticEvent<HTMLImageElement>) => {
    const img = event.currentTarget;
    if (failedSrc === item.src) setFailedSrc(null);
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    } else {
      const rect = img.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setNaturalSize({ width: rect.width, height: rect.height });
      }
    }
    measureViewport();
    syncEditingSurfaceRect();
  };

  const handleImageError = () => {
    setFailedSrc(item.src);
    item.onError?.();
    onError?.();
  };

  const handleSubmitComments = async () => {
    if (comments.length === 0 || submittingComments) return;
    const sessionToken = previewSessionRef.current;
    const controller = new AbortController();
    commentAbortRef.current?.abort();
    commentAbortRef.current = controller;
    const owner = captureImagePreviewOwner(item);
    setSubmittingComments(true);
    try {
      const result = await submitImageCommentsToConversation(item, comments, {
        signal: controller.signal,
        owner,
      });
      if (controller.signal.aborted || previewSessionRef.current !== sessionToken) {
        return;
      }
      if (result.ok) {
        setComments([]);
        setMode("view");
        if (presentation === "overlay") {
          handleRequestClose?.();
        }
      }
    } finally {
      if (commentAbortRef.current === controller) {
        commentAbortRef.current = null;
      }
      if (previewSessionRef.current === sessionToken) {
        setSubmittingComments(false);
      }
    }
  };

  const handleServerGateNotice = (actionLabel: string) => {
    pushToast(
      tr("{v0}需要服务端图片编辑接口支持，当前暂未启用。", { v0: actionLabel }),
      "info",
      2800,
    );
  };

  const customImageStyle = useMemo(() => {
    const targetZoom = customZoom ?? fitZoomPercent;
    if (targetZoom === null || !naturalSize) return undefined;
    return {
      width: `${(naturalSize.width * targetZoom) / 100}px`,
      height: `${(naturalSize.height * targetZoom) / 100}px`,
      maxWidth: "none",
      maxHeight: "none",
    };
  }, [customZoom, fitZoomPercent, naturalSize]);

  const showToolbar = !hideToolbar && !loadFailed && Boolean(item.src) && item.editable !== false;

  return (
    <div
      ref={stageRef}
      className={`mc-image-preview-workspace mc-image-preview-workspace-${presentation}${className ? ` ${className}` : ""}`}
      data-image-preview-workspace=""
      data-editing-mode={mode}
    >
      <ImagePreviewHeader
        item={item}
        presentation={presentation}
        zoomPercent={effectiveZoomPercent}
        isFitZoom={customZoom === null}
        naturalSize={naturalSize}
        navigationDisabled={navigationDisabled || mode !== "view"}
        hideHostOpenActions={hideHostOpenActions}
        onSelectZoomPercent={(percent) => applyZoomWithAnchor(percent)}
        onSelectZoomToFit={() => applyZoomWithAnchor(null)}
        onOpenInSidePanel={onOpenInSidePanel}
        onOpenOverlay={onOpenOverlay}
        onClose={handleRequestClose}
        extraTrailing={extraTrailing}
      />

      {!hideToolbar && !loadFailed && Boolean(item.src) && (
        <div className="mc-playground-strip" data-testid="image-playground-strip">
          <div className="mc-playground-strip-group" role="tablist" aria-label={isEn ? "Playground view mode" : "图像工作区视图模式"}>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "focused"}
              className="mc-playground-tab-btn"
              data-active={viewMode === "focused" ? "true" : undefined}
              onClick={() => setViewMode("focused")}
            >
              <span>{isEn ? "Focused" : "专注视图"}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "canvas"}
              className="mc-playground-tab-btn"
              data-active={viewMode === "canvas" ? "true" : undefined}
              onClick={() => setViewMode("canvas")}
            >
              <Columns2 size={13} aria-hidden="true" />
              <span>{isEn ? "Canvas" : "画布视图"}</span>
            </button>
          </div>

          <div className="mc-playground-strip-group">
            {viewMode === "canvas" && (
              <button
                type="button"
                className="mc-playground-tab-btn"
                aria-pressed={multiSelectMode}
                data-active={multiSelectMode ? "true" : undefined}
                onClick={() => setMultiSelectMode((value) => !value)}
              >
                <ListChecks size={13} aria-hidden="true" />
                <span>{isEn ? "Multi-select annotate" : "多选批注"}</span>
              </button>
            )}
            {viewMode === "focused" && (
              <button
                type="button"
                className="mc-playground-tab-btn"
                aria-pressed={layerPanelOpen}
                data-active={layerPanelOpen ? "true" : undefined}
                onClick={() => setLayerPanelOpen((value) => !value)}
              >
                <Layers size={13} aria-hidden="true" />
                <span>{isEn ? "Spatial layers" : "空间图层"}</span>
              </button>
            )}
            {animationInfo.hasAnimation && viewMode === "focused" && (
              <div className="mc-playground-strip-group" role="tablist" aria-label={isEn ? "Animation variant" : "动图变体切换"}>
                {([
                  ["original", isEn ? "Original" : "原图"],
                  ["gif", "GIF"],
                  ["spritesheet", isEn ? "Spritesheet" : "精灵图"],
                ] as const).map(([variant, label]) => (
                  <button
                    key={variant}
                    type="button"
                    role="tab"
                    aria-selected={animationVariant === variant}
                    className="mc-playground-tab-btn"
                    data-active={animationVariant === variant ? "true" : undefined}
                    onClick={() => setAnimationVariant(variant)}
                  >
                    {variant === "spritesheet" && <Sparkles size={12} aria-hidden="true" />}
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="mc-image-preview-stage" style={layerPanelOpen && viewMode === "focused" ? { display: "flex", flexDirection: "row" } : undefined}>
        {loadFailed && errorFallback ? (
          errorFallback
        ) : viewMode === "canvas" ? (
          <Suspense fallback={null}>
            <LazyImagePlaygroundCanvas
              items={playgroundItems}
              activeItemId={item.id}
              multiSelectMode={multiSelectMode}
              selectedIds={selectedItemIds}
              annotationsByItem={batchAnnotations}
              onToggleSelect={toggleSelectedItem}
              onUpdateAnnotation={(id, note) =>
                setBatchAnnotations((current) => ({ ...current, [id]: note }))
              }
              onFocusItem={(index) => {
                onSelectItem?.(index);
                setViewMode("focused");
              }}
              onSubmitBatch={applyPlaygroundToComposer}
            />
          </Suspense>
        ) : animationInfo.hasAnimation && animationVariant === "spritesheet" ? (
          <Suspense fallback={null}>
            <LazyImageSpritesheetPreview
              title={item.title || item.alt || "animation"}
              animation={animationInfo}
            />
          </Suspense>
        ) : (
          <div
            ref={viewportRef}
            className={`mc-image-preview-viewport user-image-preview-viewport${isScrollable && mode === "view" ? " is-pannable" : ""}${isPanning ? " is-panning" : ""}`}
            onPointerDown={handleViewportPointerDown}
            onPointerMove={handleViewportPointerMove}
            onPointerUp={handleViewportPointerEnd}
            onPointerCancel={handleViewportPointerEnd}
            onLostPointerCapture={handleViewportPointerEnd}
            onClick={handleBackdropClick}
          >
            <img
              ref={imageRef}
              className="mc-image-preview-image user-image-preview-image"
              src={displayedSrc}
              alt={item.alt || item.title || tr("图片预览")}
              referrerPolicy={item.referrerPolicy}
              draggable={false}
              style={customImageStyle}
              onLoad={handleImageLoad}
              onError={handleImageError}
              onDoubleClick={handleImageDoubleClick}
              onClick={(event) => {
                if (presentation === "overlay") event.stopPropagation();
              }}
            />

            {mode !== "view" && !loadFailed && (
              <div
                className="mc-image-editing-surface"
                style={
                  editingSurfaceRect
                    ? {
                        left: editingSurfaceRect.left,
                        top: editingSurfaceRect.top,
                        width: editingSurfaceRect.width,
                        height: editingSurfaceRect.height,
                      }
                    : { inset: 0 }
                }
              >
                <Suspense fallback={null}>
                  {mode === "comment" && (
                    <LazyImageCommentLayer
                      active
                      comments={comments}
                      disabled={submittingComments}
                      onAddComment={(entry) => setComments((prev) => [...prev, entry])}
                      onUpdateComment={(id, text) =>
                        setComments((prev) => prev.map((entry) => (entry.id === id ? { ...entry, text } : entry)))
                      }
                      onDeleteComment={(id) =>
                        setComments((prev) => prev.filter((entry) => entry.id !== id))
                      }
                    />
                  )}
                  {mode === "erase" && (
                    <LazyImageEraseLayer
                      item={item}
                      naturalSize={naturalSize}
                      capabilities={capabilities}
                      toolbarPortalTarget={toolbarPortalTarget}
                      registerRequestCancel={(handler) => {
                        eraseRequestCancelRef.current = handler;
                      }}
                      onCancel={() => setMode("view")}
                    />
                  )}
                  {mode === "markup" && (
                    <LazyImageMarkupEditor
                      item={item}
                      imageElement={imageRef.current}
                      naturalSize={naturalSize}
                      toolbarPortalTarget={toolbarPortalTarget}
                      registerRequestCancel={(handler) => {
                        markupRequestCancelRef.current = handler;
                      }}
                      onCancel={() => setMode("view")}
                      onSaved={() => {
                        setMode("view");
                        if (presentation === "overlay") {
                          handleRequestClose?.();
                        }
                      }}
                    />
                  )}
                </Suspense>
              </div>
            )}
          </div>
        )}

        {layerPanelOpen && viewMode === "focused" && !loadFailed && (
          <Suspense fallback={null}>
            <LazyImageSpatialLayerPanel
              imageId={item.id}
              imageTitle={item.title || item.alt || item.id}
              actions={spatialActions}
              onAddAction={(action) => setSpatialActions((current) => [...current, action])}
              onRemoveAction={(id) => setSpatialActions((current) => current.filter((entry) => entry.id !== id))}
              onSendToComposer={applyPlaygroundToComposer}
            />
          </Suspense>
        )}

        {showToolbar && viewMode === "focused" && animationVariant !== "spritesheet" && (
          <ImagePreviewToolbar
            mode={mode}
            capabilities={capabilities}
            dragBoundaryRef={stageRef}
            commentCount={comments.length}
            submittingComments={submittingComments}
            onStartMarkup={() => setMode("markup")}
            onStartComment={() => setMode("comment")}
            onSubmitComments={() => void handleSubmitComments()}
            onCancelComment={requestCancelComments}
            onStartErase={() => setMode("erase")}
            onSelectRemoveBackground={() => handleServerGateNotice(tr("移除背景"))}
            onSelectResizeRatio={() => handleServerGateNotice(tr("调整大小"))}
            portalTargetRef={setToolbarPortalTarget}
          />
        )}
      </div>
      {confirmingDiscardComments && createPortal(
        <div
          className="mc-image-discard-backdrop"
          data-reduced-motion={reducedMotion ? "true" : "false"}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              event.stopPropagation();
              setConfirmingDiscardComments(false);
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div
            ref={commentDiscardDialogRef}
            className="mc-image-discard-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mc-image-comment-discard-title"
            aria-describedby="mc-image-comment-discard-desc"
            tabIndex={-1}
          >
            <form
              onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setConfirmingDiscardComments(false);
              }}
            >
              <header className="mc-image-discard-header">
                <h2 id="mc-image-comment-discard-title" className="mc-image-discard-title">
                  {tr("放弃评论？")}
                </h2>
              </header>
              <div className="mc-image-discard-body">
                <p id="mc-image-comment-discard-desc" className="mc-image-discard-desc">
                  {tr("你的评论将不会被保存")}
                </p>
                <div className="mc-image-discard-actions">
                  <button type="submit" autoFocus className="mc-image-discard-btn is-primary">
                    {tr("继续评论")}
                  </button>
                  <button
                    type="button"
                    className="mc-image-discard-btn is-danger"
                    onClick={discardCommentsNow}
                  >
                    {tr("放弃评论")}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
