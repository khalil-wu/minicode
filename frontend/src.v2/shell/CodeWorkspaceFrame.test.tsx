/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VSCodeWorkbenchChrome } from "../desktop/runtime";

const sourceProps = vi.hoisted(() => vi.fn());
const sourceCallbacks = vi.hoisted(() => ({ current: {} as {
  chatInputEpoch?: { readonly current: number };
  onChromeChange?: (chrome: VSCodeWorkbenchChrome | null) => void;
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
  const sourceStyle = useCodeSourceThemeStyle();
  // ComposerTextarea and RichComposerEditor both request focus during mount.
  return <textarea autoFocus data-composer-input aria-label="Same MiniCode conversation" data-chat-active={String(active)} data-source-text={sourceStyle?.["--text-primary"]}
    value={draft} onChange={event => useAppStore.getState().setDraft(event.target.value)} />;
} }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { showBottomPanel: true }, error: "", update: vi.fn() }) }));
vi.mock("../composer/useComposerPlugins", () => ({ useComposerPlugins: () => ({ plugins: [], loading: false, error: "", refresh: vi.fn() }) }));

import { useAppStore } from "../stores";
import * as desktopRuntime from "../desktop/runtime";
import { closeAutomations } from "../lib/automations-navigation";
import { WorkbenchShell } from "./WorkbenchShell";
import { showConfirm } from "../overlays/DialogService";
import { useCodeSourceThemeStyle } from "./codeSourceTheme";
import { LS } from "../stores/shared-helpers";

const rectangle = (x: number, y: number, width: number, height: number): DOMRect =>
  ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({}) });

beforeEach(() => {
  sourceProps.mockClear();
  chatInputOwner.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const nativeRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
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
  it("keeps a newer fullscreen zoom when the initial parent snapshot resolves late", async () => {
    const controls = desktopRuntime.desktop()!.windowControls!;
    let receive!: (state: desktopRuntime.DesktopWindowState) => void;
    let resolve!: (state: desktopRuntime.DesktopWindowState) => void;
    const snapshot = new Promise<desktopRuntime.DesktopWindowState>(done => { resolve = done; });
    vi.spyOn(controls, "getState").mockReturnValue(snapshot);
    vi.spyOn(controls, "onStateChanged").mockImplementation(callback => {
      receive = callback;
      return () => {};
    });
    const { container } = render(<WorkbenchShell />);
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "#fff", panelBackground: "#fff", foreground: "#222", border: "#ddd" }));
    act(() => receive({ isMaximized: false, isFocused: true, zoomFactor: 1.25, isFullScreen: true }));
    const frame = container.querySelector<HTMLElement>('[data-source-chrome="integrated"]')!;
    expect(frame.style.getPropertyValue("--source-titlebar-height")).toBe("28px");
    await act(async () => resolve({ isMaximized: false, isFocused: true, zoomFactor: 1, isFullScreen: false }));
    expect(frame.style.getPropertyValue("--source-titlebar-height")).toBe("28px");
  });

  it("projects successive source themes into the retained Code consumer and clears them without changing app preferences", () => {
    const globalTheme = { mode: useAppStore.getState().themeMode, resolved: useAppStore.getState().resolvedTheme,
      attribute: document.documentElement.getAttribute("data-theme"), style: document.documentElement.style.cssText,
      stored: localStorage.getItem(LS.theme) };
    const { container, unmount } = render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "theme switching draft" } });
    input.focus();
    const chrome: VSCodeWorkbenchChrome = { height: 35, titleBackground: "#181818", panelBackground: "#202020", foreground: "#ddd", border: "transparent",
      theme: { type: "dark", colors: { "--vscode-foreground": "#dddddd", "--vscode-editor-background": "#181818",
        "--vscode-input-border": "#444444" } } };
    act(() => sourceCallbacks.current.onChromeChange?.(chrome));
    const frame = container.querySelector<HTMLElement>('[data-source-code-theme="true"]')!;
    expect(frame.style.colorScheme).toBe("dark");
    expect(frame.style.getPropertyValue("--surface-base")).toBe("#181818");
    expect(input.dataset.sourceText).toBe("#dddddd");
    act(() => sourceCallbacks.current.onChromeChange?.({ ...chrome,
      theme: { type: "light", colors: { "--vscode-foreground": "#222222", "--vscode-editor-background": "#ffffff" } } }));
    expect(frame.style.colorScheme).toBe("light");
    expect(frame.style.getPropertyValue("--vscode-input-border")).toBe("");
    expect(input.dataset.sourceText).toBe("#222222");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("theme switching draft");
    act(() => sourceCallbacks.current.onChromeChange?.(null));
    expect(frame.style.colorScheme).toBe("");
    expect(frame.style.getPropertyValue("--surface-base")).toBe("");
    expect(input.dataset.sourceText).toBeUndefined();
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    unmount();
    expect({ mode: useAppStore.getState().themeMode, resolved: useAppStore.getState().resolvedTheme,
      attribute: document.documentElement.getAttribute("data-theme"), style: document.documentElement.style.cssText,
      stored: localStorage.getItem(LS.theme) }).toEqual(globalTheme);
    expect(useAppStore.getState().draft).toBe("theme switching draft");
  });

  it("keeps an absent source sideBar border transparent when editor widgets have a border", () => {
    const { container } = render(<WorkbenchShell />);
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "#181818", panelBackground: "#202020",
      foreground: "#dddddd", border: "", theme: { type: "dark", colors: { "--vscode-foreground": "#dddddd",
        "--vscode-editor-background": "#181818", "--vscode-editorWidget-border": "#ff0000" } } }));
    const frame = container.querySelector<HTMLElement>('[data-source-chrome="integrated"]')!;
    expect(frame.style.getPropertyValue("--border-subtle")).toBe("#ff0000");
    expect(frame.style.getPropertyValue("--source-panel-border")).toBe("transparent");
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "#181818", panelBackground: "#202020",
      foreground: "#dddddd", border: "#00ff00", theme: { type: "hcDark", colors: { "--vscode-foreground": "#dddddd",
        "--vscode-editor-background": "#181818", "--vscode-contrastBorder": "#00ff00" } } }));
    expect(frame.style.getPropertyValue("--source-panel-border")).toBe("#00ff00");
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    expect(useAppStore.getState().draft).toBe("retained chat draft");
  });

  it("keeps the adjacent titlebar at the source physical height across independent parent zoom", async () => {
    let receive: ((state: desktopRuntime.DesktopWindowState) => void) | undefined;
    const api = desktopRuntime.desktop()!;
    vi.spyOn(api.windowControls!, "onStateChanged").mockImplementation(callback => {
      receive = callback;
      return () => {};
    });
    const { container } = render(<WorkbenchShell />);
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "rgb(250, 250, 250)", panelBackground: "#fff", foreground: "#222", border: "#ddd" }));
    await act(async () => {});
    act(() => receive?.({ isMaximized: false, isFocused: true, zoomFactor: 1.25, isFullScreen: false }));
    const frame = container.querySelector<HTMLElement>('[data-source-chrome="integrated"]')!;
    expect(frame.style.getPropertyValue("--source-titlebar-height")).toBe("28px");
    act(() => receive?.({ isMaximized: false, isFocused: true, zoomFactor: 1, isFullScreen: false }));
    expect(frame.style.getPropertyValue("--source-titlebar-height")).toBe("35px");
  });

  it("projects source card metrics into the same chat pane and clears them when floating panels are off", () => {
    const { container } = render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    const chrome = { height: 35, titleBackground: "#fafafa", panelBackground: "#fff", foreground: "#222", border: "" };
    const floatingChat = { gap: 6, outer: 4, top: 26, bottom: 32, radius: 8, stroke: 1, color: "#555", compact: false, zoom: 1.25 };
    act(() => sourceCallbacks.current.onChromeChange?.({ ...chrome, floatingChat }));
    const frame = container.querySelector<HTMLElement>('[data-source-floating-chat="default"]')!;
    const value = (key: string) => frame.style.getPropertyValue("--source-chat-" + key);
    expect(["gap", "outer", "top", "bottom", "radius", "stroke", "edge"].map(value))
      .toEqual(["7.5px", "5px", "32.5px", "40px", "10px", "1.25px", "#555"]);
    act(() => sourceCallbacks.current.onChromeChange?.({ ...chrome, floatingChat: { ...floatingChat, compact: true, gap: 0 } }));
    expect(frame.dataset.sourceFloatingChat).toBe("compact");
    expect(value("gap")).toBe("0px");
    act(() => sourceCallbacks.current.onChromeChange?.(chrome));
    expect(frame.dataset.sourceFloatingChat).toBeUndefined();
    expect(value("edge")).toBe("");
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    expect(useAppStore.getState().draft).toBe("retained chat draft");
  });

  it("records each chat interaction for pending native file requests even when the composer already has focus", () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    const epoch = sourceCallbacks.current.chatInputEpoch;
    expect(epoch?.current).toBe(0);
    act(() => input.focus());
    expect(epoch?.current).toBe(1);
    fireEvent.pointerDown(input);
    expect(epoch?.current).toBe(2);
    expect(chatInputOwner).toHaveBeenCalledTimes(2);
  });

  it("uses the source chrome handshake and retains the same draft through its actual shell actions", () => {
    const { container } = render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    fireEvent.change(input, { target: { value: "source titlebar chat draft" } });
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "#f8f8fc", panelBackground: "#fff", foreground: "#222", border: "#ddd" }));
    expect(container.querySelector('[data-source-chrome="integrated"]')).toBeTruthy();
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.queryByRole("button", { name: "切换工作模式" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭右侧栏" })).toBeNull();
    expect(chatInputOwner).not.toHaveBeenCalled();
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(screen.queryByRole("textbox", { name: "Same MiniCode conversation" })).toBeNull();
    expect(document.querySelector("#workbench-main-chat textarea")).toBe(input);
    expect(useAppStore.getState().draft).toBe("source titlebar chat draft");
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "mode", mode: "cowork" }));
    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(useAppStore.getState().draft).toBe("source titlebar chat draft");
  });

  it("returns native keyboard input on explicit titlebar reveal when the parent receives no focus event", () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    const toggle = () => act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    input.setSelectionRange(2, 7);
    toggle();
    expect(chatInputOwner).not.toHaveBeenCalled();

    // The child WebContentsView owns native focus. The parent can change
    // activeElement without receiving focusin until Electron focuses it.
    const suppressFocusIn = (event: FocusEvent) => event.stopPropagation();
    document.addEventListener("focusin", suppressFocusIn, true);
    try {
      toggle();
    } finally {
      document.removeEventListener("focusin", suppressFocusIn, true);
    }
    expect(document.activeElement).toBe(input);
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(1);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
    expect(useAppStore.getState().draft).toBe("retained chat draft");
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
  });

  it("keeps the native editor owner if the revealed input cannot accept focus", () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    input.disabled = true;
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(document.activeElement).not.toBe(input);
    expect(chatInputOwner).not.toHaveBeenCalled();
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(0);
  });

  it("does not take focus from the workbench on startup or when an application overlay closes", () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    act(() => sourceCallbacks.current.onChromeChange?.({ height: 35, titleBackground: "#fff", panelBackground: "#fff", foreground: "#222", border: "" }));
    expect(document.activeElement).not.toBe(input);
    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    act(() => useAppStore.setState({ commandPaletteOpen: false }));
    expect(document.activeElement).not.toBe(input);
    expect(chatInputOwner).not.toHaveBeenCalled();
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
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "draft edited in Code" } });
    input.setSelectionRange(3, 8);
    fireEvent.focus(input);
    await waitFor(() => expect(chatInputOwner).toHaveBeenCalledWith("chat"));
    fireEvent.click(screen.getByRole("button", { name: "关闭右侧栏" }));
    expect(screen.queryByRole("textbox", { name: "Same MiniCode conversation" })).toBeNull();
    expect(document.querySelector("#workbench-main-chat textarea")).toBe(input);
    expect(document.querySelector<HTMLElement>("#workbench-main-chat")?.inert).toBe(true);
    expect(useAppStore.getState().draft).toBe("draft edited in Code");
    fireEvent.click(screen.getByRole("button", { name: "打开右侧栏" }));
    expect(screen.getByRole("textbox", { name: "Same MiniCode conversation" })).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 8]);
    expect(document.querySelector<HTMLElement>("#workbench-main-chat")?.inert).toBe(false);
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
  });

  it("hides the native region for the existing mode menu and returns to MiniCode", async () => {
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "切换工作模式" }));
    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^MiniCode$/ }));
    expect(useAppStore.getState().appMode).toBe("cowork");
    expect(screen.queryByRole("main", { name: "original source workbench" })).toBeNull();
    expect(screen.getByRole("main", { name: "MiniCode chat" })).toBeTruthy();
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    expect(useAppStore.getState().draft).toBe("retained chat draft");
  });

  it("restores the workspace and both drafts when clicking Code in the sidebar", async () => {
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "切换工作模式" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "MiniCode" }));
    expect(screen.queryByRole("main", { name: "original source workbench" })).toBeNull();

    sourceProps.mockClear();
    const trigger = screen.getByRole("button", { name: "切换工作模式" });
    fireEvent.pointerDown(trigger, { button: 0 });
    fireEvent.pointerUp(trigger, { button: 0 });
    fireEvent.click(trigger, { detail: 1 });
    const code = screen.getByRole("menuitem", { name: "Code" });
    fireEvent.pointerMove(code, { pointerType: "mouse" });
    fireEvent.pointerDown(code, { button: 0 });
    fireEvent.pointerUp(code, { button: 0 });
    fireEvent.click(code, { detail: 1 });

    await waitFor(() => expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true }));
    expect(screen.queryByRole("menu", { name: "工作模式" })).toBeNull();
    expect(screen.getByRole("main", { name: "original source workbench" })).toBeTruthy();
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: "retained editor draft", original: "disk" });
    expect(useAppStore.getState().draft).toBe("retained chat draft");
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    expect(document.activeElement).not.toBe(input);
    expect(chatInputOwner).not.toHaveBeenCalled();
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(0);
    act(() => input.focus());
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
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

  it("releases a prior chat input surface on unmount so real shortcut round-trips from Models & Accounts do not leave focus stranded", () => {
    useAppStore.setState({ conversationId: "code-conv-1", activeConversationDraftId: null,
      pageNavigation: { activeRoot: "home", roots: {}, pending: null } });
    render(<WorkbenchShell />);
    const firstInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(firstInput, { target: { value: "unsent code chat draft" } });
    act(() => firstInput.focus());
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    chatInputOwner.mockClear();

    // 1st entry into Models & Accounts unmounts CodeWorkspaceFrame and releases stale "chat" host focus
    act(() => useAppStore.getState().openModelsAccounts());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: true });
    expect(screen.queryByRole("main", { name: "original source workbench" })).toBeNull();
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    expect(chatInputOwner).toHaveBeenCalledWith("workbench");

    // Real shortcut return: Cmd+, (Models -> Settings) -> Cmd+, (Settings -> Code)
    chatInputOwner.mockClear();
    act(() => useAppStore.getState().toggleSettings());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: false, settingsOpen: true });
    act(() => useAppStore.getState().toggleSettings());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: false, settingsOpen: false });

    const secondInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
    expect(document.activeElement).not.toBe(secondInput);
    expect(chatInputOwner).not.toHaveBeenCalled();
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(0);
    expect(secondInput.value).toBe("unsent code chat draft");
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");

    // 2nd entry into Models & Accounts (without focusing chat) -> Cmd+Shift+P -> Esc keeps workbench focus and drafts
    act(() => useAppStore.getState().openModelsAccounts());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: true });
    expect(chatInputOwner).not.toHaveBeenCalled();
    act(() => useAppStore.getState().toggleCommandPalette());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: false, commandPaletteOpen: true });
    act(() => useAppStore.getState().toggleCommandPalette());
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", modelsOpen: false, commandPaletteOpen: false });
    const thirdInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
    expect(document.activeElement).not.toBe(thirdInput);
    expect(chatInputOwner).not.toHaveBeenCalled();
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(0);
    expect(thirdInput.value).toBe("unsent code chat draft");
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
  });
});
