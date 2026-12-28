import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { appearanceColorTokens, defaultAppearanceColors } from "../../lib/appearance-colors";
import { useAppStore } from "../../stores";
import { useImagePreviewI18n } from "./image-preview-i18n";
import {
  CloseIcon,
  CommentIcon,
  DragHandleIcon,
  EraseIcon,
  MarkupIcon,
  RatioLandscapeIcon,
  RatioPortraitIcon,
  RatioSquareIcon,
  RatioStoryIcon,
  RatioWidescreenIcon,
  RemoveBgIcon,
  ResizeIcon,
} from "./image-preview-icons";
import type { ImageEditingCapabilities } from "./image-preview-state";

export const TOOLBAR_POSITION_STORAGE_KEY = "image-editing-toolbar-position-v2";

export type ImageEditingMode = "view" | "markup" | "comment" | "erase";

export interface ToolbarPosition {
  x: number;
  y: number;
}

const RESIZE_RATIOS = [
  { ratio: "1:1", labelKey: "正方形", Icon: RatioSquareIcon },
  { ratio: "3:4", labelKey: "竖版", Icon: RatioPortraitIcon },
  { ratio: "9:16", labelKey: "故事", Icon: RatioStoryIcon },
  { ratio: "4:3", labelKey: "横版", Icon: RatioLandscapeIcon },
  { ratio: "16:9", labelKey: "宽屏", Icon: RatioWidescreenIcon },
] as const;

function readSavedToolbarPosition(): ToolbarPosition | null {
  try {
    const raw = window.localStorage.getItem(TOOLBAR_POSITION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as ToolbarPosition).x === "number" &&
      typeof (parsed as ToolbarPosition).y === "number"
    ) {
      const x = (parsed as ToolbarPosition).x;
      const y = (parsed as ToolbarPosition).y;
      if (x >= 0 && x <= 1 && y >= 0 && y <= 1) return { x, y };
    }
  } catch {
    // Ignore storage read issues.
  }
  return null;
}

function saveToolbarPosition(pos: ToolbarPosition | null) {
  try {
    if (!pos) window.localStorage.removeItem(TOOLBAR_POSITION_STORAGE_KEY);
    else window.localStorage.setItem(TOOLBAR_POSITION_STORAGE_KEY, JSON.stringify(pos));
  } catch {
    // Ignore storage write issues.
  }
}

export interface ImagePreviewToolbarProps {
  mode: ImageEditingMode;
  capabilities: ImageEditingCapabilities;
  dragBoundaryRef: RefObject<HTMLElement | null>;
  disabled?: boolean;
  commentCount: number;
  submittingComments?: boolean;
  onStartMarkup: () => void;
  onStartComment: () => void;
  onSubmitComments: () => void;
  onCancelComment: () => void;
  onStartErase: () => void;
  onSelectRemoveBackground: () => void;
  onSelectResizeRatio: (ratio: string) => void;
  portalTargetRef: (element: HTMLDivElement | null) => void;
}

export function ImagePreviewToolbar({
  mode,
  capabilities,
  dragBoundaryRef,
  disabled = false,
  commentCount,
  submittingComments = false,
  onStartMarkup,
  onStartComment,
  onSubmitComments,
  onCancelComment,
  onStartErase,
  onSelectRemoveBackground,
  onSelectResizeRatio,
  portalTargetRef,
}: ImagePreviewToolbarProps) {
  const { t: tr } = useImagePreviewI18n();
  const darkColors = useAppStore((state) => state.appearanceColors.dark);
  const darkTheme = useAppStore((state) => state.appearanceThemes.dark);
  const darkStyle = useMemo(() => appearanceColorTokens(
    darkColors ?? defaultAppearanceColors.dark, "dark", darkTheme,
  ) as CSSProperties, [darkColors, darkTheme]);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const resizeBtnRef = useRef<HTMLButtonElement | null>(null);
  const resizeMenuRef = useRef<HTMLDivElement | null>(null);

  const [position, setPosition] = useState<ToolbarPosition | null>(() =>
    typeof window !== "undefined" ? readSavedToolbarPosition() : null,
  );
  const [translate, setTranslate] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [resizeOpen, setResizeOpen] = useState(false);
  const [resizeMenuPos, setResizeMenuPos] = useState<{ left: number; bottom: number }>({
    left: 0,
    bottom: 0,
  });

  const dragStateRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startOffsetX: number;
    startOffsetY: number;
  } | null>(null);

  const getBounds = () => {
    const stage = stageRef.current;
    const pill = pillRef.current;
    if (!stage || !pill) return null;
    const stageRect = stage.getBoundingClientRect();
    const boundaryNode = dragBoundaryRef?.current;
    const boundary = boundaryNode?.getBoundingClientRect() ?? stageRect;
    const pillWidth = pill.offsetWidth || pill.getBoundingClientRect().width;
    const pillHeight = pill.offsetHeight || pill.getBoundingClientRect().height;
    if (stageRect.width <= 0 || stageRect.height <= 0 || pillWidth <= 0 || pillHeight <= 0) return null;
    const baseLeft = stageRect.left + (stageRect.width - pillWidth) / 2;
    const baseTop = stageRect.bottom - pillHeight;
    const insetX = boundaryNode ? Math.min(12, Math.max(0, (boundary.width - pillWidth) / 2)) : 0;
    const insetY = boundaryNode ? Math.min(14, Math.max(0, (boundary.height - pillHeight) / 2)) : 0;
    const allowedLeft = boundary.left + insetX;
    const allowedRight = boundary.right - insetX;
    const allowedTop = boundary.top + insetY;
    const allowedBottom = boundary.bottom - insetY;
    const minX = allowedLeft - baseLeft;
    const maxX = allowedRight - pillWidth - baseLeft;
    const minY = allowedTop - baseTop;
    const maxY = allowedBottom - pillHeight - baseTop;
    return {
      minX: Math.min(minX, maxX),
      maxX: Math.max(minX, maxX),
      minY: Math.min(minY, maxY),
      maxY: Math.max(minY, maxY),
    };
  };

  useLayoutEffect(() => {
    const syncOffset = () => {
      const bounds = getBounds();
      if (!bounds) return;
      if (!position) {
        setTranslate({ x: 0, y: 0 });
        return;
      }
      const nextX = bounds.minX + position.x * (bounds.maxX - bounds.minX);
      const nextY = bounds.minY + position.y * (bounds.maxY - bounds.minY);
      setTranslate({
        x: Math.max(bounds.minX, Math.min(bounds.maxX, nextX)),
        y: Math.max(bounds.minY, Math.min(bounds.maxY, nextY)),
      });
    };
    syncOffset();
    window.addEventListener("resize", syncOffset);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncOffset) : null;
    if (observer) {
      if (stageRef.current) observer.observe(stageRef.current);
      if (pillRef.current) observer.observe(pillRef.current);
      if (dragBoundaryRef.current) observer.observe(dragBoundaryRef.current);
    }
    return () => {
      window.removeEventListener("resize", syncOffset);
      observer?.disconnect();
    };
  }, [position, mode]);

  const syncResizeMenuPos = useCallback(() => {
    const button = resizeBtnRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const menu = resizeMenuRef.current;
    const menuWidth = menu?.offsetWidth || menu?.getBoundingClientRect().width || 0;
    // Native bqtn.Content uses 6px collision padding while keeping center alignment.
    const minLeft = menuWidth / 2 + 6;
    const maxLeft = Math.max(minLeft, window.innerWidth - menuWidth / 2 - 6);
    const nextLeft = Math.max(minLeft, Math.min(rect.left + rect.width / 2, maxLeft));
    const nextBottom = window.innerHeight - rect.top + 8;
    setResizeMenuPos((prev) =>
      prev.left === nextLeft && prev.bottom === nextBottom
        ? prev
        : { left: nextLeft, bottom: nextBottom },
    );
  }, []);

  useLayoutEffect(() => {
    if (!resizeOpen) return;
    let rafId: number | null = null;
    const scheduleSync = () => {
      syncResizeMenuPos();
      if (typeof requestAnimationFrame === "function") {
        if (rafId !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
        }
        rafId = requestAnimationFrame(() => {
          rafId = null;
          syncResizeMenuPos();
        });
      }
    };
    scheduleSync();
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("scroll", scheduleSync, true);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    if (observer) {
      if (resizeMenuRef.current) observer.observe(resizeMenuRef.current);
      if (resizeBtnRef.current) observer.observe(resizeBtnRef.current);
      if (pillRef.current) observer.observe(pillRef.current);
      if (stageRef.current) observer.observe(stageRef.current);
      if (dragBoundaryRef.current) observer.observe(dragBoundaryRef.current);
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", scheduleSync, true);
      observer?.disconnect();
    };
  }, [dragBoundaryRef, mode, resizeOpen, syncResizeMenuPos, translate.x, translate.y]);

  useEffect(() => {
    if (!resizeOpen) return;
    const closeOnPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (resizeMenuRef.current?.contains(target) || resizeBtnRef.current?.contains(target)) return;
      setResizeOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setResizeOpen(false);
        resizeBtnRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", closeOnPointerDown, true);
    window.addEventListener("keydown", closeOnEscape, true);
    return () => {
      window.removeEventListener("pointerdown", closeOnPointerDown, true);
      window.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [resizeOpen]);

  const commitOffset = (rawX: number, rawY: number) => {
    const bounds = getBounds();
    if (!bounds) return;
    const clampedX = Math.max(bounds.minX, Math.min(bounds.maxX, rawX));
    const clampedY = Math.max(bounds.minY, Math.min(bounds.maxY, rawY));
    setTranslate({ x: clampedX, y: clampedY });
    const normX = bounds.maxX === bounds.minX ? 0.5 : (clampedX - bounds.minX) / (bounds.maxX - bounds.minX);
    const normY = bounds.maxY === bounds.minY ? 1 : (clampedY - bounds.minY) / (bounds.maxY - bounds.minY);
    const nextPos = { x: normX, y: normY };
    setPosition(nextPos);
    saveToolbarPosition(nextPos);
  };

  const handleGripPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    dragStateRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffsetX: translate.x,
      startOffsetY: translate.y,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleGripPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const active = dragStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    commitOffset(
      active.startOffsetX + (event.clientX - active.startClientX),
      active.startOffsetY + (event.clientY - active.startClientY),
    );
  };

  const handleGripPointerEnd = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const active = dragStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleGripKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const step = 10;
    if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      setPosition(null);
      saveToolbarPosition(null);
      setTranslate({ x: 0, y: 0 });
      return;
    }
    let dx = 0;
    let dy = 0;
    if (event.key === "ArrowLeft") dx = -step;
    else if (event.key === "ArrowRight") dx = step;
    else if (event.key === "ArrowUp") dy = -step;
    else if (event.key === "ArrowDown") dy = step;
    else return;
    event.preventDefault();
    event.stopPropagation();
    commitOffset(translate.x + dx, translate.y + dy);
  };

  const toggleResizeMenu = () => {
    if (!resizeOpen) {
      syncResizeMenuPos();
    }
    setResizeOpen((prev) => !prev);
  };

  const serverGateReason = tr("当前后端暂未提供服务端图片编辑端点");

  return (
    <div ref={stageRef} className="mc-image-preview-toolbar-stage" data-image-preview-toolbar="">
      <div
        ref={pillRef}
        className="mc-image-preview-toolbar-pill"
        data-theme="dark"
        role="toolbar"
        aria-label={tr("图片编辑工具")}
        style={{ ...darkStyle, colorScheme: "dark", transform: `translate(${translate.x}px, ${translate.y}px)` }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="mc-image-preview-toolbar-drag"
          aria-label={tr("移动工具栏")}
          title={tr("拖动或使用方向键移动。按 Home 重置。")}
          onPointerDown={handleGripPointerDown}
          onPointerMove={handleGripPointerMove}
          onPointerUp={handleGripPointerEnd}
          onPointerCancel={handleGripPointerEnd}
          onLostPointerCapture={handleGripPointerEnd}
          onKeyDown={handleGripKeyDown}
        >
          <DragHandleIcon size={14} aria-hidden="true" />
        </button>

        <div className="mc-image-preview-toolbar-content">
          {mode === "view" && (
            <>
              <button
                type="button"
                className="mc-image-preview-tool-btn"
                disabled={disabled || !capabilities.localMarkup}
                onClick={onStartMarkup}
              >
                <MarkupIcon size={18} aria-hidden="true" />
                <span>{tr("标注")}</span>
              </button>

              <button
                type="button"
                className="mc-image-preview-tool-btn"
                disabled={disabled || !capabilities.localComment}
                onClick={onStartComment}
              >
                <CommentIcon size={18} aria-hidden="true" />
                <span>{tr("添加评论")}</span>
              </button>

              <button
                type="button"
                className="mc-image-preview-tool-btn"
                disabled={disabled || !capabilities.serverRemoveBackground}
                title={capabilities.serverRemoveBackground ? tr("移除背景") : `${tr("移除背景")}（${serverGateReason}）`}
                aria-label={tr("移除背景")}
                onClick={onSelectRemoveBackground}
              >
                <RemoveBgIcon size={18} aria-hidden="true" />
                <span>{tr("移除背景")}</span>
              </button>

              <button
                type="button"
                className="mc-image-preview-tool-btn"
                disabled={disabled || !capabilities.localEraseMask}
                onClick={onStartErase}
              >
                <EraseIcon size={18} aria-hidden="true" />
                <span>{tr("擦除")}</span>
              </button>

              <button
                ref={resizeBtnRef}
                type="button"
                className="mc-image-preview-tool-btn"
                disabled={disabled}
                aria-haspopup="menu"
                aria-expanded={resizeOpen}
                title={capabilities.serverResize ? tr("调整大小") : `${tr("调整大小")}（${serverGateReason}）`}
                onClick={toggleResizeMenu}
              >
                <ResizeIcon size={18} aria-hidden="true" />
                <span>{tr("调整大小")}</span>
              </button>
            </>
          )}

          {mode === "comment" && (
            <div className="mc-image-preview-subbar">
              <span className={`mc-image-preview-subbar-status${commentCount === 0 ? " is-muted" : ""}`}>
                {commentCount === 0
                  ? tr("点击图片以添加评论")
                  : tr("{v0} 条评论", { v0: String(commentCount) })}
              </span>
              <button
                type="button"
                className="mc-image-preview-accent-btn"
                disabled={commentCount === 0 || submittingComments}
                onClick={onSubmitComments}
              >
                <span>{submittingComments ? tr("发送中…") : tr("发送")}</span>
              </button>
              <button
                type="button"
                className="mc-image-preview-tool-btn mc-image-preview-tool-btn-icon"
                disabled={submittingComments}
                aria-label={tr("取消")}
                onClick={onCancelComment}
              >
                <CloseIcon size={16} aria-hidden="true" />
              </button>
            </div>
          )}

          {(mode === "markup" || mode === "erase") && (
            <div ref={portalTargetRef} className="mc-image-preview-subbar-portal" />
          )}
        </div>
      </div>

      {resizeOpen && createPortal(
        <div
          ref={resizeMenuRef}
          className="mc-image-preview-menu mc-image-preview-resize-menu"
          role="menu"
          aria-label={tr("调整大小")}
          style={{
            left: resizeMenuPos.left,
            bottom: resizeMenuPos.bottom,
            transform: "translateX(-50%)",
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {!capabilities.serverResize && (
            <div className="mc-image-preview-menu-notice" role="note">
              {serverGateReason}
            </div>
          )}
          {RESIZE_RATIOS.map(({ ratio, labelKey, Icon }) => (
            <button
              key={ratio}
              type="button"
              role="menuitem"
              disabled={!capabilities.serverResize}
              className="mc-image-preview-menu-item mc-image-preview-menu-item-ratio"
              onClick={() => {
                setResizeOpen(false);
                onSelectResizeRatio(ratio);
              }}
            >
              <span className="mc-image-preview-menu-ratio-left">
                <Icon size={16} aria-hidden="true" />
                <span>{tr(labelKey)}</span>
              </span>
              <span className="mc-image-preview-menu-ratio-val">{ratio}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
