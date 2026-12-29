// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { embeddedBrowserSettings, embeddedBrowserSettingsSnapshot } from "../../tests/support/browser-settings";
import type { BrowserBookmarkLibrary, EmbeddedBrowserSettingsSnapshot } from "../desktop/runtime";
import type { BrowserPageZoom } from "./browser-zoom";
import { BrowserOptionsMenu } from "./BrowserOptionsMenu";
import { BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT } from "./browser-bookmarks";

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
  summary: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("../desktop/runtime", async importActual => ({
  ...await importActual<typeof import("../desktop/runtime")>(),
  desktop: () => ({ preferences: sidebarWidthHost, embeddedBrowser: host.api, browserProfileImport: host.profiles }),
  embeddedBrowserGetSettings: host.getSettings,
  embeddedBrowserGetBrowsingDataSummary: host.summary,
  embeddedBrowserSetSettings: host.setSettings,
  onEmbeddedBrowserSettingsChanged: (fn: (settings: EmbeddedBrowserSettingsSnapshot) => void) => {
    host.listeners.add(fn);
    return () => host.listeners.delete(fn);
  },
}));
vi.mock("../lib/desktop-debug", () => ({ allowDebugMenu: () => host.debug }));
vi.mock("../lib/browser-data", async load => ({
  ...await load<typeof import("../lib/browser-data")>(),
  clearBrowserData: host.clear,
}));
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

  it.each([true, false])("groups the floating composer toggle between zoom and device tools when visible=%s", async visible => {
    const toggle = vi.fn();
    const menu = openMenu({ floatingComposer: { visible, toggle } });
    await within(menu).findByRole("menuitem", { name: "导入…" });
    const item = within(menu).getByRole("menuitem", { name: visible ? "隐藏输入框" : "显示输入框" });
    const groups = [...menu.querySelectorAll('[role="menuitem"], [role="group"], [role="separator"]')];
    const index = groups.indexOf(item);
    expect(groups[index - 2]).toBe(within(menu).getByRole("group", { name: "缩放" }));
    expect(groups[index - 1].getAttribute("role")).toBe("separator");
    expect(groups[index + 1].getAttribute("role")).toBe("separator");
    expect(groups[index + 2]).toBe(within(menu).getByRole("menuitem", { name: "设备工具栏" }));
    fireEvent.click(item);
    expect(toggle).toHaveBeenCalledOnce();
    expect(host.api.pageCommand).not.toHaveBeenCalled();
  });

  it("omits the composer toggle on a new tab", async () => {
    const menu = openMenu({ url: " ", floatingComposer: { visible: true, toggle: vi.fn() } });
    await within(menu).findByRole("menuitem", { name: "导入…" });
    expect(within(menu).queryByRole("menuitem", { name: /输入框/ })).toBeNull();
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

  it("does not expose destinations before capabilities settle or leak backend errors", async () => {
    let reject!: (err: Error) => void;
    host.getSettings.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    openMenu();
    expect(screen.queryByRole("menuitem", { name: "密码和自动填充" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "历史记录" })).toBeNull();
    await act(async () => reject(new Error("Error invoking remote method '/private/profile'")));
    expect(host.toast).toHaveBeenCalledWith("无法加载浏览器设置", "error");
    expect(screen.queryByRole("menuitem", { name: "下载" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "浏览器设置" })).toBeTruthy();
  });

  it("disables newly opened menus while the real clear dialog loads and when it is pending", async () => {
    const service = await vi.importActual<typeof import("../lib/browser-data")>("../lib/browser-data");
    let release!: (value: unknown) => void;
    host.summary.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const clearing = service.clearBrowserData();
    const menu = openMenu();
    const clear = within(menu).getByRole("menuitem", { name: "清除浏览数据" });
    expect(clear.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(clear);
    expect(host.clear).not.toHaveBeenCalled();
    await act(async () => release({
      history: { firstSite: null, siteCount: 0 }, siteData: { siteCount: 0 }, downloads: { count: 0 }, cache: { sizeBytes: 0 },
    }));
    const dialog = await screen.findByRole("dialog", { name: "清除浏览数据" });
    expect(clear.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(await clearing).toBe(false);
    await waitFor(() => expect(clear.getAttribute("aria-disabled")).not.toBe("true"));
    expect(host.summary).toHaveBeenCalledTimes(1);
  });

  it.each([["清除 Cookie", "无法清除浏览器 Cookie"], ["清除缓存", "无法清除浏览器缓存"], ["删除下载历史记录", "无法清除浏览器下载历史记录"]])(
    "localizes scoped failures for %s without renderer paths", async (item, message) => {
      host.api.getBrowsingDataSummary = undefined;
      host.clear.mockRejectedValueOnce(new Error("private browser profile path"));
      openMenu();
      const trigger = screen.getByRole("menuitem", { name: "清除浏览数据" });
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
      await waitFor(() => expect(host.toast).toHaveBeenCalledWith(message, "error"));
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

describe("browser options with a desktop bookmark library", () => {
  const empty: BrowserBookmarkLibrary = {
    tree: [], bookmarks: [], folders: [], defaultFolderChildrenEditable: true, defaultFolderId: null,
  };
  function openLibrary(library: BrowserBookmarkLibrary | null, loading = false, onChange = vi.fn()) {
    const onBookmarkPage = vi.fn(), onOpen = vi.fn();
    const parent = openMenu({
      bookmarkActions: { library, loading, onBookmarkPage, onOpen },
      onBookmarksBarModeChange: onChange, bookmarksBarMode: "never",
    });
    fireEvent.click(within(parent).getByRole("menuitem", { name: "书签" }));
    const menu = within(screen.getByRole("menu", { name: "书签" }));
    return { menu, onOpen, onBookmarkPage, star: menu.getByRole("menuitem", { name: "将此标签页添加到书签…" }) };
  }

  it.each([
    [true, "正在加载书签…"], [false, "书签不可用"],
  ] as const)("prevents mutations when the library is missing (loading=%s)", (loading, status) => {
    const { menu, onBookmarkPage, star } = openLibrary(null, loading);
    expect(menu.getByRole("menuitem", { name: status }).getAttribute("aria-disabled")).toBe("true");
    expect(star.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(star);
    expect(onBookmarkPage).not.toHaveBeenCalled();
  });

  it("opens the shared star editor on an empty writable library", () => {
    const { menu, onBookmarkPage, star } = openLibrary(empty);
    expect(menu.getByRole("menuitem", { name: "暂无书签" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(star);
    expect(onBookmarkPage).toHaveBeenCalledTimes(1);
  });

  it("flattens the local bar, hides empty mobile, keeps other last and guards unsupported URLs", () => {
    const folder = (id: string) => ({ kind: "folder" as const, id, title: id, createdAt: 0, editable: false, childrenEditable: false });
    const node = (id: string) => ({ id, title: id, editable: false, dateAdded: 0 });
    const blocked = { ...folder("blocked"), kind: "bookmark" as const, url: "file:///unsupported" };
    const { menu, onOpen, star } = openLibrary({
      ...empty, defaultFolderChildrenEditable: false,
      folders: ["other", "mobile", "empty"].map(folder), bookmarks: [blocked],
      tree: [{ ...node("root"), folderType: "root", children: [
        { ...node("other"), folderType: "other", children: [] },
        { ...node("mobile"), folderType: "mobile", children: [] },
        { ...node("bar"), folderType: "bookmarks-bar", storage: "local", children: [
          { ...node("blocked"), url: blocked.url }, { ...node("empty"), children: [] },
        ] },
      ] }],
    });
    expect(star.getAttribute("aria-disabled")).toBe("true");
    expect(menu.getAllByRole("menuitem").map(row => row.textContent).slice(2)).toEqual(["blocked", "empty", "other"]);
    const blockedItem = menu.getByRole("menuitem", { name: "blocked" });
    expect(blockedItem.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(blockedItem);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(menu.getByRole("menuitem", { name: "empty" }));
    const nested = within(screen.getByRole("menu", { name: "empty" }));
    expect(nested.getByRole("menuitem", { name: "暂无书签" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps the current visibility if persistence fails and emits no change", () => {
    const onChange = vi.fn(), notify = vi.fn();
    const { menu } = openLibrary(empty, false, onChange);
    const toggle = menu.getByRole("menuitemcheckbox", { name: "显示书签栏" });
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    window.addEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, notify);
    try {
      fireEvent.click(toggle);
      expect(host.toast).toHaveBeenCalledWith("未能保存书签栏显示设置", "error");
      expect(onChange).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      window.removeEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, notify);
    }
  });
});
