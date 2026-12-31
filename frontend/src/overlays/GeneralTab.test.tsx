/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeneralTab } from "./GeneralTab";
import { OpenSourceLicenses } from "./OpenSourceLicenses";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import type { DesktopPreferenceTargets, UpdateStatus } from "../desktop/runtime";

const fixture = vi.hoisted(() => ({ update: vi.fn(), updates: vi.fn(), platform: "linux",
  updateApi: null as Record<string, unknown> | null,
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
vi.mock("../hooks/usePluginsFeature", () => ({ usePluginsFeature: () => ({ enabled: false, appsEnabled: true, locked: false, error: "" }), setPluginsFeatureEnabled: vi.fn() }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => true, desktop: () => ({ platformInfo: { platform: fixture.platform },
  ...(fixture.quickChat ? { quickChat: fixture.quickChat } : {}),
  ...(fixture.help ? { help: fixture.help } : {}),
  ...(fixture.regionScreenshot ? { regionScreenshot: fixture.regionScreenshot } : {}),
  preferences: { ...sidebarWidthHost, getStartupStatus: async () => false, getOpenSourceLicenses: fixture.getOpenSourceLicenses },
  updates: fixture.updateApi ?? { getStatus: fixture.updates } }) }));
beforeEach(() => {
  vi.clearAllMocks(); fixture.update.mockResolvedValue(undefined);
  fixture.quickChat = null;
  fixture.help = null;
  fixture.regionScreenshot = null;
  fixture.updateApi = null;
  fixture.getOpenSourceLicenses.mockReset().mockResolvedValue("");
  fixture.targets = { fileOpenTargets: [{ id: "minicode", label: "MiniCode", kind: "editor" }], terminalShellTargets: [] };
  fixture.targetsError = "";
  fixture.preferences.showFullAccess = true;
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
  fireEvent.click(screen.getByRole("switch", { name: "在编写器中显示完整访问权限" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ showFullAccess: false });
  fixture.targetsError = "Actual application discovery error";
  view.rerender(<GeneralTab />);
  expect(screen.getByRole("alert").textContent).toBe("Actual application discovery error");
  fireEvent.click(screen.getByRole("switch", { name: "默认使用完整视图" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ defaultWorkspaceFullView: true });
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
});

it("keeps the conditional directory Reset without changing stored terminal preferences or the unsent draft", () => {
  render(<GeneralTab />);
  expect(screen.getByRole("button", { name: "重置" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重置" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ defaultTaskDirectory: null });
  expect(fixture.preferences.defaultTerminalLocation).toBe("bottom");
  expect(screen.queryByLabelText("新任务默认权限")).toBeNull();
  expect(screen.queryByText("高级")).toBeNull();
  expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
  expect(screen.queryByText("从其他 AI 应用导入")).toBeNull();
  expect(fixture.updates).not.toHaveBeenCalled();
  expect(fixture.preferences.taskDirectoryOverride).toBe("C:/AuthoredTasks");
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
});

it("renders native task power on supported platforms and menu bar availability only on macOS", async () => {
  fixture.platform = "darwin";
  const view = render(<GeneralTab />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("switch", { name: "在菜单栏中显示 MiniCode" }));
  fireEvent.click(screen.getByRole("switch", { name: "运行时防止系统休眠" }));
  expect(fixture.update.mock.calls).toEqual([[{ macMenuBarEnabled: false }, { silent: true }], [{ preventSleepWhileRunning: true }]]);
  fixture.platform = "win32";
  view.rerender(<GeneralTab />);
  await act(async () => {});
  expect(screen.queryByRole("switch", { name: "在菜单栏中显示 MiniCode" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "运行时防止系统休眠" })).toBeNull();
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
});

it("describes the actual inverse follow-up shortcut for the selected send behavior", () => {
  const view = render(<GeneralTab />);
  expect(screen.getByText(/按 Ctrl\+⏎ 可对单条消息执行相反操作/)).toBeTruthy();
  act(() => useAppStore.setState({ sendShortcut: "mod-enter" }));
  view.rerender(<GeneralTab />);
  expect(screen.getByText(/按 Ctrl\+Shift\+⏎ 可对单条消息执行相反操作/)).toBeTruthy();
  expect(screen.getByText("在新聊天中以完整视图打开内容标签页")).toBeTruthy();
});

it("writes full-view and Toys preferences without changing Popout preferences or firing a celebration", () => {
  render(<GeneralTab />);
  fireEvent.click(screen.getByRole("switch", { name: "默认使用完整视图" }));
  fireEvent.click(screen.getByRole("switch", { name: "彩纸礼炮" }));
  expect(fixture.update.mock.calls).toEqual([[{ defaultWorkspaceFullView: true }], [{ confettiEnabled: true }]]);
  expect(fixture.preferences.popoutWindowProjectlessDefault).toBe(false);
  expect(document.querySelector("canvas")).toBeNull();
});

it("writes composer behaviors through the desktop owner without changing the local draft before confirmation", async () => {
  render(<GeneralTab />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: /^发送消息，当前：/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "始终按 Ctrl + Enter" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ sendShortcut: "mod-enter" }, { silent: true, rethrow: true });
  fireEvent.click(screen.getByRole("button", { name: "引导" }));
  expect(fixture.update).toHaveBeenLastCalledWith({ followUpBehavior: "steer" }, { optimistic: true, silent: true });
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "enter", followUpBehavior: "queue", draft: "Original unsent draft" });
  await act(async () => {});
});

it.each(["darwin", "linux"])("keeps manual checks outside General on %s even when the desktop bridge is present", async platform => {
  fixture.platform = platform;
  fixture.updateApi = { check: vi.fn(), getStatus: fixture.updates };
  render(<GeneralTab />);
  await act(async () => {});
  expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
  expect(fixture.updates).not.toHaveBeenCalled();
  expect(screen.getByRole("switch", { name: "在空闲时更新应用" })).toBeTruthy();
});

it("uses live updater states on Windows including cancellation, a newer status than the startup read, and retry", async () => {
  fixture.platform = "win32";
  let notify!: (status: UpdateStatus) => void;
  const unsubscribe = vi.fn();
  let resolveStartup!: (status: UpdateStatus) => void;
  const startup = new Promise<UpdateStatus>(resolve => { resolveStartup = resolve; });
  const getStatus = vi.fn().mockReturnValueOnce(startup)
    .mockResolvedValueOnce({ status: "cancelled", sequence: 3 })
    .mockResolvedValue({ status: "current", sequence: 7 });
  const check = vi.fn().mockRejectedValueOnce(new Error("private request details")).mockResolvedValue(true);
  const download = vi.fn(async () => {
    notify({ status: "ready", version: "0.3.0", sequence: 4 });
    return true;
  });
  fixture.updateApi = { getStatus, check, download, onStatus: (handler: typeof notify) => { notify = handler; return unsubscribe; } };
  const view = render(<GeneralTab />);
  const status = () => screen.getByTestId("general-update-status").textContent;
  expect(status()).toBe("检查桌面应用是否有新版本");
  act(() => notify({ status: "downloading", version: "0.3.0", percent: 30, sequence: 2 }));
  await act(async () => resolveStartup({ status: "idle", sequence: 1 }));
  expect(status()).toContain("30%");
  expect(screen.getByRole("button", { name: "检查更新" })).toHaveProperty("disabled", true);
  act(() => notify({ status: "cancelled", version: "0.3.0", sequence: 3 }));
  expect(status()).toContain("已取消");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "下载更新" })); });
  expect(download).toHaveBeenCalledTimes(1);
  expect(status()).toContain("已下载");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "检查更新" })); });
  expect(status()).toBe("无法完成此操作");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试" })); });
  expect(check).toHaveBeenCalledTimes(2);
  expect(status()).toBe("当前已是最新版本。");
  view.rerender(<GeneralTab active={false} />);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
});

it("F166: exposes Install update and restart on ready and surfaces blocking preflight reasons", async () => {
  fixture.platform = "win32";
  const getStatus = vi.fn().mockResolvedValue({ status: "ready", version: "0.3.0", sequence: 1 });
  const install = vi.fn()
    .mockResolvedValueOnce({ installed: false, reason: "preflight_blocked",
      preflight: { checks: [{ code: "editor.dirty", severity: "blocking", message: "Editor tabs contain unsaved changes." }] } })
    .mockResolvedValueOnce({ installed: false, reason: "cancelled" });
  fixture.updateApi = { getStatus, check: vi.fn(), download: vi.fn(), install };
  render(<GeneralTab />);
  const installButton = await screen.findByTestId("general-install-update-btn");
  expect(installButton.textContent).toBe("安装更新并重启");
  expect(screen.getByTestId("general-update-status").textContent).toContain("已下载");
  await act(async () => { fireEvent.click(installButton); });
  expect(install).toHaveBeenCalledTimes(1);
  expect(install).toHaveBeenCalledWith();
  expect(screen.getByTestId("general-install-blocked").textContent).toContain("Editor tabs contain unsaved changes.");
  // Cancelling the native "Update now?" confirmation leaves the ready row unchanged.
  await act(async () => { fireEvent.click(screen.getByTestId("general-install-update-btn")); });
  expect(install).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("general-install-blocked")).toBeNull();
  expect(screen.getByTestId("general-update-status").textContent).toContain("已下载");
});

it("persists native idle updates without changing the unsent draft", () => {
  render(<GeneralTab />);
  const licensesRow = screen.getByText("打开源许可证").closest(".settings-row")!;
  const pluginsSwitch = screen.getByRole("switch", { name: "切换插件" });
  const idleUpdatesSwitch = screen.getByRole("switch", { name: "在空闲时更新应用" });
  expect(licensesRow.compareDocumentPosition(pluginsSwitch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(pluginsSwitch.compareDocumentPosition(idleUpdatesSwitch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(idleUpdatesSwitch);
  expect(fixture.update).toHaveBeenCalledExactlyOnceWith({ autoInstallUpdatesWhenIdle: true });
  expect(useAppStore.getState().draft).toBe("Original unsent draft");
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

it("renders the upstream Available reasoning levels label and description", () => {
  useAppStore.setState({ availableModelOptions: [{ model: "fixture", reasoningEffortLevels: ["low", "medium", "high"], defaultReasoningEffort: "medium" }] });
  render(<GeneralTab />);
  expect(screen.getByText("可用推理级别")).toBeTruthy();
  expect(screen.getByText("选择要在模型选择器中显示的推理级别。可用级别因模型而异。")).toBeTruthy();
  expect(screen.getByRole("button", { name: "可用推理级别，当前：已选择 3 个" })).toBeTruthy();
});

it("adapts Codex product wording to MiniCode in plainTextMode description for zh-CN and en-US", () => {
  const view = render(<LanguageProvider locale="zh-CN"><GeneralTab /></LanguageProvider>);
  expect(screen.getByText("撰写消息和查看 MiniCode 提示词时，将代码、Markdown 和链接保留为纯文本")).toBeTruthy();
  expect(screen.queryByText(/查看 Codex 提示词/)).toBeNull();
  view.rerender(<LanguageProvider locale="en-US"><GeneralTab /></LanguageProvider>);
  expect(screen.getByText("Keep code, Markdown, and links as literal text when writing messages and viewing your MiniCode prompts")).toBeTruthy();
  expect(screen.queryByText(/your Codex prompts/)).toBeNull();
});

it("keeps the full-access confirmation dialog open on IME-composing Escape and closes on normal Escape", async () => {
  fixture.preferences.showFullAccess = false;
  render(<LanguageProvider locale="zh-CN"><GeneralTab /></LanguageProvider>);
  const toggle = await screen.findByRole("switch", { name: "在编写器中显示完整访问权限" });
  fireEvent.click(toggle);
  const dialog = await screen.findByRole("dialog", { name: "要启用完整访问权限吗？" });
  fireEvent.keyDown(dialog, { key: "Escape", isComposing: true, keyCode: 229 });
  expect(screen.getByRole("dialog", { name: "要启用完整访问权限吗？" })).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "要启用完整访问权限吗？" })).toBeNull();
});
