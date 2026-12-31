/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeneralTab, resolvePermissionsLearnMoreUrl } from "./GeneralTab";
import { NotificationsTab } from "./NotificationsTab";
import { useAppStore } from "../stores";
import type { DesktopPreferences, DesktopPreferenceTargets } from "../desktop/runtime";

const native = vi.hoisted(() => ({ preferences: null as DesktopPreferences | null, targets: null as DesktopPreferenceTargets | null, pendingKeys: new Set<string>(), update: vi.fn(), openExternal: vi.fn(),
  pickNotificationSound: vi.fn(), importNotificationSound: vi.fn(), previewNotificationSound: vi.fn(), getStartupStatus: vi.fn(), openStartupSettings: vi.fn() }));
const pluginsFeature = vi.hoisted(() => ({ state: { enabled: true, appsEnabled: true, locked: false, error: "" }, set: vi.fn() }));
vi.mock("../hooks/usePluginsFeature", () => ({ usePluginsFeature: () => pluginsFeature.state, setPluginsFeatureEnabled: pluginsFeature.set }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ ...native, error: "" }) }));
vi.mock("../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: native.targets, error: "" }) }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => true, desktop: () => ({ platformInfo: { platform: "win32" },
  preferences: { ...sidebarWidthHost, pickNotificationSound: native.pickNotificationSound, importNotificationSound: native.importNotificationSound, previewNotificationSound: native.previewNotificationSound,
    getStartupStatus: native.getStartupStatus, openStartupSettings: native.openStartupSettings },
  openExternal: native.openExternal, updates: {
  getStatus: () => Promise.resolve({ status: "unavailable" }), onStatus: () => () => {},
} }) }));

beforeEach(() => {
  native.targets = {
    fileOpenTargets: [
      { id: "vscode", label: "VS Code", kind: "editor", icon: "apps/vscode.svg" },
      { id: "visualStudio", label: "Visual Studio", kind: "editor", icon: "apps/visual-studio.png" },
      { id: "system", label: "Default app", kind: "systemDefault", icon: "apps/file-explorer.png", hidden: true },
    ],
    terminalShellTargets: [{ id: "powershell", label: "PowerShell" }, { id: "cmd", label: "Command Prompt" }],
  };
  native.preferences = {
    fileOpenTarget: "vscode", fileOpenTargetPerPath: { "C:/original-owner": "cursor" }, terminalShell: "powershell",
    defaultTaskDirectory: "C:/QA/long-real-original-task-directory", taskDirectoryOverride: null, defaultPermissionMode: "confirm", showFullAccess: true,
    enabledReasoningEfforts: ["low", "medium", "high", "xhigh", "ultra", "persistent"],
    localeOverride: "zh-CN", systemLocale: "en-US", confirmBeforeClose: "keyboardOnly", turnCompletionNotifications: "onlyWhenUnfocused",
    permissionNotifications: true, questionNotifications: true, autoArchiveAfterDays: 0, localHistoryCompression: false, notificationSound: "default", showBottomPanel: true,
    defaultWorkspaceFullView: false, popoutWindowShortcut: null, popoutWindowProjectlessDefault: false, confettiEnabled: false,
    urlOpenTarget: "external-browser", localUrlOpenTarget: "in-app-browser",
    showFullUrl: false, annotationScreenshotsMode: "always", dockIconPreference: "app-default", useFontSmoothing: true,
  };
  native.update.mockReset();
  native.pendingKeys = new Set();
  native.openExternal.mockReset();
  native.pickNotificationSound.mockReset();
  native.importNotificationSound.mockReset();
  native.previewNotificationSound.mockReset();
  native.getStartupStatus.mockReset().mockResolvedValue(false);
  native.openStartupSettings.mockReset().mockResolvedValue(undefined);
  pluginsFeature.state = { enabled: true, appsEnabled: true, locked: false, error: "" };
  pluginsFeature.set.mockReset().mockResolvedValue(true);
  useAppStore.setState({ draft: "ORIGINAL UNSENT DRAFT", availableModelOptions: [], allowedRemoteImageDomains: [], permissionMode: "confirm", sendShortcut: "enter", followUpBehavior: "queue" });
});
afterEach(cleanup);

it("F175: omits MiniCode-only close/bottom-panel/terminal-location rows absent from Codex 26.1218", async () => {
  render(<GeneralTab active />);
  await act(async () => {});
  expect(screen.queryByText("关闭窗口前确认")).toBeNull();
  expect(screen.queryByText("底部面板")).toBeNull();
  expect(screen.queryByText("默认终端位置")).toBeNull();
  expect(screen.queryByRole("switch", { name: "底部面板" })).toBeNull();
  expect(screen.queryByRole("radiogroup", { name: "默认终端位置" })).toBeNull();
});

it("F98: persists the start screen preference from the anchored General row", async () => {
  render(<GeneralTab active />);
  await act(async () => {});
  expect(document.getElementById("general-start-screen")?.getAttribute("data-settings-search-entry")).toBe("general-start-screen");
  fireEvent.click(screen.getByRole("button", { name: "启动界面，当前：上次打开的项目" }));
  const menu = screen.getByRole("menu", { name: "启动界面" });
  expect(within(menu).getByRole("menuitemradio", { name: "上次打开的项目", checked: true })).toBeTruthy();
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: "新聊天", checked: false }));
  expect(native.update).toHaveBeenLastCalledWith({ startScreen: "chat" });
});

it.each(["启动界面", "发送消息", "默认文件打开位置", "集成终端 Shell", "应用语言", "自动归档不活跃的聊天"])(
  "retires the %s dropdown with its page without changing the saved preference or draft", async label => {
    const view = render(<GeneralTab active />);
    await act(async () => {});
    const name = new RegExp(`^${label}，当前：`);
    const initialLabel = screen.getByRole("button", { name }).textContent;
    fireEvent.click(screen.getByRole("button", { name }));
    const role = label === "应用语言" ? "listbox" : "menu";
    expect(screen.getByRole(role, { name: label })).toBeTruthy();
    view.rerender(<GeneralTab active={false} />);
    expect(screen.queryByRole(role)).toBeNull();
    view.rerender(<GeneralTab active />);
    expect(screen.queryByRole(role)).toBeNull();
    expect(screen.getByRole("button", { name }).textContent).toBe(initialLabel);
    expect(screen.getByRole("button", { name })).toHaveProperty("disabled", false);
    expect(native.update).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ draft: "ORIGINAL UNSENT DRAFT", permissionMode: "confirm", sendShortcut: "enter" });
  },
);

it.each(["轮次完成通知", "通知提示音"])(
  "retires the %s notification dropdown with NotificationsTab without changing the saved preference or draft", async label => {
    const view = render(<NotificationsTab active />);
    await act(async () => {});
    const name = new RegExp(`^${label}，当前：`);
    const initialLabel = screen.getByRole("button", { name }).textContent;
    fireEvent.click(screen.getByRole("button", { name }));
    expect(screen.getByRole("menu", { name: label })).toBeTruthy();
    view.rerender(<NotificationsTab active={false} />);
    expect(screen.queryByRole("menu")).toBeNull();
    view.rerender(<NotificationsTab active />);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name }).textContent).toBe(initialLabel);
    expect(screen.getByRole("button", { name })).toHaveProperty("disabled", false);
    expect(native.update).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ draft: "ORIGINAL UNSENT DRAFT", permissionMode: "confirm", sendShortcut: "enter" });
  },
);

it("retires unconfirmed Full Access availability when leaving General without changing permissions", async () => {
  native.preferences = { ...native.preferences!, showFullAccess: false };
  const view = render(<GeneralTab active />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("switch", { name: "在编写器中显示完整访问权限" }));
  expect(screen.getByRole("dialog", { name: "要启用完整访问权限吗？" })).toBeTruthy();
  view.rerender(<GeneralTab active={false} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<GeneralTab active />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(native.update).not.toHaveBeenCalled();
  expect(screen.getByRole("switch", { name: "在编写器中显示完整访问权限" }).getAttribute("aria-checked")).toBe("false");
  expect(useAppStore.getState()).toMatchObject({ permissionMode: "confirm", draft: "ORIGINAL UNSENT DRAFT" });
});

it("reads Startup Apps only for the active page and ignores a read retired during navigation", async () => {
  let finish!: (value: boolean) => void;
  native.getStartupStatus.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<GeneralTab active={false} />);
  fireEvent.focus(window);
  expect(native.getStartupStatus).not.toHaveBeenCalled();
  view.rerender(<GeneralTab active />);
  expect(native.getStartupStatus).toHaveBeenCalledOnce();
  view.rerender(<GeneralTab active={false} />);
  fireEvent.focus(window);
  expect(native.getStartupStatus).toHaveBeenCalledOnce();
  view.rerender(<GeneralTab active />);
  const row = screen.getByText("登录时启动").closest(".settings-row")! as HTMLElement;
  await within(row).findByText("已关闭");
  await act(async () => finish(true));
  expect(within(row).getByText("已关闭")).toBeTruthy();
  expect(native.getStartupStatus).toHaveBeenCalledTimes(2);
  native.getStartupStatus.mockResolvedValueOnce(true);
  fireEvent.focus(window);
  await within(row).findByText("已开启");
  expect(native.getStartupStatus).toHaveBeenCalledTimes(3);
  expect(native.update).not.toHaveBeenCalled();
});

it("renders the real discovered app icon and full label and changes only the global preference", async () => {
  const view = render(<GeneralTab />);
  await act(async () => {});
  const trigger = screen.getByRole("button", { name: "默认文件打开位置，当前：VS Code" });
  expect(trigger.closest(".mc-select-menu")?.classList.contains("settings-select")).toBe(true);
  const selectedIcon = trigger.querySelector("img")!.getAttribute("src");
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "默认文件打开位置" });
  expect(menu.style.width).toBe("220px");
  expect(menu.querySelector<HTMLElement>(".mc-select-options")?.style.maxHeight).toBe("320px");
  expect(within(menu).getAllByRole("menuitemradio").map(option => option.textContent)).toEqual(["VS Code", "Visual Studio", "Default app"]);
  expect(within(menu).getByRole("menuitemradio", { name: "VS Code", checked: true }).querySelector("img")!.getAttribute("src")).toBe(selectedIcon);
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Visual Studio", checked: false }));
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ fileOpenTarget: "visualStudio" });
  expect(native.preferences!.fileOpenTargetPerPath).toEqual({ "C:/original-owner": "cursor" });
  native.preferences = { ...native.preferences!, fileOpenTarget: "visualStudio" };
  view.rerender(<GeneralTab />);
  expect(screen.getByRole("button", { name: "默认文件打开位置，当前：Visual Studio" }).querySelector("img")).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("publishes the actual available shell id and retains complete preference labels", async () => {
  render(<GeneralTab />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "集成终端 Shell，当前：PowerShell" }));
  const menu = screen.getByRole("menu", { name: "集成终端 Shell" });
  expect(menu.style.width).toBe("232px"); // sL's 220px shell list plus the two 6px gutters.
  expect(within(menu).getByRole("menuitem", { name: "PowerShell" }).querySelector('.mc-select-check[data-visible="true"]')).toBeTruthy();
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Command Prompt" }));
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ terminalShell: "cmd" });
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("leaves an unavailable app unselected and falls back to the first available shell label without writing either preference", async () => {
  native.preferences = { ...native.preferences!, fileOpenTarget: "cursor", terminalShell: "gitBash" };
  const view = render(<GeneralTab active />);
  await act(async () => {});
  const app = screen.getByRole("button", { name: "默认文件打开位置，当前：未找到目标" });
  expect(app.querySelector("img")).toBeNull();
  fireEvent.click(app);
  expect(screen.getAllByRole("menuitemradio", { checked: false })).toHaveLength(3);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  const shell = screen.getByRole("button", { name: "集成终端 Shell，当前：PowerShell" });
  fireEvent.click(shell);
  expect(screen.getByRole("menu").querySelector('.mc-select-check[data-visible="true"]')).toBeNull();
  native.targets = { fileOpenTargets: [], terminalShellTargets: [] };
  view.rerender(<GeneralTab active />);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(app).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "集成终端 Shell，当前：无可用 Shell" })).toHaveProperty("disabled", true);
  expect(native.update).not.toHaveBeenCalled();
});

it("persists turn completion, permission and question notifications inside NotificationsTab", () => {
  render(<NotificationsTab active />);
  const completion = screen.getByRole("button", { name: "轮次完成通知，当前：仅在未聚焦时" });
  expect(completion.closest(".mc-select-menu")?.classList.contains("settings-select")).toBe(true);
  fireEvent.click(completion);
  fireEvent.click(screen.getByRole("menuitem", { name: "始终" }));
  expect(native.update).toHaveBeenLastCalledWith({ turnCompletionNotifications: "always" }, { silent: true });
  fireEvent.click(screen.getByRole("switch", { name: "启用权限通知" }));
  expect(native.update).toHaveBeenLastCalledWith({ permissionNotifications: false }, { silent: true });
  fireEvent.click(screen.getByRole("switch", { name: "启用问题通知" }));
  expect(native.update).toHaveBeenLastCalledWith({ questionNotifications: false }, { silent: true });
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("keeps every General preference on the shared menu without embedding notification controls", async () => {
  const view = render(<GeneralTab />);
  await act(async () => {});
  const menus = [...view.container.querySelectorAll(".settings-row-control > .mc-select-menu.settings-select")];
  expect(menus.map(menu => menu.querySelector("button")!.getAttribute("aria-label")!.split("，当前：")[0])).toEqual([
    "启动界面", "默认文件打开位置", "集成终端 Shell", "应用语言", "自动归档不活跃的聊天", "发送消息",
  ]);
  expect(screen.queryByRole("button", { name: /轮次完成通知/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /通知提示音/ })).toBeNull();
  expect(view.container.querySelectorAll(".settings-row-control > select:not(.mc-select-native-proxy)")).toHaveLength(0);
  const taskPath = view.container.querySelector(".settings-general-task-path")!;
  expect(taskPath.textContent).toBe(native.preferences!.defaultTaskDirectory);
  expect(taskPath.hasAttribute("title")).toBe(false);
  expect(screen.queryByRole("button", { name: /智能体环境/ })).toBeNull();
});

it("changes the actual composer choices and keeps unrelated stored media preferences", async () => {
  useAppStore.setState({ remoteImagePolicy: "block", allowedRemoteImageDomains: ["images.example.com"] });
  render(<GeneralTab />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "发送消息，当前：按 Enter" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "始终按 Ctrl + Enter" }));
  expect(native.update).toHaveBeenLastCalledWith({ sendShortcut: "mod-enter" }, { silent: true, rethrow: true });
  fireEvent.click(screen.getByRole("button", { name: "引导" }));
  expect(native.update).toHaveBeenLastCalledWith({ followUpBehavior: "steer" }, { optimistic: true, silent: true });
  expect(screen.queryByText("高级", { selector: "summary" })).toBeNull();
  expect(screen.queryByRole("button", { name: /远程 Markdown 图片/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "清除列表" })).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ remoteImagePolicy: "block", allowedRemoteImageDomains: ["images.example.com"] });
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
  await act(async () => {});
});

it("keeps Queue and Steer as one keyboard-accessible segmented preference", async () => {
  const view = render(<GeneralTab />);
  await act(async () => {});
  const queue = screen.getByRole("button", { name: "排队", pressed: true });
  const steer = screen.getByRole("button", { name: "引导", pressed: false });
  expect(within(queue.closest<HTMLElement>('[role="group"]')!).getAllByRole("button")).toEqual([queue, steer]);
  expect([queue.tabIndex, steer.tabIndex]).toEqual([0, 0]);
  queue.focus();
  expect(fireEvent.keyDown(queue, { key: "ArrowRight" })).toBe(true);
  expect(document.activeElement).toBe(queue);
  expect(native.update).not.toHaveBeenCalled();
  steer.focus();
  fireEvent.click(steer);
  expect(native.update).toHaveBeenLastCalledWith({ followUpBehavior: "steer" }, { optimistic: true, silent: true });
  native.preferences = { ...native.preferences!, followUpBehavior: "steer" };
  view.rerender(<GeneralTab />);
  expect(steer.getAttribute("aria-pressed")).toBe("true");
  expect(queue.getAttribute("aria-pressed")).toBe("false");
  expect(document.activeElement).toBe(steer);
  for (const key of ["ArrowLeft", "Home", "End"]) expect(fireEvent.keyDown(steer, { key })).toBe(true);
  expect(document.activeElement).toBe(steer);
  expect(native.update).toHaveBeenCalledTimes(1);
  queue.focus();
  fireEvent.click(queue);
  expect(native.update).toHaveBeenLastCalledWith({ followUpBehavior: "queue" }, { optimistic: true, silent: true });
  native.preferences = { ...native.preferences!, followUpBehavior: "queue" };
  view.rerender(<GeneralTab />);
  expect(queue.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(queue);
  fireEvent.click(queue);
  expect(native.update).toHaveBeenCalledTimes(3);
  expect(native.update).toHaveBeenLastCalledWith({ followUpBehavior: "queue" }, { optimistic: true, silent: true });
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("persists real maintenance choices in GeneralTab and a native sound selection in NotificationsTab while retaining the original draft", async () => {
  native.previewNotificationSound.mockResolvedValue(undefined);
  const generalView = render(<GeneralTab />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "自动归档不活跃的聊天，当前：永不" }));
  const menu = screen.getByRole("menu", { name: "自动归档不活跃的聊天" });
  expect(within(menu).getAllByRole("menuitemradio").map(option => option.textContent)).toEqual(["永不", "1 天", "7 天", "14 天", "30 天", "90 天"]);
  expect(within(menu).getByRole("menuitemradio", { name: "永不" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: "14 天" }));
  expect(native.update).toHaveBeenLastCalledWith({ autoArchiveAfterDays: 14 }, { optimistic: true, silent: true });
  expect(menu.isConnected).toBe(false);
  fireEvent.click(screen.getByRole("switch", { name: "压缩本地保存的聊天历史记录" }));
  expect(native.update).toHaveBeenLastCalledWith({ localHistoryCompression: true }, { optimistic: true, silent: true });
  generalView.unmount();

  render(<NotificationsTab active />);
  fireEvent.click(screen.getByRole("button", { name: "通知提示音，当前：默认" }));
  expect(screen.getAllByRole("menuitem").map(option => option.textContent)).toEqual(["默认", "经典", "无", "选择自定义提示音…"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "经典" }));
  await waitFor(() => expect(native.previewNotificationSound).toHaveBeenCalledExactlyOnceWith("classic"));
  expect(native.update).toHaveBeenLastCalledWith({ notificationSound: "classic" }, { silent: true });
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("canceling the native custom sound picker retains the saved sound", async () => {
  native.pickNotificationSound.mockResolvedValue(null);
  render(<NotificationsTab active />);
  fireEvent.click(screen.getByRole("button", { name: "通知提示音，当前：默认" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "选择自定义提示音…" }));
  await waitFor(() => expect(native.pickNotificationSound).toHaveBeenCalledExactlyOnceWith("选择通知提示音"));
  expect(native.importNotificationSound).not.toHaveBeenCalled();
  expect(native.update).not.toHaveBeenCalled();
  expect(native.previewNotificationSound).toHaveBeenCalledExactlyOnceWith("none");
});

it("uses the real Startup Apps and license detail consumers without changing unrelated preferences", async () => {
  const onOpenLicenses = vi.fn();
  render(<GeneralTab onOpenLicenses={onOpenLicenses} />);
  await waitFor(() => expect(native.getStartupStatus).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "打开“启动应用”" }));
  await waitFor(() => expect(native.openStartupSettings).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "查看" }));
  expect(onOpenLicenses).toHaveBeenCalledOnce();
  expect(native.update).not.toHaveBeenCalled();
  expect(native.preferences!.showBottomPanel).toBe(true);
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("the global plugins switch uses the true feature mutation and preserves per-chat state", async () => {
  let complete!: (value: boolean) => void;
  pluginsFeature.set.mockReturnValueOnce(new Promise<boolean>(resolve => { complete = resolve; }));
  const view = render(<GeneralTab />);
  await act(async () => {});
  const toggle = screen.getByRole("switch", { name: "切换插件" });
  expect(toggle.closest(".settings-row")?.id).toBe("general-plugins");
  expect(screen.getByText("允许 MiniCode 使用已安装的插件")).toBeTruthy();
  fireEvent.click(toggle);
  await vi.waitFor(() => expect(pluginsFeature.set).toHaveBeenCalledExactlyOnceWith(false));
  expect(screen.queryByText("重启 MiniCode 以应用此更改")).toBeNull();
  await act(async () => complete(true));
  expect(native.update).not.toHaveBeenCalled();
  expect(await screen.findByText("重启 MiniCode 以应用此更改")).toBeTruthy();
  view.rerender(<GeneralTab active={false} />);
  view.rerender(<GeneralTab active />);
  expect(screen.getByText("允许 MiniCode 使用已安装的插件")).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("hides the general plugins row when apps is disabled and keeps a managed false disabled", async () => {
  pluginsFeature.state.appsEnabled = false;
  const view = render(<GeneralTab />);
  await act(async () => {});
  expect(screen.queryByRole("switch", { name: "切换插件" })).toBeNull();
  pluginsFeature.state = { enabled: false, appsEnabled: true, locked: true, error: "" };
  view.rerender(<GeneralTab />);
  const toggle = screen.getByRole("switch", { name: "切换插件" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle).toHaveProperty("disabled", true);
  fireEvent.click(toggle);
  expect(pluginsFeature.set).not.toHaveBeenCalled();
});

it("selects Source's multiline Enter mode and displays the committed preference without changing the current draft", async () => {
  const view = render(<GeneralTab />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "发送消息，当前：按 Enter" }));
  expect(screen.getAllByRole("menuitem").map(option => option.textContent)).toEqual([
    "按 Enter", "按 Ctrl + Enter 换行", "始终按 Ctrl + Enter",
  ]);
  fireEvent.click(screen.getByRole("menuitem", { name: "按 Ctrl + Enter 换行" }));
  expect(native.update).toHaveBeenLastCalledWith({ sendShortcut: "cmdIfMultiline" }, { silent: true, rethrow: true });
  native.preferences = { ...native.preferences!, sendShortcut: "cmdIfMultiline" };
  view.rerender(<GeneralTab />);
  expect(screen.getByRole("button", { name: "发送消息，当前：按 Ctrl + Enter 换行" })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ draft: "ORIGINAL UNSENT DRAFT", followUpBehavior: "queue", permissionMode: "confirm" });
  await act(async () => {});
});

it("confirms only Full access visibility and leaves cancellation, the active permission mode, and drafts intact", async () => {
  native.preferences = { ...native.preferences!, showFullAccess: false, urlOpenTarget: "in-app-browser" };
  render(<GeneralTab />);
  await act(async () => {});
  const toggle = screen.getByRole("switch", { name: "在编写器中显示完整访问权限" });
  fireEvent.click(toggle);
  let dialog = screen.getByRole("dialog", { name: "要启用完整访问权限吗？" });
  expect(native.update).not.toHaveBeenCalled();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(native.update).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  dialog = screen.getByRole("dialog", { name: "要启用完整访问权限吗？" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(native.update).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  dialog = screen.getByRole("dialog", { name: "要启用完整访问权限吗？" });
  fireEvent.click(within(dialog).getByRole("link", { name: "了解更多" }));
  expect(native.openExternal).toHaveBeenCalledExactlyOnceWith("https://developers.openai.com/codex/config-basic");
  const confirm = screen.getByRole("button", { name: "确认" });
  expect(confirm.getAttribute("type")).toBe("submit");
  expect(confirm.querySelector("svg")).toBeTruthy();
  fireEvent.click(confirm);
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ showFullAccess: true });
  expect(useAppStore.getState().permissionMode).toBe("confirm");
  expect(useAppStore.getState().draft).toBe("ORIGINAL UNSENT DRAFT");
});

it("hides Full access immediately without a confirmation or changing the mandatory default option", async () => {
  render(<GeneralTab />);
  await act(async () => {});
  const mandatory = screen.getByRole("switch", { name: "默认权限始终显示" }) as HTMLButtonElement;
  expect(mandatory.disabled).toBe(true);
  expect(mandatory.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("switch", { name: "在编写器中显示完整访问权限" }));
  expect(native.update).toHaveBeenCalledExactlyOnceWith({ showFullAccess: false });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("uses the source HTTPS config validation and config-basic fallback for permission documentation", async () => {
  const fallback = "https://developers.openai.com/codex/config-basic";
  expect(resolvePermissionsLearnMoreUrl()).toBe(fallback);
  for (const url of [undefined, null, false, 42, {}, "", "http://example.test/config", "HTTPS://example.test/config", " https://example.test/config", "javascript:alert(1)"]) {
    expect(resolvePermissionsLearnMoreUrl({ url })).toBe(fallback);
  }
  for (const url of ["https://example.test/config?native=1#permissions", "https://"]) {
    expect(resolvePermissionsLearnMoreUrl({ url })).toBe(url);
  }
  render(<GeneralTab />);
  await act(async () => {});
  expect(screen.getByRole("link", { name: "了解更多" }).getAttribute("href")).toBe(fallback);
  expect(native.update).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ permissionMode: "confirm", draft: "ORIGINAL UNSENT DRAFT" });
});

it("shows loading state and disables the notification sound menu when notificationSound is pending", () => {
  native.pendingKeys = new Set(["notificationSound"]);
  render(<NotificationsTab active />);
  const trigger = screen.getByRole("button", { name: "通知提示音，当前：默认" }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
  expect(trigger.getAttribute("aria-busy")).toBe("true");
  expect(trigger.querySelector("[data-loading-indicator] svg")).toBeTruthy();
  fireEvent.click(trigger);
  expect(screen.queryByRole("menu", { name: "通知提示音" })).toBeNull();
});

it("W8VIS-07 & W6CSS-05: renders Desktop notifications heading, Dot notification toggle, and unified ellipsis task-path styling", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const generalCss = readFileSync(resolve(process.cwd(), "src/overlays/GeneralTab.css"), "utf8");
  const settingsCss = readFileSync(resolve(process.cwd(), "src/overlays/SettingsCenter.css"), "utf8");
  expect(generalCss).toMatch(/\.settings-general-task-path\s*\{[^}]*text-overflow:\s*ellipsis/);
  expect(settingsCss).not.toContain(".settings-general-task-path");

  render(<NotificationsTab active />);
  expect(screen.getByRole("heading", { level: 3, name: "桌面通知" })).toBeTruthy();
  const dotSwitch = screen.getByRole("switch", { name: "启用 dot 通知" });
  expect(dotSwitch.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(dotSwitch);
  expect(native.update).toHaveBeenLastCalledWith({ dotNotifications: false }, { silent: true });
});

it("paints a single outer .5px ring in light mode and a single inset .5px ring in dark mode on GeneralTab select popovers", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const styleEl = document.createElement("style");
  styleEl.textContent = readFileSync(resolve(process.cwd(), "src/overlays/GeneralTab.css"), "utf8");
  document.head.appendChild(styleEl);
  const prevTheme = document.documentElement.getAttribute("data-theme");
  try {
    render(<GeneralTab active />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: /^发送消息，当前：/ }));
    const menu = screen.getByRole("menu", { name: "发送消息" });

    document.documentElement.setAttribute("data-theme", "light");
    const lightShadow = getComputedStyle(menu).getPropertyValue("--settings-menu-shadow").trim();
    expect(lightShadow.match(/var\(--settings-menu-ring\)/g)).toHaveLength(1);
    expect(lightShadow).not.toContain("inset");

    document.documentElement.setAttribute("data-theme", "dark");
    const darkShadow = getComputedStyle(menu).getPropertyValue("--settings-menu-shadow").trim();
    expect(darkShadow.match(/var\(--settings-menu-ring\)/g)).toHaveLength(1);
    expect(darkShadow).toContain("inset var(--settings-menu-ring)");
  } finally {
    if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevTheme);
    styleEl.remove();
  }
});
