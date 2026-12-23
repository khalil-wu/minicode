// Codex Desktop 26.1218.42203, 509236.8d4d50043d.js, zWbT.V, akqC.K and cWcs.K.
// Local adapters are described in shell/NOTICE.source-sidebar-navigation.
import type { ShortcutActionId } from "./keyboard-shortcuts";

export type SidebarAction = "previousConversation" | "nextConversation";

export function isSidebarAction(action?: ShortcutActionId): action is SidebarAction {
  return action === "previousConversation" || action === "nextConversation";
}

export function dispatchSidebarAction(action: SidebarAction) {
  window.dispatchEvent(new Event(action === "previousConversation" ? "previous-thread" : "next-thread"));
}

const itemSelector = "[data-sidebar-cycle-item]";
const isVisible = (row: HTMLElement) => row.isConnected
  && !row.closest('[hidden], [inert]:not([data-sidebar-collapsed]), [aria-hidden="true"]:not([data-sidebar-collapsed])')
  && !row.matches(':disabled, [aria-disabled="true"], [aria-haspopup]:not([aria-haspopup="false"])')
  && row.getClientRects().length > 0 && getComputedStyle(row).visibility !== "hidden";

// MiniCode keeps the context-menu keyboard affordance on the title button.
// The enclosing row owns navigation, and only the primary button opens it.
const primary = (row: HTMLElement) => row.querySelector<HTMLElement>(":scope > [data-interactive-row-button]") ?? row;
const isCurrent = (row: HTMLElement) => primary(row).getAttribute("aria-current") === "page";

function revealRow(root: HTMLElement, row: HTMLElement) {
  if (!root.contains(row) || !isVisible(row) || row.closest("[data-sidebar-collapsed]")) return;
  for (let box = row.parentElement; box && root.contains(box); box = box.parentElement) {
    const style = getComputedStyle(box);
    if (style.overflowY !== "auto" && style.overflowY !== "scroll") continue;
    if (!box.offsetHeight) return;
    const bounds = box.getBoundingClientRect();
    const scale = bounds.height / box.offsetHeight;
    if (scale <= 0) return;
    const target = row.getBoundingClientRect();
    const top = (target.top - bounds.top) / scale - box.clientTop;
    const start = top - (parseFloat(style.scrollPaddingTop) || 0);
    const end = top + target.height / scale - (box.clientHeight - (parseFloat(style.scrollPaddingBottom) || 0));
    const offset = start < 0 && end < 0 ? Math.max(start, end) : start > 0 && end > 0 ? Math.min(start, end) : 0;
    if (offset) box.scrollTo({ top: box.scrollTop + offset, behavior: "instant" });
    return;
  }
}

const modifierKeys = ["altKey", "ctrlKey", "metaKey", "shiftKey"] as const;
type Modifiers = readonly (typeof modifierKeys[number])[];
type Sequence = { row: HTMLElement; rows: HTMLElement[]; visited: Set<HTMLElement>; modifiers: Modifiers };
const activeModifiers = (e: KeyboardEvent) => modifierKeys.filter(key => e[key]);

/** Keep one cursor per renderer. A pending switch can outlive the key that selected it. */
export function attachSidebarNavigation() {
  let frame: number | null = null;
  let pending: Sequence | null = null;
  let held: Modifiers = [];
  let repeat = false;
  const reset = () => {
    pending = null;
    held = [];
    repeat = false;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  const keyDown = (event: KeyboardEvent) => {
    held = activeModifiers(event);
    repeat = event.repeat;
    if (!held.length && event.target instanceof HTMLElement
      && event.target.matches("[data-sidebar-cycle-item], [data-sidebar-cycle-item] :is([data-interactive-row-button], [data-interactive-row-link])")
      && (event.key === "Enter" || event.key === " " && !event.target.matches("a"))) reset();
  };
  const keyUp = (event: KeyboardEvent) => {
    held = activeModifiers(event);
    repeat = false;
    // Releasing any modifier in the original combination ends the sequence,
    // even when another one (for example Command) remains pressed.
    if (!pending || (held.length && pending.modifiers.every(key => event[key]))) return;
    pending.modifiers = [];
    const { row, visited } = pending;
    if (isCurrent(row)) pending = null;
    else pending.visited = new Set([...visited].filter(item => item === row || isCurrent(item)));
  };
  document.addEventListener("pointerdown", reset, true);
  window.addEventListener("keydown", keyDown, true);
  window.addEventListener("keyup", keyUp, true);
  window.addEventListener("blur", reset);

  const navigate = (direction: -1 | 1) => {
    const root = Array.from(document.querySelectorAll<HTMLElement>("[data-sidebar-navigation-root]")).find(isVisible);
    if (!root) return reset();
    const visible = Array.from(root.querySelectorAll<HTMLElement>(itemSelector)).filter(isVisible);
    const current = visible.filter(isCurrent).at(-1);
    if (pending && pending.row === current && !repeat && !(held.length && pending.modifiers.length)) pending = null;
    const sequence = pending && visible.includes(pending.row) && (!current || pending.visited.has(current)) ? pending : null;
    // Recents may reorder on activation. Preserve the initial traversal only
    // while the same rows remain mounted, even if their order has changed.
    const members = new Set(visible);
    const rows = sequence && sequence.rows.length === visible.length && sequence.rows.every(row => members.has(row))
      ? sequence.rows : visible;
    const anchor = sequence?.row ?? current;
    const target = anchor ? rows[rows.indexOf(anchor) + direction] : direction === 1 ? rows[0] : rows.at(-1);
    if (!target) return;
    const visited = sequence?.visited ?? new Set<HTMLElement>();
    if (current) visited.add(current);
    visited.add(target);
    pending = { row: target, rows, visited, modifiers: held };
    primary(target).click();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => { frame = null; revealRow(root, target); });
  };
  return { navigate, dispose() {
    reset();
    document.removeEventListener("pointerdown", reset, true);
    window.removeEventListener("keydown", keyDown, true);
    window.removeEventListener("keyup", keyUp, true);
    window.removeEventListener("blur", reset);
  } };
}
