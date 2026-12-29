import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { desktop } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { PanelTabContent, PanelTabCloseIcon } from "../shell/PanelTabContent";
import { BrowserTabIcon } from "./BrowserTabIcon";
import "./BrowserTabDragPreview.css";

export type TabDropTarget = "strip" | "sidebar" | "window";
export interface BrowserTabDrag {
  id: string;
  url: string;
  title: string;
  source: HTMLElement;
  width: number;
  height: number;
  grabX: number;
  grabY: number;
  pointer: { x: number; y: number; target: TabDropTarget };
  move?: () => void;
}

// Codex 49173 W1Mv.x (open-link-bold-16), webview 953835.37b8cf3858.js.
function NewWindowIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6.6625 2.1c0.5 0 0.9 0.4 0.9 0.9 0 0.5-0.4 0.9-0.9 0.9h-1.325c-0.8 0-1.4375 0.6375-1.4375 1.4375v5.325c0 0.8 0.6375 1.4375 1.4375 1.4375h5.325c0.8 0 1.4375-0.6375 1.4375-1.4375v-1.325c0-0.5 0.4-0.9 0.9-0.9 0.5 0 0.9 0.4 0.9 0.9v1.325c0 1.7875-1.45 3.2375-3.2375 3.2375h-5.325c-1.7875 0-3.2375-1.45-3.2375-3.2375v-5.325c0-1.7875 1.45-3.2375 3.2375-3.2375h1.325z" fill="currentColor"/>
    <path d="M13.4125 1.4375c0.625 0 1.15 0.525 1.15 1.15v3.2875c0 0.5-0.4125 0.9-0.9 0.9-0.5 0-0.9-0.4-0.9-0.9v-1.35l-3.2875 3.275c-0.35 0.35-0.9125 0.35-1.275 0-0.35-0.35-0.35-0.925 0-1.275l3.2875-3.2875h-1.3625c-0.5 0-0.9-0.4-0.9-0.9 0-0.4875 0.4-0.9 0.9-0.9l3.2875 0z" fill="currentColor"/>
  </svg>;
}

// Codex 49173 lVuL.e6/eV, xtj4.m and l054.D. The browser owner supplies the
// very same frame it uses to cover the native view. Never capture the guest
// twice, request the page again, or keep a previous page's frame here.
export function BrowserTabDragPreview({ drag, subtitle, loading, faviconUrl, src }: {
  drag: BrowserTabDrag; subtitle: string; loading: boolean; faviconUrl?: string; src?: string;
}) {
  const { locale } = useI18n();
  const surface = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = surface.current!;
    const slot = drag.source.closest<HTMLElement>("[data-panel-tab-present]") ?? drag.source;
    slot.dataset.draggingBrowserTab = "true";
    const show = desktop()?.appHost?.tabDragPreview;
    let session: string | null = null;
    let frame = 0;
    let capturing = false;
    const cancel = () => {
      cancelAnimationFrame(frame);
      if (session && show) void show({ action: "cancel", id: session }).catch(() => {});
      session = null;
      capturing = false;
      node.style.opacity = "";
    };
    // lVuL.e0/e2: keep the surface inside the source window until the
    // non-activating native window has a complete first frame.
    const showNative = () => {
      if (!show || !src || session || drag.pointer.target !== "window") return;
      const id = session = crypto.randomUUID();
      const card = node.firstElementChild!;
      frame = requestAnimationFrame(async () => {
        try {
          await Promise.all(card.getAnimations().map(animation => animation.finished));
          await card.querySelector("img")?.decode();
          if (session !== id) return;
          frame = requestAnimationFrame(async () => {
            if (session !== id) return;
            const { x, y, width, height } = card.getBoundingClientRect();
            capturing = true;
            const result = await show({ action: "snapshot", id, bounds: { x, y, width, height },
              grabOffset: { x: drag.grabX, y: drag.grabY } }).catch(() => null);
            if (session !== id) return;
            capturing = false;
            if (result?.visible) node.style.opacity = "0";
            else position();
          });
        } catch { /* A cancelled morph or failed frame keeps the renderer preview. */ }
      });
    };
    // Do not re-render the browser or re-measure native bounds on every move.
    const position = () => {
      const { x, y, target } = drag.pointer;
      if (node.dataset.target !== target) {
        node.dataset.target = target;
        if (target !== "window") cancel();
      }
      if (capturing || node.style.opacity === "0") return;
      const width = target === "strip" ? drag.width : Math.min(320, window.innerWidth - 16);
      const height = target === "strip" ? drag.height : 240;
      const left = Math.max(0, Math.min(x - drag.grabX, window.innerWidth - width));
      const top = Math.max(0, Math.min(y - drag.grabY, window.innerHeight - height));
      node.style.transform = `translate(${left}px, ${top}px)`;
      showNative();
    };
    drag.move = position;
    position();
    return () => {
      cancel();
      delete slot.dataset.draggingBrowserTab;
      delete drag.move;
    };
  }, [drag, src]);
  return createPortal(<div ref={surface} className="mc-browser-tab-drag" data-app-shell-tab-drag-preview
    aria-hidden="true" {...{ inert: "" }} style={{ width: drag.width, height: drag.height }}>
    <div data-app-shell-tab-drag-thumbnail>
      <div className="mc-browser-drag-subtitle">{subtitle}</div>
      <div data-app-shell-tab-drag-cue-region>
        {src && <img alt="" src={src} />}
        <div data-app-shell-tab-drag-drop-cue="content">
          <span data-cue-destination="new-window">
            <NewWindowIcon />
            {locale === "en-US" ? "Release to open in a new window" : "松开，然后在新窗口中打开"}
          </span>
        </div>
      </div>
    </div>
    <div className="mc-sidebar-right-tab-face">
      <div className="mc-sidebar-right-tab-frame" data-active="true">
        <div className="mc-sidebar-right-tab">
          <PanelTabContent title={drag.title} icon={<BrowserTabIcon title={drag.title}
            loading={loading} faviconUrl={faviconUrl} size={16} />} />
        </div>
        <span className="mc-sidebar-right-tab-close"><PanelTabCloseIcon /></span>
      </div>
    </div>
  </div>, document.body);
}
