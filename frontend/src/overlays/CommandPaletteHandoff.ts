import { isValidSpotlightReturnFocus } from "./spotlight-store";

export type OverlayFocusHandoffKey =
  | "commandPalette"
  | "quickOpen"
  | "fileContentSearch"
  | "taskRunner"
  | "testExplorer"
  | "pullRequests";

interface HandoffEntry {
  target: HTMLElement | null;
  pending: boolean;
}

const entries: Record<OverlayFocusHandoffKey, HandoffEntry> = {
  commandPalette: { target: null, pending: false },
  quickOpen: { target: null, pending: false },
  fileContentSearch: { target: null, pending: false },
  taskRunner: { target: null, pending: false },
  testExplorer: { target: null, pending: false },
  pullRequests: { target: null, pending: false },
};

/**
 * Records a validated pre-overlay focus target for a same-commit
 * overlay-to-overlay handoff without storing DOM nodes in AppStore.
 */
export function handoffOverlayReturnFocus(
  key: OverlayFocusHandoffKey,
  target: HTMLElement | null,
): void {
  entries[key] = {
    target: isValidSpotlightReturnFocus(target),
    pending: true,
  };
}

export function getOverlayReturnFocus(key: OverlayFocusHandoffKey): HTMLElement | null {
  return entries[key].target;
}

/**
 * Called when opening an overlay via store actions: consumes a just-queued
 * handoff marker while keeping its target, or clears any stale target.
 */
export function consumePendingOrClearOverlayReturnFocus(key: OverlayFocusHandoffKey): void {
  if (entries[key].pending) {
    entries[key].pending = false;
    return;
  }
  entries[key].target = null;
}

/**
 * Flips a pending handoff marker to acknowledged without clearing its target
 * (safe under React StrictMode double-invocation).
 */
export function acknowledgeOverlayReturnFocus(key: OverlayFocusHandoffKey): void {
  entries[key].pending = false;
}

export function clearOverlayReturnFocus(key: OverlayFocusHandoffKey, force = false): void {
  if (force || !entries[key].pending) {
    entries[key].target = null;
    entries[key].pending = false;
  }
}

export function clearAllOverlayReturnFocus(force = true): void {
  clearOverlayReturnFocus("commandPalette", force);
  clearOverlayReturnFocus("quickOpen", force);
  clearOverlayReturnFocus("fileContentSearch", force);
  clearOverlayReturnFocus("taskRunner", force);
  clearOverlayReturnFocus("testExplorer", force);
  clearOverlayReturnFocus("pullRequests", force);
}
