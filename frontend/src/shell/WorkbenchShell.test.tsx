/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContext, useLayoutEffect } from "react";
import { FloatingComposerContext } from "./floating-composer";
import type { CodeMainChatVisibility } from "./code-main-chat";
import { __resetOpenWebInBrowserForTests, subscribeBrowserRequests } from "../chat/open-web-in-browser";
import { FileOpenTargetIcon } from "../components/FileOpenTargetIcon";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

vi.mock("../desktop/runtime", async original => ({
  ...await original<typeof import("../desktop/runtime")>(),
  desktop: () => nativeDesktop,
  isDesktop: () => nativeDesktop !== null,
  runtime: () => runtimeState,
  getDesktopPreferences: async () => ({ showBottomPanel: true }),
  onDesktopPreferencesChanged: () => () => {},
}));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { showBottomPanel: true }, error: "", update: vi.fn() }) }));

const workspaceRenders = vi.hoisted(() => vi.fn());
const sourceWorkbenchRenders = vi.hoisted(() => vi.fn());
vi.mock("./NativeVSCodeWorkbench", () => ({
  NativeVSCodeWorkbench: (props: { workspaceRoot: string; visible: boolean }) => {
    sourceWorkbenchRenders(props);
    return <main data-testid="source-vscode-workbench" data-visible={String(props.visible)} data-workspace={props.workspaceRoot} />;
  },
}));

vi.mock("../composer/useComposerPlugins", () => ({ useComposerPlugins: () => ({ plugins: [], loading: false, error: "", refresh: vi.fn() }) }));

vi.mock("./SidebarRight", () => ({
  SidebarRight: ({ visible }: { visible?: boolean }) => {
    const composer = useContext(FloatingComposerContext);
    return <button type="button" data-testid="right-sidebar" data-visible={String(visible)}
      data-composer-visible={composer?.visible} onClick={composer?.toggle} data-initial-tab={useAppStore.getState().rightStackTab}>Right sidebar</button>;
  },
}));

vi.mock("./MainSlots", () => ({
  MainSlots: ({ forceChat, mode, bottomDock, rightSidebarInline, onCodeChatVisibilityChange }: {
    forceChat?: boolean; mode?: "split" | "tabs"; bottomDock?: React.ReactNode; rightSidebarInline?: boolean;
    onCodeChatVisibilityChange?: (visibility: CodeMainChatVisibility) => void;
  }) => {
    workspaceRenders();
    useLayoutEffect(() => {
      onCodeChatVisibilityChange?.({ visible: Boolean(forceChat || mode === "split" && !rightSidebarInline),
        auxiliarySlotId: useAppStore.getState().panelSlots.find(slot => slot.kind === "editor")?.id });
    }, [forceChat, mode, onCodeChatVisibilityChange, rightSidebarInline]);
    return <main>{forceChat ? "Chat" : "Code workspace"}<textarea data-composer-input aria-label="主对话输入" />{bottomDock}</main>;
  },
}));
vi.mock("../panels/SideChatPanel", () => ({ SideChatPanel: () => null }));
vi.mock("../panels/BrowserPanel", () => ({
  BrowserPanel: ({ externalTabs }: { externalTabs?: boolean }) => <div data-testid="detached-browser" data-external-tabs={externalTabs} />,
}));
vi.mock("../overlays/SkillsMarketplace", () => ({ SkillsMarketplace: () => <main>Extensions page</main> }));
vi.mock("./ProjectsPage", () => ({ ProjectsPage: () => <main>Projects page</main> }));
vi.mock("../overlays/ScheduledTasksPage", () => ({ ScheduledTasksPage: () => <main>Scheduled page<textarea aria-label="Scheduled task draft" /></main> }));
vi.mock("../overlays/CodeReviewPage", () => ({
  CodeReviewPage: ({ route }: { route: { open: boolean } }) => (
    <section data-testid="code-review-page" data-open={String(route.open)}>Code Review page</section>
  ),
}));
vi.mock("../chat/ChatPane", () => ({ ChatPane: () => <main>Chat</main> }));
vi.mock("../overlays/GeneralTab", () => ({ GeneralTab: () => <div>General settings content</div> }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(), fetchLLMSettings: vi.fn(async () => ({ provider: "custom", custom: {} })) }));

import { useAppStore } from "../stores";
import { HeaderBar } from "./HeaderBar";
import { ChatActionsButton } from "./ChatActionsButton";
import { WorkbenchShell } from "./WorkbenchShell";
import { publishWorkbenchEditorStatus } from "./workbench-status-store";
import { SettingsCenter } from "../overlays/SettingsCenter";
import { closeAutomations, getAutomationsPageState, openAutomations } from "../lib/automations-navigation";
import { closeCodeReview, getCodeReviewRoute, openCodeReview } from "../lib/code-review-navigation";

const leftSidebar = () => document.querySelector<HTMLElement>(".mc-sidebar-left");
const chooseMode = (name: "代码" | "协作") => {
  const menuName = name === "代码" ? "Code" : "MiniCode";
  const modeToggle = screen.queryByRole("button", { name: /切换模式，当前模式：|^切换工作模式$/ });
  if (modeToggle) {
    fireEvent.click(modeToggle);
    fireEvent.click(screen.getByRole("menuitem", { name: menuName, exact: true }));
    return;
  }
  fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
  fireEvent.click(screen.getByRole("button", { name: /切换模式，当前模式：|^切换工作模式$/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: menuName, exact: true }));
};

var runtimeState: { runtimeToken: string; windowOwnerId?: string; initialNavigation?: { detached: boolean; detachedKind: string } } | null = { runtimeToken: "test-token" };
var nativeDesktop: {
  platformInfo: { isDesktop?: boolean; platform: "darwin" };
  windowControls: {
    minimize: () => void;
    maximize: () => void;
    close: () => void;
    getState: () => Promise<{ isMaximized: boolean; isFocused?: boolean; isFullScreen?: boolean; zoomFactor?: number; isAlwaysOnTop?: boolean }>;
    onStateChanged: () => () => void;
    setTitle?: (title: string) => Promise<string>;
    setAlwaysOnTop?: (flag: boolean) => Promise<boolean>;
    returnToMain?: (payload?: { conversationId?: string | null }) => Promise<boolean>;
    openConversation?: (conversationId: string) => Promise<{ windowOwnerId: string; windowInstanceId: string }>;
    detachTarget?: (payload: { kind: "conversation"; conversationId: string }) => Promise<{ windowOwnerId: string; windowInstanceId: string }>;
  };
} | null = null;

// Code no longer consumes MainSlots/renderer IDE controls. These fixtures
// explicitly use the main MiniCode shell for behaviors that still belong to it.
const useMiniCodeShell = (native = false) => {
  useAppStore.setState({ appMode: "cowork" });
  if (native) {
    nativeDesktop = { platformInfo: { platform: "darwin" }, windowControls: {
      minimize: vi.fn(), maximize: vi.fn(), close: vi.fn(),
      getState: async () => ({ isMaximized: false, zoomFactor: 1 }), onStateChanged: () => () => {},
    } };
    window.__MINICODE_RUNTIME__ = { runtimeToken: "test-token", desktop: nativeDesktop } as never;
  }
};
const sourceWorkbench = () => screen.getByTestId("source-vscode-workbench");

describe("WorkbenchShell narrow navigation", () => {
  beforeEach(() => {
    sourceWorkbenchRenders.mockClear();
    closeAutomations();
    closeCodeReview();
    runtimeState = { runtimeToken: "test-token" };
    nativeDesktop = null;
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    useAppStore.setState({
      skillsMarketplaceOpen: false,
      workingDirectory: "",
      recentWorkspaces: [],
      availableSkills: [],
      projectsOpen: false,
      settingsOpen: false,
      modelsOpen: false,
      settingsTab: "general",
      appMode: "code",
      compactPanel: null,
      isConnected: true,
      connectionPhase: "connecting",
      reconnectAttempt: 0,
      reconnectMaxAttempts: null,
      connectionError: null,
      themeMode: "dark",
      leftSidebarWidth: 320,
      rightPanelOpen: true,
      rightPanelExpanded: false,
      rightStackTab: "tasks",
      previewArtifact: null,
      dockCollapsed: true,
      sideChatOpen: false,
      conversationId: "conversation-1",
      pendingConversationSwitchId: null,
      conversations: [{ id: "conversation-1", title: "Test", updatedAt: "2026-07-11T00:00:00Z" }],
      messages: [{ id: "message-1", role: "user", content: "hello", artifacts: [], timestamp: 1 }],
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: true }],
      editorTabs: [],
      activeTabPath: null,
      draft: "",
    });
  });

  afterEach(() => {
    cleanup();
    __resetOpenWebInBrowserForTests();
    delete window.__MINICODE_RUNTIME__;
    vi.unstubAllGlobals();
  });

  it("renders the transferred browser without a duplicate workbench, drawer or Code workspace", async () => {
    useMiniCodeShell(true);
    runtimeState = { runtimeToken: "test-token", initialNavigation: { detached: true, detachedKind: "browser" } };
    useAppStore.setState({ appMode: "code", rightStackTab: "browser", compactPanel: "right" });
    render(<WorkbenchShell />);
    expect((await screen.findByTestId("detached-browser")).getAttribute("data-external-tabs")).toBe("true");
    expect(document.querySelector(".mc-desktop-shell")).toBeNull();
    expect(screen.queryByTestId("right-sidebar")).toBeNull();
    expect(sourceWorkbenchRenders).not.toHaveBeenCalled();
  });

  it.each(["file", "conversation"])("keeps the workspace for a detached %s", kind => {
    useMiniCodeShell(true);
    runtimeState = { runtimeToken: "test-token", initialNavigation: { detached: true, detachedKind: kind } };
    render(<WorkbenchShell />);
    expect(document.querySelector(".mc-desktop-shell")).toBeTruthy();
    expect(screen.queryByTestId("detached-browser")).toBeNull();
  });

  it.each(["system", "light", "dark"] as const)("does not save a delayed native paint over the %s preference", async mode => {
    useMiniCodeShell(true);
    const previous = localStorage.getItem("minicode.theme");
    const root = document.documentElement;
    const previousPaint = root.dataset.theme;
    try {
      useAppStore.getState().setThemeMode(mode);
      const { resolvedTheme } = useAppStore.getState();
      render(<WorkbenchShell />);
      // The preload can still report an older native frame after a mode switch.
      await act(async () => { root.dataset.theme = resolvedTheme === "dark" ? "light" : "dark"; });
      expect(useAppStore.getState()).toMatchObject({ themeMode: mode, resolvedTheme });
      expect(localStorage.getItem("minicode.theme")).toBe(mode);
      await act(async () => { root.dataset.theme = resolvedTheme; });
      expect(localStorage.getItem("minicode.theme")).toBe(mode);
    } finally {
      if (previous === null) localStorage.removeItem("minicode.theme");
      else localStorage.setItem("minicode.theme", previous);
      if (previousPaint === undefined) delete root.dataset.theme;
      else root.dataset.theme = previousPaint;
    }
  });

  it.each([true, false])("uses a single viewport-sized frame only on native macOS (native=%s)", async native => {
    useMiniCodeShell(native);
    const { container } = render(<WorkbenchShell />);
    const shell = container.querySelector<HTMLElement>(".mc-desktop-shell")!;
    expect(shell.hasAttribute("data-app-shell-page-surface")).toBe(native);
    expect(shell.style.position).toBe(native ? "relative" : "fixed");
    expect(shell.style.width).toBe(native ? "100vw" : "");
    expect(shell.style.height).toBe(native ? "100svh" : "");
    expect(shell.style.zIndex).toBe(native ? "0" : "");
    await act(async () => useAppStore.setState({ settingsOpen: true }));
    expect(container.querySelector(".mc-desktop-shell")).toBe(shell);
    expect(shell.querySelector<HTMLElement>(".mc-desktop-workspace")?.hidden).toBe(true);
  });

  it("retains the inline panel's layout during exit but hides an inactive workspace", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    render(<WorkbenchShell />);
    const sidebar = screen.getByTestId("right-sidebar");
    const wrapper = sidebar.closest<HTMLElement>("[data-side=right]")!.parentElement!;
    act(() => useAppStore.getState().setRightPanelOpen(false));
    expect(sidebar.dataset.visible).toBe("false");
    expect(wrapper.style.display).toBe("contents");
    expect(wrapper.style.pointerEvents).toBe("none");
    act(() => useAppStore.setState({ projectsOpen: true }));
    expect(wrapper.style.display).toBe("none");
    act(() => useAppStore.setState({ projectsOpen: false, rightPanelOpen: true }));
    expect(screen.getByTestId("right-sidebar")).toBe(sidebar);
    expect(sidebar.dataset.visible).toBe("true");
  });

  it("keeps native window controls live while Settings hides the mounted workspace and sidebar", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const minimize = vi.fn();
    nativeDesktop = { platformInfo: { platform: "darwin" }, windowControls: { minimize, maximize: vi.fn(), close: vi.fn(),
      getState: vi.fn(async () => ({ isMaximized: false })), onStateChanged: vi.fn(() => () => {}) } };
    const { container } = render(<WorkbenchShell />);
    const titlebar = screen.getByRole("banner");
    const left = leftSidebar()!;
    const input = screen.getByRole("textbox", { name: "主对话输入" }) as HTMLTextAreaElement;
    const sidebar = screen.getByTestId("right-sidebar");
    fireEvent.change(input, { target: { value: "unfinished workspace draft" } });
    act(() => useAppStore.setState({ settingsOpen: true }));
    const workspace = container.querySelector<HTMLElement>(".mc-desktop-workspace")!;
    expect(workspace.hidden).toBe(true);
    expect(workspace.style.display).toBe("none");
    expect(screen.queryByRole("textbox", { name: "主对话输入" })).toBeNull();
    expect(screen.getByRole("banner")).toBe(titlebar);
    expect(leftSidebar()).toBe(left);
    expect(titlebar.closest("[hidden]")).toBeNull();
    expect(left.closest("[hidden]")).toBe(workspace);
    fireEvent.click(screen.getByRole("button", { name: "最小化" }));
    expect(minimize).toHaveBeenCalledOnce();
    expect(input.isConnected).toBe(true);
    expect(screen.getByTestId("right-sidebar")).toBe(sidebar);
    expect(sidebar.dataset.visible).toBe("false");
    act(() => useAppStore.setState({ settingsOpen: false }));
    expect(screen.getByRole("textbox", { name: "主对话输入" })).toBe(input);
    expect(input.value).toBe("unfinished workspace draft");
    expect(workspace.hidden).toBe(false);
  });

  it("keeps a compact sidebar instance hidden during settings and restores its drawer", () => {
    useMiniCodeShell();
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    const sidebar = leftSidebar()!;
    act(() => useAppStore.setState({ settingsOpen: true }));
    expect(sidebar.isConnected).toBe(true);
    expect(screen.queryByRole("dialog", { name: "左侧栏" })).toBeNull();
    expect(screen.queryByRole("button", { name: /切换模式，当前模式：/ })).toBeNull();
    act(() => useAppStore.setState({ settingsOpen: false }));
    expect(screen.getByRole("dialog", { name: "左侧栏" })).toBeTruthy();
    expect(leftSidebar()!).toBe(sidebar);
  });

  it("keeps the workspace out of parent capability notifications", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const Parent = () => { useAppStore(state => state.runtimeCapabilities); return <WorkbenchShell />; };
    render(<Parent />);
    workspaceRenders.mockClear();
    act(() => useAppStore.setState({ runtimeCapabilities: { version: 1, tools: [], commands: [], skills: [], summary: {} } as never }));
    expect(workspaceRenders).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "主对话输入" })).toBeTruthy();
  });

  it.each([390, 1440])("opens an empty native tab strip without launching the browser at %i px", width => {
    useMiniCodeShell(true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    useAppStore.setState({ rightPanelOpen: false, draft: "主对话草稿", rightStackTab: "tasks" });
    const request = vi.fn();
    subscribeBrowserRequests(request);
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    expect(useAppStore.getState()).toMatchObject({
      rightPanelOpen: true, rightStackTab: "newtab", draft: "主对话草稿", compactPanel: width === 390 ? "right" : null,
    });
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByTestId("right-sidebar").dataset.visible).toBe("true");
    expect(localStorage.getItem("minicode.layout.right-open")).toBe("1");
  });

  it.each(["files", "diff", "newtab", "browser"] as const)("keeps a retained native %s tab when the panel is toggled", tab => {
    useMiniCodeShell(true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ rightStackTab: tab, draft: "unsent" });
    const request = vi.fn();
    subscribeBrowserRequests(request);
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "隐藏标签页" }));
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: tab, draft: "unsent" });
    expect(request).not.toHaveBeenCalled();
  });

  it("returns from full view to split view before hiding and restoring the native tabs", () => {
    useMiniCodeShell(true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", rightPanelExpanded: true, draft: "retained" });
    render(<WorkbenchShell />);
    const split = screen.getByRole("button", { name: "进入分屏视图" });
    expect(split.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(split);
    expect(useAppStore.getState()).toMatchObject({ rightPanelExpanded: false, rightPanelOpen: true });
    const hide = screen.getByRole("button", { name: "隐藏标签页" });
    expect(hide).toBe(split);
    expect(hide.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(hide);
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "browser", draft: "retained" });
  });

  it("uses the existing side panel as the primary workspace and releases it for composer focus", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ rightStackTab: "browser" });
    const { container } = render(<WorkbenchShell />);
    const workspace = screen.getByText("Chat");
    const sidebar = screen.getByTestId("right-sidebar");
    act(() => useAppStore.getState().setRightPanelExpanded(true));
    expect(container.querySelector<HTMLElement>(".workbench-primary")!.dataset.floating).toBe("true");
    expect(screen.getByRole("textbox", { name: "主对话输入" }).isConnected).toBe(true);
    expect(workspace.isConnected).toBe(true);
    expect(screen.getByTestId("right-sidebar")).toBe(sidebar);
    expect(sidebar.getAttribute("data-visible")).toBe("true");
    act(() => window.dispatchEvent(new Event("composer:focus")));
    expect(useAppStore.getState().rightPanelExpanded).toBe(false);
    expect(container.querySelector<HTMLElement>(".workbench-primary")!.style.display).toBe("flex");
    expect(screen.getByText("Chat")).toBe(workspace);
  });

  it("keeps the floating draft preference local to its owner and reveals blocking prompts immediately", () => {
    useMiniCodeShell(true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ rightStackTab: "browser", draft: "unsent" });
    const { container } = render(<WorkbenchShell />);
    const primary = container.querySelector<HTMLElement>(".workbench-primary")!;
    const trigger = screen.getByTestId("right-sidebar");
    expect(trigger.dataset.composerVisible).toBeUndefined();
    act(() => useAppStore.getState().setRightPanelExpanded(true));
    expect(trigger.dataset.composerVisible).toBe("true");
    fireEvent.click(trigger);
    expect(primary.dataset.floatingComposerHidden).toBe("true");

    const request = { requestId: "prompt", toolName: "read", args: {}, conversationId: "conversation-1" };
    act(() => useAppStore.setState({ pendingApproval: { ...request, conversationId: "other" } }));
    expect(primary.dataset.floatingComposerHidden).toBe("true");
    act(() => useAppStore.setState({ pendingApproval: request }));
    expect(primary.dataset.floatingComposerHidden).toBeUndefined();
    expect(trigger.dataset.composerVisible).toBeUndefined();
    act(() => useAppStore.setState({ pendingApproval: null }));
    expect(primary.dataset.floatingComposerHidden).toBe("true");
    act(() => useAppStore.setState({ pendingConversationSwitchId: "other" }));
    expect(trigger.dataset.composerVisible).toBeUndefined();
    act(() => useAppStore.setState({ conversationId: "other", pendingConversationSwitchId: null }));
    expect(trigger.dataset.composerVisible).toBe("true");
    act(() => useAppStore.setState({ conversationId: "conversation-1" }));
    expect(trigger.dataset.composerVisible).toBe("false");

    act(() => useAppStore.setState({ rightStackTab: "preview" }));
    expect(trigger.dataset.composerVisible).toBeUndefined();
    expect(primary.dataset.floatingComposerHidden).toBeUndefined();
    act(() => useAppStore.setState({ rightStackTab: "browser" }));
    expect(trigger.dataset.composerVisible).toBe("false");
    act(() => window.dispatchEvent(new Event("composer:focus")));
    expect(primary.dataset.floatingComposerHidden).toBeUndefined();
    expect(useAppStore.getState()).toMatchObject({ draft: "unsent", rightPanelExpanded: false });
  });

  it("expands a narrow drawer into the workspace without retaining a modal focus trap", () => {
    useMiniCodeShell(true);
    useAppStore.setState({ rightStackTab: "browser" });
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
    act(() => useAppStore.getState().setRightPanelExpanded(true));
    expect(screen.queryByRole("dialog", { name: "右侧面板" })).toBeNull();
    expect(screen.getByTestId("right-sidebar").getAttribute("data-visible")).toBe("true");
    act(() => useAppStore.getState().setRightPanelExpanded(false));
    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
  });

  it("preserves the workbench and sidebars while visiting plugins and skills", async () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    render(<WorkbenchShell />);
    const workspace = screen.getByText("Chat");
    const sidebar = screen.getByTestId("right-sidebar");
    act(() => useAppStore.setState({ skillsMarketplaceOpen: true }));
    await screen.findByText("Extensions page");
    expect(leftSidebar()!).toBeTruthy();
    expect(workspace.isConnected).toBe(true);
    expect(screen.getByTestId("right-sidebar")).toBe(sidebar);
    expect(sidebar.dataset.visible).toBe("false");
    act(() => useAppStore.setState({ skillsMarketplaceOpen: false }));
    expect(screen.getByText("Chat")).toBe(workspace);
    expect(sidebar.dataset.visible).toBe("true");
  });

  it("opens the existing sidebars as drawers and closes them with Escape", () => {
    useMiniCodeShell(true);
    render(<WorkbenchShell />);

    expect(leftSidebar()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(screen.getByRole("dialog", { name: "左侧栏" })).toBeTruthy();
    expect(leftSidebar()!).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(leftSidebar()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
    expect(screen.getByTestId("right-sidebar")).toBeTruthy();
  });

  it("releases the compact drawer when review or preview context returns to the composer", () => {
    useMiniCodeShell(true);
    useAppStore.setState({ rightStackTab: "diff" });
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    const sidebar = screen.getByTestId("right-sidebar");
    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();

    act(() => window.dispatchEvent(new Event("composer:focus")));

    expect(screen.queryByRole("dialog", { name: "右侧面板" })).toBeNull();
    expect(sidebar.isConnected).toBe(true);
    expect(sidebar.dataset.visible).toBe("false");
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "diff" });
    const composer = screen.getByRole("textbox", { name: "主对话输入" });
    composer.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", cancelable: true, bubbles: true });
    composer.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(composer);
    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    expect(screen.getByTestId("right-sidebar")).toBe(sidebar);
    expect(sidebar.dataset.visible).toBe("true");
  });

  it("keeps the wide review visible when context is added to the composer", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    useAppStore.setState({ rightStackTab: "diff" });
    render(<WorkbenchShell />);
    const sidebar = screen.getByTestId("right-sidebar");
    act(() => window.dispatchEvent(new Event("composer:focus")));
    expect(screen.getByTestId("right-sidebar")).toBe(sidebar);
    expect(sidebar.dataset.visible).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightStackTab: "diff" });
  });

  it("uses the existing mode icon while the source workbench owns Code commands and status", () => {
    const { container } = render(<WorkbenchShell />);
    const mode = screen.getByRole("button", { name: "切换工作模式" });
    expect(mode.querySelector("svg")).toBeTruthy();
    expect(sourceWorkbench()).toBeTruthy();
    expect(container.querySelector(".mc-code-command-center,.mc-connection-status,[data-testid='code-layout-controls']")).toBeNull();
    fireEvent.click(mode);
    expect(screen.getByRole("menuitem", { name: "MiniCode", exact: true })).toBeTruthy();
    expect(sourceWorkbench().dataset.visible).toBe("false");
    expect(useAppStore.getState().quickOpenVisible).toBe(false);
  });

  it("never renders a connection banner or header connection status badge when disconnected, reconnecting, or failed", () => {
    useMiniCodeShell();
    render(<WorkbenchShell />);

    act(() => useAppStore.setState({ isConnected: false }));
    expect(document.querySelector(".mc-connection-banner")).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
    expect(screen.queryByTestId("connection-banner-retry")).toBeNull();

    act(() => useAppStore.setState({
      isConnected: false,
      connectionPhase: "reconnecting",
      reconnectAttempt: 1,
      reconnectMaxAttempts: 5,
      connectionError: null,
    }));
    expect(document.querySelector(".mc-connection-banner")).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
    expect(screen.queryByTestId("connection-banner-retry")).toBeNull();

    act(() => useAppStore.setState({
      connectionPhase: "failed",
      connectionError: "连接认证已失效，请重新登录。",
    }));
    expect(document.querySelector(".mc-connection-banner")).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
    expect(screen.queryByTestId("connection-banner-retry")).toBeNull();

    act(() => useAppStore.setState({ isConnected: true, connectionPhase: "connected", connectionError: null }));
    expect(document.querySelector(".mc-connection-banner")).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
  });

  it("does not render git or budget dock chrome in Code mode", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    useAppStore.setState({ contextUsage: { used: 1_000, limit: 10_000 } });

    render(<WorkbenchShell />);

    expect(screen.queryByText("Budget")).toBeNull();
    expect(screen.queryByText("Git")).toBeNull();
    expect(screen.queryByTitle(/Context usage:/)).toBeNull();
  });

  it("uses drawer layout through the 1023px compact breakpoint", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1023 });
    render(<WorkbenchShell />);

    expect(leftSidebar()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(screen.getByRole("dialog", { name: "左侧栏" })).toBeTruthy();
  });

  it("keeps sidebars in drawers while the window cannot fit the full context card", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1199 });
    render(<WorkbenchShell />);

    expect(leftSidebar()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(screen.getByRole("dialog", { name: "左侧栏" })).toBeTruthy();
  });

  it("returns sidebars to the inline layout at 1600px", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    render(<WorkbenchShell />);

    expect(leftSidebar()!).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "左侧栏" })).toBeNull();
  });

  it("does not render a connection banner or header badge in browser preview without a desktop runtime token", () => {
    useMiniCodeShell();
    runtimeState = null;
    useAppStore.setState({ isConnected: false });

    render(<WorkbenchShell />);

    expect(document.querySelector(".mc-connection-banner")).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
    expect(within(screen.getByRole("banner")).queryByRole("img", { name: "浏览器预览模式" })).toBeNull();
  });

  it("keeps old desktop tool state dormant while the source workbench owns Code tools", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    useAppStore.setState({ rightPanelOpen: false, dockCollapsed: true, rightStackTab: "tasks" });
    render(<WorkbenchShell />);
    expect(sourceWorkbench()).toBeTruthy();
    expect(screen.queryByTestId("right-sidebar")).toBeNull();
    expect(screen.queryByRole("button", { name: "打开终端" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, dockCollapsed: true, rightStackTab: "tasks" });
  });

  it("keeps 1000px source Code out of the old renderer three-column layout", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    render(<WorkbenchShell />);

    expect(leftSidebar()).toBeNull();
    expect(sourceWorkbench()).toBeTruthy();
    expect(screen.queryByTestId("right-sidebar")).toBeNull();
    expect(screen.queryByRole("button", { name: "打开左侧栏" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开右侧栏" })).toBeNull();
  });

  it("switches an already mounted workbench into compact drawers after resize", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600, writable: true });
    render(<WorkbenchShell />);
    expect(leftSidebar()!).toBeTruthy();

    act(() => {
      window.innerWidth = 1199;
      window.dispatchEvent(new Event("resize"));
    });

    expect(leftSidebar()).toBeNull();
    expect(screen.getByRole("button", { name: "打开左侧栏" })).toBeTruthy();
  });

  it("opens the compact right drawer for programmatic Preview navigation", () => {
    useMiniCodeShell();
    useAppStore.setState({ rightPanelOpen: false, rightStackTab: "tasks" });
    render(<WorkbenchShell />);

    act(() => useAppStore.setState({ rightPanelOpen: true, rightStackTab: "preview" }));

    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
    expect(screen.getByTestId("right-sidebar").getAttribute("data-initial-tab")).toBe("preview");
  });

  it("does not reopen a closed compact preview on async completion but opens a new request", () => {
    useMiniCodeShell(true);
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "preview" });
    render(<WorkbenchShell />);

    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭右侧面板" }));
    expect(screen.queryByRole("dialog", { name: "右侧面板" })).toBeNull();

    act(() => useAppStore.setState({
      previewArtifact: {
        artifactId: "attachment-1",
        content: "",
        name: "first.pdf",
        loading: false,
        source: "attachment",
        loadedAt: 2,
      },
    }));
    expect(screen.queryByRole("dialog", { name: "右侧面板" })).toBeNull();

    act(() => useAppStore.getState().setRightStackTab("preview"));

    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
    expect(screen.getByTestId("right-sidebar").getAttribute("data-initial-tab")).toBe("preview");
  });

  it("moves an open wide preview into the drawer when the viewport becomes compact", () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1600 });
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "preview", previewArtifact: {
      artifactId: "attachment-1", content: "", name: "first.pdf", loading: true, source: "attachment", loadedAt: 1,
    } });
    render(<WorkbenchShell />);
    expect(screen.queryByRole("dialog", { name: "右侧面板" })).toBeNull();
    act(() => { Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 }); window.dispatchEvent(new Event("resize")); });
    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
  });

  it("restores the main sidebar state after the source Code workbench returns to MiniCode", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    useAppStore.setState({ appMode: "cowork", conversations: [], messages: [], leftSidebarWidth: 412, leftSidebarExpandedWidth: 412 });
    render(<WorkbenchShell />);
    expect(leftSidebar()).toBeTruthy();
    chooseMode("代码");
    expect(leftSidebar()).toBeNull();
    expect(sourceWorkbench()).toBeTruthy();
    chooseMode("协作");
    expect(sourceWorkbenchRenders).toHaveBeenCalled();
    expect(screen.queryByTestId("source-vscode-workbench")).toBeNull();
    expect(leftSidebar()).toBeTruthy();
    expect(useAppStore.getState().leftSidebarWidth).toBe(412);
  });

  it.each([390, 1199, 1600])("keeps stored workspace and unsaved content through source mode navigation and resizing from %s px", (width) => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    useAppStore.setState({ appMode: "cowork", editorTabs: [{ id: "retained-file", path: "src/main.ts", content: "unsaved", original: "disk", loading: false }], draft: "retained chat question" });
    render(<WorkbenchShell />);
    const messages = useAppStore.getState().messages;
    const tabs = useAppStore.getState().editorTabs;
    chooseMode("代码");
    expect(useAppStore.getState().appMode).toBe("code");
    expect(sourceWorkbench()).toBeTruthy();
    expect(screen.queryAllByRole("navigation", { name: "应用导航" })).toHaveLength(0);
    expect(screen.queryByRole("textbox", { name: "主对话输入" })).toBeNull();
    expect(useAppStore.getState().editorTabs).toBe(tabs);
    act(() => { window.innerWidth = width < 1200 ? 1600 : 390; window.dispatchEvent(new Event("resize")); });
    chooseMode("协作");
    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(screen.getByText("Chat")).toBeTruthy();
    expect(screen.queryByTestId("source-vscode-workbench")).toBeNull();
    expect(screen.queryByRole("tablist", { name: "工作模式" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "主工作区" })).toBeNull();
    expect(useAppStore.getState().messages).toBe(messages);
    expect(useAppStore.getState().conversationId).toBe("conversation-1");
    expect(useAppStore.getState().draft).toBe("retained chat question");
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved");
  });

  it("opens Settings through the unified sidebar footer profile while retaining the workspace", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    useAppStore.setState({ appMode: "cowork" });
    render(<><WorkbenchShell /><SettingsCenter /></>);
    expect(document.querySelector(".mc-navigation-rail")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "应用导航" })).toBeNull();
    expect(screen.getByRole("button", { name: "打开个人资料菜单", exact: true }).closest(".mc-sidebar-footer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Git 与工作树" })).toBeNull();
    const workspace = screen.getByText("Chat");
    const sidebar = leftSidebar()!;
    const input = screen.getByRole("textbox", { name: "主对话输入" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Unsent settings round-trip draft" } });
    fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general", conversationId: "conversation-1" });
    expect(useAppStore.getState().messages[0].id).toBe("message-1");
    expect(screen.getByText("Chat")).toBe(workspace);
    expect(leftSidebar()!).toBe(sidebar);
    expect(screen.queryByRole("textbox", { name: "主对话输入" })).toBeNull();
    const settingsWorkspace = document.querySelector<HTMLElement>(".settings-workspace")!;
    expect(settingsWorkspace.getAttribute("data-settings-layout")).toBe("classic");
    fireEvent.click(screen.getByRole("link", { name: "返回应用" }));
    expect(screen.getByRole("textbox", { name: "主对话输入" })).toBe(input);
    expect(input.value).toBe("Unsent settings round-trip draft");
    expect(leftSidebar()).toBe(sidebar);
  });

  it("keeps the collapsed sidebar mounted and restores its chosen width", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    useAppStore.setState({ appMode: "cowork", leftSidebarWidth: 0, leftSidebarExpandedWidth: 336 });
    render(<WorkbenchShell />);

    const sidebar = leftSidebar()!;
    expect(sidebar.style.width).toBe("0px");
    expect(screen.getByRole("button", { name: "打开左侧栏" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(leftSidebar()!).toBe(sidebar);
    expect(useAppStore.getState().leftSidebarWidth).toBe(336);
    expect(sidebar.style.width).toBe("336px");
  });

  it("never renders the retired global navigation rail", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    useAppStore.setState({ appMode: "cowork" });
    render(<WorkbenchShell />);
    expect(document.querySelector(".mc-navigation-rail")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "应用导航" })).toBeNull();
    const nav = screen.getByRole("navigation", { name: "工作区导航" });
    expect(within(nav).getByRole("button", { name: "新聊天" })).toBeTruthy();
    const more = within(nav).getByRole("button", { name: "更多" });
    fireEvent.click(more);
    expect(screen.getByRole("menuitem", { name: "定时任务" })).toBeTruthy();
    fireEvent.click(more);
    expect(within(nav).getByRole("button", { name: "插件" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "项目" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开个人资料菜单" }).closest(".mc-sidebar-footer")).toBeTruthy();
  });

  it("closes a narrow drawer after its content completes navigation", () => {
    useMiniCodeShell();
    render(<WorkbenchShell />);

    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    chooseMode("代码");

    expect(screen.queryByRole("dialog", { name: "左侧栏" })).toBeNull();
  });

  it("hides the narrow side-chat panel without closing its thread", () => {
    useMiniCodeShell();
    render(<WorkbenchShell />);
    act(() => useAppStore.getState().toggleSideChat());
    expect(screen.getByRole("dialog", { name: "右侧面板" }).getAttribute("tabindex")).toBe("-1");
    expect(document.body.style.overflow).toBe("hidden");

    fireEvent.click(screen.getByRole("button", { name: "关闭右侧面板" }));

    expect(screen.queryByRole("dialog", { name: "右侧面板" })).toBeNull();
    expect(useAppStore.getState().sideChatOpen).toBe(true);
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps Side Chat and narrow drawers mutually exclusive", () => {
    useMiniCodeShell();
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(screen.getByRole("dialog", { name: "左侧栏" })).toBeTruthy();

    act(() => useAppStore.getState().toggleSideChat());

    expect(screen.queryByRole("dialog", { name: "左侧栏" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
  });

  it("keeps the same right panel mounted when a desktop is narrowed and hidden", () => {
    useMiniCodeShell(true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440, writable: true });
    render(<WorkbenchShell />);
    const panel = screen.getByTestId("right-sidebar");
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => { window.innerWidth = 390; window.dispatchEvent(new Event("resize")); });
    expect(screen.getByTestId("right-sidebar")).toBe(panel);
    fireEvent.click(screen.getByRole("button", { name: "显示标签页" }));
    expect(screen.getByRole("dialog", { name: "右侧面板" })).toBeTruthy();
    expect(screen.getByTestId("right-sidebar")).toBe(panel);
  });

  it("keeps the Chat titlebar free of editor controls while the real panel route remains available", () => {
    useAppStore.setState({ appMode: "chat" });
    render(<WorkbenchShell />);

    expect(screen.queryByRole("button", { name: /左侧栏/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /右侧栏/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "命令面板" })).toBeNull();
    act(() => useAppStore.getState().setRightStackTab("browser"));
    expect(screen.getByTestId("right-sidebar").getAttribute("data-initial-tab")).toBe("browser");
  });

  it("uses the Source Cowork titlebar without adding editor palette, terminal, panel or connection controls", () => {
    useAppStore.setState({ appMode: "cowork", conversations: [], messages: [] });
    render(<WorkbenchShell />);

    expect(screen.getByRole("button", { name: "打开左侧栏" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开右侧栏" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开终端" })).toBeNull();
    expect(screen.queryByRole("button", { name: "命令面板" })).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
    expect(screen.getByText("Chat")).toBeTruthy();
    expect(screen.queryByText("Cowork")).toBeNull();
  });

  it("keeps an empty Code entry on the source workbench without redirecting to an app tool page", () => {
    useAppStore.setState({ appMode: "code", conversationId: null, conversations: [], messages: [] });
    render(<WorkbenchShell />);
    expect(sourceWorkbench()).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换工作模式" })).toBeTruthy();
    expect(screen.queryByTestId("right-sidebar")).toBeNull();
    expect(screen.queryByText("Code workspace")).toBeNull();
    expect(useAppStore.getState().skillsMarketplaceOpen).toBe(false);
    expect(useAppStore.getState().appMode).toBe("code");
  });

  it("opens Projects without remounting the hidden chat or discarding its draft", async () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "主对话输入" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "preserved project-switch draft" } });
    const sidebar = leftSidebar()!;
    act(() => useAppStore.setState({ projectsOpen: true }));
    expect(await screen.findByText("Projects page")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "主对话输入" })).toBeNull();
    expect(input.isConnected).toBe(true);
    expect(sidebar.isConnected).toBe(true);
    expect(sidebar.closest("[hidden]")).toBeNull();
    expect(screen.getByText("Projects page").closest(".workbench-stage")).toBeTruthy();
    expect(screen.getByTestId("right-sidebar").dataset.visible).toBe("false");
    act(() => useAppStore.setState({ projectsOpen: false }));
    expect(screen.getByRole("textbox", { name: "主对话输入" })).toBe(input);
    expect(input.value).toBe("preserved project-switch draft");
  });

  it("opens Scheduled beside the unified sidebar while keeping the hidden workspace and task draft mounted", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ appMode: "cowork" });
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "主对话输入" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "preserved Scheduled navigation draft" } });
    const sidebar = leftSidebar()!;
    fireEvent.click(screen.getByRole("button", { name: "更多", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "定时任务", exact: true }));
    expect(await screen.findByText("Scheduled page")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "主对话输入" })).toBeNull();
    expect(input.isConnected).toBe(true);
    expect(sidebar.isConnected).toBe(true);
    expect(sidebar.closest("[hidden]")).toBeNull();
    expect(sidebar.closest(".workbench-mode-body")).toBeTruthy();
    expect(screen.getByText("Scheduled page").closest(".workbench-stage")).toBeTruthy();
    expect(screen.getByTestId("right-sidebar").dataset.visible).toBe("false");
    expect(useAppStore.getState().settingsOpen).toBe(false);
    const scheduledInput = screen.getByRole("textbox", { name: "Scheduled task draft" }) as HTMLTextAreaElement;
    fireEvent.change(scheduledInput, { target: { value: "unsubmitted Scheduled task" } });
    fireEvent.click(screen.getByRole("button", { name: "收起左侧栏" }));
    expect(useAppStore.getState().leftSidebarWidth).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "打开左侧栏" }));
    expect(useAppStore.getState().leftSidebarWidth).toBeGreaterThan(0);
    fireEvent.click(within(screen.getByRole("navigation", { name: "工作区导航" })).getByRole("button", { name: "新聊天", exact: true }));
    expect(screen.getByRole("textbox", { name: "主对话输入" })).toBe(input); expect(input.value).toBe("preserved Scheduled navigation draft");
    expect(scheduledInput.isConnected).toBe(true); expect(scheduledInput.closest("[hidden]")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "更多", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "定时任务", exact: true }));
    expect(screen.getByRole("textbox", { name: "Scheduled task draft" })).toBe(scheduledInput); expect(scheduledInput.value).toBe("unsubmitted Scheduled task");
  });

  it("preserves a stored maximized panel while source Code owns navigation and keeps the shared chat toggle available", () => {
    render(<WorkbenchShell />);
    act(() => {
      useAppStore.setState({
        panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true, maximized: true }],
      });
    });

    expect(screen.queryByRole("button", { name: /左侧栏/ })).toBeNull();
    expect(sourceWorkbench()).toBeTruthy();
    expect(useAppStore.getState().panelSlots[0]).toMatchObject({ id: "editor", maximized: true });
    const closeChat = screen.getByRole("button", { name: "关闭右侧栏" });
    expect(closeChat.getAttribute("aria-controls")).toBe("workbench-main-chat");
    fireEvent.click(closeChat);
    expect(screen.getByRole("button", { name: "打开右侧栏" })).toBeTruthy();
    expect(useAppStore.getState().panelSlots[0].maximized).toBe(true);
  });
  it("omits any reconnect banner button after transport failure", () => {
    useMiniCodeShell();
    useAppStore.setState({ isConnected: false, connectionPhase: "failed", connectionError: "Service unavailable" });
    render(<WorkbenchShell />);
    expect(screen.queryByRole("button", { name: "重新连接" })).toBeNull();
    expect(document.querySelector(".mc-connection-banner")).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
  });

  it("sets compact page gutter only when an expanded contextual left sidebar is visible", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ appMode: "cowork" });
    render(<WorkbenchShell />);
    const workspace = () => document.querySelector<HTMLElement>(".mc-desktop-workspace")!;
    expect(workspace().getAttribute("data-app-shell-compact-page-gutter")).toBe("true");
    act(() => useAppStore.setState({ leftSidebarWidth: 0 }));
    expect(workspace().getAttribute("data-app-shell-compact-page-gutter")).toBeNull();
    act(() => useAppStore.setState({ leftSidebarWidth: 320, projectsOpen: true }));
    expect(workspace().getAttribute("data-app-shell-compact-page-gutter")).toBe("true");
    expect(leftSidebar()!.closest("[hidden]")).toBeNull();
    act(() => useAppStore.setState({ projectsOpen: false }));
    expect(workspace().getAttribute("data-app-shell-compact-page-gutter")).toBe("true");
  });

  it("FE-CODE-ENTER-COLLAPSE-APP-SIDEBAR: retains main sidebar width and draft through source Code mode navigation", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ appMode: "cowork", leftSidebarWidth: 412, leftSidebarExpandedWidth: 412,
      codeModeAutoCollapsedLeftSidebar: false, editorExplorerOpen: true, draft: "Keep code sidebar draft" });
    render(<WorkbenchShell />);
    expect(leftSidebar()!.style.width).toBe("412px");
    chooseMode("代码");
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", leftSidebarWidth: 0, leftSidebarExpandedWidth: 412,
      codeModeAutoCollapsedLeftSidebar: true, editorExplorerOpen: true, draft: "Keep code sidebar draft" });
    expect(sourceWorkbench()).toBeTruthy();
    expect(leftSidebar()).toBeNull();
    expect(screen.queryByRole("button", { name: "收起左侧栏" })).toBeNull();
    chooseMode("协作");
    expect(useAppStore.getState().leftSidebarWidth).toBe(412);
    expect(leftSidebar()!.style.width).toBe("412px");
    chooseMode("代码");
    expect(useAppStore.getState().leftSidebarWidth).toBe(0);
    chooseMode("协作");
    expect(useAppStore.getState().leftSidebarWidth).toBe(412);
    expect(useAppStore.getState().draft).toBe("Keep code sidebar draft");
  });

  it("FE-CODE-PRIMARY-CHAT-RIGHT-PANE: source Code keeps its shared chat mounted through the right toggle without creating a browser tab", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const onBrowserRequest = vi.fn();
    subscribeBrowserRequests(onBrowserRequest);
    useAppStore.setState({ appMode: "code", workbenchLayout: "tabs", rightPanelOpen: false, rightPanelExpanded: false, rightStackTab: "tasks",
      panelSlots: [{ id: "main-chat", kind: "chat", label: "Chat", focused: false }, { id: "main-editor", kind: "editor", label: "File", focused: true }] });
    render(<WorkbenchShell />);
    expect(sourceWorkbench()).toBeTruthy();
    const chat = document.querySelector<HTMLElement>("#workbench-main-chat main")!;
    expect(chat).toBeTruthy();
    const close = screen.getByRole("button", { name: "关闭右侧栏" });
    expect(close.getAttribute("aria-expanded")).toBe("true");
    expect(chat.closest("aside")?.hidden).toBe(false);
    expect(chat.closest("aside")?.inert).toBe(false);
    fireEvent.click(close);
    expect(chat.isConnected).toBe(true);
    expect(chat.closest("aside")?.hidden).toBe(true);
    expect(chat.closest("aside")?.inert).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "打开右侧栏" }));
    expect(document.querySelector("#workbench-main-chat main")).toBe(chat);
    expect(chat.closest("aside")?.hidden).toBe(false);
    expect(chat.closest("aside")?.inert).toBe(false);
    expect(onBrowserRequest).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ workbenchLayout: "tabs", rightStackTab: "tasks", rightPanelOpen: false });
  });

  it("W10VSC-01 / W10VSC-05: source Code owns its status bar and Command Center without renderer duplicates", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ appMode: "code", settingsOpen: false, workingDirectory: "/workspace/demo",
      workspaceGit: { branch: "codex/parity", isWorktree: false, currentPath: "/workspace/demo" } });
    render(<WorkbenchShell />);
    expect(sourceWorkbench().dataset.workspace).toBe("/workspace/demo");
    expect(screen.queryByTestId("code-command-center")).toBeNull();
    expect(screen.queryByTestId("workbench-global-statusbar")).toBeNull();
    expect(useAppStore.getState().workspaceGit?.branch).toBe("codex/parity");
    act(() => useAppStore.setState({ appMode: "cowork" }));
    expect(screen.queryByTestId("source-vscode-workbench")).toBeNull();
    expect(screen.getByText("Chat")).toBeTruthy();
  });

  it.each(["settings", "models", "projects", "plugins", "automations"] as const)(
    "releases source Code on the %s app page and restores the same stored workspace and unfinished input",
    async page => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      const dirtyTab = { path: "/workspace/app.ts", content: "unsaved code", dirty: true };
      useAppStore.setState({ appMode: "code", workingDirectory: "/workspace", editorTabs: [dirtyTab as never], activeTabPath: dirtyTab.path, draft: "unfinished draft" });
      render(<WorkbenchShell />);
      expect(sourceWorkbench().dataset.workspace).toBe("/workspace");
      act(() => {
        if (page === "automations") openAutomations();
        else useAppStore.setState({ settingsOpen: page === "settings", modelsOpen: page === "models",
          projectsOpen: page === "projects", skillsMarketplaceOpen: page === "plugins" });
      });
      expect(screen.queryByTestId("source-vscode-workbench")).toBeNull();
      expect(screen.queryByTestId("code-command-center")).toBeNull();
      expect(screen.queryByTestId("workbench-global-statusbar")).toBeNull();
      expect(useAppStore.getState().editorTabs[0]).toBe(dirtyTab);
      expect(useAppStore.getState().draft).toBe("unfinished draft");
      act(() => { closeAutomations(); useAppStore.setState({ settingsOpen: false, modelsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false }); });
      expect(sourceWorkbench().dataset.workspace).toBe("/workspace");
      expect(useAppStore.getState().editorTabs[0]).toBe(dirtyTab);
      expect(useAppStore.getState().draft).toBe("unfinished draft");
    },
  );

  it("W10FW2-04 (UI13-01): clamps macOS HeaderBar leadingWidth <= 230px at 850px with leftSidebarWidth=520 and rightPanelOpen", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 850 });
    nativeDesktop = {
      platformInfo: { platform: "darwin" },
      windowControls: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        getState: vi.fn(async () => ({ isMaximized: false })),
        onStateChanged: vi.fn(() => () => {}),
      },
    };
    window.__MINICODE_RUNTIME__ = { desktop: nativeDesktop } as never;
    useAppStore.setState({
      appMode: "cowork",
      leftSidebarWidth: 520,
      rightPanelOpen: true,
      rightPanelExpanded: false,
      settingsOpen: false,
    });
    const { container } = render(<WorkbenchShell />);
    const headerStart = container.querySelector<HTMLElement>(".mc-header-start")!;
    expect(parseFloat(headerStart.style.minWidth)).toBeLessThanOrEqual(230);
    expect(parseFloat(headerStart.style.minWidth)).toBeGreaterThanOrEqual(200);
  });

  it("W10FW2-06: source Code owns navigation without dispatching old renderer editor events", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ appMode: "code", settingsOpen: false });
    publishWorkbenchEditorStatus({
      fileName: "a.ts",
      filePath: "a.ts",
      dirty: false,
      readOnly: false,
      cursorText: "Ln 1, Col 1",
      canGoToLine: true,
      canGoBack: true,
      canGoForward: true,
      indentLabel: "Spaces: 2",
      encoding: "UTF-8",
      eol: "LF",
      languageLabel: "TypeScript",
      saveStatus: "idle",
      errorCount: 0,
      warningCount: 0,
      predictionLabel: "",
      predictionPending: false,
      predictionError: false,
    });
    const onBack = vi.fn();
    const onForward = vi.fn();
    window.addEventListener("editor:navigate-back", onBack);
    window.addEventListener("editor:navigate-forward", onForward);
    try {
      render(<WorkbenchShell />);
      expect(sourceWorkbench()).toBeTruthy();
      expect(screen.queryByRole("button", { name: "后退" })).toBeNull();
      expect(screen.queryByRole("button", { name: "前进" })).toBeNull();
      expect(onBack).not.toHaveBeenCalled();
      expect(onForward).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("editor:navigate-back", onBack);
      window.removeEventListener("editor:navigate-forward", onForward);
      publishWorkbenchEditorStatus(null);
    }
  });

  it("W8VIS-01: hides history < > navigation buttons in macOS native-titlebar HeaderBar when Settings is open", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    nativeDesktop = {
      platformInfo: { isDesktop: true, platform: "darwin" },
      windowControls: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        getState: vi.fn(async () => ({ isMaximized: false })),
        onStateChanged: vi.fn(() => () => {}),
      },
    };
    window.__MINICODE_RUNTIME__ = { desktop: nativeDesktop } as never;
    useAppStore.setState({ appMode: "cowork", settingsOpen: false });
    const { container } = render(<WorkbenchShell />);
    expect(container.querySelector(".mc-header-nav-group")).toBeTruthy();

    act(() => useAppStore.setState({ settingsOpen: true }));
    expect(container.querySelector(".mc-header-nav-group")).toBeNull();
    expect(container.querySelector("header.mc-header")?.getAttribute("data-settings-open")).toBe("true");
  });

  it("UI13-10: syncs dynamic window title and opens a conversation from its action menu, with always-on-top pin and return-to-main controls", async () => {
    const setTitle = vi.fn(async (title: string) => title);
    const setAlwaysOnTop = vi.fn(async (flag: boolean) => flag);
    const returnToMain = vi.fn(async () => true);
    const detachTarget = vi.fn(async () => ({ windowOwnerId: "popout", windowInstanceId: "popout-1" }));
    const openConversation = vi.fn(async () => ({ windowOwnerId: "popout", windowInstanceId: "popout-1" }));
    useAppStore.setState({
      conversationId: "conv-pop",
      workingDirectory: "/repo/minicode",
      conversations: [{ id: "conv-pop", title: "Popout Spec", workspaceRoot: "/repo/minicode" }],
      settingsOpen: false,
    });
    nativeDesktop = {
      platformInfo: { isDesktop: true, platform: "darwin" },
      windowControls: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1, isAlwaysOnTop: false })),
        onStateChanged: () => () => {},
        setTitle,
        setAlwaysOnTop,
        returnToMain,
        detachTarget,
        openConversation,
      },
    };
    runtimeState = { runtimeToken: "test-token", windowOwnerId: "main" };
    const mainView = render(
      <><HeaderBar leftPanelAvailable={false} leftPanelOpen={false} rightPanelAvailable={false} rightPanelOpen={false}
        onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} /><ChatActionsButton /></>,
    );
    expect(document.title).toBe("Popout Spec — minicode — MiniCode");
    expect(setTitle).toHaveBeenCalledWith("Popout Spec — minicode — MiniCode");
    expect(screen.queryByTestId("header-popout-conversation")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "聊天操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在新窗口中打开", exact: true }));
    expect(openConversation).toHaveBeenCalledWith("conv-pop");
    expect(detachTarget).not.toHaveBeenCalled();
    mainView.unmount();

    runtimeState = { runtimeToken: "test-token", windowOwnerId: "popout" };
    render(
      <HeaderBar leftPanelAvailable={false} leftPanelOpen={false} rightPanelAvailable={false} rightPanelOpen={false}
        onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />,
    );
    const pinButton = screen.getByTestId("popout-always-on-top");
    expect(pinButton.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { fireEvent.click(pinButton); await Promise.resolve(); });
    expect(setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(pinButton.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { fireEvent.click(screen.getByTestId("popout-return-to-main")); await Promise.resolve(); });
    expect(returnToMain).toHaveBeenCalledWith({ conversationId: "conv-pop" });
  });

  it("W10FW8-01: recognizes detached conversation windows created via detachTarget without popout flag and hides duplicate popout button", async () => {
    const setAlwaysOnTop = vi.fn(async (flag: boolean) => flag);
    const returnToMain = vi.fn(async () => true);
    const detachTarget = vi.fn(async () => ({ windowOwnerId: "window-2", windowInstanceId: "win-2" }));
    useAppStore.setState({
      conversationId: "conv-detached",
      workingDirectory: "/repo/minicode",
      conversations: [{ id: "conv-detached", title: "Detached Chat", workspaceRoot: "/repo/minicode" }],
      settingsOpen: false,
    });
    nativeDesktop = {
      platformInfo: { isDesktop: true, platform: "darwin" },
      windowControls: {
        minimize: vi.fn(),
        maximize: vi.fn(),
        close: vi.fn(),
        getState: vi.fn(async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1, isAlwaysOnTop: false })),
        onStateChanged: () => () => {},
        setTitle: vi.fn(async (t: string) => t),
        setAlwaysOnTop,
        returnToMain,
        detachTarget,
      },
    };
    runtimeState = {
      runtimeToken: "test-token",
      windowOwnerId: "window-2",
      initialNavigation: { conversationId: "conv-detached", detached: true, detachedKind: "conversation" },
    };
    render(
      <HeaderBar leftPanelAvailable={false} leftPanelOpen={false} rightPanelAvailable={false} rightPanelOpen={false}
        onToggleLeftPanel={() => {}} onToggleRightPanel={() => {}} />,
    );
    expect(screen.queryByTestId("header-popout-conversation")).toBeNull();
    expect(screen.getByTestId("popout-always-on-top")).toBeTruthy();
    expect(screen.getByTestId("popout-return-to-main")).toBeTruthy();
  });

  it("W10FW8-02: falls back to real favicon.svg instead of nonexistent apps/minicode.svg", () => {
    const { container } = render(<FileOpenTargetIcon target={{ id: "minicode", label: "MiniCode" }} />);
    const img = container.querySelector("img");
    expect(img).toBeTruthy();
    expect(img?.getAttribute("src")).toMatch(/favicon\.svg$/);
    expect(img?.getAttribute("src")).not.toContain("apps/minicode.svg");
  });

  it("UI13-11: omits connection banner retry in reconnecting state while ProjectDialog validates name length & exposes Remove project", async () => {
    useMiniCodeShell();
    useAppStore.setState({
      isConnected: false,
      connectionPhase: "reconnecting",
      reconnectAttempt: 2,
      reconnectMaxAttempts: 5,
      connectionError: null,
    });
    render(<WorkbenchShell />);
    expect(document.querySelector(".mc-connection-banner")).toBeNull();
    expect(document.querySelector(".mc-connection-status")).toBeNull();
    expect(screen.queryByTestId("connection-banner-retry")).toBeNull();

    const { ProjectDialog } = await import("../overlays/ProjectDialog");
    render(
      <ProjectDialog
        project={{ path: "/repo/demo", name: "Demo", lastOpened: "2026-12-05T00:00:00Z", sourceFolders: ["/repo/demo"] }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByTestId("project-dialog-remove-btn")).toBeTruthy();
    const nameInput = screen.getByRole("textbox", { name: "项目名称" });
    fireEvent.change(nameInput, { target: { value: "x".repeat(85) } });
    expect(screen.getByTestId("project-name-too-long")).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存", exact: true })).toHaveProperty("disabled", true);
  });

  it("mounts CodeReviewPage inside workbench-stage with sidebar visible and closes it on sidebar navigation", async () => {
    useMiniCodeShell();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    useAppStore.setState({ isConnected: true, leftSidebarWidth: 280 });
    try {
      render(<WorkbenchShell />);
      await act(async () => { openCodeReview(); });

      const reviewPage = await screen.findByTestId("code-review-page");
      const stage = document.querySelector<HTMLElement>(".workbench-stage")!;
      expect(stage.contains(reviewPage)).toBe(true);
      expect(reviewPage.getAttribute("data-open")).toBe("true");

      const sidebar = leftSidebar()!;
      expect(sidebar.getAttribute("aria-hidden")).toBe("false");
      const reviewNavBtn = within(sidebar).getByRole("button", { name: "代码审查", exact: true });
      expect(reviewNavBtn.getAttribute("aria-current")).toBe("page");

      // Right sidebar is hidden when Code Review is open.
      expect(screen.getByTestId("right-sidebar").getAttribute("data-visible")).toBe("false");

      // Navigating to Plugins cleanly closes Code Review.
      fireEvent.click(within(sidebar).getByRole("button", { name: "插件", exact: true }));
      expect(getCodeReviewRoute().open).toBe(false);

      // Return from Plugins catalog back to threads navigation and reopen Code Review via sidebar button.
      fireEvent.click(within(sidebar).getByRole("button", { name: "返回应用", exact: true }));
      fireEvent.click(within(sidebar).getByRole("button", { name: "代码审查", exact: true }));
      expect(getCodeReviewRoute().open).toBe(true);

      // Navigating to New chat cleanly closes Code Review.
      fireEvent.click(within(sidebar).getByRole("button", { name: "新聊天", exact: true }));
      expect(getCodeReviewRoute().open).toBe(false);

      // Reopen Code Review and click a conversation row -> cleanly closes Code Review.
      fireEvent.click(within(sidebar).getByRole("button", { name: "代码审查", exact: true }));
      expect(getCodeReviewRoute().open).toBe(true);
      fireEvent.click(within(sidebar).getByRole("button", { name: /Test/ }));
      expect(getCodeReviewRoute().open).toBe(false);

      // Reopen Code Review and allow floating sidebar when collapsed.
      act(() => { useAppStore.setState({ leftSidebarWidth: 0 }); });
      await act(async () => { openCodeReview(); });
      expect(getCodeReviewRoute().open).toBe(true);
      expect(leftSidebar()).toBeTruthy();
    } finally {
      act(closeCodeReview);
    }
  });

});
