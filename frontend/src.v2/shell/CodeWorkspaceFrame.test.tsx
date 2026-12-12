/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sourceProps = vi.hoisted(() => vi.fn());
const sourceCallbacks = vi.hoisted(() => ({ current: {} as {
  onChromeChange?: (chrome: { height: number; titleBackground: string; panelBackground: string; foreground: string; border: string }) => void;
  onShellAction?: (action: { kind: "toggle-chat" } | { kind: "mode"; mode: "cowork" }) => void;
} }));
const chatInputOwner = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("./NativeVSCodeWorkbench", () => ({ NativeVSCodeWorkbench: (props: { workspaceRoot: string; visible: boolean; occluded: boolean } & typeof sourceCallbacks.current) => {
  sourceCallbacks.current = props;
  // Preserve the physical-visibility assertions for both task suspension and
  // temporary renderer occlusion; the production trust chain has its own test.
  const visible = props.visible && !props.occluded;
  sourceProps({ workspaceRoot: props.workspaceRoot, visible });
  return <main aria-label="original source workbench" data-source-workbench="vscode" data-visible={String(visible)} />;
} }));
vi.mock("./MainSlots", () => ({ MainSlots: () => <main aria-label="MiniCode chat">MiniCode chat</main> }));
vi.mock("./SidebarRight", () => ({ SidebarRight: () => null }));
vi.mock("./NativeVSCodeWorkbenchSash", () => ({ NativeVSCodeWorkbenchSash: () => <div data-testid="source-chat-sash" /> }));
vi.mock("../chat/ChatPane", () => ({ ChatPane: ({ active }: { active: boolean }) => {
  const draft = useAppStore(state => state.draft);
  return <textarea aria-label="Same MiniCode conversation" data-chat-active={String(active)} value={draft} onChange={event => useAppStore.getState().setDraft(event.target.value)} />;
} }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { showBottomPanel: true }, error: "", update: vi.fn() }) }));
vi.mock("../composer/useComposerPlugins", () => ({ useComposerPlugins: () => ({ plugins: [], loading: false, error: "", refresh: vi.fn() }) }));

import { useAppStore } from "../stores";
import * as desktopRuntime from "../desktop/runtime";
import { closeAutomations } from "../lib/automations-navigation";
import { WorkbenchShell } from "./WorkbenchShell";
import { showConfirm } from "../overlays/DialogService";

const rectangle = (x: number, y: number, width: number, height: number): DOMRect =>
  ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({}) });

beforeEach(() => {
  sourceProps.mockClear();
  chatInputOwner.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const nativeRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    if (this.matches('[data-source-workbench="vscode"]')) return rectangle(0, 40, 900, 760);
    if (this.matches('.mc-service-dialog-panel')) return rectangle(390, 117, 420, 509);
    return nativeRect.call(this);
  });
  vi.spyOn(desktopRuntime, "desktop").mockReturnValue({
    vscodeWorkbench: { setInputSurface: chatInputOwner, hide: vi.fn().mockResolvedValue(undefined) },
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    windowControls: {
      onStateChanged: () => () => {},
      getState: vi.fn().mockResolvedValue({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 }),
    },
  } as unknown as desktopRuntime.MiniCodeDesktop);
  closeAutomations();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  useAppStore.setState({ appMode: "code", workingDirectory: "/workspace/demo", settingsOpen: false, modelsOpen: false,
    skillsMarketplaceOpen: false, projectsOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
    shortcutsHelpOpen: false, liveArtifactsOpen: false, taskRunnerOpen: false, testExplorerOpen: false, pullRequestsOpen: false,
    rightPanelOpen: false, draft: "retained chat draft", editorTabs: [{ id: "dirty", path: "draft.ts", content: "retained editor draft", original: "disk", loading: false }] });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("production Code entry", () => {
  it("keeps the adjacent titlebar at the source physical height across independent parent zoom", async () => {
    let receive: ((state: { zoomFactor: number; isFullScreen: boolean }) => void) | undefined;
    const api = desktopRuntime.desktop()!;
    vi.spyOn(api.windowControls!, "onStateChanged").mockImplementation(callback => {
      receive = callback;
      return () => {};
    });
    const { container } = render(<WorkbenchShell />);
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "rgb(250, 250, 250)", panelBackground: "#fff", foreground: "#222", border: "#ddd" }));
    await act(async () => {});
    act(() => receive?.({ zoomFactor: 1.25, isFullScreen: false }));
    const frame = container.querySelector<HTMLElement>('[data-source-chrome="integrated"]')!;
    expect(frame.style.getPropertyValue("--source-titlebar-height")).toBe("28px");
    act(() => receive?.({ zoomFactor: 1, isFullScreen: false }));
    expect(frame.style.getPropertyValue("--source-titlebar-height")).toBe("35px");
  });

  it("uses the source chrome handshake and retains the same draft through its actual shell actions", () => {
    const { container } = render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    fireEvent.change(input, { target: { value: "source titlebar chat draft" } });
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "#f8f8fc", panelBackground: "#fff", foreground: "#222", border: "#ddd" }));
    expect(container.querySelector('[data-source-chrome="integrated"]')).toBeTruthy();
    expect(screen.queryByRole("banner")).toBeNull();
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(screen.queryByRole("textbox", { name: "Same MiniCode conversation" })).toBeNull();
    expect(document.querySelector("#workbench-main-chat textarea")).toBe(input);
    expect(useAppStore.getState().draft).toBe("source titlebar chat draft");
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "mode", mode: "cowork" }));
    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(useAppStore.getState().draft).toBe("source titlebar chat draft");
  });

  it("hands the complete Code region to the source workbench while retaining existing drafts", () => {
    const tabs = useAppStore.getState().editorTabs;
    const { container } = render(<WorkbenchShell />);
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
    expect(screen.getByRole("main", { name: "original source workbench" })).toBeTruthy();
    expect(screen.queryByRole("main", { name: "MiniCode chat" })).toBeNull();
    expect(container.querySelector(".monaco-editor,.file-tree-code-pane,.mc-code-command-center,[data-testid='code-layout-controls'],[data-testid='workbench-global-statusbar']")).toBeNull();
    expect(useAppStore.getState().editorTabs).toBe(tabs);
    expect(useAppStore.getState().draft).toBe("retained chat draft");
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "关闭右侧栏" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps the same chat consumer and draft mounted while collapsed, then restores it", async () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    fireEvent.change(input, { target: { value: "draft edited in Code" } });
    fireEvent.focus(input);
    await waitFor(() => expect(chatInputOwner).toHaveBeenCalledWith("chat"));
    fireEvent.click(screen.getByRole("button", { name: "关闭右侧栏" }));
    expect(screen.queryByRole("textbox", { name: "Same MiniCode conversation" })).toBeNull();
    expect(document.querySelector("#workbench-main-chat textarea")).toBe(input);
    expect(document.querySelector<HTMLElement>("#workbench-main-chat")?.inert).toBe(true);
    expect(useAppStore.getState().draft).toBe("draft edited in Code");
    fireEvent.click(screen.getByRole("button", { name: "打开右侧栏" }));
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    expect(document.querySelector<HTMLElement>("#workbench-main-chat")?.inert).toBe(false);
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
  });

  it("hides the native region for the existing mode menu and returns to MiniCode", async () => {
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "切换工作模式" }));
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false }));
    fireEvent.click(screen.getByRole("menuitem", { name: "MiniCode", exact: true }));
    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(screen.queryByRole("main", { name: "original source workbench" })).toBeNull();
    expect(screen.getByRole("main", { name: "MiniCode chat" })).toBeTruthy();
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    expect(useAppStore.getState().draft).toBe("retained chat draft");
  });

  it("releases the native region while app settings are open and restores the same workspace", () => {
    render(<WorkbenchShell />);
    act(() => useAppStore.setState({ settingsOpen: true }));
    expect(screen.queryByRole("main", { name: "original source workbench" })).toBeNull();
    act(() => useAppStore.setState({ settingsOpen: false }));
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    expect(useAppStore.getState().draft).toBe("retained chat draft");
  });

  it("yields to the production body confirmation and restores the same chat and workspace on cancel", async () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    const tabs = useAppStore.getState().editorTabs;
    let confirmation!: Promise<boolean>;
    act(() => { confirmation = showConfirm({ title: "Permission confirmation", message: "Confirm the existing permission change.", cancelLabel: "Cancel", confirmLabel: "Continue" }); });
    await screen.findByRole("dialog", { name: "Permission confirmation" });
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false }));
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    expect(input.getAttribute("data-chat-active")).toBe("true");
    expect(document.querySelector<HTMLElement>("#workbench-main-chat")?.inert).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await confirmation).toBe(false);
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true }));
    expect(screen.queryByRole("dialog", { name: "Permission confirmation" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    expect(useAppStore.getState().editorTabs).toEqual(tabs);
    expect(useAppStore.getState().draft).toBe("retained chat draft");
  });

  it("keeps hidden and nonoverlapping portals visible to their owners without hiding the source", async () => {
    const { unmount } = render(<WorkbenchShell />);
    const portal = document.createElement("div");
    portal.setAttribute("role", "menu");
    portal.getBoundingClientRect = () => rectangle(1050, 100, 240, 200);
    document.body.appendChild(portal);
    await act(async () => {});
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
    portal.hidden = true;
    portal.getBoundingClientRect = () => rectangle(800, 100, 240, 200);
    await act(async () => {});
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
    portal.hidden = false;
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false }));
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" }).getAttribute("data-chat-active")).toBe("true");
    portal.style.visibility = "hidden";
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true }));
    portal.style.visibility = "visible";
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false }));
    portal.remove();
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true }));
    unmount();
    const calls = sourceProps.mock.calls.length;
    document.body.appendChild(portal);
    await act(async () => {});
    expect(sourceProps.mock.calls.length).toBe(calls);
    portal.remove();
  });
});
