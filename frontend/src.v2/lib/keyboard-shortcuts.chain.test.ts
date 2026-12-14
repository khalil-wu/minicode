// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SHORTCUT_BINDINGS, SHORTCUT_COEXISTENCE_GROUPS, SHORTCUT_DEFINITIONS, allowsShortcutSequences, canShortcutsCoexist, findShortcutConflict, findShortcutConflicts, formatShortcut, formatShortcutForDisplay, isCodeShortcut, matchesShortcut, nativeMenuAccelerators, nativeMenuBindings, nativeShortcutAction, shortcutFromEvent, shortcutsEqual, toElectronAccelerator } from "./keyboard-shortcuts";
import { initialShortcutBindings, initialShortcutKeymap, LS } from "../stores/shared-helpers";
import { resolveShortcutKeymap, shortcutKeymapActions, updateShortcutKeymap } from "./shortcut-keymap";
import { useAppStore } from "../stores";

afterEach(() => localStorage.removeItem(LS.shortcutBindings));

describe("Source shortcut settings and native accelerator contract", () => {
  it("restores the default Forward chord only when no saved user binding owns it", () => {
    expect(nativeMenuAccelerators(initialShortcutBindings())).toMatchObject({
      navigateBack: "CommandOrControl+[", navigateForward: "CommandOrControl+]",
    });
    for (const saved of [{ modelMenu: ["Mod+BracketRight"] }, [{ command: "modelMenu", key: "Mod+BracketRight" }]]) {
      localStorage.setItem(LS.shortcutBindings, JSON.stringify(saved));
      expect(initialShortcutBindings()).toMatchObject({ modelMenu: ["Mod+BracketRight"], navigateForward: [] });
      const reset = updateShortcutKeymap(initialShortcutKeymap(), "modelMenu", { type: "reset" });
      expect(resolveShortcutKeymap(reset).navigateForward).toEqual(["Mod+BracketRight"]);
    }
    localStorage.setItem(LS.shortcutBindings, JSON.stringify([{ command: "navigateForward", key: null }]));
    expect(nativeMenuAccelerators(initialShortcutBindings()).navigateForward).toBeNull();
  });

  it("reserves the Source browser and folder keys without clearing or rerouting the user's draft", () => {
    expect(DEFAULT_SHORTCUT_BINDINGS).toMatchObject({ browserAddress: ["Mod+L"], browserReload: ["Mod+R"], openFolder: ["Mod+O"],
      terminal: ["Ctrl+Backquote"], leftSidebar: ["Mod+Shift+S", "Mod+B"], promptHistory: [], clearComposer: [], processDetail: [] });
    expect(isCodeShortcut("clearComposer")).toBe(true);
    expect(isCodeShortcut("saveAllFiles")).toBe(true);
    expect(isCodeShortcut("browserReload")).toBe(false);
  });

  it("registers the six Source chat commands in every mode and routes their real native consumers", () => {
    expect(DEFAULT_SHORTCUT_BINDINGS).toMatchObject({ renameThread: ["Mod+Alt+R"], toggleThreadPin: ["Mod+Alt+P"],
      archiveThread: ["Mod+Shift+A"], copyDeeplink: ["Mod+Alt+L"], copyWorkingDirectory: ["Mod+Shift+C"], openSideChat: ["Mod+Alt+S"] });
    for (const action of ["renameThread", "toggleThreadPin", "archiveThread", "copyDeeplink", "copyWorkingDirectory", "openSideChat"] as const) {
      expect(isCodeShortcut(action)).toBe(false);
    }
    expect(nativeShortcutAction(new KeyboardEvent("keydown", { code: "KeyR", key: "r", ctrlKey: true, altKey: true }), DEFAULT_SHORTCUT_BINDINGS, false)).toBe("renameThread");
    expect(isCodeShortcut("sideChat")).toBe(true);
    expect(DEFAULT_SHORTCUT_BINDINGS.sideChat).toEqual([]);
  });

  it("preserves older custom chords when the new Source chat defaults are introduced", () => {
    localStorage.setItem(LS.shortcutBindings, JSON.stringify({ modelMenu: ["Mod+Alt+R"], terminal: ["Mod+Alt+S"] }));
    expect(initialShortcutBindings()).toMatchObject({ modelMenu: ["Mod+Alt+R"], terminal: ["Mod+Alt+S"], renameThread: [], openSideChat: [] });
  });

  it("preserves saved user chords and leaves new conflicting commands unbound", () => {
    localStorage.setItem(LS.shortcutBindings, JSON.stringify({ terminal: "Mod+J", closeEditor: "Mod+W", leftSidebar: "Mod+B", promptHistory: "Alt+H" }));
    expect(initialShortcutBindings()).toMatchObject({ terminal: ["Mod+J"], closeEditor: ["Mod+W"], leftSidebar: ["Mod+B"], promptHistory: ["Alt+H"], bottomPanel: [], closeTab: ["Mod+F4"] });
  });

  it("keeps an explicit unbinding in the complete native map instead of restoring a default", () => {
    const map = nativeMenuAccelerators({ ...DEFAULT_SHORTCUT_BINDINGS, terminal: [], leftSidebar: ["Mod+Shift+Y"] });
    expect(map.terminal).toBeNull();
    expect(map.leftSidebar).toBe("CommandOrControl+Shift+Y");
    expect(map.browserReload).toBe("CommandOrControl+R");
    expect(map.browserAddress).toBe("CommandOrControl+L");
    expect(map.globalSearch).toBe("CommandOrControl+P");
  });

  it("converts recorded physical keys to actual Electron accelerator tokens", () => {
    const chord = shortcutFromEvent(new KeyboardEvent("keydown", { code: "BracketLeft", key: "[", ctrlKey: true, altKey: true }));
    expect(chord).toBe("Mod+Alt+BracketLeft");
    expect(toElectronAccelerator(chord!)).toBe("CommandOrControl+Alt+[");
    expect(toElectronAccelerator("Mod+Backquote")).toBe("CommandOrControl+`");
    expect(toElectronAccelerator("Alt+ArrowRight")).toBe("Alt+Right");
    expect(toElectronAccelerator("Mod+Digit0")).toBe("CommandOrControl+0");
    expect(toElectronAccelerator("Mod+Numpad2")).toBe("CommandOrControl+num2");
    expect(formatShortcut("Mod+BracketLeft")).toBe("Ctrl + [");
    expect(formatShortcut("")).toBe("");
  });

  it("keeps the explicit editor Save All priority while rejecting other duplicate chords", () => {
    expect(findShortcutConflict(DEFAULT_SHORTCUT_BINDINGS, "leftSidebar", "Mod+Shift+S")).toBeNull();
    expect(findShortcutConflict(DEFAULT_SHORTCUT_BINDINGS, "terminal", "Mod+N")?.id).toBe("newConversation");
  });

  it("routes each saved Source binding and respects an explicit removal", () => {
    const sidebar = new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true });
    expect(nativeShortcutAction(sidebar, DEFAULT_SHORTCUT_BINDINGS, false)).toBe("leftSidebar");
    expect(nativeShortcutAction(sidebar, { ...DEFAULT_SHORTCUT_BINDINGS, leftSidebar: [] }, false)).toBeUndefined();
    expect(nativeShortcutAction(sidebar, { ...DEFAULT_SHORTCUT_BINDINGS, leftSidebar: ["Mod+Shift+Y"] }, false)).toBeUndefined();
  });

  it("persists separate bindings through edit, delete, reload and the native menu contract", () => {
    useAppStore.setState({ shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    useAppStore.getState().setShortcutBinding("newConversation", "Mod+Alt+Y", 1);
    expect(initialShortcutBindings().newConversation).toEqual(["Mod+N", "Mod+Alt+Y"]);
    useAppStore.getState().setShortcutBinding("newConversation", "", 0);
    const restored = initialShortcutBindings();
    expect(restored.newConversation).toEqual(["Mod+Alt+Y"]);
    expect(nativeMenuBindings(restored).newConversation).toEqual(["CommandOrControl+Alt+Y"]);
    expect(nativeMenuAccelerators(restored).newConversation).toBe("CommandOrControl+Alt+Y");
    expect(nativeShortcutAction(new KeyboardEvent("keydown", { key: "y", code: "KeyY", ctrlKey: true, altKey: true }), restored, false)).toBe("newConversation");
    expect(nativeShortcutAction(new KeyboardEvent("keydown", { key: "o", code: "KeyO", ctrlKey: true, shiftKey: true }), restored, false)).toBeUndefined();
  });

  it("persists and exports each configured chat binding, including an explicit removal", () => {
    useAppStore.setState({ shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    const actions = ["renameThread", "toggleThreadPin", "archiveThread", "copyDeeplink", "copyWorkingDirectory", "openSideChat"] as const;
    actions.forEach((action, index) => useAppStore.getState().setShortcutBinding(action, `Mod+Alt+F${index + 1}`));
    const restored = initialShortcutBindings();
    actions.forEach((action, index) => {
      expect(restored[action]).toEqual([`Mod+Alt+F${index + 1}`]);
      expect(nativeMenuBindings(restored)[action]).toEqual([`CommandOrControl+Alt+F${index + 1}`]);
    });
    useAppStore.getState().setShortcutBinding("archiveThread", "");
    expect(initialShortcutBindings().archiveThread).toEqual([]);
    expect(nativeMenuAccelerators(initialShortcutBindings()).archiveThread).toBeNull();
  });

  it("keeps chord order while normalizing modifier order and excludes sequences from Electron registration", () => {
    expect(shortcutsEqual("Alt+Mod+A B", "Mod+Alt+A B")).toBe(true);
    expect(shortcutsEqual("A B", "B A")).toBe(false);
    expect(formatShortcutForDisplay("A B")).toBe("A B");
    expect(matchesShortcut(new KeyboardEvent("keydown", { key: "b", code: "KeyB" }), "A B")).toBe(false);
    expect(toElectronAccelerator("A B")).toBeNull();
    expect(nativeMenuBindings({ ...DEFAULT_SHORTCUT_BINDINGS, newConversation: ["A B", "Mod+Alt+Y"] }).newConversation).toEqual(["CommandOrControl+Alt+Y"]);
    expect(allowsShortcutSequences("newProjectlessTask")).toBe(true);
    expect(allowsShortcutSequences("copyLastCodeBlock")).toBe(true);
    expect(allowsShortcutSequences("renameThread")).toBe(false);
  });

  it("warns on prefixes and multiple owners while allowing only one exact owner to be reassigned", () => {
    const map = { ...DEFAULT_SHORTCUT_BINDINGS, modelMenu: ["A B"], permissionMenu: ["A C"] };
    expect(findShortcutConflicts(map, "settings", "A").map(conflict => conflict.reassignable)).toEqual([false, false]);
    expect(findShortcutConflicts(map, "settings", "A B")).toMatchObject([{ definition: { id: "modelMenu" }, reassignable: true }]);
    expect(findShortcutConflicts(map, "settings", "Mod+F X")).toMatchObject([{ definition: { id: "find" }, reassignable: false }]);
  });

  it("saves a reassignment atomically and restores a displaced default after its custom chord is released", () => {
    useAppStore.setState({ shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    useAppStore.getState().updateShortcutBinding("modelMenu", { type: "set", accelerator: "Mod+Comma" });
    expect(initialShortcutKeymap()).toEqual([{ command: "modelMenu", key: "Mod+Comma" }, { command: "settings", key: null }]);
    expect(initialShortcutBindings()).toMatchObject({ modelMenu: ["Mod+Comma"], settings: [] });
    useAppStore.getState().updateShortcutBinding("modelMenu", { type: "replace", previousAccelerator: "Mod+Comma", accelerator: "Alt+H" });
    expect(initialShortcutKeymap()).toEqual([{ command: "modelMenu", key: "Alt+H" }]);
    expect(initialShortcutBindings()).toMatchObject({ modelMenu: ["Alt+H"], settings: ["Mod+Comma"] });
  });

  it("retains explicit customization provenance and lets only implicit aliases yield to first chords", () => {
    const custom = updateShortcutKeymap([], "modelMenu", { type: "set", accelerator: "Mod+B C" });
    expect(shortcutKeymapActions(custom)).toEqual(["modelMenu"]);
    expect(resolveShortcutKeymap(custom).leftSidebar).toEqual(["Mod+Shift+S"]);
    const explicit = updateShortcutKeymap([], "leftSidebar", { type: "set", accelerator: "Mod+Shift+S" });
    expect(resolveShortcutKeymap(explicit).leftSidebar).toEqual(DEFAULT_SHORTCUT_BINDINGS.leftSidebar);
    expect(shortcutKeymapActions(explicit)).toEqual(["leftSidebar"]);
    localStorage.setItem(LS.shortcutBindings, JSON.stringify(explicit));
    expect(initialShortcutKeymap()).toEqual(explicit);
  });

  it("removes a displaced nondefault customization instead of inventing an unbinding", () => {
    const original = updateShortcutKeymap([], "modelMenu", { type: "set", accelerator: "Alt+H" });
    const reassigned = updateShortcutKeymap(original, "permissionMenu", { type: "set", accelerator: "Alt+H" });
    expect(reassigned).toEqual([{ command: "permissionMenu", key: "Alt+H" }]);
    expect(resolveShortcutKeymap(reassigned).modelMenu).toEqual(DEFAULT_SHORTCUT_BINDINGS.modelMenu);
  });

  it("W11DESK-16: registers goToLine in SHORTCUT_DEFINITIONS and enforces Codex 5-group context coexistence matrix", () => {
    const goToLineDef = SHORTCUT_DEFINITIONS.find((d) => d.id === "goToLine");
    expect(goToLineDef).toBeTruthy();
    expect(DEFAULT_SHORTCUT_BINDINGS.goToLine).toEqual(["Mod+L"]);
    expect(SHORTCUT_COEXISTENCE_GROUPS).toHaveLength(5);

    expect(canShortcutsCoexist("goToLine", "browserAddress")).toBe(true);
    expect(canShortcutsCoexist("goToLine", "focusBrowserAddressBar")).toBe(true);
    expect(findShortcutConflicts(DEFAULT_SHORTCUT_BINDINGS, "goToLine", "Mod+L")).toEqual([]);
    expect(findShortcutConflicts(DEFAULT_SHORTCUT_BINDINGS, "browserAddress", "Mod+L")).toEqual([]);

    expect(canShortcutsCoexist("closeTab", "closeWindow")).toBe(true);
    expect(canShortcutsCoexist("browser.bookmarkPage", "presentation.duplicateSelection")).toBe(true);
    expect(canShortcutsCoexist("file.goToDefinition", "navigateForward")).toBe(true);
    expect(canShortcutsCoexist("composer.toggleDictation", "globalDictationHold")).toBe(true);
    expect(canShortcutsCoexist("composer.toggleDictation", "globalDictationSingleTap")).toBe(true);
    expect(canShortcutsCoexist("globalDictationHold", "globalDictationSingleTap")).toBe(false);
  });

  it("W6FE2-09: displaces multi-chord prefix conflicts and never resurrects explicitly cleared shortcuts", () => {
    const multi = updateShortcutKeymap([], "modelMenu", { type: "set", accelerator: "Alt+K Alt+S" });
    const prefixDisplaced = updateShortcutKeymap(multi, "permissionMenu", { type: "set", accelerator: "Alt+K" });
    expect(resolveShortcutKeymap(prefixDisplaced).permissionMenu).toEqual(["Alt+K"]);
    expect(resolveShortcutKeymap(prefixDisplaced).modelMenu).toEqual(DEFAULT_SHORTCUT_BINDINGS.modelMenu);

    const cleared = updateShortcutKeymap([], "settings", { type: "clear" });
    expect(resolveShortcutKeymap(cleared).settings).toEqual([]);
    const assignedElsewhere = updateShortcutKeymap(cleared, "modelMenu", { type: "set", accelerator: "Mod+Comma" });
    const releasedElsewhere = updateShortcutKeymap(assignedElsewhere, "modelMenu", { type: "set", accelerator: "Alt+H" });
    expect(resolveShortcutKeymap(releasedElsewhere).settings).toEqual([]);
  });
});
