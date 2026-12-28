import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FocusTrapParentContext, useEscapeKey, useFocusTrap } from "../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../hooks/useWorkbenchFocusGuard";
import { imagePreviewAllowsKeyboardNavigation } from "../../lib/image-preview-zoom";
import { useImagePreviewI18n } from "./image-preview-i18n";
import { openPreviewItemInSidePanel } from "./image-preview-composer-bridge";
import { NextImageIcon, PreviousImageIcon } from "./image-preview-icons";
import {
  closeImagePreviewOverlay,
  setImagePreviewActiveIndex,
  useImagePreviewOverlaySnapshot,
} from "./image-preview-state";
import type { ImageEditingMode } from "./ImagePreviewToolbar";
import { ImagePreviewWorkspace } from "./ImagePreviewWorkspace";

const BACKDROP_CLICK_MAX_DRAG_PX = 5;

export function ImagePreviewOverlay() {
  const { t: tr } = useImagePreviewI18n();
  const snapshot = useImagePreviewOverlaySnapshot();
  const [editingMode, setEditingMode] = useState<ImageEditingMode>("view");
  const escapeCancelRef = useRef<(() => boolean) | null>(null);
  const backdropPressRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressBackdropClickRef = useRef(false);

  const items = snapshot.items;
  const activeIndex = snapshot.activeIndex;
  const currentGeneration = snapshot.generation;
  const activeItem = items[activeIndex] ?? null;

  const isVisible = Boolean(snapshot.open && activeItem && activeItem.src);
  const hasMultiple = items.length > 1;
  const canGoPrev = hasMultiple && activeIndex > 0;
  const canGoNext = hasMultiple && activeIndex < items.length - 1;
  const isEditing = editingMode !== "view";

  const dialogRef = useFocusTrap(isVisible);
  useWorkbenchFocusGuard(isVisible);

  useEscapeKey(
    () => {
      if (escapeCancelRef.current?.()) {
        return;
      }
      closeImagePreviewOverlay();
    },
    isVisible,
    dialogRef,
  );

  useEffect(() => {
    if (!isVisible || !hasMultiple) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        isEditing
        || event.defaultPrevented
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || event.shiftKey
        || event.isComposing
        || !imagePreviewAllowsKeyboardNavigation(event.target)
        || (event.target instanceof Element && Boolean(event.target.closest('[role="toolbar"], [role="menu"]')))
      ) {
        return;
      }
      if (event.key === "ArrowLeft" && canGoPrev) {
        event.preventDefault();
        setImagePreviewActiveIndex(activeIndex - 1);
      } else if (event.key === "ArrowRight" && canGoNext) {
        event.preventDefault();
        setImagePreviewActiveIndex(activeIndex + 1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeIndex, canGoNext, canGoPrev, hasMultiple, isEditing, isVisible]);

  if (!isVisible || !activeItem) {
    return null;
  }

  return createPortal(
    <div
      ref={dialogRef}
      className="mc-image-preview-backdrop"
      data-transparent-image={activeItem.sourceImage?.transparentBackground === true ? "true" : undefined}
      role="dialog"
      aria-modal="true"
      aria-label={snapshot.ariaLabel || tr("图片预览")}
      tabIndex={-1}
      onPointerDownCapture={(event) => {
        backdropPressRef.current = null;
        if (isEditing || !event.isPrimary || event.button !== 0 || event.defaultPrevented) {
          suppressBackdropClickRef.current = false;
          return;
        }
        if (event.target === event.currentTarget) {
          backdropPressRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
          suppressBackdropClickRef.current = false;
        } else {
          suppressBackdropClickRef.current = true;
        }
      }}
      onPointerMoveCapture={(event) => {
        const press = backdropPressRef.current;
        if (!press || press.pointerId !== event.pointerId) return;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > BACKDROP_CLICK_MAX_DRAG_PX) {
          backdropPressRef.current = null;
          suppressBackdropClickRef.current = true;
        }
      }}
      onPointerUpCapture={(event) => {
        const press = backdropPressRef.current;
        if (!press || press.pointerId !== event.pointerId) return;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > BACKDROP_CLICK_MAX_DRAG_PX) {
          backdropPressRef.current = null;
          suppressBackdropClickRef.current = true;
        }
      }}
      onPointerCancelCapture={() => {
        backdropPressRef.current = null;
        suppressBackdropClickRef.current = true;
      }}
      onClick={(event) => {
        const press = backdropPressRef.current;
        const suppressed = suppressBackdropClickRef.current;
        backdropPressRef.current = null;
        suppressBackdropClickRef.current = false;
        if (isEditing || event.defaultPrevented || suppressed || event.target !== event.currentTarget) {
          return;
        }
        if (press) {
          if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > BACKDROP_CLICK_MAX_DRAG_PX) {
            return;
          }
        } else if (event.detail !== 0) {
          return;
        }
        closeImagePreviewOverlay();
      }}
    >
      <div className="mc-image-preview-overlay-frame">
        {canGoPrev && (
          <button
            type="button"
            className="mc-image-preview-nav-btn mc-image-preview-nav-prev"
            disabled={isEditing}
            aria-label={tr("上一张图片")}
            title={tr("上一张")}
            onClick={(event) => {
              event.stopPropagation();
              setImagePreviewActiveIndex(activeIndex - 1);
            }}
          >
            <PreviousImageIcon size={20} aria-hidden="true" />
          </button>
        )}

        <FocusTrapParentContext.Provider value={dialogRef}>
          <ImagePreviewWorkspace
            item={activeItem}
            items={items}
            onSelectItem={(index) => setImagePreviewActiveIndex(index)}
            presentation="overlay"
            navigationDisabled={isEditing}
            onEditingModeChange={setEditingMode}
            registerEscapeCancel={(handler) => {
              escapeCancelRef.current = handler;
            }}
            onClose={() => closeImagePreviewOverlay({ expectedGeneration: currentGeneration })}
            onOpenInSidePanel={
              activeItem.canOpenInSidePanel === false
                ? undefined
                : () => {
                    if (openPreviewItemInSidePanel(activeItem)) {
                      closeImagePreviewOverlay({ restoreFocus: false, expectedGeneration: currentGeneration });
                    }
                  }
            }
          />
        </FocusTrapParentContext.Provider>

        {canGoNext && (
          <button
            type="button"
            className="mc-image-preview-nav-btn mc-image-preview-nav-next"
            disabled={isEditing}
            aria-label={tr("下一张图片")}
            title={tr("下一张")}
            onClick={(event) => {
              event.stopPropagation();
              setImagePreviewActiveIndex(activeIndex + 1);
            }}
          >
            <NextImageIcon size={20} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

export default ImagePreviewOverlay;
