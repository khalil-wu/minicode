/* @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopPreferences, DesktopPreferencesPatch } from "../desktop/runtime";
import { DesktopLanguageProvider } from "../i18n";
import { findLocaleCatalog } from "../i18n/locale";
import { defaultWorkbenchPreferences, dictationPreferencesOf } from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { GeneralTab } from "./GeneralTab";

vi.mock("../hooks/usePluginsFeature", () => ({
  usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }),
  setPluginsFeatureEnabled: vi.fn(),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

// General, SelectMenu, the preference owner and locale resolution stay real;
// the desktop API is the controlled boundary of this component integration.
function bindDesktopLanguage(systemLocale = "en-US", platform = "linux") {
  const initial: DesktopPreferences = {
    ...dictationPreferencesOf(defaultWorkbenchPreferences),
    defaultTaskDirectory: "/projects/tasks", taskDirectoryOverride: null,
    defaultPermissionMode: "confirm", showFullAccess: true, showContextWindowUsage: false,
    enabledReasoningEfforts: ["low", "medium", "high"], showBottomPanel: true,
    defaultWorkspaceFullView: false, popoutWindowShortcut: null, popoutWindowProjectlessDefault: false,
    confettiEnabled: false, autoDownloadUpdates: false, defaultTerminalLocation: "bottom",
    macMenuBarEnabled: true, preventSleepWhileRunning: false, composerPlainTextMode: false,
    primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "unassigned",
    localeOverride: "zh-CN", systemLocale, fileOpenTarget: "minicode", fileOpenTargetPerPath: {},
    terminalShell: "system", confirmBeforeClose: "keyboardOnly", turnCompletionNotifications: "never",
    permissionNotifications: false, questionNotifications: false, autoArchiveAfterDays: 0,
    localHistoryCompression: false, notificationSound: "none", urlOpenTarget: "external-browser",
    localUrlOpenTarget: "in-app-browser", showFullUrl: false, annotationScreenshotsMode: "always", dockIconPreference: "app-default", useFontSmoothing: true,
  };
  let current = initial;
  const listeners = new Set<(value: DesktopPreferences) => void>();
  const get = vi.fn(async () => current);
  const set = vi.fn(async (patch: DesktopPreferencesPatch) => {
    current = { ...current, ...patch } as DesktopPreferences;
    return current;
  });
  const onChanged = vi.fn((listener: (value: DesktopPreferences) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  window.__MINICODE_RUNTIME__ = { desktop: {
    platformInfo: { isDesktop: true, platform },
    preferences: { get, set, onChanged,
      getTargets: async () => ({ fileOpenTargets: [{ id: "minicode", label: "MiniCode", kind: "editor" }], terminalShellTargets: [] }),
      getStartupStatus: async () => false,
    },
  } } as never;
  useAppStore.setState({ draft: "原始未发送草稿 $skill @文件", sendShortcut: "enter", followUpBehavior: "queue" });
  return { initial, get, set, onChanged, listeners, emit: (value: DesktopPreferences) => {
    current = value;
    listeners.forEach(listener => listener(value));
  } };
}

afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("searches native, English and current UI names and writes actual language preferences without replacing General", async () => {
  const native = bindDesktopLanguage();
  const view = render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const trigger = await screen.findByRole("button", { name: "应用语言，当前：简体中文" });
  expect(native.get).toHaveBeenCalledOnce();
  expect(native.onChanged).toHaveBeenCalledOnce();
  expect(native.listeners.size).toBe(1);
  fireEvent.click(trigger);
  const input = screen.getByRole("combobox", { name: "搜索语言" });
  await waitFor(() => expect(document.activeElement).toBe(input));
  const list = screen.getByRole("listbox", { name: "应用语言" });
  for (const query of ["English", "英语", "ÉNGL"]) {
    fireEvent.change(input, { target: { value: query } });
    expect(within(list).getAllByRole("option").map(option => option.textContent)).toEqual(["English"]);
  }
  fireEvent.keyDown(input, { key: "Enter" });
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ localeOverride: "en-US" });
  expect(await screen.findByRole("button", { name: "App language, current: English" })).toBe(trigger);
  expect(document.documentElement.lang).toBe("en-US");
  expect(useAppStore.getState().draft).toBe("原始未发送草稿 $skill @文件");
  fireEvent.click(trigger);
  const englishInput = screen.getByRole("combobox", { name: "Search languages" });
  expect(englishInput).toHaveProperty("value", "ÉNGL");
  fireEvent.change(englishInput, { target: { value: "SIMplified" } });
  expect(within(screen.getByRole("listbox", { name: "App language" })).getAllByRole("option").map(option => option.textContent)).toEqual(["简体中文"]);
  fireEvent.click(screen.getByRole("option", { name: "简体中文" }));
  expect(native.set).toHaveBeenLastCalledWith({ localeOverride: "zh-CN" });
  expect(native.set).toHaveBeenCalledTimes(2);
  expect(await screen.findByRole("button", { name: "应用语言，当前：简体中文" })).toBe(trigger);
  expect(document.documentElement.lang).toBe("zh-CN");
  expect(useAppStore.getState()).toMatchObject({ draft: "原始未发送草稿 $skill @文件", sendShortcut: "enter", followUpBehavior: "queue" });
  view.unmount();
  expect(native.listeners.size).toBe(0);
});

it("writes null from unmatched Auto detect and follows real automatic locale updates", async () => {
  const native = bindDesktopLanguage("fr-FR");
  render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const trigger = await screen.findByRole("button", { name: "应用语言，当前：简体中文" });
  fireEvent.click(trigger);
  const input = screen.getByRole("combobox", { name: "搜索语言" });
  await waitFor(() => expect(document.activeElement).toBe(input));
  fireEvent.change(input, { target: { value: "unmatched" } });
  expect(within(screen.getByRole("listbox", { name: "应用语言" })).queryAllByRole("option")).toHaveLength(0);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(native.set).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("option", { name: "自动检测" }));
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ localeOverride: null });
  expect(await screen.findByRole("button", { name: "App language, current: Auto detect" })).toBe(trigger);
  expect(document.documentElement.lang).toBe("fr-FR");
  act(() => native.emit({ ...native.initial, localeOverride: null, systemLocale: "zh_Hans_CN" }));
  expect(screen.getByRole("button", { name: "应用语言，当前：自动检测" })).toBe(trigger);
  expect(document.documentElement.lang).toBe("zh-CN");
  expect(native.set).toHaveBeenCalledTimes(1);
  expect(native.get).toHaveBeenCalledOnce();
  expect(useAppStore.getState()).toMatchObject({ draft: "原始未发送草稿 $skill @文件", sendShortcut: "enter", followUpBehavior: "queue" });
});

it("disables confetti and confirm-before-close controls while their preference patches are in flight and recovers after resolve or reject", async () => {
  const native = bindDesktopLanguage();
  const { pushToast } = await import("./ToastContainer");
  render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);

  const confettiSwitch = (await screen.findByRole("switch", { name: "彩纸礼炮" })) as HTMLButtonElement;
  const confirmTrigger = screen.getByRole("button", { name: /^关闭窗口前确认，当前：/ }) as HTMLButtonElement;
  expect(confettiSwitch.disabled).toBe(false);
  expect(confirmTrigger.disabled).toBe(false);

  let resolveConfetti!: (value: DesktopPreferences) => void;
  native.set.mockImplementationOnce(
    () => new Promise<DesktopPreferences>((resolve) => { resolveConfetti = resolve; }),
  );
  fireEvent.click(confettiSwitch);
  expect(confettiSwitch.disabled).toBe(true);
  expect(confirmTrigger.disabled).toBe(false);
  expect(native.set).toHaveBeenCalledTimes(1);
  expect(native.set).toHaveBeenLastCalledWith({ confettiEnabled: true });

  // Clicking repeatedly while saving must not dispatch duplicate patches.
  fireEvent.click(confettiSwitch);
  expect(native.set).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveConfetti({ ...native.initial, confettiEnabled: true });
  });
  expect(confettiSwitch.disabled).toBe(false);
  expect(confettiSwitch.getAttribute("aria-checked")).toBe("true");

  // Failed save unlocks and allows retrying, showing error toast.
  let rejectConfetti!: (reason: Error) => void;
  native.set.mockImplementationOnce(
    () => new Promise<DesktopPreferences>((_resolve, reject) => { rejectConfetti = reject; }),
  );
  fireEvent.click(confettiSwitch);
  expect(confettiSwitch.disabled).toBe(true);
  expect(native.set).toHaveBeenCalledTimes(2);
  fireEvent.click(confettiSwitch);
  expect(native.set).toHaveBeenCalledTimes(2);

  await act(async () => {
    rejectConfetti(new Error("Confetti save failed"));
  });
  expect(confettiSwitch.disabled).toBe(false);
  expect(confettiSwitch.getAttribute("aria-checked")).toBe("true");
  expect(pushToast).toHaveBeenCalledWith("Confetti save failed", "error");

  // Confirm-before-close dropdown also locks while its save is pending and re-enables on settlement.
  let resolveConfirm!: (value: DesktopPreferences) => void;
  native.set.mockImplementationOnce(
    () => new Promise<DesktopPreferences>((resolve) => { resolveConfirm = resolve; }),
  );
  fireEvent.click(confirmTrigger);
  fireEvent.click(screen.getByRole("option", { name: "始终" }));
  expect(confirmTrigger.disabled).toBe(true);
  expect(native.set).toHaveBeenCalledTimes(3);
  expect(native.set).toHaveBeenLastCalledWith({ confirmBeforeClose: "always" });
  fireEvent.click(confirmTrigger);
  expect(screen.queryByRole("listbox", { name: "关闭窗口前确认" })).toBeNull();

  await act(async () => {
    resolveConfirm({ ...native.initial, confettiEnabled: true, confirmBeforeClose: "always" });
  });
  expect(confirmTrigger.disabled).toBe(false);
  expect(screen.getByRole("button", { name: "关闭窗口前确认，当前：始终" })).toBe(confirmTrigger);
});

it.each(["linux", "darwin"])("uses native close descriptions, inline failure and retry for %s without changing the draft", async platform => {
  const native = bindDesktopLanguage("en-US", platform);
  const { pushToast } = await import("./ToastContainer");
  vi.mocked(pushToast).mockClear();
  const view = render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const trigger = await screen.findByRole("button", { name: /^关闭窗口前确认，当前：/ }) as HTMLButtonElement;
  const row = trigger.closest(".settings-row")! as HTMLElement;
  const group = view.container.querySelector(".settings-general-groups");
  expect(within(row).getByText("当按下关闭标签页快捷键会关闭窗口时显示警告")).toBeTruthy();

  let reject!: (reason: Error) => void;
  native.set.mockImplementationOnce(() => new Promise<DesktopPreferences>((_resolve, fail) => { reject = fail; }));
  fireEvent.click(trigger);
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["从不", "仅在使用“关闭”快捷键时", "始终"]);
  fireEvent.click(screen.getByRole("option", { name: "始终" }));
  expect(trigger.disabled).toBe(true);
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ confirmBeforeClose: "always" });
  fireEvent.click(trigger);
  expect(screen.queryByRole("listbox")).toBeNull();
  await act(async () => reject(new Error("Host save failure")));
  expect(trigger.disabled).toBe(false);
  expect(within(row).getByRole("alert").textContent).toBe("无法保存窗口关闭偏好设置");
  expect(trigger.textContent).toBe("仅在使用“关闭”快捷键时");
  expect(pushToast).not.toHaveBeenCalled();
  expect(screen.queryByText("Host save failure")).toBeNull();

  let resolve!: (value: DesktopPreferences) => void;
  native.set.mockImplementationOnce(() => new Promise<DesktopPreferences>(done => { resolve = done; }));
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "始终" }));
  expect(within(row).queryByRole("alert")).toBeNull();
  expect(trigger.disabled).toBe(true);
  await act(async () => resolve({ ...native.initial, confirmBeforeClose: "always" }));
  expect(trigger.disabled).toBe(false);
  expect(within(row).getByText("选择何时在关闭窗口前显示警告。只有设置为“始终”时，点击关闭按钮才会显示警告。")).toBeTruthy();
  expect(within(row).queryByText(/Alt\+F4/)).toBeNull();
  expect(trigger.textContent).toBe("始终");
  expect(view.container.querySelector(".settings-general-groups")).toBe(group);
  expect(useAppStore.getState()).toMatchObject({ draft: "原始未发送草稿 $skill @文件", sendShortcut: "enter", followUpBehavior: "queue" });
});

it("keeps Windows Alt+F4 wording in confirm-before-close description on win32", async () => {
  const native = bindDesktopLanguage("en-US", "win32");
  native.set.mockResolvedValueOnce({ ...native.initial, confirmBeforeClose: "always" });
  render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const trigger = await screen.findByRole("button", { name: /^关闭窗口前确认，当前：/ }) as HTMLButtonElement;
  const row = trigger.closest(".settings-row")! as HTMLElement;
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("option", { name: "始终" }));
  expect(await within(row).findByText("选择何时在关闭窗口前显示警告。只有设置为“始终”时，按 Alt+F4 或点击关闭按钮才会显示警告。")).toBeTruthy();
});

it("shows pending compression inline, rolls back without leaking a service error and honors locked values", async () => {
  const native = bindDesktopLanguage("zh-CN", "darwin");
  const { pushToast } = await import("./ToastContainer");
  vi.mocked(pushToast).mockClear();
  render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const toggle = await screen.findByRole("switch", { name: "压缩本地保存的聊天历史记录" }) as HTMLButtonElement;
  const row = toggle.closest<HTMLElement>("#general-rollout-compression")!;
  const description = "压缩较早的本地聊天历史记录，以节省磁盘空间。重启 MiniCode 后更改生效。";
  expect(within(row).getByText(description)).toBeTruthy();
  let reject!: (reason: Error) => void;
  native.set.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  fireEvent.click(toggle);
  expect(toggle.disabled).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ localHistoryCompression: true });
  await act(async () => reject(new Error("private configuration path")));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.disabled).toBe(false);
  expect(within(row).getByRole("alert").textContent).toBe("未能保存压缩设置。请重试。");
  expect(within(row).queryByText(description)).toBeNull();
  expect(screen.queryByText(/private configuration path/)).toBeNull();
  expect(pushToast).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  expect(within(row).queryByRole("alert")).toBeNull();
  await waitFor(() => expect(toggle.disabled).toBe(false));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(within(row).getByText(description)).toBeTruthy();
  act(() => native.emit({ ...native.initial, localHistoryCompression: false, localHistoryCompressionLocked: true }));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.disabled).toBe(true);
  fireEvent.click(toggle);
  expect(native.set).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().draft).toBe("原始未发送草稿 $skill @文件");
});

it("rolls back a failed optimistic auto-archive choice, preserves the latest choice and supports retry", async () => {
  const native = bindDesktopLanguage("zh-CN", "darwin");
  const { pushToast } = await import("./ToastContainer");
  vi.mocked(pushToast).mockClear();
  render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const trigger = await screen.findByRole("button", { name: "自动归档不活跃的聊天，当前：永不" });
  expect(trigger.closest(".settings-row")?.id).toBe("general-auto-archive");
  const select = (name: string) => {
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitemradio", { name }));
  };
  let rejectFirst!: (reason: Error) => void;
  native.set.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
  select("14 天");
  expect(trigger.textContent).toBe("14 天");
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ autoArchiveAfterDays: 14 });
  await act(async () => rejectFirst(new Error("private host failure")));
  expect(trigger.textContent).toBe("永不");
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("未能保存自动归档设置", "error");

  let rejectRetry!: (reason: Error) => void;
  native.set.mockImplementationOnce(() => new Promise((_, reject) => { rejectRetry = reject; }));
  select("14 天");
  select("7 天");
  await waitFor(() => expect(trigger.textContent).toBe("7 天"));
  await act(async () => rejectRetry(new Error("earlier write failed")));
  expect(trigger.textContent).toBe("7 天");
  expect(native.set).toHaveBeenCalledTimes(3);
  expect(native.set).toHaveBeenLastCalledWith({ autoArchiveAfterDays: 7 });
  expect(pushToast).toHaveBeenCalledTimes(2);
  expect(pushToast).toHaveBeenLastCalledWith("未能保存自动归档设置", "error");
  expect(useAppStore.getState().draft).toBe("原始未发送草稿 $skill @文件");
});

it("uses the native macOS menu-bar aria label and save-error message while retaining the committed preference", async () => {
  const native = bindDesktopLanguage("en-US", "darwin");
  const { pushToast } = await import("./ToastContainer");
  vi.mocked(pushToast).mockClear();
  render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const toggle = await screen.findByRole("switch", { name: "在菜单栏中显示 MiniCode" });
  native.set.mockRejectedValueOnce(new Error("Host menu-bar write failure"));
  fireEvent.click(toggle);
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ macMenuBarEnabled: false });
  await waitFor(() => expect(pushToast).toHaveBeenCalledExactlyOnceWith("未能保存菜单栏偏好设置", "error"));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState().draft).toBe("原始未发送草稿 $skill @文件");
});


it.each(["fr-FR", "ar", "ja-JP", "tl"])("a real General language selection renders %s original row messages and permission links", async locale => {
  const directory = path.resolve(__dirname, "../../public/locales");
  const entry = findLocaleCatalog(locale)!;
  const keys: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry.keys))).toString());
  const values: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry.values))).toString());
  const original = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    if (!String(url).includes("locales/")) return new Response("{}", { status: 200 });
    const bytes = fs.readFileSync(path.join(directory, String(url).split("/").at(-1)!));
    return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  });
  const native = bindDesktopLanguage();
  const view = render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
  const trigger = await screen.findByRole("button", { name: "应用语言，当前：简体中文" });
  const group = trigger.closest(".settings-general-groups")!;
  fireEvent.click(trigger);
  fireEvent.click(document.querySelector(`.mc-select-popover [data-value="${locale}"]`)!);
  expect(native.set).toHaveBeenLastCalledWith({ localeOverride: locale });
  await waitFor(() => expect(group.querySelector(".settings-row-title")?.textContent).toBe(original["settings.agent.permissionsMode.default.title"]));
  for (const id of ["settings.agent.permissionsMode.groupTitle", "settings.agent.permissionsMode.fullAccess.title", "settings.general.projectlessChatFolder.label", "settings.general.projectlessChatFolder.description", "settings.general.composer.groupTitle", "settings.keyboardShortcuts.send.enterBehavior", "settings.general.autoArchive.label", "settings.general.autoInstallUpdates.label"]) {
    expect(within(group as HTMLElement).getAllByText(original[id], { exact: true }).length, id).toBeGreaterThan(0);
  }
  const permissionRow = [...group.querySelectorAll(".settings-row")].find(row => row.querySelector(".settings-row-title")?.textContent === original["settings.agent.permissionsMode.fullAccess.title"])!;
  expect(permissionRow.querySelector("a")?.textContent).toBe(original["settings.agent.permissionsMode.fullAccess.description"].match(/<a>(.*?)<\/a>/)![1]);
  expect(permissionRow.textContent).not.toContain("<a>");
  const sourceFullAccess = within(permissionRow as HTMLElement).getByRole("switch");
  fireEvent.click(sourceFullAccess);
  expect(native.set).toHaveBeenLastCalledWith({ showFullAccess: false });
  await act(async () => {});
  expect(view.container.querySelector(".settings-general-groups")).toBe(group);
  expect(useAppStore.getState().draft).toBe("原始未发送草稿 $skill @文件");
  expect(document.documentElement.lang).toBe(locale === "tl" ? "fil" : locale);
});
