/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopPreferences } from "../desktop/runtime";
import { DesktopLanguageProvider } from "../i18n";
import { defaultWorkbenchPreferences, dictationPreferencesOf } from "../lib/workbench-preferences";
import { GeneralTab } from "../overlays/GeneralTab";
import { NotificationsTab } from "../overlays/NotificationsTab";
import { useAppStore } from "../stores";
import { useDesktopPreferences } from "./useDesktopPreferences";

vi.mock("../hooks/usePluginsFeature", () => ({ usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }), setPluginsFeatureEnabled: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function bindNative() {
  vi.spyOn(navigator, "language", "get").mockReturnValue("zh-CN");
  const preferences: DesktopPreferences = {
    ...dictationPreferencesOf(defaultWorkbenchPreferences),
    defaultTaskDirectory: "/preferences-fixture", taskDirectoryOverride: null,
    defaultPermissionMode: "confirm", showFullAccess: true, showContextWindowUsage: false,
    enabledReasoningEfforts: ["low", "medium", "high"], showBottomPanel: true,
    defaultWorkspaceFullView: false, popoutWindowShortcut: null, popoutWindowProjectlessDefault: false,
    confettiEnabled: false, autoDownloadUpdates: false, defaultTerminalLocation: "bottom",
    macMenuBarEnabled: true, preventSleepWhileRunning: false, composerPlainTextMode: false,
    primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "unassigned",
    localeOverride: "zh-CN", systemLocale: "zh-CN", fileOpenTarget: "minicode", fileOpenTargetPerPath: {},
    terminalShell: "system", confirmBeforeClose: "keyboardOnly", turnCompletionNotifications: "never",
    permissionNotifications: false, questionNotifications: false, autoArchiveAfterDays: 0,
    localHistoryCompression: false, notificationSound: "none", urlOpenTarget: "external-browser",
    localUrlOpenTarget: "in-app-browser", showFullUrl: false, annotationScreenshotsMode: "always", dockIconPreference: "app-default", useFontSmoothing: true,
  };
  const listeners = new Set<(value: DesktopPreferences) => void>();
  const get = vi.fn(async () => preferences), set = vi.fn(async () => preferences);
  window.__MINICODE_RUNTIME__ = { desktop: {
    platformInfo: { isDesktop: true, platform: "linux" },
    preferences: { get, set, onChanged: (listener: (value: DesktopPreferences) => void) => {
      listeners.add(listener); return () => { listeners.delete(listener); };
    }, getTargets: async () => ({ fileOpenTargets: [], terminalShellTargets: [] }), getStartupStatus: async () => false },
  } } as never;
  return { preferences, get, set, listeners, emit: (value: DesktopPreferences) => listeners.forEach(listener => listener(value)) };
}
afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(["notifications", "general"])("recovers %s through its actual Retry control with the language owner still mounted", async page => {
  const native = bindNative();
  native.get.mockRejectedValueOnce(new Error("initial preference read failed"));
  useAppStore.setState({ draft: "KEEP_PREFERENCES_DRAFT", editorTabs: [], availableModelOptions: [] });
  const hook = renderHook(useDesktopPreferences);
  const content = (active = true) => page === "notifications" ? <NotificationsTab active={active} /> : <GeneralTab active={active} />;
  const view = render(<DesktopLanguageProvider>{content()}</DesktopLanguageProvider>);
  await waitFor(() => expect(hook.result.current.error).toContain("initial preference read failed"));
  expect(native.get).toHaveBeenCalledTimes(1);
  view.rerender(<DesktopLanguageProvider>{content(false)}</DesktopLanguageProvider>);
  expect(screen.getByRole("button", { name: "重试" })).toHaveProperty("disabled", true);
  view.rerender(<DesktopLanguageProvider>{content()}</DesktopLanguageProvider>);
  const recovery = deferred<DesktopPreferences>(); native.get.mockReturnValueOnce(recovery.promise);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(hook.result.current.loading).toBe(true);
  expect(screen.getByText("正在读取桌面设置…")).toBeTruthy();
  let merged!: Promise<void>;
  act(() => { merged = hook.result.current.retry(); });
  expect(native.get).toHaveBeenCalledTimes(2);
  await act(async () => { recovery.resolve(native.preferences); await merged; });
  expect(hook.result.current).toMatchObject({ preferences: native.preferences, error: "", loading: false });
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  expect(await screen.findByRole(page === "notifications" ? "switch" : "button", { name: page === "notifications" ? "启用权限通知" : "应用语言，当前：简体中文" })).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("KEEP_PREFERENCES_DRAFT");
  expect(native.listeners.size).toBe(1);
});

it("allows another retry after the recovery read also fails", async () => {
  const native = bindNative(); native.get.mockRejectedValueOnce(new Error("initial failure")).mockRejectedValueOnce(new Error("recovery failure"));
  const hook = renderHook(useDesktopPreferences);
  render(<DesktopLanguageProvider><NotificationsTab /></DesktopLanguageProvider>);
  await screen.findByText("Error: initial failure");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("Error: recovery failure");
  expect(hook.result.current.loading).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByRole("switch", { name: "启用权限通知" });
  expect(native.get).toHaveBeenCalledTimes(3);
});

it.each(["resolve", "reject"])("preserves an onChanged receipt over a late retry %s", async outcome => {
  const native = bindNative(); native.get.mockRejectedValueOnce(new Error("initial failure"));
  const hook = renderHook(useDesktopPreferences);
  await waitFor(() => expect(hook.result.current.error).toContain("initial failure"));
  const recovery = deferred<DesktopPreferences>(); native.get.mockReturnValueOnce(recovery.promise);
  let pending!: Promise<void>; act(() => { pending = hook.result.current.retry(); });
  const changed = { ...native.preferences, permissionNotifications: true };
  act(() => native.emit(changed));
  await act(async () => { if (outcome === "resolve") recovery.resolve(native.preferences); else recovery.reject(new Error("obsolete retry failure")); await pending; });
  expect(hook.result.current).toMatchObject({ preferences: changed, error: "", loading: false });
});

it.each(["permissionNotifications", "showBottomPanel"] as const)("keeps a successful %s write over an older retry snapshot", async key => {
  const native = bindNative(); native.get.mockRejectedValueOnce(new Error("initial failure"));
  const hook = renderHook(useDesktopPreferences);
  await waitFor(() => expect(hook.result.current.error).toContain("initial failure"));
  const recovery = deferred<DesktopPreferences>(); native.get.mockReturnValueOnce(recovery.promise);
  let pending!: Promise<void>; act(() => { pending = hook.result.current.retry(); });
  const value = !native.preferences[key], saved = { ...native.preferences, [key]: value };
  native.set.mockResolvedValueOnce(saved);
  await act(async () => { await hook.result.current.update({ [key]: value }); });
  expect(hook.result.current.preferences?.[key]).toBe(value);
  await act(async () => { recovery.resolve(native.preferences); await pending; });
  expect(hook.result.current.preferences?.[key]).toBe(value);
  expect(hook.result.current.pendingKeys.size).toBe(0);
});

it("keeps an optimistic pending projection while the retry establishes its committed baseline", async () => {
  const native = bindNative(); native.get.mockRejectedValueOnce(new Error("initial failure"));
  const hook = renderHook(useDesktopPreferences);
  await waitFor(() => expect(hook.result.current.error).toContain("initial failure"));
  const recovery = deferred<DesktopPreferences>(), write = deferred<DesktopPreferences>();
  native.get.mockReturnValueOnce(recovery.promise); native.set.mockReturnValueOnce(write.promise);
  let pendingRead!: Promise<void>, pendingWrite!: Promise<void>;
  act(() => { pendingRead = hook.result.current.retry(); pendingWrite = hook.result.current.update({ permissionNotifications: true }); });
  await act(async () => { recovery.resolve(native.preferences); await pendingRead; });
  expect(hook.result.current.preferences?.permissionNotifications).toBe(true);
  expect(hook.result.current.pendingKeys.has("permissionNotifications")).toBe(true);
  await act(async () => { write.reject(new Error("save failure")); await pendingWrite; });
  expect(hook.result.current.preferences?.permissionNotifications).toBe(false);
  expect(hook.result.current.pendingKeys.size).toBe(0);
});

it("retires a retry after all consumers unmount and performs a fresh read on return", async () => {
  const native = bindNative(); native.get.mockRejectedValueOnce(new Error("initial failure"));
  const old = renderHook(useDesktopPreferences);
  await waitFor(() => expect(old.result.current.error).toContain("initial failure"));
  const recovery = deferred<DesktopPreferences>(); native.get.mockReturnValueOnce(recovery.promise);
  let pending!: Promise<void>; act(() => { pending = old.result.current.retry(); });
  old.unmount();
  await act(async () => { recovery.resolve({ ...native.preferences, permissionNotifications: true }); await pending; });
  const current = renderHook(useDesktopPreferences);
  await waitFor(() => expect(current.result.current.preferences).toBe(native.preferences));
  expect(native.get).toHaveBeenCalledTimes(3);
  expect(native.listeners.size).toBe(1);
});
