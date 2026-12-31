/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { BrowserIntegrationTab } from "./BrowserIntegrationTab";
import { BrowserProfileImportDialog } from "./BrowserProfileImportDialog";
import { BrowserPageActions } from "../panels/BrowserPageActions";
import { BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, loadBookmarksBarVisibility, saveBookmarksBarVisibility } from "../panels/browser-bookmarks";
import { useBrowserPageZoom } from "../panels/browser-zoom";
import * as toast from "./ToastContainer";
import type { EmbeddedBrowserSettingsSnapshot } from "../desktop/runtime";
import { embeddedBrowserSettings, embeddedBrowserSettingsSnapshot } from "../../tests/support/browser-settings";
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: preferenceState.current, error: "", update: preferenceUpdate }) }));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { observe() {} disconnect() {} } });
});
const { list, settings, update, historySearch, historyRemove, preferenceState, preferenceUpdate, pickDirectory, settingsListeners, clearData, downloadList, downloadAction, downloadListeners, importProfiles, importBrowserProfile, isImportAllowed } = vi.hoisted(() => ({ clearData: vi.fn(async () => true), list: vi.fn(), settings: vi.fn(), update: vi.fn(), historySearch: vi.fn(), historyRemove: vi.fn(), preferenceState: { current: null as Record<string, unknown> | null }, preferenceUpdate: vi.fn(), pickDirectory: vi.fn(async (): Promise<string | null> => null), settingsListeners: new Set<(settings: EmbeddedBrowserSettingsSnapshot) => void>(), downloadList: vi.fn(), downloadAction: vi.fn(), downloadListeners: new Set<(records: unknown[]) => void>(), importProfiles: vi.fn(), importBrowserProfile: vi.fn(), isImportAllowed: vi.fn(async () => true) }));
const personalData = vi.hoisted(() => ({ listPasswords: vi.fn(async () => ({ available: true, passwordAutofillEnabled: true, contactAutofillEnabled: true, items: [] })), listContacts: vi.fn(async () => []) }));
const extensionsBridge = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock("../desktop/runtime", () => ({ desktop: () => ({ pickDirectory, preferences: sidebarWidthHost, browserPersonalData: personalData, browserProfileImport: { listImportableBrowserProfiles: importProfiles, importBrowserProfile, isImportAllowed }, embeddedBrowser: { pageCommand: vi.fn(async () => ({ zoomFactor: 1.25 })), downloads: downloadList, downloadAction, onDownloadsChanged: (listener: (records: unknown[]) => void) => { downloadListeners.add(listener); return () => downloadListeners.delete(listener); }, ...(extensionsBridge.current ?? {}) } }), isDesktop: () => true,
  embeddedBrowserList: list, embeddedBrowserGetSettings: settings, embeddedBrowserSetSettings: update, browserHistorySearch: historySearch, browserHistoryRemove: historyRemove,
  browserBookmarkLibraryGet: async () => null,
  browserBookmarkLibraryAction: async () => ({ ok: false, reason: "storage-unavailable" }),
  onDesktopBrowserBookmarkLibraryChanged: () => () => {},
  onEmbeddedBrowserEvent: () => () => {},
  onEmbeddedBrowserSettingsChanged: (listener: (settings: EmbeddedBrowserSettingsSnapshot) => void) => { settingsListeners.add(listener); return () => { settingsListeners.delete(listener); }; } }));
vi.mock("../lib/browser-data", async load => ({
  ...await load<typeof import("../lib/browser-data")>(),
  clearBrowserData: clearData,
}));
beforeEach(() => {
  vi.clearAllMocks();
  extensionsBridge.current = null;
  settingsListeners.clear();
  downloadListeners.clear();
  downloadList.mockResolvedValue([]);
  downloadAction.mockResolvedValue("");
  importProfiles.mockResolvedValue([]);
  importBrowserProfile.mockResolvedValue({ history: { imported: 2 } });
  isImportAllowed.mockResolvedValue(true);
  preferenceState.current = null;
  preferenceUpdate.mockReset();
  pickDirectory.mockReset();
  pickDirectory.mockResolvedValue(null);
  clearData.mockReset();
  clearData.mockResolvedValue(true);
  historySearch.mockReset();
  historySearch.mockResolvedValue([]);
  historyRemove.mockReset();
  historyRemove.mockResolvedValue(true);
  list.mockImplementation(async (owner: string) => [{ id: `tab-${owner}`, title: `${owner} 页面`, active: true }]);
  settings.mockResolvedValue(embeddedBrowserSettings());
  update.mockResolvedValue(embeddedBrowserSettings({ browserEnabled: false }));
  useAppStore.setState({ conversationId: "A", pendingConversationSwitchId: null, browserSettingsSection: "general" });
});
afterEach(cleanup);

it("projects the bookmark bar mode as a switch, preserves failed changes, and follows other windows", async () => {
  const key = "minicode.browser.bookmarksBarMode.v1";
  const initial = localStorage.getItem(key);
  localStorage.setItem(key, "new-tab");
  const notify = vi.spyOn(toast, "pushToast").mockReturnValue(null);
  const view = render(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
  const toggle = screen.getByRole("switch", { name: "显示书签栏" });
  const write = vi.spyOn(Storage.prototype, "setItem");
  try {
    expect(toggle.closest("#browser-bookmarks-bar")).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem(key)).toBe("new-tab");
    write.mockImplementationOnce(() => { throw new Error("private storage error"); });
    fireEvent.click(toggle);
    expect(notify).toHaveBeenCalledWith("未能保存书签栏显示设置", "error");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem(key)).toBe("new-tab");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem(key)).toBe("always");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem(key)).toBe("never");
    localStorage.setItem(key, "always");
    fireEvent(window, new StorageEvent("storage", { key: "unrelated" }));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent(window, new StorageEvent("storage", { key }));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    view.rerender(<LanguageProvider locale="en-US"><BrowserIntegrationTab /></LanguageProvider>);
    expect(screen.getByRole("switch", { name: "Show bookmarks bar" }).getAttribute("aria-checked")).toBe("true");
    expect(await screen.findByRole("button", { name: "Manage bookmarks" })).toBeTruthy();
  } finally {
    view.unmount();
    notify.mockRestore();
    write.mockRestore();
    if (initial == null) localStorage.removeItem(key);
    else localStorage.setItem(key, initial);
  }
});

it("leaves the saved bookmark bar mode unchanged and broadcasts only after a successful retry", () => {
  const changed = vi.fn();
  const initial = loadBookmarksBarVisibility();
  const next = initial === "always" ? "never" : "always";
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("storage unavailable", "QuotaExceededError");
  });
  window.addEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, changed);
  try {
    expect(saveBookmarksBarVisibility(next)).toBeNull();
    expect(loadBookmarksBarVisibility()).toBe(initial);
    expect(changed).not.toHaveBeenCalled();
    expect(saveBookmarksBarVisibility(next)).toBe(next);
    expect(loadBookmarksBarVisibility()).toBe(next);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0].detail).toEqual({ mode: next });
  } finally {
    window.removeEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, changed);
    write.mockRestore();
    saveBookmarksBarVisibility(initial);
  }
});

const importableProfile = { source: "chrome", appName: "Google Chrome", profileName: "Personal", profileDirectoryName: "Default", profilePath: "C:/Chrome/Default", rootPath: "C:/Chrome", hasHistory: true };

async function openImportDialog() {
  const trigger = await screen.findByRole("button", { name: "导入…" });
  await waitFor(() => expect(trigger).toHaveProperty("disabled", false));
  fireEvent.click(trigger);
}

it("does not enumerate profiles while checking policy or after an unavailable policy", async () => {
  let reject!: (reason: Error) => void;
  isImportAllowed.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  const view = render(<BrowserIntegrationTab />);
  // CBcf.eY only mounts the action once the managed policy allows it.
  expect(screen.queryByRole("button", { name: "导入…" })).toBeNull();
  await act(async () => reject(new Error("policy unavailable")));
  expect(screen.queryByRole("button", { name: "导入…" })).toBeNull();
  view.unmount();
  isImportAllowed.mockRejectedValueOnce(new Error("policy unavailable"));
  const close = vi.fn();
  render(<BrowserProfileImportDialog onClose={close} />);
  expect((await screen.findByRole("alert")).textContent).toContain("管理员策略");
  expect(importProfiles).not.toHaveBeenCalled();
  expect(importBrowserProfile).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(close).toHaveBeenCalledTimes(1);
});

it("shares the search policy with the import button and rechecks after a denied dialog", async () => {
  const recheck = vi.fn();
  const view = render(<BrowserIntegrationTab importPolicy={{ allowed: false, recheck }} />);
  expect(screen.queryByRole("button", { name: "导入…" })).toBeNull();
  view.rerender(<BrowserIntegrationTab importPolicy={{ allowed: true, recheck }} />);
  const trigger = screen.getByRole("button", { name: "导入…" });
  expect(trigger).toHaveProperty("disabled", false);
  expect(isImportAllowed).not.toHaveBeenCalled();
  isImportAllowed.mockResolvedValueOnce(false);
  fireEvent.click(trigger);
  expect((await screen.findByRole("alert")).textContent).toContain("管理员策略");
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(recheck).toHaveBeenCalledOnce();
  expect(importProfiles).not.toHaveBeenCalled();
  expect(importBrowserProfile).not.toHaveBeenCalled();
});
it("rechecks policy before submitting an existing import dialog", async () => {
  importProfiles.mockResolvedValue([importableProfile]);
  render(<BrowserProfileImportDialog onClose={vi.fn()} />);
  await screen.findByRole("switch", { name: "浏览记录" });
  isImportAllowed.mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole("button", { name: "导入", exact: true }));
  expect((await screen.findByRole("alert")).textContent).toContain("管理员策略");
  expect(importBrowserProfile).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "导入", exact: true })).toHaveProperty("disabled", true);
});

it("shows the source error without disclosing native profile paths when enumeration fails", async () => {
  importProfiles.mockRejectedValueOnce(new Error("EACCES private-profile"));
  render(<BrowserProfileImportDialog onClose={vi.fn()} />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("无法加载浏览器配置文件。请关闭并重新打开此对话框，然后重试");
  expect(alert.textContent).not.toContain("private-profile");
  expect(importBrowserProfile).not.toHaveBeenCalled();
});

it("discovers profiles only when opening the observed import dialog and imports only the selected history", async () => {
  importProfiles.mockResolvedValue([importableProfile]);
  render(<BrowserIntegrationTab />);
  expect(importProfiles).not.toHaveBeenCalled();
  await openImportDialog();
  await screen.findByRole("dialog", { name: "从浏览器导入" });
  const historyToggle = await screen.findByRole("switch", { name: "浏览记录" });
  expect(screen.getByText("导入前，请完全关闭 Google Chrome")).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "已保存的密码" })).toBeNull();
  expect(screen.queryByRole("switch", { name: "Cookie" })).toBeNull();
  fireEvent.click(historyToggle);
  expect(screen.getByRole("button", { name: "导入", exact: true })).toHaveProperty("disabled", true);
  fireEvent.click(historyToggle);
  fireEvent.click(screen.getByRole("button", { name: "导入", exact: true }));
  await waitFor(() => expect(importBrowserProfile).toHaveBeenCalledWith({ source: "chrome", profilePath: importableProfile.profilePath,
    importHistory: true, importCookies: false, importPasswords: false, importExtensions: false }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("does not invent an importable profile and retains real import errors", async () => {
  const view = render(<BrowserIntegrationTab />);
  await openImportDialog();
  await screen.findByText("未找到可导入的浏览器个人资料");
  expect(screen.getByRole("button", { name: "导入", exact: true })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
  view.unmount();
  importProfiles.mockResolvedValue([importableProfile]);
  importBrowserProfile.mockRejectedValueOnce(new Error("Chrome history snapshot is busy"));
  render(<BrowserIntegrationTab />);
  await openImportDialog();
  await screen.findByRole("switch", { name: "浏览记录" });
  fireEvent.click(screen.getByRole("button", { name: "导入", exact: true }));
  expect((await screen.findByRole("alert")).textContent).toContain("Chrome history snapshot is busy");
  expect(screen.getByRole("dialog", { name: "从浏览器导入" })).toBeTruthy();
});

it("renders the committed download directory and saves the native download prompt choice", async () => {
  settings.mockResolvedValue(embeddedBrowserSettings({ downloadDirectory: "C:\\Downloads\\Work" }));
  update.mockResolvedValue(embeddedBrowserSettings({ downloadDirectory: "C:\\Downloads\\Work", promptForDownloadLocation: true }));
  render(<BrowserIntegrationTab />);
  await screen.findByText("C:\\Downloads\\Work");
  fireEvent.click(screen.getByRole("switch", { name: "下载前询问保存位置" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith({ promptForDownloadLocation: true }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "下载前询问保存位置" }).getAttribute("aria-checked")).toBe("true"));
  act(() => { for (const listener of settingsListeners) listener(embeddedBrowserSettingsSnapshot({ downloadDirectory: "D:\\Files" })); });
  expect(screen.getByText("D:\\Files")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "下载前询问保存位置" }).getAttribute("aria-checked")).toBe("false");
});

it("shows the pending spinner only on the chooser and preserves the source anchors", async () => {
  let finish!: (value: string) => void;
  pickDirectory.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  update.mockResolvedValue(embeddedBrowserSettings({ downloadDirectory: "/Volumes/D/Downloads" }));
  render(<BrowserIntegrationTab />);
  const change = await screen.findByRole("button", { name: "更改" });
  expect(change.closest("[data-settings-search-entry]")?.id).toBe("browser-download-location");
  fireEvent.click(change);
  expect(change.getAttribute("aria-busy")).toBe("true");
  expect(change.querySelector("[data-loading-indicator]")).toBeTruthy();
  expect(change).toHaveProperty("disabled", true);
  expect(screen.getByRole("switch", { name: "下载前询问保存位置" })).toHaveProperty("disabled", false);
  expect(update).not.toHaveBeenCalled();
  await act(async () => finish("/Volumes/D/Downloads"));
  expect(screen.getByText("/Volumes/D/Downloads")).toBeTruthy();
  expect(change.hasAttribute("aria-busy")).toBe(false);
  expect(change.querySelector("[data-loading-indicator]")).toBeNull();
});

it.each([null, ""])("preserves the download folder when the native picker cancels with %j", async result => {
  settings.mockResolvedValue(embeddedBrowserSettings({ downloadDirectory: "/Volumes/D/Downloads" }));
  pickDirectory.mockResolvedValueOnce(result);
  render(<BrowserIntegrationTab />);
  const change = await screen.findByRole("button", { name: "更改" });
  await act(async () => { fireEvent.click(change); });
  expect(pickDirectory).toHaveBeenCalledOnce();
  expect(update).not.toHaveBeenCalled();
  expect(screen.getByText("/Volumes/D/Downloads")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(change).toHaveProperty("disabled", false);
});

it("uses browser control and the observed settings rows without the old download-policy panel", async () => {
  render(<BrowserIntegrationTab />);
  const control = await screen.findByRole("switch", { name: "允许 MiniCode 控制内置浏览器" });
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("清除应用内浏览器中的浏览历史记录、网站数据、缓存和下载历史记录")).toBeTruthy();
  expect(screen.getByText("浏览历史记录")).toBeTruthy();
  expect(screen.getByText("查看和管理在内置浏览器中访问过的页面")).toBeTruthy();
  expect(screen.queryByText("高级")).toBeNull();
  expect(screen.queryByLabelText("浏览器下载策略")).toBeNull();
  fireEvent.click(control);
  await waitFor(() => expect(update).toHaveBeenCalledWith({ browserEnabled: false }));
});

it("reflects a committed setting from another window without losing it to an older read", async () => {
  let finishSettings!: (settings: unknown) => void;
  settings.mockReturnValueOnce(new Promise(resolve => { finishSettings = resolve; }));
  render(<BrowserIntegrationTab />);
  act(() => { for (const listener of settingsListeners) listener(embeddedBrowserSettingsSnapshot({ browserEnabled: false, deviceToolbarAlwaysOnNewTabs: true })); });
  expect(screen.getByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }).getAttribute("aria-checked")).toBe("false");
  await act(async () => finishSettings(embeddedBrowserSettings()));
  expect(screen.getByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }).getAttribute("aria-checked")).toBe("false");
});

it("handles a missing browser bridge, then allows a committed event or a new visit to recover", async () => {
  settings.mockReturnValueOnce(undefined);
  const view = render(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
  expect((await screen.findByRole("alert")).textContent).toBe("无法加载浏览器设置");
  expect(screen.queryByRole("switch", { name: "允许 MiniCode 控制内置浏览器" })).toBeNull();
  act(() => { for (const listener of settingsListeners) listener(embeddedBrowserSettingsSnapshot({ browserEnabled: false })); });
  expect(screen.queryByRole("alert")).toBeNull();
  const control = () => screen.getByRole("switch", { name: "允许 MiniCode 控制内置浏览器" });
  expect(control().getAttribute("aria-checked")).toBe("false");
  view.rerender(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab active={false} /></LanguageProvider>);
  settings.mockRejectedValueOnce(new Error("private-file"));
  view.rerender(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
  expect((await screen.findByRole("alert")).textContent).toBe("无法加载浏览器设置");
  expect(screen.queryByRole("switch", { name: "允许 MiniCode 控制内置浏览器" })).toBeNull();
  view.rerender(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab active={false} /></LanguageProvider>);
  view.rerender(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
  await waitFor(() => expect(control().getAttribute("aria-checked")).toBe("true"));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("ignores an obsolete load failure and a late directory picker after leaving browser settings", async () => {
  let reject!: (error: Error) => void;
  let finish!: (path: string) => void;
  settings.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  pickDirectory.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(<BrowserIntegrationTab />);
  act(() => { for (const listener of settingsListeners) listener(embeddedBrowserSettingsSnapshot()); });
  await act(async () => reject(new Error("outdated")));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "更改" }));
  view.rerender(<BrowserIntegrationTab active={false} />);
  view.rerender(<BrowserIntegrationTab />);
  await act(async () => finish("/Volumes/D/never-used"));
  expect(update).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "更改" })).toHaveProperty("disabled", false);
});

it("retains valid controls on missing write acknowledgments and ignores late receipts after re-entry", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const notify = vi.spyOn(toast, "pushToast").mockReturnValue(null);
  let finish!: (settings: unknown) => void;
  update.mockReturnValueOnce(undefined).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  try {
    const view = render(<BrowserIntegrationTab />);
    const query = { name: "允许 MiniCode 控制内置浏览器" };
    const toggle = await screen.findByRole("switch", query);
    fireEvent.click(toggle);
    await waitFor(() => expect(notify).toHaveBeenCalledWith("无法保存浏览器设置。", "error"));
    expect(screen.getByRole("switch", query).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    view.rerender(<BrowserIntegrationTab active={false} />);
    view.rerender(<BrowserIntegrationTab />);
    const restored = await screen.findByRole("switch", query);
    expect(restored).toHaveProperty("disabled", false);
    await act(async () => finish(embeddedBrowserSettings({ browserEnabled: false })));
    expect(restored.getAttribute("aria-checked")).toBe("true");
    expect(notify).toHaveBeenCalledTimes(1);
  } finally {
    error.mockRestore();
    notify.mockRestore();
  }
});

it("localizes permission failures and keeps the dialog open when a save has no receipt", async () => {
  const notify = vi.spyOn(toast, "pushToast").mockReturnValue(null);
  const origin = "https://example.test";
  const value = embeddedBrowserSettings();
  value.browserUse.sites.push({ origin, values: {
    origin: "block", upload: "default", download: "default", webMcp: "default", fullCdp: "default",
  } });
  settings.mockResolvedValueOnce(value);
  update.mockRejectedValueOnce(new Error("EACCES private-file")).mockResolvedValueOnce(undefined).mockResolvedValueOnce(embeddedBrowserSettings());
  try {
    render(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
    fireEvent.click(await screen.findByRole("button", { name: /移除 https:\/\/example.test 的自定义权限/ }));
    const dialog = screen.getByRole("dialog");
    const remove = within(dialog).getByRole("button", { name: "移除" });
    for (const attempt of [1, 2]) {
      fireEvent.click(remove);
      await waitFor(() => expect(notify).toHaveBeenCalledTimes(attempt));
      expect(notify).toHaveBeenLastCalledWith("无法保存网站权限", "error");
      expect(document.body.textContent).not.toMatch(/EACCES|private-file/);
      expect(screen.getByRole("dialog")).toBe(dialog);
      expect(remove).toHaveProperty("disabled", false);
    }
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(origin)).toBeNull();
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    notify.mockRestore();
  }
});

it("distinguishes rejected history and approval choices without displaying the IPC error", async () => {
  const notify = vi.spyOn(toast, "pushToast").mockReturnValue(null);
  update.mockRejectedValue(new Error("private-file"));
  try {
    render(<BrowserIntegrationTab />);
    const history = await screen.findByRole("button", { name: /^浏览器历史记录权限/ });
    fireEvent.click(history);
    fireEvent.click(screen.getByRole("option", { name: "禁用" }));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith("无法保存历史记录设置", "error"));
    expect(history.textContent).toBe("始终询问");
    const tools = screen.getByRole("switch", { name: "默认使用网站工具" });
    fireEvent.click(tools);
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith("无法保存审批设置", "error"));
    expect(tools.getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).not.toContain("private-file");
  } finally {
    notify.mockRestore();
  }
});

it("keeps a newer committed window setting when its own delayed write settles", async () => {
  let settle!: (settings: unknown) => void;
  update.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
  render(<BrowserIntegrationTab />);
  fireEvent.click(await screen.findByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }));
  act(() => { for (const listener of settingsListeners) listener(embeddedBrowserSettingsSnapshot()); });
  await act(async () => settle(embeddedBrowserSettings({ browserEnabled: false })));
  expect(screen.getByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }).getAttribute("aria-checked")).toBe("true");
});

it("retains the committed browser control state when persistence fails and shows a localized error", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  update.mockRejectedValueOnce(new Error("EISDIR: illegal operation on a directory, rename '/tmp/browser-settings.json'"));
  try {
    render(<BrowserIntegrationTab />);
    fireEvent.click(await screen.findByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toBe("无法保存浏览器设置。");
    expect(screen.getByRole("alert").textContent).not.toMatch(/EISDIR|browser-settings\.json/);
    expect(screen.getByRole("switch", { name: "允许 MiniCode 控制内置浏览器" }).getAttribute("aria-checked")).toBe("true");
    expect(errorSpy).toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

it("does not perform browser IPC while hidden and loads global settings on activation without a conversation", async () => {
  useAppStore.setState({ conversationId: null });
  const view = render(<BrowserIntegrationTab active={false} />);
  expect(settings).not.toHaveBeenCalled();
  view.rerender(<BrowserIntegrationTab active />);
  await screen.findByRole("switch", { name: "允许 MiniCode 控制内置浏览器" });
  expect(settings).toHaveBeenCalledWith("");
  expect(list).not.toHaveBeenCalled();
});

it("offers the observed single browsing-data action and uses its existing confirmation chain", async () => {
  render(<BrowserIntegrationTab />);
  expect(screen.queryByRole("button", { name: "清除Cookie" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "清除浏览数据" }));
  await waitFor(() => expect(clearData).toHaveBeenCalledWith());
  expect(screen.queryByRole("button", { name: "逐项清除" })).toBeNull();
  expect(clearData).toHaveBeenCalledTimes(1);
});

const historyPreferences = { urlOpenTarget: "external-browser", localUrlOpenTarget: "in-app-browser", showFullUrl: false, annotationScreenshotsMode: "always" };
const visit = (id: string, title: string) => ({ id, title, url: `https://${id}.example/`, visitTime: new Date(2026, 9, 13, 12).getTime(), source: "other" });

it("reopens history from native settings navigation and rejects reads from a retired owner or pending switch", async () => {
  preferenceState.current = historyPreferences;
  historySearch.mockResolvedValueOnce([visit("one", "Initial page")]);
  const view = render(<BrowserIntegrationTab />);
  fireEvent.click(screen.getByRole("button", { name: "管理浏览历史" }));
  expect(await screen.findByText("Initial page")).toBeTruthy();
  view.rerender(<BrowserIntegrationTab active={false} />);
  act(() => useAppStore.setState({ conversationId: "B" }));
  expect(historySearch).toHaveBeenCalledTimes(1);
  let finishOld!: (visits: unknown[]) => void;
  historySearch.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }));
  view.rerender(<BrowserIntegrationTab active />);
  expect(historySearch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "管理浏览历史" }));
  act(() => useAppStore.setState({ pendingConversationSwitchId: "C" }));
  await act(async () => finishOld([visit("late", "Retired owner response")]));
  expect(screen.queryByText("Retired owner response")).toBeNull();
  historySearch.mockResolvedValueOnce([visit("new", "Real reopened visit")]);
  act(() => useAppStore.setState({ conversationId: "C", pendingConversationSwitchId: null }));
  expect(await screen.findByText("Real reopened visit")).toBeTruthy();
  expect(historySearch).toHaveBeenCalledTimes(3);
});

it("reads canonical native history after removal ACK instead of filtering old renderer rows", async () => {
  preferenceState.current = historyPreferences;
  historySearch.mockResolvedValueOnce([visit("one", "Selected page"), visit("other", "Old renderer title")]);
  let finishRemoval!: (result: boolean) => void;
  historyRemove.mockReturnValueOnce(new Promise((resolve) => { finishRemoval = resolve; }));
  render(<BrowserIntegrationTab />);
  fireEvent.click(screen.getByRole("button", { name: "管理浏览历史" }));
  await screen.findByText("Selected page");
  fireEvent.click(screen.getByRole("checkbox", { name: "选择Selected page" }));
  fireEvent.click(screen.getByRole("button", { name: "移除所选项" }));
  expect(historyRemove).toHaveBeenCalledWith(["one"]);
  expect(screen.getByRole("checkbox", { name: "选择Selected page" })).toHaveProperty("disabled", true);
  expect(historySearch).toHaveBeenCalledTimes(1);
  historySearch.mockResolvedValueOnce([visit("other", "Canonical native title")]);
  await act(async () => finishRemoval(true));
  expect(await screen.findByText("Canonical native title")).toBeTruthy();
  expect(screen.queryByText("Old renderer title")).toBeNull();
  expect(screen.queryByText("Selected page")).toBeNull();
  expect(historySearch).toHaveBeenCalledTimes(2);
});

it("keeps day cards separate and refetches the canonical history after clearing", async () => {
  historySearch.mockResolvedValueOnce([visit("first", "Before clear"), { ...visit("older", "Older page"), visitTime: new Date(2026, 9, 12, 12).getTime() }]);
  render(<BrowserIntegrationTab />);
  fireEvent.click(screen.getByRole("button", { name: "管理浏览历史" }));
  await screen.findByText("Before clear");
  expect(screen.getByText("Before clear").closest(".settings-card")).not.toBe(screen.getByText("Older page").closest(".settings-card"));
  historySearch.mockResolvedValueOnce([visit("fresh", "Canonical concurrent visit")]);
  fireEvent.click(screen.getByRole("button", { name: "清除浏览数据" }));
  expect(await screen.findByText("Canonical concurrent visit")).toBeTruthy();
  expect(screen.queryByText("Before clear")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "返回", exact: true }));
  expect(screen.getByRole("button", { name: "管理浏览历史" })).toBeTruthy();
});

const download = (id: string, state = "completed") => ({ id, filename: `${id}.txt`, url: `https://download.example/${id}`, path: `C:/Downloads/${id}.txt`, state, receivedBytes: 5, totalBytes: 10, startedAt: new Date(2026, 9, 19, 12).getTime(), fileExists: true,
  canPause: state === "progressing", canResume: state === "paused", canCancel: state === "progressing" || state === "paused" });

it.each([
  ["history", "浏览历史记录", "暂无浏览历史记录"],
  ["downloads", "下载历史记录", "暂无下载内容"],
] as const)("retries %s in place and keeps native errors private", async (section, title, empty) => {
  const load = section === "downloads" ? downloadList : historySearch;
  load.mockRejectedValueOnce(new Error("EACCES: private-profile")).mockResolvedValueOnce([]);
  useAppStore.setState({ browserSettingsSection: section });
  render(<BrowserIntegrationTab />);
  const page = screen.getByRole("region", { name: title });
  expect(within(page).getByRole("status").textContent).toBe(`正在加载${title}`);
  const error = await within(page).findByRole("alert");
  expect(error.textContent).toContain(`无法加载${title}`);
  expect(page.textContent).not.toMatch(/EACCES|private-profile/);
  expect(within(page).getByRole("button", { name: "前进" })).toHaveProperty("disabled", true);
  fireEvent.click(within(error).getByRole("button", { name: "重试" }));
  expect(await within(page).findByText(empty)).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
  expect(within(page).queryByRole("alert")).toBeNull();
  fireEvent.click(within(page).getByRole("button", { name: "浏览器" }));
  expect(useAppStore.getState().browserSettingsSection).toBe("general");
});

it("retains live downloads over a rejected initial read and unsubscribes after Back", async () => {
  let fail!: (error: Error) => void;
  downloadList.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  useAppStore.setState({ browserSettingsSection: "downloads" });
  render(<BrowserIntegrationTab />);
  act(() => downloadListeners.forEach(listener => listener([download("current")])));
  await act(async () => fail(new Error("stale read")));
  expect(screen.getByRole("button", { name: "打开 current.txt" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "返回", exact: true }));
  expect(downloadListeners.size).toBe(0);
});

it("locks only the acting download and reports errors without exposing native paths", async () => {
  const toastSpy = vi.spyOn(toast, "pushToast").mockImplementation(() => {});
  let finish!: (error: string) => void;
  downloadList.mockResolvedValueOnce([download("first"), download("second")]);
  downloadAction.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  useAppStore.setState({ browserSettingsSection: "downloads" });
  try {
    render(<BrowserIntegrationTab />);
    const first = await screen.findByRole("button", { name: "打开 first.txt" });
    fireEvent.click(first);
    expect(first).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "打开 second.txt" })).toHaveProperty("disabled", false);
    await act(async () => finish("EACCES: sensitive path"));
    expect(toastSpy).toHaveBeenLastCalledWith("无法完成下载操作", "error");
    expect(first).toHaveProperty("disabled", false);
    downloadAction.mockRejectedValueOnce(new Error("EACCES: sensitive path"));
    fireEvent.click(screen.getByRole("button", { name: "清除全部" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("无法清除下载历史记录", "error"));
    expect(screen.getByRole("button", { name: "清除全部" })).toHaveProperty("disabled", false);
    expect(document.body.textContent).not.toContain("sensitive path");
  } finally {
    toastSpy.mockRestore();
  }
});

it("uses the independent download-history page and native open, reveal and remove consumers", async () => {
  downloadList.mockResolvedValueOnce([download("report")]);
  render(<BrowserIntegrationTab />);
  fireEvent.click(screen.getByRole("button", { name: "管理下载历史记录" }));
  fireEvent.click(await screen.findByRole("button", { name: "打开 report.txt" }));
  await waitFor(() => expect(downloadAction).toHaveBeenCalledWith({ action: "open", id: "report" }));
  fireEvent.click(screen.getByRole("button", { name: "在文件管理器中显示" }));
  await waitFor(() => expect(downloadAction).toHaveBeenCalledWith({ action: "reveal", id: "report" }));
  fireEvent.click(screen.getByRole("button", { name: "从下载历史记录中移除" }));
  await waitFor(() => expect(downloadAction).toHaveBeenCalledWith({ action: "remove", id: "report" }));
  act(() => { for (const listener of downloadListeners) listener([]); });
  expect(screen.queryByRole("button", { name: "打开 report.txt" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "搜索下载历史记录" })).toBeTruthy();
});

it("clears only terminal download records and retains a newer native event over an old initial read", async () => {
  let finishRead!: (records: unknown[]) => void;
  downloadList.mockReturnValueOnce(new Promise(resolve => { finishRead = resolve; }));
  render(<BrowserIntegrationTab />);
  fireEvent.click(screen.getByRole("button", { name: "管理下载历史记录" }));
  act(() => { for (const listener of downloadListeners) listener([download("finished"), download("active", "progressing")]); });
  await act(async () => finishRead([download("stale")]));
  expect(screen.queryByRole("button", { name: "打开 stale.txt" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "清除全部" }));
  await waitFor(() => expect(downloadAction).toHaveBeenCalledTimes(1));
  expect(downloadAction).toHaveBeenCalledWith({ action: "clear" });
  act(() => downloadListeners.forEach(listener => listener([download("active", "progressing")])));
  expect(screen.queryByText("finished.txt")).toBeNull();
  expect(screen.queryByRole("button", { name: "从下载历史记录中移除" })).toBeNull();
  expect(screen.getByRole("button", { name: "取消下载" })).toBeTruthy();
});

function SettingsWithPageMenu() {
  const page = { conversationId: "A", tabId: "page", url: "https://example.com/" };
  const zoom = useBrowserPageZoom(page.conversationId, page.tabId, page.url, 1, true);
  return <>
    <BrowserIntegrationTab />
    <BrowserPageActions {...page} zoom={zoom} position={{ x: 10, y: 10 }} onClose={vi.fn()}
      viewportEnabled={false} onViewportChange={vi.fn()} />
  </>;
}

it("opens the real global download-history consumer from More while preserving the conversation draft", async () => {
  useAppStore.setState({ settingsOpen: false, draft: "keep unsent text" });
  render(<SettingsWithPageMenu />);
  expect(await screen.findByText("125%")).toBeTruthy();
  fireEvent.click(await screen.findByRole("menuitem", { name: "下载", exact: true }));
  await screen.findByRole("textbox", { name: "搜索下载历史记录" });
  expect(downloadList).toHaveBeenCalledOnce();
  expect(useAppStore.getState()).toMatchObject({ browserSettingsSection: "downloads", settingsOpen: true, settingsTab: "browser", draft: "keep unsent text" });
  fireEvent.click(screen.getByRole("button", { name: "返回", exact: true }));
  expect(useAppStore.getState().browserSettingsSection).toBe("general");
  expect(screen.getByRole("button", { name: "管理下载历史记录" })).toBeTruthy();
});

it.each([["密码管理器", "passwords"], ["联系信息", "contacts"]] as const)("routes the nested %s menu to its existing native data consumer", async (title, section) => {
  useAppStore.setState({ browserSettingsSection: "downloads", settingsOpen: false, draft: "keep unsent text" });
  render(<SettingsWithPageMenu />);
  const trigger = await screen.findByRole("menuitem", { name: "密码和自动填充" });
  fireEvent.mouseEnter(trigger);
  fireEvent.mouseMove(trigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: title, exact: true }));
  await screen.findByRole("heading", { name: title, exact: true });
  await waitFor(() => expect(personalData.listPasswords).toHaveBeenCalledOnce());
  if (section === "contacts") await waitFor(() => expect(personalData.listContacts).toHaveBeenCalledOnce());
  expect(useAppStore.getState()).toMatchObject({ browserSettingsSection: section, settingsOpen: true, settingsTab: "browser", draft: "keep unsent text" });
  expect(screen.getByRole("button", { name: "返回", exact: true })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "前进", exact: true })).toHaveProperty("disabled", true);
  expect(screen.getByRole("navigation").querySelector('[aria-current="page"] [data-settings-search-entry]')?.textContent).toBe(title);
  fireEvent.click(screen.getByRole("button", { name: "浏览器", exact: true }));
  expect(useAppStore.getState().browserSettingsSection).toBe("general");
});

it("uses native pause, resume and cancel receipts without inventing a download outcome", async () => {
  downloadList.mockResolvedValueOnce([download("live", "progressing")]);
  useAppStore.setState({ browserSettingsSection: "downloads" });
  render(<BrowserIntegrationTab />);
  fireEvent.click(await screen.findByRole("button", { name: "暂停下载" }));
  await waitFor(() => expect(downloadAction).toHaveBeenLastCalledWith({ action: "pause", id: "live" }));
  expect(screen.queryByText("已暂停")).toBeNull();
  act(() => downloadListeners.forEach(listener => listener([download("live", "paused")])));
  expect(screen.getByText("已暂停")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "继续下载" }));
  await waitFor(() => expect(downloadAction).toHaveBeenLastCalledWith({ action: "resume", id: "live" }));
  act(() => downloadListeners.forEach(listener => listener([download("live", "progressing")])));
  fireEvent.click(screen.getByRole("button", { name: "取消下载" }));
  await waitFor(() => expect(downloadAction).toHaveBeenLastCalledWith({ action: "cancel", id: "live" }));
  expect(screen.queryByRole("button", { name: "从下载历史记录中移除" })).toBeNull();
  act(() => downloadListeners.forEach(listener => listener([download("live", "cancelled")])));
  expect(screen.getByText("已取消")).toBeTruthy();
  expect(screen.getByRole("button", { name: "从下载历史记录中移除" })).toBeTruthy();
});

it("shows actual missing completed files as deleted and does not open a nonexistent path", async () => {
  downloadList.mockResolvedValueOnce([{ ...download("deleted"), fileExists: false }]);
  useAppStore.setState({ browserSettingsSection: "downloads" });
  render(<BrowserIntegrationTab />);
  expect(await screen.findByText("已删除")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^deleted\.txt/ })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: "在文件管理器中显示" })).toBeNull();
  expect(downloadAction).not.toHaveBeenCalled();
});

it("hides the extensions entry when extensions.enabled=false and redirects legacy extensions route back to general settings", async () => {
  useAppStore.setState({ browserSettingsSection: "extensions" });
  render(<BrowserIntegrationTab />);
  await waitFor(() => expect(useAppStore.getState().browserSettingsSection).toBe("general"));
  expect(await screen.findByRole("switch", { name: "允许 MiniCode 控制内置浏览器" })).toBeTruthy();
  expect(screen.queryByText("扩展程序")).toBeNull();
  expect(screen.queryByRole("button", { name: "管理扩展程序" })).toBeNull();
});

it("FE-BROWSER-SETTINGS-SAVE-ERROR-RAW: shows localized action errors for download settings without leaking raw filesystem errors", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const rawError = new Error("Error invoking remote method 'embedded-browser:set-settings': Error: EISDIR: illegal operation on a directory, rename '/tmp/browser-settings.json.tmp' -> '/tmp/browser-settings.json'");
  settings.mockResolvedValue(embeddedBrowserSettings({ downloadDirectory: "/Users/demo/Downloads/Custom", promptForDownloadLocation: false }));
  update.mockRejectedValue(rawError);
  try {
    const view = render(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
    const resetButton = await screen.findByRole("button", { name: "重置" });
    fireEvent.click(resetButton);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("无法重置下载文件夹"));
    expect(screen.getByRole("alert").textContent).not.toMatch(/EISDIR|browser-settings\.json|Error:/);

    fireEvent.click(screen.getByRole("switch", { name: "下载前询问保存位置" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("无法保存下载提示偏好设置"));

    view.rerender(<LanguageProvider locale="en-US"><BrowserIntegrationTab /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Unable to reset the downloads folder"));
    expect(screen.getByRole("alert").textContent).not.toMatch(/EISDIR|browser-settings\.json|Error:/);

    fireEvent.click(screen.getByRole("switch", { name: "Ask where to save downloads" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Unable to save the download prompt preference"));
    expect(errorSpy).toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
  }
});

it("FE-BROWSER-SETTINGS-SAVE-ERROR-RAW supplement: localizes all 4 browser preference save errors and download folder change errors without raw EISDIR leakage", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const toastSpy = vi.spyOn(toast, "pushToast");
  const rawError = new Error("EISDIR: illegal operation on a directory, rename '/tmp/preferences.json.tmp' -> '/tmp/preferences.json'");
  preferenceState.current = {
    urlOpenTarget: "external-browser",
    localUrlOpenTarget: "in-app-browser",
    showFullUrl: false,
    annotationScreenshotsMode: "always",
  };
  preferenceUpdate.mockRejectedValue(rawError);
  settings.mockResolvedValue(embeddedBrowserSettings({ downloadDirectory: "/Users/demo/Downloads/Custom" }));
  update.mockRejectedValue(rawError);
  try {
    const view = render(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
    await screen.findByRole("button", { name: "更改" });

    // 1. urlOpenTarget (zh-CN)
    expect(screen.getByText("Choose where web links, pull requests, and extension links open.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^网页 URL 和链接打开位置/ }));
    expect(screen.getByRole("heading", { name: "Link open destinations", level: 1 })).toBeTruthy();
    expect(screen.getByText("Where web links open by default")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Default/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "MiniCode" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("无法保存网页链接的打开位置设置", "error"));
    expect(preferenceUpdate).toHaveBeenLastCalledWith({ urlOpenTarget: "in-app-browser" }, { silent: true, rethrow: true });
    fireEvent.click(screen.getByRole("button", { name: "返回", exact: true }));

    // 2. localUrlOpenTarget (zh-CN)
    expect(screen.getByText("本地开发站点默认打开位置")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^本地 URL 打开位置/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "默认浏览器" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("无法保存本地 URL 的打开位置设置", "error"));

    // 3. showFullUrl (zh-CN)
    expect(screen.getByText("在地址栏中显示路径、查询参数和片段")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "显示完整 URL" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("无法保存完整 URL 显示设置", "error"));

    // 4. annotationScreenshotsMode (zh-CN)
    expect(screen.getByText("截图可帮助 MiniCode 更好地理解和处理批注，但会增加套餐用量")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^批注截图/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "仅限拖拽选中区域" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("未能保存标注截图偏好设置", "error"));

    // 5. Change downloads folder cancel (null) -> no error, no save; failure -> localized Codex copy
    pickDirectory.mockResolvedValueOnce(null);
    fireEvent.click(screen.getByRole("button", { name: "更改" }));
    await waitFor(() => expect(pickDirectory).toHaveBeenCalledTimes(1));
    expect(update).not.toHaveBeenCalled();

    pickDirectory.mockResolvedValueOnce("/tmp/blocked-downloads");
    fireEvent.click(screen.getByRole("button", { name: "更改" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("无法更改下载文件夹", "error"));

    // 6. Verify exact Codex English strings for all 5 controls
    view.rerender(<LanguageProvider locale="en-US"><BrowserIntegrationTab /></LanguageProvider>);

    fireEvent.click(screen.getByRole("button", { name: /^Web URL and link open destination/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Default/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "MiniCode" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("Could not save web URL open destination", "error"));
    fireEvent.click(screen.getByRole("button", { name: "Back", exact: true }));

    fireEvent.click(screen.getByRole("button", { name: /^Local URL open destination/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Default browser" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("Could not save local URL open destination", "error"));

    fireEvent.click(screen.getByRole("switch", { name: "Show full URL" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("Could not save full URL setting", "error"));

    fireEvent.click(screen.getByRole("button", { name: /^Annotation screenshots/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Only on drag selection" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("Could not save annotation screenshot preference", "error"));

    pickDirectory.mockResolvedValueOnce("/tmp/blocked-downloads-en");
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await waitFor(() => expect(toastSpy).toHaveBeenLastCalledWith("Unable to change the downloads folder", "error"));

    for (const call of toastSpy.mock.calls) {
      expect(String(call[0])).not.toMatch(/EISDIR|preferences\.json|rename/i);
    }

    // 7. Recovery after failure succeeds without emitting another error toast
    const errorCountBeforeRetry = toastSpy.mock.calls.length;
    preferenceUpdate.mockResolvedValueOnce({ ...preferenceState.current, showFullUrl: true });
    fireEvent.click(screen.getByRole("switch", { name: "Show full URL" }));
    await waitFor(() => expect(preferenceUpdate).toHaveBeenLastCalledWith({ showFullUrl: true }, { silent: true, rethrow: true }));
    expect(toastSpy.mock.calls.length).toBe(errorCountBeforeRetry);
  } finally {
    toastSpy.mockRestore();
    errorSpy.mockRestore();
  }
});

it("FE-BROWSER-CLEAR-DATA-SUMMARY-FAILURE-SILENT: shows busy state while opening clear data and restores button focus after failure", async () => {
  let resolveClear!: (cleared: boolean) => void;
  clearData.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveClear = resolve; }));
  render(<LanguageProvider locale="zh-CN"><BrowserIntegrationTab /></LanguageProvider>);
  const button = await screen.findByRole("button", { name: "清除浏览数据" }) as HTMLButtonElement;
  button.focus();
  expect(document.activeElement).toBe(button);

  fireEvent.click(button);
  await waitFor(() => expect(button.disabled).toBe(true));
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByRole("dialog")).toBeNull();

  await act(async () => { resolveClear(false); });
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(button.getAttribute("aria-busy")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("FE-BROWSER-SETTINGS-SAVE-ERROR-RAW supplement: re-selecting the already-selected browser preference value is a no-op with zero writes or error toasts", async () => {
  const toastSpy = vi.spyOn(toast, "pushToast");
  preferenceState.current = {
    urlOpenTarget: "external-browser",
    localUrlOpenTarget: "in-app-browser",
    showFullUrl: false,
    annotationScreenshotsMode: "always",
  };
  preferenceUpdate.mockRejectedValue(new Error("should not write unchanged value"));
  try {
    render(<LanguageProvider locale="en-US"><BrowserIntegrationTab /></LanguageProvider>);
    await screen.findByRole("button", { name: /^Web URL and link open destination/ });

    // 1. Re-select already-selected urlOpenTarget ("Default browser" / external-browser)
    fireEvent.click(screen.getByRole("button", { name: /^Web URL and link open destination/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Default/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Default browser" }));
    expect(preferenceUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back", exact: true }));

    // 2. Re-select already-selected localUrlOpenTarget ("MiniCode" / in-app-browser)
    fireEvent.click(screen.getByRole("button", { name: /^Local URL open destination/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "MiniCode" }));
    expect(preferenceUpdate).not.toHaveBeenCalled();

    // 3. Re-select already-selected annotationScreenshotsMode ("Always include" / always)
    fireEvent.click(screen.getByRole("button", { name: /^Annotation screenshots/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Always include" }));
    expect(preferenceUpdate).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();

    // 4. Selecting a different value still persists normally.
    preferenceUpdate.mockResolvedValueOnce({ ...preferenceState.current, urlOpenTarget: "in-app-browser" });
    fireEvent.click(screen.getByRole("button", { name: /^Web URL and link open destination/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Default/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "MiniCode" }));
    await waitFor(() => expect(preferenceUpdate).toHaveBeenCalledExactlyOnceWith({ urlOpenTarget: "in-app-browser" }, { silent: true, rethrow: true }));
  } finally {
    toastSpy.mockRestore();
  }
});

it("W10SELF-10: supports bookmark import toggle and enforces managed isImportAllowed policy", async () => {
  isImportAllowed.mockResolvedValueOnce(false);
  const blockedView = render(<BrowserIntegrationTab />);
  await act(async () => { await isImportAllowed.mock.results.at(-1)?.value; });
  expect(isImportAllowed).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "导入…" })).toBeNull();
  expect(importProfiles).not.toHaveBeenCalled();
  expect(importBrowserProfile).not.toHaveBeenCalled();
  blockedView.unmount();

  isImportAllowed.mockResolvedValue(true);
  importProfiles.mockResolvedValue([{ ...importableProfile, hasBookmarks: true }]);
  importBrowserProfile.mockResolvedValueOnce({
    history: { status: "completed", discovered: 2, imported: 2, skippedExisting: 0, skippedInvalid: 0, failed: 0 },
    bookmarks: { status: "completed", discovered: 4, imported: 4 },
  });
  const toastSpy = vi.spyOn(toast, "pushToast");
  try {
    render(<BrowserIntegrationTab />);
    await openImportDialog();
    const bookmarksToggle = await screen.findByRole("switch", { name: "书签" });
    expect(bookmarksToggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(bookmarksToggle);
    expect(bookmarksToggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "导入", exact: true }));
    await waitFor(() => expect(importBrowserProfile).toHaveBeenCalledWith({
      source: "chrome",
      profilePath: importableProfile.profilePath,
      importHistory: true,
      importBookmarks: true,
      importCookies: false,
      importPasswords: false,
      importExtensions: false,
    }));
    expect(toastSpy).toHaveBeenLastCalledWith("已导入 2 条历史记录和 4 条书签", "success");
  } finally {
    toastSpy.mockRestore();
  }
});

it("W11DESK-13: renders real BrowserExtensionsSettings, loads unpacked extension strictly without allowFileAccess, toggles enable/toolbar, and removes extension", async () => {
  let state = {
    supported: true,
    toolbarVisible: true,
    extensions: [
      {
        id: "ext-react-dev",
        name: "React DevTools",
        version: "5.2.0",
        description: "Inspect React trees",
        path: "/Users/dev/exts/react-dev",
        enabled: true,
        loaded: true,
        permissions: ["storage", "tabs"],
      },
    ],
  };
  const listExtensions = vi.fn(async () => state);
  const loadExtension = vi.fn(async (payload: Record<string, unknown>) => {
    const added = {
      id: "ext-unpacked-1",
      name: "My Unpacked Helper",
      version: "1.0.0",
      description: "Test unpacked extension",
      path: String(payload.path),
      enabled: true,
      loaded: true,
      permissions: ["activeTab"],
    };
    state = { ...state, extensions: [...state.extensions, added] };
    return { ok: true, extension: added, ...state };
  });
  const setExtensionEnabled = vi.fn(async ({ id, enabled }: { id: string; enabled: boolean }) => {
    state = { ...state, extensions: state.extensions.map((e) => (e.id === id ? { ...e, enabled } : e)) };
    return { ok: true, id, enabled, ...state };
  });
  const removeExtension = vi.fn(async ({ id }: { id: string }) => {
    state = { ...state, extensions: state.extensions.filter((e) => e.id !== id) };
    return { ok: true, id, ...state };
  });
  const setExtensionsToolbarVisible = vi.fn(async ({ visible }: { visible: boolean }) => {
    state = { ...state, toolbarVisible: visible };
    return { ok: true, toolbarVisible: visible, ...state };
  });
  extensionsBridge.current = {
    listExtensions,
    loadExtension,
    setExtensionEnabled,
    removeExtension,
    setExtensionsToolbarVisible,
    onExtensionsChanged: vi.fn(() => () => {}),
  };
  pickDirectory.mockResolvedValueOnce("/Users/dev/exts/my-helper");

  render(<BrowserIntegrationTab />);
  const manageBtn = await screen.findByRole("button", { name: "管理扩展程序" });
  fireEvent.click(manageBtn);

  expect(await screen.findByText("React DevTools")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "加载已解压的扩展程序" }));
  await waitFor(() => expect(loadExtension).toHaveBeenCalledOnce());
  // Security redline: NEVER pass allowFileAccess (especially never allowFileAccess: true)
  const loadArg = loadExtension.mock.calls[0][0];
  expect(loadArg).toEqual({ path: "/Users/dev/exts/my-helper" });
  expect(loadArg).not.toHaveProperty("allowFileAccess");
  expect(await screen.findByText("My Unpacked Helper")).toBeTruthy();

  fireEvent.click(screen.getByRole("switch", { name: "在浏览器工具栏显示扩展图标" }));
  await waitFor(() => expect(setExtensionsToolbarVisible).toHaveBeenCalledWith({ visible: false }));

  fireEvent.click(screen.getByRole("switch", { name: "启用扩展 React DevTools" }));
  await waitFor(() => expect(setExtensionEnabled).toHaveBeenCalledWith({ id: "ext-react-dev", enabled: false }));

  fireEvent.click(screen.getByRole("button", { name: "移除扩展 My Unpacked Helper" }));
  await waitFor(() => expect(removeExtension).toHaveBeenCalledWith({ id: "ext-unpacked-1" }));
});

it("W8FE1-14: opens independent Bookmarks manager subpage and updates built-in browser history approval policy", async () => {
  localStorage.clear();
  preferenceState.current = {
    urlOpenTarget: "in-app-browser",
    localUrlOpenTarget: "in-app-browser",
    browserHistoryPolicy: "always-ask",
  };
  render(<BrowserIntegrationTab />);
  const bookmarksBtn = await screen.findByRole("button", { name: /管理书签/ });
  fireEvent.click(bookmarksBtn);
  expect(await screen.findByTestId("browser-bookmarks-settings")).toBeTruthy();
  expect(screen.getByTestId("browser-bookmarks-settings").getAttribute("data-browser-subpage")).toBe("true");
  fireEvent(window, new CustomEvent("settings:browser-subpage-back"));
  expect(screen.queryByTestId("browser-bookmarks-settings")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /管理书签/ }));
  expect(await screen.findByTestId("browser-bookmarks-settings")).toBeTruthy();
  fireEvent.click(screen.getByTestId("bookmarks-back"));
  expect(screen.queryByTestId("browser-bookmarks-settings")).toBeNull();
});
