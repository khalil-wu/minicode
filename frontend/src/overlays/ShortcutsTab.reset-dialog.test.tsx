/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShortcutsTab } from "./ShortcutsTab";
import { useAppStore } from "../stores";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import * as shortcutCatalog from "../lib/keyboard-shortcuts";
import { initialShortcutBindings, LS } from "../stores/shared-helpers";

vi.mock("../desktop/runtime", async (load) => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => Boolean(window.__MINICODE_RUNTIME__?.desktop?.platformInfo?.isDesktop),
  desktop: () => window.__MINICODE_RUNTIME__?.desktop ?? null,
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
  act(() => {
    useAppStore.setState({
      shortcutKeymap: [],
      shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
      appMode: "cowork",
    });
    expect(useAppStore.getState().setShortcutBinding("newWindow", "F8").ok).toBe(true);
  });
});

afterEach(() => {
  cleanup();
  document.querySelectorAll("[data-shortcut-reset-toolbar]").forEach((host) => host.remove());
  document.querySelectorAll(".mc-service-dialog-backdrop").forEach((el) => el.parentElement?.remove());
  localStorage.clear();
  vi.restoreAllMocks();
});

const createToolbarHost = () => {
  const host = document.createElement("div");
  host.dataset.shortcutResetToolbar = "true";
  document.body.append(host);
  return host;
};

it("groups by the native command and preserves section order when switching modes", () => {
  const { container } = render(<ShortcutsTab active />);
  const categories = screen.getByRole("group", { name: "快捷键分类" });
  const labels = ["聊天", "语音", "导航", "浏览器", "编程", "其他"];
  expect(within(categories).getAllByRole("button").map(button => button.textContent)).toEqual(["全部", ...labels]);
  expect(screen.getAllByRole("heading", { level: 2 }).map(h => h.textContent)).toEqual(labels);
  const ids = (section: string) => Array.from(container.querySelectorAll<HTMLElement>(
    `[data-shortcut-section="${section}"] [data-shortcut-id]`,
  ), row => row.dataset.shortcutId);
  expect(ids("thread").slice(0, 7)).toEqual(["newConversation", "temporaryChat", "newProjectlessTask", "openSideChat",
    "forkThread", "composerSubmitInBackground", "composerSubmit"]);
  expect(ids("voice")).toEqual(["composerToggleDictation", "composerStartVoiceMode"]);
  expect(ids("navigation").slice(0, 6)).toEqual(["leftSidebar", "commandPalette", "navigateBack", "navigateForward", "spotlightSearch", "browserTab"]);
  expect(ids("navigation").slice(-3)).toEqual(["switchToMode1", "switchToMode3", "switchToMode2"]);
  expect(ids("browser")).toEqual(["browserAddress", "browserBack", "browserForward", "browserReload", "browserHardReload", "browserBookmarkPage", "browserToggleAnnotationMode"]);
  expect(ids("other")).not.toContain("browserBack");
  expect(ids("other")).not.toContain("browserForward");
  expect(ids("coding").slice(0, 4)).toEqual(["terminal", "openReviewTab", "toggleReviewTab", "globalSearch"]);
  expect(ids("coding")).not.toContain("goToLine");
  fireEvent.click(within(categories).getByRole("button", { name: "编程" }));
  act(() => useAppStore.setState({ appMode: "code" }));
  expect(ids("coding")).toContain("goToLine");
  expect(screen.getByRole("heading").textContent).toBe("编程");
  expect(container.querySelector(".settings-shortcut-dictation-row")).toBeNull();
});

it("hides unavailable shortcut sections while retaining available sections for an empty search result", () => {
  const desktopOnly = shortcutCatalog.isDesktopOnlyShortcut;
  vi.spyOn(shortcutCatalog, "isDesktopOnlyShortcut").mockImplementation(action =>
    action === "composerToggleDictation" || action === "composerStartVoiceMode" || desktopOnly(action));
  const { container } = render(<ShortcutsTab active />);
  const categories = screen.getByRole("group", { name: "快捷键分类" });
  expect(within(categories).queryByTestId("shortcuts-group-tab-voice")).toBeNull();
  expect(screen.queryByText("语音听写触发方式")).toBeNull();
  const navigation = within(categories).getByTestId("shortcuts-group-tab-navigation");
  expect(within(categories).getByTestId("shortcuts-group-tab-other")).toBeTruthy();

  fireEvent.click(navigation);
  const search = screen.getByRole("textbox", { name: "搜索键盘快捷键" });
  fireEvent.change(search, { target: { value: "no-such-shortcut-9fc824" } });
  expect(navigation.getAttribute("aria-pressed")).toBe("true");
  expect(within(categories).getByTestId("shortcuts-group-tab-other")).toBeTruthy();
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("导航");
  expect(screen.getByText("没有匹配的快捷键")).toBeTruthy();
  fireEvent.click(within(categories).getByRole("button", { name: "全部" }));
  expect(screen.queryByRole("heading")).toBeNull();
  expect(screen.getByText("没有匹配的快捷键")).toBeTruthy();
  fireEvent.click(navigation);

  fireEvent.change(search, { target: { value: "" } });
  expect(container.querySelector('[data-shortcut-id="toggleChatFocus"]')).toBeTruthy();
});

it.each(["replace", "append"] as const)("keeps %s capture open when another slot of the same command already owns the key", async mode => {
  const checkConflicts = vi.fn().mockResolvedValue({ conflicts: [] });
  const previous = window.__MINICODE_RUNTIME__;
  window.__MINICODE_RUNTIME__ = { ...previous, desktop: {
    ...previous?.desktop, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    shortcuts: { checkConflicts },
  } as never };
  try {
    const saved = localStorage.getItem(LS.shortcutBindings);
    const original = ["Mod+K", "Mod+Shift+P"];
    const view = render(<ShortcutsTab active />);
    const row = view.container.querySelector<HTMLElement>('[data-shortcut-id="commandPalette"]')!;
    const begin = () => {
      fireEvent.click(row.querySelector(mode === "replace" ? ".settings-shortcut-edit button" : ".settings-shortcut-append")!);
      return within(row).getByRole("textbox");
    };
    // Replacing K with the second slot must not merge them. Appending K
    // from its own plus button must also check the original slot.
    const modifier = navigator.platform.startsWith("Mac") ? { metaKey: true } : { ctrlKey: true };
    const duplicate = mode === "replace" ? { key: "P", code: "KeyP", shiftKey: true } : { key: "k", code: "KeyK" };
    const input = begin();
    fireEvent.keyDown(input, { ...modifier, ...duplicate, repeat: true });
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    fireEvent.keyDown(input, { ...modifier, ...duplicate });
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toContain("命令面板");
    expect(checkConflicts).not.toHaveBeenCalled();
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(original);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe(saved);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(within(row).queryByRole("textbox")).toBeNull();
    expect(initialShortcutBindings().commandPalette).toEqual(original);

    const retry = begin();
    fireEvent.keyDown(retry, { ...modifier, ...duplicate });
    fireEvent.keyDown(retry, { key: "7", code: "Digit7", altKey: true, shiftKey: true });
    await waitFor(() => expect(within(row).queryByRole("textbox")).toBeNull());
    expect(checkConflicts).toHaveBeenCalledTimes(1);
    const expected = mode === "replace" ? ["Alt+Shift+Digit7", original[1]] : [...original, "Alt+Shift+Digit7"];
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(expected);
    expect(initialShortcutBindings().commandPalette).toEqual(expected);
  } finally {
    window.__MINICODE_RUNTIME__ = previous;
  }
});

it("keeps the reset confirmation dialog open with inline error on storage failure, supports Escape/cancel, and closes on direct retry success", async () => {
  const seededStorage = localStorage.getItem(LS.shortcutBindings);
  expect(seededStorage).toContain("F8");

  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const originalSetItem = Storage.prototype.setItem;
  let failEmptyReset = true;
  const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
    if (failEmptyReset && key === LS.shortcutBindings && value === "[]") {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    return originalSetItem.call(this, key, value);
  });

  const host = createToolbarHost();
  try {
    render(<ShortcutsTab active toolbarHost={host} />);

    // Open reset dialog
    fireEvent.click(await within(host).findByRole("button", { name: "全部重置为默认值" }));
    const dialog = await screen.findByRole("dialog", { name: "重置所有键盘快捷键？" });

    // First confirm fails: same dialog stays open and shows the error inside the dialog
    fireEvent.click(within(dialog).getByRole("button", { name: "全部重置" }));
    const inlineError = await within(dialog).findByRole("alert");
    expect(inlineError.textContent).toBe("无法保存快捷键更改，请检查存储空间后重试。");
    expect(screen.getByRole("dialog", { name: "重置所有键盘快捷键？" })).toBe(dialog);
    expect(useAppStore.getState().shortcutBindings.newWindow).toEqual(["F8"]);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe(seededStorage);

    // Pressing Escape cancels and preserves F8
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重置所有键盘快捷键？" })).toBeNull());
    expect(useAppStore.getState().shortcutBindings.newWindow).toEqual(["F8"]);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe(seededStorage);

    // Reopen, fail once, then restore storage and retry directly in the SAME open dialog
    fireEvent.click(within(host).getByRole("button", { name: "全部重置为默认值" }));
    const retryDialog = await screen.findByRole("dialog", { name: "重置所有键盘快捷键？" });
    fireEvent.click(within(retryDialog).getByRole("button", { name: "全部重置" }));
    await within(retryDialog).findByRole("alert");
    expect(screen.getByRole("dialog", { name: "重置所有键盘快捷键？" })).toBe(retryDialog);

    failEmptyReset = false;
    fireEvent.click(within(retryDialog).getByRole("button", { name: "全部重置" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重置所有键盘快捷键？" })).toBeNull());
    expect(useAppStore.getState().shortcutBindings.newWindow).toEqual(DEFAULT_SHORTCUT_BINDINGS.newWindow);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe("[]");
  } finally {
    setItemSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  }
});

it.each(["escape", "blur", "hidden", "new input", "unmount", "new keymap", "retry"])(
  "rejects stale native shortcut checks after %s",
  async reason => {
    let release!: (result: { conflicts: unknown[] }) => void;
    const checkConflicts = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ conflicts: [] });
    const previous = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = { ...previous, desktop: {
      ...previous?.desktop, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
      shortcuts: { checkConflicts },
    } as never };
    try {
      const view = render(<ShortcutsTab />);
      const row = view.container.querySelector<HTMLElement>('[data-shortcut-id="browserBack"]')!;
      const begin = () => {
        fireEvent.click(row.querySelector(".settings-shortcut-edit button")!);
        return within(row).getByRole("textbox");
      };
      const original = useAppStore.getState().shortcutBindings.browserBack;
      const input = begin();
      const key = { key: "7", code: "Digit7", altKey: true, shiftKey: true };
      fireEvent.keyDown(input, key);
      expect(checkConflicts).toHaveBeenCalledTimes(1);
      if (reason === "escape") fireEvent.keyDown(input, { key: "Escape" });
      if (reason === "blur") fireEvent.blur(input);
      if (reason === "hidden") view.rerender(<ShortcutsTab active={false} />);
      if (reason === "new input") {
        fireEvent.keyDown(input, { key: "Escape" });
        begin();
      }
      if (reason === "unmount") view.unmount();
      if (reason === "new keymap") act(() => {
        expect(useAppStore.getState().setShortcutBinding("browserBack", "Alt+Shift+Digit8").ok).toBe(true);
      });
      if (reason === "retry") {
        fireEvent.keyDown(input, { ...key, key: "8", code: "Digit8" });
        await waitFor(() => expect(useAppStore.getState().shortcutBindings.browserBack).toContain("Alt+Shift+Digit8"));
      }
      const stored = localStorage.getItem(LS.shortcutBindings);
      await act(async () => release({ conflicts: [] }));
      expect(localStorage.getItem(LS.shortcutBindings)).toBe(stored);
      expect(useAppStore.getState().shortcutBindings.browserBack).toEqual(
        reason === "new keymap" || reason === "retry" ? ["Alt+Shift+Digit8"] : original);
      if (reason === "new input") expect(within(row).getByRole("textbox")).toBe(document.activeElement);
    } finally {
      window.__MINICODE_RUNTIME__ = previous;
    }
  },
);

it("keeps shortcut recording available when desktop conflict checks fail and retries without persisting a rejected chord", async () => {
  const previous = window.__MINICODE_RUNTIME__;
  const checkConflicts = vi.fn().mockRejectedValueOnce(new Error("native unavailable"))
    .mockResolvedValueOnce({}).mockResolvedValue({ conflicts: [] });
  window.__MINICODE_RUNTIME__ = { ...previous, desktop: {
    ...previous?.desktop, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    shortcuts: { checkConflicts },
  } as never };
  try {
    const { container } = render(<ShortcutsTab />);
    const row = container.querySelector<HTMLElement>('[data-shortcut-id="browserBack"]')!;
    const stored = localStorage.getItem(LS.shortcutBindings);
    fireEvent.click(row.querySelector(".settings-shortcut-edit button")!);
    const input = within(row).getByRole("textbox");
    const press = () => fireEvent.keyDown(input, { key: "7", code: "Digit7", altKey: true, shiftKey: true });
    for (let attempt = 0; attempt < 2; ++attempt) {
      await act(async () => { press(); });
      expect(within(row).getByRole("alert").textContent).toBe("更新快捷键失败");
      expect(document.activeElement).toBe(input);
      expect(localStorage.getItem(LS.shortcutBindings)).toBe(stored);
    }
    await act(async () => { press(); });
    expect(within(row).queryByRole("alert")).toBeNull();
    expect(within(row).queryByRole("textbox")).toBeNull();
    expect(useAppStore.getState().shortcutBindings.browserBack).toContain("Alt+Shift+Digit7");
  } finally {
    window.__MINICODE_RUNTIME__ = previous;
  }
});

it("W10FW9A-04: filters desktop shortcut conflicts by candidate chord and pairs, avoiding false rollback for leftSidebar/saveAllFiles", async () => {
  const checkConflicts = vi.fn(async () => ({
    conflicts: [
      // Unrelated chord conflict between default leftSidebar (toggleSidebar) and saveAllFiles
      {
        binding: "CmdOrCtrl+Shift+S",
        actions: ["toggleSidebar", "saveAllFiles"],
        pairs: [["toggleSidebar", "saveAllFiles"]],
      },
      // Genuine conflict only when candidate is Alt+Shift+9
      {
        binding: "Alt+Shift+9",
        actions: ["toggleSidebar", "newWindow"],
        pairs: [["toggleSidebar", "newWindow"]],
      },
    ],
    coexistenceGroups: [],
  }));
  const prevRuntime = window.__MINICODE_RUNTIME__;
  window.__MINICODE_RUNTIME__ = {
    ...(prevRuntime ?? {}),
    desktop: {
      ...(prevRuntime?.desktop ?? {}),
      platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
      shortcuts: { checkConflicts },
    } as never,
  };
  useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
  try {
    const { container } = render(<ShortcutsTab />);
    const row = container.querySelector('[data-shortcut-id="leftSidebar"]') as HTMLElement;
    expect(row).toBeTruthy();

    // Replacing with non-conflicting Alt+Shift+7 succeeds (ignores unrelated CmdOrCtrl+Shift+S toggleSidebar<->saveAllFiles entry)
    const editBtn = within(row).getAllByRole("button", { name: /编辑|设置/ })[0];
    fireEvent.click(editBtn);
    const captureInput = within(row).getByRole("textbox", { name: /编辑 切换侧栏/ });
    fireEvent.keyDown(captureInput, { key: "7", code: "Digit7", altKey: true, shiftKey: true });
    await waitFor(() => expect(useAppStore.getState().shortcutBindings.leftSidebar).toContain("Alt+Shift+Digit7"));

    // Replacing with genuinely conflicting Alt+Shift+9 is blocked by desktop conflict check
    const editBtn2 = within(row).getAllByRole("button", { name: /编辑|设置/ })[0];
    fireEvent.click(editBtn2);
    const captureInput2 = within(row).getByRole("textbox", { name: /编辑 切换侧栏/ });
    fireEvent.keyDown(captureInput2, { key: "9", code: "Digit9", altKey: true, shiftKey: true });
    await waitFor(() => expect(within(row).getByRole("alert").textContent).toContain("新建窗口"));
    expect(useAppStore.getState().shortcutBindings.leftSidebar).not.toContain("Alt+Shift+Digit9");
  } finally {
    window.__MINICODE_RUNTIME__ = prevRuntime;
  }
});

it("W10CHK-09: hides desktop-shell-only shortcuts in Web mode while exposing them in Desktop mode", () => {
  const prevRuntime = window.__MINICODE_RUNTIME__;
  const desktopOnlyIds = ["newWindow", "quit", "fullScreen", "zoomIn", "zoomOut", "zoomReset"] as const;
  try {
    window.__MINICODE_RUNTIME__ = undefined;
    const webView = render(<ShortcutsTab />);
    for (const id of desktopOnlyIds) {
      expect(webView.container.querySelector(`[data-shortcut-id="${id}"]`)).toBeNull();
    }
    expect(webView.container.querySelector('[data-shortcut-id="find"]')).toBeTruthy();
    webView.unmount();

    window.__MINICODE_RUNTIME__ = {
      desktop: { platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" } },
    } as never;
    const desktopView = render(<ShortcutsTab />);
    for (const id of desktopOnlyIds) {
      expect(desktopView.container.querySelector(`[data-shortcut-id="${id}"]`)).toBeTruthy();
    }
    desktopView.unmount();
  } finally {
    window.__MINICODE_RUNTIME__ = prevRuntime;
  }
});

it("W10APP-12: exposes category filters, recentChats, desktop Send, voiceDictationMode, and toggleChatFocus", async () => {
  const prevRuntime = window.__MINICODE_RUNTIME__;
  const previousWorkbench = useAppStore.getState().workbenchPreferences;
  const set = vi.fn(async (patch: Record<string, unknown>) => ({ primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "primary", ...patch }));
  window.__MINICODE_RUNTIME__ = {
    desktop: {
      platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
      preferences: {
        get: async () => ({ primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "primary" }),
        set,
        onChanged: () => () => {},
      },
    },
  } as never;

  try {
    // Even an old saved Shift+Enter preset cannot supply or override the desktop choice.
    useAppStore.getState().setWorkbenchPreferences({ sendShortcutPreset: "shift-enter" });
    const { container } = render(<ShortcutsTab active />);
    const categories = screen.getByRole("group", { name: "快捷键分类" });
    const codingFilter = within(categories).getByTestId("shortcuts-group-tab-coding");
    const allFilter = within(categories).getByTestId("shortcuts-group-tab-all");
    expect(within(categories).getByRole("button", { pressed: true })).toBe(allFilter);

    // toggleChatFocus is listed in Navigation and filtered out when selecting Coding.
    expect(container.querySelector('[data-shortcut-id="toggleChatFocus"]')).toBeTruthy();
    fireEvent.click(codingFilter);
    expect(within(categories).getByRole("button", { pressed: true })).toBe(codingFilter);
    expect(allFilter.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[data-shortcut-id="toggleChatFocus"]')).toBeNull();
    expect(container.querySelector('[data-shortcut-id="openReviewTab"]')).toBeTruthy();
    fireEvent.click(allFilter);
    expect(within(categories).getByRole("button", { pressed: true })).toBe(allFilter);
    expect(codingFilter.getAttribute("aria-pressed")).toBe("false");

    // The installed recent chats preset persists by restoring its own six slots.
    act(() => { useAppStore.getState().setShortcutBinding("recentThread2", "Alt+Shift+T"); });
    const numBtn = await screen.findByRole("button", { name: "跳转到最近的聊天 1–6，当前：自定义" });
    fireEvent.click(numBtn);
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Ctrl\+Alt\+1–6/ }));
    await screen.findByRole("button", { name: "跳转到最近的聊天 1–6，当前：Ctrl+Alt+1–6" });
    expect(useAppStore.getState().shortcutBindings.recentThread2).toEqual(["Mod+Alt+Digit2"]);
    expect(JSON.parse(localStorage.getItem(LS.shortcutBindings)!)).not.toContainEqual(expect.objectContaining({ command: "recentThread2" }));
    expect(localStorage.getItem("minicode.shortcuts.numberPreset")).toBeNull();
    expect(set).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "发送消息，当前：按 Enter" }));
    const items = within(screen.getByRole("menu", { name: "发送消息" })).getAllByRole("menuitem");
    expect(items.map(item => item.textContent)).toEqual(["按 Enter", "按 Ctrl + Enter 换行", "始终按 Ctrl + Enter"]);
    fireEvent.click(items[2]);
    await screen.findByRole("button", { name: "发送消息，当前：始终按 Ctrl + Enter" });
    expect(set).toHaveBeenCalledExactlyOnceWith({ sendShortcut: "mod-enter" });
    expect(useAppStore.getState().workbenchPreferences.sendShortcutPreset).toBe("shift-enter");

    fireEvent.click(screen.getByRole("button", { name: /^语音听写触发方式，当前：/ }));
    fireEvent.click(screen.getByRole("option", { name: "单击开关" }));
    expect(useAppStore.getState().workbenchPreferences.voiceDictationMode).toBe("tap");
  } finally {
    act(() => useAppStore.setState({ workbenchPreferences: previousWorkbench }));
    window.__MINICODE_RUNTIME__ = prevRuntime;
  }
});

it.each([false, true])("searches active bindings, including send, in both views (readOnly=%s)", readOnly => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const { container } = render(<ShortcutsTab active readOnly={readOnly} />);
  const search = screen.getByRole("textbox", { name: "搜索键盘快捷键" });
  const type = (value: string) => fireEvent.change(search, { target: { value } });
  for (const query of ["cmd+k", "⌘+K", "Ｃｍｄ＋Ｋ", "⌘K", "Command + K"]) {
    type(query);
    expect(container.querySelector('[data-shortcut-id="commandPalette"]'), query).toBeTruthy();
  }
  type("⌃K");
  expect(container.querySelector('[data-shortcut-id="commandPalette"]')).toBeNull();
  type("⏎");
  expect(container.querySelector(readOnly ? ".mc-shortcuts-help-row:not([data-shortcut-id])" : ".settings-shortcut-send-row")).toBeTruthy();
});

it.each(["browserToggleAnnotationMode", "browserBookmarkPage"] as const)("guards %s before conflict checks and storage", async action => {
  const store = useAppStore.getState();
  const saved = localStorage.getItem(LS.shortcutBindings);
  const initial = store.shortcutBindings[action];
  for (const key of ["G", "Shift+G", "Mod+G B", "F25", "Ctrl+Shift", "Mod+A+B"]) {
    expect(store.setShortcutBinding(action, key).ok, key).toBe(false);
  }
  const { container } = render(<ShortcutsTab active />);
  const row = container.querySelector<HTMLElement>(`[data-shortcut-id="${action}"]`)!;
  fireEvent.click(row.querySelector("button.settings-shortcut-binding")!);
  const capture = within(row).getByRole("textbox");
  for (const shiftKey of [false, true]) {
    fireEvent.keyDown(capture, { key: "g", code: "KeyG", shiftKey });
    expect(within(row).getByRole("alert").textContent).toBe("请使用带有 Command、Control 或 Alt/Option 修饰键的单个按键组合，或使用一个功能键");
    expect(document.activeElement).toBe(capture);
    expect(useAppStore.getState().shortcutBindings[action]).toEqual(initial);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe(saved);
  }
  fireEvent.keyDown(capture, { key: "F23", code: "F23" });
  await waitFor(() => expect(useAppStore.getState().shortcutBindings[action]).toEqual(["F23"]));
  expect(within(row).queryByRole("alert")).toBeNull();
});
