/* @vitest-environment jsdom */

import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavigationRail } from "./NavigationRail";
import { useAppStore } from "../stores";
import type { DesktopPetState } from "../desktop/runtime";
import { DEFAULT_SHORTCUT_BINDINGS, formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { closeAutomations, getAutomationsPageState } from "../lib/automations-navigation";

const fixture = vi.hoisted(() => {
  const api = { getState: vi.fn(), update: vi.fn(), onStateChanged: vi.fn() };
  return { available: false, api, getState: api.getState, update: api.update, changed: api.onStateChanged, openLink: vi.fn(), toast: vi.fn() };
});
vi.mock("../desktop/runtime", async original => ({ ...await original<typeof import("../desktop/runtime")>(), desktop: () => fixture.available ? { pets: fixture.api } : null }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null, error: "", update: vi.fn() }) }));
vi.mock("../lib/open-preferred-target", () => ({ openPreferredWebLink: fixture.openLink, openAuthWebLink: fixture.openLink }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: fixture.toast }));
const listeners = new Set<(state: DesktopPetState) => void>();
let state: DesktopPetState;
const publish = (next: DesktopPetState) => { state = next; for (const listener of listeners) listener(next); };
const openProfile = () => fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));

beforeEach(() => {
  closeAutomations();
  vi.clearAllMocks(); fixture.available = true; listeners.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  state = { pets: [], selectedPetId: "codex", size: 112, petVisible: true, miniOpen: false, petDirectory: "C:/fixture/pets", reducedMotion: false,
    mutedConversationIds: [], activity: { running: false, waiting: false, failed: false, review: false, tasks: [] }, issues: [] };
  fixture.getState.mockReset().mockImplementation(async () => state);
  fixture.changed.mockImplementation(listener => { listeners.add(listener); return () => listeners.delete(listener); });
  fixture.update.mockReset().mockImplementation(async patch => { publish({ ...state, ...patch, miniOpen: patch.petVisible }); return state; });
  useAppStore.setState({ pageNavigation: { activeRoot: "home", roots: {}, pending: null }, conversationId: "original-owner", pendingConversationSwitchId: null, settingsOpen: false, modelsOpen: false, settingsTab: "general", appMode: "code",
    shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
    skillsMarketplaceOpen: false, skillsMarketplaceTab: "skills", skillsMarketplaceReturnTarget: "app", projectsOpen: false,
    leftSidebarWidth: 0, leftSidebarExpandedWidth: 336, draft: "Original chat draft", workingDirectory: "C:/original-workspace",
    messages: [{ id: "original-message", role: "user", content: "Original message", timestamp: 1 }], conversationWorkbenchStates: {},
    editorTabs: [{ id: "edited-file", path: "src/edited.ts", content: "unsaved source", original: "disk source", loading: false }] });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("routes every global rail destination without borrowing the owner, expanding the chat sidebar or clearing unsaved content", () => {
  fixture.available = false;
  render(<NavigationRail />);
  const original = useAppStore.getState();
  const rail = screen.getByRole("navigation", { name: "应用导航" });
  expect(within(rail).getAllByRole("button")).toHaveLength(5);
  expect(screen.queryByRole("button", { name: "代码", exact: true })).toBeNull();
  act(() => useAppStore.setState({ settingsOpen: true }));
  fireEvent.click(within(rail).getByRole("button", { name: "首页" }));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, appMode: "cowork", leftSidebarWidth: 0 });
  expect(within(rail).getByRole("button", { name: "首页" }).querySelector("svg")?.getAttribute("data-source-icon")).toBe("home-fill-light-20");
  fireEvent.click(within(rail).getByRole("button", { name: "定时任务" }));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, modelsOpen: false, settingsTab: "general" });
  expect(getAutomationsPageState().open).toBe(true);
  expect(within(rail).getByRole("button", { name: "定时任务" }).getAttribute("aria-current")).toBe("page");
  expect(within(rail).getByRole("button", { name: "定时任务" }).querySelector("svg")?.getAttribute("data-source-icon")).toBe("calendar-check-fill-light-20");
  expect(within(rail).getByRole("button", { name: "首页" }).getAttribute("aria-current")).toBeNull();
  expect(within(rail).getByRole("button", { name: "首页" }).querySelector("svg")?.getAttribute("data-source-icon")).toBe("home-light-20");
  fireEvent.click(within(rail).getByRole("button", { name: "插件" }));
  expect(getAutomationsPageState().open).toBe(false);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins" });
  expect(within(rail).getByRole("button", { name: "定时任务" }).querySelector("svg")?.getAttribute("data-source-icon")).toBe("calendar-check-light-20");
  expect(within(rail).getByRole("button", { name: "插件" }).querySelector("svg")?.getAttribute("data-source-icon")).toBe("plugin-fill-light-20");
  act(() => useAppStore.setState({ skillsMarketplaceTab: "skills", skillsMarketplaceReturnTarget: "settings" }));
  fireEvent.click(within(rail).getByRole("button", { name: "插件" }));
  expect(useAppStore.getState()).toMatchObject({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins", skillsMarketplaceReturnTarget: "app" });
  openProfile();
  fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
  expect(useAppStore.getState()).toMatchObject({ modelsOpen: false, settingsOpen: true, skillsMarketplaceOpen: false });
  expect(within(rail).getByRole("button", { name: "探索" }).getAttribute("aria-current")).toBeNull();
  fireEvent.click(within(rail).getByRole("button", { name: "探索" }));
  const project = screen.getByRole("menuitem", { name: "项目", exact: true });
  expect(project.querySelector('[data-source-icon="folder-light-16"]')?.getAttribute("width")).toBe("16");
  expect(project.closest('[role="menu"]')?.getAttribute("data-side")).toBe("right");
  fireEvent.click(project);
  expect(useAppStore.getState()).toMatchObject({ projectsOpen: true, skillsMarketplaceOpen: false, leftSidebarWidth: 0 });
  const current = useAppStore.getState();
  expect(current.conversationId).toBe(original.conversationId); expect(current.workingDirectory).toBe(original.workingDirectory);
  expect(current.draft).toBe(original.draft); expect(current.messages).toBe(original.messages);
  expect(current.editorTabs).toBe(original.editorTabs); expect(current.conversationWorkbenchStates).toBe(original.conversationWorkbenchStates);
});

it("expands the owning sidebar only from non-interactive rail space when expansion is available", () => {
  fixture.available = false;
  const expand = vi.fn();
  const view = render(<NavigationRail onExpandSidebar={expand} />);
  const rail = screen.getByRole("navigation", { name: "应用导航" });
  fireEvent.doubleClick(rail.querySelector(".mc-navigation-rail-main")!);
  expect(expand).toHaveBeenCalledOnce();
  fireEvent.doubleClick(within(rail).getByRole("button", { name: "首页" }).querySelector("path")!);
  expect(expand).toHaveBeenCalledOnce();
  view.rerender(<NavigationRail />);
  fireEvent.doubleClick(rail);
  expect(expand).toHaveBeenCalledOnce();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "original-owner", draft: "Original chat draft" });
});

it("keeps profile settings and the nested Help menu on the real source destinations", () => {
  fixture.available = false;
  render(<NavigationRail />); openProfile();
  fireEvent.click(screen.getByRole("menuitem", { name: /^设置/ }));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general" });
  openProfile();
  const help = screen.getByRole("menuitem", { name: "帮助", exact: true });
  expect(help.querySelector('[data-menu-source-icon="help"]')).toBeTruthy();
  expect(help.querySelector('[data-menu-source-icon="submenu"]')).toBeTruthy();
  help.focus(); fireEvent.keyDown(help, { key: "ArrowRight" });
  expect(screen.getByRole("menuitem", { name: "新功能" })).toBe(document.activeElement);
  expect(screen.getByRole("menuitem", { name: "新功能" }).querySelector('[data-menu-source-icon="whats-new"]')).toBeTruthy();
  expect(screen.queryByTestId("whats-new-timeline")).toBeNull();
  expect(screen.getAllByRole("menu")).toHaveLength(2);
  expect(screen.getByRole("menuitem", { name: "键盘快捷键" }).querySelector('[data-menu-source-icon="shortcuts"]')).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "用户指南" }).querySelector('[data-menu-source-icon="guide"]')).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "用户指南" }));
  expect(fixture.openLink).toHaveBeenCalledExactlyOnceWith("https://learn.chatgpt.com/docs/quickstart", undefined,
    { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  expect(screen.queryByTestId("quickstart-guide-dialog")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(useAppStore.getState().draft).toBe("Original chat draft");
});

it("shows the configured Settings shortcut and updates it while the profile is open", () => {
  fixture.available = false;
  useAppStore.setState({ shortcutBindings: { ...useAppStore.getState().shortcutBindings, settings: ["Ctrl+Alt+S"] } });
  render(<NavigationRail />); openProfile();
  const settings = screen.getByRole("menuitem", { name: /^设置/ });
  expect(settings.textContent).toBe(`设置${formatShortcutForDisplay(["Ctrl+Alt+S"])}`);
  expect(settings.querySelector('[data-menu-source-icon="settings"]')).toBeTruthy();
  act(() => useAppStore.setState({ shortcutBindings: { ...useAppStore.getState().shortcutBindings, settings: [] } }));
  expect(settings.textContent).toBe("设置");
});

it("shows and hides the pet from actual native window state rather than the saved visible preference alone", async () => {
  render(<NavigationRail />); openProfile();
  const showItem = await screen.findByRole("menuitem", { name: "显示智能伙伴" });
  expect(showItem.textContent).toContain(formatShortcutForDisplay(["Alt+Space"]));
  fireEvent.click(showItem);
  expect(fixture.update).toHaveBeenCalledExactlyOnceWith({ petVisible: true });
  openProfile();
  const hideItem = await screen.findByRole("menuitem", { name: "隐藏智能伙伴" });
  expect(hideItem.querySelector(".mc-menu-shortcut")).toBeNull();
  fireEvent.click(hideItem);
  expect(fixture.update).toHaveBeenNthCalledWith(2, { petVisible: false });
  openProfile(); expect(await screen.findByRole("menuitem", { name: "显示智能伙伴" })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "original-owner", draft: "Original chat draft", leftSidebarWidth: 0 });
});

it("updates the companion menu shortcut on assignment, registration failure and clear", async () => {
  state = { ...state, openAvatarOverlayShortcut: null, openAvatarOverlayShortcutActive: false };
  render(<NavigationRail />); openProfile();
  const item = await screen.findByRole("menuitem", { name: "显示智能伙伴" });
  expect(item.querySelector(".mc-menu-shortcut")).toBeNull();
  act(() => publish({ ...state, openAvatarOverlayShortcut: "CommandOrControl+Shift+Y", openAvatarOverlayShortcutActive: true }));
  expect(item.textContent).toContain(formatShortcutForDisplay("Mod+Shift+Y"));
  act(() => publish({ ...state, openAvatarOverlayShortcutActive: false }));
  expect(item.querySelector(".mc-menu-shortcut")).toBeNull();
  act(() => publish({ ...state, openAvatarOverlayShortcut: null }));
  expect(item.querySelector(".mc-menu-shortcut")).toBeNull();
});

it("lets actual pet state events win over a late initial read and keeps updates subscribed while the menu is closed", async () => {
  let finish!: (next: DesktopPetState) => void;
  fixture.getState.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = state;
  const view = render(<NavigationRail />);
  act(() => publish({ ...state, miniOpen: true }));
  await act(async () => finish(old));
  openProfile(); expect(screen.getByRole("menuitem", { name: "隐藏智能伙伴" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "隐藏智能伙伴" }), { key: "Escape" });
  act(() => publish({ ...state, miniOpen: false, petVisible: false }));
  openProfile(); expect(screen.getByRole("menuitem", { name: "显示智能伙伴" })).toBeTruthy();
  view.unmount(); expect(listeners.size).toBe(0);
});

it("reports a native pet update error without claiming the pet became visible", async () => {
  fixture.update.mockRejectedValueOnce(new Error("Native pet fixture could not show"));
  render(<NavigationRail />); openProfile();
  fireEvent.click(await screen.findByRole("menuitem", { name: "显示智能伙伴" }));
  await waitFor(() => expect(fixture.toast).toHaveBeenCalledWith("Error: Native pet fixture could not show", "error"));
  openProfile(); expect(screen.getByRole("menuitem", { name: "显示智能伙伴" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "隐藏智能伙伴" })).toBeNull();
});

it("keeps activeRailDestinationId on settings or settings-entered plugins and only switches on direct rail click", () => {
  fixture.available = false;
  useAppStore.setState({ appMode: "cowork", settingsOpen: false, skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app" });
  render(<NavigationRail />);
  const rail = screen.getByRole("navigation", { name: "应用导航" });
  const home = within(rail).getByRole("button", { name: "首页" });
  const plugins = within(rail).getByRole("button", { name: "插件" });
  const settings = within(rail).getByRole("button", { name: "打开个人资料菜单" });
  expect(home.getAttribute("aria-current")).toBe("page");
  expect(plugins.getAttribute("aria-current")).toBeNull();
  expect(settings.querySelector('[data-menu-source-icon="settings"]')).toBeTruthy();

  act(() => useAppStore.setState({ settingsOpen: true }));
  expect(home.getAttribute("aria-current")).toBeNull();
  expect(home.querySelector("svg")?.getAttribute("data-source-icon")).toBe("home-fill-light-20");
  expect(settings.getAttribute("aria-current")).toBe("page");
  expect(settings.getAttribute("data-active")).toBe("true");
  expect(plugins.getAttribute("aria-current")).toBeNull();

  act(() => useAppStore.setState({ settingsOpen: false, skillsMarketplaceOpen: true, skillsMarketplaceReturnTarget: "settings" }));
  expect(home.getAttribute("aria-current")).toBe("page");
  expect(settings.getAttribute("aria-current")).toBeNull();
  expect(plugins.getAttribute("aria-current")).toBeNull();

  fireEvent.click(plugins);
  expect(plugins.getAttribute("aria-current")).toBe("page");
  expect(home.getAttribute("aria-current")).toBeNull();

  cleanup();
  useAppStore.setState({ pageNavigation: { activeRoot: "home", roots: {}, pending: null }, appMode: "code", settingsOpen: false, skillsMarketplaceOpen: true, skillsMarketplaceReturnTarget: "settings" });
  render(<NavigationRail />);
  const remountedRail = screen.getByRole("navigation", { name: "应用导航" });
  expect(within(remountedRail).getByRole("button", { name: "插件" }).getAttribute("aria-current")).toBeNull();
  expect(within(remountedRail).getByRole("button", { name: "首页" }).getAttribute("aria-current")).toBeNull();
});

it("keeps CLI accounts and their credential mutations out of the desktop profile menu", () => {
  fixture.available = false;
  const fetchMock = vi.fn(async () => Response.json({
    providers: [{ id: "codex", name: "Codex" }, { id: "cursor", name: "Cursor" }],
    connections: [{ id: "cli-account", provider: "codex", name: "CLI account", enabled: true, can_run: true,
      state: "ready", auth: { status: "signed_in", label: "cli@example.com" }, models: [] }],
  }));
  vi.stubGlobal("fetch", fetchMock);
  useAppStore.setState({ isConnected: true, currentProvider: "codex" });
  render(<NavigationRail />);
  openProfile();
  expect(screen.queryByRole("menuitem", { name: "订阅账号" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "模型与账号" })).toBeNull();
  expect(screen.queryByText("cli@example.com")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "退出登录" })).toBeNull();
  expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/official-agents"))).toHaveLength(0);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "original-owner", draft: "Original chat draft" });
});

describe("W10ICO-06: Automations unread dot and HeaderBar 3-state sidebar collapse icon", () => {
  it("shows Automations unread dot and clears it via right-click Mark all as read", async () => {
    const { setAutomationsUnreadCount, markAllAutomationsRead } = await import("../lib/automations-navigation");
    markAllAutomationsRead(0);
    setAutomationsUnreadCount(2);
    useAppStore.setState({
      scheduledTasks: [{
        id: "sched-1",
        name: "Nightly audit",
        prompt: "Run audit",
        cron: "0 2 * * *",
        enabled: true,
        last_run_at: new Date(Date.now() + 60_000).toISOString(),
      } as never],
    });

    render(<NavigationRail />);
    const automationsBtn = screen.getByRole("button", { name: "定时任务" });
    expect(automationsBtn.getAttribute("data-unread")).toBe("true");
    expect(automationsBtn.querySelector(".mc-rail-unread-dot")).toBeTruthy();

    fireEvent.contextMenu(automationsBtn);
    expect(await screen.findByRole("menu", { name: "定时任务" })).toBeTruthy();
    const markRead = await screen.findByRole("menuitem", { name: "全部标为已读" });
    fireEvent.click(markRead);

    await waitFor(() => expect(automationsBtn.getAttribute("data-unread")).toBeNull());
    expect(automationsBtn.querySelector(".mc-rail-unread-dot")).toBeNull();

    // Opening profile menu dismisses an open automations context menu.
    fireEvent.contextMenu(automationsBtn);
    expect(await screen.findByRole("menu", { name: "定时任务" })).toBeTruthy();
    openProfile();
    expect(screen.queryByRole("menu", { name: "定时任务" })).toBeNull();
  });

  it("renders 3-state sidebar toggle icon in HeaderBar (open / hidden / hidden with unread badge)", async () => {
    const { HeaderBar } = await import("./HeaderBar");
    useAppStore.setState({
      conversationId: "conv-current",
      conversations: [
        { id: "conv-current", title: "Current", workspaceRoot: "/repo" },
        { id: "conv-unread", title: "Background", workspaceRoot: "/repo", hasUnreadTurn: true },
      ],
    });

    const view = render(
      <HeaderBar
        leftPanelAvailable
        leftPanelOpen
        rightPanelAvailable={false}
        rightPanelOpen={false}
        onToggleLeftPanel={() => {}}
        onToggleRightPanel={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "收起左侧栏" }).querySelector("svg")?.getAttribute("data-source-icon")).toBe("sidebar-light-16");

    view.rerender(
      <HeaderBar
        leftPanelAvailable
        leftPanelOpen={false}
        rightPanelAvailable={false}
        rightPanelOpen={false}
        onToggleLeftPanel={() => {}}
        onToggleRightPanel={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", { name: "打开左侧栏（有未读活动）" }).querySelector("svg")?.getAttribute("data-source-icon"),
    ).toBe("sidebar-hidden-badge-light-16");

    act(() => {
      useAppStore.setState({
        conversations: [
          { id: "conv-current", title: "Current", workspaceRoot: "/repo" },
          { id: "conv-unread", title: "Background", workspaceRoot: "/repo", hasUnreadTurn: false },
        ],
      });
    });
    expect(
      screen.getByRole("button", { name: "打开左侧栏" }).querySelector("svg")?.getAttribute("data-source-icon"),
    ).toBe("sidebar-hidden-light-16");
  });

  it("W4FE2-08: useOfficialAccounts isolates per-connection refresh, preserves in-flight loginIntent, and does not falsely delete on aborted DELETE", async () => {
    const { useOfficialAccounts } = await import("../hooks/useOfficialAccounts");
    let resolveConnA!: (res: Response) => void;
    let resolveLogin!: (res: Response) => void;
    let rejectDelete!: (err: unknown) => void;
    const requestedPaths: string[] = [];
    const baseConnections = [
      { id: "conn-a", provider: "codex", name: "Codex A", enabled: true, can_run: true, state: "ready", auth: { status: "authenticated" }, models: [] },
      { id: "conn-b", provider: "codex", name: "Codex B", enabled: true, can_run: true, state: "ready", auth: { status: "authenticated" }, models: [] },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      requestedPaths.push(`${init?.method || "GET"} ${url.pathname}`);
      if (url.pathname === "/api/official-agents" && (!init?.method || init.method === "GET")) {
        return Response.json({ providers: [], connections: baseConnections });
      }
      if (url.pathname === "/api/official-agents/conn-a" && (!init?.method || init.method === "GET")) {
        return new Promise<Response>((resolve) => { resolveConnA = resolve; });
      }
      if (url.pathname === "/api/official-agents/conn-b" && (!init?.method || init.method === "GET")) {
        return Response.json({ connection: { ...baseConnections[1], name: "Codex B Refreshed" } });
      }
      if (url.pathname === "/api/official-agents/conn-a/login") {
        return new Promise<Response>((resolve) => { resolveLogin = resolve; });
      }
      if (url.pathname === "/api/official-agents/conn-b" && init?.method === "DELETE") {
        return new Promise<Response>((_resolve, reject) => {
          rejectDelete = reject;
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      return Response.json({ providers: [], connections: baseConnections });
    }));

    let api!: ReturnType<typeof useOfficialAccounts>;
    function Probe() {
      api = useOfficialAccounts(true);
      return null;
    }
    const view = render(<Probe />);
    await waitFor(() => expect(api.connections).toHaveLength(2));

    // Concurrent refresh(conn-b) must NOT be dropped behind in-flight refresh(conn-a).
    const pA = api.refresh("conn-a");
    const pB = api.refresh("conn-b");
    await pB;
    expect(requestedPaths).toContain("GET /api/official-agents/conn-b");
    await act(async () => {
      resolveConnA(Response.json({ connection: baseConnections[0] }));
      await pA;
    });

    // Repeated loginConnection while in-flight must NOT overwrite loginIntent.id.
    let login1!: ReturnType<typeof api.loginConnection>;
    act(() => { login1 = api.loginConnection("conn-a"); });
    const firstIntentId = api.loginIntent?.id;
    expect(firstIntentId).toBeTypeOf("number");
    let login2!: ReturnType<typeof api.loginConnection>;
    act(() => { login2 = api.loginConnection("conn-a"); });
    expect(api.loginIntent?.id).toBe(firstIntentId);
    await act(async () => {
      resolveLogin(Response.json({ connection: baseConnections[0] }));
      await Promise.all([login1, login2]);
    });

    // Aborted DELETE must NOT return true or drop conn-b from connections.
    const removePromise = api.remove("conn-b");
    await waitFor(() => expect(typeof rejectDelete).toBe("function"));
    view.unmount();
    const removed = await removePromise;
    expect(removed).toBe(false);
    expect(api.connections.some((c) => c.id === "conn-b")).toBe(true);
  });
});
