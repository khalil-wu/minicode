import { cloneElement, useEffect, useRef, useState, type HTMLAttributes, type ReactElement } from "react";
import { ContextMenu, type ContextMenuItem } from "../ContextMenu";
import { desktop, runtime, type ImageContextMenuItem } from "../../desktop/runtime";
import { useAppStore } from "../../stores";
import { uploadComposerFiles } from "../../composer/uploads";
import { copyText } from "../../lib/clipboard";
import { pushToast } from "../../overlays/ToastContainer";
import { useI18n } from "../../i18n";
import { downloadImageView, downloadImageViewResult } from "./image-view-dialog-download";

type Translate = ReturnType<typeof useI18n>["t"];
type ImageMenuItem = ContextMenuItem & { id: ImageContextMenuItem["id"] };

export interface ImageViewContextImage {
  src: string;
  alt: string;
  filename: string;
  originalUrl?: string;
  localPath?: string;
  isAnimated?: boolean;
}

async function imageBlob(src: string): Promise<Blob> {
  const response = await fetch(src, { referrerPolicy: "no-referrer" });
  if (!response.ok) throw new Error("Could not read image");
  return response.blob();
}

async function pngBlob(src: string): Promise<Blob> {
  const blob = await imageBlob(src);
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not create image clipboard canvas");
    context.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
    if (!png) throw new Error("Could not encode image for clipboard copy");
    return png;
  } finally {
    bitmap.close();
  }
}

async function copyImage(src: string, t: Translate) {
  // ts3W.D starts the clipboard write while the menu selection is active.
  const png = pngBlob(src);
  void png.catch(() => undefined);
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  } catch {
    pushToast(t("无法复制图像"), "error");
  }
}

async function addImageToChat(image: ImageViewContextImage, conversationId: string, t: Translate) {
  const initial = useAppStore.getState();
  const owner = conversationId.trim();
  const sideOwner = owner && owner !== initial.conversationId && initial.sideChats[owner] ? owner : undefined;
  const draftId = initial.activeConversationDraftId;
  const currentOwner = initial.conversationId;
  try {
    if (owner && owner !== currentOwner && !sideOwner) throw new Error("Image composer owner is unavailable");
    const blob = await imageBlob(image.src);
    const current = useAppStore.getState();
    if (sideOwner ? !current.sideChats[sideOwner]
      : current.conversationId !== currentOwner || current.activeConversationDraftId !== draftId) {
      throw new Error("Image composer owner changed");
    }
    uploadComposerFiles([new File([blob], image.filename, { type: blob.type || "image/png" })], sideOwner);
    if (!sideOwner) window.dispatchEvent(new Event("composer:focus"));
  } catch {
    pushToast(t("无法选择图像"), "error");
  }
}

/** YeQK's generic inspected-image branch, in the native item order. */
export function getGeneratedImageContextMenuItems({
  image, conversationId, onOpenInNewTab, t,
}: {
  image: ImageViewContextImage;
  conversationId: string;
  onOpenInNewTab: () => boolean | void;
  t: Translate;
}): ImageMenuItem[] {
  const items: ImageMenuItem[] = [{
    id: "open-image-in-new-tab", label: t("在新标签页中打开图像"),
    onClick: () => { if (onOpenInNewTab() === false) pushToast(t("未能打开图像"), "error"); },
  }];
  // Signed artifact/workspace display URLs are transport details, not image addresses.
  if (image.originalUrl && /^https?:\/\//i.test(image.originalUrl)) items.push({
    id: "copy-image-address", label: t("复制图像网址"),
    onClick: () => { void copyText(image.originalUrl!, t("图像网址")); },
  });
  if (!image.isAnimated) items.push({
    id: "add-to-chat", label: t("添加到聊天"),
    onClick: () => { void addImageToChat(image, conversationId, t); },
  });
  if (!image.isAnimated && typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") items.push({
    id: "copy-image", label: t("复制图像"),
    onClick: () => { void copyImage(image.src, t); },
  });
  const desktopRuntime = desktop();
  if (image.localPath && !runtime()?.remoteHost && desktopRuntime?.revealPath) items.push({
    id: "open-in-file-manager", label: t(desktopRuntime.platformInfo.platform === "darwin" ? "在 Finder 中显示"
      : desktopRuntime.platformInfo.platform === "win32" ? "在资源管理器中打开" : "在文件管理器中打开"),
    onClick: () => { void desktopRuntime.revealPath(image.localPath!); },
  });
  items.push({
    id: "download-a-copy", label: t("下载副本"),
    onClick: () => {
      const result = typeof downloadImageViewResult === "function"
        ? downloadImageViewResult(image.src, image.filename)
        : downloadImageView(image.src, image.filename).then(saved => (saved ? "saved" : "failed"));
      void result.then(status => {
        if (status === "failed") pushToast(t("无法下载图像"), "error");
      });
    },
  });
  return items;
}

/** rmk3.t uses the host popup when it exists and a DOM menu in the browser. */
export function ImageViewContextMenu({ getItems, children }: {
  getItems: () => ImageMenuItem[];
  children: ReactElement<HTMLAttributes<HTMLElement>>;
}) {
  const { t } = useI18n();
  const request = useRef(0);
  const [menu, setMenu] = useState<{
    items: ImageMenuItem[]; position: { x: number; y: number }; returnFocusTo: HTMLElement;
  } | null>(null);
  useEffect(() => () => { request.current += 1; }, []);

  const open = (trigger: HTMLElement, position: { x: number; y: number }) => {
    const items = getItems();
    if (!items.length) return;
    const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
    const popup = desktop()?.imageContextMenu?.popup;
    const id = ++request.current;
    if (!popup) {
      setMenu({ items, position, returnFocusTo });
      return;
    }
    setMenu(null);
    if (typeof PointerEvent !== "undefined") document.dispatchEvent(new PointerEvent("pointercancel"));
    void popup(items.map(item => ({ id: item.id, label: item.label, enabled: !item.disabled })), position).then(selected => {
      if (request.current !== id) return;
      if (returnFocusTo.isConnected) returnFocusTo.focus();
      if (selected) items.find(item => item.id === selected)?.onClick?.();
    }, () => { if (request.current === id) pushToast(t("无法打开图像菜单"), "error"); });
  };

  return <>
    {cloneElement(children, {
      onContextMenu: event => {
        children.props.onContextMenu?.(event);
        event.stopPropagation();
        if (event.defaultPrevented) return;
        event.preventDefault();
        open(event.currentTarget, { x: event.clientX, y: event.clientY });
      },
      onKeyDown: event => {
        children.props.onKeyDown?.(event);
        if (event.defaultPrevented || event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey
          || !(event.key === "ContextMenu" || event.key === "F10" && event.shiftKey)) return;
        event.preventDefault();
        event.stopPropagation();
        const bounds = event.currentTarget.getBoundingClientRect();
        open(event.currentTarget, { x: bounds.left, y: bounds.bottom });
      },
    })}
    {menu && <ContextMenu items={menu.items} position={menu.position} returnFocusTo={menu.returnFocusTo}
      onClose={() => setMenu(null)} className="mc-image-view-context-menu" itemFontSize="var(--text-sm)"
      ariaLabel={t("图像菜单")} style={{ padding: 4 }} />}
  </>;
}
