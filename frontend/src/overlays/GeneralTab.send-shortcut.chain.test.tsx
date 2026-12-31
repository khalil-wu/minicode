/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopPreferences, DesktopPreferencesPatch } from "../desktop/runtime";
import { DesktopLanguageProvider } from "../i18n";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import { useDesktopBehaviorPreferences } from "../hooks/useDesktopBehaviorPreferences";
import { allowsShortcutSequences } from "../lib/keyboard-shortcuts";
import { resolveShortcutKeymap } from "../lib/shortcut-keymap";
import { defaultWorkbenchPreferences, dictationPreferencesOf } from "../lib/workbench-preferences";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { useAppStore } from "../stores";
import { GeneralTab } from "./GeneralTab";
import { ShortcutsTab } from "./ShortcutsTab";
import { pushToast } from "./ToastContainer";

vi.mock("../hooks/usePluginsFeature", () => ({
  usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }),
  setPluginsFeatureEnabled: vi.fn(),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

// Settings, the shared preference owner, keymap persistence, the behavior
// mirror and both editors stay real. Only the native API and final submit
// callback are boundaries; no alternate send-preset field is introduced.
const submit = vi.fn();
const bindingStorageKey = "minicode.keyboard.bindings";
const draft = "Keep unsent $skill @file draft";
function bindDesktop() {
  const initial: DesktopPreferences = {
    ...dictationPreferencesOf(defaultWorkbenchPreferences),
    defaultTaskDirectory: "/projects/tasks", taskDirectoryOverride: null,
    defaultPermissionMode: "confirm", showFullAccess: true, showContextWindowUsage: false,
    enabledReasoningEfforts: ["low", "medium", "high"], showBottomPanel: true,
    defaultWorkspaceFullView: false, popoutWindowShortcut: null, popoutWindowProjectlessDefault: false,
    confettiEnabled: false, autoDownloadUpdates: false, defaultTerminalLocation: "bottom",
    macMenuBarEnabled: true, preventSleepWhileRunning: false, composerPlainTextMode: false,
    primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "unassigned",
    localeOverride: "en-US", systemLocale: "en-US", fileOpenTarget: "minicode", fileOpenTargetPerPath: {},
    terminalShell: "system", confirmBeforeClose: "keyboardOnly", turnCompletionNotifications: "never",
    permissionNotifications: false, questionNotifications: false, autoArchiveAfterDays: 0,
    localHistoryCompression: false, notificationSound: "none", urlOpenTarget: "external-browser",
    localUrlOpenTarget: "in-app-browser", showFullUrl: false, annotationScreenshotsMode: "always",
    dockIconPreference: "app-default", useFontSmoothing: true, sendShortcut: "enter", followUpBehavior: "queue",
  };
  let current = initial;
  const listeners = new Set<(value: DesktopPreferences) => void>();
  const get = vi.fn(async () => current);
  const set = vi.fn(async (patch: DesktopPreferencesPatch) => {
    current = { ...current, ...patch } as DesktopPreferences;
    return current;
  });
  window.__MINICODE_RUNTIME__ = { desktop: {
    platformInfo: { isDesktop: true, platform: "linux" },
    preferences: { get, set, onChanged: (listener: (value: DesktopPreferences) => void) => {
      listeners.add(listener); return () => { listeners.delete(listener); };
    }, getTargets: async () => ({ fileOpenTargets: [{ id: "minicode", label: "MiniCode", kind: "editor" }], terminalShellTargets: [] }),
    getStartupStatus: async () => false },
  } } as never;
  return { initial, get, set, listeners };
}
function Harness({ rich = false, showGeneral = true, visible = true, menuOpen = false }: {
  rich?: boolean; showGeneral?: boolean; visible?: boolean; menuOpen?: boolean;
}) {
  useDesktopBehaviorPreferences();
  const value = useAppStore(state => state.draft);
  const document = useAppStore(state => state.richDraft);
  return <>{showGeneral && <GeneralTab />}<PanelVisibilityContext.Provider value={visible}>
    <ComposerTextarea value={value} rich={rich} richDocument={document} ariaLabel="Send-chain input"
      onChange={(value, _selection, document) => useAppStore.getState().setDraft(value, document)}
      onSubmit={submit} menuOpen={menuOpen} />
  </PanelVisibilityContext.Provider></>;
}
const renderChain = (props: Parameters<typeof Harness>[0] = {}) =>
  render(<DesktopLanguageProvider><Harness {...props} /></DesktopLanguageProvider>);
const sendTrigger = () => screen.getByRole("button", { name: /^Send message, current:/ });
const selectPreset = (label: string) => {
  fireEvent.click(sendTrigger());
  fireEvent.click(screen.getByRole("menuitem", { name: label }));
};
const enter = (input: HTMLElement, modifiers: Record<string, unknown> = {}) =>
  fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 13, ...modifiers });

beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  useAppStore.setState({ composerDraftsReady: true, composerPlainTextMode: false, draft, richDraft: undefined,
    sendShortcut: "enter", followUpBehavior: "queue", shortcutKeymap: [], shortcutBindings: resolveShortcutKeymap([]),
    availableModelOptions: [], appMode: "cowork", conversationId: "send-chain-owner",
    settingsOpen: false, commandPaletteOpen: false, quickOpenVisible: false, shortcutsHelpOpen: false });
});
afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); localStorage.clear(); });

it("opens the Send command menu with pointer or keyboard, retains focus on Tab and cancels without writing", async () => {
  const native = bindDesktop();
  renderChain();
  const trigger = await screen.findByRole("button", { name: "Send message, current: Enter" });
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "Send message" });
  await waitFor(() => expect(document.activeElement).toBe(menu));
  expect(menu.style.width).toBe("232px");
  const items = within(menu).getAllByRole("menuitem");
  expect(items.map(item => item.querySelector(".mc-select-check")?.getAttribute("data-visible"))).toEqual(["true", "false", "false"]);
  expect(items.every(item => !item.hasAttribute("aria-selected") && !item.hasAttribute("aria-checked"))).toBe(true);
  fireEvent.mouseMove(items[1]);
  expect(document.activeElement).toBe(items[1]);
  fireEvent.keyDown(items[1], { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
  fireEvent.keyDown(trigger, { key: "ArrowUp" });
  expect(screen.queryByRole("menu", { name: "Send message" })).toBeNull();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const reopened = screen.getAllByRole("menuitem");
  await waitFor(() => expect(document.activeElement).toBe(reopened[0]));
  fireEvent.keyDown(reopened[0], { key: "ArrowDown" });
  expect(document.activeElement).toBe(reopened[1]);
  expect(fireEvent.keyDown(reopened[1], { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(reopened[1]);
  fireEvent.keyDown(reopened[1], { key: "End" });
  fireEvent.keyDown(reopened[2], { key: "ArrowDown" });
  expect(document.activeElement).toBe(reopened[2]);
  fireEvent.keyDown(reopened[2], { key: "Home" });
  fireEvent.keyDown(reopened[0], { key: "ArrowUp" });
  expect(document.activeElement).toBe(reopened[0]);
  fireEvent.keyDown(reopened[0], { key: "Escape" });
  expect(screen.queryByRole("menu", { name: "Send message" })).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe(draft);
});

it("resets an explicitly disabled Send on the same preset through the saved keymap owner without writing the preset or replacing the draft", async () => {
  const native = bindDesktop();
  useAppStore.getState().updateShortcutBinding("commandPalette", { type: "set", accelerator: "Mod+Alt+Q" });
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "clear" });
  renderChain();
  await screen.findByRole("button", { name: "Send message, current: Off" });
  expect(screen.getByText(/Enter shortcuts are off in MiniCode and dot chats/)).toBeTruthy();
  fireEvent.click(sendTrigger());
  expect(screen.getAllByRole("menuitem").every(item => !item.querySelector('[data-visible="true"]'))).toBe(true);
  fireEvent.click(screen.getByRole("menuitem", { name: "Enter" }));
  await waitFor(() => expect(sendTrigger().textContent).toBe("Enter"));
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().shortcutKeymap).toEqual([
    { command: "commandPalette", key: "Mod+Alt+Q" },
    { command: "commandPalette", key: "Mod+Shift+P" },
  ]);
  expect(JSON.parse(localStorage.getItem(bindingStorageKey)!)).toEqual(useAppStore.getState().shortcutKeymap);
  expect(useAppStore.getState().draft).toBe(draft);
});

it("waits for the real preset write before resetting disabled Send and prevents duplicate dispatch while saving", async () => {
  const native = bindDesktop();
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "clear" });
  const order: string[] = [];
  let resolve!: (value: DesktopPreferences) => void;
  native.set.mockImplementationOnce(() => { order.push("preset"); return new Promise(done => { resolve = done; }); });
  const stop = useAppStore.subscribe((state, previous) => {
    if (state.shortcutKeymap !== previous.shortcutKeymap) order.push("bindings");
  });
  renderChain();
  await screen.findByRole("button", { name: "Send message, current: Off" });
  selectPreset("Ctrl + Enter always");
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ sendShortcut: "mod-enter" });
  expect(sendTrigger()).toHaveProperty("disabled", true);
  fireEvent.click(sendTrigger());
  expect(screen.queryByRole("menu", { name: "Send message" })).toBeNull();
  expect(useAppStore.getState().shortcutKeymap).toEqual([{ command: "composerSubmit", key: null, explicit: true }]);
  await act(async () => resolve({ ...native.initial, sendShortcut: "mod-enter" }));
  expect(order).toEqual(["preset", "bindings"]);
  expect(sendTrigger()).toHaveProperty("disabled", false);
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "mod-enter", shortcutKeymap: [], draft });
  expect(native.set).toHaveBeenCalledOnce();
  stop();
});

it("preserves disabled and unrelated bindings on native failure, shows the source error and supports retry", async () => {
  const native = bindDesktop();
  useAppStore.getState().updateShortcutBinding("commandPalette", { type: "set", accelerator: "Mod+Alt+Q" });
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "clear" });
  const saved = useAppStore.getState().shortcutKeymap;
  native.set.mockRejectedValueOnce(new Error("private transport details"));
  renderChain();
  await screen.findByRole("button", { name: "Send message, current: Off" });
  selectPreset("Ctrl + Enter always");
  await waitFor(() => expect(pushToast).toHaveBeenCalledExactlyOnceWith("Could not save send shortcut", "error"));
  expect(sendTrigger()).toHaveProperty("disabled", false);
  expect(useAppStore.getState().shortcutKeymap).toBe(saved);
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "enter", draft });
  selectPreset("Ctrl + Enter always");
  await waitFor(() => expect(sendTrigger().textContent).toBe("Ctrl + Enter always"));
  expect(native.set).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().shortcutKeymap).toEqual([
    { command: "commandPalette", key: "Mod+Alt+Q" },
    { command: "commandPalette", key: "Mod+Shift+P" },
  ]);
});

it("retains the committed preset and old binding when reset storage fails, then retries only the reset", async () => {
  const native = bindDesktop();
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "clear" });
  const saved = useAppStore.getState().shortcutKeymap;
  const originalSet = Storage.prototype.setItem;
  const persist = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (key, value) {
    if (key === bindingStorageKey) throw new Error("binding store unavailable");
    originalSet.call(this, key, value);
  });
  renderChain();
  await screen.findByRole("button", { name: "Send message, current: Off" });
  selectPreset("Ctrl + Enter always");
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Could not save send shortcut", "error"));
  expect(useAppStore.getState().shortcutKeymap).toBe(saved);
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "mod-enter", draft });
  expect(native.set).toHaveBeenCalledOnce();
  persist.mockRestore();
  selectPreset("Ctrl + Enter always");
  await waitFor(() => expect(sendTrigger().textContent).toBe("Ctrl + Enter always"));
  expect(native.set).toHaveBeenCalledOnce();
  expect(useAppStore.getState().shortcutKeymap).toEqual([]);
  expect(JSON.parse(localStorage.getItem(bindingStorageKey)!)).toEqual([]);
});

it.each([false, true])("keeps Shift+Enter customization when a preset changes and consumes it in the actual rich=%s input", async rich => {
  const native = bindDesktop();
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "set", accelerator: "Shift+Enter" });
  const saved = useAppStore.getState().shortcutKeymap;
  renderChain({ rich });
  await screen.findByRole("button", { name: "Send message, current: Enter" });
  expect(screen.getByText("Shift+Enter sends and Enter inserts a new line")).toBeTruthy();
  selectPreset("Ctrl + Enter always");
  await waitFor(() => expect(useAppStore.getState().sendShortcut).toBe("mod-enter"));
  expect(native.set).toHaveBeenCalledOnce();
  expect(useAppStore.getState().shortcutKeymap).toBe(saved);
  const input = screen.getByRole("textbox", { name: "Send-chain input" });
  input.focus(); enter(input);
  expect(submit).not.toHaveBeenCalled();
  if (rich) expect(useAppStore.getState().draft).toContain("\n");
  enter(input, { shiftKey: true });
  expect(submit).toHaveBeenCalledOnce();
});

it.each([false, true])("adds a non-Enter custom Send while preserving the preset fallback and canonical Enter behavior in rich=%s", async rich => {
  bindDesktop();
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "set", accelerator: "Mod+Alt+S" });
  renderChain({ rich });
  await screen.findByRole("button", { name: "Send message, current: Enter" });
  const input = screen.getByRole("textbox", { name: "Send-chain input" });
  fireEvent.keyDown(input, { key: "s", code: "KeyS", ctrlKey: true, altKey: true });
  enter(input);
  expect(submit).toHaveBeenCalledTimes(2);
  selectPreset("Ctrl + Enter always");
  await waitFor(() => expect(useAppStore.getState().sendShortcut).toBe("mod-enter"));
  act(() => { useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "set", accelerator: "Enter" }); });
  enter(input);
  expect(submit).toHaveBeenCalledTimes(2);
  enter(input, { ctrlKey: true });
  expect(submit).toHaveBeenCalledTimes(3);
});

it.each(["cowork", "code", "chat"] as const)("keeps coding preset semantics for explicit null in the shared %s task shell", async appMode => {
  bindDesktop();
  useAppStore.setState({ appMode });
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "clear" });
  renderChain();
  await screen.findByRole("button", { name: "Send message, current: Off" });
  enter(screen.getByRole("textbox", { name: "Send-chain input" }));
  expect(submit).toHaveBeenCalledOnce();
  expect(useAppStore.getState().draft).toBe(draft);
});

it.each([false, true])("does not send custom shortcuts during IME, repeat, suggestion capture or inactive rich=%s input", async rich => {
  bindDesktop();
  useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "set", accelerator: "Mod+Alt+S" });
  const view = renderChain({ rich });
  await screen.findByRole("button", { name: "Send message, current: Enter" });
  const input = screen.getByRole("textbox", { name: "Send-chain input" });
  const key = { key: "s", code: "KeyS", ctrlKey: true, altKey: true };
  fireEvent.compositionStart(input); fireEvent.keyDown(input, key); fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { ...key, repeat: true });
  fireEvent.keyDown(input, { ...key, isComposing: true, keyCode: 229 });
  view.rerender(<DesktopLanguageProvider><Harness rich={rich} menuOpen /></DesktopLanguageProvider>);
  fireEvent.keyDown(input, key);
  view.rerender(<DesktopLanguageProvider><Harness rich={rich} visible={false} /></DesktopLanguageProvider>);
  fireEvent.keyDown(input, key);
  expect(submit).not.toHaveBeenCalled();
  view.rerender(<DesktopLanguageProvider><Harness rich={rich} /></DesktopLanguageProvider>);
  fireEvent.keyDown(input, key);
  expect(submit).toHaveBeenCalledOnce();
  expect(useAppStore.getState().draft).toBe(draft);
});

function renderSendPages() {
  const view = render(<DesktopLanguageProvider><Harness /><ShortcutsTab /></DesktopLanguageProvider>);
  const general = within(view.container.querySelector<HTMLElement>(".settings-general-groups")!);
  const shortcuts = within(view.container.querySelector<HTMLElement>(".settings-shortcuts")!);
  const row = view.container.querySelector<HTMLElement>('[data-shortcut-id="composerSubmit"]')!;
  expect(row).toBeTruthy();
  return { general, shortcuts, custom: within(row) };
}

it("resets the last custom Send shortcut to the saved preset in General, Shortcuts and the input", async () => {
  const native = bindDesktop();
  const { general, shortcuts, custom } = renderSendPages();
  await general.findByRole("button", { name: "Send message, current: Enter" });
  expect(shortcuts.getByRole("button", { name: "Send message, current: Enter" })).toBeTruthy();
  expect(allowsShortcutSequences("composerSubmit")).toBe(false);
  fireEvent.click(custom.getByRole("button", { name: "Set shortcut for Send message (custom)" }));
  const capture = custom.getByRole("textbox", { name: "Shortcut capture for Send message (custom)" });
  enter(capture);
  expect(custom.getByRole("alert").textContent).toBe("Choose Enter in the menu to change how it sends.");
  expect(document.activeElement).toBe(capture);
  expect(localStorage.getItem(bindingStorageKey)).toBeNull();
  enter(capture, { shiftKey: true });
  await waitFor(() => expect(useAppStore.getState().shortcutBindings.composerSubmit).toEqual(["Shift+Enter"]));
  expect(custom.queryByRole("alert")).toBeNull();
  expect(JSON.parse(localStorage.getItem(bindingStorageKey)!)).toEqual([{ command: "composerSubmit", key: "Shift+Enter" }]);
  enter(screen.getByRole("textbox", { name: "Send-chain input" }), { shiftKey: true });
  expect(submit).toHaveBeenCalledOnce();
  fireEvent.click(shortcuts.getByRole("button", { name: "Send message, current: Enter" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Ctrl + Enter always" }));
  await general.findByRole("button", { name: "Send message, current: Ctrl + Enter always" });
  expect(shortcuts.getByText("Shift+Enter sends and Enter inserts a new line")).toBeTruthy();
  fireEvent.click(custom.getByRole("button", { name: "Clear shortcut for Send message (custom)" }));
  expect(useAppStore.getState().shortcutKeymap).toEqual([]);
  expect(JSON.parse(localStorage.getItem(bindingStorageKey)!)).toEqual([]);
  expect(custom.getByText("Unassigned")).toBeTruthy();
  expect(general.getByRole("button", { name: "Send message, current: Ctrl + Enter always" })).toBeTruthy();
  expect(shortcuts.getByRole("button", { name: "Send message, current: Ctrl + Enter always" })).toBeTruthy();
  const input = screen.getByRole("textbox", { name: "Send-chain input" });
  enter(input);
  expect(submit).toHaveBeenCalledOnce();
  enter(input, { ctrlKey: true });
  expect(submit).toHaveBeenCalledTimes(2);
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ sendShortcut: "mod-enter" });
  expect(useAppStore.getState().draft).toBe(draft);
});

it("shows Off independently for explicit clear and restores both pages when reselecting the same preset", async () => {
  const native = bindDesktop();
  const { general, shortcuts } = renderSendPages();
  await general.findByRole("button", { name: "Send message, current: Enter" });
  act(() => { useAppStore.getState().updateShortcutBinding("composerSubmit", { type: "clear" }); });
  await general.findByRole("button", { name: "Send message, current: Off" });
  expect(shortcuts.getByRole("button", { name: "Send message, current: Off" })).toBeTruthy();
  expect(useAppStore.getState().shortcutKeymap).toEqual([{ command: "composerSubmit", key: null, explicit: true }]);
  fireEvent.click(general.getByRole("button", { name: "Send message, current: Off" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "Send message" })).getByRole("menuitem", { name: "Enter" }));
  await general.findByRole("button", { name: "Send message, current: Enter" });
  expect(shortcuts.getByRole("button", { name: "Send message, current: Enter" })).toBeTruthy();
  expect(useAppStore.getState().shortcutKeymap).toEqual([]);
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe(draft);
});

it("adopts peer Send keymap changes through the existing storage subscriber without changing the task draft", async () => {
  bindDesktop();
  renderChain();
  await screen.findByRole("button", { name: "Send message, current: Enter" });
  const input = screen.getByRole("textbox", { name: "Send-chain input" });
  const peer = (keymap: unknown) => {
    localStorage.setItem(bindingStorageKey, JSON.stringify(keymap));
    act(() => window.dispatchEvent(new StorageEvent("storage", { storageArea: localStorage, key: bindingStorageKey })));
  };
  peer([{ command: "composerSubmit", key: "Shift+Enter" }]);
  expect(useAppStore.getState().shortcutBindings.composerSubmit).toEqual(["Shift+Enter"]);
  expect(screen.getByText("Shift+Enter sends and Enter inserts a new line")).toBeTruthy();
  enter(input);
  expect(submit).not.toHaveBeenCalled();
  enter(input, { shiftKey: true });
  expect(submit).toHaveBeenCalledOnce();
  peer([{ command: "composerSubmit", key: null, explicit: true }]);
  expect(sendTrigger().textContent).toBe("Off");
  enter(input);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().draft).toBe(draft);
});
