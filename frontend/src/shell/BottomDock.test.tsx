/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import { createPortal } from "react-dom";
import type { TerminalPanelHandle, TerminalPanelProps } from "../panels/TerminalPanel";
import { useAppStore } from "../stores";
import { BottomDock } from "./BottomDock";
import { selectVisiblePanelComposites } from "./bottom-dock-composite-overflow";
import { LanguageProvider } from "../i18n";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

vi.mock("../panels/GitPanel", () => ({
  GitPanel: () => <div>Git panel</div>,
}));

let problemFixtureCount: number | null = null;
vi.mock("../panels/ProblemsWorkspace", () => ({
  ProblemsWorkspace: ({ visible, onErrorCount }: { visible: boolean; onErrorCount?: (count: number | null) => void }) => {
    useEffect(() => { if (visible) onErrorCount?.(problemFixtureCount); }, [visible, onErrorCount]);
    return <div>Measured Problems panel</div>;
  },
}));

let terminalFixtureCount = 0;
const terminalCreateMock = vi.fn();
const terminalCloseMock = vi.fn(async (_id: string) => true);
vi.mock("../panels/TerminalPanel", () => ({
  TerminalPanel: forwardRef<TerminalPanelHandle, TerminalPanelProps>(function TerminalFixture(props, ref) {
    const [tabs, setTabs] = useState(() => Array.from({ length: terminalFixtureCount }, (_, index) => ({ id: `fixture-terminal-${index + 1}`, title: `终端 ${index + 1}` })));
    const active = useAppStore(state => state.activeTerminalSessionId);
    const panel = useAppStore(state => state.activeBottomTab);
    useEffect(() => { props.onTabsChanged?.(tabs.map(tab => ({ ...tab, status: "running" as const, closing: false, active: tab.id === active }))); }, [tabs, active, props.onTabsChanged]);
    const close = async (id: string) => {
      if (!await terminalCloseMock(id)) return false;
      const wasActive = useAppStore.getState().activeTerminalSessionId === id;
      const index = tabs.findIndex(tab => tab.id === id), remaining = tabs.filter(tab => tab.id !== id);
      setTabs(remaining);
      if (wasActive) useAppStore.getState().setActiveTerminalSession(remaining[Math.min(index, remaining.length - 1)]?.id ?? null);
      props.onTabClosed?.(id, wasActive);
      if (!remaining.length) props.onLastTabClosed?.();
      return true;
    };
    useImperativeHandle(ref, () => ({
      create: async () => { terminalCreateMock(); const count = ++terminalFixtureCount;
        const tab = { id: `fixture-terminal-${count}`, title: `终端 ${count}` }; setTabs(current => [...current, tab]); useAppStore.getState().setActiveTerminalSession(tab.id); },
      close, refresh: async () => {}, clear: async () => {},
    }));
    return <><div>终端面板<textarea aria-label="终端阅读状态" defaultValue="" /></div>{tabs.map(tab => props.tabHosts?.[tab.id] ? createPortal(<div {...props.tabInteractions?.(tab.id)}>
      <button type="button" role="tab" id={`${props.tabIdPrefix}-${tab.id}`} aria-label={tab.title} aria-selected={tab.id === active && panel === "terminal"}
        onClick={() => { props.onActivateTab?.(); useAppStore.getState().setActiveTerminalSession(tab.id); }}>{tab.title}</button>
      <button type="button" aria-label={`关闭 ${tab.title}`} onClick={() => { void close(tab.id); }}>×</button>
    </div>, props.tabHosts[tab.id], tab.id) : null)}</>;
  }),
}));

describe("BottomDock", () => {
  beforeEach(() => {
    terminalFixtureCount = 0;
    terminalCreateMock.mockClear();
    terminalCloseMock.mockReset().mockResolvedValue(true);
    useAppStore.setState({
      appMode: "code",
      dockCollapsed: false,
      dockHeight: 220,
      activeBottomTab: "budget",
      activeTerminalSessionId: null,
      settingsOpen: false,
      skillsMarketplaceOpen: false,
      rightPanelExpanded: false,
      totalBudgetPercent: 0.42,
      budgetBuckets: [{ name: "history", used: 42, limit: 100 }],
      lastUsage: { input: 80, ordinaryInput: 55, output: 10, cacheRead: 20, cacheWrite: 5, promptCacheTotal: 80, reasoning: 12 },
      usageTotals: { input: 180, ordinaryInput: 100, output: 30, cacheRead: 70, cacheWrite: 10, promptCacheTotal: 180, reasoning: 24, turns: 3 },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const resizeHandle = () => {
    const handle = screen.getByRole("separator", { name: "调整底部工具高度" });
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);
    handle.releasePointerCapture = vi.fn();
    return handle;
  };

  it.each(["pointerup", "pointercancel", "lostpointercapture"])("previews the latest height once per frame and commits on %s", end => {
    const { container } = render(<BottomDock />);
    const dock = container.querySelector<HTMLElement>(".mc-bottom-drawer")!;
    const handle = resizeHandle();
    const write = vi.spyOn(Storage.prototype, "setItem");
    const writes = () => write.mock.calls.filter(([key]) => key === "minicode.layout.dock-height");
    let tick: FrameRequestCallback | undefined;
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { tick = callback; return 42; });
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    fireEvent.pointerDown(handle, { pointerId: 8, clientY: 500 });
    for (const clientY of [460, 430, 390]) fireEvent.pointerMove(window, { pointerId: 8, clientY });
    fireEvent.pointerMove(window, { pointerId: 4, clientY: 0 });
    fireEvent.pointerUp(window, { pointerId: 4, clientY: 0 });
    expect(request).toHaveBeenCalledTimes(1);
    act(() => tick!(16));
    expect(dock.dataset.resizing).toBe("true");
    expect(dock.style.getPropertyValue("--mc-dock-drag-height")).toBe("330px");
    expect(handle.getAttribute("aria-valuenow")).toBe("330");
    expect(useAppStore.getState().dockHeight).toBe(220);
    fireEvent.pointerMove(window, { pointerId: 8, clientY: 365 });
    expect(writes()).toHaveLength(0);
    fireEvent(end === "lostpointercapture" ? handle : window, new PointerEvent(end, { pointerId: 8, clientY: 150 }));
    const expected = end === "pointerup" ? 520 : 355;
    expect(cancel).toHaveBeenCalledWith(42);
    expect(handle.releasePointerCapture).toHaveBeenCalledWith(8);
    expect(writes()).toEqual([["minicode.layout.dock-height", String(expected)]]);
    expect(useAppStore.getState().dockHeight).toBe(expected);
    expect(handle.getAttribute("aria-valuenow")).toBe(String(expected));
    expect(dock.style.getPropertyValue("--mc-dock-drag-height")).toBe("");
    expect(dock.dataset.resizing).toBeUndefined();
  });

  it("cancels a pending preview when the dock closes and ignores clicks without movement", () => {
    const { container } = render(<BottomDock />);
    const handle = resizeHandle();
    const write = vi.spyOn(Storage.prototype, "setItem");
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    fireEvent.pointerDown(handle, { pointerId: 5, clientY: 450 });
    fireEvent.pointerUp(window, { pointerId: 5, clientY: 0 });
    fireEvent.pointerDown(handle, { pointerId: 6, clientY: 450 });
    fireEvent.pointerMove(window, { pointerId: 6, clientY: 325 });
    act(() => useAppStore.setState({ dockCollapsed: true }));
    fireEvent.pointerUp(window, { pointerId: 6, clientY: 310 });
    expect(cancel).toHaveBeenCalledWith(0);
    expect(container.querySelector("[data-resizing]")).toBeNull();
    expect(useAppStore.getState().dockHeight).toBe(220);
    expect(write.mock.calls.some(([k]) => k === "minicode.layout.dock-height")).toBe(false);
  });

  it("shows provider prompt-cache stats in the budget tab", () => {
    const { container } = render(<BottomDock />);

    expect(screen.getByText("模型用量")).toBeTruthy();
    expect(container.textContent).toContain("普通输入 55 · 缓存读取 20 · 缓存写入 5 · 提示词总量 80 · 命中 25% · 会话提示词 180 / 命中 39% / 3 轮");
    expect(container.textContent).toContain("推理 12 / 会话 24");
    expect(screen.queryByRole("button", { name: "新建终端" })).toBeNull();
  });

  it("shows n/a when prompt usage exists but the provider reports no cache read", () => {
    useAppStore.setState({
      lastUsage: {
        input: 80,
        ordinaryInput: 80,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        promptCacheTotal: 80,
      },
      usageTotals: {
        input: 80,
        ordinaryInput: 80,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        promptCacheTotal: 80,
        turns: 1,
      },
    });
    const { container } = render(<BottomDock />);

    expect(container.textContent).toContain("普通输入 80 · 缓存读取 0 · 缓存写入 0 · 提示词总量 80 · 命中 n/a");
    expect(container.textContent).not.toContain("命中 0%");
  });

  it("keeps the floating drawer mounted but non-interactive while closed", () => {
    useAppStore.setState({ dockCollapsed: true, activeBottomTab: "terminal" });
    const { container } = render(<BottomDock />);

    const drawer = container.querySelector<HTMLElement>(".mc-bottom-drawer");
    expect(drawer?.dataset.open).toBe("false");
    expect(drawer?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByRole("button", { name: "终端" })).toBeNull();
  });

  it("lazily mounts terminal content in the bottom drawer", async () => {
    useAppStore.setState({ dockCollapsed: false, activeBottomTab: "terminal" });
    render(<BottomDock />);

    expect(await screen.findByText("终端面板")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭底部工具" }));

    await waitFor(() => expect(useAppStore.getState().dockCollapsed).toBe(true));
    expect(screen.getByText("终端面板").closest("[hidden]")).toBeTruthy();
  });

  it("preserves the first terminal surface across Output switches and closing the drawer", async () => {
    useAppStore.setState({ dockCollapsed: false, activeBottomTab: "terminal" });
    render(<BottomDock />);
    const surface = await screen.findByRole("textbox", { name: "终端阅读状态" });
    fireEvent.change(surface, { target: { value: "保留阅读位置" } });
    // W10VSC-02: Code BottomDock strictly renders the 4 VS Code tabs (no Git or Usage tabs).
    expect(screen.queryByRole("tab", { name: "Git" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "用量" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "输出" }));
    expect(surface.closest("[hidden]")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "终端" }));
    expect(screen.getByRole("textbox", { name: "终端阅读状态" })).toBe(surface);
    expect((surface as HTMLTextAreaElement).value).toBe("保留阅读位置");
    fireEvent.click(screen.getByRole("button", { name: "关闭底部工具" }));
    act(() => useAppStore.getState().openBottomTab("terminal"));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "终端阅读状态" })).toBe(surface));
  });

  it("shows an absent task budget without turning missing data into zero use", () => {
    useAppStore.setState({ budgetBuckets: [], totalBudgetPercent: 0 });
    render(<BottomDock />);
    expect(screen.getByText("暂无上下文数据")).toBeTruthy();
    expect(screen.queryByText("上下文占用：0.0%")).toBeNull();
    expect(screen.getByText("模型用量")).toBeTruthy();
  });

  it("keeps an opened terminal mounted when the containing main workspace is hidden", async () => {
    useAppStore.setState({ dockCollapsed: false, activeBottomTab: "terminal" });
    const { rerender } = render(<BottomDock />);
    const surface = await screen.findByRole("textbox", { name: "终端阅读状态" });
    rerender(<BottomDock visible={false} />);
    expect(surface.closest("[hidden]")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "终端" })).toBeNull();
    rerender(<BottomDock />);
    expect(screen.getByRole("textbox", { name: "终端阅读状态" })).toBe(surface);
  });

  it("retains the Code terminal while a chat terminal is opened in the hidden workspace", async () => {
    useAppStore.setState({ dockCollapsed: false, activeBottomTab: "terminal", rightPanelOpen: false });
    const { rerender } = render(<BottomDock />);
    const surface = await screen.findByRole("textbox", { name: "终端阅读状态" });
    fireEvent.change(surface, { target: { value: "preserved terminal scroll and selection" } });
    rerender(<BottomDock visible={false} />);
    act(() => useAppStore.setState({ rightPanelOpen: true, rightStackTab: "terminal" }));
    expect(surface.isConnected).toBe(true);
    expect(surface.closest("[hidden]")).toBeTruthy();
    act(() => useAppStore.setState({ rightPanelOpen: false }));
    rerender(<BottomDock />);
    expect(screen.getByRole("textbox", { name: "终端阅读状态" })).toBe(surface);
    expect((surface as HTMLTextAreaElement).value).toBe("preserved terminal scroll and selection");
  });

  it("keeps runtime activity out of the bottom drawer", () => {
    render(<BottomDock />);

    expect(screen.queryByRole("button", { name: "活动" })).toBeNull();
  });

  it("exposes an accessible keyboard-resizable split pane", () => {
    render(<BottomDock />);

    const separator = screen.getByRole("separator", { name: "调整底部工具高度" });
    expect(separator.getAttribute("tabindex")).toBe("0");
    expect(separator.getAttribute("aria-valuenow")).toBe("220");

    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(useAppStore.getState().dockHeight).toBe(240);
    fireEvent.keyDown(separator, { key: "Home" });
    expect(useAppStore.getState().dockHeight).toBe(180);
    fireEvent.keyDown(separator, { key: "End" });
    expect(useAppStore.getState().dockHeight).toBe(520);
  });

  it("hosts real terminal sessions beside code panels and creates from the shared plus", async () => {
    terminalFixtureCount = 2;
    useAppStore.setState({ activeBottomTab: "terminal", activeTerminalSessionId: "fixture-terminal-1", draft: "Keep bottom draft" });
    render(<BottomDock />);
    const first = await screen.findByRole("tab", { name: "终端 1", exact: true });
    const second = await screen.findByRole("tab", { name: "终端 2", exact: true });
    const sidebar = screen.getByTestId("bottom-terminal-sidebar");
    expect(sidebar.contains(first)).toBe(true);
    expect(sidebar.contains(second)).toBe(true);
    // W10FW2-07: static 终端 top-level tab remains intact alongside the 3 sibling Code tabs.
    expect(screen.getByRole("tab", { name: "终端", exact: true })).toBeTruthy();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(second.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "新建终端", exact: true }));
    expect(await screen.findByRole("tab", { name: "终端 3", exact: true })).toBeTruthy();
    expect(terminalCreateMock).toHaveBeenCalledOnce();
    expect(screen.getByRole("tab", { name: "问题", exact: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "输出", exact: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "调试控制台", exact: true })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Git", exact: true })).toBeNull();
    expect(screen.queryByRole("tab", { name: "用量", exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "终止终端" }));
    await waitFor(() => expect(terminalCloseMock).toHaveBeenCalledWith("fixture-terminal-3"));
    expect(useAppStore.getState()).toMatchObject({ activeBottomTab: "terminal", draft: "Keep bottom draft" });
  });

  it("W10FW2-07: enables New Terminal button once lazy TerminalPanel mounts even with zero initial sessions", async () => {
    terminalFixtureCount = 0;
    useAppStore.setState({ activeBottomTab: "terminal", activeTerminalSessionId: null });
    render(<BottomDock />);
    await screen.findByText("终端面板");
    const createBtn = screen.getByRole("button", { name: "新建终端", exact: true }) as HTMLButtonElement;
    await waitFor(() => expect(createBtn.disabled).toBe(false));
    fireEvent.click(createBtn);
    expect(terminalCreateMock).toHaveBeenCalledOnce();
  });

  it("routes focused terminal actions before the right panel and closes the drawer only after the last success", async () => {
    terminalFixtureCount = 2;
    terminalCloseMock.mockResolvedValueOnce(false).mockResolvedValue(true);
    useAppStore.setState({ activeBottomTab: "terminal", activeTerminalSessionId: "fixture-terminal-1", draft: "Keep bottom close draft" });
    render(<BottomDock />);
    await screen.findByRole("tab", { name: "终端 1", exact: true });
    const second = await screen.findByRole("tab", { name: "终端 2", exact: true });
    const surface = await screen.findByRole("textbox", { name: "终端阅读状态" });
    const otherPanelRoute = vi.fn();
    window.addEventListener("close-tab", otherPanelRoute);
    try {
      surface.focus(); fireEvent(window, new Event("next-tab"));
      expect(second.getAttribute("aria-selected")).toBe("true");
      fireEvent(window, new CustomEvent("close-tab", { detail: { browserTab: { id: "page", conversationId: "A" } } }));
      expect(terminalCloseMock).not.toHaveBeenCalled();
      expect(otherPanelRoute).toHaveBeenCalledOnce();
      otherPanelRoute.mockClear();
      surface.focus(); fireEvent(window, new Event("close-tab"));
      await waitFor(() => expect(terminalCloseMock).toHaveBeenCalledTimes(1));
      expect(second.getAttribute("aria-selected")).toBe("true");
      expect(useAppStore.getState().dockCollapsed).toBe(false);
      surface.focus(); fireEvent(window, new Event("close-tab"));
      await waitFor(() => expect(screen.queryByRole("tab", { name: "终端 2", exact: true })).toBeNull());
      expect(useAppStore.getState().activeTerminalSessionId).toBe("fixture-terminal-1");
      surface.focus(); fireEvent(window, new Event("close-tab"));
      await waitFor(() => expect(useAppStore.getState().dockCollapsed).toBe(true));
      expect(otherPanelRoute).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("Keep bottom close draft");
    } finally { window.removeEventListener("close-tab", otherPanelRoute); }
  });

  it("W8ED-12 & W8ED-14: exposes Code-mode maximize/restore toggle and avoids unrelated chat WS DebugLog in Debug tab", async () => {
    useAppStore.setState({ appMode: "code", dockCollapsed: false, activeBottomTab: "debug" });
    const { container } = render(<BottomDock />);
    const drawer = container.querySelector<HTMLElement>(".mc-bottom-drawer")!;
    expect(drawer.getAttribute("data-app-mode")).toBe("code");
    const maxBtn = screen.getByRole("button", { name: "最大化底部面板" });
    expect(maxBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(maxBtn);
    expect(drawer.getAttribute("data-maximized")).toBe("true");
    const restoreBtn = screen.getByRole("button", { name: "还原底部面板大小" });
    expect(restoreBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(restoreBtn);
    expect(drawer.getAttribute("data-maximized")).toBeNull();
    // Debug tab must never flash unrelated chat WS connection stats
    expect(screen.queryByText(/流式输出：/)).toBeNull();
  });

  it("W10CHK-08: hides BottomDock cleanly when desktop showBottomPanel preference is false", async () => {
    const listeners = new Set<(prefs: Record<string, unknown>) => void>();
    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        preferences: {
          get: async () => ({ showBottomPanel: false }),
          set: async (patch: Record<string, unknown>) => patch,
          onChanged: (fn: (prefs: Record<string, unknown>) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        },
      },
    } as never;

    try {
      useAppStore.setState({ appMode: "code", dockCollapsed: false, activeBottomTab: "terminal" });
      const { container } = render(<BottomDock />);
      await waitFor(() => expect(container.querySelector(".mc-bottom-drawer")?.getAttribute("data-open")).toBe("false"));

      act(() => {
        for (const listener of listeners) listener({ showBottomPanel: true });
      });
      await waitFor(() => expect(container.querySelector(".mc-bottom-drawer")?.getAttribute("data-open")).toBe("true"));
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });
});


describe("BottomDock measured composite overflow", () => {
  let availableWidth: number;
  let widths: Record<string, number>;
  const resizeCallbacks = new Set<() => void>();
  beforeEach(() => {
    availableWidth = 240;
    widths = { problems: 56, output: 56, debug: 92, terminal: 56 };
    resizeCallbacks.clear();
    terminalFixtureCount = 0;
    problemFixtureCount = null;
    terminalCreateMock.mockClear();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resizeCallbacks.add(callback); }
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      const width = this.classList.contains("mc-bottom-drawer-tabs") ? availableWidth
        : this.dataset.measureTab ? widths[this.dataset.measureTab] + (this.dataset.measureTab === "problems" && /[0-9]/.test(this.textContent ?? "") ? 20 : 0)
          : 0;
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 32, width, height: 32, toJSON: () => ({}) };
    });
    useAppStore.setState({ appMode: "code", dockCollapsed: false, activeBottomTab: "terminal", activeTerminalSessionId: null,
      dockHeight: 220, settingsOpen: false, skillsMarketplaceOpen: false, rightPanelExpanded: false, showBottomPanel: true,
      workingDirectory: "/overflow-workspace", previewServers: [], previewLaunchProcesses: [], livePreviewUrl: null, draft: "Keep overflow draft" });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const resize = (width: number) => act(() => { availableWidth = width; for (const callback of resizeCallbacks) callback(); });

  it("keeps the active terminal visible, opens hidden panels from the real menu, and leaves terminal actions usable", async () => {
    render(<BottomDock />);
    await screen.findByText("终端面板");
    const terminal = screen.getByRole("tab", { name: "终端", exact: true });
    expect(terminal.getAttribute("aria-selected")).toBe("true");
    expect(terminal.querySelector("svg")).toBeNull();
    expect(screen.queryByRole("tab", { name: "调试控制台" })).toBeNull();
    const create = screen.getByRole("button", { name: "新建终端", exact: true }) as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    expect(terminalCreateMock).toHaveBeenCalledOnce();
    const more = screen.getByRole("button", { name: "更多面板" });
    fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "更多面板" });
    expect(within(menu).getByRole("menuitemradio", { name: "调试控制台" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "调试控制台" }));
    const debug = screen.getByRole("tab", { name: "调试控制台" });
    expect(debug.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(debug));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: "最大化底部面板" })).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("Keep overflow draft");
  });

  it("remeasures after resizing and keyboard navigation selects hidden logical tabs", async () => {
    render(<BottomDock />);
    await screen.findByText("终端面板");
    resize(500);
    expect(screen.getAllByRole("tab").filter(tab => tab.id.startsWith("bottom-dock-tab-"))).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "更多面板" })).toBeNull();
    resize(200);
    const terminal = screen.getByRole("tab", { name: "终端", exact: true });
    expect(screen.queryByRole("tab", { name: "调试控制台" })).toBeNull();
    fireEvent.keyDown(terminal, { key: "ArrowLeft" });
    const debug = screen.getByRole("tab", { name: "调试控制台" });
    expect(debug.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(debug));
    act(() => { debug.focus(); window.dispatchEvent(new Event("next-tab")); });
    const restored = screen.getByRole("tab", { name: "终端", exact: true });
    await waitFor(() => expect(document.activeElement).toBe(restored));
    expect(restored.getAttribute("aria-selected")).toBe("true");
  });

  it("uses the native numeric badge menu label after its measured width changes", async () => {
    availableWidth = 160;
    problemFixtureCount = 99;
    useAppStore.setState({ activeBottomTab: "problems" });
    render(<BottomDock />);
    await screen.findByRole("tab", { name: "问题 99 个错误" });
    act(() => useAppStore.getState().openBottomTab("terminal"));
    await screen.findByText("终端面板");
    expect(screen.queryByRole("tab", { name: "问题 99 个错误" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多面板" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "问题 (99)" }));
    const problems = await screen.findByRole("tab", { name: "问题 99 个错误" });
    expect(problems.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("updates locale measurements and closes only the overflow menu on Escape", async () => {
    const view = render(<LanguageProvider locale="zh-CN"><BottomDock /></LanguageProvider>);
    await screen.findByText("终端面板");
    widths = { problems: 84, output: 72, debug: 112, terminal: 82 };
    view.rerender(<LanguageProvider locale="en-US"><BottomDock /></LanguageProvider>);
    const more = screen.getByRole("button", { name: "More panels" });
    fireEvent.keyDown(more, { key: "ArrowDown" });
    expect(screen.getByRole("menu", { name: "More panels" })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "Debug Console" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(useAppStore.getState().dockCollapsed).toBe(false);
    fireEvent.click(more);
    resize(600);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("button", { name: "More panels" })).toBeNull();
  });

  it("retains the cowork terminal presentation without an overflow menu", async () => {
    availableWidth = 10;
    terminalFixtureCount = 2;
    useAppStore.setState({ appMode: "cowork", activeTerminalSessionId: "fixture-terminal-1" });
    render(<BottomDock />);
    await screen.findByText("终端面板");
    const terminal = screen.getByRole("tab", { name: "终端", exact: true });
    expect(terminal.querySelector("svg")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "更多面板" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "输出" })).toBeNull();
    const first = await screen.findByRole("tab", { name: "终端 1", exact: true });
    const second = screen.getByRole("tab", { name: "终端 2", exact: true });
    first.focus(); fireEvent(window, new Event("next-tab"));
    expect(document.activeElement).toBe(second);
    expect(useAppStore.getState().activeTerminalSessionId).toBe("fixture-terminal-2");
    fireEvent(window, new Event("next-tab"));
    expect(document.activeElement).toBe(first);
    expect(useAppStore.getState().activeTerminalSessionId).toBe("fixture-terminal-1");
    fireEvent(window, new Event("previous-tab"));
    expect(document.activeElement).toBe(second);
    expect(useAppStore.getState().activeTerminalSessionId).toBe("fixture-terminal-2");
  });

  it("reserves 44px only when necessary and replaces a prefix item with an active item outside it", () => {
    const items = Object.entries(widths).map(([id, width]) => ({ id, width }));
    expect(selectVisiblePanelComposites(items, "terminal", 260)).toEqual(["problems", "output", "debug", "terminal"]);
    expect(selectVisiblePanelComposites(items, "terminal", 240)).toEqual(["problems", "output", "terminal"]);
    expect(selectVisiblePanelComposites(items, "debug", 240)).toEqual(["problems", "debug"]);
    expect(selectVisiblePanelComposites(items, "terminal", 100)).toEqual(["terminal"]);
  });
});
