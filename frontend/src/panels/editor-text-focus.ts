import { useAppStore } from "../stores";
import { fileWorkspaceScope } from "../protocol/file-workspace";
import { editorPathsEqual } from "../stores/shared-helpers";
import { hasActiveFocusTrap } from "../hooks/useFocusTrap";
import { getWorkspaceEditorSurface, subscribeWorkspaceEditorSurfaces } from "./apply-workspace-buffer-edits";

interface EditorFocusRequest {
  slotId: string;
  scope: string;
  workspaceRoot: string;
  path: string | null;
}

let pending: EditorFocusRequest | null = null;
let frame: number | null = null;
let releaseSurfaceSubscription: (() => void) | null = null;
let releaseStoreSubscription: (() => void) | null = null;
let fallbackPanel: { element: HTMLElement; tabIndex: string | null } | null = null;

function restoreFallbackTabIndex(): void {
  if (!fallbackPanel) return;
  const { element, tabIndex } = fallbackPanel;
  fallbackPanel = null;
  if (tabIndex === null) element.removeAttribute("tabindex");
  else element.setAttribute("tabindex", tabIndex);
}

export function cancelEditorTextFocus(): void {
  pending = null;
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
  releaseSurfaceSubscription?.();
  releaseStoreSubscription?.();
  releaseSurfaceSubscription = releaseStoreSubscription = null;
  restoreFallbackTabIndex();
}

function requestIsCurrent(request: EditorFocusRequest): boolean {
  const state = useAppStore.getState();
  return state.appMode === "code" && !state.pendingConversationSwitchId && !state.commandPaletteOpen
    && fileWorkspaceScope(state) === request.scope
    && state.panelSlots.some(slot => slot.id === request.slotId && slot.kind === "editor" && slot.focused)
    && (!request.path || editorPathsEqual(state.activeTabPath, request.path, request.workspaceRoot));
}

function focusPendingEditor(): void {
  frame = null;
  const request = pending;
  if (!request) return;
  if (!requestIsCurrent(request) || hasActiveFocusTrap()) { cancelEditorTextFocus(); return; }
  const panel = Array.from(document.querySelectorAll<HTMLElement>("[data-panel-slot-id]"))
    .find(element => element.dataset.panelSlotId === request.slotId);
  if (!panel || panel.closest('[hidden], [inert], [aria-hidden="true"]')) return;
  for (let ancestor: HTMLElement | null = panel; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    if (style.display === "none" || style.visibility === "hidden") return;
  }
  const path = request.path ?? useAppStore.getState().activeTabPath;
  const surface = path && getWorkspaceEditorSurface(request.workspaceRoot, path);
  if (surface) {
    surface.focus();
    if (panel.contains(document.activeElement)) cancelEditorTextFocus();
    return;
  }
  // An empty or still-loading editor has no text surface yet. Put focus in
  // its visible pane while its existing registration lifecycle supplies it.
  if (fallbackPanel?.element !== panel) {
    restoreFallbackTabIndex();
    fallbackPanel = { element: panel, tabIndex: panel.getAttribute("tabindex") };
  }
  panel.setAttribute("tabindex", "-1");
  panel.focus({ preventScroll: true });
  // Chromium drops focus when a div's temporary tabindex is removed. Keep
  // it until the registered text input takes focus or the request retires.
}

function scheduleFocus(): void {
  if (pending && frame === null) frame = requestAnimationFrame(focusPendingEditor);
}

/** Focus the registered Monaco/Markdown API after the requested pane commits. */
export function requestEditorTextFocus(slotId: string): void {
  cancelEditorTextFocus();
  const state = useAppStore.getState();
  pending = { slotId, scope: fileWorkspaceScope(state), workspaceRoot: state.workingDirectory, path: state.activeTabPath };
  releaseSurfaceSubscription = subscribeWorkspaceEditorSurfaces(scheduleFocus);
  releaseStoreSubscription = useAppStore.subscribe(() => {
    if (pending && !requestIsCurrent(pending)) cancelEditorTextFocus();
  });
  scheduleFocus();
}
