// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { embeddedBrowserSettings, embeddedBrowserSettingsSnapshot } from "../../tests/support/browser-settings";
import type { EmbeddedBrowserSettingsSnapshot } from "../desktop/runtime";
import type { BrowserPageZoom } from "./browser-zoom";
import { BrowserOptionsMenu } from "./BrowserOptionsMenu";

const host = vi.hoisted(() => ({
  debug: false,
  api: {
    pageCommand: vi.fn(async () => ({})),
    getBrowsingDataSummary: vi.fn() as (() => void) | undefined,
    clearBrowsingData: vi.fn(),
  },
  profiles: {
    isImportAllowed: vi.fn(async () => true),
    listImportableBrowserProfiles: vi.fn(async () => []),
    importBrowserProfile: vi.fn(),
  },
  getSettings: vi.fn(async () => embeddedBrowserSettings()),
  setSettings: vi.fn(async () => ({})),
  listeners: new Set<(settings: EmbeddedBrowserSettingsSnapshot) => void>(),
  clear: vi.fn(async () => true),
  toast: vi.fn(),
}));
vi.mock("../desktop/runtime", async importActual => ({
  ...await importActual<typeof import("../desktop/runtime")>(),
  desktop: () => ({ preferences: sidebarWidthHost, embeddedBrowser: host.api, browserProfileImport: host.profiles }),
  embeddedBrowserGetSettings: host.getSettings,
  embeddedBrowserSetSettings: host.setSettings,
  onEmbeddedBrowserSettingsChanged: (fn: (settings: EmbeddedBrowserSettingsSnapshot) => void) => {
    host.listeners.add(fn);
    return () => host.listeners.delete(fn);
  },
}));
vi.mock("../lib/desktop-debug", () => ({ allowDebugMenu: () => host.debug }));
vi.mock("../lib/browser-data", () => ({ clearBrowserData: host.clear }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: host.toast }));

function openMenu(props: Partial<React.ComponentProps<typeof BrowserOptionsMenu>> = {}) {
  const zoom = { zoomPercent: 100, stepZoom: vi.fn(), resetZoom: vi.fn() } as unknown as BrowserPageZoom;
  render(<BrowserOptionsMenu conversationId="owner" tabId="active" position={{ x: 40, y: 50 }}
    url="https://example.test" viewportEnabled={false} onViewportChange={vi.fn()} zoom={zoom}
    onClose={vi.fn()} onInspectorToggle={vi.fn()} {...props} />);
  return screen.getByRole("menu", { name: "浏览器选项" });
}

beforeEach(() => {
  vi.clearAllMocks();
  host.debug = false;
  host.api.getBrowsingDataSummary = vi.fn();
  host.profiles.isImportAllowed.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  expect(host.listeners.size).toBe(0);
});

describe("browser options", () => {
  it("keeps native order, the bookmark slot, zoom artwork and public controls in production", async () => {
    const menu = openMenu({ bookmarksMenuItem: { label: "书签", submenu: [{ label: "打开书签" }] } });
    await screen.findByRole("menuitem", { name: "导入…" });
    expect(within(menu).getAllByRole("menuitem").map(node => node.textContent)).toEqual([
      "在页面中查找", "打印", "设备工具栏", "截取屏幕截图", "导入…", "密码和自动填充", "下载", "书签", "历史记录", "清除浏览数据", "浏览器设置",
    ]);
    expect(menu.style.width).toBe("240px");
    const zoom = within(menu).getByRole("group", { name: "缩放" });
    expect(Array.from(zoom.querySelectorAll("svg")).map(svg => svg.dataset.sourceIcon)).toEqual([
      "minus-sm-light-16", "plus-md-light-16", "arrows-clockwise-rotate-lg-light-16",
    ]);
    expect((within(zoom).getByRole("button", { name: "重置" }) as HTMLButtonElement).disabled).toBe(true);
    expect(menu.textContent).not.toMatch(/页面诊断|开发者工具|静音标签页/);
    expect(host.profiles.listImportableBrowserProfiles).not.toHaveBeenCalled();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "清除浏览数据" }));
    expect(host.clear).toHaveBeenCalledWith(undefined);
  });

  it("keeps the internal diagnostics and native DevTools under the desktop debug gate", () => {
    host.debug = true;
    const inspect = vi.fn();
    openMenu({ onInspectorToggle: inspect });
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "页面诊断" }));
    expect(inspect).toHaveBeenCalledOnce();
    cleanup();
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "开发者工具" }));
    expect(host.api.pageCommand).toHaveBeenCalledWith({ id: "active", conversationId: "owner", action: "devtools", toggle: true });
  });

  it("keeps import hidden while policy is pending or unavailable, without profile enumeration", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<boolean>((_, fail) => { reject = fail; });
    host.profiles.isImportAllowed.mockReturnValueOnce(pending);
    openMenu();
    expect(screen.queryByRole("menuitem", { name: "导入…" })).toBeNull();
    await act(async () => { reject(new Error("Policy unavailable")); });
    expect(screen.queryByRole("menuitem", { name: "导入…" })).toBeNull();
    expect(host.profiles.listImportableBrowserProfiles).not.toHaveBeenCalled();
    expect(host.profiles.importBrowserProfile).not.toHaveBeenCalled();
  });

  it("handles Escape on the first frame of a newly opened import dialog", async () => {
    const { BrowserProfileImportDialog } = await import("../overlays/BrowserProfileImportDialog");
    const close = vi.fn();
    render(<BrowserProfileImportDialog onClose={close} />);
    const button = screen.getByRole("button", { name: "关闭" });
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(button, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("never lets an old settings read re-enable unavailable destinations after a live update", async () => {
    let release!: (settings: ReturnType<typeof embeddedBrowserSettings>) => void;
    host.getSettings.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    openMenu();
    act(() => host.listeners.forEach(fn => fn(embeddedBrowserSettingsSnapshot({ browserEnabled: false }))));
    await act(async () => release(embeddedBrowserSettings({ browserEnabled: true })));
    for (const label of ["密码和自动填充", "下载", "历史记录"]) expect(screen.queryByRole("menuitem", { name: label })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "浏览器设置" })).toBeTruthy();
    act(() => host.listeners.forEach(fn => fn(embeddedBrowserSettingsSnapshot({ browserEnabled: true }))));
    expect(screen.getByRole("menuitem", { name: "密码和自动填充" })).toBeTruthy();
  });

  it.each([["清除 Cookie", "cookies"], ["清除缓存", "cache"], ["删除下载历史记录", "downloads"]])(
    "offers the scoped %s clear action when the browsing-data dialog is unavailable", async (name, type) => {
      host.api.getBrowsingDataSummary = undefined;
      openMenu();
      const trigger = screen.getByRole("menuitem", { name: "清除浏览数据" });
      act(() => trigger.focus());
      fireEvent.keyDown(trigger, { key: "ArrowRight" });
      fireEvent.click(await screen.findByRole("menuitem", { name }));
      expect(host.clear).toHaveBeenCalledWith(type);
    },
  );

  it("localizes a failed device preference save without exposing raw desktop details", async () => {
    host.setSettings.mockRejectedValueOnce(new Error("private backend path"));
    openMenu();
    const trigger = screen.getByRole("menuitem", { name: "设备工具栏" });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "始终在新标签页中显示" }));
    await waitFor(() => expect(host.toast).toHaveBeenCalledWith("无法更新设备工具栏偏好设置", "error"));
  });
});
