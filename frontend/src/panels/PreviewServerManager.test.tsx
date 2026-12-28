/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { ClientCommand, CommandResultEvent, PreviewLaunchProcessInfo, ServerEvent } from "../protocol/events";
import { handlePreviewEvent } from "../chat/preview-events";
import { registerWebSocketSender, resetPendingCommandResultsForTests, resolveClientCommandResult } from "../protocol/ws-outbox";
import { openPreviewServiceManager } from "../lib/preview-server-actions";
import { CommandPalette } from "../overlays/CommandPalette";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { PreviewServerManager } from "./PreviewServerManager";
import { BrowserPanel } from "./BrowserPanel";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
const desktopRuntimeMocks = vi.hoisted(() => ({
  isDesktop: false,
  list: vi.fn(async () => [] as unknown[]),
}));
vi.mock("../desktop/runtime", async (load) => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => desktopRuntimeMocks.isDesktop,
  embeddedBrowserList: desktopRuntimeMocks.list,
  embeddedBrowserGetSettings: async () => ({ browserEnabled: true, deviceToolbarAlwaysOnNewTabs: false }),
  embeddedBrowserSetBounds: async () => true,
  embeddedBrowserActivate: async () => true,
  onEmbeddedBrowserEvent: () => () => {},
  onEmbeddedBrowserSettingsChanged: () => () => {},
}));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null, error: "", update: vi.fn() }) }));
vi.mock("../components/BrandIcon", () => ({ BrandIcon: () => null }));
vi.mock("../protocol/conversation-search", async (load) => ({
  ...await load<typeof import("../protocol/conversation-search")>(),
  searchConversations: vi.fn(async () => ({ results: [], total: 0 })),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
const scope = { conversation_id: "A", workspace_root: "C:/project" };
const config = { name: "web", command: "node server.js", cwd: "C:/project", port: 4173, url: "http://127.0.0.1:4173", source: ".minicode/launch.json" };
let running: PreviewLaunchProcessInfo[];
const commands: ClientCommand[] = [];
beforeEach(() => {
  setPreviewViewport(1440, 900);
  desktopRuntimeMocks.isDesktop = false;
  desktopRuntimeMocks.list.mockReset().mockResolvedValue([]);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  commands.length = 0;
  running = [];
  useAppStore.setState({ conversationId: "A", workingDirectory: "C:/project", isConnected: true, appMode: "cowork", conversations: [], sideChats: {}, conversationWorkbenchStates: {},
    previewLaunchConfigs: [], previewLaunchProcesses: [], previewServers: [], previewVerification: null, previewServiceManagerRequest: null, editorTabs: [], messages: [], panelSlots: [{ id: "chat", kind: "chat", label: "Chat" }],
    commandPaletteOpen: false, rightStackTab: "files", rightPanelOpen: false, activeConversationDraftId: null, conversationDrafts: {} });
  registerWebSocketSender((command) => {
    commands.push(command);
    queueMicrotask(() => {
      if (command.type === "preview.launch.config") handlePreviewEvent({ type: "preview.launch.config", ...scope, configs: [config], running } as ServerEvent);
      if (command.type === "preview.verify") handlePreviewEvent({ type: "preview.verified", ...scope, url: command.url, ok: false, status_code: 503, error: "HTTP 503", elapsed_ms: 5 } as ServerEvent);
      resolveClientCommandResult({ type: "command.result", command: command.type, level: "success", message: "", data: { client_command_id: command.client_command_id } } as CommandResultEvent);
    });
    return true;
  });
});
afterEach(() => { cleanup(); resetPendingCommandResultsForTests(); registerWebSocketSender(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const previewMenuLayout = (contentHeight = 640) => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mc-preview-services-menu") ? Math.max(0, Math.min(420, window.innerWidth - 24)) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mc-preview-services-menu") ? contentHeight : 0;
  });
};

const setPreviewViewport = (width: number, height: number) => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width, writable: true });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height, writable: true });
};

const PreviewCommandHost = ({ deferBrowser = false }: { deferBrowser?: boolean }) => {
  const browserVisible = useAppStore((state) => state.rightStackTab === "browser");
  return (
    <>
      <CommandPalette />
      <PanelVisibilityContext.Provider value={browserVisible}>
        {browserVisible && !deferBrowser && <BrowserPanel />}
      </PanelVisibilityContext.Provider>
    </>
  );
};

const choosePreviewManagerCommand = (confirm: "click" | "enter" = "click") => {
  act(() => useAppStore.setState({ commandPaletteOpen: true }));
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "管理预览服务" } });
  if (confirm === "enter") fireEvent.keyDown(input, { key: "Enter" });
  else fireEvent.click(screen.getByRole("option", { name: /管理预览服务/ }));
};

describe("preview services menu", () => {
  it("keeps the command-opened BrowserPanel services menu anchored through viewport changes without replacing its address, logs or drafts", async () => {
    setPreviewViewport(1440, 900); previewMenuLayout();
    desktopRuntimeMocks.isDesktop = true;
    desktopRuntimeMocks.list.mockResolvedValue([{ id: "anchor-browser", title: "Local preview", url: config.url, active: true, loading: false }]);
    running = [{ ...config, id: "anchor-process", pid: 123, status: "ready", output_tail: [{ stream: "stdout", line: "Keep service log" }] }];
    const dirtyTab = { id: "preview-buffer", path: "C:/project/dirty.ts", content: "Unsaved preview buffer", original: "Disk", loading: false };
    useAppStore.setState({ appMode: "code", rightStackTab: "browser", rightPanelOpen: true, draft: "Keep preview menu draft", editorTabs: [dirtyTab] });
    render(<PreviewCommandHost />);
    const trigger = await screen.findByRole("button", { name: "更多浏览器操作" });
    expect(screen.queryByRole("button", { name: "管理预览服务" })).toBeNull();
    let right = 1420;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({ left: right - 60, right, top: 50, bottom: 80, width: 60, height: 30, x: right - 60, y: 50, toJSON: () => ({}) }));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.focus(address); fireEvent.change(address, { target: { value: "http://127.0.0.1:4173/unsent-address" } });
    address.setSelectionRange(7, 16);
    choosePreviewManagerCommand();
    const menu = await screen.findByRole("dialog", { name: "预览服务管理" });
    await screen.findByText(/Keep service log/);
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新服务" })).toHaveProperty("disabled", false));
    const log = screen.getByRole("region", { name: "web 服务日志" });
    const originalAddress = [address.value, address.selectionStart, address.selectionEnd];
    const initialCommands = commands.length;
    expect(menu.style.left).toBe("1000px"); expect(menu.style.top).toBe("86px");
    right = 980; setPreviewViewport(1000, 900); fireEvent(window, new Event("resize"));
    expect(menu.style.left).toBe("560px");
    right = 344; setPreviewViewport(360, 500); fireEvent(window, new Event("resize"));
    expect(menu.style.left).toBe("12px");
    expect(Number.parseFloat(menu.style.left) + menu.offsetWidth).toBeLessThanOrEqual(window.innerWidth - 12);
    right = 1580; setPreviewViewport(1600, 900); fireEvent(window, new Event("resize"));
    expect(menu.style.left).toBe("1160px");
    expect(screen.getByRole("dialog", { name: "预览服务管理" })).toBe(menu);
    expect(screen.getByRole("region", { name: "web 服务日志" })).toBe(log);
    expect(screen.getByRole("textbox", { name: "搜索或输入网址" })).toBe(address);
    expect([address.value, address.selectionStart, address.selectionEnd]).toEqual(originalAddress);
    expect(commands).toHaveLength(initialCommands);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: scope.workspace_root, draft: "Keep preview menu draft", editorTabs: [dirtyTab] });
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull(); expect(document.activeElement).toBe(trigger);
  });

  it("follows toolbar ancestor resize without a viewport event and keeps the active service button focused", async () => {
    setPreviewViewport(1200, 900); previewMenuLayout();
    const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      record: typeof observers[number];
      constructor(callback: ResizeObserverCallback) { this.record = { callback, targets: [] }; observers.push(this.record); }
      observe(target: Element) { this.record.targets.push(target); }
      disconnect() {}
    });
    render(<div data-testid="service-toolbar"><PreviewServerManager /></div>);
    const trigger = screen.getByRole("button", { name: "管理预览服务" });
    let right = 1000;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({ left: right - 60, right, top: 50, bottom: 80, width: 60, height: 30, x: right - 60, y: 50, toJSON: () => ({}) }));
    fireEvent.click(trigger);
    const menu = screen.getByRole("dialog", { name: "预览服务管理" });
    const refresh = screen.getByRole("button", { name: "刷新服务" });
    await waitFor(() => expect(refresh).toHaveProperty("disabled", false));
    refresh.focus();
    const observer = observers.find(record => record.targets.includes(screen.getByTestId("service-toolbar")));
    expect(observer).toBeTruthy();
    right = 800; act(() => observer!.callback([], {} as ResizeObserver));
    expect(menu.style.left).toBe("380px"); expect(document.activeElement).toBe(refresh);
  });

  it("flips and limits the services menu height when resizing leaves more room above its trigger", async () => {
    setPreviewViewport(1000, 900); previewMenuLayout();
    render(<PreviewServerManager />);
    const trigger = screen.getByRole("button", { name: "管理预览服务" });
    let top = 50, bottom = 80;
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({ left: 920, right: 980, top, bottom, width: 60, height: 30, x: 920, y: top, toJSON: () => ({}) }));
    fireEvent.click(trigger);
    const menu = screen.getByRole("dialog", { name: "预览服务管理" });
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新服务" })).toHaveProperty("disabled", false));
    top = 430; bottom = 460; setPreviewViewport(1000, 500); fireEvent(window, new Event("resize"));
    expect(menu.style.top).toBe("12px"); expect(menu.style.maxHeight).toBe("412px");
    expect(Number.parseFloat(menu.style.top) + Number.parseFloat(menu.style.maxHeight)).toBeLessThanOrEqual(top - 6);
    top = 50; bottom = 80; setPreviewViewport(1000, 300); fireEvent(window, new Event("resize"));
    expect(menu.style.top).toBe("86px"); expect(menu.style.maxHeight).toBe("202px");
    expect(Number.parseFloat(menu.style.top) + Number.parseFloat(menu.style.maxHeight)).toBe(window.innerHeight - 12);
    expect(screen.getByRole("button", { name: "关闭服务菜单" })).toHaveProperty("disabled", false);
  });

  it.each(["hidden", "display", "detached"])("dismisses when its %s trigger becomes unavailable without focusing the hidden owner", async (kind) => {
    const changed = vi.fn();
    render(<><input aria-label="other owner draft" /><div data-testid="service-owner"><PreviewServerManager onOpenChange={changed} /></div></>);
    const trigger = screen.getByRole("button", { name: "管理预览服务" });
    fireEvent.click(trigger);
    const menu = await screen.findByRole("dialog", { name: "预览服务管理" });
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新服务" })).toHaveProperty("disabled", false));
    const external = screen.getByRole("textbox", { name: "other owner draft" }); external.focus();
    const focus = vi.spyOn(trigger, "focus");
    await act(async () => {
      if (kind === "hidden") screen.getByTestId("service-owner").hidden = true;
      else if (kind === "display") screen.getByTestId("service-owner").style.display = "none";
      else trigger.remove();
      await Promise.resolve();
    });
    expect(document.body.contains(menu)).toBe(false);
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(focus).not.toHaveBeenCalled(); expect(document.activeElement).toBe(external);
    expect(changed.mock.calls.map(call => call[0])).toEqual([true, false]);
  });

  it("retains a first-open request in the unavailable browser until the service manager mounts", async () => {
    act(() => openPreviewServiceManager());
    const browser = render(<BrowserPanel />);
    expect(screen.getByText("内置浏览器仅在桌面版可用")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(useAppStore.getState().previewServiceManagerRequest).toEqual({ conversationId: scope.conversation_id, workspaceRoot: scope.workspace_root });
    browser.unmount();
    render(<PreviewServerManager />);
    expect(await screen.findByRole("dialog", { name: "预览服务管理" })).toBeTruthy();
    await waitFor(() => expect(commands[0]).toMatchObject({ type: "preview.launch.config", ...scope }));
    await waitFor(() => expect(screen.getByRole("button", { name: "启动", exact: true })).toHaveProperty("disabled", false));
    expect(useAppStore.getState().previewServiceManagerRequest).toBeNull();
  });
  it("shows actual stdout/stderr while keeping process startup separate from HTTP readiness", async () => {
    running = [{ ...config, id: "owned", pid: 123, status: "starting", output_tail: [{ stream: "stdout", line: "Listening soon" }, { stream: "stderr", line: "Waiting for database" }] }];
    render(<PreviewServerManager />);
    fireEvent.click(screen.getByRole("button", { name: "管理预览服务" }));
    expect(await screen.findByText("进程已启动，等待服务")).toBeTruthy();
    expect(screen.getByText("HTTP 尚未检测")).toBeTruthy();
    expect(screen.getByText(/\[stdout\] Listening soon/)).toBeTruthy();
    expect(screen.getByText(/\[stderr\] Waiting for database/)).toBeTruthy();
    expect(screen.getByRole("button", { name: config.url })).toHaveProperty("disabled", true);
    const verify = screen.getByRole("button", { name: "检测 HTTP" });
    await waitFor(() => expect(verify).toHaveProperty("disabled", false));
    fireEvent.click(verify);
    expect(await screen.findByText(/HTTP 尚未就绪 · 503/)).toBeTruthy();
    expect(commands.find((command) => command.type === "preview.verify")).toMatchObject({ ...scope, url: config.url });
  });
  it("opens the service's returned ready URL rather than its configured port guess", async () => {
    const actualUrl = "http://127.0.0.1:4174/app";
    running = [{ ...config, id: "owned", pid: 123, status: "ready", port: 4174, url: actualUrl }];
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(<PreviewServerManager />);
    fireEvent.click(screen.getByRole("button", { name: "管理预览服务" }));
    const target = await screen.findByRole("button", { name: actualUrl });
    fireEvent.click(target);
    expect(open).toHaveBeenCalledExactlyOnceWith(actualUrl, "_blank", "noopener,noreferrer");
  });

  it("mounts PreviewServerManager inside BrowserPanel and opens via CommandPalette across workspace, empty/disconnected, and A/B switches", async () => {
    desktopRuntimeMocks.isDesktop = true;
    useAppStore.setState({ appMode: "code", rightStackTab: "files" });
    const host = render(<PreviewCommandHost />);
    choosePreviewManagerCommand();

    expect(useAppStore.getState().rightStackTab).toBe("browser");
    const dialog = await screen.findByRole("dialog", { name: "预览服务管理" });
    expect(useAppStore.getState().previewServiceManagerRequest).toBeNull();
    await waitFor(() => expect(commands.some((command) => command.type === "preview.launch.config" && command.conversation_id === "A")).toBe(true));
    expect((await screen.findByRole("button", { name: "启动", exact: true })).hasAttribute("disabled")).toBe(false);

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "更多浏览器操作" }));
    expect(screen.queryByRole("button", { name: "管理预览服务" })).toBeNull();

    // Empty workspace shows scoped guidance with disabled config/refresh actions.
    act(() => {
      useAppStore.setState({ workingDirectory: "", rightStackTab: "files" });
    });
    choosePreviewManagerCommand("enter");
    const emptyDialog = await screen.findByRole("dialog", { name: "预览服务管理" });
    expect(emptyDialog.textContent).toContain("选择项目会话后即可管理服务。");
    expect((screen.getByRole("button", { name: "刷新服务" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "编辑 launch.json" }) as HTMLButtonElement).disabled).toBe(true);
    expect(useAppStore.getState().previewServiceManagerRequest).toBeNull();

    // Disconnected state disables server commands and explains why.
    fireEvent.keyDown(emptyDialog, { key: "Escape" });
    act(() => {
      useAppStore.setState({ workingDirectory: "C:/project", isConnected: false });
    });
    choosePreviewManagerCommand();
    const offlineDialog = await screen.findByRole("dialog", { name: "预览服务管理" });
    expect(offlineDialog.textContent).toContain("后端尚未连接，连接后可读取和管理服务。");
    expect((screen.getByRole("button", { name: "刷新服务" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(offlineDialog, { key: "Escape" });

    // Switching A -> B before reveal must discard A's real command request without opening it on B.
    commands.length = 0;
    host.rerender(<PreviewCommandHost deferBrowser />);
    act(() => useAppStore.setState({ rightStackTab: "files", isConnected: true }));
    choosePreviewManagerCommand("enter");
    expect(useAppStore.getState().previewServiceManagerRequest).toEqual({ conversationId: "A", workspaceRoot: "C:/project" });
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project-b" }));
    host.rerender(<PreviewCommandHost />);
    await screen.findByRole("button", { name: "更多浏览器操作" });
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(useAppStore.getState().previewServiceManagerRequest).toBeNull();
    expect(commands.filter((command) => command.type === "preview.launch.config")).toHaveLength(0);
  });

  it("keeps or restores focus inside the service menu across disabled async actions so Escape still closes without stealing external or switched-owner focus", async () => {
    let releaseConfig!: () => void;
    let releaseVerify!: () => void;
    let blockConfig = false;
    let blockVerify = false;
    running = [{ ...config, id: "owned", pid: 123, status: "running", url: config.url, output_tail: [] }];
    registerWebSocketSender((command) => {
      commands.push(command);
      if (command.type === "preview.launch.config" && blockConfig) {
        releaseConfig = () => {
          handlePreviewEvent({ type: "preview.launch.config", ...scope, configs: [config], running } as ServerEvent);
          resolveClientCommandResult({ type: "command.result", command: command.type, level: "success", message: "", data: { client_command_id: command.client_command_id } } as CommandResultEvent);
        };
        return true;
      }
      if (command.type === "preview.verify" && blockVerify) {
        releaseVerify = () => {
          handlePreviewEvent({ type: "preview.verified", ...scope, url: command.url, ok: true, status_code: 200, elapsed_ms: 4 } as ServerEvent);
          resolveClientCommandResult({ type: "command.result", command: command.type, level: "success", message: "", data: { client_command_id: command.client_command_id } } as CommandResultEvent);
        };
        return true;
      }
      queueMicrotask(() => {
        if (command.type === "preview.launch.config") handlePreviewEvent({ type: "preview.launch.config", ...scope, configs: [config], running } as ServerEvent);
        resolveClientCommandResult({ type: "command.result", command: command.type, level: "success", message: "", data: { client_command_id: command.client_command_id } } as CommandResultEvent);
      });
      return true;
    });

    render(<>
      <input aria-label="外部输入框" />
      <PreviewServerManager />
    </>);
    const trigger = screen.getByRole("button", { name: "管理预览服务" });
    const externalInput = screen.getByLabelText("外部输入框") as HTMLInputElement;

    // 1. Escape during pending reload (even if browser blurred disabled button) closes and restores trigger.
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "预览服务管理" });
    const refreshBtn = () => screen.getByRole("button", { name: "刷新服务" }) as HTMLButtonElement;
    await waitFor(() => expect(refreshBtn().disabled).toBe(false));
    blockConfig = true;
    refreshBtn().focus();
    fireEvent.click(refreshBtn());
    expect(refreshBtn().disabled).toBe(true);
    expect(screen.getByRole("dialog", { name: "预览服务管理" }).contains(document.activeElement)).toBe(true);
    // Simulate a browser dropping focus to body when button becomes disabled.
    (document.activeElement as HTMLElement)?.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    act(() => releaseConfig());
    blockConfig = false;

    // 2. Refresh finishes -> restores focus to menu/refresh button -> Escape closes and restores trigger.
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "预览服务管理" });
    await waitFor(() => expect(refreshBtn().disabled).toBe(false));
    blockConfig = true;
    refreshBtn().focus();
    fireEvent.click(refreshBtn());
    expect(refreshBtn().disabled).toBe(true);
    act(() => releaseConfig());
    await waitFor(() => expect(refreshBtn().disabled).toBe(false));
    expect(document.activeElement).toBe(refreshBtn());
    fireEvent.keyDown(refreshBtn(), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    blockConfig = false;

    // 3. HTTP check returns 200 -> restores focus -> Escape closes cleanly.
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "预览服务管理" });
    const verifyBtn = () => screen.getByRole("button", { name: /^(?:检测 HTTP|检测中…)$/ }) as HTMLButtonElement;
    await waitFor(() => expect(verifyBtn().disabled).toBe(false));
    blockVerify = true;
    verifyBtn().focus();
    fireEvent.click(verifyBtn());
    expect(verifyBtn().disabled).toBe(true);
    (document.activeElement as HTMLElement)?.blur();
    act(() => releaseVerify());
    expect(await screen.findByText(/HTTP 已就绪 · 200/)).toBeTruthy();
    await waitFor(() => expect(verifyBtn().disabled).toBe(false));
    expect(document.activeElement).toBe(verifyBtn());
    fireEvent.keyDown(verifyBtn(), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    blockVerify = false;

    // 4. External focus during pending refresh is never stolen on completion.
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "预览服务管理" });
    await waitFor(() => expect(refreshBtn().disabled).toBe(false));
    blockConfig = true;
    refreshBtn().focus();
    fireEvent.click(refreshBtn());
    externalInput.focus();
    expect(document.activeElement).toBe(externalInput);
    act(() => releaseConfig());
    await waitFor(() => expect(refreshBtn().disabled).toBe(false));
    expect(document.activeElement).toBe(externalInput);
    blockConfig = false;

    // 5. Switching owner before completion closes the menu and late resolution does not steal focus.
    blockConfig = true;
    refreshBtn().focus();
    fireEvent.click(refreshBtn());
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project-b" }));
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(commands.filter(command => command.type === "preview.launch.config" && command.conversation_id === "B")).toHaveLength(0);
    externalInput.focus();
    act(() => releaseConfig());
    expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
    expect(document.activeElement).toBe(externalInput);
  });

  it("W5FE2-13: hides HTTP-ready on exited processes, isolates verification per service, survives empty orphan command, and blocks non-http web URLs", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    running = [
      { ...config, id: "svc-exited", name: "stopped-api", pid: 101, status: "exited", url: "http://127.0.0.1:4173", command: "" } as never,
      { ...config, id: "svc-a", name: "web-a", pid: 102, status: "ready", url: "http://127.0.0.1:4174", command: "npm run a" } as never,
      { ...config, id: "svc-b", name: "web-b", pid: 103, status: "ready", url: "javascript:alert(1)", command: "" } as never,
    ];
    useAppStore.setState({
      previewLaunchConfigs: [],
      previewLaunchProcesses: running,
      previewVerification: { url: "http://127.0.0.1:4173", ok: true, status_code: 200, elapsed_ms: 5, checkedAt: Date.now() },
    });

    render(<PreviewServerManager />);
    fireEvent.click(screen.getByRole("button", { name: "管理预览服务" }));
    await screen.findByRole("dialog", { name: "预览服务管理" });

    // Exited process must NEVER show "HTTP 已就绪" even when verification.url matches
    expect(screen.queryByText(/HTTP 已就绪/)).toBeNull();
    // Orphan process with empty command renders safe fallback without crashing
    expect(screen.getAllByText("未知命令").length).toBeGreaterThanOrEqual(1);

    // Web window.open rejects non-http(s) protocol URLs
    fireEvent.click(screen.getByRole("button", { name: "javascript:alert(1)" }));
    expect(openSpy).not.toHaveBeenCalled();

    // Verifying service A keeps its verification badge even when global verification updates to another URL
    act(() => {
      useAppStore.getState().setPreviewVerification(
        { url: "http://127.0.0.1:4174", ok: true, status_code: 200, elapsed_ms: 12, checkedAt: Date.now() },
        scope.conversation_id,
      );
    });
    expect(await screen.findByText(/HTTP 已就绪 · 200/)).toBeTruthy();
    act(() => {
      useAppStore.getState().setPreviewVerification(
        { url: "http://127.0.0.1:9999", ok: false, status_code: 503, error: "Down", elapsed_ms: 8, checkedAt: Date.now() },
        scope.conversation_id,
      );
    });
    // Service A's isolated verification remains intact
    expect(screen.getByText(/HTTP 已就绪 · 200/)).toBeTruthy();
  });
});
