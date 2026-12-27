import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useImagePreviewI18n } from "./image-preview-i18n";
import { FocusTrapParentContext, hasOtherActiveFocusTrap, isImeComposingEvent } from "../../hooks/useFocusTrap";
import { CloseIcon, TrashIcon } from "./image-preview-icons";
import type { ImageCommentEntry } from "./image-preview-composer-bridge";

export interface ImageCommentLayerProps {
  active: boolean;
  comments: ImageCommentEntry[];
  disabled?: boolean;
  onAddComment: (entry: ImageCommentEntry) => void;
  onUpdateComment: (id: string, text: string) => void;
  onDeleteComment: (id: string) => void;
}

interface DraftPin {
  x: number;
  y: number;
}

const COMMENT_CLICK_MAX_DRAG_PX = 8;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

function createCommentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `img-comment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function ImageCommentLayer({
  active,
  comments,
  disabled = false,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
}: ImageCommentLayerProps) {
  const { t: tr } = useImagePreviewI18n();
  const parentTrapRef = useContext(FocusTrapParentContext);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const surfaceButtonRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const pinRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const isComposingRef = useRef(false);
  const pointerDownRef = useRef<{ pointerId: number; clientX: number; clientY: number } | null>(null);
  const suppressNextClickRef = useRef(false);

  const [hoverPin, setHoverPin] = useState<DraftPin | null>(null);
  const [draftPin, setDraftPin] = useState<DraftPin | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [inputValue, setInputValue] = useState("");
  const [surfaceSize, setSurfaceSize] = useState<{ width: number; height: number }>({
    width: 600,
    height: 400,
  });

  useEffect(() => {
    if (!active) {
      isComposingRef.current = false;
      pointerDownRef.current = null;
      suppressNextClickRef.current = false;
      setHoverPin(null);
      setDraftPin(null);
      setEditingId(null);
      setInputValue("");
    }
  }, [active]);

  useEffect(() => {
    if (disabled) {
      pointerDownRef.current = null;
      suppressNextClickRef.current = false;
    }
  }, [disabled]);

  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const updateSize = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSurfaceSize({ width: rect.width, height: rect.height });
      }
    };
    updateSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (draftPin || editingId) {
      queueMicrotask(() => {
        inputRef.current?.focus();
      });
    }
  }, [draftPin, editingId]);

  const activePin = useMemo(() => {
    if (draftPin) {
      return { kind: "draft" as const, id: "__draft__", x: draftPin.x, y: draftPin.y };
    }
    if (editingId) {
      const target = comments.find((entry) => entry.id === editingId);
      if (target) {
        return { kind: "edit" as const, id: target.id, x: target.x, y: target.y };
      }
    }
    return null;
  }, [comments, draftPin, editingId]);

  const popoverPlacement = useMemo(() => {
    if (!activePin) return null;
    const pinPxX = activePin.x * surfaceSize.width;
    const pinPxY = activePin.y * surfaceSize.height;
    const openLeft = pinPxX > surfaceSize.width - 260 && pinPxX > 260;
    const openAbove = pinPxY > surfaceSize.height - 110 && pinPxY > 110;
    return {
      horizontalClass: openLeft ? "is-left" : "is-right",
      verticalClass: openAbove ? "is-above" : "is-below",
    };
  }, [activePin, surfaceSize.height, surfaceSize.width]);

  if (!active && comments.length === 0) return null;

  const restoreCommentFocus = (preferred?: HTMLElement | null) => {
    const candidates = [preferred, returnFocusRef.current, surfaceButtonRef.current];
    returnFocusRef.current = null;
    queueMicrotask(() => {
      if (hasOtherActiveFocusTrap(parentTrapRef?.current ?? null)) return;
      for (const target of candidates) {
        if (!target?.isConnected) continue;
        if (target instanceof HTMLButtonElement && target.disabled) continue;
        target.focus({ preventScroll: true });
        return;
      }
    });
  };

  const commitDraftOrEdit = () => {
    isComposingRef.current = false;
    const trimmed = inputValue.trim();
    if (draftPin) {
      if (trimmed) {
        onAddComment({
          id: createCommentId(),
          x: draftPin.x,
          y: draftPin.y,
          text: trimmed,
        });
      }
      setDraftPin(null);
      setInputValue("");
      restoreCommentFocus(surfaceButtonRef.current);
      return;
    }
    if (editingId) {
      const deleted = !trimmed;
      const pin = !deleted ? pinRefs.current.get(editingId) ?? null : null;
      if (trimmed) {
        onUpdateComment(editingId, trimmed);
      } else {
        onDeleteComment(editingId);
      }
      setEditingId(null);
      setInputValue("");
      restoreCommentFocus(deleted ? surfaceButtonRef.current : pin);
    }
  };

  const cancelDraftOrEdit = (options?: { restoreFocus?: boolean; deleted?: boolean }) => {
    const restore = options?.restoreFocus ?? true;
    const pin = !options?.deleted && editingId ? pinRefs.current.get(editingId) ?? null : null;
    isComposingRef.current = false;
    setDraftPin(null);
    setEditingId(null);
    setInputValue("");
    if (restore) {
      restoreCommentFocus(options?.deleted ? surfaceButtonRef.current : pin);
    } else {
      returnFocusRef.current = null;
    }
  };

  const isSurfaceTarget = (target: EventTarget | null) =>
    target === rootRef.current || target === surfaceButtonRef.current;

  const openDraftAt = (x: number, y: number) => {
    returnFocusRef.current = surfaceButtonRef.current;
    setEditingId(null);
    setDraftPin({ x, y });
    setInputValue("");
    setHoverPin(null);
  };

  const openDraftAtClient = (clientX: number, clientY: number) => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    openDraftAt(
      clampUnit((clientX - rect.left) / rect.width),
      clampUnit((clientY - rect.top) / rect.height),
    );
  };

  const updateHoverAtClient = (clientX: number, clientY: number) => {
    if (!active || disabled || draftPin || editingId || pointerDownRef.current !== null) {
      if (hoverPin) setHoverPin(null);
      return;
    }
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    setHoverPin({
      x: clampUnit((clientX - rect.left) / rect.width),
      y: clampUnit((clientY - rect.top) / rect.height),
    });
  };

  const handleSurfacePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active) return;
    if (!isSurfaceTarget(event.target)) return;
    if (disabled || event.defaultPrevented || event.button !== 0 || event.isPrimary === false) {
      pointerDownRef.current = null;
      return;
    }
    event.stopPropagation();
    pointerDownRef.current = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
    };
    suppressNextClickRef.current = false;
  };

  const handleSurfacePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = pointerDownRef.current;
    if (start && start.pointerId === event.pointerId) {
      if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > COMMENT_CLICK_MAX_DRAG_PX) {
        pointerDownRef.current = null;
        suppressNextClickRef.current = true;
      }
    }
    updateHoverAtClient(event.clientX, event.clientY);
  };

  const handleSurfacePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = pointerDownRef.current;
    pointerDownRef.current = null;
    if (!start || start.pointerId !== event.pointerId || !active || disabled || event.defaultPrevented) {
      return;
    }
    if (!isSurfaceTarget(event.target)) {
      suppressNextClickRef.current = true;
      return;
    }
    event.stopPropagation();
    if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > COMMENT_CLICK_MAX_DRAG_PX) {
      suppressNextClickRef.current = true;
      return;
    }
    suppressNextClickRef.current = true;
    if (draftPin || editingId) {
      cancelDraftOrEdit({ restoreFocus: false });
      return;
    }
    openDraftAtClient(event.clientX, event.clientY);
  };

  const handleSurfacePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointerDownRef.current && pointerDownRef.current.pointerId === event.pointerId) {
      pointerDownRef.current = null;
      suppressNextClickRef.current = true;
    }
    setHoverPin(null);
  };

  const handleSurfaceLeave = () => {
    if (pointerDownRef.current) {
      pointerDownRef.current = null;
      suppressNextClickRef.current = true;
    }
    setHoverPin(null);
  };

  const handleSurfaceButtonClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (!active || disabled || event.detail !== 0) return;
    if (draftPin || editingId) {
      cancelDraftOrEdit({ restoreFocus: false });
      return;
    }
    if (event.clientX === 0 && event.clientY === 0) {
      openDraftAt(0.5, 0.5);
      return;
    }
    openDraftAtClient(event.clientX, event.clientY);
  };

  const handleLayerClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!active || disabled) return;
    event.stopPropagation();
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (event.target !== rootRef.current || event.detail !== 0) return;
    if (draftPin || editingId) {
      cancelDraftOrEdit({ restoreFocus: false });
      return;
    }
    openDraftAtClient(event.clientX, event.clientY);
  };

  const handleMouseMove = (event: ReactMouseEvent<HTMLDivElement>) => {
    updateHoverAtClient(event.clientX, event.clientY);
  };

  const handlePopoverKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const composing = isComposingRef.current || isImeComposingEvent(event);
    if (event.key === "Escape") {
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      if (composing || event.defaultPrevented) {
        return;
      }
      event.preventDefault();
      cancelDraftOrEdit();
    }
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const composing = isComposingRef.current || isImeComposingEvent(event);
    if (event.key === "Enter") {
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      if (composing) {
        return;
      }
      event.preventDefault();
      commitDraftOrEdit();
    } else if (event.key === "Escape") {
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      if (composing || event.defaultPrevented) {
        return;
      }
      event.preventDefault();
      cancelDraftOrEdit();
    }
  };

  return (
    <div
      ref={rootRef}
      className={`mc-image-comment-layer${active ? " is-active" : ""}`}
      data-image-comment-layer=""
      onMouseMove={handleMouseMove}
      onMouseLeave={() => setHoverPin(null)}
      onPointerDown={handleSurfacePointerDown}
      onPointerMove={handleSurfacePointerMove}
      onPointerUp={handleSurfacePointerUp}
      onPointerCancel={handleSurfacePointerCancel}
      onPointerLeave={handleSurfaceLeave}
      onClick={handleLayerClick}
    >
      {active && (
        <button
          ref={surfaceButtonRef}
          type="button"
          className="mc-image-comment-surface"
          aria-label={tr("图片评论画布")}
          disabled={disabled}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              suppressNextClickRef.current = false;
            }
          }}
          onClick={handleSurfaceButtonClick}
        />
      )}

      {hoverPin && active && !draftPin && !editingId && (
        <span
          className="mc-image-comment-pin mc-image-comment-pin-hover"
          aria-hidden="true"
          style={{ left: `${hoverPin.x * 100}%`, top: `${hoverPin.y * 100}%` }}
        >
          +
        </span>
      )}

      {comments.map((entry, index) => {
        const isEditing = editingId === entry.id;
        return (
          <div
            key={entry.id}
            className="mc-image-comment-anchor"
            style={{ left: `${entry.x * 100}%`, top: `${entry.y * 100}%` }}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
          >
            <button
              ref={(el) => {
                if (el) pinRefs.current.set(entry.id, el);
                else pinRefs.current.delete(entry.id);
              }}
              type="button"
              className={`mc-image-comment-pin${isEditing ? " is-selected" : ""}`}
              aria-label={tr("评论 {v0}: {v1}", { v0: String(index + 1), v1: entry.text })}
              title={entry.text}
              onClick={(event) => {
                event.stopPropagation();
                if (!active || disabled) return;
                setDraftPin(null);
                if (isEditing) {
                  cancelDraftOrEdit();
                } else {
                  returnFocusRef.current = event.currentTarget;
                  setEditingId(entry.id);
                  setInputValue(entry.text);
                }
              }}
            >
              <span>{index + 1}</span>
            </button>

            {isEditing && popoverPlacement && (
              <div
                className={`mc-image-comment-popover ${popoverPlacement.horizontalClass} ${popoverPlacement.verticalClass}`}
                data-theme="dark"
                role="dialog"
                aria-label={tr("编辑评论")}
                onClick={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                onKeyDown={handlePopoverKeyDown}
              >
                <input
                  ref={inputRef}
                  type="text"
                  className="mc-image-comment-input"
                  value={inputValue}
                  placeholder={tr("添加评论…")}
                  onChange={(event) => setInputValue(event.target.value)}
                  onCompositionStart={() => {
                    isComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    isComposingRef.current = false;
                  }}
                  onKeyDown={handleInputKeyDown}
                />
                <div className="mc-image-comment-popover-actions">
                  <button
                    type="button"
                    className="mc-image-comment-icon-btn is-danger"
                    aria-label={tr("删除评论")}
                    title={tr("删除评论")}
                    onClick={() => {
                      onDeleteComment(entry.id);
                      cancelDraftOrEdit({ deleted: true });
                    }}
                  >
                    <TrashIcon size={14} aria-hidden="true" />
                  </button>
                  <div className="mc-image-comment-popover-spacer" />
                  <button
                    type="button"
                    className="mc-image-comment-action-btn"
                    onClick={() => cancelDraftOrEdit()}
                  >
                    {tr("取消")}
                  </button>
                  <button
                    type="button"
                    className="mc-image-comment-action-btn is-primary"
                    onClick={commitDraftOrEdit}
                  >
                    {tr("保存")}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}

      {draftPin && popoverPlacement && (
        <div
          className="mc-image-comment-anchor"
          style={{ left: `${draftPin.x * 100}%`, top: `${draftPin.y * 100}%` }}
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
        >
          <span className="mc-image-comment-pin is-selected" aria-hidden="true">
            {comments.length + 1}
          </span>
          <div
            className={`mc-image-comment-popover ${popoverPlacement.horizontalClass} ${popoverPlacement.verticalClass}`}
            data-theme="dark"
            role="dialog"
            aria-label={tr("添加评论")}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerUp={(event) => event.stopPropagation()}
            onKeyDown={handlePopoverKeyDown}
          >
            <input
              ref={inputRef}
              type="text"
              className="mc-image-comment-input"
              value={inputValue}
              placeholder={tr("添加评论…")}
              onChange={(event) => setInputValue(event.target.value)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={handleInputKeyDown}
            />
            <div className="mc-image-comment-popover-actions">
              <button
                type="button"
                className="mc-image-comment-icon-btn"
                aria-label={tr("取消")}
                onClick={() => cancelDraftOrEdit()}
              >
                <CloseIcon size={14} aria-hidden="true" />
              </button>
              <div className="mc-image-comment-popover-spacer" />
              <button
                type="button"
                className="mc-image-comment-action-btn is-primary"
                disabled={!inputValue.trim()}
                onClick={commitDraftOrEdit}
              >
                {tr("添加")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
