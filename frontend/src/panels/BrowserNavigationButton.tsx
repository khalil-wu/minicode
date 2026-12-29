import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import {
  embeddedBrowserCloneTab,
  embeddedBrowserGetNavigationHistory,
  embeddedBrowserGoToHistoryEntry,
  type BrowserNavigationItem,
} from "../desktop/runtime";
import { ArrowLeft, ArrowRight, Globe } from "../lib/codex-source-icons";
import { isMacShortcutPlatform } from "../lib/shortcut-context";

type Direction = "back" | "forward";
type Props = {
  conversationId: string;
  tabId: string;
  url: string;
  direction: Direction;
  disabled: boolean;
  label: string;
  onNavigate: (event: MouseEvent<HTMLButtonElement>) => void;
};

type HistoryMenu = { items: BrowserNavigationItem[]; trigger: "pointer" | "keyboard" };

// Codex Desktop 49173, c5vc.D. A press and the ensuing asynchronous lookup
// each own their listeners. A later user gesture cancels either phase.
function startGesture(previous: AbortController | null) {
  previous?.abort();
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  window.addEventListener("blur", cancel, { signal });
  for (const type of ["pointercancel", "pointerdown", "keydown"]) {
    window.addEventListener(type, cancel, { capture: true, signal });
  }
  return controller;
}

export function BrowserNavigationButton({ conversationId, tabId, url, direction, disabled, label, onNavigate }: Props) {
  const [menu, setMenu] = useState<HistoryMenu | null>(null);
  const gesture = useRef<AbortController | null>(null);
  const suppressClick = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const Icon = direction === "back" ? ArrowLeft : ArrowRight;

  useLayoutEffect(() => {
    setMenu(null);
    return () => gesture.current?.abort();
  }, [conversationId, tabId, direction, url, disabled]);

  const openMenu = async (trigger: HistoryMenu["trigger"]) => {
    if (disabled || !conversationId) return;
    const controller = gesture.current = startGesture(gesture.current);
    try {
      const items = await embeddedBrowserGetNavigationHistory(conversationId, tabId, direction);
      if (!controller.signal.aborted && items.length) setMenu({ trigger, items });
    } catch {
      // A tab may have closed or moved windows while the request was in flight.
    } finally {
      controller.abort();
    }
  };

  // 49173 sidebar oh. A modified click navigates the copy, never the
  // source tab. Shift selects that copy instead of leaving it in the background.
  const navigate = (event: MouseEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.button === 1 || (isMacShortcutPlatform() ? event.metaKey : event.ctrlKey)) {
      event.preventDefault();
      void embeddedBrowserCloneTab(conversationId, tabId, direction, event.shiftKey).catch(() => {});
    } else {
      onNavigate(event);
    }
  };

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    suppressClick.current = !!menu;
    if (menu) { setMenu(null); return; }
    if (disabled || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const { currentTarget, clientY, pointerId } = event;
    const controller = gesture.current = startGesture(gesture.current);
    const { signal } = controller;
    const show = () => {
      controller.abort();
      if (currentTarget.hasPointerCapture?.(pointerId)) currentTarget.releasePointerCapture(pointerId);
      suppressClick.current = true;
      void openMenu("pointer");
    };
    const timer = window.setTimeout(show, 500);
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
    window.addEventListener("pointerup", () => controller.abort(), { capture: true, signal });
    window.addEventListener("pointermove", move => {
      if (move.pointerId === pointerId && move.clientY - clientY >= 8) show();
    }, { signal });
  };

  return <>
    <Tip content={menu ? null : label} side="bottom">
      <button type="button" ref={button} aria-label={label} aria-haspopup="menu"
        aria-expanded={!!menu} disabled={disabled}
        onPointerDown={onPointerDown}
        onClick={event => {
          if (event.detail > 0 && suppressClick.current) {
            suppressClick.current = false;
            event.preventDefault();
            return;
          }
          navigate(event);
        }}
        onAuxClick={event => { if (event.button === 1) navigate(event); }}
        onContextMenu={event => { event.preventDefault(); void openMenu("pointer"); }}
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            void openMenu("keyboard");
          }
        }}
      >
        <Icon aria-hidden="true" />
      </button>
    </Tip>
    {menu && button.current && <ContextMenu
      ariaLabel={label}
      className="mc-browser-history-menu"
      style={{ width: 240, marginTop: 2 }}
      anchor={button.current}
      compactDropdown={menu.trigger}
      position={{ x: 0, y: 0 }}
      align="start"
      side="bottom"
      focusFirst={menu.trigger === "keyboard"}
      onClose={() => setMenu(null)}
      items={menu.items.map(item => ({
        id: item.id,
        label: item.label,
        icon: item.faviconUrl ? <img width={16} height={16} src={item.faviconUrl} alt="" /> : <Globe aria-hidden="true" />,
        onClick: () => {
          void embeddedBrowserGoToHistoryEntry(conversationId, tabId, item.id).catch(() => false);
        },
      }))}
    />}
  </>;
}
