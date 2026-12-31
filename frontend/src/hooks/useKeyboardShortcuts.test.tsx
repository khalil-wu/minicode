/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { registerSettingsNavigationGuard } from "../lib/settings-navigation";
import { useAppStore } from "../stores";
// These cases exercise the supported literal-input mode. Rich editing has its own document/IME suite.
beforeEach(() => useAppStore.setState({ composerPlainTextMode: true }));
vi.mock("../composer/RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));

import { DEFAULT_SHORTCUT_BINDINGS, getDefaultShortcutBindings } from "../lib/keyboard-shortcuts";
import { ComposerTextarea } from "../composer/ComposerTextarea";

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(async () => ({ type: "command.result", level: "success", data: {} })),
  commandResultSucceeded: (result: { level: string }) => result.level === "success",
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: vi.fn(),
}));

const ShortcutHarness = () => {
  useKeyboardShortcuts();
  return null;
};

describe("useKeyboardShortcuts modal routing", () => {
  it("leaves native zoom chords active without mutating configured font sizes", () => {
    useAppStore.setState({ textScale: 1.1, codeTextScale: 1.2 });
    render(<ShortcutHarness />);
    for (const [key, code] of [["-", "Minus"], ["=", "Equal"], ["+", "Equal"], ["0", "Digit0"], ["+", "NumpadAdd"], ["-", "NumpadSubtract"]]) {
      const event = new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(useAppStore.getState()).toMatchObject({ textScale: 1.1, codeTextScale: 1.2 });
  });
  beforeEach(() => {
    useAppStore.setState({
      commandPaletteOpen: false,
      settingsOpen: true, modelsOpen: false,
      shortcutsHelpOpen: true,
      quickOpenVisible: false,
      skillsMarketplaceOpen: true,
      liveArtifactsOpen: true,
      conversations: [],
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
    });
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
    window.__MINICODE_RUNTIME__ = undefined;
  });

  describe("settings page history", () => {
    it.each([
      ["keyboardShortcuts", "shortcuts"], ["openGeneralSettings", "general"], ["settings", null],
    ] as const)("defers the %s shortcut to the mounted settings page", (action, tab) => {
      window.__MINICODE_RUNTIME__ = undefined;
      const { appMode, settingsTab } = useAppStore.getState();
      const guard = vi.fn((_navigate: () => void) => {});
      const unregister = registerSettingsNavigationGuard(guard);
      try {
        useAppStore.setState({
          appMode: "code", settingsTab: "personalization", settingsOpen: true,
          shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
          shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, [action]: ["Ctrl+Alt+K"] },
        });
        render(<><ShortcutHarness /><textarea aria-label="Instructions" /></>);
        const editor = screen.getByRole("textbox");
        editor.focus();
        expect(fireEvent.keyDown(editor, { key: "k", code: "KeyK", ctrlKey: true, altKey: true })).toBe(false);
        expect(guard).toHaveBeenCalledOnce();
        expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "personalization" });
        guard.mock.calls[0][0]();
        expect(useAppStore.getState()).toMatchObject({ settingsOpen: tab !== null, settingsTab: tab ?? "personalization" });
      } finally {
        unregister();
        useAppStore.setState({ appMode, settingsTab });
      }
    });

    it("leaves IME Process and AltGraph input alone even when the physical sidebar key matches", () => {
      const execute = vi.fn(async () => true);
      window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
      render(<><ShortcutHarness /><aside data-sidebar-navigation-root="settings"><input aria-label="Search" /></aside></>);
      const search = screen.getByRole("textbox");
      const shortcut = { code: "BracketRight", ctrlKey: true, altKey: true, bubbles: true, cancelable: true };
      expect(fireEvent.keyDown(search, { ...shortcut, key: "Process" })).toBe(true);
      const altGraph = new KeyboardEvent("keydown", { ...shortcut, key: "]" });
      vi.spyOn(altGraph, "getModifierState").mockImplementation(key => key === "AltGraph");
      expect(fireEvent(search, altGraph)).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(search, { ...shortcut, key: "]" })).toBe(false);
      expect(execute).toHaveBeenCalledExactlyOnceWith("nextConversation");
    });

    it("keeps repeated sidebar commands in Settings, yielding to nested dialogs and shortcut recording", () => {
      const execute = vi.fn(async () => true);
      window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
      render(<><ShortcutHarness /><main className="settings-workspace">
        <aside data-sidebar-navigation-root="settings"><button>Category</button></aside>
      </main></>);
      const category = screen.getByRole("button", { name: "Category" });
      const press = () => fireEvent.keyDown(category, { key: "]", code: "BracketRight", ctrlKey: true, altKey: true, repeat: true });
      expect(press()).toBe(false);
      expect(execute).toHaveBeenCalledExactlyOnceWith("nextConversation");
      const dialog = render(<div role="dialog" aria-modal="true" />);
      expect(press()).toBe(true);
      dialog.unmount();
      category.dataset.shortcutRecording = "true";
      expect(press()).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    beforeEach(() => {
      useAppStore.setState({ appMode: "cowork", settingsOpen: true, shortcutsHelpOpen: false,
        skillsMarketplaceOpen: false, liveArtifactsOpen: false, agentEditorOpen: false, projectsOpen: false,
        projectEditTarget: null, taskRunnerOpen: false, testExplorerOpen: false, pullRequestsOpen: false });
    });

    const setup = () => {
      render(<><ShortcutHarness /><main className="settings-workspace">
        <aside className="settings-workspace-sidebar"><input aria-label="Search" /><button>Category</button></aside>
      </main></>);
      return screen.getByRole("button", { name: "Category" });
    };
    const back = { key: "[", code: "BracketLeft", ctrlKey: true };
    const forward = { key: "]", code: "BracketRight", ctrlKey: true };

    it("sends each desktop history command once to the native menu, including from Search", () => {
      const execute = vi.fn(async () => true);
      window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
      const category = setup();
      expect(fireEvent.keyDown(category, back)).toBe(false);
      expect(fireEvent.keyDown(screen.getByLabelText("Search"), forward)).toBe(false);
      expect(execute.mock.calls).toEqual([["navigateBack"], ["navigateForward"]]);
    });

    it("dispatches the existing web history events once and leaves unbound keys alone", () => {
      const events: string[] = [];
      const observe = (event: Event) => { events.push(event.type); };
      window.addEventListener("navigate-back", observe);
      window.addEventListener("navigate-forward", observe);
      try {
        const category = setup();
        fireEvent.keyDown(category, back);
        fireEvent.keyDown(category, forward);
        useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, navigateForward: [] } });
        expect(fireEvent.keyDown(category, forward)).toBe(true);
        expect(events).toEqual(["navigate-back", "navigate-forward"]);
      } finally {
        window.removeEventListener("navigate-back", observe);
        window.removeEventListener("navigate-forward", observe);
      }
    });

    it("respects a custom history sequence without consuming searchable text or the old chord", () => {
      const execute = vi.fn(async () => true);
      window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
      useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, navigateBack: ["G B"] } });
      const category = setup();
      const first = { key: "g", code: "KeyG" };
      expect(fireEvent.keyDown(screen.getByLabelText("Search"), first)).toBe(true);
      expect(fireEvent.keyDown(category, back)).toBe(true);
      expect(fireEvent.keyDown(category, first)).toBe(false);
      fireEvent.keyDown(category, { key: "b", code: "KeyB" });
      expect(execute).toHaveBeenCalledExactlyOnceWith("navigateBack");
    });

    it("keeps IME, repeated keys, recording, menus, nested dialogs and other overlays in control", () => {
      const execute = vi.fn(async () => true);
      window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
      const category = setup();
      fireEvent.keyDown(category, { ...back, isComposing: true });
      fireEvent.keyDown(category, { ...back, repeat: true });
      category.dataset.shortcutRecording = "true";
      fireEvent.keyDown(category, forward);
      delete category.dataset.shortcutRecording;
      for (const role of ["menu", "listbox", "dialog", "alertdialog"]) {
        const nested = render(<div role={role}><button>Nested</button></div>);
        expect(fireEvent.keyDown(screen.getByText("Nested"), back)).toBe(true);
        nested.unmount();
      }
      useAppStore.setState({ commandPaletteOpen: true });
      expect(fireEvent.keyDown(category, forward)).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it("dispatches a temporary chat through the native command once and respects remapping and removal", () => {
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    useAppStore.setState({ appMode: "cowork", settingsOpen: false, commandPaletteOpen: false,
      shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false, agentEditorOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS }, draft: "Unsent text" });
    render(<ShortcutHarness />);
    const press = (key: string) => fireEvent.keyDown(window, { key, code: "Key" + key, ctrlKey: true, shiftKey: true });
    expect(press("N")).toBe(false);
    expect(execute).toHaveBeenCalledExactlyOnceWith("temporaryChat");
    useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, temporaryChat: ["Mod+Shift+Y"] } });
    expect(press("N")).toBe(true);
    expect(press("Y")).toBe(false);
    expect(execute.mock.calls).toEqual([["temporaryChat"], ["temporaryChat"]]);
    useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, temporaryChat: [] } });
    expect(press("N")).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().draft).toBe("Unsent text");
  });

  it("dispatches a configured native chord once through the owned menu command without forcing Code", () => {
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    useAppStore.setState({ appMode: "cowork", settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false,
      liveArtifactsOpen: false, agentEditorOpen: false, draft: "Unsent text", rightPanelOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, terminal: ["Mod+Shift+Y"] } });
    render(<ShortcutHarness />);
    const key = new KeyboardEvent("keydown", { key: "Y", code: "KeyY", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(key);
    expect(execute).toHaveBeenCalledExactlyOnceWith("terminal");
    expect(key.defaultPrevented).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ appMode: "cowork", draft: "Unsent text", rightPanelOpen: false });
  });

  it.each(["chat", "cowork", "code"] as const)("the Changes shortcut preserves the %s mode and current draft outside Electron", appMode => {
    useAppStore.setState({ appMode, settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
      agentEditorOpen: false, draft: "Keep changes draft", conversationId: "changes-owner", workingDirectory: "C:/CurrentProject", rightPanelOpen: true, rightStackTab: "tasks" });
    render(<ShortcutHarness />);
    fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true, altKey: true });
    expect(useAppStore.getState()).toMatchObject({ appMode, rightStackTab: "diff", rightPanelOpen: true, draft: "Keep changes draft", conversationId: "changes-owner", workingDirectory: "C:/CurrentProject" });
    fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true, altKey: true });
    expect(useAppStore.getState()).toMatchObject({ appMode, rightPanelOpen: false, draft: "Keep changes draft" });
  });

  it.each([
    { appMode: "cowork" as const, projectId: "named-project", workspaceRoot: "/work/project" },
    { appMode: "code" as const, projectId: undefined, workspaceRoot: "" },
  ])("routes the new-chat shortcut to the actual owner in $appMode", ({ appMode, projectId, workspaceRoot }) => {
    const original = useAppStore.getState().startConversationDraft;
    const start = vi.fn(() => "new-draft");
    useAppStore.setState({ appMode, settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false,
      liveArtifactsOpen: false, automationsOpen: false, agentEditorOpen: false, projectsOpen: false,
      activeConversationDraftId: null, conversationId: "shortcut-owner", workingDirectory: "/work/editor",
      conversations: [{ id: "shortcut-owner", title: "Current chat", projectId, executionCwd: "/work/execution" }],
      recentWorkspaces: [{ path: "named-project", name: "Project", projectType: "node", lastOpened: 1, sourceFolders: ["/work/project"] }],
      startConversationDraft: start });
    try {
      render(<ShortcutHarness />);
      fireEvent.keyDown(window, { key: "O", code: "KeyO", ctrlKey: true, shiftKey: true });
      expect(start).toHaveBeenCalledExactlyOnceWith({ appMode: "cowork", bindWorkspace: Boolean(workspaceRoot), workspaceRoot });
    } finally {
      useAppStore.setState({ startConversationDraft: original });
    }
  });

  it("leaves IME shortcuts and composition-confirm Escape with their input", () => {
    useAppStore.setState({ settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
      agentEditorOpen: false, isStreaming: true, appMode: "code", commandPaletteOpen: false });
    render(<ShortcutHarness />);
    const composing = new KeyboardEvent("keydown", { key: "K", code: "KeyK", ctrlKey: true, isComposing: true, bubbles: true, cancelable: true });
    window.dispatchEvent(composing);
    expect(composing.defaultPrevented).toBe(false);
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    const legacy = new KeyboardEvent("keydown", { key: "1", altKey: true, keyCode: 229, bubbles: true, cancelable: true });
    window.dispatchEvent(legacy);
    expect(useAppStore.getState().appMode).toBe("code");
    const confirm = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
    window.dispatchEvent(confirm);
    expect(confirm.defaultPrevented).toBe(false);
    expect(useAppStore.getState().isStreaming).toBe(true);
  });

  it.each([false, true])("leaves the Code editor's native Mod+K binding untouched with shift=%s", shiftKey => {
    useAppStore.setState({ appMode: "code", commandPaletteOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, commandPalette: [shiftKey ? "Mod+Shift+K" : "Mod+K"] } });
    render(<><div className="monaco-editor"><textarea aria-label="Native editor" /></div><ShortcutHarness /></>);
    const input = screen.getByRole("textbox", { name: "Native editor" });
    input.focus();
    const key = new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, shiftKey, bubbles: true, cancelable: true });
    input.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    input.blur();
    fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true, shiftKey });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("routes the configured file shortcut before editor key bindings and stops using the old binding", () => {
    useAppStore.setState({ settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false,
      liveArtifactsOpen: false, agentEditorOpen: false, runtimeCapabilities: null,
      quickOpenVisible: false, shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    const localEditorKey = vi.fn((event: React.KeyboardEvent) => { event.preventDefault(); event.stopPropagation(); });
    render(<><textarea aria-label="Monaco keyboard target" onKeyDown={localEditorKey} /><ShortcutHarness /></>);
    const input = screen.getByRole("textbox", { name: "Monaco keyboard target" });
    fireEvent.keyDown(input, { key: "p", ctrlKey: true });
    expect(useAppStore.getState().quickOpenVisible).toBe(true);
    expect(localEditorKey).not.toHaveBeenCalled();
    useAppStore.setState({ quickOpenVisible: false, shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, globalSearch: ["Mod+Shift+P"] } });
    fireEvent.keyDown(input, { key: "p", ctrlKey: true });
    expect(useAppStore.getState().quickOpenVisible).toBe(false);
    expect(localEditorKey).toHaveBeenCalledOnce();
    fireEvent.keyDown(input, { key: "P", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().quickOpenVisible).toBe(true);
  });

  it("lets the active shortcut recorder receive the current file-search binding", () => {
    useAppStore.setState({ settingsOpen: true, settingsTab: "shortcuts", quickOpenVisible: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    render(<><button data-shortcut-recording="true">Record binding</button><ShortcutHarness /></>);
    const recorder = vi.fn((event: KeyboardEvent) => { event.preventDefault(); event.stopPropagation(); });
    window.addEventListener("keydown", recorder, true);
    fireEvent.keyDown(screen.getByRole("button", { name: "Record binding" }), { key: "p", ctrlKey: true });
    expect(recorder).toHaveBeenCalledOnce();
    expect(useAppStore.getState().quickOpenVisible).toBe(false);
    window.removeEventListener("keydown", recorder, true);
  });

  it("distinguishes Save All from single-file save while an editor input has focus", () => {
    useAppStore.setState({ appMode: "code", settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false, automationsOpen: false, agentEditorOpen: false });
    const single = vi.fn();
    const all = vi.fn();
    window.addEventListener("editor:save", single);
    window.addEventListener("editor:save-all", all);
    render(<><div className="monaco-editor"><textarea aria-label="Editor input" /></div><ShortcutHarness /></>);
    const input = document.querySelector("textarea")!;
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    expect(all).toHaveBeenCalledOnce();
    expect(single).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(single).toHaveBeenCalledOnce();
    expect(all).toHaveBeenCalledOnce();
    window.removeEventListener("editor:save", single);
    window.removeEventListener("editor:save-all", all);
  });

  it("opens Quick Open through the shared modal toggle so other regular modals close", () => {
    render(<ShortcutHarness />);

    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "p",
      ctrlKey: true,
      bubbles: true,
    }));

    const state = useAppStore.getState();
    expect(state.quickOpenVisible).toBe(true);
    expect(state.commandPaletteOpen).toBe(false);
    expect(state.settingsOpen).toBe(false);
    expect(state.shortcutsHelpOpen).toBe(false);
    expect(state.skillsMarketplaceOpen).toBe(false);
    expect(state.liveArtifactsOpen).toBe(false);
  });

  it("preserves a configured Code shortcut to General settings without closing an open settings dialog", async () => {
    useAppStore.setState({ settingsTab: "provider", appMode: "code", shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, openGeneralSettings: ["Mod+Shift+E"] } });
    render(<ShortcutHarness />);

    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "E",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
    }));

    expect(useAppStore.getState().settingsOpen).toBe(true);
    await waitFor(() => expect(useAppStore.getState().settingsTab).toBe("general"));
  });

  it("opens settings while the composer textarea has focus", () => {
    useAppStore.setState({ settingsOpen: false });
    render(
      <>
        <textarea aria-label="Composer" />
        <ShortcutHarness />
      </>,
    );
    const composer = document.querySelector("textarea");
    composer?.focus();

    composer?.dispatchEvent(new KeyboardEvent("keydown", {
      key: ",",
      ctrlKey: true,
      bubbles: true,
    }));

    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("opens the command palette for an uppercase browser key event", () => {
    useAppStore.setState({ commandPaletteOpen: false });
    render(<ShortcutHarness />);

    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "K",
      ctrlKey: true,
      bubbles: true,
    }));

    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it.each(["dialog", "models"])("does not let application shortcuts pass through a %s input", kind => {
    const createConversation = vi.fn();
    useAppStore.setState({ createConversation, appMode: "chat", ...(kind === "models" ? {
      modelsOpen: true, settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
    } : {}) });
    render(
      <>
        <div role={kind === "dialog" ? "dialog" : undefined} className={kind === "models" ? "settings-workspace" : undefined}><input aria-label="API key" /></div>
        <ShortcutHarness />
      </>,
    );
    const input = document.querySelector("input");
    input?.focus();

    input?.dispatchEvent(new KeyboardEvent("keydown", {
      key: "n",
      ctrlKey: true,
      bubbles: true,
    }));

    expect(createConversation).not.toHaveBeenCalled();
  });

  it("allows top-level modal routing shortcuts through a modal input", () => {
    useAppStore.setState({ commandPaletteOpen: true, settingsOpen: false });
    render(
      <>
        <div role="dialog"><input aria-label="Command search" /></div>
        <ShortcutHarness />
      </>,
    );
    const input = document.querySelector("input");
    input?.focus();

    input?.dispatchEvent(new KeyboardEvent("keydown", {
      key: ",",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }));

    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  });

  it("closes Agent Editor when a different modal opens", () => {
    useAppStore.setState({ settingsOpen: false, agentEditorOpen: true });
    render(<ShortcutHarness />);

    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: ",",
      ctrlKey: true,
      bubbles: true,
    }));

    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(useAppStore.getState().agentEditorOpen).toBe(false);
  });

  it.each(["r", "R"])("preserves a configured Code prompt-history binding for Ctrl+%s", async (key) => {
    useAppStore.setState({ settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false,
      liveArtifactsOpen: false, automationsOpen: false, agentEditorOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
      appMode: "code", shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, promptHistory: ["Mod+R"] } });
    const onHistorySearch = vi.fn();
    window.addEventListener("composer:history-search", onHistorySearch);
    render(<ShortcutHarness />);
    const event = new KeyboardEvent("keydown", {
      key,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });

    window.dispatchEvent(event);

    await waitFor(() => expect(onHistorySearch).toHaveBeenCalledOnce());
    expect(event.defaultPrevented).toBe(true);
    window.removeEventListener("composer:history-search", onHistorySearch);
  });

  it("routes Clear Composer to the real main input while preserving the side-chat draft", async () => {
    useAppStore.setState({
      settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false,
      liveArtifactsOpen: false, automationsOpen: false, agentEditorOpen: false,
      commandPaletteOpen: false, quickOpenVisible: false,
      appMode: "code", conversationId: "composer-focus", workingDirectory: "C:/workspace",
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, clearComposer: ["Mod+L"] },
      draft: "main draft",
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", size: 1, focused: false },
        { id: "editor", kind: "editor", label: "Editor", size: 1, focused: true },
      ],
    });
    function MainComposer() {
      const draft = useAppStore((state) => state.draft);
      const setDraft = useAppStore((state) => state.setDraft);
      return <ComposerTextarea value={draft} onChange={setDraft} onSubmit={vi.fn()} />;
    }
    render(<><textarea aria-label="侧边对话消息" defaultValue="side draft" /><MainComposer /><ShortcutHarness /></>);
    const sideInput = screen.getByRole("textbox", { name: "侧边对话消息" }) as HTMLTextAreaElement;
    const mainInput = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
    sideInput.focus();
    fireEvent.keyDown(sideInput, { key: "l", code: "KeyL", ctrlKey: true });

    await waitFor(() => expect(document.activeElement).toBe(mainInput));
    expect(mainInput.value).toBe("");
    expect(sideInput.value).toBe("side draft");
    expect(useAppStore.getState().panelSlots.find((slot) => slot.focused)?.id).toBe("main-chat");
  });

  it("honors an edited shortcut and stops using its old binding", () => {
    useAppStore.setState({
      commandPaletteOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, commandPalette: ["Mod+Shift+K"] },
    });
    render(<ShortcutHarness />);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "K", ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("dispatches clear-active-terminal instead of CommandPalette when a visible terminal is focused", () => {
    const clearSpy = vi.fn();
    window.addEventListener("clear-active-terminal", clearSpy);
    try {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
      useAppStore.setState({
        commandPaletteOpen: false,
        settingsOpen: false,
        modelsOpen: false,
        shortcutsHelpOpen: false,
        quickOpenVisible: false,
        skillsMarketplaceOpen: false,
        liveArtifactsOpen: false,
        agentEditorOpen: false,
      });
      const view = render(
        <>
          <ShortcutHarness />
          <div className="mc-terminal-panel" data-terminal-visible="true">
            <div className="xterm" tabIndex={0} data-testid="visible-term" />
          </div>
          <div className="mc-terminal-panel" data-terminal-visible="false">
            <div className="xterm" tabIndex={0} data-testid="hidden-term" />
          </div>
          <button type="button" data-testid="outside-btn">Outside</button>
        </>,
      );

      const visibleTerm = screen.getByTestId("visible-term");
      visibleTerm.focus();
      fireEvent.keyDown(visibleTerm, { key: "k", ctrlKey: true });
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);

      // Invisible terminal host does not intercept Mod+K as terminal clear.
      const hiddenTerm = screen.getByTestId("hidden-term");
      hiddenTerm.focus();
      fireEvent.keyDown(hiddenTerm, { key: "k", ctrlKey: true });
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().commandPaletteOpen).toBe(true);

      // Re-close commandPalette and verify desktop native-menu interception is bypassed when terminal focused.
      useAppStore.setState({ commandPaletteOpen: false });
      const executeMenu = vi.fn();
      window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute: executeMenu }, platformInfo: { platform: "darwin" } } } as never;
      visibleTerm.focus();
      fireEvent.keyDown(visibleTerm, { key: "k", metaKey: true });
      expect(clearSpy).toHaveBeenCalledTimes(2);
      expect(executeMenu).not.toHaveBeenCalled();

      view.unmount();
    } finally {
      window.removeEventListener("clear-active-terminal", clearSpy);
      window.__MINICODE_RUNTIME__ = undefined;
    }
  });

  it("A11Y-02: blocks non-modal desktop native menu shortcuts and Escape interrupts while any top-level modal or aria-modal dialog is open", async () => {
    const { sendClientCommand } = await import("../protocol/ws-outbox");
    const sendMock = vi.mocked(sendClientCommand);
    sendMock.mockClear();
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    useAppStore.setState({
      appMode: "cowork",
      settingsOpen: false,
      modelsOpen: false,
      shortcutsHelpOpen: false,
      skillsMarketplaceOpen: false,
      liveArtifactsOpen: false,
      commandPaletteOpen: false,
      quickOpenVisible: false,
      agentEditorOpen: false,
      projectsOpen: false,
      projectEditTarget: null,
      taskRunnerOpen: false,
      testExplorerOpen: false,
      pullRequestsOpen: true,
      isStreaming: true,
      conversationId: "conv-stream-guard",
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, terminal: ["Mod+Shift+Y"] },
    });
    const view = render(<ShortcutHarness />);
    fireEvent.keyDown(window, { key: "Y", code: "KeyY", ctrlKey: true, shiftKey: true });
    expect(execute).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    expect(sendMock).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: ",", code: "Comma", ctrlKey: true });
    expect(execute).toHaveBeenCalledWith("settings");
    execute.mockClear();

    useAppStore.setState({ pullRequestsOpen: false });
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    expect(sendMock).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Y", code: "KeyY", ctrlKey: true, shiftKey: true });
    expect(execute).not.toHaveBeenCalled();
    modal.remove();
    view.unmount();
  });

  it("W10FW2-01 (A11Y-02): does not swallow native-menu chord sequence prefixes while a modal is open", () => {
    useAppStore.setState({
      commandPaletteOpen: true,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, newConversation: ["Mod+G Mod+N"] },
    });
    const view = render(<ShortcutHarness />);
    const event = new KeyboardEvent("keydown", { key: "g", code: "KeyG", ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    view.unmount();
  });

  it("W10FW9A-05: routes Mod+L to editor:goto-line / file-viewer:goto-line in code mode while preserving browserAddress in browser focus", () => {
    useAppStore.setState({
      appMode: "code",
      commandPaletteOpen: false,
      settingsOpen: false,
      modelsOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
    });
    const editorGotoSpy = vi.fn();
    const viewerGotoSpy = vi.fn();
    window.addEventListener("editor:goto-line", editorGotoSpy);
    window.addEventListener("file-viewer:goto-line", viewerGotoSpy);

    const view = render(<ShortcutHarness />);
    const editorHost = document.createElement("div");
    editorHost.className = "monaco-editor";
    const editorInput = document.createElement("textarea");
    editorHost.appendChild(editorInput);
    document.body.appendChild(editorHost);

    const viewerHost = document.createElement("div");
    viewerHost.className = "mc-file-viewer";
    viewerHost.tabIndex = 0;
    document.body.appendChild(viewerHost);

    const isMac = navigator.platform.startsWith("Mac");
    const modEvent = isMac ? { key: "l", code: "KeyL", metaKey: true } : { key: "l", code: "KeyL", ctrlKey: true };
    try {
      editorInput.focus();
      fireEvent.keyDown(editorInput, modEvent);
      expect(editorGotoSpy).toHaveBeenCalledTimes(1);
      expect(viewerGotoSpy).toHaveBeenCalledTimes(0);

      viewerHost.focus();
      fireEvent.keyDown(viewerHost, modEvent);
      expect(viewerGotoSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("editor:goto-line", editorGotoSpy);
      window.removeEventListener("file-viewer:goto-line", viewerGotoSpy);
      editorHost.remove();
      viewerHost.remove();
      view.unmount();
    }
  });

  it("W10CHK-09: dispatches all 16 non-desktop shortcut actions to their window events in Web mode", () => {
    window.__MINICODE_RUNTIME__ = undefined;
    useAppStore.setState({
      appMode: "code",
      commandPaletteOpen: false,
      settingsOpen: false,
      shortcutsHelpOpen: false,
      skillsMarketplaceOpen: false,
      liveArtifactsOpen: false,
      modelsOpen: false,
      agentEditorOpen: false,
      quickOpenVisible: false,
      pullRequestsOpen: false,
      taskRunnerOpen: false,
      testExplorerOpen: false,
      projectsOpen: false,
      automationsOpen: false,
      projectEditTarget: null,
      shortcutBindings: {
        ...DEFAULT_SHORTCUT_BINDINGS,
        newProject: ["Alt+Shift+N"],
        pinnedSummary: ["Alt+Shift+P"],
        navigateForward: ["Mod+BracketRight"],
      },
    });
    const isMac = navigator.platform.startsWith("Mac");
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const cases: Array<{ eventName: string; keyInit: KeyboardEventInit }> = [
      { eventName: "new-project", keyInit: { key: "N", code: "KeyN", altKey: true, shiftKey: true } },
      { eventName: "open-import-modal", keyInit: { key: "o", code: "KeyO", ...mod } },
      { eventName: "close-tab", keyInit: { key: "w", code: "KeyW", ...mod } },
      { eventName: "toggle-bottom-panel", keyInit: { key: "j", code: "KeyJ", ...mod } },
      { eventName: "toggle-pinned-summary", keyInit: { key: "P", code: "KeyP", altKey: true, shiftKey: true } },
      { eventName: "toggle-file-tree", keyInit: { key: "E", code: "KeyE", ...mod, shiftKey: true } },
      { eventName: "open-browser-tab", keyInit: { key: "t", code: "KeyT", ...mod } },
      { eventName: "find-in-thread", keyInit: { key: "f", code: "KeyF", ...mod } },
      { eventName: "find-next-in-thread", keyInit: { key: "g", code: "KeyG", ...mod } },
      { eventName: "find-previous-in-thread", keyInit: isMac ? { key: "G", code: "KeyG", metaKey: true, shiftKey: true } : { key: "F3", code: "F3", shiftKey: true } },
      { eventName: "navigate-back", keyInit: { key: "[", code: "BracketLeft", ...mod } },
      { eventName: "navigate-forward", keyInit: { key: "]", code: "BracketRight", ...mod } },
      { eventName: "previous-thread", keyInit: { key: "[", code: "BracketLeft", ...mod, altKey: true } },
      { eventName: "next-thread", keyInit: { key: "]", code: "BracketRight", ...mod, altKey: true } },
      { eventName: "previous-tab", keyInit: { key: "[", code: "BracketLeft", ...mod, shiftKey: true } },
      { eventName: "next-tab", keyInit: { key: "]", code: "BracketRight", ...mod, shiftKey: true } },
    ];
    const counts = new Map<string, number>();
    const listeners = cases.map(({ eventName }) => {
      const fn = () => counts.set(eventName, (counts.get(eventName) ?? 0) + 1);
      window.addEventListener(eventName, fn);
      return [eventName, fn] as const;
    });
    const view = render(<ShortcutHarness />);
    try {
      for (const item of cases) {
        const event = new KeyboardEvent("keydown", { ...item.keyInit, bubbles: true, cancelable: true });
        window.dispatchEvent(event);
        expect(event.defaultPrevented, `expected ${item.eventName} to be handled`).toBe(true);
        expect(counts.get(item.eventName), `expected ${item.eventName} to dispatch once`).toBe(1);
      }
    } finally {
      for (const [eventName, fn] of listeners) window.removeEventListener(eventName, fn);
      view.unmount();
    }
  });

  it("W14A-HOLD-01/02/03: routes temporaryChat, environmentAction1..9, gitToggleBlame, openSkills, openAvatarOverlay, gitCreateDraftPullRequest, and toggleTraceRecording to real APIs", async () => {
    const { runExtendedShortcutAction, isTraceRecordingActive } = await import("./extended-shortcut-actions");
    const { getDraftExtendedOptions } = await import("../stores/conversation-drafts");
    const { consumePendingPullRequestCreate, consumePendingPullRequestCreateDraft } = await import("../lib/changes-panel");
    const wsOutbox = await import("../protocol/ws-outbox");
    const sendSpy = vi.mocked(wsOutbox.sendClientCommand);
    sendSpy.mockClear();

    const toggleMiniMock = vi.fn(async () => ({ visible: true }));
    const exportDiagMock = vi.fn(async () => ({ archivePath: "/tmp/trace.zip" }));
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        pets: { toggleMini: toggleMiniMock },
        diagnostics: { export: exportDiagMock },
      },
    } as unknown as typeof window.__MINICODE_RUNTIME__;

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      config_path: "/repo/.codex/environments/default.toml",
      revision: "rev-1",
      actions: [{ name: "Build", command: "npm run build", index: 0 }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const openTerminalMock = vi.fn();
    const prevOpenTerminal = useAppStore.getState().openTerminal;
    useAppStore.setState({
      conversationId: "conv-shortcut-1",
      workingDirectory: "/repo",
      pullRequestsOpen: false,
      skillsMarketplaceOpen: false,
      openTerminal: openTerminalMock,
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, gitBlameInline: false },
    });

    try {
      // 1. temporaryChat sets ephemeral + memoryMode: disabled on draft metadata
      runExtendedShortcutAction("temporaryChat", () => []);
      const tempDraftId = useAppStore.getState().activeConversationDraftId;
      expect(tempDraftId).toBeTruthy();
      expect(getDraftExtendedOptions(tempDraftId)).toMatchObject({
        ephemeral: true,
        memoryMode: "disabled",
        useMemories: false,
      });

      // 2. environmentAction1 fetches /api/workspace/local-environment and runs terminal.exec
      useAppStore.setState({ conversationId: "conv-shortcut-1", workingDirectory: "/repo" });
      runExtendedShortcutAction("environmentAction1", () => []);
      await waitFor(() => expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
        type: "terminal.exec",
        command: "npm run build",
        cwd: "/repo",
        workspace_root: "/repo",
        local_environment_action: { config_path: "/repo/.codex/environments/default.toml", revision: "rev-1", index: 0 },
      })));
      expect(openTerminalMock).toHaveBeenCalled();

      // 3. gitToggleBlame toggles real workbenchPreferences.gitBlameInline
      runExtendedShortcutAction("gitToggleBlame", () => []);
      expect(useAppStore.getState().workbenchPreferences.gitBlameInline).toBe(true);

      // 4. openSkills opens real skillsMarketplaceOpen ("skills" tab)
      runExtendedShortcutAction("openSkills", () => []);
      expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
      expect(useAppStore.getState().skillsMarketplaceTab).toBe("skills");

      // 5. openAvatarOverlay invokes real desktop().pets.toggleMini()
      runExtendedShortcutAction("openAvatarOverlay", () => []);
      expect(toggleMiniMock).toHaveBeenCalledTimes(1);

      // 6. gitCreateDraftPullRequest opens PullRequestsModal in draft create mode
      runExtendedShortcutAction("gitCreateDraftPullRequest", () => []);
      expect(useAppStore.getState().pullRequestsOpen).toBe(true);
      expect(consumePendingPullRequestCreate()).toBe(true);
      expect(consumePendingPullRequestCreateDraft()).toBe(true);

      // 7. toggleTraceRecording records real store trace and exports via desktop().diagnostics.export
      expect(isTraceRecordingActive()).toBe(false);
      runExtendedShortcutAction("toggleTraceRecording", () => []);
      expect(isTraceRecordingActive()).toBe(true);
      useAppStore.setState({ isConnected: false });
      runExtendedShortcutAction("toggleTraceRecording", () => []);
      expect(isTraceRecordingActive()).toBe(false);
      await waitFor(() => expect(exportDiagMock).toHaveBeenCalledWith(expect.objectContaining({
        extraAttachments: [expect.objectContaining({ name: expect.stringMatching(/^frontend-trace-\d+\.json$/) })],
      })));
      expect(useAppStore.getState().rightStackTab).toBe("diagnostics");
    } finally {
      useAppStore.setState({ openTerminal: prevOpenTerminal });
      delete window.__MINICODE_RUNTIME__;
      vi.unstubAllGlobals();
    }
  });

  it("F148: opens the workspace review tab with Ctrl+Shift+G outside Code mode", () => {
    window.__MINICODE_RUNTIME__ = undefined;
    useAppStore.setState({
      appMode: "cowork",
      settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
      commandPaletteOpen: false, modelsOpen: false, quickOpenVisible: false, rightPanelOpen: false, rightStackTab: "tasks",
      projectsOpen: false, agentEditorOpen: false, pullRequestsOpen: false, taskRunnerOpen: false,
      testExplorerOpen: false, projectEditTarget: null, automationsOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
    });
    render(<ShortcutHarness />);
    const event = new KeyboardEvent("keydown", { key: "G", code: "KeyG", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "diff" });
  });

  it("F142: toggles the debug panel with Ctrl+D and closes it with the same chord while it is open", async () => {
    const { useStandaloneRouteStore } = await import("../lib/standalone-routes");
    // Codex electron default: Ctrl+D (distinct from browser.bookmarkPage Cmd+D on macOS).
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    window.__MINICODE_RUNTIME__ = undefined;
    useAppStore.setState({
      appMode: "cowork",
      settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
      commandPaletteOpen: false, modelsOpen: false, quickOpenVisible: false,
      projectsOpen: false, agentEditorOpen: false, pullRequestsOpen: false, taskRunnerOpen: false,
      testExplorerOpen: false, projectEditTarget: null, automationsOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
    });
    useStandaloneRouteStore.setState({ debugModalOpen: false });
    const view = render(<ShortcutHarness />);
    try {
      const press = (target: EventTarget = window) => {
        const event = new KeyboardEvent("keydown", { key: "d", code: "KeyD", ctrlKey: true, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event;
      };
      expect(press().defaultPrevented).toBe(true);
      await waitFor(() => expect(useStandaloneRouteStore.getState().debugModalOpen).toBe(true));
      // App renders the open DebugModal as an aria-modal dialog; the chord must still close it.
      view.rerender(<><ShortcutHarness /><div role="dialog" aria-modal="true" data-testid="open-debug-dialog" /></>);
      expect(press().defaultPrevented).toBe(true);
      await waitFor(() => expect(useStandaloneRouteStore.getState().debugModalOpen).toBe(false));
    } finally {
      useStandaloneRouteStore.setState({ debugModalOpen: false });
      platform.mockRestore();
    }
  });

  it("F142: switches focus between the main chat and side chat composers with Ctrl+/ on macOS", async () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    window.__MINICODE_RUNTIME__ = undefined;
    useAppStore.setState({
      appMode: "cowork",
      settingsOpen: false, shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
      commandPaletteOpen: false, modelsOpen: false, quickOpenVisible: false,
      projectsOpen: false, agentEditorOpen: false, pullRequestsOpen: false, taskRunnerOpen: false,
      testExplorerOpen: false, projectEditTarget: null, automationsOpen: false,
      shortcutBindings: getDefaultShortcutBindings(),
    });
    render(<><ShortcutHarness /><div className="side-chat-panel"><textarea aria-label="Side composer" /></div><div className="chat-pane"><textarea aria-label="Main composer" /></div></>);
    try {
      const main = screen.getByRole("textbox", { name: "Main composer" });
      const side = screen.getByRole("textbox", { name: "Side composer" });
      main.focus();
      const press = () => {
        const event = new KeyboardEvent("keydown", { key: "/", code: "Slash", ctrlKey: true, bubbles: true, cancelable: true });
        (document.activeElement as HTMLElement).dispatchEvent(event);
        return event;
      };
      expect(press().defaultPrevented).toBe(true);
      await waitFor(() => expect(document.activeElement).toBe(side));
      expect(press().defaultPrevented).toBe(true);
      await waitFor(() => expect(document.activeElement).toBe(main));
    } finally {
      platform.mockRestore();
    }
  });

  it("F147: routes openModelPicker, openRecentModels, openProjectPicker and openEnvironmentPicker chords to their composer owners", async () => {
    window.__MINICODE_RUNTIME__ = undefined;
    useAppStore.setState({
      appMode: "cowork",
      conversationId: "conv-shortcut-picker", workingDirectory: "/repo", skillsMarketplaceOpen: false,
      settingsOpen: false, shortcutsHelpOpen: false, liveArtifactsOpen: false, commandPaletteOpen: false, modelsOpen: false,
      quickOpenVisible: false, pendingConversationSwitchId: null, projectsOpen: false, agentEditorOpen: false,
      pullRequestsOpen: false, taskRunnerOpen: false, testExplorerOpen: false, projectEditTarget: null, automationsOpen: false,
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
    });
    const modelMenus: Array<{ view?: string } | undefined> = [];
    const projectPickers = vi.fn();
    const environmentPickers = vi.fn();
    const onModel = (event: Event) => modelMenus.push((event as CustomEvent<{ view?: string } | undefined>).detail);
    document.addEventListener("open-model-menu", onModel);
    window.addEventListener("composer:open-project-picker", projectPickers);
    window.addEventListener("composer:open-environment-picker", environmentPickers);
    render(<ShortcutHarness />);
    try {
      const press = (init: KeyboardEventInit) => {
        const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      };
      press({ key: "m", code: "KeyM", ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(modelMenus).toHaveLength(1));
      expect(modelMenus[0]).toBeNull();
      press({ key: "m", code: "KeyM", altKey: true });
      await waitFor(() => expect(modelMenus).toHaveLength(2));
      expect(modelMenus[1]).toMatchObject({ view: "advanced" });
      press({ key: "o", code: "KeyO", ctrlKey: true, altKey: true, shiftKey: true });
      await waitFor(() => expect(projectPickers).toHaveBeenCalledTimes(1));
      press({ key: "e", code: "KeyE", ctrlKey: true, altKey: true, shiftKey: true });
      await waitFor(() => expect(environmentPickers).toHaveBeenCalledTimes(1));
    } finally {
      document.removeEventListener("open-model-menu", onModel);
      window.removeEventListener("composer:open-project-picker", projectPickers);
      window.removeEventListener("composer:open-environment-picker", environmentPickers);
    }
  });
});

describe("F150 configurable Codex command bindings", () => {
  const clearOverlays = () => ({
    appMode: "cowork" as const, settingsOpen: false, settingsTab: "general" as const, shortcutsHelpOpen: false,
    skillsMarketplaceOpen: false, liveArtifactsOpen: false, commandPaletteOpen: false, modelsOpen: false,
    quickOpenVisible: false, pendingConversationSwitchId: null, projectsOpen: false, agentEditorOpen: false,
    pullRequestsOpen: false, taskRunnerOpen: false, testExplorerOpen: false, projectEditTarget: null, automationsOpen: false,
    conversationId: "conv-f150", workingDirectory: "/repo",
  });
  const press = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    window.dispatchEvent(event);
    return event;
  };

  it("opens the keyboard shortcuts settings page through the keyboardShortcuts command", () => {
    window.__MINICODE_RUNTIME__ = undefined;
    useAppStore.setState({ ...clearOverlays(),
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, keyboardShortcuts: ["Ctrl+Alt+K"] } });
    render(<ShortcutHarness />);
    try {
      const event = press({ key: "k", code: "KeyK", ctrlKey: true, altKey: true });
      expect(event.defaultPrevented).toBe(true);
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "shortcuts" });
    } finally {
      useAppStore.setState({ settingsOpen: false });
    }
  });

  it("closes the active desktop window through closeWindow and leaves the closeTab chord to tabs", () => {
    const close = vi.fn(async () => {});
    window.__MINICODE_RUNTIME__ = { desktop: { windowControls: { close } } } as never;
    useAppStore.setState({ ...clearOverlays(),
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, closeTab: [], closeWindow: ["Ctrl+Alt+W"] } });
    render(<ShortcutHarness />);
    try {
      const event = press({ key: "w", code: "KeyW", ctrlKey: true, altKey: true });
      expect(event.defaultPrevented).toBe(true);
      expect(close).toHaveBeenCalledExactlyOnceWith("keyboard");
    } finally {
      window.__MINICODE_RUNTIME__ = undefined;
    }
  });

  it("dispatches composer.queue and composer.steer to the composer owner", async () => {
    window.__MINICODE_RUNTIME__ = undefined;
    const queue = vi.fn();
    const steer = vi.fn();
    window.addEventListener("composer:submit-queue", queue);
    window.addEventListener("composer:submit-steer", steer);
    useAppStore.setState({ ...clearOverlays(),
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, "composer.queue": ["Alt+F7"], "composer.steer": ["Alt+F8"] } });
    render(<ShortcutHarness />);
    try {
      expect(press({ key: "F7", code: "F7", altKey: true }).defaultPrevented).toBe(true);
      expect(press({ key: "F8", code: "F8", altKey: true }).defaultPrevented).toBe(true);
      await waitFor(() => expect(queue).toHaveBeenCalledOnce());
      await waitFor(() => expect(steer).toHaveBeenCalledOnce());
    } finally {
      window.removeEventListener("composer:submit-queue", queue);
      window.removeEventListener("composer:submit-steer", steer);
    }
  });
});
