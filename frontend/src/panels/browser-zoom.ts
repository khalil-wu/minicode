import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { desktop, onEmbeddedBrowserEvent } from "../desktop/runtime";
import { recordingShortcut, shortcutEventWithin } from "../lib/shortcut-context";
import { pushToast } from "../overlays/ToastContainer";

// Codex 26.1218.51550 webview 175306/BQIR, 446058/zi5V and 853387/eT.
// Menu steps use rendered percentages. Electron stores the page percentage
// before device fitting, and switching presets restores that page to 100%.
const steps = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500];
const clamp = (value: number) => Math.max(25, Math.min(500, value));
const rendered = (pagePercent: number, scale: number) => Math.round(pagePercent * scale);

export function deviceZoomLevels(current: number, scale: number) {
  const maximum = rendered(500, scale);
  const levels = [50, 75, 100, 125, 150, 200].map(level => Math.min(level, maximum));
  return [...new Set([...levels, current])].sort((a, b) => a - b);
}

function step(current: number, direction: -1 | 1) {
  if (current < 25) return direction > 0 ? 25 : current;
  return direction > 0 ? steps.find(value => value > current) ?? 500
    : steps.filter(value => value < current).at(-1) ?? 25;
}

function pageZoom(event: { zoomPercent?: number; zoomFactor?: number } = {}) {
  if (typeof event.zoomPercent === "number") return Math.round(event.zoomPercent);
  if (typeof event.zoomFactor === "number") return Math.round(event.zoomFactor * 100);
}

export function useBrowserPageZoom(conversationId: string, tabId: string, url: string, scale: number, controlsVisible: boolean) {
  const [percent, setPercent] = useState(100);
  const [banner, setBanner] = useState<number | null>(null);
  const revision = useRef(0);
  const pending = useRef<number | null>(null);
  const timer = useRef<number | null>(null);
  const hovered = useRef(false);
  const currentScale = useRef(scale);
  currentScale.current = scale;

  const hide = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    hovered.current = false;
    setBanner(null);
  }, []);
  const show = useCallback((value: number) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    setBanner(value);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (!hovered.current) hide();
    }, 2000);
  }, [hide]);

  useLayoutEffect(() => {
    setPercent(100);
    hide();
    if (!url) return;
    const unsubscribe = onEmbeddedBrowserEvent(event => {
      if (event.id !== tabId || event.conversationId !== conversationId) return;
      const next = pageZoom(event);
      if (next === undefined) return;
      ++revision.current;
      pending.current = null;
      setPercent(next);
      if (event.type === "zoom-changed") {
        if (event.showBanner === false) hide();
        else show(rendered(next, currentScale.current));
      }
    });
    return () => {
      ++revision.current;
      pending.current = null;
      if (timer.current !== null) window.clearTimeout(timer.current);
      unsubscribe?.();
    };
  }, [conversationId, tabId, url, hide, show]);

  const request = useCallback(async (target?: number, showBanner = true) => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand || !url) return;
    const requestRevision = ++revision.current;
    if (target !== undefined) {
      pending.current = rendered(target, currentScale.current);
      if (showBanner) show(pending.current);
      else hide();
    }
    try {
      const result = await api.pageCommand({
        id: tabId, conversationId, action: "zoom",
        ...(target === undefined ? {} : { zoomFactor: target / 100 }),
        ...(!showBanner && { showBanner: false }),
      });
      if (revision.current !== requestRevision) return;
      const next = pageZoom(result) ?? target;
      if (next !== undefined) setPercent(next);
    } catch (error) {
      if (revision.current !== requestRevision) return;
      if (target !== undefined) hide();
      pushToast(String(error), "error");
    } finally {
      if (revision.current === requestRevision) pending.current = null;
    }
  }, [conversationId, tabId, url, hide, show]);

  useLayoutEffect(() => {
    if (controlsVisible && pending.current === null) void request();
  }, [controlsVisible, request]);

  const zoomPercent = rendered(percent, scale);
  const apply = (value: number, showBanner = true) => {
    const target = scale > 0 ? Math.round(value / scale) : value;
    void request(clamp(target), showBanner);
  };
  return {
    zoomPercent, banner,
    stepZoom: (direction: -1 | 1) => apply(step(pending.current ?? banner ?? zoomPercent, direction)),
    resetZoom: () => apply(100),
    selectZoom: (value: number) => apply(clamp(value), false),
    resetPresetZoom: () => void request(100, false),
    hoverBanner: (active: boolean) => {
      hovered.current = active;
      if (!active && timer.current === null) hide();
    },
  };
}

export type BrowserPageZoom = ReturnType<typeof useBrowserPageZoom>;

// Codex Desktop 49173 webview 853387/eT + ox69, 182679/I78V. The address
// field lives in the renderer. Focused guest views use native menu commands.
function ownsZoomShortcut(event: KeyboardEvent, root: HTMLElement) {
  if (event.target instanceof Node && root.contains(event.target)) return true;
  const active = document.activeElement;
  if (!active || active === document.body || root.contains(active)) return true;
  if (active.closest("input,textarea,select,[contenteditable='true'],[data-composer-input],[data-codex-composer],.xterm,[data-codex-terminal]")) return false;
  const sidebar = root.closest(".mc-sidebar-right");
  return sidebar !== null && sidebar === active.closest(".mc-sidebar-right");
}

export function useBrowserZoomShortcuts(root: RefObject<HTMLElement>, enabled: boolean, zoom: BrowserPageZoom) {
  const current = useRef(zoom);
  useLayoutEffect(() => { current.current = zoom; }, [zoom]);
  useLayoutEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!root.current || event.defaultPrevented || event.repeat || event.isComposing || event.altKey) return;
      const primary = navigator.platform.startsWith("Mac")
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!primary) return;
      const increase = event.key === "+" || (event.shiftKey && event.key === "=");
      if (!increase && (event.shiftKey || (event.key !== "-" && event.key !== "0"))) return;
      if (!ownsZoomShortcut(event, root.current) || recordingShortcut() || shortcutEventWithin(event, "[data-codex-shortcut-capture]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "0") current.current.resetZoom();
      else current.current.stepZoom(increase ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, root]);
}
