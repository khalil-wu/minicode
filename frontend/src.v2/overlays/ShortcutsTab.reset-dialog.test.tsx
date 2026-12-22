/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShortcutsTab } from "./ShortcutsTab";
import { useAppStore } from "../stores";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import * as shortcutCatalog from "../lib/keyboard-shortcuts";
import { LS } from "../stores/shared-helpers";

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

it("hides unavailable shortcut sections while retaining available sections for an empty search result", () => {
  // HEAD still has configure commands: simulate their environment availability
  // without importing the working tree's newer shortcut taxonomy.
  const desktopOnly = shortcutCatalog.isDesktopOnlyShortcut;
  vi.spyOn(shortcutCatalog, "isDesktopOnlyShortcut").mockImplementation(action =>
    shortcutCatalog.SETTINGS_SHORTCUT_DEFINITIONS.some(shortcut => shortcut.id === action && "group" in shortcut && shortcut.group === "configure") || desktopOnly(action));
  const { container } = render(<ShortcutsTab active />);
  const categories = screen.getByRole("group", { name: "快捷键分类" });
  expect(within(categories).queryByTestId("shortcuts-group-tab-configure")).toBeNull();
  const navigation = within(categories).getByTestId("shortcuts-group-tab-navigation");
  expect(within(categories).getByTestId("shortcuts-group-tab-app")).toBeTruthy();

  fireEvent.click(navigation);
  const search = screen.getByRole("textbox", { name: "搜索键盘快捷键" });
  fireEvent.change(search, { target: { value: "no-such-shortcut-9fc824" } });
  expect(navigation.getAttribute("aria-pressed")).toBe("true");
  expect(within(categories).getByTestId("shortcuts-group-tab-app")).toBeTruthy();
  expect(screen.getByText("没有匹配的快捷键。")).toBeTruthy();

  fireEvent.change(search, { target: { value: "" } });
  expect(container.querySelector('[data-shortcut-id="toggleChatFocus"]')).toBeTruthy();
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
    fireEvent.click(await within(host).findByRole("button", { name: "全部恢复默认" }));
    const dialog = await screen.findByRole("dialog", { name: "重置所有键盘快捷键？" });

    // First confirm fails: same dialog stays open and shows the error inside the dialog
    fireEvent.click(within(dialog).getByRole("button", { name: "重置全部" }));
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
    fireEvent.click(within(host).getByRole("button", { name: "全部恢复默认" }));
    const retryDialog = await screen.findByRole("dialog", { name: "重置所有键盘快捷键？" });
    fireEvent.click(within(retryDialog).getByRole("button", { name: "重置全部" }));
    await within(retryDialog).findByRole("alert");
    expect(screen.getByRole("dialog", { name: "重置所有键盘快捷键？" })).toBe(retryDialog);

    failEmptyReset = false;
    fireEvent.click(within(retryDialog).getByRole("button", { name: "重置全部" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重置所有键盘快捷键？" })).toBeNull());
    expect(useAppStore.getState().shortcutBindings.newWindow).toEqual(DEFAULT_SHORTCUT_BINDINGS.newWindow);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe("[]");
  } finally {
    setItemSpy.mockRestore();
    consoleErrorSpy.mockRestore();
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
    const panelsFilter = within(categories).getByTestId("shortcuts-group-tab-panels");
    const allFilter = within(categories).getByTestId("shortcuts-group-tab-all");
    expect(within(categories).getByRole("button", { pressed: true })).toBe(allFilter);

    // toggleChatFocus is listed in Navigation and filtered out when selecting Panels.
    expect(container.querySelector('[data-shortcut-id="toggleChatFocus"]')).toBeTruthy();
    fireEvent.click(panelsFilter);
    expect(within(categories).getByRole("button", { pressed: true })).toBe(panelsFilter);
    expect(allFilter.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[data-shortcut-id="toggleChatFocus"]')).toBeNull();
    expect(container.querySelector('[data-shortcut-id="openReviewTab"]')).toBeTruthy();
    fireEvent.click(allFilter);
    expect(within(categories).getByRole("button", { pressed: true })).toBe(allFilter);
    expect(panelsFilter.getAttribute("aria-pressed")).toBe("false");

    // 3rd number preset recentChats persists
    const numBtn = await screen.findByRole("button", { name: /^数字快捷键，当前：/ });
    fireEvent.click(numBtn);
    fireEvent.click(screen.getByRole("option", { name: /1–6 切换最近聊天/ }));
    expect(localStorage.getItem("minicode.shortcuts.numberPreset")).toBe("recentChats");

    fireEvent.click(screen.getByRole("button", { name: "发送消息，当前：按 Enter 键" }));
    const items = within(screen.getByRole("menu", { name: "发送消息" })).getAllByRole("menuitem");
    expect(items.map(item => item.textContent)).toEqual(["按 Enter 键", "按 Ctrl + Enter 换行", "始终按 Ctrl + Enter"]);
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
