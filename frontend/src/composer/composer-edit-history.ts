export type EditHistoryDirection = "undo" | "redo";
type ComposerHistory = { hasText?: () => boolean; undo(): boolean; redo(): boolean };
const histories = new Map<HTMLElement, ComposerHistory>();

export const registerComposerEditHistory = (element: HTMLElement, history: ComposerHistory) => {
  histories.set(element, history);
  return () => { histories.delete(element); };
};

/** false means a known composer exhausted its own text history. */
export const tryFocusedComposerHistory = (direction: EditHistoryDirection): boolean | null => {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  for (const [element, history] of histories) {
    if (element.isConnected && (element === active || element.contains(active))) {
      // Delegate directly to the editor's own undo/redo stack rather than short-circuiting
      // on !hasText(), so clearing/cutting an entire draft or inline-capsule-only content
      // still restores via ProseMirror history instead of falling through to app-level undo.
      return history[direction]();
    }
  }
  return null;
};

export const focusedEditContext = (): "composer" | "other" | null => {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !(active.isContentEditable
    || active.closest('[contenteditable]:not([contenteditable="false"])') || active.matches("input,textarea,select"))) return null;
  return active.closest("[data-composer-input]") ? "composer" : "other";
};

const surfaceUndoHandlers: Array<() => boolean> = [];

export const registerActiveSurfaceUndoHandler = (handler: () => boolean) => {
  surfaceUndoHandlers.push(handler);
  return () => {
    const index = surfaceUndoHandlers.indexOf(handler);
    if (index >= 0) surfaceUndoHandlers.splice(index, 1);
  };
};

export const tryActiveSurfaceUndo = (): boolean => {
  for (let index = surfaceUndoHandlers.length - 1; index >= 0; index -= 1) {
    if (surfaceUndoHandlers[index]()) return true;
  }
  return false;
};
