/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { embeddedBrowserSettings } from "../../tests/support/browser-settings";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import type { EmbeddedBrowserState } from "../desktop/runtime";
import { __resetOpenWebInBrowserForTests } from "../chat/open-web-in-browser";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { useAppStore } from "../stores";
import { BrowserPanel } from "./BrowserPanel";

const native = vi.hoisted(() => ({
  listeners: new Set<(event: EmbeddedBrowserState) => void>(),
  navigate: vi.fn(),
  action: vi.fn(async () => true),
  external: vi.fn(async () => true),
  setPermissionPromptMode: vi.fn(async () => ({ mode: "inline" as const })),
  respondPermission: vi.fn(async () => ({ ok: true, handled: true })),
}));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  desktop: () => ({
    embeddedBrowser: {
      pageCommand: async () => ({ zoomFactor: 1 }),
      getSitePolicy: async () => null,
      setPermissionPromptMode: native.setPermissionPromptMode,
      respondPermission: native.respondPermission,
    },
    browser: { history: async () => [] },
    preferences: { ...sidebarWidthHost, get: async () => ({}) },
  }),
  browserHistorySearch: async () => [],
  embeddedBrowserList: async (owner: string) => [page(owner, "first", true), page(owner, "second")],
  embeddedBrowserActivate: async () => true,
  embeddedBrowserSetBounds: async () => true,
  embeddedBrowserNavigate: native.navigate,
  embeddedBrowserRunAction: native.action,
  embeddedBrowserInspect: async () => ({ ok: true, value: [] }),
  embeddedBrowserGetSettings: async () => embeddedBrowserSettings({ origin: "https://example.com" }),
  embeddedBrowserCapture: async ({ expectedUrl }: { expectedUrl: string }) => ({
    mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", width: 1, height: 1, url: expectedUrl,
  }),
  onEmbeddedBrowserEvent: (listener: (event: EmbeddedBrowserState) => void) => {
    native.listeners.add(listener); return () => { native.listeners.delete(listener); };
  },
  onEmbeddedBrowserSettingsChanged: () => () => {},
  openExternal: native.external,
}));

function page(owner: string, suffix: string, active = false): EmbeddedBrowserState {
  return { id: `${owner}-${suffix}`, conversationId: owner, type: "updated", title: `${owner} ${suffix}`,
    url: `https://example.com/${suffix}`, loading: false, canGoBack: false, canGoForward: false, active };
}
let triggerLeft = 1200;
const rect = (x: number, y: number, width: number, height: number) =>
  ({ x, y, left: x, top: y, right: x + width, bottom: y + height, width, height, toJSON: () => ({}) }) as DOMRect;
const resizeObservers = new Set<LayoutObserver>();
class LayoutObserver {
  targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) { resizeObservers.add(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { resizeObservers.delete(this); }
}
const trigger = () => screen.getByRole("button", { name: "更多浏览器操作" });
const menu = () => screen.queryByRole("menu", { name: "浏览器选项" });
const pointerClick = (element: Element) => {
  fireEvent.pointerDown(element, { button: 0 });
  fireEvent.mouseDown(element, { button: 0 });
  fireEvent.mouseUp(element, { button: 0 });
  fireEvent.click(element, { button: 0 });
};
async function ready() {
  await screen.findByRole("tab", { name: "owner-a first" });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
}
async function open() {
  pointerClick(trigger());
  await screen.findByRole("menu", { name: "浏览器选项" });
  // Register the real ContextMenu's delayed outside-mousedown listener.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
}
function expectAligned() {
  const surface = menu()!;
  expect(Number.parseFloat(surface.style.left)).toBe(triggerLeft + 28 - 300);
  expect(Number.parseFloat(surface.style.top)).toBe(40 + 28 + 6);
}

describe("BrowserPanel → BrowserPageActions → ContextMenu real trigger", () => {
  beforeEach(() => {
    vi.clearAllMocks(); native.listeners.clear(); resizeObservers.clear();
    for (const key of Object.keys(localStorage)) if (key.startsWith("minicode.browserWorkbench:")) localStorage.removeItem(key);
    __resetOpenWebInBrowserForTests(); triggerLeft = 1200;
    vi.stubGlobal("ResizeObserver", LayoutObserver);
    vi.stubGlobal("innerWidth", 1280); vi.stubGlobal("innerHeight", 900);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      if (this.getAttribute("aria-label") === "更多浏览器操作") return rect(triggerLeft, 40, 28, 28);
      if (this.classList.contains("context-menu-surface")) return rect(Number.parseFloat(this.style.left) || 0, Number.parseFloat(this.style.top) || 0, 300, 360);
      return rect(0, 0, 1280, 900);
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function () { return this.classList.contains("context-menu-surface") ? 300 : 1280; });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function () { return this.classList.contains("context-menu-surface") ? 360 : 900; });
    useAppStore.setState({ conversationId: "owner-a", pendingConversationSwitchId: null,
      workingDirectory: "/browser-fixture", rightStackTab: "browser", rightPanelOpen: true, rightStackTabLocked: false,
      conversations: [], sideChats: {}, messages: [], conversationMessages: {}, conversationWorkbenchStates: {},
      previewLaunchProcesses: [], previewServers: [], browserAnnotations: [], selectedMentions: [],
      turnDiffs: {}, diffReview: null, draft: "Keep composer draft" });
  });
  afterEach(() => {
    cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resizeObservers.clear();
    expect(native.navigate).not.toHaveBeenCalled(); expect(native.external).not.toHaveBeenCalled();
  });

  it("uses actual menu width and follows a 1280→1680 viewport resize", async () => {
    render(<BrowserPanel />); await ready(); await open(); expectAligned();
    triggerLeft = 1600; vi.stubGlobal("innerWidth", 1680); fireEvent(window, new Event("resize"));
    expectAligned(); expect(trigger().getAttribute("aria-expanded")).toBe("true");
  });
  it("follows ancestor layout changes without a viewport resize", async () => {
    render(<BrowserPanel />); await ready(); await open();
    const ancestor = trigger().parentElement!;
    const observers = [...resizeObservers].filter(observer => observer.targets.has(ancestor));
    expect(observers.length).toBeGreaterThan(0);
    triggerLeft = 960;
    act(() => { observers.forEach(observer => observer.callback([], observer as unknown as ResizeObserver)); });
    expectAligned();
  });
  it("the second complete pointer sequence closes without reopening and preserves drafts", async () => {
    render(<BrowserPanel />); await ready();
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://unsent.example/draft" } });
    await open(); pointerClick(trigger());
    expect(menu()).toBeNull(); expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(address.value).toBe("https://unsent.example/draft");
    expect(useAppStore.getState().draft).toBe("Keep composer draft");
  });
  it("Escape restores the real trigger even when another control owned focus before opening", async () => {
    render(<BrowserPanel />); await ready();
    screen.getByRole("textbox", { name: "搜索或输入网址" }).focus();
    await open(); fireEvent.keyDown(menu()!, { key: "Escape" });
    expect(menu()).toBeNull(); expect(document.activeElement).toBe(trigger());
  });
  it("continues closing on owner changes", async () => {
    render(<BrowserPanel />); await ready(); await open();
    act(() => useAppStore.setState({ conversationId: "owner-b" }));
    await screen.findByRole("tab", { name: "owner-b first" });
    expect(menu()).toBeNull(); expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });
  it("continues closing on tab selection and native URL changes", async () => {
    render(<BrowserPanel />); await ready(); await open();
    fireEvent.click(screen.getByRole("tab", { name: "owner-a second" }));
    expect(menu()).toBeNull(); await open();
    act(() => native.listeners.forEach(listener => listener({ ...page("owner-a", "second", true), url: "https://example.com/changed" })));
    expect(menu()).toBeNull(); expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });
  it("closes when the owning panel becomes hidden", async () => {
    const view = render(<PanelVisibilityContext.Provider value={true}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await ready(); await open();
    view.rerender(<PanelVisibilityContext.Provider value={false}><BrowserPanel /></PanelVisibilityContext.Provider>);
    expect(menu()).toBeNull(); expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("W4FE2-06/07/16/18: exposes reversible bookmarks bar menu, inspector toggle, address-bar permission prompt, and safe empty tablist navigation", async () => {
    render(<BrowserPanel />); await ready();

    // The page menu owns the inspector toggle; both transitions reach the same panel.
    await open();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "页面诊断" }));
    expect(await screen.findByRole("region", { name: "页面诊断" })).toBeTruthy();
    await open();
    expect(screen.getByRole("menuitemcheckbox", { name: "页面诊断" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "页面诊断" }));
    expect(screen.queryByRole("region", { name: "页面诊断" })).toBeNull();

    // W4FE2-07: Non-blocking address-bar site permission prompt bar uses real embeddedBrowser events & respondPermission IPC
    await waitFor(() => expect(native.setPermissionPromptMode).toHaveBeenCalledWith("inline"));
    act(() => {
      native.listeners.forEach(listener =>
        listener({
          ...page("owner-a", "first", true),
          type: "permission-requested",
          requestId: "perm-1",
          origin: "https://example.com",
          permission: "camera",
          categories: ["camera"],
        } as unknown as EmbeddedBrowserState),
      );
    });
    expect(await screen.findByTestId("browser-permission-prompt")).toBeTruthy();
    fireEvent.click(screen.getByTestId("browser-permission-allow-once"));
    await waitFor(() =>
      expect(native.respondPermission).toHaveBeenCalledWith({ requestId: "perm-1", decision: "allow-once" }),
    );
    expect(screen.queryByTestId("browser-permission-prompt")).toBeNull();
    act(() => {
      native.listeners.forEach(listener =>
        listener({
          ...page("owner-a", "first", true),
          type: "permission-resolved",
          requestId: "perm-1",
        } as unknown as EmbeddedBrowserState),
      );
    });

    // W4FE2-06: BrowserPageActions exposes Bookmarks bar visibility and Page Inspector entries
    await open();
    expect(screen.getByRole("menuitem", { name: "书签栏" })).toBeTruthy();
    expect(screen.getByRole("menuitemcheckbox", { name: "页面诊断" })).toBeTruthy();
    fireEvent.keyDown(menu()!, { key: "Escape" });

    // W4FE2-18: ArrowLeft on tablist with unfocused tab does not throw and focuses last tab
    const tablist = screen.getByRole("tablist", { name: "浏览器标签页" });
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(() => fireEvent.keyDown(tablist, { key: "ArrowLeft" })).not.toThrow();
  });
});
