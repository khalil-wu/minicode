import type { AppStore } from "../stores/types";
import { isSidebarAction } from "./sidebar-navigation";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { hasActiveFocusTrap } from "../hooks/useFocusTrap";
import { shortcutChords, type ShortcutActionId } from "./keyboard-shortcuts";

const EDITABLE_SHORTCUT_TARGET = "input,textarea,select,[contenteditable='true'],[data-composer-input],.composer-container,[data-codex-composer],.xterm,[data-codex-terminal]";
const TERMINAL_SHORTCUT_TARGET = ".xterm,[data-codex-terminal]";
export const OPEN_MODAL_DIALOG_SELECTOR =
  "[role='dialog'][aria-modal='true'], [role='alertdialog'][aria-modal='true'], .modal-backdrop, .overlay-backdrop";

export const hasOpenModalDialogInDom = (): boolean => {
  if (typeof document === "undefined") return false;
  const dialogs = document.querySelectorAll<HTMLElement>(OPEN_MODAL_DIALOG_SELECTOR);
  for (const dialog of dialogs) {
    if (dialog.hasAttribute("hidden") || dialog.getAttribute("aria-hidden") === "true") continue;
    if (dialog.closest("[hidden], [inert], [aria-hidden='true']")) continue;
    return true;
  }
  return false;
};

export const isEditorTextFocused = (): boolean =>
  Boolean(document.activeElement?.closest(".monaco-editor, .live-markdown-editor .cm-content"));

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export const isTextInputFocused = (target?: EventTarget | null): boolean => {
  const activeElement = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
  const element = target instanceof HTMLElement ? target : activeElement;
  if (!element) return false;
  if (element.classList.contains("xterm-helper-textarea") || element.closest(TERMINAL_SHORTCUT_TARGET)) {
    return false;
  }
  if (element.closest(".monaco-editor, .live-markdown-editor .cm-content")) {
    return false;
  }
  if (element.isContentEditable || Boolean(element.closest("[contenteditable='true'], [contenteditable='']"))) {
    return true;
  }
  const tag = element.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = ((element as HTMLInputElement).type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
};

export const isEditableElementFocused = (target?: EventTarget | null): boolean =>
  isEditorTextFocused() || isTextInputFocused(target);

export const shortcutEventWithin = (event: Event, selector: string): boolean =>
  event.target instanceof Element && event.target.closest(selector) !== null
  || event.composedPath().some(target => target instanceof Element && target.closest(selector) !== null);

/** Native webview sequences and typing keys yield to editors, composers and terminals. */
export const shortcutBindingAllowedInContext = (event: KeyboardEvent, binding: string, action: ShortcutActionId): boolean => {
  if (isSidebarAction(action) && (event.key === "Process" || event.getModifierState("AltGraph"))) return false;
  if (!shortcutEventWithin(event, EDITABLE_SHORTCUT_TARGET)) return true;
  // Codex 81727 nM yields browser history to the editing target even for modified keys.
  if (action === "browserBack" || action === "browserForward") return false;
  const chords = shortcutChords(binding);
  if (chords.length !== 1) return false;
  const tokens = chords[0].split("+");
  if (tokens.some(token => ["Mod", "Ctrl", "Control", "Command", "Cmd", "Super", "Alt", "Option"].includes(token))) return true;
  return tokens.some(token => /^F(?:[1-9]|1\d|2[0-4])$/i.test(token)) && !shortcutEventWithin(event, TERMINAL_SHORTCUT_TARGET);
};

const DIALOG_TARGET = "[role='dialog'], [role='alertdialog'], .modal-content, .modal-backdrop, .overlay-backdrop";
export const isModalTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && Boolean(target.closest(`${DIALOG_TARGET}, .settings-workspace`));

const hasModalOutsideSettings = (state: AppStore, allowCatalog = false): boolean =>
  state.commandPaletteOpen || state.quickOpenVisible || state.modelsOpen
  || state.shortcutsHelpOpen || state.liveArtifactsOpen
  || state.taskRunnerOpen || state.testExplorerOpen || state.pullRequestsOpen
  || state.projectsOpen || (!allowCatalog && state.skillsMarketplaceOpen) || Boolean(state.projectEditTarget)
  || (state.agentEditorOpen && capabilityFeatureEnabled(state.runtimeCapabilities, "agent_editor", true))
  || hasActiveFocusTrap()
  || hasOpenModalDialogInDom();

export const isTopLevelModalOpen = (state: AppStore): boolean => state.settingsOpen || hasModalOutsideSettings(state);

export const recordingShortcut = () => typeof document !== "undefined"
  && document.querySelector('[data-shortcut-recording="true"]') !== null;

/** Each page owns its sidebar. A nested modal or a plugin's local navigation takes precedence. */
export const canNavigateSidebar = (state: AppStore, target?: EventTarget | null): boolean => {
  if (hasModalOutsideSettings(state, true) || recordingShortcut()) return false;
  const element = target instanceof Element ? target : document.activeElement;
  if (element?.closest('[data-plugin-contextual-navigation], [role="menu"], [role="listbox"], [role="dialog"]:not([aria-modal="false"]), [role="alertdialog"], .modal-content')) return false;
  if (state.settingsOpen) return !!document.querySelector('[data-sidebar-navigation-root="settings"]');
  if (state.skillsMarketplaceOpen) return !!document.querySelector('[data-sidebar-navigation-root="catalog"]');
  return true;
};

/** Settings is a page for history commands. A nested surface retains keyboard ownership. */
export const canNavigateSettingsHistory = (state: AppStore, target?: EventTarget | null): boolean => {
  if (!state.settingsOpen || hasModalOutsideSettings(state) || recordingShortcut()) return false;
  const element = target instanceof Element ? target : typeof document !== "undefined" ? document.activeElement : null;
  return !element?.closest(`${DIALOG_TARGET}, [role='menu'], [role='listbox']`);
};

export const isMacShortcutPlatform = (): boolean => {
  const runtimePlatform = typeof window !== "undefined"
    ? (window as { __MINICODE_RUNTIME__?: { desktop?: { platformInfo?: { platform?: string } } } }).__MINICODE_RUNTIME__?.desktop?.platformInfo?.platform
    : undefined;
  if (typeof runtimePlatform === "string" && runtimePlatform.length > 0) {
    return runtimePlatform === "darwin";
  }
  return typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/i.test(navigator.platform || "");
};

export const isTerminalClearShortcut = (
  event: KeyboardEvent,
  isMacOS: boolean = isMacShortcutPlatform(),
): boolean => {
  if (event.key.toLowerCase() !== "k" || event.altKey || event.shiftKey) return false;
  return isMacOS ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey);
};

export const isVisibleTerminalFocused = (target?: EventTarget | null): boolean => {
  const activeElement = typeof document !== "undefined" && document.activeElement instanceof Element
    ? document.activeElement
    : null;
  const element = target instanceof Element ? target : activeElement;
  if (!element || isModalTarget(element)) return false;
  const panel = element.closest<HTMLElement>('.mc-terminal-panel[data-terminal-visible="true"]');
  if (!panel || (activeElement !== null && !panel.contains(activeElement))) return false;
  let current: HTMLElement | null = element instanceof HTMLElement ? element : panel;
  while (current) {
    if (current.hasAttribute("hidden") || current.getAttribute("aria-hidden") === "true") return false;
    current = current.parentElement;
  }
  return true;
};

export const bindingMatchesTerminalClear = (
  binding: string,
  isMacOS: boolean = isMacShortcutPlatform(),
): boolean => {
  const chords = shortcutChords(binding);
  if (chords.length !== 1) return false;
  const tokens = chords[0].split("+").map(token => token.trim().toLowerCase()).filter(Boolean);
  if (tokens.length !== 2 || !tokens.includes("k")) return false;
  const modToken = tokens.find(token => token !== "k");
  if (!modToken) return false;
  if (modToken === "mod") return true;
  return isMacOS
    ? (modToken === "cmd" || modToken === "command" || modToken === "meta" || modToken === "super")
    : (modToken === "ctrl" || modToken === "control");
};
