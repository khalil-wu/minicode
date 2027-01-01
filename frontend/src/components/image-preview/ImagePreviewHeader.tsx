import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import * as desktopRuntime from "../../desktop/runtime";
import type { FileOpenTargetId } from "../../desktop/runtime";
import { isImeComposingEvent } from "../../hooks/useFocusTrap";
import { getWebSocket } from "../../hooks/useWebSocket";
import { useDesktopPreferences } from "../../hooks/useDesktopPreferences";
import { useDesktopPreferenceTargets } from "../../hooks/useDesktopPreferenceTargets";
import { useImagePreviewI18n } from "./image-preview-i18n";
import { copyText } from "../../lib/clipboard";
import { AppWindow, Copy, ExternalLink, Maximize2 } from "../../lib/icons";
import { preferredFileTargetForWorkspace } from "../../lib/open-preferred-target";
import { pushToast } from "../../overlays/ToastContainer";
import { useAppStore } from "../../stores";
import { FileOpenTargetIcon } from "../FileOpenTargetIcon";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  DocumentIcon,
  DownloadIcon,
  ImageBadgeIcon,
  OpenInSidePanelIcon,
} from "./image-preview-icons";
import {
  convertImageBlobToPng,
  downloadImageItem,
  fetchPreviewImageBlobForItem,
  suggestedImageFilename,
} from "./image-preview-composer-bridge";
import { IMAGE_PREVIEW_MENU_PRESETS, type ImageDimensions } from "./image-preview-zoom-core";
import type { ImagePreviewItem } from "./image-preview-state";

export interface ImagePreviewHeaderProps {
  item: ImagePreviewItem;
  presentation: "overlay" | "panel";
  zoomPercent: number | null;
  isFitZoom: boolean;
  naturalSize: ImageDimensions | null;
  navigationDisabled?: boolean;
  hideHostOpenActions?: boolean;
  onSelectZoomPercent: (percent: number) => void;
  onSelectZoomToFit: () => void;
  onOpenInSidePanel?: () => void;
  onOpenOverlay?: () => void;
  onClose?: () => void;
  extraTrailing?: ReactNode;
}

type OpenMenuKind = "badge" | "zoom" | "open" | null;

export function ImagePreviewHeader({
  item,
  presentation,
  zoomPercent,
  isFitZoom,
  naturalSize,
  navigationDisabled = false,
  hideHostOpenActions = false,
  onSelectZoomPercent,
  onSelectZoomToFit,
  onOpenInSidePanel,
  onOpenOverlay,
  onClose,
  extraTrailing,
}: ImagePreviewHeaderProps) {
  const { t: tr } = useImagePreviewI18n();
  const isOverlay = presentation === "overlay";
  const headerRef = useRef<HTMLDivElement | null>(null);
  const badgeBtnRef = useRef<HTMLButtonElement | null>(null);
  const zoomBtnRef = useRef<HTMLButtonElement | null>(null);
  const openBtnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const copyAbortRef = useRef<AbortController | null>(null);
  const openMenuByKeyboardRef = useRef(false);
  const suppressTriggerSpaceKeyUpRef = useRef<Exclude<OpenMenuKind, null> | null>(null);
  const badgeMenuId = useId();
  const zoomMenuId = useId();
  const openMenuId = useId();

  const [openMenu, setOpenMenu] = useState<OpenMenuKind>(null);
  const [menuPosition, setMenuPosition] = useState<{ left: number; right: number; top: number; alignEnd: boolean }>({
    left: 0,
    right: 8,
    top: 0,
    alignEnd: false,
  });

  const syncMenuPosition = useCallback((kind: Exclude<OpenMenuKind, null>, explicitAnchor?: HTMLElement | null) => {
    const anchor = explicitAnchor
      ?? (kind === "badge" ? badgeBtnRef.current : kind === "zoom" ? zoomBtnRef.current : openBtnRef.current);
    if (!anchor) return;
    const alignEnd = kind === "zoom" || kind === "open";
    const rect = anchor.getBoundingClientRect();
    const menuWidth = menuRef.current?.offsetWidth ?? 0;
    const menuHeight = menuRef.current?.offsetHeight ?? 0;
    const maxTop = menuHeight > 0 ? Math.max(8, window.innerHeight - menuHeight - 8) : Math.max(8, window.innerHeight - 8);
    const nextTop = Math.max(8, Math.min(rect.bottom + 6, maxTop));
    const maxOffset = menuWidth > 0 ? Math.max(8, window.innerWidth - menuWidth - 8) : Math.max(8, window.innerWidth - 8);
    const nextLeft = Math.max(8, Math.min(rect.left, maxOffset));
    const nextRight = Math.max(8, Math.min(window.innerWidth - rect.right, maxOffset));
    setMenuPosition((prev) =>
      prev.left === nextLeft && prev.right === nextRight && prev.top === nextTop && prev.alignEnd === alignEnd
        ? prev
        : { left: nextLeft, right: nextRight, top: nextTop, alignEnd },
    );
  }, []);

  const getEnabledMenuItems = useCallback(
    () =>
      Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [],
      ),
    [],
  );

  const focusTrigger = useCallback((kind: Exclude<OpenMenuKind, null>) => {
    if (kind === "badge") badgeBtnRef.current?.focus({ preventScroll: true });
    else if (kind === "zoom") zoomBtnRef.current?.focus({ preventScroll: true });
    else if (kind === "open") openBtnRef.current?.focus({ preventScroll: true });
  }, []);

  const { preferences } = useDesktopPreferences();
  const { targets: openTargets } = useDesktopPreferenceTargets();
  const nativeDesktop = (() => {
    try {
      return Object.keys(desktopRuntime).includes("desktop") && typeof desktopRuntime.desktop === "function"
        ? desktopRuntime.desktop()
        : null;
    } catch {
      return null;
    }
  })();
  const workspaceRoot = item.workspaceRoot || "";
  const isRemoteHost = (() => {
    try {
      return Boolean(
        Object.keys(desktopRuntime).includes("runtime") && typeof desktopRuntime.runtime === "function"
          ? desktopRuntime.runtime()?.remoteHost
          : false,
      );
    } catch {
      return false;
    }
  })();
  const visibleTargets = useMemo(() => {
    if (!nativeDesktop || isRemoteHost || !item.filePath) return [];
    return (openTargets?.fileOpenTargets ?? []).filter(
      (target) => !target.hidden && target.id !== "minicode",
    );
  }, [isRemoteHost, item.filePath, nativeDesktop, openTargets]);

  const preferredId = preferences
    ? preferredFileTargetForWorkspace(preferences, workspaceRoot)
    : undefined;
  const primaryTarget = visibleTargets.find(
    (target) => target.id === preferredId && target.kind !== "fileManager",
  ) ?? visibleTargets.find((target) => target.kind !== "fileManager");

  useLayoutEffect(() => {
    if (!openMenu) return;
    syncMenuPosition(openMenu);
    if (openMenuByKeyboardRef.current) {
      openMenuByKeyboardRef.current = false;
      getEnabledMenuItems()[0]?.focus({ preventScroll: true });
    } else {
      menuRef.current?.focus({ preventScroll: true });
    }
    const anchor = openMenu === "badge" ? badgeBtnRef.current : openMenu === "zoom" ? zoomBtnRef.current : openBtnRef.current;
    const update = () => syncMenuPosition(openMenu);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    if (observer) {
      if (menuRef.current) observer.observe(menuRef.current);
      let current: HTMLElement | null = anchor;
      while (current) {
        observer.observe(current);
        current = current.parentElement;
      }
    }
    const onScroll = (event: Event) => {
      if (!menuRef.current || !event.composedPath().includes(menuRef.current)) update();
    };
    window.addEventListener("resize", update);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [getEnabledMenuItems, openMenu, syncMenuPosition]);

  useEffect(() => {
    if (!openMenu) {
      suppressTriggerSpaceKeyUpRef.current = null;
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (badgeBtnRef.current?.contains(target)) return;
      if (zoomBtnRef.current?.contains(target)) return;
      if (openBtnRef.current?.contains(target)) return;
      setOpenMenu(null);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " " && suppressTriggerSpaceKeyUpRef.current) {
        suppressTriggerSpaceKeyUpRef.current = null;
        event.preventDefault();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const prev = openMenu;
        setOpenMenu(null);
        focusTrigger(prev);
        return;
      }
      if (!menuRef.current) return;
      if (event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const isNavigationKey =
        event.key === "ArrowDown"
        || event.key === "ArrowUp"
        || event.key === "Home"
        || event.key === "End"
        || event.key === "PageUp"
        || event.key === "PageDown";
      if (!isNavigationKey) return;

      const items = getEnabledMenuItems();
      if (items.length === 0) return;
      event.preventDefault();
      event.stopPropagation();

      const active = document.activeElement as HTMLButtonElement | null;
      const currentIndex = active ? items.indexOf(active) : -1;
      let targetIndex = 0;
      if (event.key === "ArrowDown") {
        targetIndex = currentIndex < 0 ? 0 : Math.min(items.length - 1, currentIndex + 1);
      } else if (event.key === "ArrowUp") {
        targetIndex = currentIndex < 0 ? items.length - 1 : Math.max(0, currentIndex - 1);
      } else if (event.key === "Home" || event.key === "PageUp") {
        targetIndex = 0;
      } else if (event.key === "End" || event.key === "PageDown") {
        targetIndex = items.length - 1;
      }
      items[targetIndex]?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [focusTrigger, getEnabledMenuItems, openMenu]);

  useEffect(() => () => {
    copyAbortRef.current?.abort();
    copyAbortRef.current = null;
  }, [item.id, item.src]);

  const openMenuWithAnchor = (
    kind: Exclude<OpenMenuKind, null>,
    anchor: HTMLElement | null,
    _alignEnd = false,
    byKeyboard = false,
  ) => {
    syncMenuPosition(kind, anchor);
    openMenuByKeyboardRef.current = byKeyboard;
    setOpenMenu(kind);
  };

  const toggleMenu = (
    kind: Exclude<OpenMenuKind, null>,
    anchor: HTMLElement | null,
    alignEnd = false,
    byKeyboard = false,
  ) => {
    if (openMenu === kind) {
      openMenuByKeyboardRef.current = false;
      setOpenMenu(null);
      return;
    }
    openMenuWithAnchor(kind, anchor, alignEnd, byKeyboard);
  };

  const handleTriggerKeyDown = (
    kind: Exclude<OpenMenuKind, null>,
    anchor: HTMLElement | null,
    alignEnd: boolean,
    disabled = false,
  ) => (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || isImeComposingEvent(event)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (openMenu === kind) {
        getEnabledMenuItems()[0]?.focus({ preventScroll: true });
      } else {
        openMenuWithAnchor(kind, anchor, alignEnd, true);
      }
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === " ") {
        suppressTriggerSpaceKeyUpRef.current = kind;
      }
      toggleMenu(kind, anchor, alignEnd, true);
    }
  };

  const handleTriggerKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === " " && suppressTriggerSpaceKeyUpRef.current) {
      suppressTriggerSpaceKeyUpRef.current = null;
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const openInExternalTarget = async (targetId: FileOpenTargetId) => {
    if (!nativeDesktop || !item.filePath) return;
    setOpenMenu(null);
    try {
      await nativeDesktop.openPreferredPath(item.filePath, undefined, {
        targetId,
        workspaceRoot: workspaceRoot || undefined,
        persistPreferredTargetPath: workspaceRoot || undefined,
      });
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  };

  const copyImageToClipboard = async () => {
    setOpenMenu(null);
    if (!item.src && !item.artifactId && !item.attachmentId) return;
    const ClipboardItemCtor = globalThis.ClipboardItem;
    if (!ClipboardItemCtor || typeof navigator.clipboard?.write !== "function") {
      pushToast(tr("当前系统无法直接复制图片，请使用保存图片。"), "warning", 3200);
      return;
    }
    copyAbortRef.current?.abort();
    const controller = new AbortController();
    copyAbortRef.current = controller;
    const capturedItem = item;
    const capturedSessionId = getWebSocket()?.sessionId?.trim() || "";
    const capturedConversationId = (item.conversationId ?? useAppStore.getState().conversationId ?? "").trim();
    try {
      // Pass a Promise<Blob> synchronously into ClipboardItem so Chromium/Electron preserves user gesture activation.
      const pngPromise = (async () => {
        const blob = await fetchPreviewImageBlobForItem(capturedItem, {
          sessionId: capturedSessionId,
          conversationId: capturedConversationId,
          signal: controller.signal,
        });
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (!blob) {
          throw new Error("UNREADABLE_IMAGE");
        }
        const pngBlob = await convertImageBlobToPng(blob);
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        return pngBlob;
      })();
      void pngPromise.catch(() => undefined);
      await navigator.clipboard.write([
        new ClipboardItemCtor({ "image/png": pngPromise }),
      ]);
      if (controller.signal.aborted) return;
      pushToast(tr("图片已复制"), "success", 1800);
    } catch (error) {
      if (!controller.signal.aborted) {
        const unreadable = error instanceof Error && error.message === "UNREADABLE_IMAGE";
        pushToast(tr(unreadable ? "无法读取图片内容" : "无法复制图片"), "error", 3200);
      }
    } finally {
      if (copyAbortRef.current === controller) {
        copyAbortRef.current = null;
      }
    }
  };

  const filename = suggestedImageFilename(item);
  const displayTitle = (item.title || item.alt || filename).trim();
  const isHttpSource = /^https?:/i.test(item.src);
  const zoomText = zoomPercent !== null && Number.isFinite(zoomPercent)
    ? `${Math.round(zoomPercent)}%`
    : "—";

  const handlePrimaryOpen = () => {
    if (primaryTarget && item.filePath) {
      void openInExternalTarget(primaryTarget.id);
      return;
    }
    if (isHttpSource) {
      window.open(item.src, "_blank", "noopener,noreferrer");
      return;
    }
    toggleMenu("open", openBtnRef.current, true);
  };

  const renderMenu = () => {
    if (!openMenu) return null;
    const style = menuPosition.alignEnd
      ? { top: menuPosition.top, right: menuPosition.right }
      : { top: menuPosition.top, left: menuPosition.left };

    const menuElement = (
      <div
        ref={menuRef}
        id={openMenu === "zoom" ? zoomMenuId : openMenu === "open" ? openMenuId : badgeMenuId}
        className="mc-image-preview-menu"
        data-theme={isOverlay ? "dark" : undefined}
        role="menu"
        aria-orientation="vertical"
        tabIndex={-1}
        style={style}
        aria-label={
          openMenu === "zoom"
            ? tr("缩放选项")
            : openMenu === "open"
              ? tr("打开选项菜单")
              : tr("文件信息")
        }
      >
        {openMenu === "badge" && (
          <>
            <div className="mc-image-preview-menu-header">
              <ImageBadgeIcon size={16} aria-hidden="true" />
              <div className="mc-image-preview-menu-meta">
                <div className="mc-image-preview-menu-title">{displayTitle}</div>
                <div className="mc-image-preview-menu-sub">
                  {naturalSize ? `${naturalSize.width} × ${naturalSize.height}` : item.mediaType || "image"}
                </div>
              </div>
            </div>
            <div className="mc-image-preview-menu-sep" role="separator" />
            {item.filePath && (
              <button
                type="button"
                role="menuitem"
                className="mc-image-preview-menu-item"
                onClick={() => {
                  setOpenMenu(null);
                  void copyText(item.filePath!, tr("文件路径"), tr("文件路径已复制。"));
                }}
              >
                <Copy size={14} aria-hidden="true" />
                <span>{tr("复制路径")}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="mc-image-preview-menu-item"
              onClick={() => {
                setOpenMenu(null);
                void downloadImageItem(item);
              }}
            >
              <DownloadIcon size={14} aria-hidden="true" />
              <span>{tr("下载原文件")}</span>
            </button>
          </>
        )}

        {openMenu === "zoom" && (
          <>
            {IMAGE_PREVIEW_MENU_PRESETS.map((preset) => {
              const selected = !isFitZoom && zoomPercent !== null && Math.round(zoomPercent) === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  role="menuitem"
                  aria-current={selected ? "true" : undefined}
                  className="mc-image-preview-menu-item mc-image-preview-menu-item-check"
                  onClick={() => {
                    setOpenMenu(null);
                    onSelectZoomPercent(preset);
                  }}
                >
                  <span className="tabular-nums">{preset}%</span>
                  <span className="mc-image-preview-menu-check" aria-hidden="true">
                    {selected && <CheckIcon size={14} />}
                  </span>
                </button>
              );
            })}
            <div className="mc-image-preview-menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              aria-current={isFitZoom ? "true" : undefined}
              className="mc-image-preview-menu-item mc-image-preview-menu-item-check"
              onClick={() => {
                setOpenMenu(null);
                onSelectZoomToFit();
              }}
            >
              <span>{tr("适合窗口")}</span>
              <span className="mc-image-preview-menu-check" aria-hidden="true">
                {isFitZoom && <CheckIcon size={14} />}
              </span>
            </button>
          </>
        )}

        {openMenu === "open" && (
          <>
            {visibleTargets
              .filter((target) => target.kind !== "fileManager")
              .map((target) => (
                <button
                  key={target.id}
                  type="button"
                  role="menuitem"
                  className="mc-image-preview-menu-item"
                  onClick={() => void openInExternalTarget(target.id)}
                >
                  <FileOpenTargetIcon target={target} />
                  <span>{target.label}</span>
                </button>
              ))}
            {visibleTargets
              .filter((target) => target.kind === "fileManager")
              .map((target) => (
                <button
                  key={target.id}
                  type="button"
                  role="menuitem"
                  className="mc-image-preview-menu-item"
                  onClick={() => void openInExternalTarget(target.id)}
                >
                  <FileOpenTargetIcon target={target} />
                  <span>{tr("打开所在文件夹")}</span>
                </button>
              ))}
            {visibleTargets.length > 0 && <div className="mc-image-preview-menu-sep" role="separator" />}
            {isHttpSource && (
              <button
                type="button"
                role="menuitem"
                className="mc-image-preview-menu-item"
                onClick={() => {
                  setOpenMenu(null);
                  window.open(item.src, "_blank", "noopener,noreferrer");
                }}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>{tr("在浏览器中打开")}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="mc-image-preview-menu-item"
              onClick={() => void copyImageToClipboard()}
            >
              <Copy size={14} aria-hidden="true" />
              <span>{tr("复制图片")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="mc-image-preview-menu-item"
              onClick={() => {
                setOpenMenu(null);
                void downloadImageItem(item);
              }}
            >
              <DownloadIcon size={14} aria-hidden="true" />
              <span>{tr("另存为…")}</span>
            </button>
          </>
        )}
      </div>
    );

    return createPortal(menuElement, document.body);
  };

  return (
    <div
      ref={headerRef}
      className={`mc-image-preview-header mc-image-preview-header-${presentation}`}
    >
      <div className="mc-image-preview-header-leading">
        {isOverlay ? (
          <>
            <button
              ref={badgeBtnRef}
              type="button"
              className="mc-image-preview-pill mc-image-preview-pill-badge"
              aria-label={tr("{v0} 文件操作", { v0: displayTitle })}
              aria-haspopup="menu"
              aria-expanded={openMenu === "badge"}
              aria-controls={openMenu === "badge" ? badgeMenuId : undefined}
              onClick={() => toggleMenu("badge", badgeBtnRef.current, false)}
              onKeyDown={handleTriggerKeyDown("badge", badgeBtnRef.current, false)}
              onKeyUp={handleTriggerKeyUp}
            >
              <ImageBadgeIcon size={16} aria-hidden="true" />
              <span>{tr("图像")}</span>
              <ChevronDownIcon size={14} aria-hidden="true" />
            </button>
            <div className="mc-image-preview-title-pill" title={displayTitle}>
              <DocumentIcon size={14} aria-hidden="true" />
              <span className="mc-image-preview-title-text">{displayTitle}</span>
            </div>
          </>
        ) : (
          <div className="mc-image-preview-panel-title" title={displayTitle}>
            <ImageBadgeIcon size={15} aria-hidden="true" />
            <span className="mc-image-preview-title-text">{displayTitle}</span>
            {naturalSize && (
              <span className="mc-image-preview-panel-dims tabular-nums">
                {naturalSize.width}×{naturalSize.height}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="mc-image-preview-header-trailing" role="group" aria-label={tr("图片操作")}>
        <button
          ref={zoomBtnRef}
          type="button"
          className="mc-image-preview-pill mc-image-preview-pill-zoom"
          disabled={zoomPercent === null}
          aria-label={tr("缩放")}
          aria-haspopup="menu"
          aria-expanded={openMenu === "zoom"}
          aria-controls={openMenu === "zoom" ? zoomMenuId : undefined}
          onClick={() => toggleMenu("zoom", zoomBtnRef.current, true)}
          onKeyDown={handleTriggerKeyDown("zoom", zoomBtnRef.current, true, zoomPercent === null)}
          onKeyUp={handleTriggerKeyUp}
        >
          <span className="tabular-nums">{zoomText}</span>
          <ChevronDownIcon size={14} aria-hidden="true" />
        </button>

        {!hideHostOpenActions && (
          <div className="mc-image-preview-split-open">
            <button
              type="button"
              className="mc-image-preview-split-primary"
              aria-label={primaryTarget ? tr("在 {v0} 中打开", { v0: primaryTarget.label }) : tr("打开")}
              onClick={handlePrimaryOpen}
            >
              {primaryTarget ? <FileOpenTargetIcon target={primaryTarget} /> : <AppWindow size={15} aria-hidden="true" />}
              <span>{tr("打开")}</span>
            </button>
            <span className="mc-image-preview-split-divider" aria-hidden="true" />
            <button
              ref={openBtnRef}
              type="button"
              className="mc-image-preview-split-chevron"
              aria-label={tr("打开选项菜单")}
              aria-haspopup="menu"
              aria-expanded={openMenu === "open"}
              aria-controls={openMenu === "open" ? openMenuId : undefined}
              onClick={() => toggleMenu("open", openBtnRef.current, true)}
              onKeyDown={handleTriggerKeyDown("open", openBtnRef.current, true)}
              onKeyUp={handleTriggerKeyUp}
            >
              <ChevronDownIcon size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {isHttpSource ? (
          <a
            className="mc-image-preview-pill mc-image-preview-pill-icon"
            href={item.src}
            download={filename}
            aria-label={tr("下载图片")}
            title={tr("下载图片")}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              void downloadImageItem(item);
            }}
          >
            <DownloadIcon size={16} aria-hidden="true" />
          </a>
        ) : (
          <button
            type="button"
            className="mc-image-preview-pill mc-image-preview-pill-icon"
            aria-label={tr("下载图片")}
            title={tr("下载图片")}
            onPointerDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={() => void downloadImageItem(item)}
          >
            <DownloadIcon size={16} aria-hidden="true" />
          </button>
        )}

        {isOverlay && onOpenInSidePanel && (
          <button
            type="button"
            className="mc-image-preview-pill mc-image-preview-pill-side"
            disabled={navigationDisabled}
            aria-label={tr("在侧面板中打开")}
            onClick={onOpenInSidePanel}
          >
            <OpenInSidePanelIcon size={16} aria-hidden="true" />
            <span>{tr("在侧面板中打开")}</span>
          </button>
        )}

        {!isOverlay && onOpenOverlay && (
          <button
            type="button"
            className="mc-image-preview-pill mc-image-preview-pill-icon"
            aria-label={tr("查看大图")}
            title={tr("查看大图")}
            onClick={onOpenOverlay}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
        )}

        {extraTrailing}

        {isOverlay && onClose && (
          <button
            type="button"
            className="mc-image-preview-pill mc-image-preview-pill-icon"
            aria-label={item.closeLabel ?? tr("关闭图片预览")}
            title={tr("关闭")}
            onPointerDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={onClose}
          >
            <CloseIcon size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      {renderMenu()}
    </div>
  );
}
