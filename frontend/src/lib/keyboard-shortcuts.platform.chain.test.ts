// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  getDefaultShortcutBindings,
  findShortcutConflict,
  findShortcutConflicts,
  formatShortcut,
  formatShortcutForDisplay,
  canShortcutsCoexist,
  hasNumberShortcutConflicts,
  matchesShortcut,
  nativeMenuBindings,
  nativeShortcutAction,
  shortcutFromEvent,
  toElectronAccelerator,
} from "./keyboard-shortcuts";
import { initialShortcutBindings, LS } from "../stores/shared-helpers";
import { editorHistoryShortcuts } from "../panels/editor-navigation";
import { resolveShortcutKeymap, type ShortcutKeymap } from "./shortcut-keymap";

const platform = (value: string) => vi.spyOn(navigator, "platform", "get").mockReturnValue(value);
const fileKey = (modifiers: KeyboardEventInit) => new KeyboardEvent("keydown", {
  key: "p", code: "KeyP", ...modifiers,
});

afterEach(() => {
  localStorage.removeItem(LS.shortcutBindings);
  vi.restoreAllMocks();
});

describe("platform modifiers and the native shortcut contract", () => {
  it.each(["MacIntel", "Win32", "Linux x86_64"])("matches the platform tab aliases and preserves explicit overrides on %s", value => {
    platform(value);
    const bindings = getDefaultShortcutBindings();
    const menu = nativeMenuBindings(bindings);
    const mac = value === "MacIntel";
    expect(menu.previousTab).toEqual(["CommandOrControl+Shift+[", ...(mac ? [] : ["Ctrl+PageUp"]), "Ctrl+Shift+Tab"]);
    expect(menu.nextTab).toEqual(["CommandOrControl+Shift+]", ...(mac ? [] : ["Ctrl+PageDown"]), "Ctrl+Tab"]);
    const custom = resolveShortcutKeymap([
      { command: "modelMenu", key: "Ctrl+Tab" },
      { command: "previousTab", key: "Alt+F8" },
    ]);
    expect(custom.previousTab).toEqual(["Alt+F8"]);
    expect(custom.nextTab).not.toContain("Ctrl+Tab");
    for (const [shiftKey, action, page] of [[true, "previousTab", "PageUp"], [false, "nextTab", "PageDown"]] as const) {
      const tab = new KeyboardEvent("keydown", { key: "Tab", code: "Tab", ctrlKey: true, shiftKey });
      expect(nativeShortcutAction(tab, bindings, false)).toBe(action);
      expect(nativeShortcutAction(tab, custom, false)).toBeUndefined();
      const other = new KeyboardEvent("keydown", { key: "Tab", code: "Tab", metaKey: true, shiftKey });
      expect(matchesShortcut(other, bindings[action])).toBe(false);
      const pageKey = new KeyboardEvent("keydown", { key: page, code: page, ctrlKey: true });
      expect(matchesShortcut(pageKey, bindings[action])).toBe(!mac);
    }
    expect(resolveShortcutKeymap([{ command: "nextTab", key: null }]).nextTab).toEqual([]);
  });

  it.each(["MacIntel", "Win32", "Linux x86_64"])("uses the platform modifier for both history commands on %s", value => {
    platform(value);
    for (const [key, code, action] of [["[", "BracketLeft", "navigateBack"], ["]", "BracketRight", "navigateForward"]]) {
      const command = (metaKey: boolean) => nativeShortcutAction(new KeyboardEvent("keydown", {
        key, code, metaKey, ctrlKey: !metaKey,
      }), DEFAULT_SHORTCUT_BINDINGS, false);
      expect(command(value === "MacIntel")).toBe(action);
      expect(command(value !== "MacIntel")).toBeUndefined();
    }
  });

  it.each(["MacIntel", "Win32", "Linux x86_64"])("maps the file history accelerators independently of browser history on %s", value => {
    platform(value);
    const bindings = getDefaultShortcutBindings();
    expect(bindings.editorNavigateBack).toEqual([value === "MacIntel" ? "Ctrl+Minus" : "Ctrl+Alt+Minus"]);
    expect(bindings.editorNavigateForward).toEqual(["Ctrl+Shift+Minus"]);
    expect(nativeMenuBindings(bindings)).toMatchObject({
      editorNavigateBack: [value === "MacIntel" ? "Ctrl+-" : "Ctrl+Alt+-"], editorNavigateForward: ["Ctrl+Shift+-"],
    });
    expect(matchesShortcut(new KeyboardEvent("keydown", { key: "-", code: "Minus", ctrlKey: true, altKey: value !== "MacIntel" }), bindings.editorNavigateBack)).toBe(true);
    expect(matchesShortcut(new KeyboardEvent("keydown", { key: "_", code: "Minus", ctrlKey: true, shiftKey: true }), bindings.editorNavigateForward)).toBe(true);
  });

  it.each([false, true])("keeps saved owners when a new file navigation default conflicts, legacy = %s", legacy => {
    const key = "Ctrl+Shift+Minus";
    localStorage.setItem(LS.shortcutBindings, JSON.stringify(legacy ? { modelMenu: [key] } : [{ command: "modelMenu", key }]));
    expect(initialShortcutBindings()).toMatchObject({ modelMenu: [key], editorNavigateForward: [] });
  });

  it("releases Windows editor Alt+Arrow aliases to custom commands and explicit clears", () => {
    platform("Win32");
    const keys = (keymap: ShortcutKeymap) => editorHistoryShortcuts("Win32", resolveShortcutKeymap(keymap), keymap);
    expect(keys([])).toMatchObject({ back: ["Alt+ArrowLeft", "Ctrl+Alt+Minus"], forward: ["Alt+ArrowRight", "Ctrl+Shift+Minus"] });
    expect(keys([{ command: "editorNavigateBack", key: null, explicit: true }]).back).toEqual([]);
    expect(keys([{ command: "editorNavigateBack", key: "Alt+ArrowLeft" }]).back).toEqual(["Alt+ArrowLeft"]);
    expect(keys([{ command: "editorNavigateBack", key: "F8" }]).back).toEqual(["F8"]);
    expect(keys([{ command: "modelMenu", key: "Alt+ArrowRight F8" }]).forward).toEqual(["Ctrl+Shift+Minus"]);
  });

  it.each(["MacIntel", "Win32", "Linux x86_64"])("yields the implicit background shortcut to a saved CmdOrCtrl+Enter owner on %s", value => {
    platform(value);
    const key = value === "MacIntel" ? "Command+Enter" : "Ctrl+Enter";
    expect(resolveShortcutKeymap([]).composerSubmitInBackground).toEqual(["Mod+Enter"]);
    expect(resolveShortcutKeymap([{ command: "modelMenu", key }]).composerSubmitInBackground).toEqual([]);
    expect(resolveShortcutKeymap([{ command: "composerSubmit", key }]).composerSubmitInBackground).toEqual([]);
    expect(resolveShortcutKeymap([{ command: "modelMenu", key: key + " B" }]).composerSubmitInBackground).toEqual([]);
    expect(resolveShortcutKeymap([{ command: "composerSubmitInBackground", key: null }]).composerSubmitInBackground).toEqual([]);
  });

  it("reserves the macOS file command for Command and preserves Control for list navigation", () => {
    platform("MacIntel");
    expect(nativeShortcutAction(fileKey({ metaKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBe("globalSearch");
    expect(nativeShortcutAction(fileKey({ ctrlKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBeUndefined();
    expect(nativeShortcutAction(fileKey({ ctrlKey: true, metaKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBeUndefined();
    expect(matchesShortcut(fileKey({ metaKey: true, altKey: true }), "Mod+P")).toBe(false);
  });

  it.each(["Win32", "Linux x86_64"])("reserves the %s file command for Control", value => {
    platform(value);
    expect(nativeShortcutAction(fileKey({ ctrlKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBe("globalSearch");
    expect(nativeShortcutAction(fileKey({ metaKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBeUndefined();
    expect(nativeShortcutAction(fileKey({ ctrlKey: true, metaKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBeUndefined();
  });

  it("requires the explicit shifted binding and the macOS Command modifier", () => {
    platform("MacIntel");
    const shifted = fileKey({ metaKey: true, shiftKey: true });
    expect(matchesShortcut(shifted, "Mod+Shift+P")).toBe(true);
    expect(matchesShortcut(fileKey({ ctrlKey: true, shiftKey: true }), "Mod+Shift+P")).toBe(false);
    expect(matchesShortcut(fileKey({ ctrlKey: true, metaKey: true, shiftKey: true }), "Mod+Shift+P")).toBe(false);
    expect(matchesShortcut(shifted, "Mod+P")).toBe(false);
    // CmdOrCtrl+Shift+P is the secondary Command Palette chord; assigning it to another
    // command releases that alias through the real keymap resolver.
    const resolved = resolveShortcutKeymap([{ command: "previousConversation", key: "Mod+Shift+P" }]);
    expect(resolved.commandPalette).toEqual(["Mod+K"]);
    expect(nativeShortcutAction(shifted, resolved, false)).toBe("previousConversation");
  });

  it.each([
    ["MacIntel", "Mod+Shift+G"], ["Win32", "Shift+F3"], ["Linux x86_64", "Shift+F3"],
  ])("protects the native fixed Find Previous first chord on %s", (value, binding) => {
    platform(value);
    expect(findShortcutConflicts(DEFAULT_SHORTCUT_BINDINGS, "modelMenu", `${binding} A`)).toMatchObject([
      { definition: { id: "findPrevious" }, binding, reassignable: false },
    ]);
  });

  it("records macOS Control separately and exports both real modifiers in a saved combination", () => {
    platform("MacIntel");
    const control = shortcutFromEvent(fileKey({ ctrlKey: true }));
    expect(control).toBe("Ctrl+P");
    expect(toElectronAccelerator(control!)).toBe("Ctrl+P");
    expect(formatShortcut(control!)).toBe("⌃ + P");
    const both = shortcutFromEvent(fileKey({ ctrlKey: true, metaKey: true }));
    expect(both).toBe("Ctrl+Mod+P");
    const saved = { ...DEFAULT_SHORTCUT_BINDINGS, globalSearch: [both!] };
    expect(nativeMenuBindings(saved).globalSearch).toEqual(["Ctrl+CommandOrControl+P"]);
    expect(nativeShortcutAction(fileKey({ ctrlKey: true, metaKey: true }), saved, false)).toBe("globalSearch");
    expect(nativeShortcutAction(fileKey({ metaKey: true }), saved, false)).toBeUndefined();
    expect(matchesShortcut(fileKey({ ctrlKey: true, metaKey: true }), "Mod+Ctrl+P")).toBe(true);
  });

  it("records the nonprimary Meta key explicitly outside macOS", () => {
    platform("Win32");
    const chord = shortcutFromEvent(fileKey({ metaKey: true }));
    expect(chord).toBe("Command+P");
    expect(toElectronAccelerator(chord!)).toBe("Command+P");
    expect(formatShortcut(chord!)).toBe("Win + P");
    expect(matchesShortcut(fileKey({ metaKey: true }), chord!)).toBe(true);
    expect(matchesShortcut(fileKey({ ctrlKey: true }), chord!)).toBe(false);
  });

  it.each(["MacIntel", "Win32"])("opens the default terminal with actual Control on %s", value => {
    platform(value);
    const terminalKey = (modifiers: KeyboardEventInit) => new KeyboardEvent("keydown", {
      key: "`", code: "Backquote", ...modifiers,
    });
    expect(DEFAULT_SHORTCUT_BINDINGS.terminal).toEqual(["Ctrl+Backquote"]);
    expect(nativeMenuBindings(DEFAULT_SHORTCUT_BINDINGS).terminal).toEqual(["Ctrl+`"]);
    expect(nativeShortcutAction(terminalKey({ ctrlKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBe("terminal");
    expect(nativeShortcutAction(terminalKey({ metaKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBeUndefined();
  });

  it("detects an equivalent Control/Mod terminal conflict outside macOS", () => {
    platform("Win32");
    expect(findShortcutConflict(DEFAULT_SHORTCUT_BINDINGS, "modelMenu", "Mod+Backquote")?.id).toBe("terminal");
  });

  it.each([
    ["Win32", []],
    ["MacIntel", ["Ctrl+Backquote"]],
  ] as const)("preserves a saved Mod terminal chord and resolves defaults using the real %s key", (value, terminal) => {
    platform(value);
    localStorage.setItem(LS.shortcutBindings, JSON.stringify({ modelMenu: ["Mod+Backquote"] }));
    const saved = initialShortcutBindings();
    expect(saved.modelMenu).toEqual(["Mod+Backquote"]);
    expect(saved.terminal).toEqual(terminal);
    expect(nativeMenuBindings(saved).modelMenu).toEqual(["CommandOrControl+`"]);
  });

  it("retains an explicitly saved macOS Command terminal binding", () => {
    platform("MacIntel");
    localStorage.setItem(LS.shortcutBindings, JSON.stringify({ terminal: ["Mod+Backquote"] }));
    const saved = initialShortcutBindings();
    expect(saved.terminal).toEqual(["Mod+Backquote"]);
    expect(nativeShortcutAction(new KeyboardEvent("keydown", { key: "`", code: "Backquote", metaKey: true }), saved, false)).toBe("terminal");
    expect(nativeShortcutAction(new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true }), saved, false)).toBeUndefined();
  });

  it("formats settings keycaps with native macOS ordering and keeps the dispatch formatter unchanged", () => {
    platform("MacIntel");
    expect(formatShortcutForDisplay("Mod+Shift+Alt+Ctrl+Digit2")).toBe("⌃⌥⇧⌘2");
    expect(formatShortcutForDisplay("Mod+Enter")).toBe("⌘⏎");
    expect(formatShortcutForDisplay("Mod+Shift+Slash")).toBe("⌘?");
    expect(formatShortcutForDisplay(["Mod+Enter", "Mod+Shift+Digit2"])).toBe("⌘⏎ / ⇧⌘2");
    expect(formatShortcut("Ctrl+P")).toBe("⌃ + P");
  });

  it.each(["Win32", "Linux x86_64"])("formats settings keycaps without spaces on %s", value => {
    platform(value);
    expect(formatShortcutForDisplay("Mod+Shift+Enter")).toBe("Ctrl+Shift+⏎");
    expect(formatShortcutForDisplay("Alt+Digit2")).toBe("Alt+2");
  });

  it.each([
    { platform: "MacIntel", binding: "Ctrl+Digit2", conflict: true },
    { platform: "MacIntel", binding: "Ctrl+2", conflict: true },
    { platform: "MacIntel", binding: "Mod+Digit2", conflict: true },
    { platform: "MacIntel", binding: "Alt+Digit2", conflict: false },
    { platform: "MacIntel", binding: "Ctrl+Alt+Digit2", conflict: false },
    { platform: "Win32", binding: "Ctrl+Digit2", conflict: true },
    { platform: "Win32", binding: "Alt+Digit2", conflict: true },
    { platform: "Win32", binding: "Command+Digit2", conflict: false },
  ])("reports only actual numbered routing conflicts for $binding on $platform", ({ platform: value, binding, conflict }) => {
    platform(value);
    const bindings = { ...DEFAULT_SHORTCUT_BINDINGS, commandPalette: [binding] };
    expect(hasNumberShortcutConflicts(bindings, "tabs", false)).toBe(conflict);
    expect(hasNumberShortcutConflicts(bindings, "sidebar", false)).toBe(conflict);
  });

  it("ignores default and inactive code bindings when reporting numbered shortcut conflicts", () => {
    platform("MacIntel");
    expect(hasNumberShortcutConflicts(DEFAULT_SHORTCUT_BINDINGS, "tabs", true)).toBe(false);
    const bindings = { ...DEFAULT_SHORTCUT_BINDINGS, clearComposer: ["Ctrl+Digit2"] };
    expect(hasNumberShortcutConflicts(bindings, "tabs", false)).toBe(false);
    expect(hasNumberShortcutConflicts(bindings, "tabs", true)).toBe(true);
  });

  it("A11Y-01: defaults browserBack/browserForward to Mod+ArrowLeft/Right on macOS and Alt+ArrowLeft/Right on Win/Linux", () => {
    platform("MacIntel");
    expect(getDefaultShortcutBindings().browserBack).toEqual(["Mod+ArrowLeft"]);
    expect(getDefaultShortcutBindings().browserForward).toEqual(["Mod+ArrowRight"]);
    platform("Win32");
    expect(getDefaultShortcutBindings().browserBack).toEqual(["Alt+ArrowLeft"]);
    expect(getDefaultShortcutBindings().browserForward).toEqual(["Alt+ArrowRight"]);
    platform("Linux x86_64");
    expect(getDefaultShortcutBindings().browserBack).toEqual(["Alt+ArrowLeft"]);
    expect(getDefaultShortcutBindings().browserForward).toEqual(["Alt+ArrowRight"]);
  });

  it.each(["MacIntel", "Win32", "Linux x86_64"])("aligns the Codex 49173 platform default bindings on %s", value => {
    platform(value);
    const bindings = getDefaultShortcutBindings();
    const mac = value === "MacIntel";
    expect(bindings.commandPalette).toEqual(["Mod+K", "Mod+Shift+P"]);
    expect(bindings.copyConversationPath).toEqual([]);
    expect(bindings.copyWorkingDirectory).toEqual(mac ? ["Mod+Shift+C", "Mod+Alt+Shift+C"] : ["Mod+Shift+C"]);
    expect(bindings.composerStartVoiceMode).toEqual(mac ? ["Ctrl+Shift+V"] : []);
    expect(bindings.composerToggleDictation).toEqual(mac ? ["Mod+Shift+D", "Ctrl+Shift+D"] : ["Mod+Shift+D"]);
    expect(bindings.openModelPicker).toEqual(["Ctrl+Shift+M"]);
    expect(bindings.openRecentModels).toEqual([mac ? "Ctrl+Mod+M" : "Alt+M"]);
    expect(bindings.openProjectPicker).toEqual(["Mod+Alt+Shift+O"]);
    expect(bindings.openEnvironmentPicker).toEqual(["Mod+Alt+Shift+E"]);
    expect(bindings.openReviewTab).toEqual(["Ctrl+Shift+G"]);
    expect(bindings.toggleDiff).toEqual([]);
    expect(bindings.toggleChatFocus).toEqual(mac ? ["Ctrl+Slash"] : []);
    expect(bindings.focusMainChat).toEqual(mac ? [] : ["Alt+L"]);
    expect(bindings.fullScreen).toEqual([mac ? "Ctrl+Mod+F" : "F11"]);
    expect(nativeMenuBindings(bindings).fullScreen).toEqual([mac ? "Ctrl+CommandOrControl+F" : "F11"]);
    expect(matchesShortcut(new KeyboardEvent("keydown", { key: "G", code: "KeyG", ctrlKey: true, shiftKey: true }), bindings.openReviewTab)).toBe(true);
    expect(matchesShortcut(new KeyboardEvent("keydown", { key: "P", code: "KeyP", shiftKey: true, ...(mac ? { metaKey: true } : { ctrlKey: true }) }), bindings.commandPalette)).toBe(true);
    expect(matchesShortcut(new KeyboardEvent("keydown", { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true }), bindings.openModelPicker)).toBe(true);
    expect(matchesShortcut(new KeyboardEvent("keydown", { key: "E", code: "KeyE", altKey: true, shiftKey: true, ...(mac ? { metaKey: true } : { ctrlKey: true }) }), bindings.openEnvironmentPicker)).toBe(true);
  });

  it.each(["MacIntel", "Win32", "Linux x86_64"])("F150: exposes the remaining Codex command catalog defaults on %s", value => {
    platform(value);
    const bindings = getDefaultShortcutBindings();
    expect(bindings["approval.approve"]).toEqual(["Enter"]);
    expect(bindings["approval.decline"]).toEqual(["Escape"]);
    expect(bindings["file.goToDefinition"]).toEqual(["F12"]);
    expect(bindings["file.findReferences"]).toEqual(["Shift+F12"]);
    expect(bindings.closeWindow).toEqual(["Mod+W"]);
    expect(bindings.keyboardShortcuts).toEqual([]);
    expect(bindings["composer.queue"]).toEqual([]);
    expect(bindings["composer.steer"]).toEqual([]);
    expect(bindings.copyConversationMarkdown).toEqual([]);
    expect(canShortcutsCoexist("closeTab", "closeWindow")).toBe(true);
    expect(canShortcutsCoexist("file.goToDefinition", "navigateForward")).toBe(true);
    expect(findShortcutConflicts(bindings, "closeWindow", "Mod+W").filter(conflict => conflict.definition.id !== "closeWindow")).toEqual([]);
    expect(findShortcutConflicts(bindings, "approval.approve", "Enter").filter(conflict => conflict.definition.id !== "approval.approve")).toEqual([]);
  });
});
