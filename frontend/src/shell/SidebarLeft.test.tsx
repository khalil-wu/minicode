/* @vitest-environment jsdom */
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SidebarLeft } from "./SidebarLeft";
import { getSidebarCustomization, reorderSidebarDestinations, resetSidebarCustomization } from "./sidebar-customization";
import { closeCodeReview, getCodeReviewRoute } from "../lib/code-review-navigation";
import { HeaderBar } from "./HeaderBar";
import { LanguageProvider } from "../i18n";
import { useAppStore, waitEditorDraftRecovery } from "../stores";
import { sendClientCommand, sendClientCommandAwaitResult, sendConversationDeleteCommand } from "../protocol/ws-outbox";
import { openWorkspaceFolder } from "../workspace/open-workspace-folder";
import type { ChatMessage } from "../stores/types";
import { LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_DEFAULT_WIDTH } from "../stores/shared-helpers";
import { closeAutomations, getAutomationsPageState, publishSchedulerChange } from "../lib/automations-navigation";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";

function SidebarShellHeader() {
  const leftPanelOpen = useAppStore(state => state.leftSidebarWidth > 0);
  return <HeaderBar leftPanelAvailable leftPanelOpen={leftPanelOpen} rightPanelAvailable={false} rightPanelOpen={false}
    onToggleLeftPanel={() => useAppStore.getState().toggleLeftSidebar()} onToggleRightPanel={vi.fn()} />;
}
const renderSidebarShell = (props: { embedded?: boolean; onNavigate?: () => void } = {}) => render(<>
  <SidebarShellHeader />
  <SidebarLeft {...props} />
</>);
const chooseMode = (name: "代码" | "聊天") => {
  const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: name === "代码" ? "Code" : "MiniCode", exact: true }));
  return trigger;
};
const initialWindowWidth = window.innerWidth;
const sidebarPointer = (target: Element | Window, type: string, clientX: number, pointerId = 1, button = 0) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  fireEvent(target, event);
};

vi.mock("../protocol/ws-outbox", () => ({
  createClientCommandId: vi.fn(() => "test-client-command-id"),
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(async (_command, expectedCommand) => ({
    type: "command.result",
    command: expectedCommand,
    level: "success",
    message: "",
    data: {},
  })),
  commandResultSucceeded: (event: { level?: string }) => !["error", "failed"].includes(String(event.level || "")),
  sendConversationDeleteCommand: vi.fn(() => Promise.resolve(true)),
}));

const sidebarRuntime = vi.hoisted(() => vi.fn<() => { remoteHost: { kind: "wsl" } } | null>(() => null));
vi.mock("../desktop/runtime", () => ({
  desktop: () => null,
  runtime: sidebarRuntime,
  isDesktop: () => false,
  revealPath: vi.fn(),
}));

vi.mock("../workspace/open-workspace-folder", () => ({
  openWorkspaceFolder: vi.fn(),
}));

describe("SidebarLeft session status", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
    localStorage.removeItem("minicode.sidebar.conversations.state");
    localStorage.removeItem("minicode.sidebar.activityView");
    localStorage.removeItem("minicode.sidebar.organizeMode");
    localStorage.removeItem("minicode.sidebar.showProjectChatsInRecents");
    localStorage.removeItem("minicode.layout.left-width");
    localStorage.removeItem("minicode.layout.left-expanded-width");
    localStorage.removeItem("minicode.sidebar-customization.v1");
    resetSidebarCustomization();
    vi.mocked(sendClientCommand).mockClear();
    vi.mocked(sendClientCommandAwaitResult).mockClear();
    vi.mocked(openWorkspaceFolder).mockClear();
    useAppStore.setState({
      skillsMarketplaceOpen: false,
      pageNavigation: { activeRoot: "home", roots: {}, pending: null },
      settingsOpen: false,
      isConnected: false,
      pendingConversationSwitchId: null,
      appMode: "cowork",
      themeMode: "dark",
      leftSidebarWidth: 280,
      leftSidebarExpandedWidth: 280,
      conversationId: "conv-restored",
      conversationDirectory: null,
      conversations: [
        {
          id: "conv-restored",
          title: "Restored pending prompt",
          updatedAt: "2026-05-24T00:00:00.000Z",
        },
      ],
      conversationMessages: {},
      recentWorkspaces: [],
      conversationStreaming: {},
      messages: [],
      pendingApproval: null,
      approvalQueue: [],
      pendingDiffReview: null,
      diffReviewQueue: [],
      pendingAskUser: null,
      askUserQueue: [],
      runtimeSession: null,
      workingDirectory: "C:\\Desktop\\MiniCode",
    });
  });

  afterEach(() => {
    cleanup();
    window.innerWidth = initialWindowWidth;
  });

  describe("49173 floating sidebar", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      useAppStore.setState({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 260, reducedMotion: true,
        modelsOpen: false, rightPanelOpen: false, draft: "unsent draft" });
    });
    afterEach(() => {
      vi.useRealTimers();
      useAppStore.setState({ reducedMotion: false });
    });
    const move = (clientX: number) => {
      fireEvent.mouseMove(window, { clientX, clientY: 121 });
      act(() => vi.advanceTimersByTime(17));
    };

    it("opens only at the four-pixel edge, overlays the page and leaves the saved width untouched", () => {
      const { container } = render(<SidebarLeft />);
      const aside = container.querySelector<HTMLElement>(".mc-sidebar-left")!;
      const content = aside.querySelector(".mc-sidebar-mode-content");
      move(5);
      expect(aside.inert).toBe(true);
      move(4);
      expect(screen.getByTestId("app-shell-floating-left-panel")).toBe(aside);
      expect([aside.style.position, aside.style.width, aside.inert]).toEqual(["fixed", "260px", false]);
      move(260);
      expect(aside.inert).toBe(false);
      move(261);
      expect([aside.style.position, aside.style.width, aside.inert]).toEqual(["relative", "0px", true]);
      expect(aside.querySelector(".mc-sidebar-mode-content")).toBe(content);
      expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 260, draft: "unsent draft" });
      expect(localStorage.getItem("minicode.layout.left-width")).toBeNull();
    });

    it("uses the release point when pointer capture suppresses mouse events at both resize limits", () => {
      render(<SidebarLeft />);
      move(4);
      const aside = screen.getByTestId("app-shell-floating-left-panel");
      const handle = screen.getByRole("separator");
      // Preventing pointerdown on a captured separator suppresses compatibility
      // mousemove until the drag ends. The last hover sample is outside 240px.
      move(256);
      sidebarPointer(handle, "pointerdown", 256);
      sidebarPointer(window, "pointermove", 50);
      sidebarPointer(window, "pointerup", 50);
      expect([aside.style.width, aside.inert]).toEqual(["240px", false]);
      expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 240 });

      move(236);
      sidebarPointer(handle, "pointerdown", 236);
      sidebarPointer(window, "pointermove", 750);
      expect([aside.style.width, aside.inert]).toEqual(["520px", false]);
      sidebarPointer(window, "pointerup", 750);
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 520 });
      expect(document.body.classList.contains("layout-dragging")).toBe(false);
    });

    it("debounces the native toggle, keeps the panel under the pointer and pins without a second sidebar", () => {
      const { container } = render(<><HeaderBar nativeTitlebar leftPanelAvailable leftPanelOpen={false}
        rightPanelAvailable={false} rightPanelOpen={false}
        onToggleLeftPanel={() => useAppStore.getState().toggleLeftSidebar()} onToggleRightPanel={vi.fn()} /><SidebarLeft /></>);
      const trigger = container.querySelector("[data-app-shell-sidebar-trigger]")!;
      fireEvent.pointerOver(trigger);
      act(() => vi.advanceTimersByTime(99));
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      fireEvent.pointerOut(trigger);
      act(() => vi.advanceTimersByTime(120));
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      fireEvent.pointerOver(trigger);
      act(() => vi.advanceTimersByTime(100));
      const aside = screen.getByTestId("app-shell-floating-left-panel");
      move(124);
      expect(aside.inert).toBe(false);
      fireEvent.click(trigger);
      expect(useAppStore.getState().leftSidebarWidth).toBe(260);
      move(600);
      expect(aside.style.position).toBe("relative");
      expect(aside.inert).toBe(false);
      expect(container.querySelectorAll(".mc-sidebar-left")).toHaveLength(1);
    });

    it.each([/切换模式，当前模式：/, "打开个人资料菜单"])("retains %s across a portal and dismisses it on Escape", async label => {
      render(<SidebarLeft />);
      move(1);
      const aside = screen.getByTestId("app-shell-floating-left-panel");
      fireEvent.click(screen.getByRole("button", { name: label }));
      const menu = screen.getByRole("menu");
      move(480);
      expect(aside.inert).toBe(false);
      expect(menu.isConnected).toBe(true);
      await act(async () => { fireEvent.keyDown(menu, { key: "Escape" }); });
      expect(aside.inert).toBe(true);
      expect(menu.isConnected).toBe(false);
      expect(useAppStore.getState().leftSidebarWidth).toBe(0);
    });

    it("cancels More when the pointer leaves for Pinned before the preview commits", () => {
      render(<SidebarLeft />);
      move(1);
      const trigger = screen.getByRole("button", { name: "更多" });
      const mouse = (type: string) => Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType: "mouse" });
      fireEvent(trigger, mouse("pointerover"));
      act(() => {
        vi.advanceTimersByTime(200);
        // The hover timer has requested a preview but React has not mounted it.
        trigger.dispatchEvent(mouse("pointerout"));
      });
      act(() => vi.advanceTimersByTime(100));
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByRole("menu", { name: "更多" })).toBeNull();
    });

    const hoverMore = () => {
      const pointer = (target: Element, type: string, clientX: number, clientY = 121) => {
        const event = new MouseEvent(type, { bubbles: true, clientX, clientY });
        fireEvent(target, Object.assign(event, { pointerType: "mouse" }));
      };
      render(<SidebarLeft />);
      move(1);
      const panel = screen.getByTestId("app-shell-floating-left-panel");
      const trigger = within(panel).getByRole("button", { name: "更多" });
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 105, 244, 32));
      pointer(trigger, "pointerover", 251);
      act(() => vi.advanceTimersByTime(200));
      const menu = screen.getByRole("menu", { name: "更多" });
      vi.spyOn(menu, "getBoundingClientRect").mockReturnValue(new DOMRect(257, 100, 172, 78));
      const row = within(menu).getByRole("menuitem", { name: "定时任务" });
      return { panel, trigger, menu, row, pointer };
    };

    it("keeps More open for a slow crossing in either direction, then closes immediately off course", () => {
      const { panel, trigger, menu, row, pointer } = hoverMore();
      pointer(trigger, "pointerout", 253);
      act(() => vi.advanceTimersByTime(70));
      pointer(document.body, "pointermove", 254);
      act(() => vi.advanceTimersByTime(70));
      pointer(document.body, "pointermove", 256);
      act(() => vi.advanceTimersByTime(70));
      pointer(row, "pointermove", 270);
      move(270);
      act(() => vi.advanceTimersByTime(100));
      expect(menu.isConnected).toBe(true);
      expect(panel.inert).toBe(false);

      pointer(row, "pointerout", 256);
      act(() => vi.advanceTimersByTime(70));
      pointer(document.body, "pointermove", 254);
      act(() => vi.advanceTimersByTime(70));
      pointer(trigger, "pointermove", 250);
      move(250);
      act(() => vi.advanceTimersByTime(100));
      expect(menu.isConnected).toBe(true);
      pointer(trigger, "pointerout", 253);
      pointer(document.body, "pointermove", 254, 40);
      expect(menu.isConnected).toBe(false);
    });

    it("closes More after exactly 100ms idle in the gap and cancels tracking on re-entry", () => {
      const { trigger, menu, pointer } = hoverMore();
      pointer(trigger, "pointerout", 253);
      pointer(document.body, "pointermove", 254);
      pointer(trigger, "pointermove", 251);
      pointer(document.body, "pointermove", 254, 40);
      act(() => vi.advanceTimersByTime(100));
      expect(menu.isConnected).toBe(true);
      pointer(trigger, "pointerout", 253);
      act(() => vi.advanceTimersByTime(70));
      pointer(document.body, "pointermove", 255);
      act(() => vi.advanceTimersByTime(99));
      expect(menu.isConnected).toBe(true);
      act(() => vi.advanceTimersByTime(1));
      expect(menu.isConnected).toBe(false);
    });

    it.each(["keyboard", "pointer"])("keeps More open after %s interaction inside the preview", interaction => {
      const { row, menu, pointer } = hoverMore();
      if (interaction === "keyboard") fireEvent.keyDown(row, { key: "ArrowDown" });
      else pointer(row, "pointerdown", 270);
      pointer(row, "pointerout", 256);
      pointer(document.body, "pointermove", 254, 40);
      act(() => vi.advanceTimersByTime(100));
      expect(menu.isConnected).toBe(true);
    });

    it("retains the floating sidebar from a More preview until Customize is dismissed outside", async () => {
      const { panel, menu } = hoverMore();
      fireEvent.click(within(menu).getByRole("menuitem", { name: "自定义边栏" }));
      const dialog = screen.getByRole("dialog", { name: "自定义边栏" });
      expect(menu.isConnected).toBe(false);
      move(480);
      await act(async () => {});
      expect(panel.inert).toBe(false);
      const overlay = document.querySelector(".mc-sidebar-customize-overlay")!;
      await act(async () => { fireEvent.pointerDown(overlay); });
      expect(dialog.isConnected).toBe(false);
      expect(overlay.isConnected).toBe(false);
      expect(panel.inert).toBe(true);
      expect(useAppStore.getState().leftSidebarWidth).toBe(0);
    });

    it("hands the floating panel from More to the Scheduled context menu across the sidebar edge", async () => {
      render(<SidebarLeft />);
      move(1);
      const panel = screen.getByTestId("app-shell-floating-left-panel");
      const trigger = within(panel).getByRole("button", { name: "更多" });
      fireEvent.keyDown(trigger, { key: "Enter" });
      const row = screen.getByRole("menuitem", { name: "定时任务" });
      move(350);
      await act(async () => { fireEvent.contextMenu(row, { clientX: 350, clientY: 142 }); });
      expect(panel.inert).toBe(false);
      expect(row.isConnected).toBe(false);
      const read = screen.getByRole("menuitem", { name: "全部标记为已读" });
      expect(read).toHaveProperty("disabled", false);
      await act(async () => { fireEvent.keyDown(read, { key: "Escape" }); });
      expect(read.isConnected).toBe(false);
      expect(panel.inert).toBe(true);
      expect(useAppStore.getState().leftSidebarWidth).toBe(0);
    });

    it.each(["ContextMenu", "F10"])("opens Scheduled actions at the item edge with %s", key => {
      render(<SidebarLeft />);
      move(1);
      const more = screen.getByRole("button", { name: "更多" });
      fireEvent.keyDown(more, { key: "ArrowUp" });
      const scheduled = screen.getByRole("menuitem", { name: "定时任务" });
      fireEvent.keyDown(scheduled, { key, shiftKey: key === "F10", altKey: true });
      expect(scheduled.isConnected).toBe(true);
      fireEvent.keyDown(scheduled, { key, shiftKey: key === "F10" });
      expect(scheduled.isConnected).toBe(false);
      const action = screen.getByRole("menuitem", { name: "全部标记为已读" });
      fireEvent.keyDown(action, { key: "Escape" });
      expect(more).toBe(document.activeElement);
      expect(action.isConnected).toBe(false);
    });

    it("resizes and resets the floating width without moving or pinning the workspace", () => {
      render(<SidebarLeft />);
      move(0);
      const handle = screen.getByRole("separator");
      const aside = screen.getByTestId("app-shell-floating-left-panel");
      sidebarPointer(handle, "pointerdown", 260);
      move(336);
      sidebarPointer(window, "pointermove", 336);
      expect(aside.style.width).toBe("336px");
      expect(useAppStore.getState().leftSidebarWidth).toBe(0);
      sidebarPointer(window, "pointerup", 336);
      expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("336");
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("0");
      move(600);
      move(3);
      expect(aside.style.width).toBe("336px");
      const resetHandle = screen.getByRole("separator");
      expect(resetHandle.hasAttribute("data-mouse-ready")).toBe(true);
      fireEvent.click(resetHandle, { detail: 2 });
      expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 260 });
    });

    it("recognizes an in-window exit into native content without closing on unrelated renderer transitions", () => {
      const { container } = render(<><SidebarLeft /><div className="mc-browser-native-stage" /></>);
      const stage = container.querySelector<HTMLElement>(".mc-browser-native-stage")!;
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(450, 90, 450, 600));
      move(1);
      const aside = screen.getByTestId("app-shell-floating-left-panel");
      fireEvent.mouseOut(window, { clientX: 450, clientY: 28 });
      fireEvent.mouseOut(window, { clientX: 300, clientY: 120 });
      expect(aside.inert).toBe(false);
      fireEvent.mouseOut(window, { clientX: 450, clientY: 120 });
      expect(aside.inert).toBe(true);
    });

    it("honors window focus, outside mouseout, and settings and ignores embedded drawers", () => {
      const view = render(<SidebarLeft />);
      fireEvent.blur(window);
      move(1);
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      fireEvent.focus(window);
      expect(screen.getByTestId("app-shell-floating-left-panel")).toBeTruthy();
      fireEvent.mouseOut(window, { clientX: -1, clientY: 30 });
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      move(2);
      act(() => useAppStore.setState({ settingsOpen: true }));
      move(0);
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      act(() => useAppStore.setState({ settingsOpen: false, appMode: "code" }));
      move(2);
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      act(() => useAppStore.setState({ appMode: "cowork" }));
      view.rerender(<SidebarLeft embedded />);
      move(0);
      expect(screen.queryByTestId("app-shell-floating-left-panel")).toBeNull();
      expect(view.container.querySelector<HTMLElement>(".mc-sidebar-left")!.style.width).toBe("100%");
    });
  });

  it("keeps an already open extensions page open when its navigation item is clicked", () => {
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "skills" });
    render(<SidebarLeft />);
    const plugins = screen.getByRole("button", { name: "插件", exact: true });
    const skills = screen.getByRole("button", { name: "技能", exact: true });
    expect(plugins.querySelector("svg")?.dataset.sourceIcon).toBe("plugin-light-16");
    expect(skills.querySelector("svg")?.dataset.sourceIcon).toBe("skills-light-16");
    expect(skills.getAttribute("aria-current")).toBe("page");
    fireEvent.click(plugins);
    expect(plugins.getAttribute("aria-current")).toBe("page");
    expect(skills.hasAttribute("aria-current")).toBe(false);
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true);
    expect(useAppStore.getState().skillsMarketplaceTab).toBe("plugins");
  });

  it("uses declared installed-plugin icons in the current workspace and theme without guessing brands", async () => {
    const navigate = vi.fn();
    const fetchPlugins = vi.fn(async () => Response.json({ plugins: [
      { id: "local@team", name: "local", displayName: "Local Brand", path: "C:/plugins/local", marketplace: "team", enabled: false,
        iconVariant: "logo", iconVariants: ["logo", "logo-dark"] },
      { id: "remote@team", name: "remote", displayName: "Remote Brand", path: "C:/plugins/remote", marketplace: "team", enabled: true,
        iconUrl: "https://assets.example/plugin.png" },
      { id: "figma@team", name: "figma", path: "C:/plugins/plain", marketplace: "team", enabled: true },
    ] }));
    vi.stubGlobal("fetch", fetchPlugins);
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins", resolvedTheme: "light", draft: "keep plugin draft" });
    try {
      render(<SidebarLeft onNavigate={navigate} />);
      const local = await screen.findByRole("button", { name: "Local Brand", exact: true });
      const light = local.querySelector("img")!;
      const asset = new URL(light.src);
      expect(asset.pathname).toBe("/api/plugins/asset");
      expect(asset.searchParams.get("plugin_path")).toBe("C:/plugins/local");
      expect(asset.searchParams.get("workspace_root")).toBe("C:\\Desktop\\MiniCode");
      expect(asset.searchParams.get("variant")).toBe("logo");
      fireEvent.load(light);
      expect(light.hidden).toBe(false);
      const remote = screen.getByRole("button", { name: "Remote Brand", exact: true }).querySelector("img")!;
      expect(remote.src).toBe("https://assets.example/plugin.png");
      fireEvent.load(remote);
      expect(remote.hidden).toBe(false);
      const plain = screen.getByRole("button", { name: "figma", exact: true });
      expect(plain.querySelector("img")).toBeNull();
      expect(plain.querySelector(".brand-icon")?.getAttribute("data-brand")).toBe("generic");
      act(() => useAppStore.setState({ resolvedTheme: "dark" }));
      const dark = local.querySelector("img")!;
      expect(new URL(dark.src).searchParams.get("variant")).toBe("logo-dark");
      fireEvent.load(dark);
      expect(dark.hidden).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "技能", exact: true }));
      expect(screen.getByText("已安装", { exact: true })).toBeTruthy();
      expect(screen.queryByText("可用技能", { exact: true })).toBeNull();
      expect(screen.getByRole("button", { name: "Local Brand", exact: true })).toBe(local);
      fireEvent.click(local);
      expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceSelectedPluginId: "local@team", draft: "keep plugin draft" });
      expect(navigate).toHaveBeenCalledTimes(2);
      expect(fetchPlugins).toHaveBeenCalledOnce();
    } finally { cleanup(); vi.unstubAllGlobals(); }
  });

  it("W14A-HOLD-01 (W8FE1-16) toggles the activity list and bell together and exits via the bell", () => {
    useAppStore.setState({
      conversationId: "conv-act-1", draft: "Keep my draft",
      conversations: [{ id: "conv-act-1", title: "Attention chat", updatedAt: new Date().toISOString(), hasUnreadTurn: true }],
    });
    renderSidebarShell();
    const toggle = () => {
      const event = new CustomEvent("sidebar:toggle-activity-view", { cancelable: true });
      act(() => { window.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    };
    const bell = screen.getByRole("button", { name: "查看活动" });
    expect(screen.queryByTestId("sidebar-activity-heading")).toBeNull();
    toggle();
    expect(screen.getByTestId("sidebar-activity-heading")).toBeTruthy();
    expect(screen.getByRole("button", { name: "关闭活动视图" })).toBe(bell);
    expect(bell.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("minicode.sidebar.activityView")).toBe("true");
    fireEvent.click(bell);
    expect(screen.queryByTestId("sidebar-activity-heading")).toBeNull();
    expect(localStorage.getItem("minicode.sidebar.activityView")).toBe("false");
    toggle();
    expect(screen.getByTestId("sidebar-activity-heading")).toBeTruthy();
    toggle();
    expect(screen.queryByTestId("sidebar-activity-heading")).toBeNull();
    expect(bell.getAttribute("aria-pressed")).toBe("false");
    expect(useAppStore.getState().draft).toBe("Keep my draft");
  });

  it("uses the unified sidebar width and shows the filter artwork for its activity toggle", () => {
    useAppStore.setState({ leftSidebarWidth: 275, conversationId: "open", conversations: [
      { id: "other", title: "Unread chat", updatedAt: new Date().toISOString(), hasUnreadTurn: true },
    ] });
    const { container } = render(<SidebarLeft />);
    expect(container.querySelector<HTMLElement>(".mc-sidebar-left")!.style.width).toBe("275px");
    const filter = screen.getByRole("button", { name: "查看活动，有聊天需要关注" });
    expect(filter.querySelector('[data-source-icon="filter-badge-light-16"]')).toBeTruthy();
    fireEvent.click(filter);
    expect(filter.getAttribute("aria-pressed")).toBe("true");
    expect(filter.querySelector('[data-source-icon="filter-light-16"]')).toBeTruthy();
    fireEvent.click(filter);
    expect(filter.getAttribute("aria-pressed")).toBe("false");
  });

  it("marks the Codex activity toggle when another chat needs attention", () => {
    localStorage.removeItem("minicode.sidebar.activityView");
    useAppStore.setState({ conversationId: "open", conversations: [
      { id: "open", title: "Open chat", updatedAt: new Date().toISOString(), hasUnreadTurn: true },
      { id: "other", title: "Unread chat", updatedAt: new Date().toISOString(), hasUnreadTurn: true },
    ] });

    render(<SidebarLeft />);

    const toggle = screen.getByRole("button", { name: "查看活动，有聊天需要关注" });
    expect(toggle.querySelector('[data-source-icon="filter-badge-light-16"]')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "关闭活动视图" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "关闭活动视图" }).querySelector('[data-source-icon="filter-light-16"]')).toBeTruthy();
    localStorage.removeItem("minicode.sidebar.activityView");
  });

  it("shows activity and search hints with their current primary shortcuts and holds them until click or Escape", async () => {
    const { shortcutBindings, commandPaletteOpen, reducedMotion } = useAppStore.getState();
    const custom = { ...shortcutBindings, togglePriorityFilter: ["Mod+Shift+F", "Mod+Alt+U"], commandPalette: ["Mod+K", "Mod+J"] };
    useAppStore.setState({ shortcutBindings: custom, commandPaletteOpen: false, reducedMotion: false, conversationId: "active", conversations: [
      { id: "active", title: "Current", updatedAt: new Date().toISOString() },
      { id: "other", title: "Unread", updatedAt: new Date().toISOString(), hasUnreadTurn: true },
    ] });
    try {
      render(<SidebarLeft />);
      const bell = screen.getByRole("button", { name: "查看活动，有聊天需要关注" });
      expect(bell.hasAttribute("title")).toBe(false);
      fireEvent.pointerMove(bell, { pointerType: "mouse" });
      const hint = await screen.findByRole("tooltip");
      expect(hint.textContent).toBe("查看活动" + formatShortcutForDisplay("Mod+Shift+F"));
      expect(bell.getAttribute("aria-describedby")).toBe(hint.id);
      fireEvent.pointerDown(bell, { button: 0 });
      expect(screen.getByRole("tooltip")).toBe(hint);
      fireEvent.pointerUp(bell, { button: 0 });
      fireEvent.click(bell);
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(screen.getByRole("button", { name: "关闭活动视图" })).toBe(bell);
      expect(localStorage.getItem("minicode.sidebar.activityView")).toBe("true");
      fireEvent.pointerLeave(bell);
      fireEvent.pointerMove(bell, { pointerType: "mouse" });
      expect((await screen.findByRole("tooltip")).textContent).toBe("关闭活动视图" + formatShortcutForDisplay("Mod+Shift+F"));
      fireEvent.click(bell);
      const search = screen.getByRole("button", { name: "搜索" });
      expect(search.hasAttribute("title")).toBe(false);
      fireEvent.pointerMove(search, { pointerType: "mouse" });
      const searchHint = await screen.findByRole("tooltip");
      expect(searchHint.textContent).toBe("搜索" + formatShortcutForDisplay("Mod+K"));
      act(() => useAppStore.setState({ shortcutBindings: { ...custom, commandPalette: [] } }));
      expect(searchHint.textContent).toBe("搜索");
      expect(searchHint.querySelector("kbd")).toBeNull();
      fireEvent.keyDown(search, { key: "Escape" });
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.pointerLeave(search);
      fireEvent.pointerMove(search, { pointerType: "mouse" });
      expect((await screen.findByRole("tooltip")).textContent).toBe("搜索");
      fireEvent.pointerDown(search, { button: 2 });
      fireEvent.contextMenu(search);
      expect(screen.queryByRole("tooltip")).toBeNull();
      const searchMenu = screen.getByRole("menu", { name: "搜索" });
      expect(within(searchMenu).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["自定义边栏"]);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      fireEvent.keyDown(within(searchMenu).getByRole("menuitem", { name: "自定义边栏" }), { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      fireEvent.click(search);
      expect(useAppStore.getState().commandPaletteOpen).toBe(true);
      expect(localStorage.getItem("minicode.sidebar.activityView")).toBe("false");
    } finally {
      act(() => useAppStore.setState({ shortcutBindings, commandPaletteOpen, reducedMotion }));
    }
  });

  it("hides empty recent-session chrome", () => {
    useAppStore.setState({ conversations: [], conversationId: null });

    render(<SidebarLeft />);

    expect(screen.queryByText("最近会话")).toBeNull();
    expect(screen.queryByPlaceholderText("搜索会话")).toBeNull();
    expect(screen.queryByText("No sessions yet.")).toBeNull();
  });

  it("keeps the native sidebar keyboard gate closed and resets only on a second click", async () => {
    useAppStore.getState().setLeftSidebarWidth(320);
    const { container } = render(<SidebarLeft />);
    const handle = screen.getByRole("separator");
    const aside = container.querySelector<HTMLElement>(".mc-sidebar-left")!;
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    for (const name of ["tabindex", "aria-label", "aria-valuemin", "aria-valuemax", "aria-valuenow"]) expect(handle.hasAttribute(name)).toBe(false);
    for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"]) fireEvent.keyDown(handle, { key });
    fireEvent.click(handle, { detail: 2 });
    expect(aside.style.width).toBe("320px");
    fireEvent(handle, Object.assign(new MouseEvent("pointerover", { bubbles: true }), { pointerType: "mouse" }));
    await waitFor(() => expect(handle.dataset.mouseReady).toBe("true"));
    fireEvent.click(handle, { detail: 1 });
    fireEvent.doubleClick(handle);
    expect(aside.style.width).toBe("320px");
    fireEvent.click(handle, { detail: 2 });
    expect(useAppStore.getState().leftSidebarWidth).toBe(LEFT_SIDEBAR_DEFAULT_WIDTH);
    expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("260");
  });

  it("drags without transition lag and retains folder content when collapsed", async () => {
    useAppStore.setState({ leftSidebarWidth: 300, leftSidebarExpandedWidth: 300 });
    localStorage.setItem("minicode.layout.left-width", "300");
    localStorage.setItem("minicode.layout.left-expanded-width", "300");
    const { container } = render(<SidebarLeft />);
    const content = container.querySelector(".mc-sidebar-mode-content");
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = vi.fn();
    fireEvent(handle, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 300 }));
    fireEvent(handle, new MouseEvent("pointermove", { bubbles: true, clientX: 348 }));
    await waitFor(() => expect(useAppStore.getState().leftSidebarWidth).toBe(348));
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(300);
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("300");
    expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("300");
    expect(document.body.classList.contains("layout-dragging")).toBe(true);
    fireEvent(handle, new MouseEvent("pointerup", { bubbles: true, clientX: 348 }));
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("348");
    expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("348");
    act(() => useAppStore.getState().setLeftSidebarWidth(0));
    expect(content!.isConnected).toBe(true);
    expect(handle.isConnected).toBe(false);
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(348);
  });

  it("keeps pointer sizes and persistence in total panel units without an external rail", async () => {
    useAppStore.getState().setLeftSidebarWidth(340);
    const { container } = render(<SidebarLeft />);
    const aside = container.querySelector<HTMLElement>(".mc-sidebar-left")!;
    const handle = screen.getByRole("separator");
    expect(aside.style.width).toBe("340px");
    sidebarPointer(handle, "pointerdown", 340);
    sidebarPointer(window, "pointermove", 350);
    sidebarPointer(window, "pointerup", 350);
    expect(useAppStore.getState().leftSidebarWidth).toBe(350);
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("350");
    sidebarPointer(handle, "pointerdown", 350);
    sidebarPointer(window, "pointermove", 180);
    sidebarPointer(window, "pointerup", 180);
    expect(useAppStore.getState().leftSidebarWidth).toBe(LEFT_SIDEBAR_MIN_WIDTH);
    expect(aside.style.width).toBe(`${LEFT_SIDEBAR_MIN_WIDTH}px`);
    sidebarPointer(handle, "pointerdown", LEFT_SIDEBAR_MIN_WIDTH);
    sidebarPointer(window, "pointermove", 700);
    sidebarPointer(window, "pointerup", 700);
    expect(useAppStore.getState().leftSidebarWidth).toBe(520);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(useAppStore.getState().leftSidebarWidth).toBe(520);
    fireEvent(handle, Object.assign(new MouseEvent("pointerover", { bubbles: true }), { pointerType: "mouse" }));
    await waitFor(() => expect(handle.dataset.mouseReady).toBe("true"));
    fireEvent.click(handle, { detail: 2 });
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(260);
  });

  it.each(["pointercancel", "lostpointercapture"])("isolates a drag pointer and saves the last moved width on %s", endType => {
    useAppStore.getState().setLeftSidebarWidth(290);
    const { container } = render(<SidebarLeft />);
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);
    handle.releasePointerCapture = vi.fn();
    sidebarPointer(handle, "pointerdown", 290, 11, 1);
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
    sidebarPointer(handle, "pointerdown", 290, 11);
    sidebarPointer(handle, "pointerdown", 700, 12);
    sidebarPointer(window, "pointermove", 700, 12);
    sidebarPointer(window, "pointerup", 700, 12);
    expect(useAppStore.getState().leftSidebarWidth).toBe(290);
    expect(handle.setPointerCapture).toHaveBeenCalledTimes(1);
    sidebarPointer(window, "pointermove", 330, 11);
    expect(container.querySelector<HTMLElement>(".mc-sidebar-left")!.style.width).toBe("330px");
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("290");
    sidebarPointer(handle, endType, 999, 12);
    expect(document.body.classList.contains("layout-dragging")).toBe(true);
    if (endType === "lostpointercapture") {
      sidebarPointer(window, endType, 999, 11);
      expect(document.body.classList.contains("layout-dragging")).toBe(true);
    }
    sidebarPointer(endType === "lostpointercapture" ? handle : window, endType, 999, 11);
    expect(useAppStore.getState().leftSidebarWidth).toBe(330);
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("330");
    expect(handle.releasePointerCapture).toHaveBeenCalledWith(11);
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
  });

  it("delays mouse resizing for 150ms, cancels on leave and lets a pen drag immediately", () => {
    useAppStore.getState().setLeftSidebarWidth(290);
    render(<SidebarLeft />);
    const handle = screen.getByRole("separator");
    const target = handle.querySelector<HTMLElement>('[data-panel-resizer="vertical"]')!;
    const pointer = (type: string, pointerType = "mouse", clientX = 293) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX });
      fireEvent(target, Object.assign(event, { pointerId: 9, pointerType }));
    };
    vi.useFakeTimers();
    try {
      pointer("pointerover");
      act(() => { vi.advanceTimersByTime(149); });
      pointer("pointerdown");
      expect(handle.dataset.resizing).toBeUndefined();
      pointer("pointerout");
      act(() => { vi.advanceTimersByTime(150); });
      expect(handle.dataset.mouseReady).toBeUndefined();
      pointer("pointerover");
      act(() => { vi.advanceTimersByTime(150); });
      pointer("pointerdown");
      expect(handle.dataset.resizing).toBe("true");
      pointer("pointerup");
      pointer("pointerout");
      expect(handle.dataset.mouseReady).toBeUndefined();
      pointer("pointerdown", "pen");
      pointer("pointermove", "pen", 333);
      expect(useAppStore.getState().leftSidebarWidth).toBe(330);
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("290");
      pointer("pointerup", "pen", 333);
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("330");
    } finally { vi.useRealTimers(); }
  });

  it("grows the trailing resizer toward the left in RTL and keeps the final pointer position", () => {
    const root = document.documentElement;
    const direction = root.dir;
    try {
      useAppStore.getState().setLeftSidebarWidth(290);
      render(<SidebarLeft />);
      root.dir = "rtl";
      sidebarPointer(screen.getByRole("separator"), "pointerdown", 690);
      sidebarPointer(window, "pointermove", 650);
      expect(useAppStore.getState().leftSidebarWidth).toBe(330);
      sidebarPointer(window, "pointerup", 640);
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("340");
    } finally { root.dir = direction; }
  });

  it("coalesces a burst after the initial move and cancels the last preview on release", () => {
    useAppStore.getState().setLeftSidebarWidth(290);
    render(<SidebarLeft />);
    const handle = screen.getByRole("separator");
    const frames = new Map<number, FrameRequestCallback>();
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation(fn => { frames.set(0, fn); return 0; });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
    try {
      sidebarPointer(handle, "pointerdown", 290);
      for (const x of [310, 321, 324, 340]) sidebarPointer(window, "pointermove", x);
      expect(useAppStore.getState().leftSidebarWidth).toBe(310);
      expect(request).toHaveBeenCalledTimes(1);
      act(() => frames.get(0)!(16));
      expect(useAppStore.getState().leftSidebarWidth).toBe(340);
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("290");
      sidebarPointer(window, "pointermove", 369);
      sidebarPointer(window, "pointerup", 376);
      expect(frames.size).toBe(0);
      expect(useAppStore.getState().leftSidebarWidth).toBe(376);
      expect(localStorage.getItem("minicode.layout.left-width")).toBe("376");
    } finally { request.mockRestore(); cancel.mockRestore(); }
  });

  it("ends a stationary pointer gesture without a persistence rewrite", () => {
    useAppStore.getState().setLeftSidebarWidth(290);
    const write = vi.spyOn(Storage.prototype, "setItem");
    const view = render(<SidebarLeft />);
    const handle = screen.getByRole("separator");
    sidebarPointer(handle, "pointerdown", 290, 7);
    write.mockClear();
    sidebarPointer(window, "pointerup", 0, 7);
    expect(write).not.toHaveBeenCalled();
    expect(useAppStore.getState().leftSidebarWidth).toBe(290);
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
    view.unmount();
    write.mockRestore();
  });

  it("cleans up an unmounted drag without inventing a persistence receipt", () => {
    useAppStore.getState().setLeftSidebarWidth(290);
    const view = render(<SidebarLeft />);
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);
    handle.releasePointerCapture = vi.fn();
    sidebarPointer(handle, "pointerdown", 290, 44);
    sidebarPointer(window, "pointermove", 312, 44);
    expect(useAppStore.getState().leftSidebarWidth).toBe(312);
    view.unmount();
    sidebarPointer(window, "pointermove", 490, 44);
    sidebarPointer(window, "pointerup", 490, 44);
    expect(useAppStore.getState().leftSidebarWidth).toBe(312);
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(290);
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("290");
    expect(handle.releasePointerCapture).toHaveBeenCalledWith(44);
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
  });

  it("starts a sidebar drag from the total, then collapses and restores without losing its draft", async () => {
    useAppStore.getState().setLeftSidebarWidth(340);
    useAppStore.setState({ draft: "unified sidebar resize draft" });
    const { container } = render(<SidebarLeft />);
    const aside = container.querySelector<HTMLElement>(".mc-sidebar-left")!;
    const inner = container.querySelector<HTMLElement>(".mc-sidebar-left-inner")!;
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = vi.fn();
    fireEvent(handle, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 340 }));
    fireEvent(handle, new MouseEvent("pointermove", { bubbles: true, clientX: 380 }));
    await waitFor(() => expect(useAppStore.getState().leftSidebarWidth).toBe(380));
    expect(aside.style.width).toBe("380px");
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("340");
    fireEvent(handle, new MouseEvent("pointerup", { bubbles: true, clientX: 380 }));
    expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("380");
    fireEvent(handle, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 380 }));
    fireEvent(handle, new MouseEvent("pointermove", { bubbles: true, clientX: 120 }));
    await waitFor(() => expect(useAppStore.getState().leftSidebarWidth).toBe(LEFT_SIDEBAR_MIN_WIDTH));
    fireEvent(handle, new MouseEvent("pointermove", { bubbles: true, clientX: 119 }));
    await waitFor(() => expect(useAppStore.getState().leftSidebarWidth).toBe(0));
    fireEvent(handle, new MouseEvent("pointerup", { bubbles: true, clientX: 119 }));
    expect(aside.style.width).toBe("0px");
    expect(inner.isConnected).toBe(true);
    expect(inner.style.width).toBe("380px");
    act(() => useAppStore.getState().setLeftSidebarWidth(useAppStore.getState().leftSidebarExpandedWidth));
    expect(aside.style.width).toBe("380px");
    expect(useAppStore.getState().draft).toBe("unified sidebar resize draft");
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
  });

  it("keeps an embedded drawer at full width", () => {
    useAppStore.getState().setLeftSidebarWidth(340);
    const { container } = render(<SidebarLeft embedded />);
    expect(container.querySelector<HTMLElement>(".mc-sidebar-left")!.style.width).toBe("100%");
    expect(container.querySelector<HTMLElement>(".mc-sidebar-left-inner")!.style.width).toBe("100%");
    expect(screen.queryByRole("separator")).toBeNull();
    expect(useAppStore.getState().leftSidebarWidth).toBe(340);
  });

  it("collapses below half the minimum and retains the saved expanded width and draft", async () => {
    useAppStore.getState().setLeftSidebarWidth(300);
    useAppStore.setState({ draft: "unfinished resize draft" });
    const { container } = render(<SidebarLeft />);
    const content = container.querySelector(".mc-sidebar-mode-content");
    const handle = screen.getByRole("separator");
    handle.setPointerCapture = vi.fn();
    fireEvent(handle, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 300 }));
    fireEvent(handle, new MouseEvent("pointermove", { bubbles: true, clientX: 120 }));
    await waitFor(() => expect(useAppStore.getState().leftSidebarWidth).toBe(240));
    fireEvent(handle, new MouseEvent("pointermove", { bubbles: true, clientX: 119 }));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 300 }));
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("300");
    fireEvent(handle, new MouseEvent("pointerup", { bubbles: true, clientX: 119 }));
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("0");
    expect(localStorage.getItem("minicode.layout.left-expanded-width")).toBe("300");
    expect(content!.isConnected).toBe(true);
    expect(useAppStore.getState().draft).toBe("unfinished resize draft");
    expect(document.body.classList.contains("layout-dragging")).toBe(false);
  });

  it("reserves 240px for content and restores the saved width after a narrow viewport", () => {
    useAppStore.getState().setLeftSidebarWidth(520);
    const { container } = render(<SidebarLeft />);
    const aside = container.querySelector<HTMLElement>(".mc-sidebar-left")!;
    window.innerWidth = 600;
    fireEvent(window, new Event("resize"));
    expect(aside.style.width).toBe("360px");
    window.innerWidth = 479;
    fireEvent(window, new Event("resize"));
    expect(aside.style.width).toBe("240px");
    expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 520, leftSidebarExpandedWidth: 520 });
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("520");
    window.innerWidth = 1280;
    fireEvent(window, new Event("resize"));
    expect(aside.style.width).toBe("520px");
  });

  it("uses the actual workspace width as the workspace is resized", () => {
    let measured: ResizeObserverCallback;
    const observe = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { measured = callback; }
      observe = observe;
      disconnect() {}
    });
    useAppStore.getState().setLeftSidebarWidth(520);
    const { container } = render(<div className="mc-desktop-workspace"><SidebarLeft /></div>);
    const workspace = container.querySelector(".mc-desktop-workspace")!;
    expect(observe).toHaveBeenCalledWith(workspace);
    act(() => measured([{ target: workspace, contentRect: { width: 580 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(container.querySelector<HTMLElement>(".mc-sidebar-left")!.style.width).toBe("340px");
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("520");
  });

  it("uses the measured shell width while retaining the requested total", () => {
    let measured: ResizeObserverCallback;
    const observe = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { measured = callback; }
      observe = observe;
      disconnect() {}
    });
    useAppStore.getState().setLeftSidebarWidth(520);
    const { container } = render(<div className="mc-desktop-body"><div className="mc-desktop-workspace"><SidebarLeft /></div></div>);
    const workspace = container.querySelector(".mc-desktop-workspace")!;
    expect(observe).toHaveBeenCalledWith(workspace);
    act(() => measured([{ target: workspace, contentRect: { width: 600 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(screen.getByRole("separator").hasAttribute("aria-valuenow")).toBe(false);
    expect(container.querySelector<HTMLElement>(".mc-sidebar-left")!.style.width).toBe("360px");
    expect(localStorage.getItem("minicode.layout.left-width")).toBe("520");
    expect(useAppStore.getState().leftSidebarExpandedWidth).toBe(520);
    vi.unstubAllGlobals();
  });

  it("opens the brand mode menu and retains the conversation and draft", () => {
    useAppStore.setState({ draft: "unfinished brand draft" });
    render(<SidebarLeft />);
    const navigation = screen.getByRole("navigation", { name: "工作区导航" });
    expect(within(navigation).getByRole("button", { name: "新聊天" })).toBeTruthy();
    expect(within(navigation).queryByRole("button", { name: "搜索" })).toBeNull();
    expect(screen.getByRole("button", { name: "搜索" }).closest(".mc-sidebar-heading")).toBeTruthy();
    expect(screen.getByRole("button", { name: "搜索" }).getAttribute("aria-haspopup")).toBe("dialog");
    expect(screen.getByRole("button", { name: "添加新项目" }).closest(".mc-sidebar-project-heading")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "切换项目" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /切换模式，当前模式：/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Code" }));
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", conversationId: "conv-restored", draft: "unfinished brand draft" });
    expect(screen.queryByRole("tablist", { name: "工作模式" })).toBeNull();
    expect(screen.queryByLabelText("MiniCode · 切换工作模式")).toBeNull();
  });

  it("moves the brand menu focus in the actual arrow direction without changing the draft", () => {
    useAppStore.setState({ draft: "Unsent keyboard navigation draft", appMode: "cowork" });
    render(<SidebarLeft />);
    fireEvent.click(screen.getByRole("button", { name: /切换模式，当前模式：/ }));
    const menu = screen.getByRole("menu", { name: "工作模式" });
    const chat = within(menu).getByRole("menuitem", { name: "MiniCode", exact: true });
    const code = within(menu).getByRole("menuitem", { name: "Code", exact: true });
    expect(document.activeElement).toBe(chat);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    // RSO8.lM → pVJk.W does not wrap at either boundary.
    expect(document.activeElement).toBe(chat);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(code);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(code);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(chat);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(code);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(chat);
    expect(useAppStore.getState().draft).toBe("Unsent keyboard navigation draft");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "工作模式" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /切换模式，当前模式：/ }));
  });

  it("opens the mode surface on primary press and closes it on a repeat press without reopening on click", () => {
    render(<SidebarLeft />);
    const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
    fireEvent.pointerDown(trigger, { button: 2 });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: true });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(fireEvent.pointerDown(trigger, { button: 0 })).toBe(false);
    const menu = screen.getByRole("menu", { name: "工作模式" });
    expect(document.activeElement).toBe(menu);
    fireEvent.pointerUp(trigger, { button: 0 });
    fireEvent.click(trigger, { detail: 1 });
    expect(document.activeElement).toBe(menu);
    expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "MiniCode" }));
    fireEvent.pointerDown(trigger, { button: 0 });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.mouseDown(trigger);
    fireEvent.pointerUp(trigger, { button: 0 });
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("aria-controls")).toBe(false);
  });

  it.each(["ArrowDown", "Enter", " "])("opens the first mode with %s and keeps keyboard focus inside the menu", key => {
    useAppStore.setState({ appMode: "code" });
    render(<SidebarLeft />);
    const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
    fireEvent.keyDown(trigger, { key, isComposing: true });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(fireEvent.keyDown(trigger, { key })).toBe(false);
    const menu = screen.getByRole("menu", { name: "工作模式" });
    const chat = within(menu).getByRole("menuitem", { name: "MiniCode" });
    const code = within(menu).getByRole("menuitem", { name: "Code" });
    expect(document.activeElement).toBe(chat);
    expect(code.getAttribute("aria-current")).toBe("true");
    expect(chat.querySelector("svg")).toBeNull();
    expect(code.querySelectorAll("svg")).toHaveLength(1);
    expect(fireEvent.keyDown(chat, { key: "Tab" })).toBe(false);
    expect(fireEvent.keyDown(chat, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(chat);
    fireEvent.keyDown(chat, { key: "PageDown" });
    expect(document.activeElement).toBe(code);
    fireEvent.keyDown(code, { key: "PageUp" });
    expect(document.activeElement).toBe(chat);
    fireEvent.keyDown(chat, { key: "c" });
    expect(document.activeElement).toBe(code);
    fireEvent.keyDown(code, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(useAppStore.getState().appMode).toBe("code");
  });

  it("tracks mouse movement without resetting the focused mode on a sidebar rerender", () => {
    const { rerender } = render(<SidebarLeft />);
    const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
    fireEvent.pointerDown(trigger, { button: 0 });
    const menu = screen.getByRole("menu", { name: "工作模式" });
    const code = within(menu).getByRole("menuitem", { name: "Code" });
    fireEvent.pointerMove(code, { pointerType: "mouse" });
    expect(document.activeElement).toBe(code);
    rerender(<SidebarLeft />);
    expect(document.activeElement).toBe(code);
    fireEvent.pointerLeave(code, { pointerType: "mouse" });
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(code);
    fireEvent.mouseDown(screen.getByRole("button", { name: "搜索" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("selects the row under a drag release exactly once and keeps the destination focus", () => {
    const onNavigate = vi.fn(() => screen.getByRole("textbox", { name: "Destination" }).focus());
    render(<><SidebarLeft onNavigate={onNavigate} /><input aria-label="Destination" /></>);
    fireEvent.pointerDown(screen.getByRole("button", { name: /切换模式，当前模式：/ }), { button: 0 });
    const chat = screen.getByRole("menuitem", { name: "MiniCode" });
    const code = screen.getByRole("menuitem", { name: "Code" });
    fireEvent.pointerDown(chat, { button: 0 });
    fireEvent.pointerMove(code, { pointerType: "mouse" });
    fireEvent.pointerUp(code, { button: 0 });
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Destination" }));
    expect(useAppStore.getState().appMode).toBe("code");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps restored task status in the real conversation list without the removed activity button", () => {
    const now = new Date();
    useAppStore.setState({ rightStackTab: "tasks", draft: "unfinished activity draft", currentModel: "selected-model",
      currentProvider: "selected-provider", effortLevel: "high",
      runtimeSession: {
        active_conversation_id: "conv-restored",
        pending_approval_count: 1,
        pending_approvals: [{ request_id: "activity-input", type: "control_request", subtype: "elicitation", conversation_id: "conv-waiting" }],
      },
      recentWorkspaces: [{ path: "C:\\Desktop\\MiniCode", name: "MiniCode", projectType: "node", lastOpened: 1 }],
      conversations: [
        { id: "conv-restored", title: "Main task", updatedAt: now.toISOString(), workspaceRoot: "C:\\Desktop\\MiniCode", summary: "Recorded task summary" },
        { id: "conv-waiting", title: "Waiting task", updatedAt: "2026-01-01T00:00:00Z" },
      ],
    });
    const before = useAppStore.getState();
    const onNavigate = vi.fn();
    render(<SidebarLeft embedded onNavigate={onNavigate} />);
    expect(screen.getByRole("region", { name: "工作区 MiniCode" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看任务状态" })).toBeNull();
    expect(screen.queryByRole("button", { name: "返回项目与最近" })).toBeNull();
    expect(within(screen.getByRole("region", { name: "最近" })).getByText("Waiting task")).toBeTruthy();
    expect(screen.getByLabelText("等待回复")).toBeTruthy();
    const after = useAppStore.getState();
    expect(after.rightStackTab).toBe("tasks");
    expect(after.conversationId).toBe(before.conversationId);
    expect(after.messages).toBe(before.messages);
    expect(after.appMode).toBe(before.appMode);
    expect(after.draft).toBe(before.draft);
    expect(after.currentModel).toBe(before.currentModel);
    expect(after.currentProvider).toBe(before.currentProvider);
    expect(after.effortLevel).toBe(before.effortLevel);
    expect(after.mcpServers).toBe(before.mcpServers);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "工作区 MiniCode" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "最近" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "优先事项" })).toBeNull();
  });

  it("marks the active session as waiting from restored runtime pending state", () => {
    useAppStore.setState({
      runtimeSession: {
        pending_approval_count: 1,
        pending_approvals: [{ request_id: "ask-1", type: "control_request", subtype: "elicitation" }],
      },
    });

    render(<SidebarLeft />);

    expect(screen.getByText("Restored pending prompt")).toBeTruthy();
    expect(screen.getByText("等待回复")).toBeTruthy();
    expect(screen.queryByText("当前筛选下暂无会话")).toBeNull();
  });

  it("marks the owning inactive session as waiting from restored runtime pending state", () => {
    useAppStore.setState({
      conversationId: "conv-active",
      conversations: [
        {
          id: "conv-active",
          title: "Active session",
          updatedAt: "2026-05-24T00:00:00.000Z",
        },
        {
          id: "conv-waiting",
          title: "Waiting inactive session",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      ],
      runtimeSession: {
        active_conversation_id: "conv-active",
        pending_approval_count: 1,
        pending_approvals: [{
          request_id: "ask-inactive",
          type: "control_request",
          subtype: "elicitation",
          conversation_id: "conv-waiting",
        }],
      },
    });

    render(<SidebarLeft />);

    expect(screen.getByText("Waiting inactive session")).toBeTruthy();
    expect(screen.getByText("等待回复")).toBeTruthy();
    expect(screen.getByText("Active session")).toBeTruthy();
    expect(screen.queryByText("当前筛选下暂无会话")).toBeNull();
  });

  it("marks conversations waiting when their local prompt is queued behind another conversation", () => {
    useAppStore.setState({
      conversationId: "conv-active",
      conversations: [
        {
          id: "conv-active",
          title: "Active question",
          updatedAt: "2026-05-24T00:00:00.000Z",
        },
        {
          id: "conv-waiting",
          title: "Queued review",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      ],
      pendingAskUser: {
        requestId: "ask-active",
        conversationId: "conv-active",
        question: "Continue?",
      },
      diffReviewQueue: [{
        requestId: "diff-waiting",
        conversationId: "conv-waiting",
        diff: "+queued",
      }],
    });

    render(<SidebarLeft />);

    expect(screen.getByText("Active question")).toBeTruthy();
    expect(screen.getByText("Queued review")).toBeTruthy();
    expect(screen.getByText("等待回复")).toBeTruthy();
    expect(screen.getByText("等待审阅")).toBeTruthy();
  });

  it("offers native deletion without mutating the conversation merely by opening its menu", () => {
    render(<SidebarLeft />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Restored pending prompt" }));
    expect(screen.getByRole("menuitem", { name: "删除" })).toBeTruthy();
    expect(sendConversationDeleteCommand).not.toHaveBeenCalled();
    expect(useAppStore.getState().conversations.map((c) => c.id)).toContain("conv-restored");
    expect(screen.getByText("Restored pending prompt")).toBeTruthy();
  });

  it("keeps project navigation in place when Code opens from the brand menu", () => {
    useAppStore.setState({
      appMode: "cowork",
      workingDirectory: "",
    });

    renderSidebarShell();

    chooseMode("代码");

    expect(openWorkspaceFolder).not.toHaveBeenCalled();
    expect(useAppStore.getState().appMode).toBe("code");
    expect(document.querySelector('.mc-sidebar-mode-content')?.getAttribute("data-mode")).toBe("code");
    expect(screen.queryByRole("button", { name: "项目文件" })).toBeNull();
    expect(screen.queryByRole("button", { name: "返回会话" })).toBeNull();
    expect(screen.getByText("Restored pending prompt")).toBeTruthy();
  });

  it("preserves project folders, expansion and the same list through code/chat switches", () => {
    useAppStore.setState({
      recentWorkspaces: [{ path: "C:\\Desktop\\MiniCode", name: "MiniCode", projectType: "node", lastOpened: 1 }],
      conversations: [{ id: "conv-restored", title: "Project chat", workspaceRoot: "C:\\Desktop\\MiniCode", updatedAt: "2026-10-05T00:00:00Z" }],
      draft: "Keep the draft",
    });
    renderSidebarShell();
    const project = screen.getByRole("region", { name: "工作区 MiniCode" });
    const folder = within(project).getByRole("button", { name: "MiniCode", exact: true });
    const list = screen.getByTestId("conversation-list");
    fireEvent.click(folder);
    list.scrollTop = 84;
    fireEvent.scroll(list);
    chooseMode("代码");
    expect(useAppStore.getState()).toMatchObject({ leftSidebarWidth: 0, leftSidebarExpandedWidth: 280 });
    expect(screen.queryByRole("region", { name: "工作区 MiniCode" })).toBeNull();
    expect(project.isConnected).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(screen.getByRole("region", { name: "工作区 MiniCode" })).toBe(project);
    expect(folder.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("conversation-list")).toBe(list);
    chooseMode("聊天");
    expect(screen.getByRole("region", { name: "工作区 MiniCode" })).toBe(project);
    expect(list.scrollTop).toBe(84);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-restored", draft: "Keep the draft" });
    expect(screen.queryByText("普通任务")).toBeNull();
  });

  it("returns to conversations through the brand mode menu", () => {
    useAppStore.setState({ appMode: "code" });
    renderSidebarShell();

    const choice = chooseMode("聊天");

    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(choice.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Restored pending prompt")).toBeTruthy();
  });

  it("completes embedded sidebar navigation through its actual mode menu", () => {
    const onNavigate = vi.fn();
    useAppStore.setState({ appMode: "code" });

    renderSidebarShell({ embedded: true, onNavigate });
    chooseMode("聊天");

    expect(onNavigate).toHaveBeenCalledOnce();
    expect(screen.getByText("Restored pending prompt")).toBeTruthy();
  });

  it("uses one brand mode menu and retains the selected mode when reopened", () => {
    const { container } = renderSidebarShell();
    expect(screen.queryByRole("tablist", { name: "工作模式" })).toBeNull();
    expect(container.querySelector(".mc-header-mode-switch")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "应用导航" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /切换模式，当前模式：/ })).toHaveLength(1);
    expect(container.querySelector(".mc-sidebar-left")!.querySelector('[role="tablist"]')).toBeNull();
    chooseMode("代码");
    expect(useAppStore.getState().appMode).toBe("code");
    expect(screen.queryByRole("button", { name: /切换模式，当前模式：/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    fireEvent.click(screen.getByRole("button", { name: /切换模式，当前模式：/ }));
    expect(screen.getByRole("menuitem", { name: "Code", exact: true }).getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: "MiniCode", exact: true }));
    expect(useAppStore.getState().appMode).toBe("cowork");
  });

  it.each(["代码", "协作"] as const)("closes the pointer-selected mode menu before opening %s without taking destination focus", (label) => {
    useAppStore.setState({ appMode: label === "代码" ? "cowork" : "code", draft: "Retain the mode-switch draft" });
    const onNavigate = vi.fn(() => {
      expect(screen.queryByRole("menu", { name: "工作模式" })).toBeNull();
      screen.getByRole("textbox", { name: "Mode destination" }).focus();
    });
    render(<><SidebarLeft onNavigate={onNavigate} /><input aria-label="Mode destination" /></>);
    const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
    fireEvent.click(trigger);
    const option = screen.getByRole("menuitem", { name: label === "代码" ? "Code" : "MiniCode", exact: true });
    fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 });
    fireEvent.click(option, { detail: 1 });
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Mode destination" }));
    expect(useAppStore.getState()).toMatchObject({ appMode: label === "代码" ? "code" : "cowork", draft: "Retain the mode-switch draft" });
  });

  it.each(["Enter", " "])("restores the header sidebar toggle after keyboard Code entry with %s following a pointer gesture", (key) => {
    renderSidebarShell();
    const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
    fireEvent.click(trigger);
    const option = screen.getByRole("menuitem", { name: "Code", exact: true });
    fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 });
    act(() => option.focus());
    fireEvent.keyDown(option, { key });
    fireEvent.keyUp(option, { key });
    fireEvent.click(option, { detail: 0 });
    expect(screen.queryByRole("menu", { name: "工作模式" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(trigger.closest(".mc-sidebar-left")?.getAttribute("aria-hidden")).toBe("true");
    expect(useAppStore.getState().appMode).toBe("code");
  });

  it("keeps IME keys inside the mode picker and restores focus only on explicit Escape", () => {
    render(<SidebarLeft />);
    const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
    fireEvent.click(trigger);
    const current = document.activeElement!;
    const outside = vi.fn();
    document.addEventListener("keydown", outside);
    try {
      fireEvent.keyDown(current, { key: "Escape", isComposing: true });
      fireEvent.keyDown(current, { key: "Escape", keyCode: 229 });
      expect(outside).not.toHaveBeenCalled();
      fireEvent.keyDown(current, { key: "Process" });
      fireEvent.keyDown(current, { key: "ArrowDown", keyCode: 229 });
      expect(screen.getByRole("menu", { name: "工作模式" })).toBeTruthy();
      expect(document.activeElement).toBe(current);

      const preventedEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      preventedEsc.preventDefault();
      act(() => { current.dispatchEvent(preventedEsc); });
      expect(screen.getByRole("menu", { name: "工作模式" })).toBeTruthy();
      expect(document.activeElement).toBe(current);

      outside.mockClear();
      fireEvent.keyDown(current, { key: "Escape" });
      expect(screen.queryByRole("menu", { name: "工作模式" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(outside).not.toHaveBeenCalled();
    } finally { document.removeEventListener("keydown", outside); }
    fireEvent.click(trigger);
    const search = screen.getByRole("button", { name: "搜索", exact: true });
    act(() => search.focus());
    expect(screen.queryByRole("menu", { name: "工作模式" })).toBeNull();
    expect(document.activeElement).toBe(search);
  });

  it.each(["Enter", " "])("restores the mounted chat sidebar control after leaving the native Code header with %s", key => {
    useAppStore.getState().setAppMode("code");
    const NativeHeader = () => {
      const code = useAppStore(state => state.appMode === "code");
      const leftPanelOpen = useAppStore(state => state.leftSidebarWidth > 0);
      return <HeaderBar nativeTitlebar leftPanelAvailable leftPanelOpen={leftPanelOpen}
        leftPanelControls={code ? "workbench-code-explorer" : "sidebar-left"}
        rightPanelAvailable={false} rightPanelOpen={false}
        onToggleLeftPanel={() => useAppStore.getState().toggleLeftSidebar()} onToggleRightPanel={vi.fn()} />;
    };
    render(<><NativeHeader /><SidebarLeft /></>);
    const trigger = screen.getByRole("button", { name: "切换工作模式" });
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    const destination = screen.getByRole("menuitem", { name: "MiniCode", exact: true });
    expect(document.activeElement).toBe(destination);
    fireEvent.keyDown(destination, { key });
    fireEvent.keyUp(destination, { key });
    fireEvent.click(destination, { detail: 0 });
    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(screen.queryByRole("menu", { name: "工作模式" })).toBeNull();
    expect(trigger.isConnected).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "收起左侧栏" }));
  });

  it.each(["mode", "profile"])("retires the %s portal when its sidebar closes without reopening it later", menu => {
    useAppStore.setState({ leftSidebarWidth: LEFT_SIDEBAR_DEFAULT_WIDTH });
    render(<SidebarLeft />);
    fireEvent.click(screen.getByRole("button", { name: menu === "mode" ? /切换模式，当前模式：/ : "打开个人资料菜单" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    act(() => useAppStore.getState().setLeftSidebarWidth(0));
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => useAppStore.getState().setLeftSidebarWidth(LEFT_SIDEBAR_DEFAULT_WIDTH));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: menu === "mode" ? /切换模式，当前模式：/ : "打开个人资料菜单" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps settings in the persistent sidebar footer", () => {
    useAppStore.setState({ settingsOpen: false });
    render(<SidebarLeft />);

    const profile = screen.getByRole("button", { name: "打开个人资料菜单" });
    expect(profile.closest(".mc-sidebar-footer")).toBeTruthy();
    fireEvent.click(profile);
    expect(useAppStore.getState().settingsOpen).toBe(false);
    fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
    expect(useAppStore.getState().settingsOpen).toBe(true);
  });

  it("keeps appearance in Settings and omits the removed footer theme toggle", () => {
    render(<SidebarLeft />);
    expect(screen.queryByRole("button", { name: "切换到浅色模式" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换到深色模式" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general" });
    expect(useAppStore.getState().themeMode).toBe("dark");
  });

  it("keeps task, scheduled, plugin, project and profile navigation in the real sidebar", () => {
    render(<SidebarLeft />);
    const nav = screen.getByRole("navigation", { name: "工作区导航" });
    expect(within(nav).getByRole("button", { name: "新聊天" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "搜索", exact: true })).toBeTruthy();
    expect(screen.getByText("Restored pending prompt")).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开个人资料菜单" }).closest(".mc-sidebar-footer")).toBeTruthy();
    expect(within(nav).getByRole("button", { name: "插件", exact: true })).toBeTruthy();
    expect(within(nav).queryByRole("button", { name: "定时任务", exact: true })).toBeNull();
    expect(within(nav).queryByRole("button", { name: "项目", exact: true })).toBeNull();
    expect(screen.getByRole("region", { name: "项目" })).toBeTruthy();
    const more = within(nav).getByRole("button", { name: "更多", expanded: false });
    expect(more.hasAttribute("data-sidebar-cycle-item")).toBe(false);
    expect(more.querySelector("svg")?.dataset.sourceIcon).toBe("circle-grid-2x2-light-16");
    fireEvent.keyDown(more, { key: "ArrowUp" });
    const menu = screen.getByRole("menu", { name: "更多" });
    expect(more.getAttribute("aria-controls")).toBe(menu.id);
    expect(within(menu).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["定时任务", "自定义边栏"]);
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "自定义边栏" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(more);
    expect(menu.isConnected).toBe(false);
  });

  it.each([
    ["zh-CN", "代码审查"], ["en-US", "Code Review"],
  ] as const)("opens and leaves the registered work-mode review route with %s", (locale, label) => {
    useAppStore.setState({ appMode: "cowork", conversationId: null, isConnected: false });
    const navigate = vi.fn();
    render(<LanguageProvider locale={locale}><SidebarLeft embedded onNavigate={navigate} /></LanguageProvider>);
    const action = () => screen.queryByRole("button", { name: label, exact: true });
    expect(action()).toBeNull();
    act(() => useAppStore.setState({ isConnected: true }));
    expect(action()?.querySelector("svg")?.dataset.sourceIcon).toBe("pull-request-open-light-16");
    try {
      fireEvent.click(action()!);
      expect(navigate).toHaveBeenCalledOnce();
      expect(getCodeReviewRoute()).toMatchObject({ open: true, view: "workspace", prRef: null });
      expect(action()?.getAttribute("aria-current")).toBe("page");
      expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.create" }));
    } finally {
      act(closeCodeReview);
    }
    expect(action()?.hasAttribute("aria-current")).toBe(false);
    act(() => useAppStore.setState({ appMode: "code" }));
    expect(action()).toBeNull();
  });

  it("keeps review out of the WSL sidebar even when the workspace is connected", () => {
    useAppStore.setState({ appMode: "cowork", isConnected: true });
    sidebarRuntime.mockReturnValue({ remoteHost: { kind: "wsl" } });
    try {
      render(<SidebarLeft />);
      expect(screen.queryByRole("button", { name: "代码审查", exact: true })).toBeNull();
      expect(screen.getByRole("button", { name: "新聊天", exact: true })).toBeTruthy();
    } finally {
      sidebarRuntime.mockReset();
    }
  });

  it("keeps direct Code destinations and their artwork when Scheduled becomes current", () => {
    useAppStore.setState({ appMode: "code" });
    render(<SidebarLeft />);
    const nav = within(screen.getByRole("navigation", { name: "工作区导航" }));
    const row = (name: string) => nav.getByRole("button", { name });
    expect(nav.queryByRole("button", { name: "更多" })).toBeNull();
    const artwork = (name: string) => row(name).querySelector("svg")?.dataset.sourceIcon;
    expect(artwork("插件")).toBe("sidebar-plugins");
    expect(artwork("项目")).toBe("sidebar-projects");
    expect(artwork("定时任务")).toBe("calendar-checkmark-light-16");
    fireEvent.click(row("定时任务"));
    expect(row("定时任务").getAttribute("aria-current")).toBe("page");
    expect(artwork("定时任务")).toBe("calendar-checkmark-light-16");
    fireEvent.click(row("项目"));
    expect(row("项目").getAttribute("aria-current")).toBe("page");
    expect(artwork("项目")).toBe("sidebar-projects");
    fireEvent.click(row("新聊天"));
    expect(row("新聊天").getAttribute("aria-current")).toBe("page");
  });

  it("moves the project actions into the destination for a flat list and keeps keyboard focus", async () => {
    render(<SidebarLeft />);
    const nav = screen.getByRole("navigation", { name: "工作区导航" });
    const trigger = () => screen.getByRole("button", { name: "项目侧边栏选项" });
    const add = () => screen.getByRole("button", { name: "添加新项目" });
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    expect(nav.contains(trigger())).toBe(false);
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    press("ArrowRight");
    await screen.findByRole("menuitemradio", { name: "合并显示" });
    press("End");
    press("Enter");
    await waitFor(() => expect(nav.contains(trigger())).toBe(true));
    expect(document.activeElement).toBe(trigger());
    expect(nav.contains(add())).toBe(true);
    expect(localStorage.getItem("minicode.sidebar.organizeMode")).toBe("list");
    press("ArrowUp");
    const list = screen.getByRole("menuitemradio", { name: "合并显示" });
    expect(document.activeElement).toBe(list);
    expect(list.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("menuitem", { name: "整理侧边栏" })).toBeNull();
    press("Escape");
    expect(document.activeElement).toBe(trigger());
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitemradio", { name: "按远程主机" }));
    expect(screen.getByRole("button", { name: "连接侧边栏选项" })).toBeTruthy();
    expect(nav.contains(add())).toBe(true);
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    press("Enter");
    await waitFor(() => expect(nav.contains(trigger())).toBe(false));
    expect(document.activeElement).toBe(trigger());
    expect(nav.contains(add())).toBe(false);
  });

  it("keeps narrow stored widths as a full session sidebar", () => {
    useAppStore.setState({
      appMode: "cowork",
      leftSidebarWidth: 252,
      workingDirectory: "C:\\Desktop\\MiniCode",
    });

    render(<SidebarLeft />);

    expect(screen.queryByRole("button", { name: "返回会话列表" })).toBeNull();
    expect(within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天" })).toBeTruthy();
  });

  it("collapses its inline width and disables interaction without losing the sidebar content", () => {
    useAppStore.setState({ leftSidebarWidth: 0 });

    const { container } = render(<SidebarLeft />);
    const sidebar = container.querySelector<HTMLElement>(".mc-sidebar-left");

    expect(sidebar?.style.width).toBe("0px");
    expect(sidebar?.style.padding).toBe("0px");
    expect(sidebar?.getAttribute("aria-hidden")).toBe("true");
    expect(sidebar?.inert).toBe(true);
    expect(sidebar?.querySelector(".mc-sidebar-left-inner")).toBeTruthy();
  });

  it.each([
    ["定时任务", "automations"], ["插件", "plugins"], ["项目", "projects"],
  ] as const)("opens the explicit %s destination in its own navigation root", (label, root) => {
    const onNavigate = vi.fn();
    useAppStore.setState({ draft: "Keep destination draft" });
    if (label === "项目") localStorage.setItem("minicode.sidebar.organizeMode", "list");
    render(<SidebarLeft onNavigate={onNavigate} />);
    const nav = within(screen.getByRole("navigation", { name: "工作区导航" }));
    if (label === "定时任务") {
      fireEvent.click(nav.getByRole("button", { name: "更多" }));
      fireEvent.click(screen.getByRole("menuitem", { name: label }));
    } else fireEvent.click(nav.getByRole("button", { name: label, exact: true }));
    expect(useAppStore.getState()).toMatchObject({ pageNavigation: { activeRoot: root }, draft: "Keep destination draft" });
    expect(onNavigate).toHaveBeenCalledOnce();
    closeAutomations();
  });

  it("routes scheduled tasks to the independent Scheduled page without opening Settings", () => {
    closeAutomations();
    useAppStore.setState({ settingsOpen: false, settingsTab: "general" });
    render(<SidebarLeft />);

    const more = screen.getByRole("button", { name: "更多" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "定时任务" }));
    expect(getAutomationsPageState().open).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, settingsTab: "general" });

    useAppStore.getState().setSettingsTab("general");
    fireEvent.keyDown(more, { key: "ArrowDown" });
    const current = screen.getByRole("menuitem", { name: "定时任务" });
    expect(current.getAttribute("aria-current")).toBe("page");
    expect(current.querySelector("svg")?.dataset.sourceIcon).toBe("calendar-checkmark-light-16");
    fireEvent.click(current);
    expect(getAutomationsPageState().open).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, settingsTab: "general" });
    closeAutomations();
  });

  it("keeps the editor panel when switching back to Code from Cowork", () => {
    useAppStore.setState({
      appMode: "cowork",
      workingDirectory: "C:\\Desktop\\MiniCode",
      editorTabs: [{ id: "editor-fixture-1", path: "README.md", content: "", original: "", loading: false, error: null }],
      activeTabPath: "README.md",
      activeEditorPath: "README.md",
      panelSlots: [
        { id: "main-chat", kind: "chat", label: "Chat", focused: false },
        { id: "editor-readme", kind: "editor", label: "README.md", focused: true },
      ],
    });

    renderSidebarShell();

    chooseMode("代码");

    const state = useAppStore.getState();
    expect(state.appMode).toBe("code");
    expect(state.panelSlots.find((slot) => slot.kind === "editor")?.focused).toBe(true);
    expect(state.activeTabPath).toBe("README.md");
    expect(state.activeEditorPath).toBe("README.md");
  });

  it.each(["cowork", "code"] as const)("starts a draft in the current chat project from %s and retains unsaved input and editor", async (appMode) => {
    const editorTabs = [{ id: "kept-editor", path: "README.md", content: "unsaved code", original: "", loading: false, error: null }];
    const panelSlots = [{ id: "main-chat", kind: "chat" as const, label: "Chat", focused: false }, { id: "main-editor", kind: "editor" as const, label: "File", focused: true }];
    const file = new File(["unsent bytes"], "retained.txt", { type: "text/plain" });
    const attachment = { id: "retained-input", name: file.name, type: file.type, size: file.size, localFile: file, status: "ready" as const };
    useAppStore.setState({
      appMode, activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {},
      conversationWorkbenchStates: {}, workingDirectory: "C:\\Desktop\\MiniCode",
      conversations: [{ id: "conv-restored", title: "Current project chat", updatedAt: "2026-05-24T00:00:00.000Z", workspaceRoot: "C:\\Desktop\\MiniCode" }],
      draft: "unfinished prompt", attachments: [attachment], editorTabs, panelSlots, activeTabPath: "README.md", activeEditorPath: "README.md",
    });
    // Cold editor recovery is independent of the new-chat command. Capture
    // its settled array so this checks the command's ownership boundary.
    await waitEditorDraftRecovery();
    const settledEditorTabs = useAppStore.getState().editorTabs;
    expect(settledEditorTabs).toStrictEqual(editorTabs);

    render(<SidebarLeft />);
    vi.mocked(sendClientCommand).mockClear();
    fireEvent.click(within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天" }));

    await waitFor(() => expect(useAppStore.getState().appMode).toBe("cowork"));
    const state = useAppStore.getState();
    expect(state.conversationDrafts[state.activeConversationDraftId!]).toMatchObject({ bindWorkspace: true, workspaceRoot: "C:\\Desktop\\MiniCode" });
    expect(state.appMode).toBe("cowork");
    expect(state.workingDirectory).toBe("C:\\Desktop\\MiniCode");
    expect(state).toMatchObject({ activeTabPath: "README.md", activeEditorPath: "README.md" });
    expect(state.editorTabs).toBe(settledEditorTabs);
    expect(state.panelSlots).toBe(panelSlots);
    expect(state.conversations[0].workspaceRoot).toBe("C:\\Desktop\\MiniCode");
    expect(state.conversationWorkbenchStates["conv-restored"].draft).toBe("unfinished prompt");
    expect(state.conversationWorkbenchStates["conv-restored"].attachments[0].localFile).toBe(file);
    expect(state.draft).toBe("");
    expect(state.attachments).toEqual([]);
    expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.create" }));
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("plays New chat once per visible keyboard focus, cancelling on blur or reduced motion", () => {
    useAppStore.setState({ reducedMotion: false });
    render(<SidebarLeft />);
    const button = within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天", exact: true });
    const pencil = () => button.querySelector('animateTransform[type="translate"]');
    const matches = vi.spyOn(button, "matches");
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    fireEvent.pointerEnter(button, { pointerType: "mouse" });
    matches.mockReturnValueOnce(false);
    fireEvent.focus(button);
    expect(pencil()).toBeNull();
    fireEvent.blur(button);
    const focus = () => {
      matches.mockReturnValueOnce(true);
      fireEvent.focus(button);
    };
    focus();
    expect(matches).toHaveBeenCalledWith(":focus-visible");
    expect(pencil()).toBeTruthy();
    fireEvent.blur(button);
    expect(pencil()).toBeNull();
    focus();
    fireEvent(pencil()!, new Event("endEvent"));
    expect(pencil()).toBeNull();
    fireEvent.blur(button);
    focus();
    expect(pencil()).toBeTruthy();
    act(() => useAppStore.setState({ reducedMotion: true }));
    expect(pencil()).toBeNull();
    fireEvent.blur(button);
    focus();
    expect(pencil()).toBeNull();
    act(() => useAppStore.setState({ reducedMotion: false }));
    expect(pencil()).toBeNull();
    matches.mockRestore();
    canvas.mockRestore();
  });

  it.each(["cowork", "code"] as const)("keeps a projectless chat projectless in %s despite its execution directory", (appMode) => {
    const executionCwd = "C:/MiniCode/data/tasks/projectless-owner";
    useAppStore.setState({
      appMode, activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {},
      workingDirectory: executionCwd,
      conversations: [{ id: "conv-restored", title: "Projectless chat", updatedAt: "2026-05-24T00:00:00.000Z", executionCwd }],
    });
    render(<SidebarLeft />);
    const newChat = within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天", exact: true });
    expect(newChat.hasAttribute("aria-current")).toBe(false);
    expect(newChat.hasAttribute("data-sidebar-cycle-item")).toBe(false);
    fireEvent.click(newChat);
    expect(newChat.getAttribute("aria-current")).toBe("page");
    expect(newChat.hasAttribute("data-sidebar-cycle-item")).toBe(false);
    const state = useAppStore.getState();
    expect(state.conversationDrafts[state.activeConversationDraftId!]).toMatchObject({ bindWorkspace: false, workspaceRoot: "" });
    expect(state.workingDirectory).toBe("");
    expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.create" }));
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("uses the current chat's registered project root instead of its worktree or another selected directory", () => {
    useAppStore.setState({
      activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {},
      workingDirectory: "C:/unrelated-editor",
      recentWorkspaces: [{ path: "project:registered", name: "Registered project", projectType: "node", lastOpened: 1, sourceFolders: ["C:/project-source"] }],
      conversations: [{ id: "conv-restored", title: "Named project chat", updatedAt: "2026-05-24T00:00:00.000Z",
        projectId: "project:registered", workspaceRoot: "C:/project-source", worktreePath: "C:/worktrees/branch" }],
    });
    render(<SidebarLeft />);
    const newChat = within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天", exact: true });
    fireEvent.click(newChat);
    // 49173 BSN7.j → wEbs.L(undefined) preserves the stored project selection.
    expect(newChat.hasAttribute("aria-current")).toBe(false);
    expect(document.querySelector(".mc-workspace-group-header[data-active='true']")?.textContent).toContain("project:registered");
    const state = useAppStore.getState();
    expect(state.conversationDrafts[state.activeConversationDraftId!]).toMatchObject({ bindWorkspace: true, workspaceRoot: "C:/project-source" });
    act(() => useAppStore.setState({ recentWorkspaces: [] }));
    expect(newChat.getAttribute("aria-current")).toBe("page");
  });

  it("keeps one 1px gap and transfers foreground emphasis with the current workspace destination", () => {
    const style = document.createElement("style");
    const sources = ["styles/components.css", "shell/shell.css", "styles/ui-polish.css"]
      .map(file => readFileSync(resolve(process.cwd(), "src", file), "utf8"));
    style.textContent = sources.join("\n");
    document.head.append(style);
    try {
      useAppStore.setState({ conversationId: null, activeConversationDraftId: null, projectsOpen: false });
      render(<SidebarLeft />);
      const nav = screen.getByRole("navigation", { name: "工作区导航" });
      const chat = within(nav).getByRole("button", { name: "新聊天" });
      const schedule = within(nav).getByRole("button", { name: "更多" });
      expect(getComputedStyle(nav).gap).toBe("1px");
      expect(sources.join("\n").match(/\.mc-sidebar-nav\s*\{/g)).toHaveLength(1);
      expect(getComputedStyle(chat).color).toBe("var(--text-primary)");
      const inactive = getComputedStyle(schedule).color;
      expect(inactive).not.toBe(getComputedStyle(chat).color);
      fireEvent.click(schedule);
      fireEvent.click(screen.getByRole("menuitem", { name: "定时任务" }));
      expect(schedule.getAttribute("aria-current")).toBe("page");
      expect(getComputedStyle(schedule).color).toBe("var(--text-primary)");
      expect(getComputedStyle(chat).color).toBe(inactive);
      fireEvent.click(chat);
      expect(getComputedStyle(chat).color).toBe("var(--text-primary)");
    } finally {
      style.remove();
      act(() => closeAutomations());
    }
  });

  it.each([
    { path: "C:/Desktop/MiniCode", root: "C:/Desktop/MiniCode", sourceFolders: undefined },
    { path: "project:registered", root: "C:/Desktop/other", sourceFolders: ["C:/Desktop/main", "C:/Desktop/other"] },
  ])("highlights just the selected project on work home with $path and restores New chat on exit", ({ path, root, sourceFolders }) => {
    useAppStore.setState({
      conversationId: null, pendingConversationSwitchId: null, activeConversationDraftId: null,
      projectsOpen: false, workingDirectory: root,
      recentWorkspaces: [{ path, name: "MiniCode", projectType: "node", sourceFolders, named: true, lastOpened: 1 }],
    });
    render(<SidebarLeft />);
    const chat = within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天", exact: true });
    const project = screen.getByRole("button", { name: "MiniCode", exact: true }).closest(".mc-workspace-group-header")!;
    expect(project.getAttribute("data-active")).toBe("true");
    expect(chat.hasAttribute("aria-current")).toBe(false);
    act(() => useAppStore.setState({ pendingConversationSwitchId: "conv-restored" }));
    expect(project.hasAttribute("data-active")).toBe(false);
    expect(chat.hasAttribute("aria-current")).toBe(false);
    act(() => useAppStore.setState({ pendingConversationSwitchId: null, workingDirectory: "" }));
    expect(project.hasAttribute("data-active")).toBe(false);
    expect(chat.getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "在 MiniCode 中开始新聊天" }));
    expect(project.getAttribute("data-active")).toBe("true");
    expect(chat.hasAttribute("aria-current")).toBe(false);
    expect(useAppStore.getState().workingDirectory).toBe(sourceFolders?.[0] ?? path);
  });

  it("tracks the ordinary empty home separately from a section draft or pending thread", () => {
    useAppStore.setState({ conversationId: null, activeConversationDraftId: null, conversationDrafts: {},
      homeConversationDraftIds: {}, workspaceComposerDrafts: {}, workingDirectory: "" });
    render(<SidebarLeft />);
    const newChat = within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天", exact: true });
    expect(newChat.getAttribute("aria-current")).toBe("page");
    expect(newChat.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 20 20");
    act(() => { useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: "C:/project" }); });
    expect(newChat.getAttribute("aria-current")).toBe("page");
    act(() => useAppStore.setState({ workingDirectory: "" }));
    act(() => { useAppStore.getState().startConversationDraft({ bindWorkspace: false, sidebarSectionId: "section-a" }); });
    expect(newChat.hasAttribute("aria-current")).toBe(false);
    fireEvent.click(newChat);
    expect(newChat.getAttribute("aria-current")).toBe("page");
    act(() => useAppStore.setState({ pendingConversationSwitchId: "conv-restored" }));
    expect(newChat.hasAttribute("aria-current")).toBe(false);
    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
    expect(newChat.getAttribute("aria-current")).toBe("page");
    expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.create" }));
  });

  it.each([true, false])("reuses the actual unsent draft owner with bindWorkspace=%s", (bindWorkspace) => {
    useAppStore.setState({ conversationId: null, activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {},
      workspaceComposerDrafts: {}, workingDirectory: "", draft: "", attachments: [] });
    const id = useAppStore.getState().startConversationDraft({ bindWorkspace, workspaceRoot: bindWorkspace ? "C:/draft-project" : "", appMode: "cowork" });
    const file = new File(["draft attachment"], "draft.txt", { type: "text/plain" });
    useAppStore.setState({ draft: "Keep this exact unsent draft", attachments: [{ id: "draft-file", name: file.name, size: file.size,
      type: file.type, localFile: file, status: "ready" }] });
    render(<SidebarLeft />);
    fireEvent.click(within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天", exact: true }));
    const state = useAppStore.getState();
    expect(state.activeConversationDraftId).toBe(id);
    expect(state.conversationDrafts[id]).toMatchObject({ bindWorkspace, workspaceRoot: bindWorkspace ? "C:/draft-project" : "" });
    expect(state.draft).toBe("Keep this exact unsent draft");
    expect(state.attachments[0].localFile).toBe(file);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("closes an embedded drawer after starting a session", () => {
    const onNavigate = vi.fn();
    useAppStore.setState({ appMode: "cowork" });

    render(<SidebarLeft embedded onNavigate={onNavigate} />);
    fireEvent.click(within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天" }));

    expect(onNavigate).toHaveBeenCalled();
  });

  it("closes an embedded drawer when reselecting the active session", () => {
    const onNavigate = vi.fn();
    render(<SidebarLeft embedded onNavigate={onNavigate} />);

    fireEvent.click(screen.getByText("Restored pending prompt"));

    expect(onNavigate).toHaveBeenCalled();
  });

  it("does not show workspace cleanup actions for Computer chats", () => {
    useAppStore.setState({
      appMode: "cowork",
      workingDirectory: "",
      conversations: [{
        id: "conv-computer",
        title: "Computer chat",
        updatedAt: "2026-05-24T00:00:00.000Z",
      }],
    });

    render(<SidebarLeft />);

    expect(screen.queryByRole("button", { name: "Delete all sessions for the current workspace" })).toBeNull();
    expect(screen.queryByText("Clear workspace")).toBeNull();
    expect(screen.getByText("Computer chat")).toBeTruthy();
  });

  it("keeps workspace membership when project chats are hidden in Recents", () => {
    localStorage.setItem("minicode.sidebar.showProjectChatsInRecents", "false");
    useAppStore.setState({
      recentWorkspaces: [{ path: "C:\\Desktop\\MiniCode", name: "MiniCode", projectType: "unknown", lastOpened: 1 }],
      conversations: [
        {
          id: "conv-workspace",
          title: "Workspace task",
          updatedAt: "2026-05-25T00:00:00.000Z",
          workspaceRoot: "C:\\Desktop\\MiniCode",
        },
        {
          id: "conv-ordinary",
          title: "Ordinary task",
          updatedAt: "2026-05-24T00:00:00.000Z",
        },
      ],
    });

    render(<SidebarLeft />);

    const workspaceSection = screen.getByRole("region", { name: "工作区 MiniCode" });
    const taskSection = screen.getByRole("region", { name: "最近" });
    expect(within(workspaceSection).getByText("Workspace task")).toBeTruthy();
    expect(within(workspaceSection).queryByText("Ordinary task")).toBeNull();
    expect(within(taskSection).getByText("Ordinary task")).toBeTruthy();
    expect(within(taskSection).queryByText("Workspace task")).toBeNull();
  });

  it("limits hover actions to pin and archive and exposes the context menu on the title", () => {
    render(<SidebarLeft />);

    const action = screen.getByRole("button", { name: "Restored pending prompt" });
    const row = action.closest<HTMLElement>("[data-session-row]")!;
    expect(row.dataset.previewActions).toBe("row-hover");
    expect(row.hasAttribute("data-recent-row")).toBe(true);
    expect(Array.from(row.querySelectorAll(".mc-session-action-rail button"), button => button.getAttribute("aria-label")))
      .toEqual(["置顶聊天", "归档聊天"]);
    expect(action.getAttribute("aria-haspopup")).toBe("menu");
    expect(action.getAttribute("aria-expanded")).toBe("false");
  });

  it("renders the session action menu above clipped conversation groups", () => {
    render(<SidebarLeft />);

    const action = screen.getByRole("button", { name: "Restored pending prompt" });
    fireEvent.keyDown(action, { key: "ContextMenu" });

    const menu = screen.getByRole("menu", { name: "会话操作" });
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe("fixed");
    expect(menu.closest(".mc-workspace-group-body")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "切换会话" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "重命名" })).toBeTruthy();
    expect(menu.classList.contains("mc-conversation-menu")).toBe(true);
    expect(action?.getAttribute("aria-expanded")).toBe("true");
  });

  it("renames a session from the action menu", async () => {
    render(<SidebarLeft />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Restored pending prompt" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByDisplayValue("Restored pending prompt");
    fireEvent.change(input, { target: { value: "Renamed task" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
      {
        type: "conversation.rename",
        conversation_id: "conv-restored",
        title: "Renamed task",
      },
      "conversation.rename",
    ));
  });

  it("keeps Escape scoped to cancelling session rename", () => {
    const outsideEscape = vi.fn();
    document.addEventListener("keydown", outsideEscape);
    render(<SidebarLeft embedded />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Restored pending prompt" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByDisplayValue("Restored pending prompt");
    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByDisplayValue("Restored pending prompt")).toBeNull();
    expect(outsideEscape).not.toHaveBeenCalled();
    document.removeEventListener("keydown", outsideEscape);
  });

  it("shows tasks without selection or bulk controls", () => {
    useAppStore.setState({
      conversations: [
        { id: "conv-alpha", title: "Alpha", updatedAt: "2026-05-24T00:00:00.000Z" },
        { id: "conv-beta", title: "Beta", updatedAt: "2026-05-25T00:00:00.000Z" },
      ],
    });

    render(<SidebarLeft />);
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选择会话" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("uses the streaming state map instead of scanning stale cached messages", () => {
    const staleMessages: ChatMessage[] = [
      {
        id: "stale-user",
        role: "user",
        content: "old request",
        artifacts: [],
        timestamp: 1,
      },
      {
        id: "stale-assistant",
        role: "assistant",
        content: "old answer",
        blocks: [{ type: "text", content: "old answer" }],
        artifacts: [],
        timestamp: 2,
        isStreaming: true,
      },
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `settled-${index}`,
        role: "user" as const,
        content: `settled ${index}`,
        artifacts: [],
        timestamp: index + 3,
      })),
    ];
    useAppStore.setState({
      conversationId: "conv-restored",
      conversations: [
        {
          id: "conv-restored",
          title: "Active session",
          updatedAt: "2026-05-24T00:00:00.000Z",
        },
        {
          id: "conv-stale",
          title: "Stale cached session",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      ],
      conversationMessages: { "conv-stale": staleMessages },
      conversationStreaming: { "conv-stale": false },
      messages: [],
      isStreaming: false,
    });

    render(<SidebarLeft />);

    expect(screen.queryByRole("button", { name: /运行中/ })).toBeNull();
    expect(screen.getByText("Stale cached session")).toBeTruthy();
  });

  it("marks inactive sessions running from conversationStreaming", () => {
    useAppStore.setState({
      conversationId: "conv-restored",
      conversations: [
        {
          id: "conv-restored",
          title: "Active session",
          updatedAt: "2026-05-24T00:00:00.000Z",
        },
        {
          id: "conv-bg",
          title: "Background run",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      ],
      conversationMessages: { "conv-bg": [] },
      conversationStreaming: { "conv-bg": true },
      messages: [],
      isStreaming: false,
    });

    render(<SidebarLeft />);

    expect(screen.getByText("Background run")).toBeTruthy();
    expect(screen.getByLabelText("正在处理")).toBeTruthy();
    expect(screen.getByText("Active session")).toBeTruthy();
  });

  it("keeps tasks from all projects visible in their workspace groups", () => {
    localStorage.setItem("minicode.sidebar.showProjectChatsInRecents", "false");
    useAppStore.setState({
      recentWorkspaces: ["C:\\Desktop\\MiniCode", "C:\\Desktop\\Other"].map(path => ({ path, name: path, projectType: "unknown", lastOpened: 1 })),
      appMode: "cowork",
      workingDirectory: "C:\\Desktop\\MiniCode",
      workspaceGit: {
        branch: "main",
        isWorktree: false,
        currentPath: "C:\\Desktop\\MiniCode",
      },
      conversations: [
        {
          id: "conv-current",
          title: "Current project task",
          updatedAt: "2026-05-26T00:00:00.000Z",
          workspaceRoot: "C:\\Desktop\\MiniCode",
        },
        {
          id: "conv-other",
          title: "Other project task",
          updatedAt: "2026-05-27T00:00:00.000Z",
          workspaceRoot: "C:\\Desktop\\Other",
        },
      ],
    });

    render(<SidebarLeft />);

    expect(within(screen.getByRole("region", { name: "工作区 MiniCode" })).getByText("Current project task")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "工作区 Other" })).getByText("Other project task")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "最近" })).queryByText("Current project task")).toBeNull();
    expect(within(screen.getByRole("region", { name: "最近" })).queryByText("Other project task")).toBeNull();
    expect(screen.queryByRole("button", { name: "当前工作区" })).toBeNull();
  });

  it("uses open and closed folder icons for workspace groups", () => {
    useAppStore.setState({
      recentWorkspaces: [{ path: "C:\\Desktop\\MiniCode", name: "MiniCode", projectType: "unknown", lastOpened: 1 }],
      appMode: "cowork",
      workingDirectory: "C:\\Desktop\\MiniCode",
      conversations: [
        {
          id: "conv-workspace",
          title: "Workspace task",
          updatedAt: "2026-05-26T00:00:00.000Z",
          workspaceRoot: "C:\\Desktop\\MiniCode",
        },
      ],
    });

    render(<SidebarLeft />);

    const workspaceSection = screen.getByRole("region", { name: "工作区 MiniCode" });
    const workspaceToggle = within(workspaceSection).getByRole("button", { name: "MiniCode" });
    expect(within(workspaceSection).getByTestId(/workspace-folder-open/)).toBeTruthy();
    expect(within(workspaceSection).getByText("Workspace task")).toBeTruthy();

    fireEvent.click(workspaceToggle);
    expect(within(workspaceSection).getByTestId(/workspace-folder-closed/)).toBeTruthy();
    expect(within(workspaceSection).queryByText("Workspace task")).toBeNull();

    fireEvent.click(workspaceToggle);
    expect(within(workspaceSection).getByTestId(/workspace-folder-open/)).toBeTruthy();
    expect(within(workspaceSection).getByText("Workspace task")).toBeTruthy();
  });

  it("starts a workspace-bound task from the project row", async () => {
    useAppStore.setState({
      recentWorkspaces: [{ path: "C:\\Desktop\\MiniCode", name: "MiniCode", projectType: "unknown", lastOpened: 1 }],
      appMode: "cowork",
      workingDirectory: "C:\\Desktop\\MiniCode",
      conversations: [
        {
          id: "conv-workspace",
          title: "Workspace task",
          updatedAt: "2026-05-26T00:00:00.000Z",
          workspaceRoot: "C:\\Desktop\\MiniCode",
        },
      ],
    });

    render(<SidebarLeft />);

    fireEvent.click(screen.getByRole("button", { name: "在 MiniCode 中开始新聊天" }));

    await waitFor(() => {
      const state = useAppStore.getState();
      expect(state.conversationDrafts[state.activeConversationDraftId!]).toMatchObject({ bindWorkspace: true, workspaceRoot: "C:\\Desktop\\MiniCode" });
    });
    expect(useAppStore.getState().workingDirectory).toBe("C:\\Desktop\\MiniCode");
    expect(useAppStore.getState().appMode).toBe("cowork");
  });

  it("renders installed plugin search via browserPluginSettings.searchInstalled in zh-CN and en-US", () => {
    useAppStore.setState({ skillsMarketplaceOpen: true });
    const view = render(<LanguageProvider locale="zh-CN"><SidebarLeft /></LanguageProvider>);
    const triggerZh = screen.getByRole("button", { name: "搜索已安装的插件" });
    expect(triggerZh.getAttribute("title")).toBe("搜索已安装的插件");
    fireEvent.click(triggerZh);
    const inputZh = screen.getByRole("textbox", { name: "搜索已安装的插件" });
    expect(inputZh.getAttribute("placeholder")).toBe("搜索已安装的插件");
    fireEvent.keyDown(inputZh, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "搜索已安装的插件" })).toBeNull();
    expect(document.activeElement).toBe(triggerZh);

    view.rerender(<LanguageProvider locale="en-US"><SidebarLeft /></LanguageProvider>);
    const triggerEn = screen.getByRole("button", { name: "Search installed plugins" });
    fireEvent.click(triggerEn);
    expect(screen.getByRole("textbox", { name: "Search installed plugins" }).getAttribute("placeholder")).toBe("Search installed plugins");
  });

  it.each([
    ["zh-CN", "定时任务", "全部标记为已读"],
    ["en-US", "Scheduled", "Mark all as read"],
  ] as const)("shows automations unread dot and clears it via the Mark all as read context menu in %s", async (locale, label, action) => {
    useAppStore.setState({ isConnected: true, scheduledTasks: [] });
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({
      type: "command.result", command: "scheduler.unread_counts", level: "success", message: "",
      data: { unread_runs: { remote: ["first", "second"] } },
    });
    render(<LanguageProvider locale={locale}><SidebarLeft /></LanguageProvider>);
    const automationsBtn = screen.getByRole("button", { name: locale === "zh-CN" ? "更多" : "More" });
    await waitFor(() => expect(automationsBtn.getAttribute("data-unread")).toBe("true"));
    expect(automationsBtn.querySelector(".mc-sidebar-unread-dot")).toBeTruthy();
    fireEvent.click(automationsBtn);
    const item = screen.getByRole("menuitem", { name: label });
    expect(item.querySelector(".mc-sidebar-unread-dot")).toBeTruthy();
    fireEvent.contextMenu(item);
    const menu = await screen.findByRole("menu", { name: label });
    fireEvent.click(within(menu).getByRole("menuitem", { name: action }));
    await waitFor(() => {
      expect(automationsBtn.querySelector(".mc-sidebar-unread-dot")).toBeNull();
      expect(automationsBtn.hasAttribute("data-unread")).toBe(false);
    });
    expect(document.activeElement).toBe(automationsBtn);
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
      { type: "scheduler.mark_all_runs_read", scheduler_scope: "global", read_at: expect.any(Number) },
      "scheduler.mark_all_runs_read", { silent: true },
    );
  });

  it("refreshes scheduled activity across windows and discards an obsolete read after reconnect", async () => {
    const inbox = (ids: string[]) => ({ type: "command.result" as const, command: "scheduler.unread_counts" as const,
      level: "success" as const, message: "", data: { unread_runs: { elsewhere: ids } } });
    let resolveOld!: (value: ReturnType<typeof inbox>) => void;
    vi.mocked(sendClientCommandAwaitResult)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(inbox(["later"]))
      .mockResolvedValueOnce(inbox([]));
    useAppStore.setState({ isConnected: true });
    render(<LanguageProvider locale="en-US"><SidebarLeft /></LanguageProvider>);
    const more = screen.getByRole("button", { name: "More" });
    act(() => useAppStore.setState({ isConnected: false }));
    act(() => useAppStore.setState({ isConnected: true }));
    await waitFor(() => expect(more.getAttribute("data-unread")).toBe("true"));
    await act(async () => resolveOld(inbox([])));
    expect(more.getAttribute("data-unread")).toBe("true");
    act(() => publishSchedulerChange());
    await waitFor(() => expect(more.hasAttribute("data-unread")).toBe(false));
  });

  it("renders pinned MCP apps in the unified sidebar and unpins via context menu", async () => {
    useAppStore.setState({
      workbenchPreferences: {
        ...useAppStore.getState().workbenchPreferences,
        pinnedMcpApps: [{ server: "weather", toolName: "forecast", label: "Forecast" }],
      },
    });
    render(<SidebarLeft />);
    const pinnedBtn = screen.getByTestId("sidebar-pinned-mcp-weather-forecast");
    expect(pinnedBtn).toBeTruthy();
    expect(pinnedBtn.textContent).toContain("Forecast");
    fireEvent.contextMenu(pinnedBtn);
    const menu = await screen.findByRole("menu", { name: "Forecast" });
    expect(within(menu).getByRole("menuitem", { name: "扩展设置" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "取消置顶" }));
    await waitFor(() => {
      expect(screen.queryByTestId("sidebar-pinned-mcp-weather-forecast")).toBeNull();
    });
  });

  it("shows Back to app and keeps the profile footer visible in CatalogSidebar", () => {
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins", draft: "Keep catalog draft" });
    render(<SidebarLeft />);
    expect(screen.getByRole("button", { name: "打开个人资料菜单" }).closest(".mc-sidebar-footer")).toBeTruthy();
    const backBtn = within(screen.getByRole("navigation", { name: "自定义导航" })).getByRole("button", { name: "返回应用" });
    fireEvent.click(backBtn);
    expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: false, draft: "Keep catalog draft" });
  });

  it("matches the Codex 26.1218 sidebar footer button structure, label, and CSS contract", () => {
    const { rerender } = render(<SidebarLeft />);
    const profile = screen.getByRole("button", { name: "打开个人资料菜单" });
    expect(profile.closest(".mc-sidebar-footer")).toBeTruthy();
    expect(profile.querySelector('[data-menu-source-icon="settings"]')).toBeTruthy();
    expect(profile.querySelector(".mc-sidebar-profile-label")?.textContent).toBe("设置");

    rerender(<LanguageProvider locale="en-US"><SidebarLeft /></LanguageProvider>);
    expect(screen.getByRole("button", { name: "Open profile menu" }).querySelector(".mc-sidebar-profile-label")?.textContent).toBe("Settings");
    rerender(<LanguageProvider locale="zh-CN"><SidebarLeft /></LanguageProvider>);

    const shellCss = readFileSync(resolve(process.cwd(), "src/shell/shell.css"), "utf8");
    const uiPolishCss = readFileSync(resolve(process.cwd(), "src/styles/ui-polish.css"), "utf8");
    expect(shellCss).not.toContain(".mc-sidebar-profile-button > span");
    const footerRule = shellCss.match(/\.mc-sidebar-footer\s*\{[^}]*\}/)?.[0] ?? "";
    expect(footerRule).toContain("height: 46px;");
    expect(footerRule).toContain("border-top: 0;");
    expect(footerRule).toContain("padding: 0;");
    expect(footerRule).not.toContain("border-top: 0.5px");
    expect(uiPolishCss).not.toMatch(/\.mc-sidebar-footer\s*\{[^}]*padding:\s*6px 8px 8px\s*!important/);
  });
  describe("Codex 26.1218.102019 sidebar customization", () => {
    const openCustomization = () => {
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "自定义边栏" }));
      return screen.getByRole("dialog", { name: "自定义边栏" });
    };

    it.each(["新聊天", "搜索", "代码审查", "插件", "项目"])("opens Customize directly from %s without navigating or disturbing a draft", label => {
      localStorage.setItem("minicode.sidebar.organizeMode", "list");
      useAppStore.setState({ isConnected: true, draft: "keep this", commandPaletteOpen: false });
      const onNavigate = vi.fn();
      render(<SidebarLeft onNavigate={onNavigate} />);
      const trigger = screen.getByRole("button", { name: label, exact: true });
      fireEvent.contextMenu(trigger, { clientX: 100, clientY: 130 });
      const menu = screen.getByRole("menu", { name: label });
      expect(within(menu).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["自定义边栏"]);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "自定义边栏" }));
      const panel = screen.getByRole("dialog", { name: "自定义边栏" });
      fireEvent.keyDown(within(panel).getByRole("button", { name: "完成侧边栏自定义" }), { key: "Escape" });
      expect(document.activeElement).toBe(trigger);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(onNavigate).not.toHaveBeenCalled();
      expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-restored", draft: "keep this", commandPaletteOpen: false });
    });

    it("limits customization to eligible destinations and preserves unavailable rows when reordering", () => {
      render(<SidebarLeft />);
      const panel = openCustomization();
      expect(within(panel).queryByRole("checkbox", { name: "代码审查" })).toBeNull();
      expect(within(panel).queryByRole("checkbox", { name: "项目" })).toBeNull();
      act(() => reorderSidebarDestinations(["automations", "plugins"]));
      expect(getSidebarCustomization().order).toEqual(["codeReview", "automations", "projects", "plugins"]);
      act(() => useAppStore.setState({ isConnected: true }));
      expect(within(panel).getByRole("checkbox", { name: "代码审查" })).toBeTruthy();
      act(() => useAppStore.getState().setLeftSidebarWidth(0));
      expect(screen.queryByRole("dialog", { name: "自定义边栏" })).toBeNull();
    });

    it("omits customization in Code mode while preserving the scheduled task menu", () => {
      useAppStore.setState({ appMode: "code" });
      render(<SidebarLeft />);
      fireEvent.contextMenu(screen.getByRole("button", { name: "新聊天", exact: true }));
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.contextMenu(screen.getByRole("button", { name: "定时任务", exact: true }));
      const menu = screen.getByRole("menu", { name: "定时任务" });
      expect(within(menu).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["全部标记为已读"]);
    });

    it("loops keyboard focus in Customize and returns it to More after an outside press", () => {
      render(<SidebarLeft />);
      const trigger = screen.getByRole("button", { name: "更多" });
      fireEvent.keyDown(trigger, { key: "ArrowUp" });
      const customize = screen.getByRole("menuitem", { name: "自定义边栏" });
      expect(document.activeElement).toBe(customize);
      fireEvent.click(customize);
      const panel = screen.getByRole("dialog", { name: "自定义边栏" });
      expect(panel.getAttribute("aria-modal")).toBe("true");
      const done = within(panel).getByRole("button", { name: "完成侧边栏自定义" });
      const last = within(panel).getAllByRole("button").at(-1)!;
      expect(last).not.toBe(done);
      expect(document.activeElement).toBe(done);
      expect(fireEvent.keyDown(done, { key: "Tab", shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(last);
      expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
      expect(document.activeElement).toBe(done);
      expect(fireEvent.pointerDown(document.querySelector(".mc-sidebar-customize-overlay")!)).toBe(false);
      expect(panel.isConnected).toBe(false);
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    });

    it("opens the customization panel from More and lists destinations as checkboxes", () => {
      localStorage.setItem("minicode.sidebar.organizeMode", "list");
      useAppStore.setState({ isConnected: true });
      render(<SidebarLeft />);
      const panel = openCustomization();
      expect(within(panel).getByText("自定义侧边栏")).toBeTruthy();
      const rows = within(panel).getAllByRole("checkbox");
      expect(rows.map(row => row.getAttribute("aria-checked"))).toEqual(["true", "true", "true", "false"]);
      expect(panel.style.getPropertyValue("--sidebar-customization-row-count")).toBe("5");
      expect(panel.querySelectorAll('[data-source-icon="drag-light-16"]')).toHaveLength(4);
      expect(panel.querySelectorAll('[data-source-icon="shortcut-checked-16"]')).toHaveLength(3);
      expect(panel.querySelectorAll('[data-source-icon="shortcut-unchecked-20"]')).toHaveLength(1);
      expect(within(panel).getByRole("button", { name: "调整代码审查的顺序" })).toBeTruthy();
      fireEvent.click(within(panel).getByRole("button", { name: "完成侧边栏自定义" }));
      expect(screen.queryByRole("dialog", { name: "自定义边栏" })).toBeNull();
    });

    it("pins an unpinned destination into the sidebar, removes it from More, and persists the choice", () => {
      render(<SidebarLeft />);
      const panel = openCustomization();
      fireEvent.click(within(panel).getByRole("checkbox", { name: "定时任务" }));
      expect(within(panel).getByRole("checkbox", { name: "定时任务" }).getAttribute("aria-checked")).toBe("true");
      const nav = screen.getByRole("navigation", { name: "工作区导航" });
      expect(within(nav).getByRole("button", { name: "定时任务", exact: true })).toBeTruthy();
      fireEvent.click(within(panel).getByRole("button", { name: "完成侧边栏自定义" }));
      expect(within(nav).queryByRole("button", { name: "更多" })).toBeNull();
      expect(document.activeElement).toBe(within(nav).getByRole("button", { name: "新聊天" }));
      expect(localStorage.getItem("minicode.sidebar-customization.v1")).toContain("automations");
      const scheduled = within(nav).getByRole("button", { name: "定时任务" });
      fireEvent.keyDown(scheduled, { key: "F10", shiftKey: true });
      const menu = screen.getByRole("menu", { name: "定时任务" });
      expect(within(menu).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["全部标记为已读", "自定义边栏"]);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "自定义边栏" }));
      const reopened = screen.getByRole("dialog", { name: "自定义边栏" });
      fireEvent.click(within(reopened).getByRole("checkbox", { name: "定时任务" }));
      fireEvent.click(within(reopened).getByRole("button", { name: "完成侧边栏自定义" }));
      expect(document.activeElement).toBe(within(nav).getByRole("button", { name: "更多" }));
    });

    it("unpins a pinned destination into the More menu", () => {
      render(<SidebarLeft />);
      const panel = openCustomization();
      fireEvent.click(within(panel).getByRole("checkbox", { name: "插件" }));
      expect(within(panel).getByRole("checkbox", { name: "插件" }).getAttribute("aria-checked")).toBe("false");
      const nav = screen.getByRole("navigation", { name: "工作区导航" });
      expect(within(nav).queryByRole("button", { name: "插件", exact: true })).toBeNull();
      fireEvent.click(within(panel).getByRole("button", { name: "完成侧边栏自定义" }));
      fireEvent.click(within(nav).getByRole("button", { name: "更多" }));
      expect(within(screen.getByRole("menu", { name: "更多" })).getByRole("menuitem", { name: "插件" })).toBeTruthy();
    });

    it("orders More independently of the direct list and excludes Customize from a nested Scheduled context menu", () => {
      useAppStore.setState({ isConnected: true });
      localStorage.setItem("minicode.sidebar.organizeMode", "list");
      render(<SidebarLeft />);
      const panel = openCustomization();
      for (const name of ["代码审查", "插件", "项目"]) fireEvent.click(within(panel).getByRole("checkbox", { name }));
      fireEvent.click(within(panel).getByRole("button", { name: "完成侧边栏自定义" }));
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      const more = screen.getByRole("menu", { name: "更多" });
      expect(within(more).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["插件", "代码审查", "定时任务", "项目", "自定义边栏"]);
      fireEvent.contextMenu(within(more).getByRole("menuitem", { name: "定时任务" }));
      const menu = screen.getByRole("menu", { name: "定时任务" });
      expect(within(menu).getAllByRole("menuitem").map(row => row.textContent)).toEqual(["全部标记为已读"]);
    });

    it("resets customizations from the panel context menu", () => {
      render(<SidebarLeft />);
      const panel = openCustomization();
      fireEvent.click(within(panel).getByRole("checkbox", { name: "插件" }));
      fireEvent.contextMenu(panel);
      const resetItem = screen.getByRole("menuitem", { name: "重置自定义设置" });
      fireEvent.pointerDown(resetItem);
      fireEvent.mouseDown(resetItem);
      expect(resetItem.isConnected).toBe(true);
      fireEvent.click(resetItem);
      expect(panel.isConnected).toBe(true);
      expect(within(panel).getByRole("checkbox", { name: "插件" }).getAttribute("aria-checked")).toBe("true");
      expect(within(panel).getByRole("checkbox", { name: "定时任务" }).getAttribute("aria-checked")).toBe("false");
    });

    it("reorders destinations with the drag handle and applies the new sidebar order", async () => {
      localStorage.setItem("minicode.sidebar.organizeMode", "list");
      useAppStore.setState({ isConnected: true });
      render(<SidebarLeft />);
      const panel = openCustomization();
      const row = (id: string) => panel.querySelector<HTMLElement>(`[data-sidebar-customization-row="${id}"]`)!;
      const rect = (top: number) => new DOMRect(20, top, 240, 28);
      vi.spyOn(row("codeReview"), "getBoundingClientRect").mockReturnValue(rect(100));
      vi.spyOn(row("plugins"), "getBoundingClientRect").mockReturnValue(rect(129));
      vi.spyOn(row("projects"), "getBoundingClientRect").mockReturnValue(rect(158));
      vi.spyOn(row("automations"), "getBoundingClientRect").mockReturnValue(rect(187));
      const pointer = (type: string, clientX: number, clientY: number) => Object.assign(
        new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }), { isPrimary: true },
      );
      const handle = within(panel).getByRole("button", { name: "调整插件的顺序" });
      fireEvent(handle, pointer("pointerdown", 250, 143));
      fireEvent(document, pointer("pointermove", 250, 135));
      fireEvent(document, pointer("pointermove", 250, 110));
      fireEvent(document, pointer("pointerup", 250, 110));
      await waitFor(() => {
        const nav = screen.getByRole("navigation", { name: "工作区导航" });
        const labels = within(nav).getAllByRole("button").map(button => button.textContent?.trim());
        expect(labels.indexOf("插件")).toBeLessThan(labels.indexOf("代码审查"));
      });
      expect(localStorage.getItem("minicode.sidebar-customization.v1")).toContain('"plugins","codeReview"');
    });
  });

});
