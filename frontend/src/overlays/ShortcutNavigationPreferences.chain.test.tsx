/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShortcutsTab } from "./ShortcutsTab";
import { useEscapeKey } from "../hooks/useFocusTrap";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useDesktopBehaviorPreferences } from "../hooks/useDesktopBehaviorPreferences";
import { useAppStore } from "../stores";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { resolveShortcutKeymap } from "../lib/shortcut-keymap";
import { pushToast } from "./ToastContainer";
import { showConfirm } from "./DialogService";

const native = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), listeners: new Set<(value: never) => void>() }));
vi.mock("../desktop/runtime", async load => {
  const onChanged = (listener: (value: never) => void) => { native.listeners.add(listener); return () => native.listeners.delete(listener); };
  const api = { platformInfo: { isDesktop: true, platform: "win32", arch: "x64" }, preferences: { ...sidebarWidthHost, get: native.get, set: native.set, onChanged } };
  return { ...await load<typeof import("../desktop/runtime")>(), isDesktop: () => true, desktop: () => api,
    getDesktopPreferences: native.get, setDesktopPreferences: native.set, onDesktopPreferencesChanged: onChanged };
});
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("./DialogService", () => ({ showConfirm: vi.fn() }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(), sendClientCommand: vi.fn(() => true) }));
const Behavior = () => { useDesktopBehaviorPreferences(); return null; };
const Keyboard = () => { useDesktopBehaviorPreferences(); useKeyboardShortcuts(); return null; };

beforeEach(() => {
  vi.clearAllMocks(); native.listeners.clear();
  let preferences = { primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "primary", defaultTerminalLocation: "bottom", composerPlainTextMode: false };
  native.get.mockResolvedValue(preferences);
  native.set.mockImplementation(async patch => { preferences = { ...preferences, ...patch }; for (const listener of native.listeners) listener(preferences as never); return preferences; });
  useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS }, primaryNumberShortcutTarget: "tabs", appMode: "cowork", conversationId: "keyboard-owner", draft: "Keep keyboard draft",
    pendingConversationSwitchId: null, settingsOpen: false, commandPaletteOpen: false, quickOpenVisible: false, shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false,
    skillsMarketplaceOpen: false, projectsOpen: false, isStreaming: false });
});
afterEach(() => { cleanup(); document.querySelectorAll("[data-shortcut-test-toolbar]").forEach(host => host.remove()); vi.restoreAllMocks(); });

const toolbarHost = () => {
  const host = document.createElement("div");
  host.dataset.shortcutTestToolbar = "true";
  document.body.append(host);
  return host;
};

it.each(["切换到第 1–9 个标签页", "在默认浏览器中打开网页链接"])("closes the %s preference menu when hidden without writing or resetting its search", async label => {
  const role = "menu";
  const view = render(<ShortcutsTab active />);
  await waitFor(() => expect(screen.getByRole("button", { name: new RegExp(`^${label}，当前：`) })).toHaveProperty("disabled", false));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索键盘快捷键" }), { target: { value: label } });
  const trigger = screen.getByRole("button", { name: new RegExp(`^${label}，当前：`) });
  fireEvent.click(trigger);
  expect(screen.getByRole(role)).toBeTruthy();
  view.rerender(<ShortcutsTab active={false} />);
  expect(screen.queryByRole(role)).toBeNull();
  view.rerender(<ShortcutsTab active />);
  expect(screen.queryByRole(role)).toBeNull();
  expect(screen.getByRole("textbox", { name: "搜索键盘快捷键" })).toHaveProperty("value", label);
  expect(screen.getByRole("button", { name: new RegExp(`^${label}，当前：`) })).toHaveProperty("disabled", false);
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
});

it("persists the two Source preference rows through the real preferences hook and exposes four modifier choices", async () => {
  render(<><Behavior /><ShortcutsTab /></>);
  await waitFor(() => expect(screen.getByRole("button", { name: /^切换到第 1–9 个标签页，当前：/ })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: /^切换到第 1–9 个标签页，当前：/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Alt+1–9" }));
  await waitFor(() => expect(useAppStore.getState().primaryNumberShortcutTarget).toBe("sidebar"));
  expect(native.set).toHaveBeenCalledWith({ primaryNumberShortcutTarget: "sidebar" });
  expect(screen.getByRole("button", { name: "切换到第 1–9 个标签页，当前：Alt+1–9" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "跳转到第 1–9 个聊天，当前：Ctrl+1–9" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "跳转到最近的聊天 1–6，当前：Ctrl+Alt+1–6" })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索键盘快捷键" }), { target: { value: "浏览器" } });
  fireEvent.click(screen.getByRole("button", { name: /^在默认浏览器中打开网页链接，当前：/ }));
  expect(screen.getAllByRole("menuitemradio").map(option => option.textContent)).toEqual(["未分配", "Ctrl+单击", "Alt+单击", "Ctrl+Shift+点击"]);
  expect(screen.getByRole("menuitemradio", { checked: true }).textContent).toBe("Ctrl+单击");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Alt+单击" }));
  await waitFor(() => expect(native.set).toHaveBeenLastCalledWith({ externalBrowserLinkShortcut: "alt" }));
  native.set.mockRejectedValueOnce(new Error("Actual preference write error"));
  fireEvent.click(screen.getByRole("button", { name: /^在默认浏览器中打开网页链接，当前：/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Ctrl+Shift+点击" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Actual preference write error", "error"));
  expect(screen.getByRole("alert").textContent).toContain("无法保存快捷键偏好设置");
  const trigger = screen.getByRole("button", { name: /^在默认浏览器中打开网页链接，当前：Alt/ });
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemradio", { checked: true }).textContent).toBe("Alt+单击");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Ctrl+Shift+点击" }));
  await waitFor(() => expect(native.set).toHaveBeenLastCalledWith({ externalBrowserLinkShortcut: "primaryShift" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
});

it("restores the browser link trigger on Escape and ignores the checked choice", async () => {
  render(<ShortcutsTab />);
  const trigger = await screen.findByRole("button", { name: /在默认浏览器中打开网页链接，当前：Ctrl/ });
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  expect(document.getElementById(trigger.getAttribute("aria-describedby")!)?.textContent).toBe("按住指定按键并点击网页链接，即可在系统默认浏览器中打开该链接");
  fireEvent.keyDown(trigger, { key: " " });
  const first = screen.getByRole("menuitemradio", { name: "未分配" });
  await waitFor(() => expect(document.activeElement).toBe(first));
  fireEvent.keyDown(first, { key: "End" });
  const last = screen.getByRole("menuitemradio", { name: "Ctrl+Shift+点击" });
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(last, { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemradio", { checked: true }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
});

it("appends a browser binding with the dedicated button, preserves the native menu ID and cancels replacement", async () => {
  const { container } = render(<ShortcutsTab />);
  await screen.findByRole("button", { name: /^在默认浏览器中打开网页链接，当前：/ });
  fireEvent.click(screen.getByTestId("shortcuts-group-tab-browser"));
  const row = container.querySelector<HTMLElement>("#keyboard-shortcut-navigateBrowserBack");
  expect(row?.dataset.shortcutId).toBe("browserBack");
  expect(within(row!).getByText("在浏览器历史记录中返回上一页")).toBeTruthy();
  const edit = within(row!).getByRole("button", { name: "更改“浏览器返回”的快捷键" });
  act(() => edit.focus());
  fireEvent.click(within(row!).getByRole("button", { name: "为“浏览器返回”创建新快捷键" }));
  const input = within(row!).getByRole("textbox", { name: "为 浏览器返回 录入快捷键" });
  expect(input).toHaveProperty("value", "按下快捷键");
  expect(row!.querySelectorAll("kbd")).toHaveLength(1);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(document.activeElement).toBe(edit);
  fireEvent.click(edit);
  expect(row!.querySelectorAll("kbd")).toHaveLength(0);
  fireEvent.click(within(row!).getByRole("button", { name: "取消" }));
  expect(useAppStore.getState().shortcutBindings.browserBack).toEqual(DEFAULT_SHORTCUT_BINDINGS.browserBack);
  expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
  expect(native.set).not.toHaveBeenCalled();
});

it("ends the browser section with its modifier and retains a result when only that row matches", async () => {
  const view = render(<ShortcutsTab />);
  await screen.findByRole("button", { name: "在默认浏览器中打开网页链接，当前：Ctrl+单击" });
  const tabRow = view.container.querySelector('[data-shortcut-id="browserTab"]')!;
  expect(tabRow.closest("[data-shortcut-section]")?.getAttribute("data-shortcut-section")).toBe("navigation");
  const browser = view.container.querySelector('[data-shortcut-section="browser"]')!;
  const external = browser.querySelector(".settings-shortcut-external-row")!;
  expect(external.previousElementSibling?.getAttribute("data-shortcut-id")).toBe("browserToggleAnnotationMode");
  expect(external.nextElementSibling).toBeNull();
  expect(external.textContent).toContain("在默认浏览器中打开网页链接");
  const categories = screen.getByRole("group", { name: "快捷键分类" });
  fireEvent.click(within(categories).getByRole("button", { name: "浏览器" }));
  expect(view.container.querySelector('[data-shortcut-id="browserTab"]')).toBeNull();
  expect(view.container.querySelector(".settings-shortcut-external-row")).toBe(external);
  fireEvent.click(within(categories).getByRole("button", { name: "全部" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索键盘快捷键" }), { target: { value: "在默认浏览器中打开网页链接" } });
  expect(view.container.querySelectorAll("[data-shortcut-id]")).toHaveLength(0);
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("浏览器");
  expect(screen.getByRole("button", { name: "在默认浏览器中打开网页链接，当前：Ctrl+单击" })).toBeTruthy();
  expect(screen.queryByText("没有匹配的快捷键")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索键盘快捷键" }), { target: { value: "Ctrl+单击" } });
  expect(screen.getByRole("button", { name: "在默认浏览器中打开网页链接，当前：Ctrl+单击" })).toBeTruthy();
  expect(screen.queryByText("没有匹配的快捷键")).toBeNull();
  expect(native.set).not.toHaveBeenCalled();
});

it("portals Reset into the title toolbar for numeric-only customization and withdraws it when the page hides", async () => {
  native.get.mockResolvedValue({ primaryNumberShortcutTarget: "sidebar", externalBrowserLinkShortcut: "primary" });
  const host = toolbarHost();
  const view = render(<ShortcutsTab toolbarHost={host} active />);
  const reset = await within(host).findByRole("button", { name: "全部重置为默认值" });
  expect(view.container.contains(reset)).toBe(false);
  expect(reset.querySelector("svg")).toBeNull();
  view.rerender(<ShortcutsTab toolbarHost={host} active={false} />);
  expect(within(host).queryByRole("button", { name: "全部重置为默认值" })).toBeNull();
  view.rerender(<ShortcutsTab toolbarHost={host} active />);
  expect(within(host).getByRole("button", { name: "全部重置为默认值" })).toBeTruthy();
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
});

it("resets numeric routing before bindings and the external modifier through their actual owners", async () => {
  let preferences = { primaryNumberShortcutTarget: "sidebar", externalBrowserLinkShortcut: "alt", defaultTerminalLocation: "bottom", composerPlainTextMode: false };
  native.get.mockResolvedValue(preferences);
  const order: string[] = [];
  native.set.mockImplementation(async patch => {
    order.push(Object.keys(patch)[0]);
    preferences = { ...preferences, ...patch };
    for (const listener of native.listeners) listener(preferences as never);
    return preferences;
  });
  act(() => useAppStore.setState({ shortcutKeymap: [{ command: "commandPalette", key: "Mod+Alt+Q" }],
    shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, commandPalette: ["Mod+Alt+Q"] } }));
  const resolved: string[][] = [];
  const stop = useAppStore.subscribe((state, previous) => {
    // Switching targets recomputes defaults. Only the saved keymap changing
    // represents a binding reset. Also check each intermediate resolved state.
    if (state.shortcutKeymap !== previous.shortcutKeymap) order.push("bindings");
    if (state.shortcutBindings !== previous.shortcutBindings) resolved.push([
      state.shortcutBindings.commandPalette[0], state.shortcutBindings.thread1[0], state.shortcutBindings.focusTab1[0],
    ]);
  });
  vi.mocked(showConfirm).mockImplementationOnce(async (options) => {
    const failure = await options.onConfirm?.();
    return !failure;
  });
  const host = toolbarHost();
  render(<><Behavior /><ShortcutsTab toolbarHost={host} /></>);
  fireEvent.click(await within(host).findByRole("button", { name: "全部重置为默认值" }));
  expect(showConfirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    title: "重置所有键盘快捷键？",
    message: "这将恢复所有快捷键（包括隐藏的快捷键）的默认设置",
    confirmLabel: "全部重置",
    danger: true,
    onConfirm: expect.any(Function),
  }));
  await waitFor(() => expect(native.set).toHaveBeenCalledTimes(2));
  expect(order).toEqual(["primaryNumberShortcutTarget", "bindings", "externalBrowserLinkShortcut"]);
  expect(resolved).toEqual([
    ["Mod+Alt+Q", "Mod+Digit1", "Alt+Digit1"],
    ["Mod+Alt+Q", "Alt+Digit1", "Mod+Digit1"],
    [DEFAULT_SHORTCUT_BINDINGS.commandPalette[0], "Alt+Digit1", "Mod+Digit1"],
  ]);
  expect(native.set.mock.calls.map(([patch]) => patch)).toEqual([{ primaryNumberShortcutTarget: "tabs" }, { externalBrowserLinkShortcut: "primary" }]);
  expect(useAppStore.getState()).toMatchObject({ primaryNumberShortcutTarget: "tabs", shortcutBindings: DEFAULT_SHORTCUT_BINDINGS, draft: "Keep keyboard draft" });
  expect(within(host).queryByRole("button", { name: "全部重置为默认值" })).toBeNull();
  stop();
});

it("ignores repeat capture and retires editing on blur or page hide without changing a binding or draft", async () => {
  const view = render(<ShortcutsTab />);
  await screen.findByRole("button", { name: "在默认浏览器中打开网页链接，当前：Ctrl+单击" });
  const row = view.container.querySelector('[data-shortcut-id="newConversation"]')! as HTMLElement;
  const before = [...useAppStore.getState().shortcutBindings.newConversation];
  fireEvent.click(within(row).getAllByRole("button", { name: "编辑 新聊天" })[0]);
  const capture = screen.getByRole("textbox", { name: "编辑 新聊天" });
  fireEvent.keyDown(window, { key: "q", code: "KeyQ", ctrlKey: true, altKey: true, repeat: true });
  expect(screen.getByRole("textbox", { name: "编辑 新聊天" })).toBe(capture);
  expect(useAppStore.getState().shortcutBindings.newConversation).toEqual(before);
  fireEvent.blur(capture, { relatedTarget: screen.getByRole("textbox", { name: "搜索键盘快捷键" }) });
  expect(screen.queryByRole("textbox", { name: "编辑 新聊天" })).toBeNull();
  fireEvent.click(within(row).getAllByRole("button", { name: "编辑 新聊天" })[0]);
  view.rerender(<ShortcutsTab active={false} />);
  fireEvent.keyDown(window, { key: "q", code: "KeyQ", ctrlKey: true, altKey: true });
  expect(screen.queryByRole("textbox", { name: "编辑 新聊天" })).toBeNull();
  expect(useAppStore.getState().shortcutBindings.newConversation).toEqual(before);
  expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
});

it("shows three independent desktop help groups and filters their children without editing any settings", async () => {
  useAppStore.setState({ shortcutKeymap: [] });
  const { container } = render(<><Behavior /><ShortcutsTab readOnly /></>);
  fireEvent.click(screen.getByRole("button", { name: "导航" }));
  const labels = ["切换到第 1–9 个标签页", "跳转到第 1–9 个聊天", "跳转到最近的聊天 1–6"];
  await screen.findByRole("button", { name: labels[0] });
  const groups = () => [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")];
  expect(groups().map(button => button.textContent)).toEqual(["Ctrl+1–9", "Alt+1–9", "Ctrl+Alt+1–6"]);
  for (const [i, name] of labels.entries()) {
    const button = screen.getByRole("button", { name, expanded: false });
    fireEvent.click(button);
    const content = document.getElementById(button.getAttribute("aria-controls")!)!;
    expect(content.querySelectorAll("[data-shortcut-id]")).toHaveLength(i === 2 ? 6 : 9);
    expect(content.querySelector("button, input, select")).toBeNull();
    fireEvent.click(button);
    expect(button.hasAttribute("aria-controls")).toBe(false);
  }
  const search = screen.getByRole("textbox", { name: "搜索键盘快捷键" });
  const ids = () => [...container.querySelectorAll<HTMLElement>("[data-shortcut-id]")].map(row => row.dataset.shortcutId);
  fireEvent.change(search, { target: { value: "按位置切换工作空间" } });
  expect(groups()).toHaveLength(1);
  expect(groups()[0].getAttribute("aria-expanded")).toBe("false");
  fireEvent.change(search, { target: { value: "1" } });
  expect(ids().filter(id => /^(focusTab|thread|recentThread)/.test(id!))).toEqual(["focusTab1", "thread1", "recentThread1"]);
  fireEvent.click(screen.getByRole("button", { name: "按键搜索" }));
  for (const [ctrlKey, altKey, id] of [[true, false, "focusTab1"], [false, true, "thread1"], [true, true, "recentThread1"]] as const) {
    fireEvent.keyDown(search, { key: "1", code: "Digit1", ctrlKey, altKey });
    expect(ids()).toEqual([id]);
    expect(groups()).toHaveLength(1);
    expect(groups()[0].getAttribute("aria-expanded")).toBe("true");
  }
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().shortcutKeymap).toEqual([]);
});

it("honors switched modifiers, individual number overrides, occupied slots and explicit clears across preference updates", async () => {
  useAppStore.setState({ shortcutKeymap: [] });
  native.get.mockResolvedValue({ primaryNumberShortcutTarget: "sidebar", externalBrowserLinkShortcut: "primary" });
  const view = render(<><Keyboard /><ShortcutsTab readOnly /></>);
  await waitFor(() => expect(useAppStore.getState().primaryNumberShortcutTarget).toBe("sidebar"));
  expect(useAppStore.getState().shortcutBindings).toMatchObject({ focusTab2: ["Alt+Digit2"], thread2: ["Mod+Digit2"] });
  const dispatch = vi.spyOn(window, "dispatchEvent");
  const selected = () => dispatch.mock.calls.map(([e]) => e).filter(e => e.type.startsWith("select-numbered-"));
  act(() => {
    const store = useAppStore.getState();
    expect(store.setShortcutBinding("focusTab2", "Alt+Shift+H").ok).toBe(true);
    expect(store.setShortcutBinding("thread3", "").ok).toBe(true);
    expect(store.setShortcutBinding("commandPalette", "Alt+Digit5").ok).toBe(true);
  });
  expect(screen.getByRole("button", { name: "切换到第 1–9 个标签页" }).textContent).toBe("自定义");
  expect(screen.getByText("已被其他操作占用：Alt+5")).toBeTruthy();
  fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
  fireEvent.keyDown(window, { key: "3", code: "Digit3", ctrlKey: true });
  expect(selected()).toEqual([]);
  fireEvent.keyDown(window, { key: "H", code: "KeyH", altKey: true, shiftKey: true });
  expect(selected().map(e => e.type)).toEqual(["select-numbered-tab"]);
  expect((selected()[0] as CustomEvent).detail.index).toBe(1);
  act(() => { for (const listener of native.listeners) listener({ primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "primary" } as never); });
  await waitFor(() => expect(useAppStore.getState().primaryNumberShortcutTarget).toBe("tabs"));
  expect(useAppStore.getState().shortcutBindings).toMatchObject({ focusTab2: ["Alt+Shift+H"], thread3: [], thread5: [], focusTab5: ["Mod+Digit5"] });
  act(() => { useAppStore.getState().updateShortcutBinding("commandPalette", { type: "reset" }); });
  expect(useAppStore.getState().shortcutBindings.thread5).toEqual(["Alt+Digit5"]);
  view.unmount();
  useAppStore.getState().resetShortcutBindings();
});

it("opens updated chats independently of visits, including project and pinned chats, with live key changes", async () => {
  const saved = useAppStore.getState();
  const open = vi.fn();
  const item = (id: string, updatedAt: string) => ({ id, title: id, updatedAt });
  const first = item("project", "2026-10-31T17:30:00-07:00");
  const second = item("pinned", "2026-11-01T00:20:00Z");
  const older = item("older", "2026-10-31T22:00:00Z");
  const conversations = [older, { ...second, pinned: true }, { ...first, workspaceRoot: "/project" },
    { ...item("archived", "2026-11-02T00:00:00Z"), archived: true, pinned: true },
    { ...item("attached", "2026-11-03T00:00:00Z"), attachedToThreadId: older.id },
    first, item("no-time", ""), item("same", second.updatedAt)];
  useAppStore.setState({ requestConversationSwitch: open, conversationId: older.id, conversations, shortcutKeymap: [] });
  const view = render(<Keyboard />);
  const number = (key: string) => fireEvent.keyDown(window, { key, code: "Digit" + key, ctrlKey: true, altKey: true });
  try {
    for (const key of "123456") expect(number(key)).toBe(false);
    await waitFor(() => expect(open.mock.calls.flat()).toEqual(["project", "same", "pinned", "older", "no-time"]));
    act(() => {
      useAppStore.setState({ conversationId: second.id, conversations: [item("new", "2026-12-01T00:00:00Z"), ...conversations] });
      expect(useAppStore.getState().setShortcutBinding("recentThread1", "Alt+Shift+U").ok).toBe(true);
    });
    expect(number("1")).toBe(true);
    expect(fireEvent.keyDown(window, { key: "U", code: "KeyU", shiftKey: true, altKey: true })).toBe(false);
    expect(number("6")).toBe(false);
    await waitFor(() => expect(open.mock.calls.slice(5)).toEqual([["new"], ["no-time"]]));
    const { runExtendedShortcutAction } = await import("../hooks/extended-shortcut-actions");
    const visits = vi.fn(() => [second.id, older.id]);
    useAppStore.setState({ conversations: [] });
    runExtendedShortcutAction("recentThread1", visits);
    expect(visits).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(7);
    runExtendedShortcutAction("previousRecentThread", visits);
    expect(visits).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenLastCalledWith(older.id);
  } finally {
    view.unmount();
    useAppStore.getState().resetShortcutBindings();
    useAppStore.setState(saved);
  }
});

it("restores the selected group on failed IPC, never resets its peers and accepts retry", async () => {
  const { LS } = await import("../stores/shared-helpers");
  useAppStore.getState().resetShortcutBindings();
  for (const [id, key] of [["focusTab1", "Alt+Shift+H"], ["thread2", "Alt+Shift+J"], ["recentThread3", "Alt+Shift+U"]] as const) {
    expect(useAppStore.getState().setShortcutBinding(id, key).ok).toBe(true);
  }
  const previous = localStorage.getItem(LS.shortcutBindings)!;
  const view = render(<><Keyboard /><ShortcutsTab /></>);
  const trigger = await screen.findByRole("button", { name: "切换到第 1–9 个标签页，当前：自定义" });
  fireEvent.click(trigger);
  expect(screen.getAllByRole("menuitemradio", { checked: false })).toHaveLength(2);
  fireEvent.click(screen.getByRole("menuitem", { name: "自定义…" }));
  expect(screen.getByRole("button", { name: "更改“聚焦第 1 个标签页”的快捷键" })).toBeTruthy();
  expect(view.container.querySelector('[data-shortcut-id="thread2"]')).toBeNull();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: "隐藏各个快捷键" }));
  expect(view.container.querySelector('[data-shortcut-id="focusTab1"]')).toBeNull();
  const choose = () => {
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Alt\+1–9/ }));
  };
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
  choose();
  expect((await screen.findByRole("alert")).textContent).toBe("无法应用快捷键预设。请重试。");
  expect(native.set).not.toHaveBeenCalled();
  write.mockRestore();
  native.set.mockImplementationOnce(async () => {
    expect(localStorage.getItem(LS.shortcutBindings)).not.toContain("focusTab1");
    throw new Error("IPC failed");
  });
  choose();
  expect((await screen.findByRole("alert")).closest("[data-settings-search-entry]")?.id).toBe("keyboard-shortcut-number-preference");
  expect(localStorage.getItem(LS.shortcutBindings)).toBe(previous);
  expect(useAppStore.getState().shortcutBindings.focusTab1).toEqual(["Alt+Shift+H"]);
  expect(native.set).toHaveBeenCalledTimes(1);
  choose();
  await waitFor(() => expect(useAppStore.getState().primaryNumberShortcutTarget).toBe("sidebar"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState().shortcutBindings).toMatchObject({ focusTab1: ["Alt+Digit1"], thread2: ["Alt+Shift+J"], recentThread3: ["Alt+Shift+U"] });
  expect(JSON.parse(localStorage.getItem(LS.shortcutBindings)!)).toEqual(JSON.parse(previous).filter((item: { command: string }) => item.command !== "focusTab1"));
  expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
  view.unmount();
  useAppStore.getState().resetShortcutBindings();
});

it("preserves a later peer keymap during a rejected target change", async () => {
  const { NUMBER_SHORTCUT_GROUPS } = await import("../lib/shortcut-navigation");
  const { LS } = await import("../stores/shared-helpers");
  const store = useAppStore.getState();
  store.resetShortcutBindings();
  store.setShortcutBinding("focusTab1", "Alt+Shift+H");
  const peer = [{ command: "focusTab3", key: "Alt+Shift+F" }];
  await expect(store.applyNumberShortcutPreset(NUMBER_SHORTCUT_GROUPS[0], async () => {
    localStorage.setItem(LS.shortcutBindings, JSON.stringify(peer));
    window.dispatchEvent(new StorageEvent("storage", { key: LS.shortcutBindings, storageArea: localStorage, newValue: JSON.stringify(peer) }));
    throw new Error("rejected");
  })).rejects.toThrow("rejected");
  expect(JSON.parse(localStorage.getItem(LS.shortcutBindings)!)).toEqual(peer);
  expect(useAppStore.getState().shortcutKeymap).toEqual(peer);
  store.resetShortcutBindings();
});

it("routes both key groups live and gives custom bindings priority without switching application modes", async () => {
  render(<Keyboard />);
  await waitFor(() => expect(native.get).toHaveBeenCalled());
  const dispatch = vi.spyOn(window, "dispatchEvent");
  fireEvent.keyDown(window, { key: "2", code: "Digit2", ctrlKey: true });
  fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
  const selected = () => dispatch.mock.calls.map(([event]) => event).filter(event => event.type.startsWith("select-numbered-"));
  expect(selected().map(event => event.type)).toEqual(["select-numbered-tab", "select-numbered-chat"]);
  expect((selected()[1] as CustomEvent).detail).toEqual({ index: 1, conversationId: "keyboard-owner" });
  const shortcutKeymap = [{ command: "commandPalette" as const, key: "Alt+Digit2" }];
  act(() => useAppStore.setState({ primaryNumberShortcutTarget: "sidebar", shortcutKeymap, shortcutBindings: resolveShortcutKeymap(shortcutKeymap, "sidebar") }));
  expect(useAppStore.getState().shortcutBindings.focusTab2).toEqual([]);
  fireEvent.keyDown(window, { key: "1", code: "Digit1", ctrlKey: true });
  expect(selected().at(-1)!.type).toBe("select-numbered-chat");
  const before = selected().length;
  fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
  expect(selected()).toHaveLength(before);
  expect(useAppStore.getState()).toMatchObject({ commandPaletteOpen: true, appMode: "cowork", draft: "Keep keyboard draft" });
});

it("keeps displaced digits inactive while editing and resolves the physical key on other layouts", async () => {
  const shortcutKeymap = [{ command: "focusTab3" as const, key: "Alt+Digit1 H" }];
  useAppStore.setState({ primaryNumberShortcutTarget: "tabs", shortcutKeymap, shortcutBindings: resolveShortcutKeymap(shortcutKeymap) });
  render(<><Keyboard /><input aria-label="typing" /></>);
  await waitFor(() => expect(native.get).toHaveBeenCalled());
  const dispatch = vi.spyOn(window, "dispatchEvent");
  const selected = () => dispatch.mock.calls.flatMap(([e]) => e.type.startsWith("select-numbered-") ? [[e.type, (e as CustomEvent).detail.index]] : []);
  const prefix = { key: "1", code: "Digit1", altKey: true };
  expect(fireEvent.keyDown(screen.getByLabelText("typing"), prefix)).toBe(true);
  expect(fireEvent.keyDown(window, { ...prefix, code: "Numpad1" })).toBe(true);
  expect(selected()).toEqual([]);
  expect(fireEvent.keyDown(window, prefix)).toBe(false);
  expect(fireEvent.keyDown(window, { key: "h", code: "KeyH" })).toBe(false);
  expect(fireEvent.keyDown(window, { key: "é", code: "Digit2", altKey: true })).toBe(false);
  expect(selected()).toEqual([["select-numbered-tab", 2], ["select-numbered-chat", 1]]);
});

it("syncs shortcut bindings when another window updates localStorage", async () => {
  const { LS } = await import("../stores/shared-helpers");
  render(<ShortcutsTab active />);
  const next = [{ command: "commandPalette", key: "Mod+Alt+Q" }];
  localStorage.setItem(LS.shortcutBindings, JSON.stringify(next));
  act(() => {
    window.dispatchEvent(new StorageEvent("storage", {
      key: LS.shortcutBindings,
      newValue: JSON.stringify(next),
      storageArea: localStorage,
    }));
  });
  expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(["Mod+Alt+Q"]);
  localStorage.removeItem(LS.shortcutBindings);
});

it("fails closed across capture, reassignment, remove, single reset, and reset-all when localStorage persistence fails", async () => {
  const { LS } = await import("../stores/shared-helpers");
  localStorage.setItem("unrelated.shortcut.pref", "keep-me");
  act(() => {
    useAppStore.setState({ shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    expect(useAppStore.getState().setShortcutBinding("commandPalette", "Alt+Shift+Y").ok).toBe(true);
  });
  const seededCommandPalette = [...useAppStore.getState().shortcutBindings.commandPalette];
  expect(seededCommandPalette[0]).toBe("Alt+Shift+Y");
  const seededStorage = localStorage.getItem(LS.shortcutBindings);
  expect(seededStorage).toBeTruthy();

  const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });
  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const host = toolbarHost();
  try {
    const view = render(<><Keyboard /><ShortcutsTab active toolbarHost={host} /></>);
    await screen.findByRole("button", { name: /^在默认浏览器中打开网页链接/ });

    // 1. Capture (replace/set) fails closed and rejected shortcut does not fire
    const cmdRow = view.container.querySelector('[data-shortcut-id="commandPalette"]') as HTMLElement;
    fireEvent.click(within(cmdRow).getAllByRole("button", { name: "编辑 命令面板" })[0]);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 命令面板" }), { key: "k", code: "KeyK", altKey: true, shiftKey: true });
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(seededCommandPalette);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe(seededStorage);
    expect(within(cmdRow).getByRole("alert").textContent).toBe("无法保存快捷键更改，请检查存储空间后重试。");
    fireEvent.keyDown(window, { key: "k", code: "KeyK", altKey: true, shiftKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);

    // 2. Conflict reassignment fails closed without removing donor or mutating target
    const newRow = view.container.querySelector('[data-shortcut-id="newConversation"]') as HTMLElement;
    const beforeNew = [...useAppStore.getState().shortcutBindings.newConversation];
    vi.mocked(showConfirm).mockResolvedValueOnce(true);
    fireEvent.click(within(newRow).getAllByRole("button", { name: "编辑 新聊天" })[0]);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "编辑 新聊天" }), { key: "y", code: "KeyY", altKey: true, shiftKey: true });
    await waitFor(() => expect(within(newRow).getByRole("alert").textContent).toBe("无法保存快捷键更改，请检查存储空间后重试。"));
    expect(useAppStore.getState().shortcutBindings.newConversation).toEqual(beforeNew);
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(seededCommandPalette);

    // 3. Remove fails closed
    fireEvent.click(within(cmdRow).getAllByRole("button", { name: "删除 命令面板 快捷键" })[0]);
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(seededCommandPalette);
    expect(within(cmdRow).getByRole("alert").textContent).toBe("无法保存快捷键更改，请检查存储空间后重试。");

    // 4. Single-row reset fails closed
    fireEvent.click(within(cmdRow).getByRole("button", { name: "恢复 命令面板 默认快捷键" }));
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(seededCommandPalette);
    expect(within(cmdRow).getByRole("alert").textContent).toBe("无法保存快捷键更改，请检查存储空间后重试。");

    // 5. Reset-all fails closed and returns the error message to the open confirm dialog
    let resetFailure: string | null | void = null;
    vi.mocked(showConfirm).mockImplementationOnce(async (options) => {
      resetFailure = await options.onConfirm?.();
      return !resetFailure;
    });
    fireEvent.click(within(host).getByRole("button", { name: "全部重置为默认值" }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("无法保存快捷键更改，请检查存储空间后重试。", "error"));
    expect(resetFailure).toBe("无法保存快捷键更改，请检查存储空间后重试。");
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(seededCommandPalette);
    expect(localStorage.getItem(LS.shortcutBindings)).toBe(seededStorage);
    expect(localStorage.getItem("unrelated.shortcut.pref")).toBe("keep-me");
    expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
    expect(consoleErrorSpy).toHaveBeenCalled();

    // 6. Clearing failure and retrying succeeds and clears errors
    setItemSpy.mockRestore();
    vi.mocked(showConfirm).mockImplementationOnce(async (options) => {
      const failure = await options.onConfirm?.();
      return !failure;
    });
    fireEvent.click(within(host).getByRole("button", { name: "全部重置为默认值" }));
    await waitFor(() => expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(DEFAULT_SHORTCUT_BINDINGS.commandPalette));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(host).queryByRole("button", { name: "全部重置为默认值" })).toBeNull();
    expect(localStorage.getItem("unrelated.shortcut.pref")).toBe("keep-me");
    expect(useAppStore.getState().draft).toBe("Keep keyboard draft");
  } finally {
    setItemSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    localStorage.removeItem(LS.shortcutBindings);
    localStorage.removeItem("unrelated.shortcut.pref");
  }
});

it("aborts reset-all before clearing bindings when primaryNumberShortcutTarget update fails", async () => {
  const { LS } = await import("../stores/shared-helpers");
  const preferences = { primaryNumberShortcutTarget: "sidebar", externalBrowserLinkShortcut: "alt", defaultTerminalLocation: "bottom", composerPlainTextMode: false };
  native.get.mockResolvedValue(preferences);
  native.set.mockRejectedValueOnce(new Error("Actual primary IPC failure"));
  act(() => {
    useAppStore.setState({ shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    expect(useAppStore.getState().setShortcutBinding("commandPalette", "Alt+Shift+Y").ok).toBe(true);
  });
  const seeded = [...useAppStore.getState().shortcutBindings.commandPalette];
  let resetFailure: string | null | void = null;
  vi.mocked(showConfirm).mockImplementationOnce(async (options) => {
    resetFailure = await options.onConfirm?.();
    return !resetFailure;
  });
  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const host = toolbarHost();
  try {
    render(<><Behavior /><ShortcutsTab toolbarHost={host} /></>);
    fireEvent.click(await within(host).findByRole("button", { name: "全部重置为默认值" }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledTimes(1));
    expect(pushToast).toHaveBeenCalledWith("未能重置数字快捷键偏好，所有快捷键未变更。请重试。", "error");
    expect(pushToast).not.toHaveBeenCalledWith("Actual primary IPC failure", "error");
    expect(resetFailure).toBe("未能重置数字快捷键偏好，所有快捷键未变更。请重试。");
    expect(native.set).toHaveBeenCalledExactlyOnceWith({ primaryNumberShortcutTarget: "tabs" });
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(seeded);
    expect(within(host).getByRole("button", { name: "全部重置为默认值" })).toBeTruthy();
    expect(consoleErrorSpy).toHaveBeenCalled();
  } finally {
    consoleErrorSpy.mockRestore();
    localStorage.removeItem(LS.shortcutBindings);
  }
});

it("surfaces partial failure and preserves retry when externalBrowserLinkShortcut reset fails", async () => {
  const { LS } = await import("../stores/shared-helpers");
  let preferences = { primaryNumberShortcutTarget: "sidebar", externalBrowserLinkShortcut: "alt", defaultTerminalLocation: "bottom", composerPlainTextMode: false };
  native.get.mockResolvedValue(preferences);
  native.set.mockImplementation(async patch => {
    if ("externalBrowserLinkShortcut" in patch) throw new Error("Actual external IPC failure");
    preferences = { ...preferences, ...patch };
    for (const listener of native.listeners) listener(preferences as never);
    return preferences;
  });
  act(() => {
    useAppStore.setState({ shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS } });
    expect(useAppStore.getState().setShortcutBinding("commandPalette", "Alt+Shift+Y").ok).toBe(true);
  });
  let resetFailure: string | null | void = null;
  vi.mocked(showConfirm).mockImplementationOnce(async (options) => {
    resetFailure = await options.onConfirm?.();
    return !resetFailure;
  });
  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const host = toolbarHost();
  try {
    render(<><Behavior /><ShortcutsTab toolbarHost={host} /></>);
    fireEvent.click(await within(host).findByRole("button", { name: "全部重置为默认值" }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledTimes(1));
    expect(pushToast).toHaveBeenCalledWith("部分快捷键设置未能恢复（网页链接打开快捷键未保存），请重试。", "error");
    expect(pushToast).not.toHaveBeenCalledWith("Actual external IPC failure", "error");
    expect(resetFailure).toBe("部分快捷键设置未能恢复（网页链接打开快捷键未保存），请重试。");
    expect(useAppStore.getState().shortcutBindings.commandPalette).toEqual(DEFAULT_SHORTCUT_BINDINGS.commandPalette);
    expect(preferences.primaryNumberShortcutTarget).toBe("tabs");
    expect(preferences.externalBrowserLinkShortcut).toBe("alt");
    const retryBtn = within(host).getByRole("button", { name: "全部重置为默认值" });
    expect(retryBtn).toBeTruthy();

    native.set.mockImplementation(async patch => {
      preferences = { ...preferences, ...patch };
      for (const listener of native.listeners) listener(preferences as never);
      return preferences;
    });
    vi.mocked(showConfirm).mockImplementationOnce(async (options) => !(await options.onConfirm?.()));
    fireEvent.click(retryBtn);
    await waitFor(() => expect(within(host).queryByRole("button", { name: "全部重置为默认值" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(preferences.externalBrowserLinkShortcut).toBe("primary");
  } finally {
    consoleErrorSpy.mockRestore();
    localStorage.removeItem(LS.shortcutBindings);
  }
});

it("preserves the text search query, filtered results, and outer settings on composing Escape", async () => {
  const closeOuter = vi.fn();
  function Boundary() {
    const ref = useRef<HTMLElement>(null);
    useEscapeKey(closeOuter, true, ref);
    return <section ref={ref}><ShortcutsTab active /></section>;
  }
  render(<Boundary />);
  const search = await screen.findByRole("textbox", { name: "搜索键盘快捷键" }) as HTMLInputElement;
  await waitFor(() => expect(screen.getByRole("button", { name: /^切换到第 1–9 个标签页，当前：/ })).toHaveProperty("disabled", false));
  const initialRows = document.querySelectorAll("[data-shortcut-id]").length;
  expect(initialRows).toBeGreaterThan(0);

  fireEvent.change(search, { target: { value: "中文候选未确认" } });
  search.focus();
  expect(document.querySelectorAll("[data-shortcut-id]")).toHaveLength(0);

  for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
    expect(fireEvent.keyDown(search, { key: "Escape", ...composition })).toBe(true);
    expect(search.value).toBe("中文候选未确认");
    expect(document.querySelectorAll("[data-shortcut-id]")).toHaveLength(0);
    expect(document.activeElement).toBe(search);
    expect(closeOuter).not.toHaveBeenCalled();
  }

  expect(fireEvent.keyDown(search, { key: "Escape", isComposing: false })).toBe(false);
  expect(search.value).toBe("");
  expect(document.querySelectorAll("[data-shortcut-id]").length).toBe(initialRows);
  expect(closeOuter).not.toHaveBeenCalled();
});
