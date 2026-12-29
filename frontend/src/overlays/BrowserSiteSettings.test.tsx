/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserSiteCategory, BrowserSiteDecision, BrowserSitePolicy } from "../desktop/runtime";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { BrowserPersonalDataSettings } from "./BrowserPersonalDataSettings";

const { state, api } = vi.hoisted(() => {
  const state = { policy: null as BrowserSitePolicy | null };
  const api = {
    getSitePolicy: vi.fn(async () => structuredClone(state.policy!)), onSettingsChanged: vi.fn(() => () => {}),
    setSitePolicy: vi.fn(async ({ origin, category, setting }: { origin?: string; category: BrowserSiteCategory; setting: BrowserSiteDecision | "default" }) => {
      const policy = state.policy!;
      if (origin) {
        let site = policy.sites.find(item => item.origin === origin);
        if (!site) { site = { origin, settings: {} }; policy.sites.push(site); }
        if (setting === "default") delete site.settings[category]; else site.settings[category] = setting;
      } else policy.defaults[category] = setting as BrowserSiteDecision;
      return structuredClone(policy);
    }),
    removeSitePermissions: vi.fn(async ({ origin }: { origin: string }) => { state.policy!.sites = state.policy!.sites.filter(item => item.origin !== origin); }),
    removeSiteDevice: vi.fn(async ({ id }: { id: string }) => { state.policy!.devices = state.policy!.devices.filter(item => item.id !== id); return structuredClone(state.policy!); }),
  };
  return { state, api };
});
vi.mock("../desktop/runtime", () => ({ desktop: () => ({ preferences: sidebarWidthHost, embeddedBrowser: api }) }));
beforeEach(() => {
  vi.clearAllMocks();
  state.policy = { categories: [
    { id: "camera", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"] },
    { id: "microphone", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"] },
    { id: "notifications", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"] },
    { id: "usb", allowedSettings: ["ask", "block"], defaultSettings: ["ask", "block"] },
  ], defaults: { camera: "ask", microphone: "ask", geolocation: "ask", notifications: "ask", "clipboard-read": "ask", mediaKeySystem: "allow", sound: "allow", images: "allow", javascript: "allow", usb: "ask" },
    sites: [{ origin: "https://example.test", settings: { camera: "allow", microphone: "block", notifications: "allow" } }], devices: [] };
});
afterEach(cleanup);
const show = () => render(<BrowserPersonalDataSettings section="sites" active breadcrumb={current => <nav>{current}</nav>} />);

it("opens category defaults and real per-site details while keeping camera and microphone independent", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "摄像头 询问", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "摄像头，当前：询问", exact: true }));
  const defaults = within(await screen.findByRole("listbox", { name: "摄像头", exact: true }));
  expect(defaults.queryByRole("option", { name: "允许", exact: true })).toBeNull();
  fireEvent.click(defaults.getByRole("option", { name: "阻止", exact: true }));
  await waitFor(() => expect(api.setSitePolicy).toHaveBeenCalledWith({ category: "camera", setting: "block" }));
  await waitFor(() => expect(screen.queryByRole("listbox", { name: "摄像头", exact: true })).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "https://example.test 允许", exact: true }));
  expect(screen.getByRole("button", { name: "摄像头，当前：允许", exact: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "麦克风，当前：阻止", exact: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "摄像头，当前：允许", exact: true }));
  const exceptions = within(await screen.findByRole("listbox", { name: "摄像头", exact: true }));
  fireEvent.click(exceptions.getByRole("option", { name: "阻止", exact: true }));
  await waitFor(() => expect(api.setSitePolicy).toHaveBeenCalledWith({ origin: "https://example.test", category: "camera", setting: "block" }));
  await screen.findByRole("button", { name: "摄像头，当前：阻止", exact: true });
  expect(api.setSitePolicy.mock.calls.some(([request]) => request.category === "microphone")).toBe(false);
});

it("reset returns all site fields to the real default while preserving the open detail", async () => {
  show(); fireEvent.click(await screen.findByRole("button", { name: "https://example.test", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "重置权限", exact: true }));
  await waitFor(() => expect(api.removeSitePermissions).toHaveBeenCalledWith({ origin: "https://example.test" }));
  fireEvent.click(await screen.findByRole("button", { name: "通知，当前：默认设置：询问", exact: true }));
  const notification = within(await screen.findByRole("listbox", { name: "通知", exact: true }));
  const selectedDefault = notification.getByRole("option", { name: "默认设置：询问", exact: true });
  expect(selectedDefault.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(selectedDefault, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("listbox", { name: "通知", exact: true })).toBeNull());
  expect(api.setSitePolicy).not.toHaveBeenCalled();
  expect(screen.getByRole("heading", { name: "https://example.test", exact: true })).toBeTruthy();
});

it("an unsupported category or rejected refresh never displays a local grant, and retry reads the authoritative policy", async () => {
  const key = "minicode.browser.extendedSitePolicy.v1";
  const legacy = JSON.stringify({ sites: { "https://example.test": { localNetwork: "allow" } } });
  localStorage.setItem(key, legacy);
  try {
    state.policy = fullPolicy();
    state.policy.categories = state.policy.categories.filter(item => item.id !== "localNetwork");
    let notify!: () => void;
    api.onSettingsChanged.mockImplementationOnce((callback: () => void) => { notify = callback; return () => {}; });
    render(<BrowserPersonalDataSettings section="sites" active sitePage={{ category: "localNetwork", origin: "" }}
      breadcrumb={current => <nav>{current}</nav>} />);
    expect((await screen.findByRole("alert")).textContent).toContain("无法加载浏览器设置");
    expect(screen.queryByRole("textbox", { name: "添加网站" })).toBeNull();
    state.policy = fullPolicy();
    state.policy.sites[0].settings.localNetwork = "block";
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("button", { name: "https://example.test 阻止" });
    api.getSitePolicy.mockRejectedValueOnce(new Error("read failed"));
    await act(async () => notify());
    expect((await screen.findByRole("alert")).textContent).toContain("read failed");
    expect(screen.queryByRole("textbox", { name: "添加网站" })).toBeNull();
    expect(screen.queryByRole("button", { name: /example\.test/ })).toBeNull();
    state.policy.sites = [];
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("尚未保存网站权限");
    expect(api.setSitePolicy).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(legacy);
  } finally { localStorage.removeItem(key); }
});

it("a failed reset preserves the native grant and allows an explicit retry", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "https://example.test" }));
  api.removeSitePermissions.mockRejectedValueOnce(new Error("reset denied"));
  const reset = screen.getByRole("button", { name: "重置权限" });
  fireEvent.click(reset);
  expect((await screen.findByRole("alert")).textContent).toContain("reset denied");
  expect(screen.getByRole("button", { name: "摄像头，当前：允许" })).toBeTruthy();
  fireEvent.click(reset);
  await screen.findByRole("button", { name: "摄像头，当前：默认设置：询问" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.removeSitePermissions).toHaveBeenCalledTimes(2);
});

it("a successful reset with a failed follow-up read hides stale settings until retry", async () => {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "https://example.test" }));
  api.getSitePolicy.mockRejectedValueOnce(new Error("reload interrupted"));
  fireEvent.click(screen.getByRole("button", { name: "重置权限" }));
  expect((await screen.findByRole("alert")).textContent).toContain("reload interrupted");
  expect(screen.queryByRole("button", { name: "摄像头，当前：允许" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByRole("button", { name: "摄像头，当前：默认设置：询问" });
  expect(api.removeSitePermissions).toHaveBeenCalledTimes(1);
});

it("a late write cannot replace a newer native notification or clear a different draft", async () => {
  let notify!: () => void;
  let finish!: (policy: BrowserSitePolicy) => void;
  api.onSettingsChanged.mockImplementationOnce((callback: () => void) => { notify = callback; return () => {}; });
  api.setSitePolicy.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  show();
  fireEvent.click(await screen.findByRole("button", { name: "摄像头 询问" }));
  const input = screen.getByRole("textbox", { name: "添加网站" });
  fireEvent.change(input, { target: { value: "https://first.test" } });
  fireEvent.submit(input.closest("form")!);
  fireEvent.submit(input.closest("form")!);
  expect(api.setSitePolicy).toHaveBeenCalledTimes(1);
  fireEvent.change(input, { target: { value: "https://second.test" } });
  const outdated = structuredClone(state.policy!);
  state.policy!.sites[0].settings.camera = "block";
  await act(async () => notify());
  await screen.findByRole("button", { name: "https://example.test 阻止" });
  await act(async () => finish(outdated));
  expect(input).toHaveProperty("value", "https://second.test");
  expect(screen.getByRole("button", { name: "https://example.test 阻止" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "https://example.test 允许" })).toBeNull();
});

it("device management exposes only paired metadata and revokes the selected native grant", async () => {
  state.policy!.devices = [{ id: "actual-device", origin: "https://example.test", name: "Fixture device" }];
  show(); fireEvent.click(await screen.findByRole("button", { name: "USB 设备 询问", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "移除设备授权 Fixture device", exact: true }));
  await waitFor(() => expect(api.removeSiteDevice).toHaveBeenCalledWith({ id: "actual-device" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "移除设备授权 Fixture device", exact: true })).toBeNull());
  expect(screen.queryByText("侵入式广告")).toBeNull();
});

const fullPolicy = (guestMode = false): BrowserSitePolicy => ({
  categories: [
    { id: "camera", group: "permissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "microphone", group: "permissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "geolocation", group: "permissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "notifications", group: "permissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "clipboard-read", group: "permissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "localNetwork", group: "permissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "loopbackNetwork", group: "additionalPermissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "cookies", group: "content", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "ads", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["block", "allow"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "backgroundSync", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "embeddedContent", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "handlers", group: "additionalContent", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "automaticDownloads", group: "additionalPermissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "usb", group: "additionalPermissions", allowedSettings: ["ask", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "javascript", group: "content", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "images", group: "content", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "popups", group: "content", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "sound", group: "content", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
    { id: "pdfDocuments", group: "additionalContent", allowedSettings: ["open-in-browser", "download"], defaultSettings: ["open-in-browser", "download"], supportsDefaultChoice: true, supportsSiteExceptions: false, prefKey: "plugins.always_open_pdf_externally" },
    { id: "insecureContent", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["block"], supportsDefaultChoice: false, supportsSiteExceptions: true },
    { id: "mediaKeySystem", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  ],
  defaults: {
    camera: "ask", microphone: "ask", geolocation: "ask", notifications: "ask", "clipboard-read": "ask",
    localNetwork: "ask", loopbackNetwork: "ask", cookies: "block", ads: "block", backgroundSync: "allow", embeddedContent: "allow", handlers: "ask",
    automaticDownloads: "ask", usb: "ask", javascript: "allow", images: "allow", popups: "block", sound: "allow",
    pdfDocuments: "open-in-browser", insecureContent: "block", mediaKeySystem: "allow",
  },
  alwaysOpenPdfExternally: false,
  guestMode,
  sites: [{ origin: "https://example.test", settings: { camera: "allow" } }],
  devices: [],
});

const showWithBreadcrumb = () => render(<BrowserPersonalDataSettings section="sites" active breadcrumb={(current, navigation) => <nav>
  <button type="button" disabled={!navigation?.onBack} onClick={navigation?.onBack}>返回</button>
  <button type="button" disabled={!navigation?.onForward} onClick={navigation?.onForward}>前进</button>
  {navigation?.ancestor && <button type="button" onClick={navigation.ancestor.onClick}>{navigation.ancestor.label}</button>}
  <span aria-current="page">{current}</span>
</nav>} />);

it("rewinds from a site to its category, jumps to the overview and discards stale forward entries on a new branch", async () => {
  showWithBreadcrumb();
  const nav = within(screen.getByRole("navigation"));
  const forward = nav.getByRole("button", { name: "前进" });
  const back = nav.getByRole("button", { name: "返回" });
  fireEvent.click(await screen.findByRole("button", { name: "摄像头 询问" }));
  fireEvent.click(screen.getByRole("button", { name: "https://example.test 允许" }));
  expect(nav.getByText("https://example.test")).toBeTruthy();
  expect(nav.queryByText("摄像头")).toBeNull();
  fireEvent.click(back);
  expect(nav.getByText("摄像头")).toBeTruthy();
  fireEvent.click(forward);
  fireEvent.click(nav.getByRole("button", { name: "网站设置" }));
  fireEvent.click(screen.getByRole("button", { name: "摄像头 询问" }));
  expect(forward).toHaveProperty("disabled", false);
  fireEvent.click(forward);
  expect(nav.getByText("https://example.test")).toBeTruthy();
  fireEvent.click(nav.getByRole("button", { name: "网站设置" }));
  fireEvent.click(forward);
  expect(nav.getByText("摄像头")).toBeTruthy();
  fireEvent(window, new CustomEvent("settings:browser-subpage-back"));
  fireEvent.click(screen.getByRole("button", { name: "麦克风 询问" }));
  expect(nav.getByText("麦克风")).toBeTruthy();
  expect(forward).toHaveProperty("disabled", true);
  expect(api.setSitePolicy).not.toHaveBeenCalled();
});

it("renders four Codex groups with collapsible additional sections and non-uniform popups, automaticDownloads, pdfDocuments, and insecureContent subpages", async () => {
  state.policy = fullPolicy(false);
  showWithBreadcrumb();

  expect(await screen.findByRole("button", { name: "弹出式窗口和重定向 阻止", exact: true })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "自动下载 询问", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "PDF 文档 在浏览器中打开 PDF", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "不安全内容 默认阻止", exact: true })).toBeNull();

  // Additional permissions accordion -> automaticDownloads
  fireEvent.click(screen.getByRole("button", { name: "其他权限", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "自动下载 询问", exact: true }));
  expect(screen.getByText("控制网站是否可以自动下载多个文件。")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "添加网站", exact: true }), { target: { value: "https://downloads.test" } });
  fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
  await waitFor(() => expect(api.setSitePolicy).toHaveBeenCalledWith({ origin: "https://downloads.test", category: "automaticDownloads", setting: "allow" }));

  // Return to overview -> open additional content -> pdfDocuments (global only, no site exception UI)
  fireEvent.click(screen.getByRole("button", { name: "网站设置", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "其他内容设置", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "PDF 文档 在浏览器中打开 PDF", exact: true }));
  expect(screen.queryByRole("textbox", { name: "添加网站", exact: true })).toBeNull();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.queryByText("已保存的网站权限")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "PDF 文档，当前：在浏览器中打开 PDF", exact: true }));
  fireEvent.click(within(await screen.findByRole("listbox", { name: "PDF 文档", exact: true })).getByRole("option", { name: "下载 PDF", exact: true }));
  await waitFor(() => expect(api.setSitePolicy).toHaveBeenCalledWith({ category: "pdfDocuments", setting: "download" }));

  // insecureContent subpage: no global allow/block select, only explanatory text + site exceptions
  fireEvent.click(screen.getByRole("button", { name: "网站设置", exact: true }));
  expect(screen.getByRole("button", { name: "其他内容设置", exact: true }).getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "不安全内容 默认阻止", exact: true }));
  expect(screen.queryByRole("button", { name: /^不安全内容，当前：/ })).toBeNull();
  expect(screen.getByText("默认阻止（HTTPS 页面不加载不安全的 HTTP 内容）")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "添加网站", exact: true }), { target: { value: "https://mixed.test" } });
  fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
  await waitFor(() => expect(api.setSitePolicy).toHaveBeenCalledWith({ origin: "https://mixed.test", category: "insecureContent", setting: "allow" }));

  // Single-site detail excludes pdfDocuments
  fireEvent.click(screen.getByRole("button", { name: "网站设置", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "https://example.test", exact: true }));
  expect(screen.queryByText("PDF 文档")).toBeNull();
  expect(screen.getByRole("button", { name: /^弹出式窗口和重定向，当前：/ })).toBeTruthy();
});

it("disables pdfDocuments preference changes in guest mode", async () => {
  state.policy = fullPolicy(true);
  showWithBreadcrumb();
  fireEvent.click(await screen.findByRole("button", { name: "其他内容设置", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "PDF 文档 在浏览器中打开 PDF", exact: true }));
  expect(screen.getByText("访客模式下无法更改 PDF 打开偏好。")).toBeTruthy();
  const trigger = screen.getByRole("button", { name: "PDF 文档，当前：在浏览器中打开 PDF", exact: true }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
});

it("W5FE2-06 & W11SET-06: exposes all 7 extended Codex site categories, clears recovered read errors, submits via Enter, distinguishes search empty copy, and omits empty USB card", async () => {
  localStorage.clear();
  state.policy = fullPolicy(false);
  let settingsListener: (() => void) | null = null;
  api.onSettingsChanged.mockImplementationOnce((cb: () => void) => { settingsListener = cb; return () => {}; });
  api.getSitePolicy.mockRejectedValueOnce(new Error("Transient IPC read error"));

  showWithBreadcrumb();
  expect((await screen.findByRole("alert")).textContent).toContain("Transient IPC read error");

  // Recovery read clears stale alert banner
  settingsListener?.();
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());

  // Permissions + content + collapsible sections include all 7 new Codex categories
  expect(screen.getByRole("button", { name: "本地网络 询问", exact: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "第三方 Cookie 阻止", exact: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "其他权限", exact: true }));
  expect(screen.getByRole("button", { name: "设备上的应用 询问", exact: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "其他内容设置", exact: true }));
  expect(screen.getByRole("button", { name: "侵入性广告 阻止", exact: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "后台同步 允许", exact: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "嵌入内容 允许", exact: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: "协议处理程序 询问", exact: true })).toBeTruthy();

  // Search no-match distinguishes copy from empty list
  fireEvent.change(screen.getByRole("textbox", { name: "搜索网站权限" }), { target: { value: "no-match-domain" } });
  expect(screen.getByText("未找到匹配的网站权限")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索网站权限" }), { target: { value: "" } });

  // Adding a site exception via Enter works inside form
  fireEvent.click(screen.getByRole("button", { name: "摄像头 询问", exact: true }));
  const addInput = screen.getByRole("textbox", { name: "添加网站" });
  fireEvent.change(addInput, { target: { value: "https://enter.test" } });
  fireEvent.submit(addInput.closest("form")!);
  await waitFor(() => expect(api.setSitePolicy).toHaveBeenCalledWith({
    origin: "https://enter.test",
    category: "camera",
    setting: "allow",
  }));

  // Empty USB devices renders text note instead of empty bordered card
  fireEvent.click(screen.getByRole("button", { name: "网站设置", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "USB 设备 询问", exact: true }));
  expect(screen.getByText("暂无已授权的 USB 设备。")).toBeTruthy();
});
