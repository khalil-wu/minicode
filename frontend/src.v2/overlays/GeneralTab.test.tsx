/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../test/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeneralTab } from "./GeneralTab";
import { OpenSourceLicenses } from "./OpenSourceLicenses";
import { useAppStore } from "../stores";
import type { DesktopPreferenceTargets } from "../desktop/runtime";

const fixture = vi.hoisted(() => ({ update: vi.fn(), updates: vi.fn(), platform: "linux",
  quickChat: null as Record<string, unknown> | null,
  help: null as Record<string, unknown> | null,
  regionScreenshot: null as Record<string, unknown> | null,
  getOpenSourceLicenses: vi.fn(async () => ""),
  preferences: {
  defaultTaskDirectory: "C:/AuthoredTasks", taskDirectoryOverride: "C:/AuthoredTasks",
  fileOpenTarget: "minicode", terminalShell: "system",
  localeOverride: "zh-CN", confirmBeforeClose: "keyboardOnly", showFullAccess: true, showBottomPanel: true,
  autoArchiveAfterDays: 0, localHistoryCompression: false, notificationSound: "none", turnCompletionNotifications: "never",
  permissionNotifications: false, questionNotifications: false, showContextWindowUsage: false,
  enabledReasoningEfforts: ["low", "medium", "high", "xhigh", "ultra", "persistent"],
  defaultWorkspaceFullView: false, popoutWindowShortcut: null as string | null, popoutWindowProjectlessDefault: false, confettiEnabled: false,
  autoInstallUpdatesWhenIdle: false,
  defaultTerminalLocation: "bottom", macMenuBarEnabled: true, preventSleepWhileRunning: false,
}, targets: null as DesktopPreferenceTargets | null, targetsError: "" }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: fixture.preferences, error: "", update: fixture.update }) }));
vi.mock("../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: fixture.targets, error: fixture.targetsError }) }));
vi.mock("../hooks/usePluginsFeature", () => ({ usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }), setPluginsFeatureEnabled: vi.fn() }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => true, desktop: () => ({ platformInfo: { platform: fixture.platform },
  ...(fixture.quickChat ? { quickChat: fixture.quickChat } : {}),
  ...(fixture.help ? { help: fixture.help } : {}),
  ...(fixture.regionScreenshot ? { regionScreenshot: fixture.regionScreenshot } : {}),
  preferences: { ...sidebarWidthHost, getStartupStatus: async () => false, getOpenSourceLicenses: fixture.getOpenSourceLicenses }, updates: { getStatus: fixture.updates } }) }));
beforeEach(() => {
  vi.clearAllMocks(); fixture.update.mockResolvedValue(undefined);
  fixture.quickChat = null;
  fixture.help = null;
  fixture.regionScreenshot = null;
  fixture.getOpenSourceLicenses.mockReset().mockResolvedValue("");
  fixture.targets = { fileOpenTargets: [{ id: "minicode", label: "MiniCode", kind: "editor" }], terminalShellTargets: [] };
  fixture.targetsError = "";
  fixture.preferences.popoutWindowShortcut = null;
  fixture.preferences.autoInstallUpdatesWhenIdle = false;
  fixture.platform = "linux";
  fixture.preferences.defaultTerminalLocation = "bottom";
  fixture.preferences.macMenuBarEnabled = true;
  fixture.preferences.preventSleepWhileRunning = false;
  fixture.preferences.defaultWorkspaceFullView = false; fixture.preferences.popoutWindowProjectlessDefault = false; fixture.preferences.confettiEnabled = false;
  useAppStore.setState({ draft: "Original unsent draft", attachments: [], availableModelOptions: [], composerPlainTextMode: false, sendShortcut: "enter", followUpBehavior: "queue" });
});
afterEach(cleanup);

it("keeps unrelated settings usable while application discovery is loading or fails", () => {
  fixture.targets = null;
  const view = render(<GeneralTab />);
  expect(screen.getByRole("button", { name: /^默认文件打开位置，当前：/ })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("switch", { name: "底部面板" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ showBottomPanel: false });
  fixture.targetsError = "Actual application discovery error";
  view.rerender(<GeneralTab />);
  expect(screen.getByRole("alert").textContent).toBe("Actual application discovery error");
  fireEvent.click(screen.getByRole("switch", { name: "默认使用完整视图" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ defaultWorkspaceFullView: true });
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
});

it("keeps the conditional directory Reset and source terminal setting while preserving the unsent draft", () => {
  render(<GeneralTab />);
  expect(screen.getByRole("button", { name: "重置" })).toBeTruthy();
  expect(screen.getByRole("radiogroup", { name: "默认终端位置" })).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "右侧" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ defaultTerminalLocation: "right" });
  expect(screen.queryByLabelText("新任务默认权限")).toBeNull();
  expect(screen.queryByText("高级")).toBeNull();
  expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
  expect(screen.queryByText("从其他 AI 应用导入")).toBeNull();
  expect(fixture.updates).not.toHaveBeenCalled();
  expect(fixture.preferences.taskDirectoryOverride).toBe("C:/AuthoredTasks");
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
});

it("renders native task power on supported platforms and menu bar availability only on macOS", () => {
  fixture.platform = "darwin";
  const view = render(<GeneralTab />);
  fireEvent.click(screen.getByRole("switch", { name: "在菜单栏中显示 MiniCode" }));
  fireEvent.click(screen.getByRole("switch", { name: "运行时防止系统休眠" }));
  expect(fixture.update.mock.calls).toEqual([[{ macMenuBarEnabled: false }], [{ preventSleepWhileRunning: true }]]);
  fixture.platform = "win32";
  view.rerender(<GeneralTab />);
  expect(screen.queryByRole("switch", { name: "在菜单栏中显示 MiniCode" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "运行时防止系统休眠" })).toBeNull();
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
});

it("describes the actual inverse follow-up shortcut for the selected send behavior", () => {
  const view = render(<GeneralTab />);
  expect(screen.getByText(/按 Ctrl\+⏎ 可对单条消息执行相反行为/)).toBeTruthy();
  act(() => useAppStore.setState({ sendShortcut: "mod-enter" }));
  view.rerender(<GeneralTab />);
  expect(screen.getByText(/按 Ctrl\+Shift\+⏎ 可对单条消息执行相反行为/)).toBeTruthy();
  expect(screen.getByText("在新聊天中以完整视图打开内容标签页。")).toBeTruthy();
});

it("writes the actual full-view, standalone Popout and Toys preference fields without firing a celebration", () => {
  render(<GeneralTab />);
  fireEvent.click(screen.getByRole("switch", { name: "默认使用完整视图" }));
  fireEvent.click(screen.getByRole("switch", { name: "默认将弹出窗口设为独立聊天" }));
  fireEvent.click(screen.getByRole("switch", { name: "彩纸礼炮" }));
  expect(fixture.update.mock.calls).toEqual([[{ defaultWorkspaceFullView: true }], [{ popoutWindowProjectlessDefault: true }], [{ confettiEnabled: true }]]);
  expect(document.querySelector("canvas")).toBeNull();
});

it("records the native global accelerator, supports clear and withdraws recording when its page hides", async () => {
  const view = render(<GeneralTab />);
  fireEvent.click(screen.getByRole("button", { name: "为“弹出窗口快捷键”设置快捷键" }));
  await act(async () => fireEvent.keyDown(window, { key: "p", code: "KeyP", ctrlKey: true, altKey: true }));
  expect(fixture.update).toHaveBeenCalledExactlyOnceWith({ popoutWindowShortcut: "CommandOrControl+Alt+P" });
  fixture.preferences.popoutWindowShortcut = "CommandOrControl+Alt+P";
  view.rerender(<GeneralTab />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "清除弹出窗口快捷键" })));
  expect(fixture.update).toHaveBeenLastCalledWith({ popoutWindowShortcut: null });
  fireEvent.click(screen.getByRole("button", { name: "为“弹出窗口快捷键”设置快捷键" }));
  view.rerender(<GeneralTab active={false} />);
  fireEvent.keyDown(window, { key: "x", code: "KeyX", ctrlKey: true });
  expect(fixture.update).toHaveBeenCalledTimes(2);
});


it("writes composer behaviors through the desktop owner without changing the local draft before confirmation", () => {
  render(<GeneralTab />);
  fireEvent.click(screen.getByRole("button", { name: /^发送快捷键，当前：/ }));
  fireEvent.click(screen.getByRole("option", { name: "总是使用 Ctrl + Enter" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ sendShortcut: "mod-enter" });
  fireEvent.click(screen.getByRole("radio", { name: "引导" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ followUpBehavior: "steer" });
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "enter", followUpBehavior: "queue", draft: "Original unsent draft" });
});

it("W10APP-11, W11DESK-11, W11DESK-09: persists autoInstallUpdatesWhenIdle, configures Quick Chat hotkey with conflict display, and triggers Help diagnostics IPC", async () => {
  const toggleQuickChat = vi.fn(async () => ({ state: "opened", visible: true, focused: true }));
  const setQuickChatHotkey = vi.fn(async (hotkey: string | null) => ({
    enabled: true,
    configuredHotkey: hotkey,
    registeredAccelerator: hotkey,
    conflict: null,
  }));
  const getHotkeyState = vi.fn(async () => ({
    enabled: true,
    configuredHotkey: "Alt+Space",
    registeredAccelerator: "Alt+Shift+Space",
    conflict: { desired: "Alt+Space", reason: "launcher-conflict" },
  }));
  fixture.quickChat = { open: vi.fn(async () => true), toggle: toggleQuickChat, getHotkeyState, setHotkey: setQuickChatHotkey };

  let emitTrace: ((state: { state: string }) => void) | null = null;
  const openAbout = vi.fn(async () => true);
  const openTaskManager = vi.fn(async () => true);
  const toggleTrace = vi.fn(async () => ({ state: "recording" }));
  const restartRecordStartup = vi.fn(async () => ({ scheduled: true }));
  fixture.help = {
    openAbout,
    openTaskManager,
    getTaskMetrics: vi.fn(async () => ({ capturedAt: "", mainPid: 1, processes: [] })),
    toggleTrace,
    getTraceState: vi.fn(async () => ({ state: "idle" })),
    restartRecordStartup,
    onTraceStateChanged: (cb: (state: { state: string }) => void) => { emitTrace = cb; return () => { emitTrace = null; }; },
  };

  render(<GeneralTab />);

  // W10APP-11: autoInstallUpdatesWhenIdle toggle
  fireEvent.click(screen.getByRole("switch", { name: "空闲时自动安装更新" }));
  expect(fixture.update).toHaveBeenCalledWith({ autoInstallUpdatesWhenIdle: true });

  // W11DESK-11 & W10FW4-05: Quick Chat hotkey state + conflict banner + recording + clear ("") + restore default (null) + toggle
  expect(await screen.findByText(/热键 Alt\+Space 存在冲突/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "唤起" }));
  expect(toggleQuickChat).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "清除快速聊天全局热键" }));
  await waitFor(() => expect(setQuickChatHotkey).toHaveBeenCalledWith(""));
  fireEvent.click(screen.getByRole("button", { name: "恢复默认快速聊天热键" }));
  await waitFor(() => expect(setQuickChatHotkey).toHaveBeenCalledWith(null));
  fireEvent.click(screen.getByRole("button", { name: "设置快速聊天全局热键" }));
  await act(async () => { fireEvent.keyDown(window, { key: "k", code: "KeyK", ctrlKey: true, altKey: true }); });
  expect(setQuickChatHotkey).toHaveBeenCalledWith("CommandOrControl+Alt+K");

  // W11DESK-09: Help About, Task Manager, Trace toggle + state update, Restart & Record Startup
  fireEvent.click(screen.getByRole("button", { name: "关于 MiniCode" }));
  fireEvent.click(screen.getByRole("button", { name: "任务管理器" }));
  expect(openAbout).toHaveBeenCalledOnce();
  expect(openTaskManager).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "开始录制 Trace" }));
  expect(toggleTrace).toHaveBeenCalledOnce();
  await act(async () => { emitTrace?.({ state: "recording" }); });
  expect(await screen.findByRole("button", { name: "停止 Trace" })).toBeTruthy();
  await act(async () => { emitTrace?.({ state: "idle" }); });
  fireEvent.click(screen.getByRole("button", { name: "重启并录制启动 Trace" }));
  expect(restartRecordStartup).toHaveBeenCalledOnce();
});

it("DTX-10: paginates OpenSourceLicenses via offset/limit instead of blocking on a single full read", async () => {
  fixture.getOpenSourceLicenses
    .mockResolvedValueOnce({
      text: "PAGE-1-NOTICES\n",
      offset: 0,
      limit: 65536,
      bytesRead: 65536,
      totalBytes: 131072,
      hasMore: true,
      nextOffset: 65536,
    } as never)
    .mockResolvedValueOnce({
      text: "PAGE-2-NOTICES\n",
      offset: 65536,
      limit: 65536,
      bytesRead: 65536,
      totalBytes: 131072,
      hasMore: false,
      nextOffset: 131072,
    } as never);

  render(<OpenSourceLicenses onBack={vi.fn()} />);
  expect(await screen.findByText(/PAGE-1-NOTICES/)).toBeTruthy();
  expect(fixture.getOpenSourceLicenses).toHaveBeenNthCalledWith(1, { offset: 0, limit: 65536 });
  fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
  expect(await screen.findByText(/PAGE-2-NOTICES/)).toBeTruthy();
  expect(fixture.getOpenSourceLicenses).toHaveBeenNthCalledWith(2, { offset: 65536, limit: 65536 });
  expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
});

it("W11DESK-15: configures region screenshot hotkeys, surfaces conflicts, and triggers selection capture", async () => {
  const getHotkeys = vi.fn(async () => ({
    hotkeys: { screenshotToCurrentChat: "Control+Shift+4", screenshotToNewChat: "Control+Alt+Shift+4" },
    status: {
      screenshotToCurrentChat: { accelerator: "Control+Shift+4", registered: true, error: "" },
      screenshotToNewChat: { accelerator: "Control+Alt+Shift+4", registered: false, error: "Shortcut in use by another app" },
    },
    defaults: { screenshotToCurrentChat: "Control+Shift+4", screenshotToNewChat: "Control+Alt+Shift+4" },
    platform: "darwin",
  }));
  const setHotkeys = vi.fn(async (patch: Record<string, string | null>) => ({
    hotkeys: { screenshotToCurrentChat: patch.screenshotToCurrentChat ?? "Control+Shift+4", screenshotToNewChat: patch.screenshotToNewChat ?? "Control+Alt+Shift+4" },
    status: {},
    defaults: { screenshotToCurrentChat: "Control+Shift+4", screenshotToNewChat: "Control+Alt+Shift+4" },
    platform: "darwin",
  }));
  const triggerSelection = vi.fn(async () => ({ ok: true }));
  fixture.regionScreenshot = {
    getHotkeys,
    setHotkeys,
    triggerSelection,
    onHotkeysChanged: () => () => {},
    onSelectionShortcut: () => () => {},
  };

  render(<GeneralTab onOpenLicenses={vi.fn()} />);
  expect(await screen.findByText("Shortcut in use by another app")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "立即截图" }));
  expect(triggerSelection).toHaveBeenCalledWith({ destination: "current" });

  fireEvent.click(screen.getByRole("button", { name: "截图并新建" }));
  expect(triggerSelection).toHaveBeenCalledWith({ destination: "new" });

  fireEvent.click(screen.getByRole("button", { name: "清除区域截图到当前对话热键" }));
  await waitFor(() => expect(setHotkeys).toHaveBeenCalledWith({ screenshotToCurrentChat: null }));
});

it("W11SET-11 & W8FE1-13: persists experience toggles to workbenchPreferences with zero orphan events and resets popout hotkey", async () => {
  const orphanSpy = vi.fn();
  window.addEventListener("settings:general-experience-prefs-changed", orphanSpy);
  fixture.preferences.popoutWindowShortcut = "Mod+Shift+O";
  useAppStore.getState().setWorkbenchPreferences({
    showEducationalTips: true,
    showHomepageSuggestions: true,
    showMessagePredictions: true,
  });
  try {
    render(<GeneralTab onOpenLicenses={vi.fn()} />);

    const tipsToggle = screen.getByTestId("general-educational-tips-toggle");
    const suggestionsToggle = screen.getByTestId("general-homepage-suggestions-toggle");
    const predictionsToggle = screen.getByTestId("general-message-predictions-toggle");
    expect(tipsToggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(tipsToggle);
    expect(tipsToggle.getAttribute("aria-checked")).toBe("false");
    expect(useAppStore.getState().workbenchPreferences.showEducationalTips).toBe(false);

    // Consumer proof: ComposerTipsBanner hides when showEducationalTips is false
    const { ComposerTipsBanner } = await import("../composer/ComposerTipsBanner");
    const tipView = render(<ComposerTipsBanner />);
    expect(tipView.queryByTestId("composer-tip-banner")).toBeNull();
    act(() => useAppStore.getState().setWorkbenchPreferences({ showEducationalTips: true }));
    expect(tipView.queryByTestId("composer-tip-banner")).toBeTruthy();
    tipView.unmount();

    fireEvent.click(suggestionsToggle);
    expect(useAppStore.getState().workbenchPreferences.showHomepageSuggestions).toBe(false);

    fireEvent.click(predictionsToggle);
    expect(useAppStore.getState().workbenchPreferences.showMessagePredictions).toBe(false);

    expect(orphanSpy).not.toHaveBeenCalled();

    const resetBtn = screen.getByTestId("popout-hotkey-reset");
    fireEvent.click(resetBtn);
    await waitFor(() => expect(fixture.update).toHaveBeenCalledWith({ popoutWindowShortcut: null }));
  } finally {
    window.removeEventListener("settings:general-experience-prefs-changed", orphanSpy);
    useAppStore.getState().setWorkbenchPreferences({
      showEducationalTips: true,
      showHomepageSuggestions: true,
      showMessagePredictions: true,
    });
  }
});

it("W15A-HOLD-03: aborts popout hotkey save without calling update when a conflicting shortcut is recorded", async () => {
  useAppStore.setState({ shortcutBindings: { settings: "Mod+Comma" } as never });
  render(<GeneralTab onOpenLicenses={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "为“弹出窗口快捷键”设置快捷键" }));
  fireEvent.keyDown(window, { key: ",", code: "Comma", ctrlKey: true });
  expect(await screen.findByTestId("popout-hotkey-conflict")).toBeTruthy();
  expect(fixture.update).not.toHaveBeenCalled();
});

it("AUDIT261204-W10CHK-08: keeps defaultTerminalLocation visible and interactive when showBottomPanel is false", () => {
  fixture.preferences.showBottomPanel = false;
  fixture.preferences.defaultTerminalLocation = "bottom";
  render(<GeneralTab onOpenLicenses={vi.fn()} />);
  const locationGroup = screen.getByRole("radiogroup", { name: "默认终端位置" });
  expect(locationGroup).toBeTruthy();
  const rightOption = screen.getByRole("radio", { name: "右侧" }) as HTMLButtonElement;
  expect(rightOption.disabled).toBe(false);
  fireEvent.click(rightOption);
  expect(fixture.update).toHaveBeenLastCalledWith({ defaultTerminalLocation: "right" });
  fixture.preferences.showBottomPanel = true;
});
