/* @vitest-environment jsdom */
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { useComputerUseSettings } from "../hooks/useComputerUseSettings";
import { ComputerUseSettings } from "./ComputerUseSettings";
import type { ComputerUsePluginControl, ComputerUseSettingsSnapshot } from "../protocol/computer-use-settings";
import type { BrowserExtensionSettings, DesktopAccessInputEvent } from "../protocol/desktop-access-inputs";
import { browserUseSettings, embeddedBrowserSettings } from "../../tests/support/browser-settings";
import { useSettingsHostStore } from "../hooks/useSettingsHost";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), confirm: vi.fn(), toast: vi.fn(), command: vi.fn(), session: "original-session", desktop: false,
  cloud: false, extension: { readBrowserExtensionSettings: vi.fn(), updateBrowserExtensionSettings: vi.fn(), onEvent: vi.fn() },
  platform: "darwin", settingsRequest: vi.fn(), listHosts: vi.fn(), browserStatus: vi.fn(), installedBrowsers: vi.fn(),
  openUrl: vi.fn(), openExtensionSettings: vi.fn(), getBrowserSettings: vi.fn(), setBrowserSettings: vi.fn(), browserSettingsChanged: vi.fn() }));
vi.mock("../protocol/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../protocol/api")>();
  return { apiBase: () => "http://owner-backend.test", authHeaders: (headers?: HeadersInit) => ({ ...headers, Authorization: "Bearer original-runtime" }),
    fetchWithTimeout: mocks.fetch, errorMessageFromResponseText: (text: string) => text, LONG_HTTP_TIMEOUT_MS: 300_000,
    pluginAssetResourceUrlWithToken: (path: string, variant: "composer" | "logo" | "logo-dark") => actual.pluginAssetResourceUrlWithToken(path, variant, window.location.origin),
  };
});
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: mocks.session }) }));
vi.mock("../desktop/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../desktop/runtime")>();
  return { ...actual, isDesktop: () => mocks.desktop, desktop: () => mocks.desktop ? { platformInfo: { platform: mocks.platform },
    accessInputs: mocks.cloud ? mocks.extension : undefined,
    settings: { listHosts: mocks.listHosts, request: mocks.settingsRequest }, chromiumBrowser: {
      getInstalledBrowserFamilies: mocks.installedBrowsers, getExtensionStatus: mocks.browserStatus,
      openUrl: mocks.openUrl, openExtensionSettings: mocks.openExtensionSettings,
    } } : null,
    embeddedBrowserGetSettings: mocks.getBrowserSettings, embeddedBrowserSetSettings: mocks.setBrowserSettings,
    onEmbeddedBrowserSettingsChanged: mocks.browserSettingsChanged, embeddedBrowserValidateUseOrigin: async (origin: string) => origin };
});
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("./DialogService", () => ({ showConfirm: mocks.confirm }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: mocks.command }));

const approved = { app_id: "app-A", display_name: "Actual App A", icon_data_url: null };
const anyApp = (patch: Partial<ComputerUsePluginControl> = {}): ComputerUsePluginControl => ({
  kind: "plugin", id: "any-app", plugin_id: "computer-use@openai-bundled", plugin_name: "computer-use", marketplace: "openai-bundled",
  display_name: "Computer Use", installed: false, enabled: false, can_install: true, can_toggle: false,
  icon_url: null, plugin_path: null, icon_variant: null, icon_variants: [], load_errors: [], ...patch,
});
const snapshot = (patch: Partial<ComputerUseSettingsSnapshot> = {}): ComputerUseSettingsSnapshot => ({
  owner: { session_id: "original-session", conversation_id: "A", workspace_root: "C:/project-A" }, provider_id: "minicode-win32", selection_id: "selected-native-A",
  navigation_visible: true, available: true, status: "ready", reason: null,
  capabilities: { persistent_approvals: true, revoke_app_approval: true, persist_modes: ["session", "always"], sound_mode: false, locked_use: false },
  approved_apps: [approved], controls: [], ...patch,
});
const response = (data: ComputerUseSettingsSnapshot) => new Response(JSON.stringify(data), { status: 200 });
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const chromeId = "hehggadaopoacecdllhhajmbjkdcmajg";
const chromeStoreUrl = `https://chromewebstore.google.com/detail/chatgpt/${chromeId}`;
const families = ["chrome", "edge", "brave", "opera", "vivaldi"] as const;
const browserRegistry = { browserExtensions: families.map(browserFamily => ({ browserFamily, extensionIds: [chromeId],
  browserIconAssetPath: `assets/${browserFamily}.svg`, storeUrl: chromeStoreUrl })) };
function Harness({ active = true, visible = active, deepLinkSubpath }: { active?: boolean; visible?: boolean; deepLinkSubpath?: string }) {
  const model = useComputerUseSettings(active, visible);
  return <><span data-testid="navigation">{model.data?.navigation_visible ? "visible" : "hidden"}</span><ComputerUseSettings model={model} active={active} deepLinkSubpath={deepLinkSubpath} /></>;
}

const deferConfirm = () => {
  const gate = deferred<boolean>();
  mocks.confirm.mockImplementationOnce(async (options?: { onConfirm?: () => Promise<string | void> | string | void }) => {
    if (!await gate.promise) return false;
    const failure = await options?.onConfirm?.();
    return !(typeof failure === "string" && failure.trim());
  });
  return gate;
};

beforeEach(() => {
  vi.clearAllMocks(); mocks.fetch.mockReset(); mocks.session = "original-session"; mocks.desktop = false; mocks.platform = "darwin";
  mocks.cloud = false;
  mocks.extension.readBrowserExtensionSettings.mockReset();
  mocks.extension.updateBrowserExtensionSettings.mockReset();
  mocks.extension.onEvent.mockReset().mockReturnValue(() => {});
  const local = { id: "local", displayName: "Local", kind: "local" as const };
  const remote = { id: "remote-A", displayName: "Remote A", kind: "ssh" as const };
  useSettingsHostStore.setState({ selectedHostId: "local", hosts: [local, remote], error: "" });
  mocks.listHosts.mockReset().mockResolvedValue([local, remote]);
  mocks.settingsRequest.mockReset().mockImplementation(async (_hostId: string, action: string) => action === "read-plugins"
    ? { plugins: [{ id: "browser@minicode-bundled", name: "browser", path: "/actual/plugins/browser", enabled: true }] }
    : { content: JSON.stringify(browserRegistry) });
  mocks.browserStatus.mockReset().mockImplementation(async ({ browserFamily }: { browserFamily: string }) => ({
    installUrl: chromeStoreUrl, installedExtensionId: browserFamily === "chrome" ? chromeId : null,
  }));
  mocks.installedBrowsers.mockReset().mockResolvedValue(["chrome"]);
  mocks.openUrl.mockReset().mockResolvedValue(undefined); mocks.openExtensionSettings.mockReset().mockResolvedValue(undefined);
  mocks.getBrowserSettings.mockReset().mockResolvedValue(embeddedBrowserSettings({ browserUse: browserUseSettings({ chromeHistoryApprovalMode: "neverAsk" }) }));
  mocks.setBrowserSettings.mockReset().mockImplementation(async ({ browserUse }) => embeddedBrowserSettings({ browserUse: browserUseSettings({ ...browserUse, chromeHistoryApprovalMode: browserUse.chromeHistoryApprovalMode ?? "neverAsk" }) }));
  mocks.browserSettingsChanged.mockReset().mockReturnValue(() => {});
  mocks.confirm.mockImplementation(async (options?: { onConfirm?: () => Promise<string | void> | string | void }) => {
    const failure = await options?.onConfirm?.();
    return !(typeof failure === "string" && failure.trim());
  });
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => response(snapshot(init?.method === "POST" ? { approved_apps: [] } : {})));
  useAppStore.setState({ conversationId: "A", workingDirectory: "C:/project-A", isConnected: true, pendingConversationSwitchId: null,
    skillsMarketplaceOpen: false, skillsMarketplaceSelectedPluginId: null, resolvedTheme: "dark",
    runtimeCapabilities: { mcp_registry_version: 1 }, draft: "Keep the unsaved draft", attachments: [{ id: "kept-file", name: "notes.txt", type: "text/plain", size: 0, status: "ready" }],
    quotedMessage: { id: "kept-quote", role: "assistant", content: "Keep this quote" } });
});
afterEach(cleanup);

const snapshotForExtension = (revision: number, overrides: Partial<BrowserExtensionSettings["settings"]> = {}, accountId = "A") => ({
  status: "ready" as const,
  data: {
    revision, identity: { accountId, userId: "test-user" },
    settings: { ...browserUseSettings(), chromeHistoryApprovalMode: "alwaysAsk" as const,
      extension: { history: true, autoApproveHistory: true, autoApprove: true, tools: true }, ...overrides },
  },
});
const useExtension = () => {
  mocks.desktop = mocks.cloud = true;
  const api = mocks.extension;
  api.readBrowserExtensionSettings.mockResolvedValue(snapshotForExtension(1));
  let listener: (event: DesktopAccessInputEvent) => void;
  const off = vi.fn();
  api.onEvent.mockImplementation(cb => { listener = cb; return off; });
  return { ...api, off, notify: (event: DesktopAccessInputEvent) => act(() => listener(event)) };
};

it("retries a failed extension read, sends the account and revision, and never falls through to in-app permissions", async () => {
  const api = useExtension();
  api.readBrowserExtensionSettings.mockRejectedValueOnce(new Error("private account detail"));
  render(<Harness deepLinkSubpath="browser/chrome" />);
  await screen.findByText("无法加载浏览器扩展程序设置");
  expect(screen.queryByText(/private account detail/)).toBeNull();
  expect(screen.queryByRole("table")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试", exact: true }));
  const history = await screen.findByRole("button", { name: /^浏览器历史记录权限，当前：始终询问/ });
  expect(api.readBrowserExtensionSettings).toHaveBeenLastCalledWith({ language: "zh-CN", force: true });
  api.updateBrowserExtensionSettings.mockResolvedValue(snapshotForExtension(2, { chromeHistoryApprovalMode: "disabled" }));
  fireEvent.click(history);
  fireEvent.click(screen.getByRole("option", { name: "永不允许" }));
  await screen.findByRole("button", { name: /^浏览器历史记录权限，当前：永不允许/ });
  expect(api.updateBrowserExtensionSettings).toHaveBeenCalledWith({
    language: "zh-CN", identity: { accountId: "A", userId: "test-user" }, expectedRevision: 1,
    mutation: { operation: "preferences", chromeHistoryApprovalMode: "disabled" },
  });
  fireEvent.click(screen.getByTestId("computer-use-subpage-back"));
  expect(api.off).toHaveBeenCalledOnce();
  api.readBrowserExtensionSettings.mockResolvedValue(snapshotForExtension(2, { chromeHistoryApprovalMode: "disabled" }));
  fireEvent.click(await screen.findByTestId("computer-use-open-chrome"));
  expect(await screen.findByRole("button", { name: /^浏览器历史记录权限，当前：永不允许/ })).toBeTruthy();
  expect(mocks.getBrowserSettings).not.toHaveBeenCalled();
  expect(mocks.setBrowserSettings).not.toHaveBeenCalled();
});

it("reloads a conflict before allowing a second write against the new revision", async () => {
  const api = useExtension();
  const fresh = deferred<ReturnType<typeof snapshotForExtension>>();
  api.readBrowserExtensionSettings.mockResolvedValueOnce(snapshotForExtension(1)).mockReturnValueOnce(fresh.promise);
  api.updateBrowserExtensionSettings.mockResolvedValueOnce({ status: "error", httpStatus: 409 })
    .mockResolvedValueOnce(snapshotForExtension(5, { fullCdpAccessEnabled: true }));
  render(<Harness deepLinkSubpath="browser/chrome" />);
  const toggle = await screen.findByRole("switch", { name: "启用完整的 CDP 访问权限" });
  fireEvent.click(toggle);
  await screen.findByText(/浏览器设置已在其他位置更改/);
  expect(toggle).toHaveProperty("disabled", true);
  expect(api.readBrowserExtensionSettings).toHaveBeenLastCalledWith({ language: "zh-CN", force: true });
  await act(async () => fresh.resolve(snapshotForExtension(4)));
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(api.updateBrowserExtensionSettings.mock.calls.map(([value]) => value.expectedRevision)).toEqual([1, 4]);
  expect(screen.queryByText(/浏览器设置已在其他位置更改/)).toBeNull();
  expect(mocks.setBrowserSettings).not.toHaveBeenCalled();
});

it("discards an account's pending write, site list and open form on an identity event, even with equal revisions", async () => {
  const api = useExtension();
  const pending = deferred<ReturnType<typeof snapshotForExtension>>();
  const values = { ...browserUseSettings().defaults, origin: "block" as const };
  api.readBrowserExtensionSettings.mockResolvedValueOnce(snapshotForExtension(1, { sites: [{ origin: "first.test", values }] }))
    .mockResolvedValue(snapshotForExtension(1, { sites: [{ origin: "second.test", values }] }, "B"));
  api.updateBrowserExtensionSettings.mockReturnValueOnce(pending.promise);
  render(<Harness deepLinkSubpath="browser/chrome" />);
  await screen.findByText("first.test");
  fireEvent.click(screen.getByRole("button", { name: "移除 first.test 的自定义权限" }));
  fireEvent.click(screen.getByRole("button", { name: "移除", exact: true }));
  await waitFor(() => expect(api.updateBrowserExtensionSettings).toHaveBeenCalledOnce());
  api.notify({ type: "identity" });
  expect(screen.queryByText("first.test")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  await screen.findByText("second.test");
  await act(async () => pending.resolve(snapshotForExtension(2)));
  expect(screen.getByText("second.test")).toBeTruthy();
  act(() => useSettingsHostStore.getState().selectHost("remote-A"));
  await screen.findByText("此远程主机的 Browser Use 权限配置尚不可用。");
  expect(api.off).toHaveBeenCalledOnce();
  expect(screen.queryByText("second.test")).toBeNull();
  expect(mocks.getBrowserSettings).not.toHaveBeenCalled();
  expect(mocks.setBrowserSettings).not.toHaveBeenCalled();
});

it("locks managed extension controls and re-reads a sibling window's update without overwriting its policy", async () => {
  const api = useExtension();
  api.readBrowserExtensionSettings.mockResolvedValueOnce(snapshotForExtension(9, {
    fullCdpBlockedByPolicy: true, webMcpEnabled: false, managedByPolicy: true,
    extension: { history: false, autoApproveHistory: false, autoApprove: false, tools: false },
  }));
  render(<Harness deepLinkSubpath="browser/chrome" />);
  const add = await screen.findByRole("button", { name: "添加", exact: true });
  expect(add).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: /^浏览器历史记录权限/ })).toHaveProperty("disabled", true);
  expect(screen.getByRole("switch", { name: "启用完整的 CDP 访问权限" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("switch", { name: "默认使用网站工具" })).toHaveProperty("disabled", true);
  api.notify({ type: "browser-settings" });
  await waitFor(() => expect(add).toHaveProperty("disabled", false));
  expect(api.updateBrowserExtensionSettings).not.toHaveBeenCalled();
});

it("retires a hidden settings panel's extension dialog and resubscribes on return", async () => {
  const api = useExtension();
  const view = render(<Harness deepLinkSubpath="browser/chrome" />);
  fireEvent.click(await screen.findByRole("button", { name: "添加", exact: true }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  view.rerender(<Harness active={false} deepLinkSubpath="browser/chrome" />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.off).toHaveBeenCalledOnce();
  fireEvent.focus(window);
  expect(api.readBrowserExtensionSettings).toHaveBeenCalledOnce();
  view.rerender(<Harness deepLinkSubpath="browser/chrome" />);
  await screen.findByRole("button", { name: /^浏览器历史记录权限/ });
  expect(api.readBrowserExtensionSettings).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(["chrome", "browser/chrome", "google-chrome", "browser/google-chrome"])("canonical browser deep link %s uses the real Chrome Browser Use owner and preserves old Messages preferences", async (deepLinkSubpath) => {
  mocks.desktop = true;
  useAppStore.getState().setWorkbenchPreferences({ computerUseMessagesPolicy: {
    readDefault: "ask", sendDefault: "ask", rules: [
      { id: "chrome:existing.example", contact: "chrome:existing.example", read: "allow", send: "ask" },
      { id: "edge:other.example", contact: "edge:other.example", read: "never", send: "never" },
    ],
  } });
  const oldPolicy = useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy;
  render(<Harness deepLinkSubpath={deepLinkSubpath} />);
  expect(await screen.findByRole("heading", { name: "Google Chrome", exact: true })).toBeTruthy();
  const history = await screen.findByRole("button", { name: /^浏览器历史记录权限，当前：始终允许/ });
  expect(screen.queryByRole("table", { name: "网站权限" })).toBeNull();
  expect(screen.queryByRole("switch", { name: /CDP/ })).toBeNull();
  expect(mocks.settingsRequest.mock.calls).toContainEqual(["local", "read-plugins", { workspace_root: "C:/project-A" }]);
  expect(mocks.settingsRequest.mock.calls).toContainEqual(["local", "read-plugin-file", {
    plugin_id: "browser@minicode-bundled", path: "scripts/extension-ids.json", workspace_root: "C:/project-A",
  }]);
  expect(mocks.getBrowserSettings).toHaveBeenCalledWith("");
  expect(screen.queryByTestId("computer-use-rule-target-input")).toBeNull();
  expect(screen.queryByText("existing.example")).toBeNull();
  expect(screen.queryByRole("button", { name: "管理网站设置" })).toBeNull();
  fireEvent.click(history);
  fireEvent.click(screen.getByRole("option", { name: "禁用", exact: true }));
  await waitFor(() => expect(mocks.setBrowserSettings).toHaveBeenCalledWith({ browserUse: { operation: "preferences", chromeHistoryApprovalMode: "disabled" } }));
  expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy).toBe(oldPolicy);
  fireEvent.click(screen.getByTestId("computer-use-subpage-back"));
  fireEvent.click(await screen.findByTestId("computer-use-open-chrome"));
  expect(await screen.findByRole("heading", { name: "Google Chrome", exact: true })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ draft: "Keep the unsaved draft", attachments: [{ id: "kept-file" }] });
});

it.each(["edge", "brave", "opera", "vivaldi"])("canonical browser deep link browser/%s uses supported native detection without a fake rule owner", async (family) => {
  mocks.desktop = true;
  render(<Harness deepLinkSubpath={`browser/${family}`} />);
  expect(await screen.findByTestId(`computer-use-subpage-${family}`)).toBeTruthy();
  await screen.findByRole("button", { name: /^浏览器历史记录权限，当前：/ });
  expect(mocks.browserStatus).toHaveBeenCalledWith({ browserFamily: family });
  expect(screen.getByText("未安装", { exact: true })).toBeTruthy();
  expect(screen.queryByTestId("computer-use-rule-target-input")).toBeNull();
});

it("rejects a Messages deep link without an actual owner and preserves existing preferences", async () => {
  mocks.desktop = true;
  const oldPolicy = { readDefault: "ask" as const, sendDefault: "ask" as const, rules: [
    { id: "Alice", contact: "Alice", read: "allow" as const, send: "ask" as const },
    { id: "chrome:old.example", contact: "chrome:old.example", read: "never" as const, send: "never" as const },
  ] };
  useAppStore.getState().setWorkbenchPreferences({ computerUseMessagesPolicy: oldPolicy });
  const saved = useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy;
  render(<Harness deepLinkSubpath="browser/messages" />);
  expect(await screen.findByTestId("computer-use-open-chrome")).toBeTruthy();
  expect(screen.queryByTestId("computer-use-subpage-messages")).toBeNull();
  expect(screen.queryByTestId("computer-use-rule-target-input")).toBeNull();
  expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy).toBe(saved);
  expect(mocks.getBrowserSettings).not.toHaveBeenCalled();
  expect(mocks.setBrowserSettings).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
});

it.each(["safari", "not-a-browser"])("rejects unsupported browser/%s without creating a permission owner", async family => {
  mocks.desktop = true;
  const view = render(<Harness deepLinkSubpath={`browser/${family}`} />);
  expect(await screen.findByTestId("computer-use-open-chrome")).toBeTruthy();
  expect(screen.queryByTestId("computer-use-rule-target-input")).toBeNull();
  expect(mocks.getBrowserSettings).not.toHaveBeenCalled();
  view.rerender(<Harness deepLinkSubpath="browser/edge" />);
  expect(await screen.findByTestId("computer-use-subpage-edge")).toBeTruthy();
});

it("keeps the initial deep link while installed-plugin inventory loads, then redirects only when both plugin and extension are absent", async () => {
  mocks.desktop = true;
  const pending = deferred<{ plugins: [] }>();
  mocks.settingsRequest.mockImplementationOnce(() => pending.promise);
  mocks.browserStatus.mockResolvedValue({ installUrl: chromeStoreUrl, installedExtensionId: null });
  render(<Harness deepLinkSubpath="browser/chrome" />);
  expect(screen.getByTestId("computer-use-subpage-chrome")).toBeTruthy();
  expect(screen.queryByTestId("computer-use-desktop-default")).toBeNull();
  await act(async () => pending.resolve({ plugins: [] }));
  expect(await screen.findByTestId("computer-use-desktop-default")).toBeTruthy();
  expect(screen.queryByTestId("computer-use-subpage-chrome")).toBeNull();
});

it("opens the actual detected extension settings for removal and the declared store for reinstall", async () => {
  mocks.desktop = true;
  render(<Harness deepLinkSubpath="browser/chrome" />);
  const remove = await screen.findByRole("button", { name: "移除扩展", exact: true });
  expect(remove.className).toContain("btn-danger");
  await waitFor(() => expect(remove).toHaveProperty("disabled", false));
  fireEvent.click(remove);
  fireEvent.click(screen.getByRole("button", { name: "重新安装扩展" }));
  expect(mocks.openExtensionSettings).toHaveBeenCalledWith({ browserFamily: "chrome", extensionId: chromeId });
  expect(mocks.openUrl).toHaveBeenCalledWith({ browserFamily: "chrome", url: chromeStoreUrl });
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.fetch.mock.calls.every(([url]) => new URL(url).pathname === "/api/settings/computer-use")).toBe(true);
});

it("retries native detection and keeps extension removal disabled until a real id arrives", async () => {
  mocks.desktop = true;
  mocks.browserStatus.mockImplementation(async ({ browserFamily }) => ({ installUrl: chromeStoreUrl, installedExtensionId: null,
    ...browserFamily === "chrome" ? { detectionError: "permission-denied" } : {} }));
  render(<Harness deepLinkSubpath="browser/chrome" />);
  const retry = await screen.findByRole("button", { name: "重试", exact: true });
  expect(screen.getByRole("button", { name: "移除扩展", exact: true })).toHaveProperty("disabled", true);
  expect(screen.getByText(/文件与文件夹/)).toBeTruthy();
  mocks.browserStatus.mockResolvedValue({ installUrl: chromeStoreUrl, installedExtensionId: chromeId });
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByRole("button", { name: "移除扩展", exact: true })).toHaveProperty("disabled", false));
  expect(screen.queryByRole("button", { name: "重试", exact: true })).toBeNull();
});

it("uses installed local browser families and real statuses for primary rows and disclosure actions", async () => {
  mocks.desktop = true; mocks.platform = "win32";
  mocks.installedBrowsers.mockResolvedValue(["chrome", "edge", "brave"]);
  render(<Harness />);
  expect((await screen.findByTestId("computer-use-open-chrome")).textContent).toBe("管理");
  expect(screen.getByTestId("computer-use-open-edge").textContent).toBe("安装");
  expect(screen.getByText("浏览器扩展程序已安装").closest(".settings-computer-use-extension-status")?.querySelector(".settings-computer-use-extension-dot")?.getAttribute("data-installed")).toBe("true");
  expect(screen.getByText("浏览器扩展程序未安装").closest(".settings-computer-use-extension-status")?.querySelector(".settings-computer-use-extension-dot")?.getAttribute("data-installed")).toBe("false");
  fireEvent.click(screen.getByTestId("computer-use-open-edge"));
  expect(mocks.openUrl).toHaveBeenCalledWith({ browserFamily: "edge", url: chromeStoreUrl });
  expect(screen.queryByTestId("computer-use-open-brave")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "更多浏览器" }));
  expect(screen.getByTestId("computer-use-open-brave").textContent).toBe("安装");
  expect(screen.queryByText("Opera", { exact: true })).toBeNull();
  expect(screen.queryByText("Vivaldi", { exact: true })).toBeNull();
  expect(screen.queryByText("Safari", { exact: true })).toBeNull();
});

it("expands the whole More browsers row, keeps the native icon sizes and collapses from the label", async () => {
  mocks.desktop = true; mocks.platform = "darwin";
  mocks.installedBrowsers.mockResolvedValue(["chrome", "edge", "brave", "opera"]);
  render(<Harness />);
  const row = await screen.findByRole("button", { name: "更多浏览器" });
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(row.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 24 24");
  expect(row.querySelectorAll("img")).toHaveLength(3);
  expect(row.querySelector("button")).toBeNull();
  expect(screen.getByTestId("computer-use-open-chrome").classList.contains("settings-action-button")).toBe(true);
  fireEvent.click(screen.getByText("为更多浏览器设置扩展程序"));
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("computer-use-open-edge")).toBeTruthy();
  fireEvent.click(screen.getByText("更多浏览器"));
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByTestId("computer-use-open-edge")).toBeNull();
  expect(mocks.openUrl).not.toHaveBeenCalled();
});

it("reads selected remote-host plugin inventory without borrowing the local Browser Use owner", async () => {
  mocks.desktop = true;
  useSettingsHostStore.getState().selectHost("remote-A");
  render(<Harness deepLinkSubpath="browser/chrome" />);
  expect(await screen.findByText("此远程主机的 Browser Use 权限配置尚不可用。")).toBeTruthy();
  await waitFor(() => expect(mocks.settingsRequest).toHaveBeenCalledWith("remote-A", "read-plugin-file", {
    plugin_id: "browser@minicode-bundled", path: "scripts/extension-ids.json", workspace_root: "C:/project-A",
  }));
  expect(mocks.getBrowserSettings).not.toHaveBeenCalled();
  expect(mocks.installedBrowsers).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: /^浏览器历史记录权限/ })).toBeNull();
});

it("retires late local permission replies after the settings host changes", async () => {
  mocks.desktop = true;
  const pending = deferred<ReturnType<typeof embeddedBrowserSettings>>();
  mocks.getBrowserSettings.mockReturnValueOnce(pending.promise);
  render(<Harness deepLinkSubpath="browser/chrome" />);
  await waitFor(() => expect(mocks.getBrowserSettings).toHaveBeenCalledOnce());
  act(() => useSettingsHostStore.getState().selectHost("remote-A"));
  await screen.findByText("此远程主机的 Browser Use 权限配置尚不可用。");
  await act(async () => pending.resolve(embeddedBrowserSettings({ browserUse: browserUseSettings({ chromeHistoryApprovalMode: "disabled" }) })));
  expect(screen.queryByRole("button", { name: /^浏览器历史记录权限/ })).toBeNull();
  expect(mocks.setBrowserSettings).not.toHaveBeenCalled();
});

it("retires a late registry file when the selected workspace changes", async () => {
  mocks.desktop = true;
  mocks.installedBrowsers.mockResolvedValue(["chrome", "brave"]);
  const pending = deferred<{ content: string }>();
  mocks.settingsRequest.mockImplementation(async (_host, action, payload) => {
    if (action === "read-plugins") return { plugins: [{ id: "browser@minicode-bundled", name: "browser", path: "/actual/plugins/browser", enabled: true }] };
    if (payload.workspace_root === "C:/project-A") return pending.promise;
    return { content: JSON.stringify({ browserExtensions: [browserRegistry.browserExtensions[0]] }) };
  });
  render(<Harness />);
  await waitFor(() => expect(mocks.settingsRequest).toHaveBeenCalledWith("local", "read-plugin-file", expect.objectContaining({ workspace_root: "C:/project-A" })));
  act(() => useAppStore.setState({ workingDirectory: "C:/project-B" }));
  await screen.findByTestId("computer-use-open-chrome");
  await act(async () => pending.resolve({ content: JSON.stringify(browserRegistry) }));
  expect(screen.queryByRole("button", { name: "更多浏览器" })).toBeNull();
  expect(mocks.settingsRequest).toHaveBeenCalledWith("local", "read-plugin-file", expect.objectContaining({ workspace_root: "C:/project-B" }));
});

it("refreshes native status on focus only after five seconds", async () => {
  mocks.desktop = true;
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  render(<Harness />);
  await screen.findByTestId("computer-use-open-chrome");
  expect(mocks.browserStatus).toHaveBeenCalledTimes(5);
  clock.mockReturnValue(now + 4999);
  fireEvent.focus(window);
  expect(mocks.browserStatus).toHaveBeenCalledTimes(5);
  clock.mockReturnValue(now + 5000);
  fireEvent.focus(window);
  await waitFor(() => expect(mocks.browserStatus).toHaveBeenCalledTimes(10));
  clock.mockRestore();
});

it("reads actual approvals and confirms removal through the original authenticated owner and provider selection", async () => {
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  const [readUrl, readOptions] = mocks.fetch.mock.calls[0];
  expect(readUrl.origin).toBe("http://owner-backend.test");
  expect(Object.fromEntries(readUrl.searchParams)).toEqual({ session_id: "original-session", conversation_id: "A", workspace_root: "C:/project-A" });
  expect(readOptions.headers.Authorization).toBe("Bearer original-runtime");
  expect(readOptions.cache).toBe("no-store");
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "要从始终允许的应用中移除“Actual App A”吗？", confirmLabel: "移除", danger: true }));
  const [url, init] = mocks.fetch.mock.calls[1];
  expect(url.pathname).toBe("/api/settings/computer-use/app-approvals/remove");
  expect(JSON.parse(init.body)).toEqual({ session_id: "original-session", conversation_id: "A", workspace_root: "C:/project-A",
    provider_id: "minicode-win32", selection_id: "selected-native-A", app_id: "app-A" });
  await screen.findByText("暂无");
  expect(mocks.toast).toHaveBeenCalledWith("已移除允许的应用", "success");
  expect(useAppStore.getState()).toMatchObject({ draft: "Keep the unsaved draft", attachments: [{ id: "kept-file" }], quotedMessage: { id: "kept-quote" } });
  expect(screen.queryByRole("button", { name: /安装|管理|始终允许$/ })).toBeNull();
});

it("does not remove an app when confirmation is cancelled", async () => {
  mocks.confirm.mockResolvedValue(false);
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(screen.getByText("Actual App A")).toBeTruthy();
});

it("preserves the real list and actual failure when revoke is refused", async () => {
  let reportedError: string | void;
  mocks.confirm.mockImplementationOnce(async (options?: { onConfirm?: () => Promise<string | void> | string | void }) => {
    reportedError = await options?.onConfirm?.();
    return false;
  });
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => init?.method === "POST"
    ? new Response("Selected provider changed", { status: 409 }) : response(snapshot()));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  await waitFor(() => expect(reportedError).toBe("Selected provider changed"));
  expect(screen.getByText("Actual App A")).toBeTruthy();
  expect(screen.queryByText("暂无")).toBeNull();
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("does not turn a failed initial native store read into None yet", async () => {
  mocks.fetch.mockResolvedValue(new Response("Actual persistent store read failed", { status: 500 }));
  render(<Harness />);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Actual persistent store read failed");
  expect(screen.getByTestId("navigation").textContent).toBe("hidden");
  expect(screen.queryByText("暂无")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("keeps unavailable approval stores hidden while retaining the browser controls", async () => {
  mocks.desktop = true;
  mocks.fetch.mockResolvedValue(response(snapshot({ available: false, status: "unavailable" })));
  render(<Harness />);
  await screen.findByTestId("computer-use-open-chrome");
  expect(screen.queryByRole("region", { name: "始终允许的应用" })).toBeNull();
  expect(screen.queryByRole("button", { name: "移除 Actual App A" })).toBeNull();
});

it("does not present session grants or a configured policy as permanent approval controls", async () => {
  mocks.fetch.mockResolvedValue(response(snapshot({ provider_id: "installed-source", navigation_visible: false,
    capabilities: { persistent_approvals: false, revoke_app_approval: false, persist_modes: ["session"], sound_mode: false, locked_use: false }, approved_apps: null })));
  render(<Harness />);
  await waitFor(() => expect(screen.queryByText("正在加载允许的应用…")).toBeNull());
  expect(screen.getByTestId("navigation").textContent).toBe("hidden");
  expect(screen.queryByRole("heading", { name: "始终允许的应用" })).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("supports actual Home scope without inventing a conversation or host parameter", async () => {
  useAppStore.setState({ conversationId: null, workingDirectory: "" });
  mocks.fetch.mockResolvedValue(response(snapshot({ owner: { session_id: "original-session", conversation_id: null, workspace_root: null } })));
  render(<Harness />);
  await screen.findByRole("button", { name: "移除 Actual App A" });
  expect(Object.fromEntries(mocks.fetch.mock.calls[0][0].searchParams)).toEqual({ session_id: "original-session" });
});

it("keeps the selected Home project out of the session owner and retires its pending confirmation on a project change", async () => {
  useAppStore.setState({ conversationId: null, workingDirectory: "C:/project-A" });
  const confirmation = deferConfirm();
  mocks.fetch.mockResolvedValue(response(snapshot({ owner: { session_id: "original-session", conversation_id: null, workspace_root: null } })));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  expect(Object.fromEntries(mocks.fetch.mock.calls[0][0].searchParams)).toEqual({ session_id: "original-session" });
  act(() => useAppStore.setState({ workingDirectory: "C:/project-B" }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => confirmation.resolve(true));
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "C:/project-B", draft: "Keep the unsaved draft" });
});

it("matches the active thread’s execution directory when the editor points to a different project", async () => {
  const previous = useAppStore.getState().conversations;
  const owner = { session_id: "original-session", conversation_id: "A", workspace_root: "C:/worktrees/A" };
  try {
    useAppStore.setState({ conversations: [{ id: "A", title: "A", updatedAt: "2026-12-26",
      executionCwd: owner.workspace_root, worktreePath: "C:/worktrees/previous", workspaceRoot: "C:/project-A" }] });
    mocks.fetch.mockResolvedValue(response(snapshot({ owner })));
    render(<Harness />);
    await screen.findByRole("button", { name: "移除 Actual App A" });
    expect(Object.fromEntries(mocks.fetch.mock.calls[0][0].searchParams)).toEqual(owner);
  } finally {
    cleanup();
    useAppStore.setState({ conversations: previous });
  }
});

it("revalidates a successful prefetch on each visit, preserving the last list until the current receipt arrives", async () => {
  const updated = deferred<Response>();
  mocks.fetch.mockResolvedValueOnce(response(snapshot({ approved_apps: [] })))
    .mockResolvedValueOnce(response(snapshot()))
    .mockImplementationOnce(() => updated.promise);
  const view = render(<Harness visible={false} />);
  await screen.findByText("暂无");
  view.rerender(<Harness visible />);
  const remove = await screen.findByRole("button", { name: "移除 Actual App A" });
  expect(remove.querySelector('[data-source-icon="trash-light-16"]')).toBeTruthy();
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  view.rerender(<Harness visible={false} />);
  view.rerender(<Harness visible />);
  expect(screen.getByText("Actual App A")).toBeTruthy();
  expect(screen.queryByText("正在加载允许的应用…")).toBeNull();
  await act(async () => updated.resolve(response(snapshot({ approved_apps: [] }))));
  await screen.findByText("暂无");
  expect(screen.queryByText("Actual App A")).toBeNull();
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  for (const [url, options] of mocks.fetch.mock.calls) {
    expect(url.href).toBe(mocks.fetch.mock.calls[0][0].href);
    expect(options.method ?? "GET").toBe("GET");
  }
  expect(mocks.command).not.toHaveBeenCalled();
});

it("does not restart an approval mutation or read through it when switching tabs", async () => {
  const removing = deferred<Response>();
  mocks.fetch.mockResolvedValueOnce(response(snapshot())).mockImplementationOnce(() => removing.promise);
  const view = render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  view.rerender(<Harness visible={false} />);
  view.rerender(<Harness visible />);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(mocks.fetch.mock.calls[1][1].signal.aborted).toBe(false);
  await act(async () => removing.resolve(response(snapshot({ approved_apps: [] }))));
  await screen.findByText("暂无");
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
});

it("recovers a refused read on tab re-entry without changing the request owner", async () => {
  mocks.fetch.mockResolvedValueOnce(new Response("The settings conversation or workspace has changed", { status: 409 }));
  const view = render(<Harness />);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "设置对应的对话或工作区已更改。");
  expect(mocks.fetch).toHaveBeenCalledOnce();
  view.rerender(<Harness visible={false} />);
  view.rerender(<Harness visible />);
  await screen.findByRole("button", { name: "移除 Actual App A" });
  expect(mocks.fetch.mock.calls[1][0].href).toBe(mocks.fetch.mock.calls[0][0].href);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("ignores an earlier A read after A to B to A and aborts its original request", async () => {
  const first = deferred<Response>();
  mocks.fetch.mockImplementation(async () => response(snapshot({ approved_apps: [{ ...approved, app_id: "fresh-A", display_name: "Fresh App A" }] })))
    .mockImplementationOnce(() => first.promise);
  render(<Harness />);
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project-B" }));
  act(() => useAppStore.setState({ conversationId: "A", workingDirectory: "C:/project-A" }));
  expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(true);
  await screen.findByText("Fresh App A");
  await act(async () => first.resolve(response(snapshot())));
  expect(screen.queryByText("Actual App A")).toBeNull();
  expect(screen.getByText("Fresh App A")).toBeTruthy();
});

it("retires an original confirmation across A to B to A", async () => {
  const confirmation = deferConfirm();
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project-B" }));
  act(() => useAppStore.setState({ conversationId: "A", workingDirectory: "C:/project-A" }));
  await screen.findByRole("button", { name: "移除 Actual App A" });
  await act(async () => confirmation.resolve(true));
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

it("rejects an open confirmation after an actual provider re-selection is read", async () => {
  const confirmation = deferConfirm();
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  mocks.fetch.mockResolvedValue(response(snapshot({ provider_id: "installed-source", selection_id: "new-selection", approved_apps: [{ ...approved, app_id: "new-app", display_name: "New Provider App" }] })));
  act(() => window.dispatchEvent(new Event("focus")));
  await screen.findByText("New Provider App");
  await act(async () => confirmation.resolve(true));
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

it("does not project an original pending revoke receipt into the newly selected task", async () => {
  const removing = deferred<Response>();
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => init?.method === "POST" ? removing.promise : response(snapshot()));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Actual App A" }));
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
  mocks.fetch.mockResolvedValue(response(snapshot({ owner: { session_id: "original-session", conversation_id: "B", workspace_root: "C:/project-B" },
    selection_id: "selected-B", approved_apps: [{ ...approved, app_id: "app-B", display_name: "Actual App B" }] })));
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project-B", draft: "B unsaved" }));
  await screen.findByText("Actual App B");
  await act(async () => removing.resolve(response(snapshot({ approved_apps: [] }))));
  expect(screen.getByText("Actual App B")).toBeTruthy();
  expect(screen.queryByText("暂无")).toBeNull();
  expect(mocks.toast).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("B unsaved");
});

it("lets the real revoke receipt override an older focus read without resurrecting its list", async () => {
  const reading = deferred<Response>();
  const confirmation = deferConfirm();
  mocks.fetch.mockResolvedValueOnce(response(snapshot())).mockImplementationOnce(() => reading.promise)
    .mockImplementation(async () => response(snapshot({ approved_apps: [] })));
  render(<Harness />);
  const remove = await screen.findByRole("button", { name: "移除 Actual App A" });
  fireEvent.click(remove);
  act(() => window.dispatchEvent(new Event("focus")));
  await act(async () => confirmation.resolve(true));
  await screen.findByText("暂无");
  await act(async () => reading.resolve(response(snapshot())));
  expect(screen.queryByText("Actual App A")).toBeNull();
});

it("remounts the real settings effect under StrictMode without reusing an aborted lifetime", async () => {
  render(<StrictMode><Harness /></StrictMode>);
  await screen.findByRole("button", { name: "移除 Actual App A" });
  expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(mocks.fetch.mock.calls.at(-1)![1].signal.aborted).toBe(false);
});

it("installs only the returned Any App control through its original owner and consumes the real enabled receipt", async () => {
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => response(snapshot({ controls: [anyApp(init?.method === "POST"
    ? { installed: true, enabled: true, can_install: false, can_toggle: true } : {})] })));
  render(<Harness />);
  const enable = await screen.findByRole("button", { name: "启用 Computer Use" });
  expect(enable.textContent).toBe("启用");
  expect(enable.getAttribute("title")).toBe("启用 Computer Use");
  fireEvent.click(enable);
  const toggle = await screen.findByRole("switch", { name: "切换 Computer Use" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  const [url, init, options] = mocks.fetch.mock.calls[1];
  expect(url.pathname).toBe("/api/settings/computer-use/controls/plugin");
  expect(options).toEqual({ timeoutMs: 300_000 });
  expect(JSON.parse(init.body)).toEqual({ session_id: "original-session", conversation_id: "A", workspace_root: "C:/project-A",
    provider_id: "minicode-win32", selection_id: "selected-native-A", control_id: "any-app", action: "install" });
  expect(mocks.command.mock.calls.map(([command]) => command.type)).toEqual(["skills.list", "mcp.list", "runtime.capabilities.inspect"]);
  expect(screen.queryByRole("button", { name: "管理" })).toBeNull();
  expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
  expect(useAppStore.getState().draft).toBe("Keep the unsaved draft");
});

it("does not project a requested plugin toggle before its actual mutation result", async () => {
  const changing = deferred<Response>();
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => init?.method === "POST" ? changing.promise
    : response(snapshot({ controls: [anyApp({ installed: true, enabled: true, can_toggle: true })] })));
  render(<Harness />);
  const toggle = await screen.findByRole("switch", { name: "切换 Computer Use" });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect((toggle as HTMLButtonElement).disabled).toBe(true);
  const [, init] = mocks.fetch.mock.calls[1];
  expect(JSON.parse(init.body)).toMatchObject({ control_id: "any-app", action: "set_enabled", enabled: false });
  await act(async () => changing.resolve(response(snapshot({ controls: [anyApp({ installed: true, enabled: false, can_toggle: true })] }))));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
});

it("keeps Enable text with the existing loading spinner while the actual package operation is pending", async () => {
  const installing = deferred<Response>();
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => init?.method === "POST" ? installing.promise
    : response(snapshot({ controls: [anyApp()] })));
  render(<Harness />);
  const install = await screen.findByRole("button", { name: "启用 Computer Use" });
  fireEvent.click(install);
  expect(install.textContent).toBe("启用");
  expect(install.getAttribute("aria-busy")).toBe("true");
  expect((install as HTMLButtonElement).disabled).toBe(true);
  expect(install.querySelector("svg.animate-spin[aria-hidden='true']")).not.toBeNull();
  expect(screen.queryByText("安装中…")).toBeNull();
  expect(screen.queryByText("启用中…")).toBeNull();
  await act(async () => installing.resolve(response(snapshot({ controls: [anyApp({ installed: true, enabled: true, can_toggle: true })] }))));
  expect(screen.getByRole("switch", { name: "切换 Computer Use" }).getAttribute("aria-checked")).toBe("true");
});

it("uses real plugin asset URLs for the dark variant and preserves the declared light URL on theme change", async () => {
  mocks.fetch.mockResolvedValue(response(snapshot({ controls: [anyApp({ installed: true, can_toggle: true,
    plugin_path: "C:/真实插件/computer-use", icon_variant: "logo", icon_variants: ["logo", "logo-dark"],
    icon_url: "https://vendor.example/declared-light.png" })] })));
  render(<Harness />);
  const details = await screen.findByRole("button", { name: "查看插件详情 Computer Use" });
  const dark = new URL(details.querySelector("img")!.getAttribute("src")!);
  expect(dark.origin).toBe(window.location.origin);
  expect(dark.pathname).toBe("/api/plugins/asset");
  expect(dark.searchParams.get("plugin_path")).toBe("C:/真实插件/computer-use");
  expect(dark.searchParams.get("variant")).toBe("logo-dark");
  act(() => useAppStore.setState({ resolvedTheme: "light" }));
  expect(details.querySelector("img")!.getAttribute("src")).toBe("https://vendor.example/declared-light.png");
  expect(mocks.fetch).toHaveBeenCalledOnce();
});

it("uses the actual path and composer variant helper when no URL is declared and leaves catalog placeholders generic", async () => {
  mocks.fetch.mockResolvedValue(response(snapshot({ controls: [anyApp({ installed: true, plugin_path: "C:/plugins/actual-app",
    icon_variant: "composer", icon_variants: ["composer"], icon_url: null })] })));
  render(<Harness />);
  const details = await screen.findByRole("button", { name: "查看插件详情 Computer Use" });
  const icon = new URL(details.querySelector("img")!.getAttribute("src")!);
  expect(icon.pathname).toBe("/api/plugins/asset");
  expect(icon.searchParams.get("plugin_path")).toBe("C:/plugins/actual-app");
  expect(icon.searchParams.get("variant")).toBe("composer");
  mocks.fetch.mockResolvedValue(response(snapshot({ controls: [anyApp()] })));
  act(() => window.dispatchEvent(new Event("focus")));
  await screen.findByRole("button", { name: "启用 Computer Use" });
  expect(details.querySelector("img")).toBeNull();
  expect(details.querySelector("[data-brand='generic']")).not.toBeNull();
});

it("opens the existing marketplace details for the actual canonical plugin without activating it", async () => {
  mocks.fetch.mockResolvedValue(response(snapshot({ controls: [anyApp()] })));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 Computer Use" }));
  expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins",
    skillsMarketplaceReturnTarget: "settings", skillsMarketplaceSelectedPluginId: "computer-use@openai-bundled",
    draft: "Keep the unsaved draft", attachments: [{ id: "kept-file" }] });
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(mocks.command).not.toHaveBeenCalled();
});

it("preserves the original control and true error when plugin mutation is refused", async () => {
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => init?.method === "POST"
    ? new Response("Original plugin inventory changed", { status: 409 }) : response(snapshot({ controls: [anyApp()] })));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "启用 Computer Use" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Original plugin inventory changed");
  expect(screen.getByRole("button", { name: "启用 Computer Use" })).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(mocks.command).not.toHaveBeenCalled();
});

it("keeps the saved plugin state and actual runtime failure distinct from successful activation", async () => {
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => response(snapshot({
    controls: [anyApp({ installed: true, enabled: init?.method === "POST", can_toggle: true })],
    ...(init?.method === "POST" ? { runtime_refresh: { ok: false, errors: ["Actual CUA runtime failed to load"] } } : {}),
  })));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("switch", { name: "切换 Computer Use" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Actual CUA runtime failed to load");
  expect(screen.getByRole("switch", { name: "切换 Computer Use" }).getAttribute("aria-checked")).toBe("true");
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("does not send late plugin results or refresh commands into a newly selected task", async () => {
  const changing = deferred<Response>();
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => init?.method === "POST" ? changing.promise
    : response(snapshot({ controls: [anyApp()] })));
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "启用 Computer Use" }));
  mocks.fetch.mockResolvedValue(response(snapshot({ owner: { session_id: "original-session", conversation_id: "B", workspace_root: "C:/project-B" }, controls: [] })));
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project-B", draft: "B unsaved" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "启用 Computer Use" })).toBeNull());
  await act(async () => changing.resolve(response(snapshot({ controls: [anyApp({ installed: true, enabled: true })] }))));
  expect(screen.queryByRole("switch")).toBeNull();
  expect(mocks.command).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("B unsaved");
});

it("FE-COMPUTER-USE-UNINSTALLED-CATALOG-ICON-LOST: renders declared catalog icon in light and dark themes before install", async () => {
  mocks.fetch.mockResolvedValue(response(snapshot({
    available: false,
    status: "not_configured",
    controls: [anyApp({
      installed: false,
      enabled: false,
      can_install: true,
      can_toggle: false,
      plugin_path: "C:/bundled/computer-use",
      icon_variant: "logo",
      icon_variants: ["logo", "logo-dark"],
      icon_url: null,
    })],
  })));
  render(<Harness />);
  const details = await screen.findByRole("button", { name: "查看插件详情 Computer Use" });
  expect(screen.getByRole("button", { name: "启用 Computer Use" })).toBeTruthy();
  const darkUrl = new URL(details.querySelector("img")!.getAttribute("src")!);
  expect(darkUrl.pathname).toBe("/api/plugins/asset");
  expect(darkUrl.searchParams.get("plugin_path")).toBe("C:/bundled/computer-use");
  expect(darkUrl.searchParams.get("variant")).toBe("logo-dark");

  act(() => useAppStore.setState({ resolvedTheme: "light" }));
  const lightUrl = new URL(details.querySelector("img")!.getAttribute("src")!);
  expect(lightUrl.pathname).toBe("/api/plugins/asset");
  expect(lightUrl.searchParams.get("plugin_path")).toBe("C:/bundled/computer-use");
  expect(lightUrl.searchParams.get("variant")).toBe("logo");
});

it("W6FE2-07: mcp_registry_version updates do not flash-blank or abort in-flight mutations, and openPluginDetails preserves an open marketplace", async () => {
  const removing = deferred<Response>();
  mocks.fetch.mockImplementation(async (_url: URL, init?: RequestInit) => init?.method === "POST"
    ? removing.promise
    : response(snapshot({ controls: [anyApp({ installed: true, enabled: true, can_toggle: true })] })));

  render(<Harness />);
  const removeBtn = await screen.findByRole("button", { name: "移除 Actual App A" });
  fireEvent.click(removeBtn);
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));

  // Incrementing mcp_registry_version mid-mutation must NOT blank the view or abort the in-flight POST
  act(() => {
    useAppStore.setState({
      runtimeCapabilities: { ...(useAppStore.getState().runtimeCapabilities ?? {}), mcp_registry_version: 99 } as never,
    });
  });
  expect(screen.getByText("Actual App A")).toBeTruthy();
  const postCall = mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(postCall[1].signal.aborted).toBe(false);

  await act(async () => removing.resolve(response(snapshot({ approved_apps: [], controls: [anyApp({ installed: true, enabled: true, can_toggle: true })] }))));
  expect(screen.queryByText("Actual App A")).toBeNull();

  // Clicking plugin details while marketplace is already open must NOT close it
  act(() => {
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills" });
  });
  fireEvent.click(screen.getByRole("button", { name: "查看插件详情 Computer Use" }));
  expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
  expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
  expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBe("computer-use@openai-bundled");
});

it("W8FE1-12: does not offer sound, lock screen, Office or Messages controls without an actual runtime owner", async () => {
  mocks.fetch.mockResolvedValue(response(snapshot({
    available: true,
    capabilities: { persistent_approvals: true, revoke_app_approval: true, persist_modes: ["session", "always"], sound_mode: false, locked_use: false },
    controls: [anyApp({ installed: true, enabled: true, can_toggle: true })],
  })));
  const beforePreferences = useAppStore.getState().workbenchPreferences;
  render(<Harness />);
  await screen.findByRole("switch", { name: "切换 Computer Use" });
  // The actual backend protocol exposes sound_mode:false and locked_use:false.
  // Office/Messages entries require their real installed plugin owners in SmCW.
  expect(screen.queryByTestId("computer-use-click-sound")).toBeNull();
  expect(screen.queryByTestId("computer-use-locked-background")).toBeNull();
  expect(screen.queryByTestId("computer-use-office-excel")).toBeNull();
  expect(screen.queryByTestId("computer-use-office-word")).toBeNull();
  expect(screen.queryByTestId("computer-use-open-messages")).toBeNull();
  expect(useAppStore.getState().workbenchPreferences).toBe(beforePreferences);
  expect(mocks.command).not.toHaveBeenCalled();
});

it("does not invent an enabled Any App card or activate a guessed plugin when the desktop snapshot has no control", async () => {
  mocks.desktop = true;
  mocks.fetch.mockResolvedValue(response(snapshot({ status: "disabled", available: false,
    reason: "The selected Computer Use provider is disabled",
    capabilities: { persistent_approvals: false, revoke_app_approval: false, persist_modes: [], sound_mode: false, locked_use: false },
    approved_apps: null, controls: [],
  })));
  render(<Harness />);
  await screen.findByTestId("computer-use-open-chrome");
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText("任意应用")).toBeNull();
  expect(screen.queryByText("The selected Computer Use provider is disabled")).toBeNull();
  expect(screen.queryByRole("region", { name: "始终允许的应用" })).toBeNull();
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(mocks.command).not.toHaveBeenCalled();
});

it("omits the browser extension status dot while loading or when native detection fails (XNz6.y)", async () => {
  mocks.desktop = true;
  const gate = deferred<{ installUrl: string; installedExtensionId: null; detectionError: string }>();
  mocks.browserStatus.mockImplementation(async ({ browserFamily }: { browserFamily: string }) =>
    browserFamily === "chrome" ? gate.promise : { installUrl: chromeStoreUrl, installedExtensionId: null });
  render(<Harness />);
  const loadingText = await screen.findByText("使用浏览器扩展程序获得更多控制能力");
  expect(loadingText.closest(".settings-computer-use-extension-status")).toBeNull();
  await act(async () => gate.resolve({ installUrl: chromeStoreUrl, installedExtensionId: null, detectionError: "permission-denied" }));
  const errText = await screen.findByText("无法检查浏览器扩展程序");
  expect(errText.closest(".settings-computer-use-extension-status")).toBeNull();
  expect(screen.getByTestId("computer-use-open-chrome").textContent).toBe("管理");
});
