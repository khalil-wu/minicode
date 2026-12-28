// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({ matches: false, media: "", onchange: null,
      addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
});

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(async () => ({ type: "command.result", level: "success", data: {} })),
  sendConversationDeleteCommand: vi.fn(async () => true),
  commandResultSucceeded: (result: { level: string }) => result.level === "success",
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

import { SelectMenu } from "../components/SelectMenu";
import { ShortcutsTab } from "../overlays/ShortcutsTab";
import { DEFAULT_SHORTCUT_BINDINGS, getDefaultShortcutBindings, nativeMenuBindings } from "../lib/keyboard-shortcuts";
import { initialShortcutBindings, LS } from "../stores/shared-helpers";
import { useAppStore } from "../stores";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";

const ShortcutHarness = () => { useKeyboardShortcuts(); return null; };
const LanguageMenu = ({ onValueChange }: { onValueChange: (value: string) => void }) => (
  <SelectMenu ariaLabel="Language" className="settings-select" value="zh-CN" onValueChange={onValueChange}
    search={{ placeholder: "Search languages", actionValue: "auto", matches: (value, query) => value.includes(query) }}>
    <option value="auto">Auto detect</option><option value="en-US">English</option><option value="zh-CN">简体中文</option>
  </SelectMenu>
);

beforeEach(() => {
  window.__MINICODE_RUNTIME__ = undefined;
  useAppStore.setState({ appMode: "cowork", settingsOpen: true, settingsTab: "general", shortcutsHelpOpen: false,
    quickOpenVisible: false, commandPaletteOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false,
    automationsOpen: false, agentEditorOpen: false, projectsOpen: false, runtimeCapabilities: null,
    conversationId: null, activeConversationDraftId: null, pendingConversationSwitchId: null, workingDirectory: "",
    draft: "Keep the unsent draft", shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
});
afterEach(() => {
  cleanup();
  window.__MINICODE_RUNTIME__ = undefined;
  localStorage.removeItem(LS.shortcutBindings);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("platform shortcut routing through actual menu and recorder inputs", () => {
  it("dispatches macOS file navigation once, preserving zoom, composition and recording", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    useAppStore.setState({ settingsOpen: false, shortcutBindings: getDefaultShortcutBindings() });
    const back = vi.fn(), forward = vi.fn();
    window.addEventListener("editor:navigate-back", back);
    window.addEventListener("editor:navigate-forward", forward);
    try {
      render(<><input aria-label="Editor" /><ShortcutHarness /></>);
      const input = screen.getByRole("textbox", { name: "Editor" });
      const minus = { key: "-", code: "Minus", ctrlKey: true };
      expect(fireEvent.keyDown(input, { ...minus, isComposing: true })).toBe(true);
      input.dataset.shortcutRecording = "true";
      expect(fireEvent.keyDown(input, minus)).toBe(true);
      delete input.dataset.shortcutRecording;
      expect(fireEvent.keyDown(input, minus)).toBe(false);
      expect(fireEvent.keyDown(input, { ...minus, key: "_", shiftKey: true })).toBe(false);
      await waitFor(() => expect(forward).toHaveBeenCalledTimes(1));
      expect(back).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(input, { ...minus, ctrlKey: false, metaKey: true })).toBe(false);
      expect(execute).toHaveBeenCalledExactlyOnceWith("zoomOut");
      act(() => { useAppStore.getState().updateShortcutBinding("editorNavigateBack", { type: "clear" }); });
      expect(fireEvent.keyDown(input, minus)).toBe(true);
      expect(useAppStore.getState().draft).toBe("Keep the unsent draft");
    } finally {
      window.removeEventListener("editor:navigate-back", back);
      window.removeEventListener("editor:navigate-forward", forward);
    }
  });

  it("lets macOS Control+P reach the language list while Command+P opens Files", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const change = vi.fn();
    render(<><LanguageMenu onValueChange={change} /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "Language，当前：简体中文" }));
    const input = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    const list = screen.getByRole("listbox", { name: "Language" });
    const english = within(list).getByRole("option", { name: "English" });
    const chinese = within(list).getByRole("option", { name: "简体中文" });
    fireEvent.pointerMove(chinese);
    expect(input.getAttribute("aria-activedescendant")).toBe(chinese.id);
    fireEvent.keyDown(input, { key: "p", code: "KeyP", ctrlKey: true });
    expect(input.getAttribute("aria-activedescendant")).toBe(english.id);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, quickOpenVisible: false, draft: "Keep the unsent draft" });
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "p", code: "KeyP", metaKey: true });
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, quickOpenVisible: true, draft: "Keep the unsent draft" });
  });

  it("dispatches the macOS file chord once through the native menu after local Control navigation", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    render(<><LanguageMenu onValueChange={vi.fn()} /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "Language，当前：简体中文" }));
    const input = screen.getByRole("combobox", { name: "Search languages" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.pointerMove(screen.getByRole("option", { name: "简体中文" }));
    fireEvent.keyDown(input, { key: "p", code: "KeyP", ctrlKey: true });
    expect(execute).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "p", code: "KeyP", metaKey: true });
    expect(execute).toHaveBeenCalledExactlyOnceWith("globalSearch");
  });

  it("records macOS Control without turning it into Command or reporting a file-search conflict", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    useAppStore.setState({ settingsTab: "shortcuts" });
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "p", code: "KeyP", ctrlKey: true });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "编辑 设置" })).toBeNull();
    const restored = initialShortcutBindings();
    expect(restored.settings).toEqual(["Ctrl+P"]);
    expect(nativeMenuBindings(restored).settings).toEqual(["Ctrl+P"]);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, quickOpenVisible: false, draft: "Keep the unsent draft" });
    expect(document.querySelector('[data-shortcut-id="settings"] kbd')?.textContent).toBe("⌃P");
  });

  it("finds a real terminal chord and cancels its reassignment without changing either owner", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    useAppStore.setState({ settingsTab: "shortcuts" });
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "按键搜索" }));
    const input = screen.getByRole("textbox", { name: "捕获搜索快捷键" });
    input.focus();
    fireEvent.keyDown(input, { key: "`", code: "Backquote", ctrlKey: true });
    expect(screen.getByRole("button", { name: "编辑 打开终端" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "编辑 设置" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "按键搜索" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "`", code: "Backquote", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "重新分配 Ctrl+`" });
    expect(within(dialog).getByText("打开终端")).toBeTruthy();
    expect(within(dialog).getByText("设置")).toBeTruthy();
    expect(dialog.querySelector("kbd")?.textContent).toBe("Ctrl+`");
    const cancel = within(dialog).getByRole("button", { name: "取消" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "编辑 设置" })));
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma"]);
    expect(useAppStore.getState().shortcutBindings.terminal).toEqual(["Ctrl+Backquote"]);
    expect(useAppStore.getState().shortcutKeymap).toEqual([]);
  });

  it("confirms an exact reassignment atomically and restores focus to its new binding", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    useAppStore.setState({ settingsTab: "shortcuts" });
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "`", code: "Backquote", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "重新分配 Ctrl+`" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "重新分配" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "编辑 设置" })));
    expect(useAppStore.getState().shortcutBindings).toMatchObject({ settings: ["Ctrl+Backquote"], terminal: [] });
    expect(initialShortcutBindings()).toMatchObject({ settings: ["Ctrl+Backquote"], terminal: [] });
    expect(document.querySelector('[data-shortcut-id="settings"] kbd')?.textContent).toBe("Ctrl+`");
    expect(useAppStore.getState().draft).toBe("Keep the unsent draft");
  });

  it("uses Shift-click to append while ordinary clicks replace and retains the text query", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    useAppStore.setState({ settingsTab: "shortcuts" });
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    const search = screen.getByRole("textbox", { name: "搜索键盘快捷键" });
    fireEvent.change(search, { target: { value: "设置" } });
    const pencil = screen.getByRole("button", { name: "编辑 设置" });
    fireEvent.mouseEnter(pencil, { shiftKey: true });
    expect(pencil.getAttribute("title")).toBe("为 设置 创建快捷键");
    fireEvent.click(pencil, { shiftKey: true });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "p", code: "KeyP", ctrlKey: true });
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma", "Ctrl+P"]);
    expect(search.getAttribute("value")).toBe("设置");
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "q", code: "KeyQ", ctrlKey: true });
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma", "Ctrl+Q"]);
    expect(search.getAttribute("value")).toBe("设置");
  });

  it("waits exactly one second for a bare first chord and commits a second chord as a sequence", () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    useAppStore.setState({ settingsTab: "shortcuts" });
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    const capture = screen.getByRole("textbox", { name: "编辑 设置" });
    fireEvent.keyDown(capture, { key: "Shift", code: "ShiftLeft", shiftKey: true });
    expect(capture.getAttribute("value")).toBe("请按快捷键");
    fireEvent.keyDown(capture, { key: "a", code: "KeyA" });
    expect(capture.getAttribute("value")).toBe("A …");
    act(() => vi.advanceTimersByTime(999));
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma"]);
    act(() => vi.advanceTimersByTime(1));
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["A"]);
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "a", code: "KeyA" });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "b", code: "KeyB" });
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["A B"]);
    act(() => vi.advanceTimersByTime(1000));
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["A B"]);
  });

  it("cancels bare Escape, binds modified Escape and binds Delete and Backspace without clearing the action", () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    useAppStore.setState({ settingsTab: "shortcuts" });
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "a", code: "KeyA" });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "Escape", code: "Escape" });
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "编辑 设置" }));
    act(() => vi.advanceTimersByTime(1000));
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma"]);
    for (const [key, ctrlKey, expected] of [["Escape", true, "Mod+Escape"], ["Delete", false, "Delete"], ["Backspace", false, "Backspace"]] as const) {
      fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
      fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key, code: key, ctrlKey });
      if (!ctrlKey) act(() => vi.advanceTimersByTime(1000));
      expect(useAppStore.getState().shortcutBindings.settings).toEqual([expected]);
    }
    expect(useAppStore.getState().draft).toBe("Keep the unsent draft");
  });

  it("sets an unassigned action and leaves a fixed Find conflict in the local capture control", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    useAppStore.setState({ settingsTab: "shortcuts" });
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "设置 删除聊天 快捷键" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 删除聊天" }), { key: "y", code: "KeyY", ctrlKey: true, altKey: true });
    expect(useAppStore.getState().shortcutBindings.deleteChat).toEqual(["Mod+Alt+Y"]);
    fireEvent.click(screen.getByRole("button", { name: "编辑 设置" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 设置" }), { key: "f", code: "KeyF", ctrlKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("textbox", { name: "编辑 设置" }).getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector(".settings-shortcut-capture-conflict")?.textContent).toContain("查找");
    expect(useAppStore.getState().shortcutBindings.settings).toEqual(["Mod+Comma"]);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
  });

  it("searches an ordered sequence by its keystrokes and lets Escape return to text search", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    useAppStore.setState({ settingsTab: "shortcuts" });
    useAppStore.getState().setShortcutBinding("newProjectlessTask", "A Mod+Comma");
    render(<><ShortcutsTab /><ShortcutHarness /></>);
    fireEvent.click(screen.getByRole("button", { name: "按键搜索" }));
    const search = screen.getByRole("textbox", { name: "捕获搜索快捷键" });
    expect(document.activeElement).toBe(search);
    fireEvent.keyDown(search, { key: "a", code: "KeyA" });
    expect(screen.getByRole("button", { name: "编辑 新建独立聊天" })).toBeTruthy();
    fireEvent.keyDown(search, { key: ",", code: "Comma", ctrlKey: true });
    expect(search.getAttribute("value")).toBe("A Ctrl+,");
    expect(document.querySelectorAll(".settings-shortcut-row")).toHaveLength(1);
    fireEvent.keyDown(search, { key: "Escape", code: "Escape" });
    expect(screen.getByRole("textbox", { name: "搜索键盘快捷键" }).getAttribute("value")).toBe("");
    expect(screen.getByRole("button", { name: "按键搜索" }).getAttribute("aria-pressed")).toBe("false");
  });
});

describe("browser history shortcuts", () => {
  const setup = (platform: string) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    useAppStore.setState({ settingsOpen: false, shortcutBindings: getDefaultShortcutBindings() });
    render(<><ShortcutHarness /><input aria-label="Address" /><button>Tab</button></>);
    return { execute, address: screen.getByRole("textbox"), tab: screen.getByRole("button") };
  };

  it.each(["MacIntel", "Win32", "Linux x86_64"])("leaves address editing to %s and routes history after focus moves", platform => {
    const { execute, address, tab } = setup(platform);
    const modifier = platform === "MacIntel" ? { metaKey: true } : { altKey: true };
    const back = { key: "ArrowLeft", code: "ArrowLeft", ...modifier };
    const forward = { key: "ArrowRight", code: "ArrowRight", ...modifier };
    address.focus();
    expect(fireEvent.keyDown(address, back)).toBe(true);
    expect(fireEvent.keyDown(address, forward)).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    tab.focus();
    expect(fireEvent.keyDown(tab, back)).toBe(false);
    expect(fireEvent.keyDown(tab, forward)).toBe(false);
    expect(execute.mock.calls).toEqual([["browserBack"], ["browserForward"]]);
  });

  it("yields a rebound browser shortcut to selection without blocking app history on the former key", () => {
    const { execute, address, tab } = setup("MacIntel");
    useAppStore.getState().updateShortcutBinding("browserForward", { type: "set", accelerator: "Mod+Shift+ArrowRight" });
    useAppStore.getState().setShortcutBinding("navigateForward", "Mod+ArrowRight");
    const arrow = { key: "ArrowRight", code: "ArrowRight", metaKey: true };
    address.focus();
    expect(fireEvent.keyDown(address, { ...arrow, shiftKey: true })).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(address, arrow)).toBe(false);
    tab.focus();
    expect(fireEvent.keyDown(tab, { ...arrow, shiftKey: true })).toBe(false);
    expect(execute.mock.calls).toEqual([["navigateForward"], ["browserForward"]]);
  });
});

describe("ordered runtime shortcut sequences", () => {
  const chord = (key: string, code: string, ctrlKey = false, target: EventTarget = window) => {
    const event = new KeyboardEvent("keydown", { key, code, ctrlKey, bubbles: true, cancelable: true });
    act(() => { target.dispatchEvent(event); });
    return event;
  };
  const setup = (binding = "A Mod+Comma") => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    useAppStore.setState({ settingsOpen: false });
    useAppStore.getState().setShortcutBinding("newProjectlessTask", binding);
    return execute;
  };

  it("dispatches only the completed action when its last chord is another action's single binding", () => {
    const execute = setup();
    render(<ShortcutHarness />);
    expect(chord("a", "KeyA").defaultPrevented).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    chord(",", "Comma", true);
    expect(execute).toHaveBeenCalledExactlyOnceWith("newProjectlessTask");
  });

  it("expires at one second and retries a mismatched chord as a new first chord", () => {
    vi.useFakeTimers();
    const execute = setup();
    render(<ShortcutHarness />);
    chord("a", "KeyA");
    act(() => vi.advanceTimersByTime(1000));
    chord(",", "Comma", true);
    expect(execute).toHaveBeenCalledExactlyOnceWith("settings");
    execute.mockClear();
    chord("a", "KeyA");
    chord("a", "KeyA");
    chord("Shift", "ShiftLeft");
    chord(",", "Comma", true);
    expect(execute).toHaveBeenCalledExactlyOnceWith("newProjectlessTask");
  });

  it.each(["binding", "selection", "pending", "draft", "mode", "workspace", "settings", "blur"] as const)("clears a pending sequence after its %s context changes", change => {
    const execute = setup("A B");
    render(<ShortcutHarness />);
    chord("a", "KeyA");
    act(() => {
      if (change === "binding") useAppStore.getState().setShortcutBinding("newProjectlessTask", "A C");
      if (change === "selection") useAppStore.setState({ conversationId: "B" });
      if (change === "pending") useAppStore.setState({ pendingConversationSwitchId: "B" });
      if (change === "draft") useAppStore.setState({ activeConversationDraftId: "draft-B" });
      if (change === "mode") useAppStore.setState({ appMode: "code" });
      if (change === "workspace") useAppStore.setState({ workingDirectory: "C:/B" });
      if (change === "settings") useAppStore.setState({ settingsOpen: true });
      if (change === "blur") window.dispatchEvent(new Event("blur"));
    });
    expect(chord("b", "KeyB").defaultPrevented).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep the unsent draft");
  });

  it.each(["input", "textarea", "contenteditable", "composer", "terminal"] as const)("leaves bare keys and sequence typing with the actual %s target", kind => {
    const execute = setup("A B");
    render(<><ShortcutHarness />{kind === "input" ? <input /> : kind === "textarea" ? <textarea />
      : <div contentEditable={kind === "contenteditable"} data-composer-input={kind === "composer" ? "true" : undefined} className={kind === "terminal" ? "xterm" : undefined} />}</>);
    const target = document.querySelector("input,textarea,div[contenteditable]")!;
    expect(chord("a", "KeyA", false, target).defaultPrevented).toBe(false);
    expect(chord("b", "KeyB", false, target).defaultPrevented).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(chord(",", "Comma", true, target).defaultPrevented).toBe(true);
    expect(execute).toHaveBeenCalledExactlyOnceWith("settings");
  });
});
