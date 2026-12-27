import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { ChevronDown } from "../lib/icons";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import {
  defaultTerminalShellProfiles,
  detectTerminalPlatform,
  type TerminalShellProfileName,
} from "../lib/terminal-shell-integration";

interface MenuPosition {
  top: number;
  left: number;
  maxHeight: number;
  placement: "bottom" | "top";
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;
const MENU_MIN_WIDTH = 148;

export function TerminalShellProfilePicker({
  disabled = false,
  platform,
  onSelectProfile,
}: {
  disabled?: boolean;
  platform?: string;
  onSelectProfile: (shell: TerminalShellProfileName) => void;
}) {
  const { t: tr } = useI18n();
  const [open, setOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [menuPos, setMenuPos] = useState<MenuPosition>({
    top: 40,
    left: VIEWPORT_MARGIN,
    maxHeight: 280,
    placement: "bottom",
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const initialFocusIndexRef = useRef(0);
  const resolvedPlatform = platform ?? detectTerminalPlatform();
  const profiles = defaultTerminalShellProfiles(resolvedPlatform);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const focusItem = useCallback((index: number) => {
    if (profiles.length === 0) return;
    const bounded = ((index % profiles.length) + profiles.length) % profiles.length;
    setFocusedIndex(bounded);
    itemRefs.current[bounded]?.focus();
  }, [profiles.length]);

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current ?? rootRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menu = menuRef.current;
    const measuredWidth = Math.max(MENU_MIN_WIDTH, menu?.offsetWidth ?? MENU_MIN_WIDTH);
    const estimatedHeight = profiles.length * 30 + 10;
    const measuredHeight = menu && menu.scrollHeight > 0 ? menu.scrollHeight + 2 : estimatedHeight;

    const belowSpace = Math.max(0, window.innerHeight - rect.bottom - MENU_GAP - VIEWPORT_MARGIN);
    const aboveSpace = Math.max(0, rect.top - MENU_GAP - VIEWPORT_MARGIN);
    const useAbove = belowSpace < measuredHeight && aboveSpace > belowSpace;
    const availableHeight = useAbove ? aboveSpace : belowSpace;
    const maxHeight = Math.max(80, Math.min(window.innerHeight - VIEWPORT_MARGIN * 2, availableHeight));
    const effectiveHeight = Math.min(measuredHeight, maxHeight);
    const rawTop = useAbove ? rect.top - MENU_GAP - effectiveHeight : rect.bottom + MENU_GAP;
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rawTop, Math.max(VIEWPORT_MARGIN, window.innerHeight - effectiveHeight - VIEWPORT_MARGIN)),
    );
    const preferredLeft = rect.right - measuredWidth;
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(
        preferredLeft >= VIEWPORT_MARGIN ? preferredLeft : rect.left,
        Math.max(VIEWPORT_MARGIN, window.innerWidth - measuredWidth - VIEWPORT_MARGIN),
      ),
    );
    const placement: "bottom" | "top" = useAbove ? "top" : "bottom";
    setMenuPos((prev) =>
      prev.top === top && prev.left === left && prev.maxHeight === maxHeight && prev.placement === placement
        ? prev
        : { top, left, maxHeight, placement },
    );
  }, [profiles.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const menu = menuRef.current;
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateMenuPosition) : null;
    if (resizeObserver && menu) resizeObserver.observe(menu);
    if (resizeObserver && triggerRef.current) resizeObserver.observe(triggerRef.current);
    const onScroll = (event: Event) => {
      if (menu && event.composedPath().includes(menu)) return;
      updateMenuPosition();
    };
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const targetIndex = Math.max(0, Math.min(initialFocusIndexRef.current, Math.max(0, profiles.length - 1)));
    setFocusedIndex(targetIndex);
    itemRefs.current[targetIndex]?.focus();
  }, [open, profiles.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        closeMenu(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = document.activeElement instanceof Node ? document.activeElement : null;
      const inPicker = Boolean(
        (target && (menuRef.current?.contains(target) || rootRef.current?.contains(target)))
        || (active && (menuRef.current?.contains(active) || rootRef.current?.contains(active))),
      );
      const lostFocus = !active || active === document.body || active === document.documentElement;
      if (!inPicker && !lostFocus) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    };
    window.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, closeMenu]);

  const openAtIndex = (index: number) => {
    if (disabled) return;
    initialFocusIndexRef.current = index;
    setOpen(true);
  };

  const toggleOpen = () => {
    if (open) {
      closeMenu(false);
      return;
    }
    openAtIndex(0);
  };

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openAtIndex(0);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openAtIndex(Math.max(0, profiles.length - 1));
    }
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusItem(focusedIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusItem(focusedIndex - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusItem(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusItem(profiles.length - 1);
    } else if (event.key === "Escape" && !event.defaultPrevented && !isImeComposingEvent(event)) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === "Tab") {
      closeMenu(false);
    }
  };

  return (
    <div ref={rootRef} style={{ position: "relative", display: "inline-flex" }}>
      <button
        ref={triggerRef}
        type="button"
        className="mc-icon-button mc-icon-button-compact"
        aria-label={tr("选择终端配置")}
        title={tr("选择终端配置")}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={toggleOpen}
        onKeyDown={handleTriggerKeyDown}
      >
        <ChevronDown size={13} />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={tr("选择终端配置")}
          data-placement={menuPos.placement}
          onKeyDown={handleMenuKeyDown}
          style={{
            position: "fixed",
            top: menuPos.top,
            left: menuPos.left,
            minWidth: MENU_MIN_WIDTH,
            maxHeight: menuPos.maxHeight,
            overflowY: "auto",
            zIndex: 1000,
            padding: 4,
            borderRadius: 6,
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated, var(--surface-page))",
            boxShadow: "var(--shadow-md)",
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          {profiles.map((profile, index) => (
            <button
              key={profile.id}
              ref={(node) => { itemRefs.current[index] = node; }}
              type="button"
              role="menuitem"
              tabIndex={index === focusedIndex ? 0 : -1}
              onFocus={() => setFocusedIndex(index)}
              onMouseEnter={() => setFocusedIndex(index)}
              onClick={() => {
                closeMenu(true);
                onSelectProfile(profile.shell);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                width: "100%",
                padding: "5px 8px",
                border: "none",
                borderRadius: 4,
                background: index === focusedIndex ? "var(--surface-hover, transparent)" : "transparent",
                color: "var(--text-primary)",
                fontFamily: "var(--font-ui)",
                fontSize: "var(--text-xs)",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              {profile.shell === "system" ? tr("默认 Shell") : profile.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
