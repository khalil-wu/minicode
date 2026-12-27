import { createContext, useContext, useEffect, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"]):not([disabled])',
].join(', ');

const activeFocusTraps: HTMLElement[] = [];
const trapPreviouslyFocused = new WeakMap<HTMLElement, HTMLElement | null>();
const trapParentRefHolders = new WeakMap<HTMLElement, RefObject<RefObject<HTMLElement | null> | null>>();
let bodyOverflowBeforeTraps = '';

/**
 * Optional React context for linking a portal-mounted nested focus trap to its
 * enclosing trap container when `outer.contains(inner)` is false (for example
 * when an inner dialog uses `createPortal(..., document.body)`).
 */
export const FocusTrapParentContext = createContext<RefObject<HTMLElement | null> | null>(null);

function getLogicalTrapParent(node: HTMLElement): HTMLElement | null {
  const parent = trapParentRefHolders.get(node)?.current?.current ?? null;
  return parent && parent !== node ? parent : null;
}

function isTrapAncestor(ancestor: HTMLElement, candidate: HTMLElement): boolean {
  if (ancestor === candidate) return false;
  if (ancestor.contains(candidate)) return true;
  const visited = new Set<HTMLElement>([candidate]);
  let current: HTMLElement | null = candidate;
  while (current) {
    const nextParent: HTMLElement | null = getLogicalTrapParent(current) ?? current.parentElement;
    if (!nextParent || visited.has(nextParent)) return false;
    if (nextParent === ancestor || ancestor.contains(nextParent)) return true;
    visited.add(nextParent);
    current = nextParent;
  }
  return false;
}

function isNodeInsideDescendantTrap(ancestor: HTMLElement, node: HTMLElement): boolean {
  return activeFocusTraps.some(
    (trap) => trap !== ancestor && isTrapAncestor(ancestor, trap) && trap.contains(node),
  );
}

function getTopFocusTrap(): HTMLElement | null {
  for (let i = activeFocusTraps.length - 1; i >= 0; i -= 1) {
    const candidate = activeFocusTraps[i];
    const hasActiveDescendant = activeFocusTraps.some(
      (other) => other !== candidate && isTrapAncestor(candidate, other),
    );
    if (!hasActiveDescendant) return candidate;
  }
  return activeFocusTraps.at(-1) ?? null;
}

export function hasActiveFocusTrap(): boolean {
  return activeFocusTraps.length > 0;
}

/**
 * Returns true when another active focus trap should block `container` from
 * reclaiming focus. Enclosing ancestor traps (DOM ancestors, dynamically
 * reparented DOM ancestors, or logical ancestors linked via
 * `FocusTrapParentContext`) are dormant while `container` owns focus inside
 * them and are excluded; sibling traps, nested child traps, and unrelated
 * traps still return true. When `container` is null or not itself active in
 * the stack, any active trap returns true.
 */
export function hasOtherActiveFocusTrap(container: HTMLElement | null): boolean {
  if (!container) return activeFocusTraps.length > 0;
  const containerIndex = activeFocusTraps.indexOf(container);
  return activeFocusTraps.some((trap) => {
    if (trap === container) return false;
    if (containerIndex !== -1 && isTrapAncestor(trap, container)) return false;
    return true;
  });
}

export function getPreviouslyFocusedElement(container?: HTMLElement | null): HTMLElement | null {
  const trap = container ?? getTopFocusTrap();
  if (!trap) return null;
  return trapPreviouslyFocused.get(trap) ?? null;
}

function isElementHiddenForFocus(element: HTMLElement): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return true;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
  }
  return false;
}

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => {
    if (element.tabIndex < 0 || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (node === container) break;
    }
    return true;
  });
}

function restoreFocus(target: HTMLElement | null | undefined): boolean {
  if (!target || !document.body.contains(target) || isElementHiddenForFocus(target)) return false;

  const existingTabIndex = target.getAttribute('tabindex');
  if (target.tabIndex < 0) {
    target.setAttribute('tabindex', '-1');
  }
  target.focus({ preventScroll: true });
  if (existingTabIndex === null) {
    target.removeAttribute('tabindex');
  } else {
    target.setAttribute('tabindex', existingTabIndex);
  }
  return document.activeElement === target;
}

/**
 * useFocusTrap - Trap keyboard focus within a container (for modals, dialogs)
 *
 * @param isActive - Whether the focus trap is active
 * @returns containerRef - Ref to attach to the container element
 *
 * Features:
 * - Prevents Tab from leaving the container
 * - Restores focus when trap is deactivated
 * - Disables background scrolling
 * - Supports Shift+Tab for reverse navigation
 *
 * Usage:
 * ```tsx
 * const containerRef = useFocusTrap(isOpen);
 * return <div ref={containerRef} tabIndex={-1}>...</div>
 * ```
 */
export function useFocusTrap(isActive: boolean, fallbackFocusRef?: RefObject<HTMLElement | null>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const contextParentRef = useContext(FocusTrapParentContext);
  const parentRefHolder = useRef<RefObject<HTMLElement | null> | null>(null);
  parentRefHolder.current = contextParentRef;
  // Snapshot whether this trap was topmost before React detaches its DOM node
  // on unmount, so dynamically reparented traps still restore their enclosing
  // ancestor even after passive cleanup can no longer observe DOM containment.
  const wasTopBeforeDetachRef = useRef(false);
  // A child with autoFocus takes focus while the trap commits, before its
  // effect runs. What held focus when the trap was rendered active is the
  // element to return to in that case.
  const focusAtActivation = useRef<{ active: boolean; element: HTMLElement | null }>({ active: false, element: null });
  if (focusAtActivation.current.active !== isActive) {
    focusAtActivation.current = { active: isActive, element: isActive ? document.activeElement as HTMLElement : null };
  }

  useLayoutEffect(() => {
    if (!isActive) return;
    const container = containerRef.current;
    if (!container) return;
    wasTopBeforeDetachRef.current = false;
    return () => {
      wasTopBeforeDetachRef.current = getTopFocusTrap() === container;
    };
  }, [isActive]);

  useEffect(() => {
    if (!isActive) return;
    const container = containerRef.current;
    if (!container) return;

    trapParentRefHolders.set(container, parentRefHolder);

    // Save current focus. Focus already inside the container (or inside an
    // active descendant trap, including a portal-mounted child trap) was
    // placed there by this trap's own content during commit.
    const focused = document.activeElement as HTMLElement;
    const focusBelongsToTrap = Boolean(
      focused && (container.contains(focused) || isNodeInsideDescendantTrap(container, focused)),
    );
    previouslyFocusedRef.current = focusBelongsToTrap ? focusAtActivation.current.element : focused;
    trapPreviouslyFocused.set(container, previouslyFocusedRef.current);

    // Disable background scrolling. Keep every DOM or logical ancestor below
    // its active descendants so same-commit nested mounts (where React runs
    // child effects before parent effects) do not leave the outer trap on top
    // of the stack.
    if (activeFocusTraps.length === 0) bodyOverflowBeforeTraps = document.body.style.overflow;
    const descendantIndex = activeFocusTraps.findIndex((trap) => trap !== container && isTrapAncestor(container, trap));
    if (descendantIndex === -1) {
      activeFocusTraps.push(container);
    } else {
      activeFocusTraps.splice(descendantIndex, 0, container);
    }
    document.body.style.overflow = 'hidden';

    // Prefer the first real control so keyboard users can act immediately.
    const focusFrame = requestAnimationFrame(() => {
      if (
        getTopFocusTrap() !== container
        || container.contains(document.activeElement)
        || (document.activeElement instanceof HTMLElement && Boolean(document.activeElement.closest('[role="menu"], [role="listbox"]')))
      ) {
        return;
      }
      (focusableElements(container)[0] ?? container).focus();
    });

    // Focus trap handler
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || e.defaultPrevented || getTopFocusTrap() !== container) return;

      // Get all focusable elements
      const focusable = focusableElements(container);

      if (focusable.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      // Shift+Tab on first element -> go to last
      if (e.shiftKey && (active === first || !focusable.includes(active as HTMLElement))) {
        e.preventDefault();
        last.focus();
      }
      // Tab on last element -> go to first
      else if (!e.shiftKey && (active === last || !focusable.includes(active as HTMLElement))) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    // Keep keyboard focus inside the active modal when a child control
    // becomes disabled or unmounts (browser focusout fires with relatedTarget=null).
    let trapCleanedUp = false;
    const handleFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget !== null || getTopFocusTrap() !== container) return;
      queueMicrotask(() => {
        if (trapCleanedUp || getTopFocusTrap() !== container) return;
        const current = document.activeElement;
        if (!current || current === document.body || current === document.documentElement) {
          container.focus({ preventScroll: true });
        }
      });
    };
    container.addEventListener('focusout', handleFocusOut);

    // Cleanup
    return () => {
      trapCleanedUp = true;
      cancelAnimationFrame(focusFrame);
      const wasTop = container.isConnected
        ? getTopFocusTrap() === container
        : wasTopBeforeDetachRef.current;
      wasTopBeforeDetachRef.current = false;
      const ownedFocus = container.contains(document.activeElement) || document.activeElement === document.body;
      const idx = activeFocusTraps.indexOf(container);
      if (idx !== -1) activeFocusTraps.splice(idx, 1);
      trapPreviouslyFocused.delete(container);
      trapParentRefHolders.delete(container);
      if (activeFocusTraps.length === 0) document.body.style.overflow = bodyOverflowBeforeTraps;
      document.removeEventListener('keydown', handleKeyDown);
      container.removeEventListener('focusout', handleFocusOut);
      if (!wasTop || !ownedFocus) return;

      // Restore focus to the original trigger when it still exists. A nested
      // drawer may have unmounted that trigger, so fall back to explicit shell
      // UI and finally the stable application root instead of leaving focus on
      // document.body.
      const previous = previouslyFocusedRef.current;
      const remainingTrap = getTopFocusTrap();
      if (remainingTrap) {
        const explicitTarget = fallbackFocusRef?.current;
        restoreFocus(previous && remainingTrap.contains(previous)
          ? previous
          : explicitTarget && remainingTrap.contains(explicitTarget)
          ? explicitTarget
          : focusableElements(remainingTrap)[0] ?? remainingTrap);
        return;
      }
      if (
        previous
        && previous !== document.body
        && restoreFocus(previous)
      ) {
        return;
      }
      if (restoreFocus(fallbackFocusRef?.current)) return;
      restoreFocus(
        document.querySelector<HTMLElement>('[data-focus-restore-root]')
          ?? document.getElementById('root'),
      );
    };
  }, [fallbackFocusRef, isActive]);

  return containerRef;
}

export function isImeComposingEvent(
  event: {
    key?: string;
    keyCode?: number;
    isComposing?: boolean;
    nativeEvent?: { isComposing?: boolean; keyCode?: number; key?: string };
  },
): boolean {
  return Boolean(
    event.isComposing
    || event.nativeEvent?.isComposing
    || event.keyCode === 229
    || event.nativeEvent?.keyCode === 229
    || event.key === "Process"
    || event.nativeEvent?.key === "Process",
  );
}

/**
 * useEscapeKey - Call a function when Escape key is pressed
 *
 * @param callback - Function to call on Escape
 * @param isActive - Whether the handler is active (default: true)
 *
 * Usage:
 * ```tsx
 * useEscapeKey(() => closeModal(), isModalOpen);
 * ```
 */
export function useEscapeKey(callback: () => void, isActive = true, scopeRef?: RefObject<HTMLElement>) {
  useEffect(() => {
    if (!isActive) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      const trap = getTopFocusTrap();
      const ownsEscape = scopeRef
        ? (trap ? trap === scopeRef.current
          : Boolean(scopeRef.current?.contains(e.target as Node)) || e.target === document.body || e.target === document)
        : !trap;
      if (e.key === 'Escape' && !e.defaultPrevented && ownsEscape) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        callback();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [callback, isActive, scopeRef]);
}
