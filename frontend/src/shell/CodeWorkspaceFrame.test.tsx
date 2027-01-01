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
  const conversationId = useAppStore(state => state.conversationId);
  const activeConversationDraftId = useAppStore(state => state.activeConversationDraftId);
  const sourceStyle = useCodeSourceThemeStyle();
  // ComposerTextarea and RichComposerEditor both request focus during mount
  // and when the composer document key changes on conversation/draft switch.
  return <textarea key={`${conversationId ?? ""}:${activeConversationDraftId ?? ""}`} autoFocus data-composer-input aria-label="Same MiniCode conversation" data-chat-active={String(active)} data-source-text={sourceStyle?.["--text-primary"]}
    value={draft} onChange={event => useAppStore.getState().setDraft(event.target.value)} />;
} }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { showBottomPanel: true }, error: "", update: vi.fn() }) }));
vi.mock("../composer/useComposerPlugins", () => ({ useComposerPlugins: () => ({ plugins: [], loading: false, error: "", refresh: vi.fn() }) }));
vi.mock("../lib/workspace-tasks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-tasks")>()),
  discoverWorkspaceTasksDetailed: vi.fn().mockResolvedValue({ tasks: [], errors: [] }),
}));
vi.mock("../lib/workspace-tests", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-tests")>()),
  fetchWorkspaceTests: vi.fn().mockResolvedValue({ suites: [], truncated: false }),
}));
vi.mock("../protocol/workspace-prs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../protocol/workspace-prs")>()),
  fetchWorkspacePullRequests: vi.fn().mockResolvedValue({ items: [], message: "" }),
}));

import { useAppStore } from "../stores";
import * as desktopRuntime from "../desktop/runtime";
import { closeAutomations } from "../lib/automations-navigation";
import { closeModelsPage } from "../lib/page-navigation";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { WorkbenchShell } from "./WorkbenchShell";
import { showConfirm } from "../overlays/DialogService";
import { CommandPalette } from "../overlays/CommandPalette";
import { QuickOpen } from "../overlays/QuickOpen";
import { SpotlightPage } from "../overlays/SpotlightPage";
import { KeyboardShortcutsHelp } from "../overlays/KeyboardShortcutsHelp";
import { LiveArtifacts } from "../overlays/LiveArtifacts";
import { TaskRunnerModal } from "../overlays/TaskRunnerModal";
import { TestExplorerModal } from "../overlays/TestExplorerModal";
import { PullRequestsModal } from "../overlays/PullRequestsModal";
import { clearAllOverlayReturnFocus, getOverlayReturnFocus, handoffOverlayReturnFocus, type OverlayFocusHandoffKey } from "../overlays/CommandPaletteHandoff";
import { useSpotlightStore } from "../overlays/spotlight-store";
import { useCodeSourceThemeStyle } from "./code-source-theme";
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
  useSpotlightStore.setState({ open: false, initialScope: "all", initialQuery: "", returnFocusTo: null });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  useAppStore.setState({ appMode: "code", workingDirectory: "/workspace/demo", settingsOpen: false, modelsOpen: false,
    skillsMarketplaceOpen: false, projectsOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
    shortcutsHelpOpen: false, liveArtifactsOpen: false, taskRunnerOpen: false, testExplorerOpen: false, pullRequestsOpen: false,
    panelSlots: [{ id: "main-chat", kind: "chat" }, { id: "source-editor", kind: "editor", focused: true }],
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
    expect(screen.queryByRole("button", { name: /切换模式，当前模式：/ })).toBeNull();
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
    expect(useAppStore.getState().panelSlots.find(slot => slot.focused)?.kind).toBe("editor");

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
    expect(useAppStore.getState().panelSlots.find(slot => slot.focused)?.kind).toBe("chat");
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
    expect(useAppStore.getState().panelSlots.find(slot => slot.focused)?.kind).toBe("editor");
  });

  it("hands input to native chat without transferring the saved editor maximization", () => {
    const panelSlots = useAppStore.getState().panelSlots.map(slot => ({ ...slot, maximized: slot.kind === "editor" }));
    useAppStore.setState({ panelSlots });
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    const toggle = () => act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    toggle();
    toggle();
    expect(document.activeElement).toBe(input);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    fireEvent.pointerDown(input);
    expect(useAppStore.getState().panelSlots.map(({ id, focused, maximized }) => ({ id, focused, maximized }))).toEqual([
      { id: "main-chat", focused: true, maximized: false },
      { id: "source-editor", focused: false, maximized: true },
    ]);
  });

  it("updates the focused slot once when entering Code chat by pointer and focus", () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    const focused = () => useAppStore.getState().panelSlots.find(slot => slot.focused)?.id;
    expect(focused()).toBe("source-editor");
    fireEvent.pointerDown(input);
    expect(focused()).toBe("main-chat");
    const slots = useAppStore.getState().panelSlots;
    fireEvent.focus(input);
    expect(useAppStore.getState().panelSlots).toBe(slots);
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
    const trigger = screen.getByRole("button", { name: /切换模式，当前模式：/ });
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

  it("preserves chat focus across Command Palette Esc and unwinds overlapped Settings before returning to Code", async () => {
    const SettingsAndPaletteHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      const settingsOpen = useAppStore(s => s.settingsOpen);
      const modelsOpen = useAppStore(s => s.modelsOpen);
      const paletteRef = useFocusTrap(commandPaletteOpen);
      const settingsRef = { current: null as HTMLElement | null };
      const modelsRef = { current: null as HTMLElement | null };
      useEscapeKey(() => useAppStore.getState().toggleSettings(), settingsOpen, settingsRef);
      useEscapeKey(closeModelsPage, modelsOpen, modelsRef);
      return <>
        <WorkbenchShell />
        {settingsOpen && <main ref={node => { settingsRef.current = node; }} aria-label="设置" tabIndex={-1} />}
        {modelsOpen && <main ref={node => { modelsRef.current = node; }} aria-label="模型与账号" tabIndex={-1} />}
        {commandPaletteOpen && (
          <div ref={paletteRef} role="dialog" aria-modal="true" aria-label="命令面板" tabIndex={-1}
            onKeyDown={event => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                useAppStore.getState().toggleCommandPalette();
              }
            }}>
            <input role="combobox" aria-label="搜索命令或会话" />
          </div>
        )}
      </>;
    };

    useAppStore.setState({ conversationId: "code-conv-palette", activeConversationDraftId: null,
      pageNavigation: { activeRoot: "home", roots: {}, pending: null } });
    render(<SettingsAndPaletteHarness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "chat draft before palette" } });
    act(() => composer.focus());
    expect(document.activeElement).toBe(composer);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");

    // Mirror Chromium/Blink HTML inert semantics: setting inert=true clears
    // focus inside the subtree before passive useEffect focus traps run.
    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });
    try {
      act(() => useAppStore.getState().toggleCommandPalette());
      expect(aside.inert).toBe(false);
      const combobox = screen.getByRole("combobox", { name: "搜索命令或会话" });
      await waitFor(() => expect(document.activeElement).toBe(combobox));

      // Esc from Command Palette returns focus directly to the retained chat composer.
      fireEvent.keyDown(combobox, { key: "Escape" });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("chat draft before palette");
      expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    } finally {
      delete (aside as { inert?: boolean }).inert;
    }

    // Overlapped Command Palette + Settings: first Esc closes only the palette,
    // second Esc closes Settings and remounts Code with both drafts preserved.
    chatInputOwner.mockClear();
    act(() => useAppStore.setState({ settingsOpen: true, commandPaletteOpen: true }));
    expect(screen.queryByRole("main", { name: "original source workbench" })).toBeNull();
    const overlappedBox = screen.getByRole("combobox", { name: "搜索命令或会话" });
    await waitFor(() => expect(document.activeElement).toBe(overlappedBox));
    fireEvent.keyDown(overlappedBox, { key: "Escape" });
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, commandPaletteOpen: false });
    expect(screen.queryByRole("main", { name: "original source workbench" })).toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, commandPaletteOpen: false });
    expect(screen.getByRole("main", { name: "original source workbench" })).toBeTruthy();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Same MiniCode conversation" }).value)
      .toBe("chat draft before palette");
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
  });

  it("clears mount-only composer autofocus when Code remounts while the window is blurred", () => {
    useAppStore.setState({ conversationId: "code-conv-blur", activeConversationDraftId: null,
      pageNavigation: { activeRoot: "home", roots: {}, pending: null } });
    render(<WorkbenchShell />);
    const firstInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(firstInput, { target: { value: "draft across blurred remount" } });
    act(() => firstInput.focus());
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    chatInputOwner.mockClear();

    // Enter Models & Accounts (unmounts CodeWorkspaceFrame and resets host surface to workbench).
    act(() => useAppStore.getState().openModelsAccounts());
    expect(chatInputOwner).toHaveBeenCalledWith("workbench");
    chatInputOwner.mockClear();

    // While the window is blurred, Chromium updates document.activeElement on
    // mount autofocus without firing focusin until the window regains focus.
    const suppressFocusIn = (event: FocusEvent) => event.stopPropagation();
    document.addEventListener("focusin", suppressFocusIn, true);
    try {
      act(() => closeModelsPage());
    } finally {
      document.removeEventListener("focusin", suppressFocusIn, true);
    }

    const remountedInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    expect(document.activeElement).not.toBe(remountedInput);
    // Simulate Chromium dispatching deferred focusin to activeElement on window refocus.
    if (document.activeElement) fireEvent.focusIn(document.activeElement);
    expect(chatInputOwner).not.toHaveBeenCalled();
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(0);
    expect(remountedInput.value).toBe("draft across blurred remount");
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
  });

  it("clears composer autofocus on conversation and draft switches while blurred and workbench owns input", () => {
    useAppStore.setState({ conversationId: "code-conv-a", activeConversationDraftId: null,
      pageNavigation: { activeRoot: "home", roots: {}, pending: null } });
    render(<WorkbenchShell />);
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(0);
    expect(chatInputOwner).not.toHaveBeenCalled();

    const suppressFocusIn = (event: FocusEvent) => event.stopPropagation();
    document.addEventListener("focusin", suppressFocusIn, true);
    try {
      act(() => useAppStore.setState({ conversationId: "code-conv-b", activeConversationDraftId: null }));
      const switchedInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
      expect(document.activeElement).not.toBe(switchedInput);

      act(() => useAppStore.setState({ conversationId: null, activeConversationDraftId: "draft-1" }));
      const draftInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
      expect(document.activeElement).not.toBe(draftInput);
    } finally {
      document.removeEventListener("focusin", suppressFocusIn, true);
    }

    if (document.activeElement) fireEvent.focusIn(document.activeElement);
    expect(chatInputOwner).not.toHaveBeenCalled();
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(0);
    expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");

    // Once chat actually owns input, switching conversations must preserve composer focus.
    const activeInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    act(() => activeInput.focus());
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    expect(sourceCallbacks.current.chatInputEpoch?.current).toBe(1);
    act(() => useAppStore.setState({ conversationId: "code-conv-c", activeConversationDraftId: null }));
    const nextInput = screen.getByRole("textbox", { name: "Same MiniCode conversation" });
    expect(document.activeElement).toBe(nextInput);
  });

  it("releases chat input ownership when collapsing chat and reclaims it only on explicit reopen", () => {
    render(<WorkbenchShell />);
    const input = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "keep across collapse" } });
    input.setSelectionRange(2, 6);

    // Collapsing while workbench already owns input must not send a spurious release.
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(chatInputOwner).not.toHaveBeenCalled();

    // Reopen focuses chat and claims "chat".
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 6]);
    chatInputOwner.mockClear();

    // Collapsing chat after chat owned input releases ownership back to "workbench".
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    expect(chatInputOwner).toHaveBeenCalledWith("workbench");
    expect(useAppStore.getState().draft).toBe("keep across collapse");

    // Reopening chat focuses the same composer and reclaims "chat".
    chatInputOwner.mockClear();
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 6]);
  });

  it("never steals focus back to chat when dismissing Command Palette or Quick Open after workbench clears stale chat focus", async () => {
    const OverlayHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      const quickOpenVisible = useAppStore(s => s.quickOpenVisible);
      const paletteRef = useFocusTrap(commandPaletteOpen);
      const quickOpenRef = useFocusTrap(quickOpenVisible);
      return <>
        <WorkbenchShell />
        {commandPaletteOpen && (
          <div ref={paletteRef} role="dialog" aria-modal="true" aria-label="命令面板" tabIndex={-1}
            onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); useAppStore.setState({ commandPaletteOpen: false }); } }}>
            <input autoFocus role="combobox" aria-label="搜索命令或会话" />
          </div>
        )}
        {quickOpenVisible && (
          <div ref={quickOpenRef} role="dialog" aria-modal="true" aria-label="快速打开文件" tabIndex={-1}
            onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); useAppStore.setState({ quickOpenVisible: false }); } }}>
            <input autoFocus role="combobox" aria-label="搜索文件" />
          </div>
        )}
      </>;
    };

    render(<OverlayHarness />);
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    act(() => composer.focus());
    expect(chatInputOwner).toHaveBeenCalledWith("chat");
    chatInputOwner.mockClear();

    // Host clears stale DOM focus inside #workbench-main-chat when native workbench took focus.
    act(() => composer.blur());

    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    const paletteBox = screen.getByRole("combobox", { name: "搜索命令或会话" });
    await waitFor(() => expect(document.activeElement).toBe(paletteBox));
    fireEvent.keyDown(paletteBox, { key: "Escape" });
    expect(document.activeElement).not.toBe(composer);
    expect(chatInputOwner).not.toHaveBeenCalled();

    act(() => useAppStore.setState({ quickOpenVisible: true }));
    const quickBox = screen.getByRole("combobox", { name: "搜索文件" });
    await waitFor(() => expect(document.activeElement).toBe(quickBox));
    fireEvent.keyDown(quickBox, { key: "Escape" });
    expect(document.activeElement).not.toBe(composer);
    expect(chatInputOwner).not.toHaveBeenCalled();
  });

  it("sets data-input-surface-pending synchronously on pointerdown capture (even when stopped) and clears it when IPC resolves", async () => {
    const resolvers: Array<() => void> = [];
    chatInputOwner.mockImplementation(() => new Promise<void>(resolve => { resolvers.push(resolve); }));
    render(<WorkbenchShell />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    expect(aside.dataset.inputSurface).toBe("workbench");
    expect(aside.dataset.inputSurfacePending).toBeUndefined();

    const child = document.createElement("button");
    child.addEventListener("pointerdown", event => event.stopPropagation());
    aside.appendChild(child);
    fireEvent.pointerDown(child);
    expect(aside.dataset.inputSurface).toBe("chat");
    expect(aside.dataset.inputSurfacePending).toBe("1");
    expect(chatInputOwner).toHaveBeenCalledTimes(1);
    expect(chatInputOwner).toHaveBeenCalledWith("chat");

    // Second pointerdown overlaps the first: resolving the first must keep pending="1".
    fireEvent.pointerDown(child);
    expect(chatInputOwner).toHaveBeenCalledTimes(2);
    await act(async () => { resolvers.shift()?.(); });
    expect(aside.dataset.inputSurfacePending).toBe("1");

    await act(async () => { resolvers.shift()?.(); });
    expect(aside.dataset.inputSurfacePending).toBeUndefined();

    // Collapsing chat clears pending and resets data-input-surface to "workbench".
    fireEvent.pointerDown(child);
    expect(aside.dataset.inputSurfacePending).toBe("1");
    act(() => sourceCallbacks.current.onShellAction?.({ kind: "toggle-chat" }));
    expect(aside.dataset.inputSurface).toBe("workbench");
    expect(aside.dataset.inputSurfacePending).toBeUndefined();
    await act(async () => { resolvers.shift()?.(); });
    expect(aside.dataset.inputSurface).toBe("workbench");
    child.remove();
    chatInputOwner.mockReset().mockResolvedValue(undefined);
  });

  it("restores Spotlight focus to workbench on Escape and backdrop click when workbench owns input, and to chat when chat owns input", async () => {
    const SpotlightHarness = () => {
      const spotlightOpen = useSpotlightStore(s => s.open);
      const closeSpotlight = useSpotlightStore(s => s.closeSpotlight);
      return <>
        <WorkbenchShell />
        {spotlightOpen && <SpotlightPage onClose={closeSpotlight} />}
      </>;
    };

    render(<SpotlightHarness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "keep spotlight draft" } });

    // Mirror Chromium inert semantics: setting inert=true reflects the HTML
    // inert attribute and blurs focused subtree elements.
    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });
    try {
      // Path B1: workbench owns input (stale DOM focus inside chat) -> open Spotlight -> Escape
      expect(aside.dataset.inputSurface).toBe("workbench");
      composer.focus = HTMLElement.prototype.focus.bind(composer);
      // Simulate stale activeElement inside chat without changing data-input-surface away from workbench.
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useSpotlightStore.getState().openSpotlight());
      delete (document as { activeElement?: Element | null }).activeElement;
      expect(aside.inert).toBe(true);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false });
      const spotInputB1 = screen.getByRole("combobox", { name: "Spotlight 搜索内容" });
      await waitFor(() => expect(document.activeElement).toBe(spotInputB1));
      chatInputOwner.mockClear();

      fireEvent.keyDown(spotInputB1, { key: "Escape" });
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(document.activeElement).not.toBe(composer);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // Path A1: chat owns input -> open Spotlight -> Escape restores composer focus & draft.
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(chatInputOwner).toHaveBeenCalledWith("chat");
      act(() => useSpotlightStore.getState().openSpotlight());
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false });
      const spotInputA1 = screen.getByRole("combobox", { name: "Spotlight 搜索内容" });
      await waitFor(() => expect(document.activeElement).toBe(spotInputA1));
      fireEvent.keyDown(spotInputA1, { key: "Escape" });
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("keep spotlight draft");
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // Path A2: chat owns input -> open Spotlight -> outside backdrop click restores composer focus.
      act(() => useSpotlightStore.getState().openSpotlight());
      const spotInputA2 = screen.getByRole("combobox", { name: "Spotlight 搜索内容" });
      await waitFor(() => expect(document.activeElement).toBe(spotInputA2));
      const backdropA2 = document.querySelector<HTMLElement>(".mc-spotlight-backdrop")!;
      // Chromium blurs the input to document.body on mousedown before click fires on backdrop.
      act(() => spotInputA2.blur());
      fireEvent.click(backdropA2);
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("keep spotlight draft");
      expect(aside.dataset.inputSurface).toBe("chat");

      // Path B2: Spotlight captured composer while chat owned input, then clearStaleChatFocus
      // flipped data-input-surface="workbench" mid-open -> backdrop click must NOT steal focus back to chat.
      act(() => useSpotlightStore.getState().openSpotlight());
      const spotInputB2 = screen.getByRole("combobox", { name: "Spotlight 搜索内容" });
      await waitFor(() => expect(document.activeElement).toBe(spotInputB2));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      const backdropB2 = document.querySelector<HTMLElement>(".mc-spotlight-backdrop")!;
      act(() => spotInputB2.blur());
      fireEvent.click(backdropB2);
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(document.activeElement).not.toBe(composer);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
      expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    } finally {
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it("preserves focus handoff across CommandPalette -> Spotlight without flickering the workbench", async () => {
    const HandoffHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      const spotlightOpen = useSpotlightStore(s => s.open);
      const closeSpotlight = useSpotlightStore(s => s.closeSpotlight);
      return <>
        <WorkbenchShell />
        {commandPaletteOpen && <CommandPalette />}
        {spotlightOpen && <SpotlightPage onClose={closeSpotlight} />}
      </>;
    };

    render(<HandoffHarness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "palette spotlight handoff draft" } });

    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });
    const openSpotlightFromPalette = async () => {
      const paletteInput = await screen.findByRole("combobox", { name: "搜索命令或会话" });
      await waitFor(() => expect(document.activeElement).toBe(paletteInput));
      sourceProps.mockClear();
      fireEvent.change(paletteInput, { target: { value: "打开全局 Spotlight 搜索" } });
      const option = await screen.findByRole("option", { name: /打开全局 Spotlight 搜索/ });
      fireEvent.click(option);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(useSpotlightStore.getState().open).toBe(true);
      // appOverlayOpen must never drop to false between CommandPalette and Spotlight.
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      const spotInput = await screen.findByRole("combobox", { name: "Spotlight 搜索内容" });
      await waitFor(() => expect(document.activeElement).toBe(spotInput));
      return spotInput;
    };

    try {
      // 1. Chat composer -> CommandPalette -> Spotlight -> Escape
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(chatInputOwner).toHaveBeenCalledWith("chat");
      act(() => useAppStore.setState({ commandPaletteOpen: true }));
      const spotInputEsc = await openSpotlightFromPalette();
      expect(useSpotlightStore.getState().returnFocusTo).toBe(composer);
      fireEvent.keyDown(spotInputEsc, { key: "Escape" });
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("palette spotlight handoff draft");
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 2. Chat composer -> CommandPalette -> Spotlight -> backdrop click
      act(() => useAppStore.setState({ commandPaletteOpen: true }));
      const spotInputBackdrop = await openSpotlightFromPalette();
      expect(useSpotlightStore.getState().returnFocusTo).toBe(composer);
      const backdrop = document.querySelector<HTMLElement>(".mc-spotlight-backdrop")!;
      // Chromium blurs the input to document.body on mousedown before click fires on backdrop.
      act(() => spotInputBackdrop.blur());
      fireEvent.click(backdrop);
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("palette spotlight handoff draft");
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 3. Chat composer -> CommandPalette -> Spotlight -> mid-open flip to workbench -> Escape
      act(() => useAppStore.setState({ commandPaletteOpen: true }));
      const spotInputFlipped = await openSpotlightFromPalette();
      expect(useSpotlightStore.getState().returnFocusTo).toBe(composer);
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(spotInputFlipped, { key: "Escape" });
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 4. Workbench focused (stale chat activeElement) -> CommandPalette -> Spotlight -> Escape
      expect(aside.dataset.inputSurface).toBe("workbench");
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useAppStore.setState({ commandPaletteOpen: true }));
      delete (document as { activeElement?: Element | null }).activeElement;
      const spotInputWb = await openSpotlightFromPalette();
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      chatInputOwner.mockClear();
      fireEvent.keyDown(spotInputWb, { key: "Escape" });
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
      expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    } finally {
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it("preserves focus handoff across CommandPalette -> QuickOpen without flickering the workbench", async () => {
    clearAllOverlayReturnFocus();
    const HandoffHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      const quickOpenVisible = useAppStore(s => s.quickOpenVisible);
      return <>
        <WorkbenchShell />
        {commandPaletteOpen && <CommandPalette />}
        {quickOpenVisible && <QuickOpen />}
      </>;
    };

    render(<HandoffHarness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "palette quickopen handoff draft" } });

    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });
    const openQuickOpenFromPalette = async () => {
      const paletteInput = await screen.findByRole("combobox", { name: "搜索命令或会话" });
      await waitFor(() => expect(document.activeElement).toBe(paletteInput));
      sourceProps.mockClear();
      fireEvent.change(paletteInput, { target: { value: "快速打开文件" } });
      const option = await screen.findByRole("option", { name: /快速打开文件/ });
      fireEvent.click(option);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(useAppStore.getState().quickOpenVisible).toBe(true);
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      const qoInput = await screen.findByRole("combobox", { name: "搜索文件" });
      await waitFor(() => expect(document.activeElement).toBe(qoInput));
      return qoInput;
    };

    try {
      // 1. Chat composer -> CommandPalette -> QuickOpen -> Escape
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      act(() => useAppStore.getState().toggleCommandPalette());
      const qoInputEsc = await openQuickOpenFromPalette();
      expect(getOverlayReturnFocus("quickOpen")).toBe(composer);
      fireEvent.keyDown(qoInputEsc, { key: "Escape" });
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(getOverlayReturnFocus("quickOpen")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("palette quickopen handoff draft");
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 2. Chat composer -> CommandPalette -> QuickOpen -> backdrop click
      act(() => useAppStore.getState().toggleCommandPalette());
      const qoInputBackdrop = await openQuickOpenFromPalette();
      expect(getOverlayReturnFocus("quickOpen")).toBe(composer);
      const backdrop = document.querySelector<HTMLElement>(".overlay-backdrop")!;
      act(() => qoInputBackdrop.blur());
      fireEvent.click(backdrop);
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(getOverlayReturnFocus("quickOpen")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("palette quickopen handoff draft");
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 3. Chat composer -> CommandPalette -> QuickOpen -> close button
      act(() => useAppStore.getState().toggleCommandPalette());
      await openQuickOpenFromPalette();
      fireEvent.click(screen.getByRole("button", { name: "关闭快速打开" }));
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(getOverlayReturnFocus("quickOpen")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(aside.dataset.inputSurface).toBe("chat");

      // 4. Chat composer -> CommandPalette -> QuickOpen -> mid-open flip to workbench -> Escape
      act(() => useAppStore.getState().toggleCommandPalette());
      const qoInputFlipped = await openQuickOpenFromPalette();
      expect(getOverlayReturnFocus("quickOpen")).toBe(composer);
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(qoInputFlipped, { key: "Escape" });
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(getOverlayReturnFocus("quickOpen")).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 5. Workbench focused (stale chat activeElement) -> CommandPalette -> QuickOpen -> Escape
      expect(aside.dataset.inputSurface).toBe("workbench");
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useAppStore.getState().toggleCommandPalette());
      delete (document as { activeElement?: Element | null }).activeElement;
      const qoInputWb = await openQuickOpenFromPalette();
      expect(getOverlayReturnFocus("quickOpen")).toBeNull();
      chatInputOwner.mockClear();
      fireEvent.keyDown(qoInputWb, { key: "Escape" });
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(getOverlayReturnFocus("quickOpen")).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 6. Direct QuickOpen from chat -> mid-open flip to workbench -> Escape
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      act(() => useAppStore.getState().toggleQuickOpen());
      const directQo = await screen.findByRole("combobox", { name: "搜索文件" });
      await waitFor(() => expect(document.activeElement).toBe(directQo));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(directQo, { key: "Escape" });
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(document.activeElement).not.toBe(composer);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    } finally {
      clearAllOverlayReturnFocus();
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it("preserves focus handoff across Spotlight -> CommandPalette and multi-hop chains without flickering the workbench", async () => {
    clearAllOverlayReturnFocus();
    const HandoffHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      const quickOpenVisible = useAppStore(s => s.quickOpenVisible);
      const spotlightOpen = useSpotlightStore(s => s.open);
      const closeSpotlight = useSpotlightStore(s => s.closeSpotlight);
      return <>
        <WorkbenchShell />
        {commandPaletteOpen && <CommandPalette />}
        {quickOpenVisible && <QuickOpen />}
        {spotlightOpen && <SpotlightPage onClose={closeSpotlight} />}
      </>;
    };

    render(<HandoffHarness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "spotlight palette reverse draft" } });

    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });
    const openPaletteFromSpotlight = async () => {
      const spotInput = await screen.findByRole("combobox", { name: "Spotlight 搜索内容" });
      await waitFor(() => expect(document.activeElement).toBe(spotInput));
      sourceProps.mockClear();
      fireEvent.change(spotInput, { target: { value: "打开命令面板" } });
      const option = await screen.findByRole("option", { name: /打开命令面板/ });
      fireEvent.click(option);
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      expect(useAppStore.getState().commandPaletteOpen).toBe(true);
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      const paletteInput = await screen.findByRole("combobox", { name: "搜索命令或会话" });
      await waitFor(() => expect(document.activeElement).toBe(paletteInput));
      return paletteInput;
    };

    try {
      // 1. Chat composer -> Spotlight -> CommandPalette -> Escape
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      act(() => useSpotlightStore.getState().openSpotlight());
      const paletteEsc = await openPaletteFromSpotlight();
      expect(getOverlayReturnFocus("commandPalette")).toBe(composer);
      fireEvent.keyDown(paletteEsc, { key: "Escape" });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("spotlight palette reverse draft");
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 2. Chat composer -> Spotlight -> CommandPalette -> backdrop click
      act(() => useSpotlightStore.getState().openSpotlight());
      const paletteBackdrop = await openPaletteFromSpotlight();
      expect(getOverlayReturnFocus("commandPalette")).toBe(composer);
      const backdrop = document.querySelector<HTMLElement>(".overlay-backdrop")!;
      act(() => paletteBackdrop.blur());
      fireEvent.click(backdrop);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(aside.dataset.inputSurface).toBe("chat");

      // 3. 3-hop chain: composer -> CommandPalette -> Spotlight -> CommandPalette -> QuickOpen -> Escape
      act(() => useAppStore.getState().toggleCommandPalette());
      const p1 = await screen.findByRole("combobox", { name: "搜索命令或会话" });
      sourceProps.mockClear();
      fireEvent.change(p1, { target: { value: "打开全局 Spotlight 搜索" } });
      fireEvent.click(await screen.findByRole("option", { name: /打开全局 Spotlight 搜索/ }));
      expect(useSpotlightStore.getState().returnFocusTo).toBe(composer);
      const p2 = await openPaletteFromSpotlight();
      expect(getOverlayReturnFocus("commandPalette")).toBe(composer);
      fireEvent.change(p2, { target: { value: "快速打开文件" } });
      fireEvent.click(await screen.findByRole("option", { name: /快速打开文件/ }));
      const qo = await screen.findByRole("combobox", { name: "搜索文件" });
      await waitFor(() => expect(document.activeElement).toBe(qo));
      expect(getOverlayReturnFocus("quickOpen")).toBe(composer);
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      fireEvent.keyDown(qo, { key: "Escape" });
      expect(useAppStore.getState().quickOpenVisible).toBe(false);
      expect(getOverlayReturnFocus("quickOpen")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(aside.dataset.inputSurface).toBe("chat");

      // 4. Round-trip: composer -> Spotlight -> CommandPalette -> Spotlight -> Escape
      act(() => useSpotlightStore.getState().openSpotlight());
      const p3 = await openPaletteFromSpotlight();
      fireEvent.change(p3, { target: { value: "打开全局 Spotlight 搜索" } });
      fireEvent.click(await screen.findByRole("option", { name: /打开全局 Spotlight 搜索/ }));
      expect(useSpotlightStore.getState().open).toBe(true);
      expect(useSpotlightStore.getState().returnFocusTo).toBe(composer);
      const spotBack = await screen.findByRole("combobox", { name: "Spotlight 搜索内容" });
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      fireEvent.keyDown(spotBack, { key: "Escape" });
      expect(useSpotlightStore.getState().open).toBe(false);
      expect(useSpotlightStore.getState().returnFocusTo).toBeNull();
      expect(document.activeElement).toBe(composer);

      // 5. Chat composer -> Spotlight -> CommandPalette -> mid-open flip to workbench -> Escape
      act(() => useSpotlightStore.getState().openSpotlight());
      const paletteFlipped = await openPaletteFromSpotlight();
      expect(getOverlayReturnFocus("commandPalette")).toBe(composer);
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(paletteFlipped, { key: "Escape" });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 6. Workbench focused (stale chat activeElement) -> Spotlight -> CommandPalette -> Escape
      expect(aside.dataset.inputSurface).toBe("workbench");
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useSpotlightStore.getState().openSpotlight());
      delete (document as { activeElement?: Element | null }).activeElement;
      const paletteWb = await openPaletteFromSpotlight();
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      chatInputOwner.mockClear();
      fireEvent.keyDown(paletteWb, { key: "Escape" });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
      expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    } finally {
      clearAllOverlayReturnFocus();
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it("preserves focus handoff across CommandPaletteActions -> FileContentCommandMenu branch switch without flickering the workbench", async () => {
    clearAllOverlayReturnFocus();
    const owner = {
      scopeId: "conversation:conv-1",
      conversationId: "conv-1",
      executionCwd: "/workspace/demo",
      browserRoot: "/workspace/demo",
    };
    const searchTarget = { owner, root: "/workspace/demo", initialQuery: "" };
    useAppStore.setState({ conversationId: "conv-1", workspaceSearchTarget: null });

    const HandoffHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      return <>
        <WorkbenchShell />
        {commandPaletteOpen && <CommandPalette />}
      </>;
    };

    render(<HandoffHarness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "file content search handoff draft" } });

    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });
    const switchToFileSearch = async () => {
      const paletteInput = await screen.findByRole("combobox", { name: "搜索命令或会话" });
      await waitFor(() => expect(document.activeElement).toBe(paletteInput));
      sourceProps.mockClear();
      act(() => useAppStore.getState().openWorkspaceSearch(searchTarget));
      expect(useAppStore.getState().commandPaletteOpen).toBe(true);
      expect(useAppStore.getState().workspaceSearchTarget).toEqual(searchTarget);
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      const searchInput = await screen.findByRole("combobox", { name: "在文件中查找" });
      await waitFor(() => expect(document.activeElement).toBe(searchInput));
      return searchInput;
    };

    try {
      // 1. Chat composer -> CommandPaletteActions -> FileContentCommandMenu -> Escape
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      act(() => useAppStore.getState().toggleCommandPalette());
      const searchEsc = await switchToFileSearch();
      expect(getOverlayReturnFocus("fileContentSearch")).toBe(composer);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      fireEvent.keyDown(searchEsc, { key: "Escape" });
      expect(useAppStore.getState().workspaceSearchTarget).toBeNull();
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("file content search handoff draft");
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 2. Chat composer -> CommandPaletteActions -> FileContentCommandMenu -> backdrop click
      act(() => useAppStore.getState().toggleCommandPalette());
      const searchBackdrop = await switchToFileSearch();
      expect(getOverlayReturnFocus("fileContentSearch")).toBe(composer);
      const backdrop = document.querySelector<HTMLElement>(".overlay-backdrop")!;
      act(() => searchBackdrop.blur());
      fireEvent.click(backdrop);
      expect(useAppStore.getState().workspaceSearchTarget).toBeNull();
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(aside.dataset.inputSurface).toBe("chat");

      // 3. Reverse branch switch: CommandPaletteActions -> FileContentCommandMenu -> CommandPaletteActions -> Escape
      act(() => useAppStore.getState().toggleCommandPalette());
      await switchToFileSearch();
      expect(getOverlayReturnFocus("fileContentSearch")).toBe(composer);
      sourceProps.mockClear();
      act(() => useAppStore.getState().openCommandPalette(""));
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      const paletteAgain = await screen.findByRole("combobox", { name: "搜索命令或会话" });
      await waitFor(() => expect(document.activeElement).toBe(paletteAgain));
      expect(getOverlayReturnFocus("commandPalette")).toBe(composer);
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      fireEvent.keyDown(paletteAgain, { key: "Escape" });
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      expect(document.activeElement).toBe(composer);

      // 4. Chat composer -> CommandPaletteActions -> FileContentCommandMenu -> mid-open flip to workbench -> Escape
      act(() => useAppStore.getState().toggleCommandPalette());
      const searchFlipped = await switchToFileSearch();
      expect(getOverlayReturnFocus("fileContentSearch")).toBe(composer);
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(searchFlipped, { key: "Escape" });
      expect(useAppStore.getState().workspaceSearchTarget).toBeNull();
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 5. Workbench focused (stale chat activeElement) -> CommandPaletteActions -> FileContentCommandMenu -> Escape
      expect(aside.dataset.inputSurface).toBe("workbench");
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useAppStore.getState().toggleCommandPalette());
      delete (document as { activeElement?: Element | null }).activeElement;
      const searchWb = await switchToFileSearch();
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      chatInputOwner.mockClear();
      fireEvent.keyDown(searchWb, { key: "Escape" });
      expect(useAppStore.getState().workspaceSearchTarget).toBeNull();
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
      expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    } finally {
      clearAllOverlayReturnFocus();
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it.each<{
    name: string;
    optionQuery: string;
    optionMatcher: RegExp;
    handoffKey: OverlayFocusHandoffKey;
    storeFlag: "taskRunnerOpen" | "testExplorerOpen" | "pullRequestsOpen";
    dialogLabel: string;
    inputPlaceholder: string;
    hasCloseButton: boolean;
  }>([
    {
      name: "TaskRunnerModal",
      optionQuery: "运行工作区任务",
      optionMatcher: /运行工作区任务/,
      handoffKey: "taskRunner",
      storeFlag: "taskRunnerOpen",
      dialogLabel: "工作区任务",
      inputPlaceholder: "搜索工作区任务...",
      hasCloseButton: false,
    },
    {
      name: "TestExplorerModal",
      optionQuery: "测试资源管理器",
      optionMatcher: /测试资源管理器/,
      handoffKey: "testExplorer",
      storeFlag: "testExplorerOpen",
      dialogLabel: "测试资源管理器",
      inputPlaceholder: "搜索测试文件或用例...",
      hasCloseButton: false,
    },
    {
      name: "PullRequestsModal",
      optionQuery: "Pull Requests",
      optionMatcher: /Pull Requests/,
      handoffKey: "pullRequests",
      storeFlag: "pullRequestsOpen",
      dialogLabel: "Pull Requests",
      inputPlaceholder: "筛选编号、标题、分支或作者...",
      hasCloseButton: true,
    },
  ])("preserves focus handoff across CommandPalette -> $name without flickering the workbench", async (spec) => {
    clearAllOverlayReturnFocus();
    const HandoffHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      const taskRunnerOpen = useAppStore(s => s.taskRunnerOpen);
      const testExplorerOpen = useAppStore(s => s.testExplorerOpen);
      const pullRequestsOpen = useAppStore(s => s.pullRequestsOpen);
      const setTaskRunnerOpen = useAppStore(s => s.setTaskRunnerOpen);
      const setTestExplorerOpen = useAppStore(s => s.setTestExplorerOpen);
      const setPullRequestsOpen = useAppStore(s => s.setPullRequestsOpen);
      return <>
        <WorkbenchShell />
        {commandPaletteOpen && <CommandPalette />}
        {taskRunnerOpen && <TaskRunnerModal open={taskRunnerOpen} onClose={() => setTaskRunnerOpen(false)} />}
        {testExplorerOpen && <TestExplorerModal open={testExplorerOpen} onClose={() => setTestExplorerOpen(false)} />}
        {pullRequestsOpen && <PullRequestsModal open={pullRequestsOpen} onClose={() => setPullRequestsOpen(false)} />}
      </>;
    };

    render(<HandoffHarness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: `${spec.name} handoff draft` } });

    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });

    const openTargetFromPalette = async () => {
      const paletteInput = await screen.findByRole("combobox", { name: "搜索命令或会话" });
      await waitFor(() => expect(document.activeElement).toBe(paletteInput));
      sourceProps.mockClear();
      fireEvent.change(paletteInput, { target: { value: spec.optionQuery } });
      const option = await screen.findByRole("option", { name: spec.optionMatcher });
      fireEvent.click(option);
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(useAppStore.getState()[spec.storeFlag]).toBe(true);
      // Synchronous same-commit transition: appOverlayOpen must never drop transiently.
      expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
      await screen.findByRole("dialog", { name: spec.dialogLabel });
      const modalInput = screen.getByPlaceholderText(spec.inputPlaceholder);
      await waitFor(() => expect(document.activeElement).toBe(modalInput));
      return modalInput;
    };

    try {
      // 1. Chat composer -> CommandPalette -> modal -> Escape
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      act(() => useAppStore.getState().toggleCommandPalette());
      const modalInputEsc = await openTargetFromPalette();
      expect(getOverlayReturnFocus(spec.handoffKey)).toBe(composer);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();
      fireEvent.keyDown(modalInputEsc, { key: "Escape" });
      expect(useAppStore.getState()[spec.storeFlag]).toBe(false);
      expect(getOverlayReturnFocus(spec.handoffKey)).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe(`${spec.name} handoff draft`);
      expect(aside.dataset.inputSurface).toBe("chat");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 2. Chat composer -> CommandPalette -> modal -> backdrop click
      act(() => useAppStore.getState().toggleCommandPalette());
      const modalInputBackdrop = await openTargetFromPalette();
      expect(getOverlayReturnFocus(spec.handoffKey)).toBe(composer);
      const backdrop = document.querySelector<HTMLElement>(".overlay-backdrop")!;
      act(() => modalInputBackdrop.blur());
      fireEvent.click(backdrop);
      expect(useAppStore.getState()[spec.storeFlag]).toBe(false);
      expect(getOverlayReturnFocus(spec.handoffKey)).toBeNull();
      expect(document.activeElement).toBe(composer);
      expect(aside.dataset.inputSurface).toBe("chat");

      // 3. Close button (when present, e.g. PullRequestsModal)
      if (spec.hasCloseButton) {
        act(() => useAppStore.getState().toggleCommandPalette());
        await openTargetFromPalette();
        expect(getOverlayReturnFocus(spec.handoffKey)).toBe(composer);
        fireEvent.click(screen.getByRole("button", { name: "关闭" }));
        expect(useAppStore.getState()[spec.storeFlag]).toBe(false);
        expect(getOverlayReturnFocus(spec.handoffKey)).toBeNull();
        expect(document.activeElement).toBe(composer);
        expect(aside.dataset.inputSurface).toBe("chat");
      }

      // 4. Chat composer -> CommandPalette -> modal -> mid-open flip to workbench -> Escape
      act(() => useAppStore.getState().toggleCommandPalette());
      const modalInputFlipped = await openTargetFromPalette();
      expect(getOverlayReturnFocus(spec.handoffKey)).toBe(composer);
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(modalInputFlipped, { key: "Escape" });
      expect(useAppStore.getState()[spec.storeFlag]).toBe(false);
      expect(getOverlayReturnFocus(spec.handoffKey)).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 5. Workbench focused (stale chat activeElement) -> CommandPalette -> modal -> Escape
      expect(aside.dataset.inputSurface).toBe("workbench");
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useAppStore.getState().toggleCommandPalette());
      delete (document as { activeElement?: Element | null }).activeElement;
      const modalInputWb = await openTargetFromPalette();
      expect(getOverlayReturnFocus(spec.handoffKey)).toBeNull();
      chatInputOwner.mockClear();
      fireEvent.keyDown(modalInputWb, { key: "Escape" });
      expect(useAppStore.getState()[spec.storeFlag]).toBe(false);
      expect(getOverlayReturnFocus(spec.handoffKey)).toBeNull();
      expect(document.activeElement).not.toBe(composer);
      expect(aside.dataset.inputSurface).toBe("workbench");
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
      expect(useAppStore.getState().editorTabs[0].content).toBe("retained editor draft");
    } finally {
      clearAllOverlayReturnFocus();
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it("transfers openWorkspaceSearch(target) handoff synchronously at the editor-slice boundary without waiting for render", () => {
    clearAllOverlayReturnFocus();
    const owner = {
      scopeId: "conversation:conv-sync",
      conversationId: "conv-sync",
      executionCwd: "/workspace/demo",
      browserRoot: "/workspace/demo",
    };
    const targetA = { owner, root: "/workspace/demo/a", initialQuery: "foo" };
    const targetB = { owner, root: "/workspace/demo/b", initialQuery: "bar" };
    const aside = document.createElement("aside");
    aside.id = "workbench-main-chat";
    aside.dataset.inputSurface = "chat";
    const composer = document.createElement("textarea");
    composer.setAttribute("data-composer-input", "");
    aside.appendChild(composer);
    document.body.appendChild(aside);
    try {
      // 1. Pre-render double store transition: openCommandPalette -> openWorkspaceSearch(targetA)
      useAppStore.setState({ commandPaletteOpen: false, workspaceSearchTarget: null });
      handoffOverlayReturnFocus("commandPalette", composer);
      useAppStore.getState().openCommandPalette("");
      expect(getOverlayReturnFocus("commandPalette")).toBe(composer);
      useAppStore.getState().openWorkspaceSearch(targetA);
      expect(getOverlayReturnFocus("fileContentSearch")).toBe(composer);
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();

      // 2. Re-targeting already-open FileContentCommandMenu keeps its validated return focus.
      useAppStore.getState().openWorkspaceSearch(targetB);
      expect(getOverlayReturnFocus("fileContentSearch")).toBe(composer);

      // 3. Reverse store transition: openCommandPalette while targetB is open.
      useAppStore.getState().openCommandPalette("");
      expect(getOverlayReturnFocus("commandPalette")).toBe(composer);
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();

      // 4. Stale #workbench-main-chat target rejected synchronously when workbench owns input.
      aside.dataset.inputSurface = "workbench";
      useAppStore.getState().openWorkspaceSearch(targetA);
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      expect(getOverlayReturnFocus("commandPalette")).toBeNull();

      // 5. closeWorkspaceSearch clears fileContentSearch immediately.
      aside.dataset.inputSurface = "chat";
      useAppStore.setState({ commandPaletteOpen: false, workspaceSearchTarget: null });
      handoffOverlayReturnFocus("fileContentSearch", composer);
      useAppStore.getState().openWorkspaceSearch(targetA);
      expect(getOverlayReturnFocus("fileContentSearch")).toBe(composer);
      useAppStore.getState().closeWorkspaceSearch();
      expect(getOverlayReturnFocus("fileContentSearch")).toBeNull();
      expect(useAppStore.getState().commandPaletteOpen).toBe(false);
      expect(useAppStore.getState().workspaceSearchTarget).toBeNull();
    } finally {
      clearAllOverlayReturnFocus();
      aside.remove();
    }
  });

  it("keeps appOverlayOpen stable when switching editor tabs while an overlay is open", async () => {
    clearAllOverlayReturnFocus();
    useAppStore.setState({
      editorTabs: [
        { id: "tab-1", path: "a.ts", content: "const a = 1;", original: "const a = 1;", loading: false },
        { id: "tab-2", path: "b.ts", content: "const b = 2;", original: "const b = 2;", loading: false },
      ],
      activeTabPath: "a.ts",
      activeEditorPath: "a.ts",
    });
    const OverlayHarness = () => {
      const commandPaletteOpen = useAppStore(s => s.commandPaletteOpen);
      return <>
        <WorkbenchShell />
        {commandPaletteOpen && <CommandPalette />}
      </>;
    };
    render(<OverlayHarness />);
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    act(() => composer.focus());
    act(() => useAppStore.getState().toggleCommandPalette());
    const paletteInput = await screen.findByRole("combobox", { name: "搜索命令或会话" });
    await waitFor(() => expect(document.activeElement).toBe(paletteInput));

    sourceProps.mockClear();
    act(() => {
      useAppStore.getState().setActiveTab("b.ts");
      useAppStore.getState().openEditorTab("c.ts", { activate: true });
    });
    expect(sourceProps.mock.calls.some(([arg]) => (arg as { visible: boolean }).visible)).toBe(false);
    expect(document.activeElement).toBe(paletteInput);
    expect(useAppStore.getState().activeTabPath).toBe("c.ts");

    fireEvent.keyDown(paletteInput, { key: "Escape" });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(document.activeElement).toBe(composer);
    expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });
  });

  it("guards KeyboardShortcutsHelp focus return across Escape, backdrop, close, and mid-open workbench flips", async () => {
    const Harness = () => {
      const shortcutsHelpOpen = useAppStore(s => s.shortcutsHelpOpen);
      return <>
        <WorkbenchShell />
        {shortcutsHelpOpen && <KeyboardShortcutsHelp />}
      </>;
    };

    render(<Harness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "shortcuts help draft" } });

    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });

    try {
      // 1. Chat owns input -> Escape restores composer focus & draft
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      act(() => useAppStore.setState({ shortcutsHelpOpen: true }));
      const dialog1 = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog1.contains(document.activeElement)).toBe(true));
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("shortcuts help draft");
      expect(aside.inert).toBe(false);

      // 2. Chat owns input -> backdrop click restores composer focus
      act(() => useAppStore.setState({ shortcutsHelpOpen: true }));
      const dialog2 = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog2.contains(document.activeElement)).toBe(true));
      const backdrop2 = document.querySelector<HTMLElement>(".mc-shortcuts-help-backdrop")!;
      act(() => (document.activeElement as HTMLElement).blur());
      fireEvent.click(backdrop2);
      expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(aside.inert).toBe(false);

      // 3. Chat owns input -> close button restores composer focus
      act(() => useAppStore.setState({ shortcutsHelpOpen: true }));
      const dialog3 = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog3.contains(document.activeElement)).toBe(true));
      fireEvent.click(dialog3.querySelector<HTMLButtonElement>(".mc-shortcuts-help-close")!);
      expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(aside.inert).toBe(false);

      // 4. Mid-open chat -> workbench flip -> Escape must NOT steal focus back to chat
      act(() => useAppStore.setState({ shortcutsHelpOpen: true }));
      const dialog4 = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog4.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 5. Mid-open chat -> workbench flip -> backdrop click must NOT steal focus back to chat
      act(() => composer.focus());
      act(() => useAppStore.setState({ shortcutsHelpOpen: true }));
      const dialog5 = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog5.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      const backdrop5 = document.querySelector<HTMLElement>(".mc-shortcuts-help-backdrop")!;
      act(() => (document.activeElement as HTMLElement).blur());
      fireEvent.click(backdrop5);
      expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);

      // 6. Mid-open chat -> workbench flip -> close button must NOT steal focus back to chat
      act(() => composer.focus());
      act(() => useAppStore.setState({ shortcutsHelpOpen: true }));
      const dialog6 = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog6.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.click(dialog6.querySelector<HTMLButtonElement>(".mc-shortcuts-help-close")!);
      expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);

      // 7. Workbench focused (stale chat activeElement) -> Escape must NOT steal focus back to chat
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useAppStore.setState({ shortcutsHelpOpen: true }));
      delete (document as { activeElement?: Element | null }).activeElement;
      const dialog7 = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog7.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useAppStore.getState().shortcutsHelpOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
    } finally {
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it("guards LiveArtifacts focus return across Escape, backdrop, close, and mid-open workbench flips", async () => {
    const Harness = () => {
      const liveArtifactsOpen = useAppStore(s => s.liveArtifactsOpen);
      return <>
        <WorkbenchShell />
        {liveArtifactsOpen && <LiveArtifacts />}
      </>;
    };

    render(<Harness />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "live artifacts draft" } });

    let inertValue = aside.inert;
    Object.defineProperty(aside, "inert", {
      configurable: true,
      get: () => inertValue,
      set(next: boolean) {
        inertValue = Boolean(next);
        aside.toggleAttribute("inert", inertValue);
        if (inertValue && document.activeElement instanceof HTMLElement && aside.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      },
    });

    try {
      // 1. Chat owns input -> Escape restores composer focus & draft
      act(() => composer.focus());
      expect(aside.dataset.inputSurface).toBe("chat");
      act(() => useAppStore.setState({ liveArtifactsOpen: true }));
      const dialog1 = await screen.findByRole("dialog", { name: "实时制品" });
      await waitFor(() => expect(dialog1.contains(document.activeElement)).toBe(true));
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useAppStore.getState().liveArtifactsOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(composer.value).toBe("live artifacts draft");
      expect(aside.inert).toBe(false);

      // 2. Chat owns input -> backdrop click restores composer focus
      act(() => useAppStore.setState({ liveArtifactsOpen: true }));
      const dialog2 = await screen.findByRole("dialog", { name: "实时制品" });
      await waitFor(() => expect(dialog2.contains(document.activeElement)).toBe(true));
      const backdrop2 = document.querySelector<HTMLElement>(".overlay-backdrop")!;
      act(() => (document.activeElement as HTMLElement).blur());
      fireEvent.click(backdrop2);
      expect(useAppStore.getState().liveArtifactsOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(aside.inert).toBe(false);

      // 3. Chat owns input -> close button restores composer focus
      act(() => useAppStore.setState({ liveArtifactsOpen: true }));
      const dialog3 = await screen.findByRole("dialog", { name: "实时制品" });
      await waitFor(() => expect(dialog3.contains(document.activeElement)).toBe(true));
      fireEvent.click(screen.getByRole("button", { name: "关闭实时制品" }));
      expect(useAppStore.getState().liveArtifactsOpen).toBe(false);
      expect(document.activeElement).toBe(composer);
      expect(aside.inert).toBe(false);

      // 4. Mid-open chat -> workbench flip -> Escape must NOT steal focus back to chat
      act(() => useAppStore.setState({ liveArtifactsOpen: true }));
      const dialog4 = await screen.findByRole("dialog", { name: "实时制品" });
      await waitFor(() => expect(dialog4.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useAppStore.getState().liveArtifactsOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // 5. Mid-open chat -> workbench flip -> backdrop click must NOT steal focus back to chat
      act(() => composer.focus());
      act(() => useAppStore.setState({ liveArtifactsOpen: true }));
      const dialog5 = await screen.findByRole("dialog", { name: "实时制品" });
      await waitFor(() => expect(dialog5.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      const backdrop5 = document.querySelector<HTMLElement>(".overlay-backdrop")!;
      act(() => (document.activeElement as HTMLElement).blur());
      fireEvent.click(backdrop5);
      expect(useAppStore.getState().liveArtifactsOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);

      // 6. Mid-open chat -> workbench flip -> close button must NOT steal focus back to chat
      act(() => composer.focus());
      act(() => useAppStore.setState({ liveArtifactsOpen: true }));
      const dialog6 = await screen.findByRole("dialog", { name: "实时制品" });
      await waitFor(() => expect(dialog6.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      aside.dataset.inputSurface = "workbench";
      fireEvent.click(screen.getByRole("button", { name: "关闭实时制品" }));
      expect(useAppStore.getState().liveArtifactsOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);

      // 7. Workbench focused (stale chat activeElement) -> Escape must NOT steal focus back to chat
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => composer });
      act(() => useAppStore.setState({ liveArtifactsOpen: true }));
      delete (document as { activeElement?: Element | null }).activeElement;
      const dialog7 = await screen.findByRole("dialog", { name: "实时制品" });
      await waitFor(() => expect(dialog7.contains(document.activeElement)).toBe(true));
      chatInputOwner.mockClear();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useAppStore.getState().liveArtifactsOpen).toBe(false);
      expect(aside.contains(document.activeElement)).toBe(false);
      expect(chatInputOwner).not.toHaveBeenCalled();
      expect(aside.inert).toBe(false);
    } finally {
      delete (document as { activeElement?: Element | null }).activeElement;
      delete (aside as { inert?: boolean }).inert;
    }
  });

  it("observes direct data-input-surface mutations on #workbench-main-chat while appOverlayOpen is true", async () => {
    render(<WorkbenchShell />);
    const aside = document.querySelector<HTMLElement>("#workbench-main-chat")!;
    const composer = screen.getByRole("textbox", { name: "Same MiniCode conversation" }) as HTMLTextAreaElement;

    act(() => composer.focus());
    expect(aside.dataset.inputSurface).toBe("chat");
    expect(aside.inert).toBe(false);

    // Open overlay while chat owns input -> chat stays non-inert.
    act(() => useAppStore.setState({ commandPaletteOpen: true }));
    expect(aside.inert).toBe(false);

    // Direct DOM mutation (mirroring clearStaleChatFocus) flips inert to true without toggling appOverlayOpen.
    await act(async () => {
      aside.dataset.inputSurface = "workbench";
    });
    expect(aside.inert).toBe(true);

    // Direct DOM mutation back to "chat" (mirroring supersede script) clears inert while overlay remains open.
    await act(async () => {
      aside.dataset.inputSurface = "chat";
    });
    expect(aside.inert).toBe(false);

    // Flipping back to "workbench" sets inert again; closing overlay releases inert in passive effect.
    await act(async () => {
      aside.dataset.inputSurface = "workbench";
    });
    expect(aside.inert).toBe(true);
    act(() => useAppStore.setState({ commandPaletteOpen: false }));
    expect(aside.inert).toBe(false);

    // Observer is disconnected once appOverlayOpen becomes false.
    await act(async () => {
      aside.dataset.inputSurface = "workbench";
    });
    expect(aside.inert).toBe(false);
  });

  it("tracks --mc-code-chat-pane-width for toast placement and avoids occluding when a toast stays inside the chat pane", () => {
    const surfaceRect = { left: 0, top: 35, right: 942, bottom: 820, width: 942, height: 785, x: 0, y: 35, toJSON() {} } as DOMRect;
    const toastInsideChatRect = { left: 954, top: 47, right: 1238, bottom: 83, width: 284, height: 36, x: 954, y: 47, toJSON() {} } as DOMRect;
    const toastOverWorkbenchRect = { left: 450, top: 47, right: 750, bottom: 83, width: 300, height: 36, x: 450, y: 47, toJSON() {} } as DOMRect;

    const toast = document.createElement("div");
    toast.className = "toast-container";
    document.body.appendChild(toast);

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.matches('[data-source-workbench="vscode"]')) return surfaceRect;
      if (this === toast) {
        const aside = document.querySelector<HTMLElement>("#workbench-main-chat");
        return aside && !aside.hidden ? toastInsideChatRect : toastOverWorkbenchRect;
      }
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    });

    try {
      const { unmount } = render(<WorkbenchShell />);
      expect(document.documentElement.style.getPropertyValue("--mc-code-chat-pane-width")).toMatch(/px$/);
      // Toast sits inside the right-hand chat pane, so the native workbench stays visible.
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      // Closing the chat pane moves the toast back over the workbench and removes the CSS var.
      fireEvent.click(screen.getByRole("button", { name: "关闭右侧栏" }));
      expect(document.documentElement.style.getPropertyValue("--mc-code-chat-pane-width")).toBe("");
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: false });

      // Reopening restores the CSS var and un-occludes the workbench.
      fireEvent.click(screen.getByRole("button", { name: "打开右侧栏" }));
      expect(document.documentElement.style.getPropertyValue("--mc-code-chat-pane-width")).toMatch(/px$/);
      expect(sourceProps).toHaveBeenLastCalledWith({ workspaceRoot: "/workspace/demo", visible: true });

      unmount();
      expect(document.documentElement.style.getPropertyValue("--mc-code-chat-pane-width")).toBe("");
    } finally {
      rectSpy.mockRestore();
      toast.remove();
    }
  });
});
