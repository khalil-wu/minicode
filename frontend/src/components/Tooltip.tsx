import { cloneElement, createContext, isValidElement, useCallback, useContext, useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { pointInTooltipCorridor, tooltipHoverCorridor } from "./tooltip-hover";
import { useCodeSourceThemeStyle } from "../shell/code-source-theme";

export type TipSide = "top" | "bottom";

interface TipProps {
  content: ReactNode;
  /** uU9h.T renders the already formatted shortcut next to the label. */
  shortcut?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: TipSide | ((target: DOMRect) => TipSide);
  align?: "center" | "start";
  sideOffset?: number;
  delayDuration?: number;
  interactive?: boolean;
  /** Menu rows expose a URL separately via aria-description on keyboard focus. */
  pointerOnly?: boolean;
  /** JyQW.g lets the enclosing row handle focus before it mounts the trigger. */
  lazyTrigger?: boolean;
  /** uU9h.w keeps a visible trigger hint until click while the primary button is held. */
  keepOpenOnPointerDown?: boolean;
  preventDismissOnClick?: boolean;
  inline?: boolean;
  maxWidth?: number;
  contentClassName?: string;
  contentLabel?: string;
  children: ReactNode;
}

type HintGroup = { skipUntil: number; close?: () => void; transitOwner?: () => void };
const HintContext = createContext<HintGroup | null>(null);

export function TipProvider({ children }: { children: ReactNode }) {
  const group = useRef<HintGroup>({ skipUntil: 0 });
  return <HintContext.Provider value={group.current}>{children}</HintContext.Provider>;
}

export function Tip(props: TipProps) {
  const group = useContext(HintContext);
  return group ? <Hint {...props} group={group} /> : <TipProvider><Tip {...props} /></TipProvider>;
}

function Hint({ content, shortcut, open: controlledOpen, onOpenChange, side = "top", align = "center", sideOffset = 2, delayDuration = 150, lazyTrigger = false,
  pointerOnly = false, interactive = false, keepOpenOnPointerDown = false, preventDismissOnClick = false, inline = false, maxWidth = 320, contentClassName, contentLabel, children, group }: TipProps & { group: HintGroup }) {
  const sourceThemeStyle = useCodeSourceThemeStyle();
  const anchor = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);
  const timer = useRef<number>();
  const entered = useRef(false);
  const corridor = useRef<ReturnType<typeof tooltipHoverCorridor> | null>(null);
  const contentId = useId();
  const [localOpen, setLocalOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = controlledOpen ?? localOpen;
  const activated = useRef(open);
  const activate = lazyTrigger ? () => { activated.current = true; } : undefined;
  const setOpen = useCallback((next: boolean) => {
    if (!isControlled) setLocalOpen(next);
    onOpenChange?.(next);
  }, [isControlled, onOpenChange]);
  const visible = open && (content != null || Boolean(shortcut));
  const [position, setPosition] = useState({ left: 0, top: 0, pixelRatio: 1 });
  const close = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    corridor.current = null;
    if (group.transitOwner === close) group.transitOwner = undefined;
    if (group.close === close) {
      group.close = undefined;
      group.skipUntil = performance.now() + 300;
    }
    if (interactive && bubble.current?.contains(document.activeElement)) {
      const focusTarget = anchor.current?.firstElementChild instanceof HTMLElement
        ? anchor.current.firstElementChild
        : anchor.current;
      focusTarget?.focus?.({ preventScroll: true });
    }
    setOpen(false);
  }, [group, interactive, setOpen]);
  const show = () => {
    activate?.();
    window.clearTimeout(timer.current);
    timer.current = undefined;
    group.close?.();
    group.close = close;
    group.skipUntil = Infinity;
    setOpen(true);
  };
  const hover = (event: React.PointerEvent) => {
    if (!anchor.current!.contains(event.target as Node) || event.pointerType === "touch" || event.buttons > 0 || entered.current || group.transitOwner) return;
    entered.current = true;
    if (performance.now() < group.skipUntil) show();
    else timer.current = window.setTimeout(show, delayDuration);
  };
  const leave = (event: React.PointerEvent, destination: HTMLElement | null) => {
    entered.current = false;
    window.clearTimeout(timer.current);
    timer.current = undefined;
    if (interactive && visible && destination) {
      corridor.current = tooltipHoverCorridor({ x: event.clientX, y: event.clientY },
        event.currentTarget.getBoundingClientRect(), destination.getBoundingClientRect());
      group.transitOwner = close;
    } else close();
  };

  useLayoutEffect(() => {
    if (visible) {
      if (group.close !== close) group.close?.();
      group.close = close;
      group.skipUntil = Infinity;
    }
    return () => {
      window.clearTimeout(timer.current);
      if (group.transitOwner === close) group.transitOwner = undefined;
      if (group.close === close) {
        group.close = undefined;
        group.skipUntil = performance.now() + 300;
      }
    };
  }, [visible, group, close]);

  useLayoutEffect(() => {
    if (!visible) return;
    if (isControlled && !onOpenChange) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const overlays = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]');
      const shadowedByOverlay = Array.from(overlays).some((overlay) =>
        (!anchor.current || !overlay.contains(anchor.current))
        && (!bubble.current || !overlay.contains(bubble.current)),
      );
      if (shadowedByOverlay) {
        close();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [visible, isControlled, onOpenChange, close]);

  useLayoutEffect(() => {
    if (!visible) return;
    const track = (event: PointerEvent) => {
      if (!corridor.current) return;
      if (anchor.current!.contains(event.target as Node) || bubble.current!.contains(event.target as Node)) {
        corridor.current = null;
        if (group.transitOwner === close) group.transitOwner = undefined;
      } else if (!pointInTooltipCorridor({ x: event.clientX, y: event.clientY }, corridor.current)) close();
    };
    const outside = (event: PointerEvent) => {
      if (!anchor.current!.contains(event.target as Node) && !bubble.current!.contains(event.target as Node)) close();
    };
    if (interactive) document.addEventListener("pointermove", track);
    if (interactive) document.addEventListener("pointerdown", outside);
    window.addEventListener("blur", close);
    return () => {
      if (interactive) document.removeEventListener("pointermove", track);
      if (interactive) document.removeEventListener("pointerdown", outside);
      window.removeEventListener("blur", close);
    };
  }, [visible, interactive, close, group]);

  useLayoutEffect(() => {
    if (!visible) return;
    // The native Code WebContentsView paints above body portals. Its adjacent
    // chat pane is the horizontal viewport even while the sash is moving.
    const chat = anchor.current?.closest<HTMLElement>('[data-source-code-chat="true"]');
    const place = () => {
      const pane = chat?.getBoundingClientRect();
      const left = Math.max(0, pane?.left ?? 0);
      const right = Math.min(window.innerWidth, pane?.right ?? window.innerWidth);
      // Apply the collision padding before measuring the wrapped height.
      if (pane) bubble.current!.style.maxWidth = `${Math.max(0, Math.min(maxWidth, right - left - 16))}px`;
      const target = anchor.current!.getBoundingClientRect();
      const hint = bubble.current!.getBoundingClientRect();
      const preferredSide = typeof side === "function" ? side(target) : side;
      const above = target.top - hint.height - sideOffset;
      const below = target.bottom + sideOffset;
      const preferred = preferredSide === "top" ? above : below;
      const alternate = preferredSide === "top" ? below : above;
      const top = preferred < 8 || preferred + hint.height > window.innerHeight - 8 ? alternate : preferred;
      // GPqt / O5ge translate a fixed origin. A fractional CSS inset would
      // snap the tooltip to a different pixel during paint at 2x.
      const pixelRatio = bubble.current!.ownerDocument.defaultView?.devicePixelRatio || 1;
      const round = (value: number) => Math.round(value * pixelRatio) / pixelRatio;
      setPosition({
        left: round(Math.max(left + 8, Math.min(align === "start" ? target.left : target.left + (target.width - hint.width) / 2,
          right - hint.width - 8))),
        top: round(Math.max(8, Math.min(top, window.innerHeight - hint.height - 8))),
        pixelRatio,
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor.current!);
    observer.observe(bubble.current!);
    if (chat) observer.observe(chat);
    window.addEventListener("resize", place);
    const scroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(anchor.current)) close();
      else place();
    };
    window.addEventListener("scroll", scroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [visible, content, shortcut, side, align, sideOffset, maxWidth, interactive, close]);

  const trigger = isValidElement(children)
    ? cloneElement(children as ReactElement<{ "aria-describedby"?: string }>, {
      "aria-describedby": [children.props["aria-describedby"], visible ? contentId : null].filter(Boolean).join(" ") || undefined,
    }) : children;

  return (
    <span ref={anchor} className={`mc-tip${inline ? " mc-tip-inline" : ""}`}
      onPointerMoveCapture={activate}
      onPointerEnter={hover} onPointerMove={hover}
      onPointerLeave={(event) => leave(event, bubble.current)}
      // Browser actions preserve the input selection by stopping pointer
      // events. Cancel pending and visible hints before the trigger runs.
      onPointerDownCapture={(event) => {
        activate?.();
        if (keepOpenOnPointerDown && visible && event.button === 0) return;
        if (!preventDismissOnClick && event.currentTarget.contains(event.target as Node)) close();
      }}
      onClick={(event) => {
        if (preventDismissOnClick) {
          if (anchor.current?.contains(event.target as Node) && !bubble.current?.contains(event.target as Node) && !open) show();
          return;
        }
        if (event.currentTarget.contains(event.target as Node)) close();
      }}
      onFocus={(event) => {
        const { currentTarget, target } = event;
        if (pointerOnly || !currentTarget.contains(target) || !target.matches(":focus-visible")) return;
        if (!lazyTrigger || activated.current) { show(); return; }
        queueMicrotask(() => {
          if (!event.defaultPrevented && anchor.current === currentTarget && currentTarget.matches(":focus-within")) show();
        });
      }} onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget) && !(interactive && bubble.current?.contains(event.relatedTarget))) close();
      }} onKeyDown={(event) => {
        if (!event.currentTarget.contains(event.target as Node) || !interactive || !visible || event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
        const first = bubble.current!.querySelector<HTMLElement>('a[href],button:not([disabled]),[tabindex="0"]');
        if (first) { event.preventDefault(); first.focus({ preventScroll: true }); }
      }}>
      {trigger}
      {visible && createPortal(<span ref={bubble} id={contentId}
        role="tooltip" aria-label={contentLabel}
        data-source-code-theme={sourceThemeStyle ? "true" : undefined}
        className={`mc-tip-bubble${contentClassName ? ` ${contentClassName}` : ""}`}
        data-interactive={interactive || undefined}
        style={{ ...sourceThemeStyle, left: 0, top: 0,
          transform: `translate(${position.left}px, ${position.top}px)`,
          willChange: position.pixelRatio >= 1.5 ? "transform" : undefined,
          maxWidth: `min(${maxWidth}px, calc(100vw - 16px))` }}
        onPointerEnter={(event) => {
          event.stopPropagation(); corridor.current = null;
          if (group.transitOwner === close) group.transitOwner = undefined;
        }}
        onPointerLeave={(event) => { event.stopPropagation(); leave(event, anchor.current); }}
        onBlur={(event) => {
          if (interactive && !event.currentTarget.contains(event.relatedTarget) && !anchor.current?.contains(event.relatedTarget)) close();
        }} onKeyDown={(event) => {
          if (!interactive || event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
          const targets = [...event.currentTarget.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),[tabindex="0"]')];
          if (event.target === (event.shiftKey ? targets[0] : targets.at(-1))) {
            const focusTarget = anchor.current?.firstElementChild instanceof HTMLElement
              ? anchor.current.firstElementChild
              : anchor.current;
            focusTarget?.focus?.({ preventScroll: true });
            if (event.shiftKey) event.preventDefault();
            else close();
          }
        }}>
        {shortcut ? (
          <span className="mc-tip-shortcut">
            <span>{content}</span>
            <kbd>{shortcut.endsWith("[") || shortcut.endsWith("]")
              ? <span>{shortcut.slice(0, -1)}<span className="mc-tip-shortcut-bracket">{shortcut.slice(-1)}</span></span>
              : shortcut}</kbd>
          </span>
        ) : content}
      </span>, document.body)}
    </span>
  );
}
