import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { desktop, type DesktopContextMenuItem, type MiniCodeDesktop } from "../desktop/runtime";
import { watchMenuPreparation } from "./ConversationMenu";
import { usePanelVisible } from "./panel-visibility";
import { useRetainFloatingSidebar } from "./floating-sidebar";

export interface SidebarMenuItem extends ContextMenuItem {
  nativeIcon?: ReactNode;
  submenu?: SidebarMenuItem[];
}

// HklR.t → zuK9.t / R / b. The preload returns only an item id. The map
// belongs to this invocation so duplicate project names remain independent.
export function prepareNativeMenu(items: SidebarMenuItem[]) {
  const actions = new Map<string, () => void>();
  const sources = new Map<ReactNode, DesktopContextMenuItem[]>();
  let count = 0;
  let supported = true;
  const convert = (entries: SidebarMenuItem[]): DesktopContextMenuItem[] => entries.map(item => {
    const id = String(++count);
    if (item.separator) return { type: "separator", label: "" };
    const radio = item.checkType === "radio";
    const label = !radio && item.checked ? "✓ " + item.label : item.label;
    if (!label.trim() || label.trim().length > 256) supported = false;
    if (item.onClick && !item.disabled && !item.submenu) actions.set(id, item.onClick);
    // WflE.U and zuK9.n prefer menu-local letters over app-wide bindings.
    const entry = { id, label, enabled: !item.disabled, accelerator: item.menuShortcut,
      ...(radio ? { type: "radio" as const, checked: item.checked === true } : {}),
      submenu: item.submenu ? convert(item.submenu) : undefined };
    const icon = item.nativeIcon ?? item.icon;
    if (icon) {
      const group = sources.get(icon);
      if (group) group.push(entry);
      else sources.set(icon, [entry]);
    }
    return entry;
  });
  const template = convert(items);
  // Preserve all destinations if they exceed desktop/menu-popup.js limits.
  return supported && count <= 200 ? { template, actions, icons: [...sources] } : null;
}

type NativeMenu = NonNullable<ReturnType<typeof prepareNativeMenu>>;

/** HklR.t / KHOG.j use the app menu surface for letter shortcuts on Windows and Linux. */
export function DesktopContextMenu({ anchor, position, items, onClose, ariaLabel, menuShortcuts = false }: {
  anchor: HTMLElement;
  position: { x: number; y: number };
  items: SidebarMenuItem[];
  onClose: () => void;
  ariaLabel: string;
  menuShortcuts?: boolean;
}) {
  const host = desktop();
  const platform = host?.platformInfo?.platform;
  const show = menuShortcuts && (platform === "win32" || platform === "linux")
    ? undefined : host?.menu?.showContextMenu;
  // A single opening owns its IDs even when live page state updates during
  // icon preparation. Never send the DOM anchor through the preload bridge.
  const menu = useMemo(() => show ? prepareNativeMenu(items) : null, [show, position, anchor]);
  if (show && menu) {
    return <SidebarNativeMenu anchor={anchor} position={position} show={show} menu={menu} onClose={onClose} />;
  }
  const webItems = menuShortcuts && (platform === "win32" || platform === "linux")
    ? items.map(item => item.menuShortcut ? { ...item, shortcut: item.menuShortcut } : item) : items;
  return <ContextMenu items={webItems} position={position} ariaLabel={ariaLabel} onClose={onClose}
    pointAnchor itemFontSize="var(--text-sm)" />;
}

// zuK9.t and early-bootstrap.showContextMenu render each distinct source SVG
// at the display's scale, independent of page zoom. The main process needs
// only the alpha mask for a macOS template image.
async function renderMenuIcons(menu: NativeMenu, root: HTMLElement, signal: AbortSignal) {
  if (!Image.prototype.decode) return;
  const zoom = desktop()?.vscodeWorkbench?.getParentZoomFactor?.() || 1;
  const size = Math.max(1, Math.min(64, Math.round(16 * window.devicePixelRatio / zoom)));
  const color = getComputedStyle(document.documentElement).color;
  const serializer = new XMLSerializer();
  await Promise.all(menu.icons.map(async ([source, entries], index) => {
    try {
      const svg = typeof source === "string" ? source : serializer.serializeToString(root.children[index].firstElementChild!);
      const image = new Image();
      image.src = "data:image/svg+xml;utf8," + encodeURIComponent(svg.replaceAll("currentColor", color));
      await image.decode();
      if (signal.aborted) return;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image, 0, 0, size, size);
      const pixels = context.getImageData(0, 0, size, size).data;
      const mask = new Uint8Array(size * size);
      for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4 + 3];
      for (const entry of entries) entry.iconMask = mask;
    } catch {
      // A missing icon must not make its action unavailable.
    }
  }));
}

export function SidebarNativeMenu({ anchor, position, show, menu, onClose }: {
  anchor: HTMLElement;
  position: { x: number; y: number };
  show: NonNullable<MiniCodeDesktop["menu"]["showContextMenu"]>;
  menu: NativeMenu;
  onClose: () => void;
}) {
  const visible = usePanelVisible();
  useRetainFloatingSidebar(visible);
  const iconRoot = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!visible) { onClose(); return; }
    const request = new AbortController();
    const preparing = new AbortController();
    watchMenuPreparation(preparing.signal, restoreFocus => {
      preparing.abort();
      request.abort();
      onClose();
      if (restoreFocus) anchor.focus({ preventScroll: true });
    }, true);
    // Let StrictMode cleanup and any immediate replacement cancel before IPC.
    queueMicrotask(async () => {
      if (request.signal.aborted) return;
      if (!anchor.isConnected) { onClose(); return; }
      document.dispatchEvent(new PointerEvent("pointercancel"));
      const previous = document.activeElement;
      let id: string | null;
      try {
        if (iconRoot.current) await renderMenuIcons(menu, iconRoot.current, request.signal);
        preparing.abort();
        if (request.signal.aborted) return;
        if (!anchor.isConnected) { onClose(); return; }
        id = await show(menu.template, { x: position.x, y: position.y });
      } catch (error) {
        if (!request.signal.aborted) {
          console.error("Context menu preparation failed", error);
          onClose();
        }
        return;
      }
      if (request.signal.aborted) return;
      onClose();
      if (!anchor.isConnected) return;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      if (id) menu.actions.get(id)?.();
    });
    // Each gesture creates a fresh position, even when the coordinates match.
    // Ordinary store updates leave the open menu and its callbacks intact.
    return () => { preparing.abort(); request.abort(); };
  }, [anchor, position, show, menu, visible]);
  return <span hidden aria-hidden="true" ref={iconRoot}>
    {menu.icons.map(([icon], i) => <span key={i}>{typeof icon !== "string" && icon}</span>)}
  </span>;
}
