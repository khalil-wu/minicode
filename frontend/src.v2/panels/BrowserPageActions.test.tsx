// @vitest-environment jsdom
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import * as toastModule from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { embeddedBrowserSettings } from "../../tests/support/browser-settings";

type MenuPageEvent = { id: string; conversationId: string; type: string; findDirection?: "next" | "previous"; zoomFactor?: number; zoomPercent?: number };

const native = vi.hoisted(() => ({ pageCommand: vi.fn(async () => ({ requestId: 1, zoomFactor: 1, hostname: "example.com", origin: "https://example.com", secure: true, cookieCount: 2 })),
  runAction: vi.fn(async () => true),
  getSitePolicy: vi.fn(async () => ({ categories: [], defaults: {}, sites: [], devices: [] })),
  setSettings: vi.fn(async () => ({})), getSettings: vi.fn(async () => embeddedBrowserSettings({ origin: "https://example.com" })), onSettingsChanged: vi.fn(() => () => {}), clearSiteData: vi.fn(async () => true), pageListeners: new Set<(event: MenuPageEvent) => void>() }));
vi.mock("../desktop/runtime", () => ({ desktop: () => ({ preferences: sidebarWidthHost, embeddedBrowser: native }), onEmbeddedBrowserEvent: (listener: (event: MenuPageEvent) => void) => { native.pageListeners.add(listener); return () => native.pageListeners.delete(listener); }, isDesktop: () => true,
  embeddedBrowserGetSettings: native.getSettings, embeddedBrowserSetSettings: native.setSettings, embeddedBrowserClearSiteData: native.clearSiteData, onEmbeddedBrowserSettingsChanged: native.onSettingsChanged }));
import { BrowserDeviceToolbar as DeviceToolbar, BrowserFindBar, BrowserPageActions as PageActions, BrowserSiteInfo, DEFAULT_DEVICE_VIEWPORT } from "./BrowserPageActions";
import { useBrowserPageZoom } from "./browser-zoom";

function BrowserDeviceToolbar({ conversationId, viewportScale = 1, ...props }: Omit<React.ComponentProps<typeof DeviceToolbar>, "zoom" | "viewportScale"> & { conversationId: string; viewportScale?: number }) {
  const zoom = useBrowserPageZoom(conversationId, props.tabId, "https://example.com/", viewportScale, true);
  return <DeviceToolbar {...props} zoom={zoom} viewportScale={viewportScale} />;
}

function BrowserPageActions({ viewportScale = 1, ...props }: Omit<React.ComponentProps<typeof PageActions>, "zoom"> & { viewportScale?: number }) {
  const zoom = useBrowserPageZoom(props.conversationId, props.tabId, props.url, viewportScale, true);
  return <PageActions {...props} zoom={zoom} />;
}

afterEach(() => { cleanup(); native.pageListeners.clear(); vi.clearAllMocks(); });
const menu = () => render(<BrowserPageActions conversationId="owner" tabId="native-page" url="https://example.com/" position={{ x: 30, y: 30 }}
  viewportEnabled={false} onViewportChange={vi.fn()} onClose={vi.fn()} />);

describe("observed Codex browser menu", () => {
  it("starts a native finding session before navigating its next and previous matches", async () => {
    render(<BrowserFindBar conversationId="owner" tabId="native-page" />);
    fireEvent(window, new CustomEvent("browser:find", { detail: "native-page" }));
    fireEvent.change(screen.getByRole("textbox", { name: "在页面中查找" }), { target: { value: "needle" } });
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: true, forward: true }));
    fireEvent.click(screen.getByRole("button", { name: "下一个匹配项" }));
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: false, forward: true }));
    fireEvent.click(screen.getByRole("button", { name: "上一个匹配项" }));
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: false, forward: false }));
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent(window, new CustomEvent("browser:find", { detail: "native-page" }));
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: true, forward: true }));
    native.pageCommand.mockResolvedValueOnce({ matches: 0 } as never);
    fireEvent.change(screen.getByRole("textbox", { name: "在页面中查找" }), { target: { value: "" } });
    await waitFor(() => expect(screen.getByText("0/0")).toBeTruthy());
    expect(screen.getByRole("textbox", { name: "在页面中查找" })).toBeTruthy();
  });

  it("uses native page commands and does not introduce an element picker or diagnostics entry", async () => {
    menu();
    expect(screen.queryByText("选择元素")).toBeNull();
    expect(screen.queryByText("打开页面诊断")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "打印" }));
    await waitFor(() => expect(native.pageCommand).toHaveBeenCalledWith({ id: "native-page", conversationId: "owner", action: "print" }));
  });
  it("keeps page zoom in the menu and passes its actual target identity", async () => {
    menu();
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    await waitFor(() => expect(native.pageCommand).toHaveBeenCalledWith({ id: "native-page", conversationId: "owner", action: "zoom", zoomFactor: 1.1 }));
  });
  it("uses the installed percentage ladder for repeated page-menu zoom", async () => {
    menu();
    await waitFor(() => expect(native.pageCommand).toHaveBeenCalledWith({ id: "native-page", conversationId: "owner", action: "zoom" }));
    native.pageCommand.mockResolvedValueOnce({ zoomFactor: 1.1 } as never);
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    await screen.findByText("110%");
    native.pageCommand.mockResolvedValueOnce({ zoomFactor: 1.25 } as never);
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "zoom", zoomFactor: 1.25 }));
  });
  it("routes native Find Next and Previous through the same query and page owner", async () => {
    render(<BrowserFindBar conversationId="owner" tabId="native-page" />);
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "find-request" })));
    fireEvent.change(screen.getByRole("textbox", { name: "在页面中查找" }), { target: { value: "needle" } });
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: true, forward: true }));
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "other-owner", type: "find-request", findDirection: "next" })));
    expect(native.pageCommand.mock.calls.at(-1)?.[0]).toMatchObject({ findNext: true });
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "find-request", findDirection: "next" })));
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: false, forward: true }));
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "find-request", findDirection: "previous" })));
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: false, forward: false }));
  });
  it("updates device zoom from the application menu's real native-page event", async () => {
    render(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={DEFAULT_DEVICE_VIEWPORT} onChange={vi.fn()} />);
    await waitFor(() => expect(native.pageCommand).toHaveBeenCalledWith({ id: "native-page", conversationId: "owner", action: "zoom" }));
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "updated", zoomFactor: 1.25 })));
    expect((screen.getByRole("combobox", { name: "浏览器缩放" }) as HTMLSelectElement).value).toBe("125");
  });
  it("caps device options at the rendered maximum and inverts the fitted scale on selection", async () => {
    const props = { tabId: "native-page", conversationId: "owner", viewport: DEFAULT_DEVICE_VIEWPORT, onChange: vi.fn() };
    const view = render(<BrowserDeviceToolbar {...props} viewportScale={0.2} />);
    const zoom = screen.getByRole("combobox", { name: "浏览器缩放" }) as HTMLSelectElement;
    await waitFor(() => expect(zoom.value).toBe("20"));
    expect(Array.from(zoom.options, item => item.value)).toEqual(["20", "50", "75", "100"]);
    native.pageCommand.mockResolvedValueOnce({ zoomFactor: 3.75 } as never);
    fireEvent.change(zoom, { target: { value: "75" } });
    expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "zoom", zoomFactor: 3.75, showBanner: false });
    await waitFor(() => expect(zoom.value).toBe("75"));
    view.rerender(<BrowserDeviceToolbar {...props} viewportScale={0.5} />);
    expect(zoom.value).toBe("188");
    expect(native.pageCommand).toHaveBeenCalledTimes(2);
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "zoom-changed", zoomPercent: 150 })));
    expect(zoom.value).toBe("75");
    fireEvent.change(zoom, { target: { value: "100" } });
    expect(native.pageCommand).toHaveBeenLastCalledWith(expect.objectContaining({ zoomFactor: 2, showBanner: false }));
    fireEvent.change(screen.getByRole("combobox", { name: "设备视口" }), { target: { value: "laptop" } });
    expect(native.pageCommand).toHaveBeenLastCalledWith(expect.objectContaining({ zoomFactor: 1, showBanner: false }));
  });

  it("does not let stale device reads or writes overwrite a newer native event", async () => {
    let read!: (value: { zoomFactor: number }) => void, write!: (value: { zoomFactor: number }) => void;
    native.pageCommand.mockReturnValueOnce(new Promise(resolve => { read = resolve; }) as never);
    render(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={DEFAULT_DEVICE_VIEWPORT} onChange={vi.fn()} />);
    const zoom = screen.getByRole("combobox", { name: "浏览器缩放" }) as HTMLSelectElement;
    native.pageCommand.mockReturnValueOnce(new Promise(resolve => { write = resolve; }) as never);
    fireEvent.change(zoom, { target: { value: "125" } });
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "zoom-changed", zoomFactor: 1.5 })));
    await act(async () => { read({ zoomFactor: 1 }); write({ zoomFactor: 1.25 }); });
    expect(zoom.value).toBe("150");
  });

  it("drops late zoom errors after unmount and still reports a live failure", async () => {
    const toast = vi.spyOn(toastModule, "pushToast").mockImplementation(() => {});
    try {
      let fail!: (error: Error) => void;
      native.pageCommand.mockRejectedValueOnce(new Error("Cannot read zoom"));
      const view = menu();
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Error: Cannot read zoom", "error"));
      native.pageCommand.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }) as never);
      fireEvent.click(screen.getByRole("button", { name: "放大" }));
      view.unmount();
      await act(async () => fail(new Error("obsolete page")));
      expect(toast).toHaveBeenCalledTimes(1);
    } finally {
      toast.mockRestore();
    }
  });

  it("uses the last requested rendered percent for rapid steps and ignores out-of-order replies", async () => {
    render(<BrowserPageActions conversationId="owner" tabId="native-page" url="https://example.com/" position={{ x: 30, y: 30 }}
      viewportEnabled viewportScale={0.2} onViewportChange={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText("20%");
    const plus = screen.getByRole("button", { name: "放大" });
    let first!: (value: { zoomFactor: number }) => void;
    native.pageCommand.mockReturnValueOnce(new Promise(resolve => { first = resolve; }) as never);
    native.pageCommand.mockResolvedValueOnce({ zoomFactor: 1.65 } as never);
    fireEvent.click(plus);
    expect(native.pageCommand).toHaveBeenLastCalledWith(expect.objectContaining({ zoomFactor: 1.25 }));
    fireEvent.click(plus);
    expect(native.pageCommand).toHaveBeenLastCalledWith(expect.objectContaining({ zoomFactor: 1.65 }));
    await act(async () => first({ zoomFactor: 1.25 }));
    expect(screen.getByText("33%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重置" }));
    expect(native.pageCommand).toHaveBeenLastCalledWith(expect.objectContaining({ zoomFactor: 5 }));
  });

  it("persists the observed new-tab device preference independently of the current tab", async () => {
    menu();
    const trigger = screen.getByRole("menuitem", { name: "设备工具栏" });
    fireEvent.mouseEnter(trigger);
    fireEvent.mouseMove(trigger);
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "始终在新标签页中显示" }));
    await waitFor(() => expect(native.setSettings).toHaveBeenCalledWith({ deviceToolbarAlwaysOnNewTabs: true }));
  });
  it("disables the current-page device action on a blank tab while keeping the new-tab preference usable", async () => {
    render(<BrowserPageActions conversationId="owner" tabId="blank-page" url="" position={{ x: 30, y: 30 }} viewportEnabled={false} onViewportChange={vi.fn()} onClose={vi.fn()} />);
    const trigger = screen.getByRole("menuitem", { name: "设备工具栏" });
    fireEvent.mouseEnter(trigger);
    fireEvent.mouseMove(trigger);
    expect((await screen.findByRole("menuitem", { name: "显示设备工具栏" })).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("menuitemcheckbox", { name: "始终在新标签页中显示" }).getAttribute("aria-disabled")).not.toBe("true");
  });
  it("uses the installed Codex device presets and passes viewport changes through the same target", async () => {
    const change = vi.fn();
    render(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={DEFAULT_DEVICE_VIEWPORT} onChange={change} />);
    expect(screen.getByRole("combobox", { name: "设备视口" }).querySelectorAll("option")).toHaveLength(13);
    expect(screen.getByRole("button", { name: "旋转视口" }).compareDocumentPosition(screen.getByRole("combobox", { name: "浏览器缩放" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "设备视口" }), { target: { value: "iphone-15-pro" } });
    expect(change).toHaveBeenCalledWith({ width: 393, height: 852, mobile: false, presetId: "iphone-15-pro" });
    await waitFor(() => expect(native.pageCommand).toHaveBeenCalledWith({ id: "native-page", conversationId: "owner", action: "zoom", zoomFactor: 1, showBanner: false }));
    fireEvent.click(screen.getByRole("button", { name: "退出设备工具栏模式" }));
    expect(change).toHaveBeenLastCalledWith(null);
  });
  it("preserves a named device on focus, unchanged blur and edits rounding to the same size", () => {
    const change = vi.fn();
    const phone = { ...DEFAULT_DEVICE_VIEWPORT, presetId: "iphone-15-pro", width: 393, height: 852 };
    const props = { conversationId: "owner", tabId: "native-page", viewport: phone, onChange: change };
    const view = render(<BrowserDeviceToolbar {...props} />);
    const width = screen.getByRole("spinbutton", { name: "视口宽度" }) as HTMLInputElement;
    const height = screen.getByRole("spinbutton", { name: "视口高度" });
    act(() => width.focus());
    act(() => height.focus());
    fireEvent.change(height, { target: { value: "852.2" } });
    fireEvent.keyDown(height, { key: "Enter" });
    expect(change).not.toHaveBeenCalled();
    act(() => width.focus());
    view.rerender(<BrowserDeviceToolbar {...props} viewport={{ ...phone, width: 852, height: 393 }} />);
    expect(width.value).toBe("852");
    fireEvent.change(width, { target: { value: "853" } });
    const resized = { ...phone, presetId: "responsive", width: 853, height: 393 };
    expect(change).toHaveBeenCalledWith(resized);
    view.rerender(<BrowserDeviceToolbar {...props} viewport={resized} />);
    fireEvent.blur(width);
    expect(change).toHaveBeenCalledTimes(1);
  });

  it("commits device dimensions on Enter or blur using the source width and height limits", () => {
    const change = vi.fn();
    render(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={DEFAULT_DEVICE_VIEWPORT} onChange={change} />);
    const width = screen.getByRole("spinbutton", { name: "视口宽度" });
    width.focus();
    fireEvent.change(width, { target: { value: "100" } });
    fireEvent.keyDown(width, { key: "Enter" });
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_DEVICE_VIEWPORT, width: 240 });
    const height = screen.getByRole("spinbutton", { name: "视口高度" });
    height.focus();
    fireEvent.change(height, { target: { value: "5000" } });
    fireEvent.blur(height);
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_DEVICE_VIEWPORT, height: 4096 });
  });
  it("updates valid decimal dimensions immediately and preserves the edited string through native echoes", () => {
    const change = vi.fn();
    const props = { conversationId: "owner", tabId: "native-page", viewport: DEFAULT_DEVICE_VIEWPORT, onChange: change };
    const view = render(<BrowserDeviceToolbar {...props} />);
    const width = screen.getByRole("spinbutton", { name: "视口宽度" }) as HTMLInputElement;
    act(() => width.focus());
    fireEvent.change(width, { target: { value: "501.6" } });
    expect(width.validity.stepMismatch).toBe(true);
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_DEVICE_VIEWPORT, width: 502 });
    view.rerender(<BrowserDeviceToolbar {...props} viewport={{ ...DEFAULT_DEVICE_VIEWPORT, width: 502 }} />);
    expect(width.value).toBe("501.6");
    fireEvent.blur(width);
    expect(width.value).toBe("502");
    act(() => width.focus());
    change.mockClear();
    fireEvent.change(width, { target: { value: "" } });
    view.rerender(<BrowserDeviceToolbar {...props} viewport={{ ...DEFAULT_DEVICE_VIEWPORT, width: 620 }} />);
    expect(width.value).toBe("");
    fireEvent.blur(width);
    expect(width.value).toBe("620");
    expect(change).not.toHaveBeenCalled();
  });

  it("keeps a composition Enter in the input and clamps only when its final Enter blurs", () => {
    const change = vi.fn();
    render(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={DEFAULT_DEVICE_VIEWPORT} onChange={change} />);
    const height = screen.getByRole("spinbutton", { name: "视口高度" }) as HTMLInputElement;
    act(() => height.focus());
    fireEvent.change(height, { target: { value: "5000" } });
    fireEvent.keyDown(height, { key: "Enter", isComposing: true });
    expect(document.activeElement).toBe(height);
    fireEvent.keyDown(height, { key: "Enter", keyCode: 229 });
    expect(document.activeElement).toBe(height);
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyDown(height, { key: "Enter" });
    expect(document.activeElement).not.toBe(height);
    expect(change).toHaveBeenCalledWith({ ...DEFAULT_DEVICE_VIEWPORT, height: 4096 });
  });

  it("clears a raw dimension draft on preset, rotation and actual resize revision", () => {
    const change = vi.fn();
    const props = { conversationId: "owner", tabId: "native-page", viewport: DEFAULT_DEVICE_VIEWPORT, onChange: change };
    const view = render(<BrowserDeviceToolbar {...props} />);
    const width = screen.getByRole("spinbutton", { name: "视口宽度" }) as HTMLInputElement;
    act(() => width.focus());
    fireEvent.change(width, { target: { value: "100" } });
    fireEvent.change(screen.getByRole("combobox", { name: "设备视口" }), { target: { value: "iphone-15-pro" } });
    expect(width.value).toBe("390");
    const phone = { ...DEFAULT_DEVICE_VIEWPORT, presetId: "iphone-15-pro", width: 393, height: 852 };
    view.rerender(<BrowserDeviceToolbar {...props} viewport={phone} />);
    fireEvent.focus(width);
    fireEvent.change(width, { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "旋转视口" }));
    expect(change).toHaveBeenLastCalledWith({ ...phone, width: 852, height: 393 });
    expect(width.value).toBe("393");
    fireEvent.focus(width);
    fireEvent.change(width, { target: { value: "100" } });
    view.rerender(<BrowserDeviceToolbar {...props} viewport={{ ...phone, width: 852, height: 393 }} dimensionsRevision={1} />);
    expect(width.value).toBe("852");
  });

  it("restarts rotation feedback on a repeated press and clears it when the animation ends", ({ onTestFinished }) => {
    const { reducedMotion } = useAppStore.getState();
    onTestFinished(() => useAppStore.setState({ reducedMotion }));
    useAppStore.setState({ reducedMotion: false });
    render(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={DEFAULT_DEVICE_VIEWPORT} onChange={vi.fn()} />);
    const rotate = screen.getByRole("button", { name: "旋转视口" });
    const icon = () => rotate.querySelector("[data-animating]")!;
    expect(icon().getAttribute("data-animating")).toBe("false");
    fireEvent.click(rotate);
    const first = icon();
    expect(first.getAttribute("data-animating")).toBe("true");
    fireEvent.click(rotate);
    expect(icon()).not.toBe(first);
    // React 18 uses the WebKit event in jsdom when AnimationEvent is absent.
    fireEvent(icon(), new Event("AnimationEvent" in window ? "animationend" : "webkitAnimationEnd", { bubbles: true }));
    expect(icon().getAttribute("data-animating")).toBe("false");
    useAppStore.setState({ reducedMotion: true });
    fireEvent.click(rotate);
    expect(icon().getAttribute("data-animating")).toBe("false");
  });

  it("retains a matching rotated preset and returns changed dimensions to responsive with source limits", () => {
    const change = vi.fn();
    const view = render(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={{ ...DEFAULT_DEVICE_VIEWPORT, presetId: "iphone-15-pro", width: 852, height: 393 }} onChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "旋转视口" }));
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_DEVICE_VIEWPORT, presetId: "iphone-15-pro", width: 393, height: 852 });
    view.rerender(<BrowserDeviceToolbar conversationId="owner" tabId="native-page" viewport={{ ...DEFAULT_DEVICE_VIEWPORT, presetId: "iphone-15-pro", width: 400, height: 160 }} onChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "旋转视口" }));
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_DEVICE_VIEWPORT, width: 240, height: 400 });
  });

  it("opens site information and connects its nested data action to the same real page", async () => {
    render(<BrowserSiteInfo conversationId="owner" tabId="native-page" url="https://example.com/" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cookie 和网站数据" }));
    expect(screen.getByText("使用中的 Cookie：2")).toBeTruthy();
    expect(screen.queryByLabelText("下载策略")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "删除网站数据" }));
    await waitFor(() => expect(native.clearSiteData).toHaveBeenCalledWith("owner", "native-page"));
    await screen.findByText("使用中的 Cookie：0");
  });

  it("keeps newer native page zoom over a late initial read and an older command reply", async () => {
    let initial!: (value: { zoomFactor: number }) => void;
    native.pageCommand.mockReturnValueOnce(new Promise(resolve => { initial = resolve; }) as never);
    menu();
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "another-owner", type: "updated", zoomFactor: 3 })));
    expect(screen.getByText("100%")).toBeTruthy();
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "updated", zoomFactor: 1.5 })));
    await act(async () => initial({ zoomFactor: 1 }));
    expect(screen.getByText("150%")).toBeTruthy();
    let oldCommand!: (value: { zoomFactor: number }) => void;
    native.pageCommand.mockReturnValueOnce(new Promise(resolve => { oldCommand = resolve; }) as never);
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(native.pageCommand).toHaveBeenLastCalledWith({ id: "native-page", conversationId: "owner", action: "zoom", zoomFactor: 1.75 });
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "updated", zoomFactor: 2 })));
    await act(async () => oldCommand({ zoomFactor: 1.75 }));
    expect(screen.getByText("200%")).toBeTruthy();
  });

  it("does not apply an old tab's pending zoom reply to a newly selected page", async () => {
    let finish!: (value: { zoomFactor: number }) => void;
    native.pageCommand.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }) as never);
    const view = menu();
    native.pageCommand.mockResolvedValueOnce({ zoomFactor: 1.25 } as never);
    view.rerender(<BrowserPageActions conversationId="owner" tabId="next-page" url="https://next.example/" position={{ x: 30, y: 30 }} viewportEnabled={false} onViewportChange={vi.fn()} onClose={vi.fn()} />);
    await screen.findByText("125%");
    await act(async () => finish({ zoomFactor: 3 }));
    expect(screen.getByText("125%")).toBeTruthy();
  });

  it("routes Enter and Shift+Enter in BrowserFindBar, shields IME Enter/Escape, and selects existing query on refocus", async () => {
    const outerKeyDown = vi.fn();
    render(
      <div onKeyDown={outerKeyDown}>
        <button type="button">Outside trigger</button>
        <BrowserFindBar conversationId="owner" tabId="native-page" />
      </div>,
    );
    fireEvent(window, new CustomEvent("browser:find", { detail: "native-page" }));
    const input = screen.getByRole("textbox", { name: "在页面中查找" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "needle" } });
    await waitFor(() => expect(native.pageCommand).toHaveBeenLastCalledWith({
      id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: true, forward: true,
    }));

    native.pageCommand.mockClear();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(native.pageCommand).toHaveBeenCalledTimes(1));
    expect(native.pageCommand).toHaveBeenLastCalledWith({
      id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: false, forward: true,
    });

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await waitFor(() => expect(native.pageCommand).toHaveBeenCalledTimes(2));
    expect(native.pageCommand).toHaveBeenLastCalledWith({
      id: "native-page", conversationId: "owner", action: "find", text: "needle", findNext: false, forward: false,
    });

    native.pageCommand.mockClear();
    outerKeyDown.mockClear();
    input.setSelectionRange(6, 6);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(native.pageCommand).not.toHaveBeenCalled();
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "在页面中查找" })).toBeTruthy();

    screen.getByRole("button", { name: "Outside trigger" }).focus();
    fireEvent(window, new CustomEvent("browser:find", { detail: "native-page" }));
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6]);

    input.setSelectionRange(6, 6);
    act(() => native.pageListeners.forEach(listener => listener({ id: "native-page", conversationId: "owner", type: "find-request" })));
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6]);

    const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      input.dispatchEvent(escapeEvent);
    });
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "在页面中查找" })).toBeNull();
    expect(native.pageCommand).toHaveBeenLastCalledWith({
      id: "native-page", conversationId: "owner", action: "find", text: "", findNext: true, forward: true,
    });
  });

  it("restores page focus on Escape and close button without refocusing when clearing query text", async () => {
    const restore = vi.fn();
    const calls: string[] = [];
    native.pageCommand.mockImplementation(async (payload: { action?: string; text?: string }) => {
      calls.push(`pageCommand:${payload.action}:${payload.text ?? ""}`);
      return { requestId: 1, zoomFactor: 1, hostname: "example.com", origin: "https://example.com", secure: true, cookieCount: 2 };
    });
    restore.mockImplementation(() => { calls.push("restore"); });

    const view = render(<BrowserFindBar conversationId="owner" tabId="native-page" onRestorePageFocus={restore} />);
    fireEvent(window, new CustomEvent("browser:find", { detail: "native-page" }));
    const input = screen.getByRole("textbox", { name: "在页面中查找" });
    fireEvent.change(input, { target: { value: "needle" } });
    fireEvent.change(input, { target: { value: "" } });
    expect(restore).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "needle" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(calls.slice(-2)).toEqual(["pageCommand:find:", "restore"]);

    fireEvent(window, new CustomEvent("browser:find", { detail: "native-page" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(restore).toHaveBeenCalledTimes(2);
    expect(calls.slice(-2)).toEqual(["pageCommand:find:", "restore"]);

    view.rerender(<BrowserFindBar conversationId="owner" tabId="standalone-page" />);
    fireEvent(window, new CustomEvent("browser:find", { detail: "standalone-page" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在页面中查找" }), { key: "Escape" });
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(native.runAction).toHaveBeenCalledExactlyOnceWith({
      id: "standalone-page", conversationId: "owner", action: "focus",
    });
  });

  it("W14B-HOLD-02: handles unified externalHost browser:find object payload without opening a duplicate find bar and publishes browser:find-state", async () => {
    const states: Array<{ tabId: string; matches: number; activeMatchOrdinal: number }> = [];
    const onState = (event: Event) => states.push((event as CustomEvent).detail);
    window.addEventListener("browser:find-state", onState);
    try {
      render(<BrowserFindBar conversationId="owner" tabId="active-browser-tab" />);
      // Object payload with externalHost=true and no explicit tabId drives active tab without opening second bar.
      fireEvent(window, new CustomEvent("browser:find", { detail: { query: "codex", externalHost: true } }));
      expect(screen.queryByRole("textbox", { name: "在页面中查找" })).toBeNull();
      expect(native.pageCommand).toHaveBeenLastCalledWith({
        id: "active-browser-tab", conversationId: "owner", action: "find", text: "codex", findNext: true, forward: true,
      });

      await act(async () => { await Promise.resolve(); });
      act(() => {
        for (const listener of native.pageListeners) {
          listener({
            type: "find-result",
            id: "active-browser-tab",
            conversationId: "owner",
            findResult: { requestId: 1, activeMatchOrdinal: 2, matches: 7 },
          });
        }
      });
      expect(states.at(-1)).toMatchObject({ tabId: "active-browser-tab", activeMatchOrdinal: 2, matches: 7 });

      // Stepping direction next/prev drives real findNext: false without opening second bar.
      fireEvent(window, new CustomEvent("browser:find", { detail: { query: "codex", direction: "prev", externalHost: true } }));
      expect(native.pageCommand).toHaveBeenLastCalledWith({
        id: "active-browser-tab", conversationId: "owner", action: "find", text: "codex", findNext: false, forward: false,
      });

      // Closing external host clears native find session.
      fireEvent(window, new CustomEvent("browser:find", { detail: { close: true, externalHost: true } }));
      expect(native.pageCommand).toHaveBeenLastCalledWith({
        id: "active-browser-tab", conversationId: "owner", action: "find", text: "", findNext: true, forward: true,
      });
    } finally {
      window.removeEventListener("browser:find-state", onState);
    }
  });
});
