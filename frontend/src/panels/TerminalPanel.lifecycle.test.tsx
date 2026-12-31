/* @vitest-environment jsdom */

import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { BottomDock } from "../shell/BottomDock";
import { SidebarRight } from "../shell/SidebarRight";
import { BoundedTerminalBuffer, formatShellChangeDirectoryCommand, TerminalPanel, type TerminalPanelHandle } from "./TerminalPanel";
import { LanguageProvider } from "../i18n";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { installAppThemeTokens } from "../../tests/support/app-theme-tokens";
import { emptyAppearanceColors, applyAppearanceColors } from "../lib/appearance-colors";
import { defaultThemePreferences, emptyAppearanceThemes } from "../lib/appearance-themes";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  return {
    native: true,
    platform: "darwin",
    clipboardRead: vi.fn(), clipboardWrite: vi.fn(),
    input: null as ((data: string) => void) | null,
    serverSubscribers: new Set<(event: unknown) => void>(),
    output: null as ((event: { sessionId: string; conversationId: string; data: string; startCursor?: number; endCursor?: number }) => void) | null,
    list: vi.fn(), snapshot: vi.fn(), spawn: vi.fn(), restart: vi.fn(), clearPty: vi.fn(),
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(), ackExit: vi.fn(), ackOutput: vi.fn(),
    oscHandlers: new Map<number, (data: string) => boolean | Promise<boolean>>(),
    send: vi.fn(), awaitResult: vi.fn(), clearScreen: vi.fn(), renderOutput: vi.fn(),
    resetScreen: vi.fn(), terminalOptions: {} as { convertEol?: boolean; fontFamily?: string; fontSize?: number; lineHeight?: number; cursorStyle?: string },
    viewport: { viewportY: 0, baseY: 0 },
    selection: undefined as { start: { x: number; y: number }; end: { x: number; y: number } } | undefined,
    selectText: vi.fn(), scrollToLine: vi.fn(), scrollToBottom: vi.fn(),
    fitGrid: null as { cols: number; rows: number } | null,
    fits: [] as Array<{ cols: number; rows: number; sessionId?: string }>,
    instances: [] as Array<{ cols: number; rows: number; input?: (data: string) => void; paste: ReturnType<typeof vi.fn>; clearSelection: ReturnType<typeof vi.fn>; focusCalls: number; selectionText: string; titleChanged?: (title: string) => void; keyHandler?: (event: KeyboardEvent) => boolean; host?: HTMLElement; content: string; disposed: boolean; options: { fontFamily?: string; fontSize?: number; lineHeight?: number; cursorStyle?: string; theme?: Record<string, string> }; buffer: { active: { viewportY: number; baseY: number } }; selection?: { start: { x: number; y: number }; end: { x: number; y: number } } }>,
  };
});

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({
  subscribe: (callback: (event: unknown) => void) => {
    mocks.serverSubscribers.add(callback);
    return () => { mocks.serverSubscribers.delete(callback); };
  },
}) }));
vi.mock("../desktop/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../desktop/runtime")>(),
  isDesktop: () => mocks.native,
  desktop: () => ({ preferences: sidebarWidthHost, platformInfo: { isDesktop: true, platform: mocks.platform, arch: "x64" }, pty: {
    ackOutput: mocks.ackOutput,
    onData: (callback: typeof mocks.output) => { mocks.output = callback; return () => {}; },
    onExit: () => () => {},
  } }),
  ptyList: mocks.list, ptySnapshot: mocks.snapshot, ptySpawn: mocks.spawn,
  ptyRestart: mocks.restart, ptyClear: mocks.clearPty, ptyWrite: mocks.write,
  ptyResize: mocks.resize, ptyKill: mocks.kill, ptyAckExit: mocks.ackExit,
}));
vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: mocks.send,
  sendClientCommandAwaitResult: mocks.awaitResult,
}));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  cols = 80;
  rows = 24;
  content = "";
  disposed = false;
  host?: HTMLElement;
  screen?: HTMLPreElement;
  titleChanged?: (title: string) => void;
  keyHandler?: (event: KeyboardEvent) => boolean;
  input?: (data: string) => void;
  focusCalls = 0;
  selectionText = "";
  paste = vi.fn();
  clearSelection = vi.fn(() => { this.selectionText = ""; this.selection = undefined; });
  options: { convertEol?: boolean; fontFamily?: string; fontSize?: number; lineHeight?: number; cursorStyle?: string; theme?: Record<string, string> };
  buffer = { active: { viewportY: 0, baseY: 0 } };
  selection?: { start: { x: number; y: number }; end: { x: number; y: number } };
  constructor(options: { convertEol?: boolean }) { this.options = { ...options }; mocks.terminalOptions = this.options; mocks.instances.push(this); }
  clear() { this.content = ""; this.screen!.textContent = ""; mocks.clearScreen(); }
  reset() { this.content = ""; this.screen!.textContent = ""; this.buffer.active = { viewportY: 0, baseY: 0 }; this.selection = undefined; this.selectionText = ""; mocks.resetScreen(); }
  write(data: string, onParsed?: () => void) {
    const following = this.buffer.active.viewportY >= this.buffer.active.baseY;
    this.content += data;
    this.screen!.textContent = this.content;
    this.buffer.active.baseY = Math.max(0, this.content.split("\n").length - this.rows);
    if (following) this.buffer.active.viewportY = this.buffer.active.baseY;
    mocks.terminalOptions = this.options;
    mocks.renderOutput(data);
    onParsed?.();
  }
  writeln(data: string) { this.write(`${data}\r\n`); }
  onData(callback: (data: string) => void) { this.input = callback; mocks.input = callback; }
  onTitleChange(callback: (title: string) => void) { this.titleChanged = callback; }
  loadAddon(addon: { activate?: (term: typeof mocks.instances[number]) => void }) { addon.activate?.(this); }
  open(host: HTMLElement) { this.host = host; this.screen = document.createElement("pre"); this.screen.tabIndex = 0; host.appendChild(this.screen); }
  dispose() { this.disposed = true; }
  focus() { this.focusCalls += 1; mocks.terminalOptions = this.options; this.screen?.focus(); }
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { this.keyHandler = handler; }
  getSelectionPosition() { return this.selection; }
  getSelection() { return this.selectionText; }
  hasSelection() { return this.selectionText.length > 0; }
  select(column: number, row: number, length: number) {
    mocks.selectText(column, row, length);
    const endOffset = column + length - 1;
    const end = { x: endOffset % this.cols + 1, y: row + Math.floor(endOffset / this.cols) };
    this.selection = { start: { x: column, y: row }, end };
    const lines = this.content.split(/\r?\n/);
    this.selectionText = Array.from({ length: end.y - row + 1 }, (_, index) => {
      const selectedRow = row + index;
      return (lines[selectedRow] ?? "").padEnd(this.cols, " ").slice(index === 0 ? column : 0, selectedRow === end.y ? end.x : this.cols).trimEnd();
    }).join("\n");
  }
  scrollToLine = mocks.scrollToLine;
  scrollToBottom = mocks.scrollToBottom;
  parser = {
    registerOscHandler: (ident: number, callback: (data: string) => boolean | Promise<boolean>) => {
      mocks.oscHandlers.set(ident, callback);
      return { dispose: () => { mocks.oscHandlers.delete(ident); } };
    },
  };
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {
  term?: typeof mocks.instances[number];
  activate(term: typeof mocks.instances[number]) { this.term = term; }
  fit() {
    if (!mocks.fitGrid || !this.term) return;
    // xterm 6 clears its selection on a vertical grid resize (SelectionService
    // subscribes to bufferService.onResize). Model that real behavior here.
    if (this.term.rows !== mocks.fitGrid.rows) this.term.clearSelection();
    this.term.cols = mocks.fitGrid.cols;
    this.term.rows = mocks.fitGrid.rows;
    mocks.fits.push({ ...mocks.fitGrid, sessionId: this.term.host?.dataset.terminalSession });
  }
} }));

vi.mock("./GitPanel", () => ({ GitPanel: () => <button type="button">Git fixture content</button> }));
vi.mock("./ProblemsWorkspace", () => ({ ProblemsWorkspace: () => <button type="button">Problems fixture content</button> }));

const pending = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

const pty = (owner = "conv-a", id = "term-a", isAlive = true) => ({
  sessionId: id, conversationId: owner, cwd: `C:/${owner}`, shell: "pwsh", isAlive,
  terminalMode: "pty" as const, output: `${owner} output`, outputStartCursor: 0, outputEndCursor: 20,
});

const switchOwner = async (owner: string) => {
  await act(async () => useAppStore.setState({
    conversationId: owner, workingDirectory: `C:/${owner}`,
    terminalSessions: [], terminalSnapshots: {}, activeTerminalSessionId: null,
  }));
};

const terminalFor = async (id: string) => {
  await waitFor(() => expect(mocks.instances.some(instance => instance.host?.dataset.terminalSession === id && instance.keyHandler && instance.input)).toBe(true));
  return mocks.instances.find(instance => instance.host?.dataset.terminalSession === id)!;
};

const terminalKey = (terminal: typeof mocks.instances[number], init: KeyboardEventInit, type = "keydown") => {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  const stopPropagation = vi.spyOn(event, "stopPropagation");
  let result: boolean | undefined;
  act(() => { result = terminal.keyHandler!(event); });
  return { event, result, stopPropagation };
};

const flushFitFrames = async () => {
  await act(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
};

const installFitGeometry = () => {
  const box = { width: 960, height: 400 };
  const observers = new Set<() => void>();
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => box.width);
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => box.height);
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: () => void) {}
    observe() { observers.add(this.callback); }
    disconnect() { observers.delete(this.callback); }
  });
  mocks.fitGrid = { cols: 80, rows: 24 };
  return {
    box,
    resize: () => act(() => { for (const callback of observers) callback(); }),
    restore: () => { width.mockRestore(); height.mockRestore(); mocks.fitGrid = null; },
  };
};

describe("terminal lifecycle", () => {
  let removeThemeTokens: () => void;
  let clipboardDescriptor: PropertyDescriptor | undefined;
  beforeEach(() => {
    localStorage.removeItem("minicode:right-panel-tabs:v1");
    removeThemeTokens = installAppThemeTokens();
    vi.resetAllMocks();
    mocks.native = true;
    mocks.platform = "darwin";
    clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { readText: mocks.clipboardRead, writeText: mocks.clipboardWrite },
    });
    mocks.clipboardRead.mockResolvedValue("");
    mocks.clipboardWrite.mockResolvedValue(undefined);
    mocks.input = null;
    mocks.serverSubscribers.clear();
    mocks.output = null;
    mocks.terminalOptions = {};
    mocks.instances = [];
    mocks.fitGrid = null;
    mocks.fits = [];
    mocks.list.mockResolvedValue([]);
    mocks.snapshot.mockImplementation(async (id: string, owner: string) => pty(owner, id));
    mocks.spawn.mockImplementation(async (_cwd: string, owner: string) => pty(owner, `${owner}-new`));
    mocks.write.mockResolvedValue(true);
    mocks.ackOutput.mockReset().mockResolvedValue({ ok: true });
    mocks.oscHandlers.clear();
    mocks.resize.mockResolvedValue(undefined);
    mocks.send.mockReturnValue(true);
    mocks.awaitResult.mockImplementation(async ({ type }: { type: string }) => ({
      command: type, level: type === "terminal.create" ? "error" : "success",
      message: type === "terminal.create" ? "Interactive shell unavailable" : "OK", data: {},
    }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    useAppStore.setState({
      conversationId: "conv-a", workingDirectory: "C:/conv-a", terminalSessions: [],
      isConnected: true,
      activeTerminalSessionId: null, terminalSnapshots: {}, conversationWorkbenchStates: {},
      terminatingTerminalSessions: {}, terminalRemovalFeedbackByConversation: {},
      previewServers: [], resolvedTheme: "dark", conversations: [],
      appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes(),
      codeTextScale: 1, codeFontBase: 12,
    });
  });

  afterEach(() => {
    cleanup();
    render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
    cleanup();
    document.documentElement.lang = "";
    if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    else Reflect.deleteProperty(navigator, "clipboard");
    removeThemeTokens();
    vi.unstubAllGlobals();
    document.documentElement.style.removeProperty("--font-mono");
  });

  it("waits for backend session recovery before requesting the terminal list", async () => {
    mocks.native = false;
    useAppStore.setState({ isConnected: false });
    render(<TerminalPanel visible={false} />);
    await waitFor(() => expect(mocks.instances.length).toBeGreaterThan(0));
    expect(mocks.awaitResult).not.toHaveBeenCalled();
    await act(async () => useAppStore.setState({ isConnected: true }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));
    expect(mocks.awaitResult.mock.calls[0][0]).toMatchObject({ type: "terminal.list", conversation_id: "conv-a" });
  });

  it("refreshes the same terminal owner after reconnection without changing the cached selection", async () => {
    mocks.native = false;
    useAppStore.setState({
      terminalSessions: [{ id: "term-a", conversationId: "conv-a", cwd: "C:/conv-a", status: "running" }],
      activeTerminalSessionId: "term-a",
    });
    render(<TerminalPanel visible={false} />);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(1));
    await act(async () => useAppStore.setState({ isConnected: false }));
    expect(mocks.awaitResult).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-a");
    await act(async () => useAppStore.setState({ isConnected: true }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledTimes(2));
    expect(mocks.awaitResult.mock.calls[1][0]).toMatchObject({ type: "terminal.list", conversation_id: "conv-a" });
    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-a");
  });

  it.each([true, false])("keeps an unowned workspace on the backend terminal transport after recovery (desktop=%s)", async (native) => {
    mocks.native = native;
    useAppStore.setState({ conversationId: null, workingDirectory: "/workspace/no-chat", isConnected: false, draft: "keep no-chat draft" });
    mocks.awaitResult.mockImplementation(async ({ type }: { type: string }) => ({ command: type, level: "success", data: {} }));
    const handle = createRef<TerminalPanelHandle>();
    render(<TerminalPanel ref={handle} visible={false} />);
    await waitFor(() => expect(mocks.instances.length).toBeGreaterThan(0));
    expect(mocks.awaitResult).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();

    await act(async () => useAppStore.setState({ isConnected: true }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith({
      type: "terminal.list", conversation_id: "", workspace_root: "/workspace/no-chat",
    }, "terminal.list"));
    await act(async () => handle.current!.create());
    expect(mocks.awaitResult).toHaveBeenCalledWith({
      type: "terminal.create", cwd: "/workspace/no-chat", shell: "system",
      conversation_id: "", workspace_root: "/workspace/no-chat",
    }, "terminal.create");
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, draft: "keep no-chat draft" });
  });

  it("hydrates and operates a workspace terminal through the existing backend lifecycle on desktop", async () => {
    const geometry = installFitGeometry();
    const root = "/workspace/no-chat";
    useAppStore.setState({ conversationId: null, workingDirectory: root, draft: "keep workspace terminal draft" });
    mocks.awaitResult.mockImplementation(async ({ type }: { type: string }) => ({
      command: type, level: "success", data: type === "terminal.clear" ? { output_cursor: 8 } : {},
    }));
    const emit = (event: unknown) => act(() => { for (const callback of mocks.serverSubscribers) callback(event); });
    const handle = createRef<TerminalPanelHandle>();
    const view = render(<LanguageProvider locale="en-US"><TerminalPanel ref={handle} /></LanguageProvider>);
    try {
      await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.create", conversation_id: "", workspace_root: root }), "terminal.create"));
      const created = { type: "terminal.created", session_id: "workspace-term", conversation_id: "", workspace_root: root, cwd: root, shell: "zsh", terminal_mode: "pty" };
      emit({ ...created, workspace_root: "/workspace/other" });
      emit({ ...created, workspace_root: undefined });
      emit({ ...created, conversation_id: "stale-chat" });
      expect(useAppStore.getState().terminalSessions).toEqual([]);
      emit(created);
      const terminal = await terminalFor("workspace-term");
      emit({ type: "terminal.list", conversation_id: "", workspace_root: root, sessions: [{ session_id: "workspace-term", conversation_id: "", cwd: root, shell: "zsh", is_alive: true, terminal_mode: "pty" }] });
      expect(mocks.send).toHaveBeenCalledWith({ type: "terminal.snapshot.request", session_id: "workspace-term", conversation_id: "", workspace_root: root });
      emit({ type: "terminal.snapshot", session_id: "workspace-term", conversation_id: "", workspace_root: root, cwd: root, shell: "zsh", is_alive: true, terminal_mode: "pty", output: "RESTORE\n", output_start_cursor: 0, output_end_cursor: 8 });
      await waitFor(() => expect(terminal.content).toContain("RESTORE"));
      act(() => terminal.input!("printf current\r"));
      expect(mocks.send).toHaveBeenCalledWith({ type: "terminal.input", session_id: "workspace-term", conversation_id: "", workspace_root: root, data: "printf current\r" });
      mocks.fitGrid = { cols: 100, rows: 30 };
      geometry.resize();
      await flushFitFrames();
      expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.resize", session_id: "workspace-term", conversation_id: "", workspace_root: root, cols: 100, rows: 30 }));
      await act(async () => handle.current!.clear());
      expect(mocks.awaitResult).toHaveBeenCalledWith({ type: "terminal.clear", session_id: "workspace-term", conversation_id: "", workspace_root: root }, "terminal.clear");
      emit({ type: "terminal.output", session_id: "workspace-term", conversation_id: "", workspace_root: root, data: "AFTER", start_cursor: 8, end_cursor: 13 });
      await waitFor(() => expect(terminal.content).toBe("AFTER"));
      emit({ type: "terminal.exit", session_id: "workspace-term", conversation_id: "", workspace_root: root, exit_code: 7 });
      await waitFor(() => expect(useAppStore.getState().terminalSessions[0]).toMatchObject({ status: "exited", exitCode: 7 }));
      fireEvent.click(await screen.findByRole("button", { name: "Restart terminal" }));
      await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith({ type: "terminal.restart", session_id: "workspace-term", conversation_id: "", workspace_root: root }, "terminal.restart"));
      emit({ type: "terminal.killed", session_id: "workspace-term", conversation_id: "", workspace_root: root });
      emit({ ...created, session_id: "workspace-replacement" });
      await terminalFor("workspace-replacement");
      await act(async () => { expect(await handle.current!.close("workspace-replacement")).toBe(true); });
      expect(mocks.awaitResult).toHaveBeenCalledWith({ type: "terminal.kill", session_id: "workspace-replacement", conversation_id: "", workspace_root: root }, "terminal.kill");
      emit({ type: "terminal.killed", session_id: "workspace-replacement", conversation_id: "", workspace_root: root });
      expect(useAppStore.getState().terminalSessions).toEqual([]);
      expect(useAppStore.getState().draft).toBe("keep workspace terminal draft");
      for (const nativeCall of [mocks.list, mocks.spawn, mocks.snapshot, mocks.write, mocks.resize, mocks.clearPty, mocks.restart, mocks.kill]) expect(nativeCall).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      geometry.restore();
    }
  });

  it("rejects a late list and foreign snapshots after switching between empty-owner workspaces", async () => {
    const oldList = pending<{ command: string; level: string; message?: string; data: Record<string, unknown> }>();
    useAppStore.setState({ conversationId: null, workingDirectory: "/workspace/a", draft: "keep B draft" });
    mocks.awaitResult.mockImplementation(({ type, workspace_root }: { type: string; workspace_root: string }) => type === "terminal.list" && workspace_root === "/workspace/a"
      ? oldList.promise : Promise.resolve({ command: type, level: "success", data: {} }));
    const emit = (event: unknown) => act(() => { for (const callback of mocks.serverSubscribers) callback(event); });
    render(<LanguageProvider locale="en-US"><TerminalPanel visible={false} /></LanguageProvider>);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.list", workspace_root: "/workspace/a" }), "terminal.list"));
    await act(async () => useAppStore.setState({
      workingDirectory: "/workspace/b", activeTerminalSessionId: "term-b",
      terminalSessions: [
        { id: "term-a", conversationId: "", workspaceRoot: "/workspace/a", cwd: "/workspace/a", shell: "zsh", status: "running" },
        { id: "term-b", conversationId: "", workspaceRoot: "/workspace/b", cwd: "/workspace/b", shell: "zsh", status: "running" },
      ],
      terminalSnapshots: {
        "term-a": { id: "term-a", conversationId: "", workspaceRoot: "/workspace/a", cwd: "/workspace/a", shell: "zsh", output: "FOREIGN-A", capturedAt: 1 },
        "term-b": { id: "term-b", conversationId: "", workspaceRoot: "/workspace/b", cwd: "/workspace/b", shell: "zsh", output: "CURRENT-B", capturedAt: 2 },
      },
    }));
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.list", workspace_root: "/workspace/b" }), "terminal.list"));
    const terminal = await terminalFor("term-b");
    await waitFor(() => expect(terminal.content).toContain("CURRENT-B"));
    expect(mocks.instances.some(item => item.content.includes("FOREIGN-A"))).toBe(false);
    emit({ type: "terminal.list", conversation_id: "", workspace_root: "/workspace/a", sessions: [] });
    emit({ type: "terminal.snapshot", conversation_id: "", workspace_root: "/workspace/a", session_id: "term-b", output: "WRONG ROOT" });
    await act(async () => oldList.resolve({ command: "terminal.list", level: "error", message: "old A refresh failure", data: {} }));
    expect(screen.queryByText(/old A refresh failure/)).toBeNull();
    expect(terminal.content).not.toContain("WRONG ROOT");
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, workingDirectory: "/workspace/b", activeTerminalSessionId: "term-b", draft: "keep B draft" });
  });

  it("does not project an old empty-owner startup result into the next workspace", async () => {
    const oldCreate = pending<{ command: string; level: string; message?: string; data: Record<string, unknown> }>();
    useAppStore.setState({ conversationId: null, workingDirectory: "/workspace/a", draft: "keep new workspace draft" });
    mocks.awaitResult.mockImplementation(({ type }: { type: string }) => type === "terminal.create"
      ? oldCreate.promise : Promise.resolve({ command: type, level: "success", data: {} }));
    const handle = createRef<TerminalPanelHandle>();
    render(<LanguageProvider locale="en-US"><TerminalPanel ref={handle} visible={false} /></LanguageProvider>);
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.list" }), "terminal.list"));
    let creating!: Promise<void>;
    act(() => { creating = handle.current!.create(); });
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.create", conversation_id: "", workspace_root: "/workspace/a" }), "terminal.create"));
    await act(async () => useAppStore.setState({ workingDirectory: "/workspace/b" }));
    await act(async () => {
      oldCreate.resolve({ command: "terminal.create", level: "error", message: "old A startup failure", data: {} });
      await creating;
    });
    expect(screen.queryByText(/old A startup failure/)).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, workingDirectory: "/workspace/b", draft: "keep new workspace draft" });
  });

  it("FE-TERMINAL-TAB-ACTIVATE-MISSES-PTY-RESIZE: fits and synchronizes each cached session when it becomes active", async () => {
    const geometry = installFitGeometry();
    mocks.list.mockResolvedValue([pty("conv-a", "term-a"), pty("conv-a", "term-b")]);
    useAppStore.setState({ activeTerminalSessionId: "term-a", draft: "keep A/B resize draft" });
    const view = render(<TerminalPanel />);
    try {
      const first = await terminalFor("term-a");
      await flushFitFrames();
      expect(mocks.resize).toHaveBeenCalledWith("term-a", 80, 24, "conv-a");
      fireEvent.click(document.getElementById("terminal-tab-term-b")!);
      const second = await terminalFor("term-b");
      await flushFitFrames();
      expect([first.cols, first.rows, second.cols, second.rows]).toEqual([80, 24, 80, 24]);
      const output = first.content;
      first.selection = { start: { x: 1, y: 0 }, end: { x: 5, y: 0 } };
      first.selectionText = first.content.slice(1, 5);
      mocks.resize.mockClear();
      mocks.fitGrid = { cols: 100, rows: 36 };
      geometry.resize();
      await flushFitFrames();
      expect([second.cols, second.rows]).toEqual([100, 36]);
      expect(mocks.resize.mock.calls).toEqual([["term-b", 100, 36, "conv-a"]]);
      mocks.resize.mockClear();
      fireEvent.click(document.getElementById("terminal-tab-term-a")!);
      await flushFitFrames();
      expect([first.cols, first.rows]).toEqual([100, 36]);
      expect(mocks.resize.mock.calls).toEqual([["term-a", 100, 36, "conv-a"]]);
      geometry.resize();
      await flushFitFrames();
      expect(mocks.resize.mock.calls).toEqual([["term-a", 100, 36, "conv-a"]]);
      expect(mocks.instances).toHaveLength(2);
      expect(first.content).toBe(output);
      expect(first.selectionText).toBe(output.slice(1, 5));
      expect(first.selection).toEqual({ start: { x: 1, y: 0 }, end: { x: 5, y: 0 } });
      expect(mocks.instances.every(instance => !instance.disposed)).toBe(true);
      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("keep A/B resize draft");
    } finally { view.unmount(); geometry.restore(); }
  });

  it("FE-TERMINAL-TAB-ACTIVATE-MISSES-PTY-RESIZE: defers hidden fits and synchronizes show, font and code zoom changes once per grid", async () => {
    const geometry = installFitGeometry();
    mocks.list.mockResolvedValue([pty()]);
    const view = render(<TerminalPanel />);
    try {
      const term = await terminalFor("term-a");
      await flushFitFrames();
      const output = term.content;
      term.selection = { start: { x: 0, y: 0 }, end: { x: 6, y: 0 } };
      term.selectionText = output.slice(0, 6);
      mocks.resize.mockClear(); mocks.fits = [];
      view.rerender(<TerminalPanel visible={false} />);
      mocks.fitGrid = { cols: 100, rows: 40 };
      geometry.resize(); await flushFitFrames();
      expect(mocks.fits).toEqual([]);
      expect(mocks.resize).not.toHaveBeenCalled();
      expect([term.cols, term.rows]).toEqual([80, 24]);
      view.rerender(<TerminalPanel visible />);
      await flushFitFrames();
      expect([term.cols, term.rows]).toEqual([100, 40]);
      expect(mocks.resize.mock.calls).toEqual([["term-a", 100, 40, "conv-a"]]);
      geometry.resize(); await flushFitFrames();
      expect(mocks.resize).toHaveBeenCalledTimes(1);
      mocks.resize.mockClear(); mocks.fitGrid = { cols: 72, rows: 32 };
      act(() => useAppStore.getState().setCodeTextScale(1.25));
      await flushFitFrames();
      expect(mocks.resize.mock.calls).toEqual([["term-a", 72, 32, "conv-a"]]);
      mocks.resize.mockClear(); mocks.fitGrid = { cols: 70, rows: 31 };
      await act(async () => useAppStore.getState().importAppearanceTheme("dark", {
        codeThemeId: "github", theme: { ...defaultThemePreferences("dark"), accent: "#2468ac", surface: "#101010", ink: "#d0d0d0", fonts: { ui: null, content: null, code: "Fixture Resize Mono" } },
      }));
      await flushFitFrames();
      expect(mocks.resize.mock.calls).toEqual([["term-a", 70, 31, "conv-a"]]);
      expect(term.options.fontFamily).toContain("Fixture Resize Mono");
      expect(term.content).toBe(output); expect(term.selectionText).toBe(output.slice(0, 6));
      expect(mocks.instances).toHaveLength(1); expect(term.disposed).toBe(false);
    } finally {
      view.unmount(); geometry.restore();
      useAppStore.setState({ appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() });
      applyAppearanceColors("dark", emptyAppearanceColors());
      localStorage.clear();
    }
  });

  it("FE-TERMINAL-TAB-ACTIVATE-MISSES-PTY-RESIZE: keeps zero-size and terminating sessions untouched", async () => {
    const geometry = installFitGeometry();
    mocks.list.mockResolvedValue([pty()]);
    const view = render(<TerminalPanel />);
    try {
      const term = await terminalFor("term-a"); await flushFitFrames();
      mocks.resize.mockClear(); mocks.fits = []; mocks.fitGrid = { cols: 1, rows: 1 };
      geometry.box.height = 0; geometry.resize(); await flushFitFrames();
      expect(mocks.fits).toEqual([]); expect(mocks.resize).not.toHaveBeenCalled();
      geometry.box.height = 400;
      act(() => useAppStore.setState({ terminatingTerminalSessions: { "term-a": { conversationId: "conv-a" } } }));
      geometry.resize(); await flushFitFrames();
      expect(mocks.fits).toEqual([]); expect(mocks.resize).not.toHaveBeenCalled();
      expect([term.cols, term.rows]).toEqual([80, 24]); expect(mocks.spawn).not.toHaveBeenCalled();
    } finally { view.unmount(); geometry.restore(); }
  });

  it("FE-TERMINAL-TAB-ACTIVATE-MISSES-PTY-RESIZE: ignores stale resize rejection and retries a current rejected grid", async () => {
    const geometry = installFitGeometry();
    mocks.list.mockResolvedValue([pty()]);
    const view = render(<TerminalPanel />);
    try {
      await terminalFor("term-a"); await flushFitFrames(); mocks.resize.mockClear();
      const old = pending<void>(), current = pending<void>();
      mocks.resize.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise).mockResolvedValue(undefined);
      mocks.fitGrid = { cols: 90, rows: 30 }; geometry.resize();
      mocks.fitGrid = { cols: 100, rows: 36 }; geometry.resize();
      await act(async () => old.reject(new Error("obsolete grid rejection")));
      expect(screen.queryByText(/obsolete grid rejection/)).toBeNull();
      geometry.resize(); await flushFitFrames();
      expect(mocks.resize.mock.calls).toEqual([["term-a", 90, 30, "conv-a"], ["term-a", 100, 36, "conv-a"]]);
      await act(async () => current.reject(new Error("current grid rejection")));
      expect(await screen.findByText(/current grid rejection/)).toBeTruthy();
      geometry.resize(); await flushFitFrames();
      expect(mocks.resize.mock.calls).toEqual([["term-a", 90, 30, "conv-a"], ["term-a", 100, 36, "conv-a"], ["term-a", 100, 36, "conv-a"]]);
    } finally { view.unmount(); geometry.restore(); }
  });

  it("FE-TERMINAL-TAB-ACTIVATE-MISSES-PTY-RESIZE: keeps an old owner's rejected request out of the active owner", async () => {
    const geometry = installFitGeometry();
    mocks.list.mockImplementation(async (owner: string) => [pty(owner, owner === "conv-a" ? "term-a" : "term-b")]);
    const view = render(<TerminalPanel />);
    try {
      await terminalFor("term-a"); await flushFitFrames(); mocks.resize.mockClear();
      const old = pending<void>();
      mocks.resize.mockReturnValueOnce(old.promise).mockResolvedValue(undefined);
      mocks.fitGrid = { cols: 100, rows: 36 }; geometry.resize();
      await switchOwner("conv-b");
      const current = await terminalFor("term-b"); await flushFitFrames();
      expect(mocks.resize.mock.calls).toEqual([["term-a", 100, 36, "conv-a"], ["term-b", 100, 36, "conv-b"]]);
      await act(async () => old.reject(new Error("old owner resize rejection")));
      expect(screen.queryByText(/old owner resize rejection/)).toBeNull();
      geometry.resize(); await flushFitFrames();
      expect(mocks.resize).toHaveBeenCalledTimes(2);
      expect(current.disposed).toBe(false);
      expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-b", activeTerminalSessionId: "term-b" });
    } finally { view.unmount(); geometry.restore(); }
  });

  it.each((["problems", "output", "debug"] as const).flatMap(panel => [false, true].flatMap(hasEditor => [false, true].map(rightOpen => ({ panel, hasEditor, rightOpen })))))
    ("FE-BOTTOMDOCK-TAB-SHORTCUT-ESCAPES-FOCUS: routes $panel with editor=$hasEditor right=$rightOpen through the focused dock", async ({ panel, hasEditor, rightOpen }) => {
      const closeEditor = vi.fn(), closeWindow = vi.fn();
      const priorRuntime = window.__MINICODE_RUNTIME__;
      window.__MINICODE_RUNTIME__ = { desktop: { windowControls: { close: closeWindow } } } as never;
      window.addEventListener("editor:close-tab", closeEditor);
      mocks.list.mockResolvedValue([pty("conv-a", "term-a"), pty("conv-a", "term-b")]);
      const editorTabs = hasEditor ? ["first", "second"].map(name => ({ id: name, path: `C:/conv-a/${name}.ts`, content: `${name} unsaved`, original: `${name} disk`, loading: false })) : [];
      useAppStore.setState({
        appMode: "code", defaultTerminalLocation: "bottom", activeBottomTab: "terminal", dockCollapsed: false, showBottomPanel: true,
        rightPanelOpen: rightOpen, rightPanelExpanded: false, rightStackTab: "tasks", rightStackTabLocked: true,
        settingsOpen: false, skillsMarketplaceOpen: false, projectsOpen: false,
        panelSlots: [{ id: "chat", kind: "chat" }, { id: "editor", kind: "editor", focused: true }],
        editorTabs, activeTabPath: editorTabs[0]?.path ?? null, activeEditorPath: editorTabs[0]?.path ?? null,
        draft: "keep focused bottom draft", rightPanelWidth: 360,
      });
      const view = render(<><SidebarRight visible={rightOpen} /><BottomDock /></>);
      try {
        await terminalFor("term-a");
        const firstTerminal = await screen.findByRole("tab", { name: "conv-a 1", exact: true });
        const lastTerminal = await screen.findByRole("tab", { name: "conv-a 2", exact: true });
        firstTerminal.focus(); fireEvent(window, new Event("next-tab"));
        expect(document.activeElement).toBe(lastTerminal);
        await terminalFor("term-b"); await flushFitFrames();
        lastTerminal.focus(); fireEvent(window, new Event("next-tab"));
        const ports = document.getElementById("bottom-dock-tab-ports");
        const boundary = ports ?? document.getElementById("bottom-dock-tab-problems")!;
        expect(document.activeElement).toBe(boundary);
        if (ports) {
          expect(ports.getAttribute("aria-selected")).toBe("true");
          fireEvent(window, new Event("next-tab"));
          expect(document.activeElement?.id).toBe("bottom-dock-tab-problems");
        }
        expect(useAppStore.getState().activeBottomTab).toBe("problems");
        const start = document.getElementById(`bottom-dock-tab-${panel}`)!;
        fireEvent.click(start); start.focus();
        const nextId = { problems: "bottom-dock-tab-output", output: "bottom-dock-tab-debug", debug: "bottom-dock-tab-terminal" }[panel]!;
        fireEvent(window, new Event("next-tab"));
        expect(document.activeElement?.id).toBe(nextId);
        fireEvent(window, new Event("previous-tab"));
        expect(document.activeElement).toBe(start);
        fireEvent(window, new CustomEvent("close-tab", { detail: { source: "keyboard" } }));
        expect(useAppStore.getState().dockCollapsed).toBe(true);
        expect(useAppStore.getState()).toMatchObject({ activeTabPath: editorTabs[0]?.path ?? null, draft: "keep focused bottom draft", rightPanelOpen: rightOpen, rightPanelWidth: 360 });
        expect(useAppStore.getState().editorTabs).toEqual(editorTabs);
        expect(useAppStore.getState().terminalSessions.map(session => session.id)).toEqual(["term-a", "term-b"]);
        expect(closeEditor).not.toHaveBeenCalled(); expect(closeWindow).not.toHaveBeenCalled(); expect(mocks.kill).not.toHaveBeenCalled();
      } finally {
        view.unmount(); window.removeEventListener("editor:close-tab", closeEditor); window.__MINICODE_RUNTIME__ = priorRuntime;
      }
    });

  it("uses the terminal default independently of editor and code CSS overrides", async () => {
    document.documentElement.style.setProperty("--font-mono", '"Unrelated Code Font"');
    document.documentElement.style.setProperty("--editor-font-family", '"Unrelated Editor Font"');
    try {
      render(<TerminalPanel />);
      await waitFor(() => expect(mocks.terminalOptions.fontFamily).toBe("monospace"));
    } finally {
      document.documentElement.style.removeProperty("--editor-font-family");
    }
  });

  it("applies the saved font and palette to every existing terminal without replacing its output or selection", async () => {
    localStorage.clear();
    mocks.list.mockResolvedValue([pty("conv-a", "term-a"), pty("conv-a", "term-b")]);
    const view = render(<TerminalPanel />);
    try {
      await screen.findByRole("tab", { name: "conv-a 1" });
      act(() => useAppStore.getState().setActiveTerminalSession("term-b"));
      await waitFor(() => expect(mocks.instances).toHaveLength(2));
      expect(mocks.instances.map(instance => instance.options.fontSize)).toEqual([12, 12]);
      for (const instance of mocks.instances) {
        expect(instance.options.theme).toMatchObject({ background: "#181818ff", foreground: "#dfdfdfff", cursor: "#dfdfdfff" });
      }
      const first = mocks.instances[0];
      const output = first.content;
      first.selection = { start: { x: 1, y: 0 }, end: { x: 5, y: 0 } };
      await act(async () => useAppStore.getState().importAppearanceTheme("dark", {
        codeThemeId: "github", theme: { ...defaultThemePreferences("dark"), accent: "#2468ac", surface: "#101010", ink: "#d0d0d0",
          fonts: { ui: null, content: null, code: "Fixture Mono", codeFace: { family: "Fixture Mono", fullName: "Fixture Mono Medium Oblique", postscriptName: "FixtureMono-MediumOblique" } } },
      }));
      for (const instance of mocks.instances) {
        expect(instance.options.fontFamily).toContain('"Fixture Mono"');
        expect(instance.options.fontFamily).toContain('"MiniCode selected FixtureMono-MediumOblique"');
        expect(instance.options.theme).toMatchObject({ background: "#101010ff", foreground: "#d0d0d0ff", cursor: "#d0d0d0ff" });
        expect(instance.disposed).toBe(false);
      }
      expect(first.content).toBe(output);
      expect(first.selection).toEqual({ start: { x: 1, y: 0 }, end: { x: 5, y: 0 } });
      act(() => useAppStore.getState().setCodeTextScale(1.25));
      expect(mocks.instances.map(instance => instance.options.fontSize)).toEqual([15, 15]);
      act(() => useAppStore.setState({ codeFontBase: 14 }));
      expect(mocks.instances.map(instance => instance.options.fontSize)).toEqual([17.5, 17.5]);
      expect(mocks.instances.every(instance => instance.options.lineHeight === 1.2 && instance.options.cursorStyle === "bar")).toBe(true);
      expect(first.content).toBe(output);
      expect(first.selection).toEqual({ start: { x: 1, y: 0 }, end: { x: 5, y: 0 } });
      await act(async () => useAppStore.getState().importAppearanceTheme("dark", {
        codeThemeId: "codex", theme: { ...defaultThemePreferences("dark"), accent: "#339cff", surface: "#181818", ink: "#ffffff",
          fonts: { ui: null, code: null } },
      }));
      expect(mocks.instances).toHaveLength(2);
      for (const instance of mocks.instances) {
        expect(instance.options.fontFamily).toBe("monospace");
        expect(instance.options.theme).toMatchObject({ foreground: "#dfdfdfff", cursor: "#dfdfdfff" });
        expect(instance.disposed).toBe(false);
      }
      expect(first.content).toBe(output);
      expect(first.selection).toEqual({ start: { x: 1, y: 0 }, end: { x: 5, y: 0 } });
    } finally {
      view.unmount();
      useAppStore.setState({ appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() });
      applyAppearanceColors("dark", emptyAppearanceColors());
      localStorage.clear();
    }
  });

  it("preserves previously read long output and each real session surface instead of rebuilding from the 80k cache", async () => {
    mocks.list.mockResolvedValue([pty("conv-a", "term-a"), pty("conv-a", "term-b")]);
    const terminalRef = createRef<TerminalPanelHandle>();
    render(<TerminalPanel ref={terminalRef} />);
    await screen.findByRole("tab", { name: "conv-a 1" });
    await waitFor(() => expect(mocks.instances.some((instance) => instance.host?.dataset.terminalSession === "term-a")).toBe(true));
    const first = mocks.instances.find((instance) => instance.host?.dataset.terminalSession === "term-a")!;
    const firstHost = first.host;
    const longOutput = Array.from({ length: 2000 }, (_, index) => `LOG_${String(index).padStart(4, "0")} ${"x".repeat(64)}\r\n`).join("");
    expect(longOutput.length).toBeGreaterThan(80_000);
    act(() => mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: longOutput, startCursor: 20, endCursor: 20 + longOutput.length }));
    first.buffer.active.viewportY = 80;
    first.selection = { start: { x: 0, y: 101 }, end: { x: 8, y: 101 } };
    const selectedLog = first.content.split("\n")[101];
    const resetCount = mocks.resetScreen.mock.calls.length;
    act(() => useAppStore.getState().setActiveTerminalSession("term-b"));
    await waitFor(() => expect(mocks.instances.some((instance) => instance.host?.dataset.terminalSession === "term-b" && !instance.host.hidden)).toBe(true));
    const second = mocks.instances.find((instance) => instance.host?.dataset.terminalSession === "term-b")!;
    second.buffer.active.viewportY = 0;
    second.selection = { start: { x: 2, y: 0 }, end: { x: 5, y: 0 } };
    expect(firstHost!.hidden).toBe(true);
    act(() => mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: "BACKGROUND\r\n", startCursor: 20 + longOutput.length, endCursor: 20 + longOutput.length + 12 }));
    act(() => useAppStore.getState().setActiveTerminalSession("term-a"));
    await waitFor(() => expect(first.host!.hidden).toBe(false));
    expect(first.host).toBe(firstHost);
    expect(first.host!.hidden).toBe(false);
    expect(first.content).toContain("LOG_0000");
    expect(first.content).toContain("BACKGROUND");
    expect(first.content.split("\n")[101]).toBe(selectedLog);
    expect(first.buffer.active.viewportY).toBe(80);
    expect(first.selection).toEqual({ start: { x: 0, y: 101 }, end: { x: 8, y: 101 } });
    const endCursor = 20 + longOutput.length + 12;
    mocks.snapshot.mockImplementation(async (id: string, owner: string) => id === "term-a" ? { ...pty(owner, id), output: first.content.slice(-80_000), outputStartCursor: endCursor - 80_000, outputEndCursor: endCursor } : pty(owner, id));
    await act(async () => terminalRef.current!.refresh());
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    expect(first.content).toContain("LOG_0000");
    expect(first.buffer.active.viewportY).toBe(80);
    expect(mocks.resetScreen).toHaveBeenCalledTimes(resetCount);
    act(() => useAppStore.getState().setActiveTerminalSession("term-b"));
    await waitFor(() => expect(second.host!.hidden).toBe(false));
    expect(second.selection).toEqual({ start: { x: 2, y: 0 }, end: { x: 5, y: 0 } });
  });

  it("releases a removed terminal surface and disposes all remaining instances at panel teardown", async () => {
    mocks.list.mockResolvedValue([pty("conv-a", "term-a"), pty("conv-a", "term-b")]);
    const { unmount } = render(<TerminalPanel />);
    await screen.findByRole("tab", { name: "conv-a 1" });
    await waitFor(() => expect(mocks.instances.some((instance) => instance.host?.dataset.terminalSession === "term-a")).toBe(true));
    const first = mocks.instances.find((instance) => instance.host?.dataset.terminalSession === "term-a")!;
    act(() => useAppStore.getState().setActiveTerminalSession("term-b"));
    act(() => useAppStore.getState().removeTerminalSession("term-a"));
    expect(first.disposed).toBe(true);
    expect(document.body.contains(first.host!)).toBe(false);
    unmount();
    expect(mocks.instances.every((instance) => instance.disposed)).toBe(true);
  });

  it("does not automatically start or focus a hidden terminal in a newly selected conversation", async () => {
    render(<TerminalPanel visible={false} />);
    await waitFor(() => expect(mocks.input).toBeTypeOf("function"));
    await switchOwner("conv-b");
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("conv-b"));
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([true, false])("does not start a terminal or promise a command runner without a workspace (desktop=%s)", async (native) => {
    mocks.native = native;
    useAppStore.setState({ workingDirectory: null });
    render(<TerminalPanel />);
    await waitFor(() => expect(mocks.input).toBeTypeOf("function"));

    fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
    await screen.findByText("请先打开工作区，再启动终端或运行命令。");
    expect(screen.getAllByText("请先打开工作区，再启动终端或运行命令。")).toHaveLength(1);
    expect(screen.getByRole("status").textContent).toBe("请先打开工作区，再启动终端或运行命令。");
    act(() => mocks.input!("echo unexpected\r"));

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.awaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.create" }), expect.anything());
    expect(mocks.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.exec" }));
    expect(mocks.renderOutput.mock.calls.some(([output]) => String(output).includes("已就绪"))).toBe(false);
    expect(mocks.renderOutput).not.toHaveBeenCalledWith("$ ");
  });

  it("starts after a workspace is mounted into the same conversation", async () => {
    useAppStore.setState({ workingDirectory: null });
    render(<TerminalPanel />);
    await screen.findByText("请先打开工作区，再启动终端或运行命令。");

    await act(async () => useAppStore.setState({ workingDirectory: "C:/mounted" }));

    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledWith("C:/mounted", "conv-a"));
  });

  it("rejects command-runner input immediately when its workspace is cleared and discards the old draft", async () => {
    mocks.native = false;
    render(<TerminalPanel />);
    await screen.findByText("Interactive shell unavailable");
    act(() => mocks.input!("echo old-draft"));

    act(() => {
      useAppStore.setState({ workingDirectory: null });
      mocks.input!("\r");
    });
    expect(mocks.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.exec" }));
    await act(async () => useAppStore.setState({ workingDirectory: "C:/mounted" }));
    await screen.findByText("Interactive shell unavailable");
    act(() => mocks.input!("echo current\r"));

    expect(mocks.send).toHaveBeenLastCalledWith({
      type: "terminal.exec", command: "echo current", cwd: "C:/mounted",
      conversation_id: "conv-a", workspace_root: "C:/mounted",
    });
  });

  it("does not enable a late command runner after the workspace was cleared", async () => {
    const oldSpawn = pending<ReturnType<typeof pty> | null>();
    mocks.spawn.mockReturnValueOnce(oldSpawn.promise);
    render(<TerminalPanel />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    await act(async () => useAppStore.setState({ workingDirectory: null }));

    await act(async () => oldSpawn.resolve(null));
    act(() => mocks.input!("echo unexpected\r"));

    expect(screen.queryByText(/命令运行器已就绪/)).toBeNull();
    expect(mocks.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.exec" }));
  });

  it("retains separate source surfaces and selects newline handling for each active transport", async () => {
    mocks.native = false;
    const pipe = {
      id: "term-pipe", conversationId: "conv-a", cwd: "C:/conv-a", shell: "bash",
      terminalMode: "pipe" as const,
    };
    const native = { ...pipe, id: "term-pty", shell: "pwsh", terminalMode: "pty" as const };
    const pipeOutput = "first\nsecond\n";
    const nativeOutput = "native\r\noutput\r\n";
    const rendered: { output: string; convertEol?: boolean }[] = [];
    mocks.renderOutput.mockImplementation((output: string) => {
      rendered.push({ output, convertEol: mocks.terminalOptions.convertEol });
    });
    useAppStore.setState({
      terminalSessions: [pipe, native],
      activeTerminalSessionId: pipe.id,
      terminalSnapshots: {
        [pipe.id]: { ...pipe, output: pipeOutput, capturedAt: 1 },
        [native.id]: { ...native, output: nativeOutput, capturedAt: 1 },
      },
    });

    render(<TerminalPanel />);
    await waitFor(() => expect(rendered).toContainEqual({ output: pipeOutput, convertEol: true }));
    const resetCount = mocks.resetScreen.mock.calls.length;
    await act(async () => useAppStore.getState().setActiveTerminalSession(native.id));

    await waitFor(() => expect(rendered).toContainEqual({ output: nativeOutput, convertEol: false }));
    expect(mocks.resetScreen.mock.calls.length).toBe(resetCount);
    expect(mocks.clearScreen).not.toHaveBeenCalled();
  });

  it("updates newline handling when a cached session receives its transport metadata", async () => {
    mocks.native = false;
    const session = { id: "term-a", conversationId: "conv-a", cwd: "C:/conv-a", shell: "bash" };
    useAppStore.setState({ terminalSessions: [session], activeTerminalSessionId: session.id });
    render(<TerminalPanel />);
    await waitFor(() => expect(mocks.instances.some((instance) => instance.host?.dataset.terminalSession === "term-a")).toBe(true));
    expect(mocks.terminalOptions.convertEol).toBe(false);

    await act(async () => useAppStore.getState().upsertTerminalSession({ ...session, terminalMode: "pipe" }));

    await waitFor(() => expect(mocks.terminalOptions.convertEol).toBe(true));
  });

  it("keeps cached terminals after inventory failure and allows a manual retry", async () => {
    useAppStore.setState({
      terminalSessions: [{ id: "term-a", conversationId: "conv-a", cwd: "C:/conv-a", shell: "pwsh", status: "running" }],
      activeTerminalSessionId: "term-a",
    });
    mocks.list.mockRejectedValueOnce(new Error("Inventory unavailable")).mockResolvedValueOnce([pty()]);
    render(<TerminalPanel />);
    await screen.findByText(/Inventory unavailable/);

    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-a");
    expect(mocks.spawn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "刷新终端列表" }));
    await waitFor(() => expect(mocks.snapshot).toHaveBeenCalled());
    expect(screen.queryByText(/Inventory unavailable/)).toBeNull();
  });

  it("does not auto-create a terminal when the initial inventory request failed", async () => {
    mocks.list.mockRejectedValue(new Error("Inventory unavailable"));
    render(<TerminalPanel />);
    await screen.findByText(/Inventory unavailable/);
    await waitFor(() => expect(mocks.input).toBeTypeOf("function"));

    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("ignores inventory errors from a conversation that is no longer selected", async () => {
    const oldList = pending<ReturnType<typeof pty>[]>();
    mocks.list.mockReturnValueOnce(oldList.promise).mockResolvedValueOnce([pty("conv-b", "term-b")]);
    render(<TerminalPanel />);
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("conv-a"));
    await switchOwner("conv-b");
    await waitFor(() => expect(useAppStore.getState().activeTerminalSessionId).toBe("term-b"));

    await act(async () => oldList.reject(new Error("Old inventory failure")));

    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-b");
    expect(screen.queryByText(/Old inventory failure/)).toBeNull();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("shows startup errors without sending typed input to a different runner", async () => {
    mocks.spawn.mockRejectedValue(new Error("Shell startup denied"));
    render(<TerminalPanel />);
    await screen.findByText(/Shell startup denied/);

    act(() => mocks.input!("echo unexpected\r"));

    expect(mocks.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.exec" }));
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("starts the selected conversation's terminal after an earlier startup finishes", async () => {
    const oldSpawn = pending<ReturnType<typeof pty>>();
    mocks.spawn.mockReturnValueOnce(oldSpawn.promise);
    render(<TerminalPanel />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledWith("C:/conv-a", "conv-a"));
    await switchOwner("conv-b");
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("conv-b"));

    await act(async () => oldSpawn.resolve(pty("conv-a", "term-a")));

    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledWith("C:/conv-b", "conv-b"));
    expect(useAppStore.getState().activeTerminalSessionId).toBe("conv-b-new");
  });

  it("keeps the selected terminal when an old startup fails", async () => {
    const oldSpawn = pending<ReturnType<typeof pty>>();
    mocks.spawn.mockReturnValueOnce(oldSpawn.promise);
    mocks.list.mockResolvedValueOnce([]).mockResolvedValueOnce([pty("conv-b", "term-b")]);
    render(<TerminalPanel />);
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    await switchOwner("conv-b");
    await waitFor(() => expect(useAppStore.getState().activeTerminalSessionId).toBe("term-b"));

    await act(async () => oldSpawn.reject(new Error("Old startup failure")));

    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-b");
    expect(screen.queryByText(/Old startup failure/)).toBeNull();
  });

  it("uses the current owner and directory for command-runner input and clears old drafts", async () => {
    mocks.native = false;
    render(<TerminalPanel />);
    await screen.findByText("Interactive shell unavailable");
    act(() => mocks.input!("echo old-draft"));
    await switchOwner("conv-b");
    await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(
      expect.objectContaining({ type: "terminal.create", conversation_id: "conv-b" }), "terminal.create",
    ));
    await screen.findByText("Interactive shell unavailable");

    act(() => mocks.input!("echo current\r"));

    expect(mocks.send).toHaveBeenLastCalledWith({
      type: "terminal.exec", command: "echo current", cwd: "C:/conv-b",
      conversation_id: "conv-b", workspace_root: "C:/conv-b",
    });
  });

  it("does not run commands from an exited terminal in the command runner", async () => {
    mocks.list.mockResolvedValue([pty("conv-a", "term-a", false)]);
    mocks.snapshot.mockResolvedValue(pty("conv-a", "term-a", false));
    render(<TerminalPanel />);
    await screen.findByRole("button", { name: "重新启动终端" });
    await waitFor(() => expect(mocks.input).toBeTypeOf("function"));

    act(() => mocks.input!("echo unexpected\r"));

    expect(screen.getByText("终端会话已停止，请重新启动或新建终端。")).toBeTruthy();
    expect(mocks.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.exec" }));
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(["清空终端", "重新启动终端"])("reports failures from %s in the panel", async (label) => {
    mocks.list.mockResolvedValue([pty("conv-a", "term-a", false)]);
    mocks.snapshot.mockResolvedValue(pty("conv-a", "term-a", false));
    mocks.clearPty.mockRejectedValue(new Error("Operation denied"));
    mocks.restart.mockRejectedValue(new Error("Operation denied"));
    const terminalRef = createRef<TerminalPanelHandle>();
    render(<TerminalPanel ref={terminalRef} />);
    await screen.findByRole("button", { name: "重新启动终端" });

    if (label === "清空终端") await act(async () => terminalRef.current!.clear());
    else fireEvent.click(screen.getByRole("button", { name: label }));

    expect(await screen.findByText(/Operation denied/)).toBeTruthy();
    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-a");
  });

  it.each([true, false])("keeps an unconfirmed removal retryable when the refreshed record reports alive=%s", async (reportedAfterFailure) => {
    let reportedAlive = true;
    mocks.list.mockImplementation(async () => [pty("conv-a", "term-a", reportedAlive)]);
    mocks.snapshot.mockImplementation(async () => pty("conv-a", "term-a", reportedAlive));
    mocks.kill.mockResolvedValueOnce(false).mockResolvedValue(true);
    mocks.ackExit.mockResolvedValue(true);
    render(<TerminalPanel />);
    const remove = await screen.findByRole("button", { name: "删除终端 conv-a" });
    await waitFor(() => expect(mocks.instances.some(item => item.host?.dataset.terminalSession === "term-a")).toBe(true));
    const instance = mocks.instances.find(item => item.host?.dataset.terminalSession === "term-a")!;
    reportedAlive = reportedAfterFailure;
    fireEvent.click(remove);
    expect(useAppStore.getState().terminalSessions.some(item => item.id === "term-a")).toBe(false);
    expect(await screen.findByText("未能确认终端已删除，请重试。")).toBeTruthy();
    const retryButton = await screen.findByRole("button", { name: "删除终端 conv-a" });
    await waitFor(() => expect(retryButton).toHaveProperty("disabled", false));
    expect(screen.queryByText(/不属于当前对话/)).toBeNull();
    expect(instance.disposed).toBe(false);
    expect(useAppStore.getState().terminalSessions.map(item => item.id)).toContain("term-a");
    expect(mocks.send.mock.calls.some(([command]) => command.type === "terminal.kill")).toBe(false);
    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(useAppStore.getState().terminalSessions.some(item => item.id === "term-a")).toBe(false);
      expect(instance.disposed).toBe(true);
      expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.kill", session_id: "term-a", conversation_id: "conv-a" }), expect.anything());
    });
    expect(mocks.kill).toHaveBeenNthCalledWith(1, "term-a", "conv-a");
    if (reportedAfterFailure) expect(mocks.kill).toHaveBeenNthCalledWith(2, "term-a", "conv-a");
    else expect(mocks.ackExit).toHaveBeenCalledExactlyOnceWith("term-a", "conv-a");
  });

  it("does not call a stale exited-row acknowledgement an owner mismatch and retries against refreshed state", async () => {
    let reportedAlive = false;
    mocks.list.mockImplementation(async () => [pty("conv-a", "term-a", reportedAlive)]);
    mocks.snapshot.mockImplementation(async () => pty("conv-a", "term-a", reportedAlive));
    mocks.ackExit.mockResolvedValue(false);
    mocks.kill.mockResolvedValue(true);
    render(<TerminalPanel />);
    const remove = await screen.findByRole("button", { name: "删除终端 conv-a" });
    reportedAlive = true;
    fireEvent.click(remove);
    expect(await screen.findByText("未能确认终端已删除，请重试。")).toBeTruthy();
    const retryButton = await screen.findByRole("button", { name: "删除终端 conv-a" });
    await waitFor(() => expect(retryButton).toHaveProperty("disabled", false));
    expect(mocks.ackExit).toHaveBeenCalledExactlyOnceWith("term-a", "conv-a");
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(screen.queryByText(/不属于当前对话/)).toBeNull();
    fireEvent.click(retryButton);
    await waitFor(() => expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("term-a", "conv-a"));
    await waitFor(() => expect(useAppStore.getState().terminalSessions.some(item => item.id === "term-a")).toBe(false));
  });

  it("preserves the actual stop exception and releases busy for a successful owned retry", async () => {
    mocks.list.mockResolvedValue([pty()]);
    mocks.kill.mockRejectedValueOnce(new Error("PTY transport detached")).mockResolvedValue(true);
    render(<TerminalPanel />);
    const remove = await screen.findByRole("button", { name: "删除终端 conv-a" });
    fireEvent.click(remove);
    expect(await screen.findByText(/停止终端失败：.*PTY transport detached/)).toBeTruthy();
    const retryButton = await screen.findByRole("button", { name: "删除终端 conv-a" });
    await waitFor(() => expect(retryButton).toHaveProperty("disabled", false));
    expect(useAppStore.getState().terminalSessions.map(item => item.id)).toContain("term-a");
    expect(mocks.send.mock.calls.some(([command]) => command.type === "terminal.kill")).toBe(false);
    fireEvent.click(retryButton);
    await waitFor(() => expect(mocks.kill).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useAppStore.getState().terminalSessions.some(item => item.id === "term-a")).toBe(false));
  });

  it("does not let a late unconfirmed removal in A change B's terminal feedback or cleanup", async () => {
    const result = pending<boolean>();
    mocks.list.mockImplementation(async (owner: string) => [pty(owner, owner === "conv-a" ? "term-a" : "term-b")]);
    mocks.kill.mockReturnValueOnce(result.promise);
    render(<TerminalPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "删除终端 conv-a" }));
    expect(useAppStore.getState().terminalSessions).toEqual([]);
    await switchOwner("conv-b");
    await waitFor(() => expect(useAppStore.getState().activeTerminalSessionId).toBe("term-b"));
    const reads = mocks.list.mock.calls.length;
    await act(async () => result.resolve(false));
    expect(screen.queryByText("未能确认终端已删除，请重试。")).toBeNull();
    expect(mocks.list.mock.calls).toHaveLength(reads);
    expect(useAppStore.getState().terminalSessions.map(item => item.id)).toEqual(["term-b"]);
    expect(mocks.send.mock.calls.some(([command]) => command.type === "terminal.kill")).toBe(false);
  });

  it("preserves the unconfirmed removal alongside a failed internal inventory refresh", async () => {
    mocks.list.mockResolvedValueOnce([pty()]).mockRejectedValueOnce(new Error("Recheck unavailable")).mockResolvedValue([pty()]);
    mocks.kill.mockResolvedValue(false);
    render(<TerminalPanel />);
    const remove = await screen.findByRole("button", { name: "删除终端 conv-a" });
    fireEvent.click(remove);
    expect(await screen.findByText("未能确认终端已删除，请重试。")).toBeTruthy();
    expect(await screen.findByText(/刷新终端失败：.*Recheck unavailable/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "删除终端 conv-a" })).toHaveProperty("disabled", false));
    expect(useAppStore.getState().terminalSessions.map(item => item.id)).toContain("term-a");
    expect(mocks.send.mock.calls.some(([command]) => command.type === "terminal.kill")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "刷新终端列表" }));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(3));
    expect(screen.queryByText("未能确认终端已删除，请重试。")).toBeNull();
    expect(screen.queryByText(/Recheck unavailable/)).toBeNull();
  });

  it("keeps B's own stop failure when A's already-started internal refresh finishes late", async () => {
    const oldRefresh = pending<ReturnType<typeof pty>[]>();
    let aReads = 0;
    mocks.list.mockImplementation(async (owner: string) => {
      if (owner === "conv-a" && ++aReads === 2) return oldRefresh.promise;
      return [pty(owner, owner === "conv-a" ? "term-a" : "term-b")];
    });
    mocks.kill.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("B stop failure"));
    render(<TerminalPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "删除终端 conv-a" }));
    expect(await screen.findByText("未能确认终端已删除，请重试。")).toBeTruthy();
    await waitFor(() => expect(aReads).toBe(2));
    await switchOwner("conv-b");
    await waitFor(() => expect(useAppStore.getState().activeTerminalSessionId).toBe("term-b"));
    expect(screen.queryByText("未能确认终端已删除，请重试。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "删除终端 conv-b" }));
    expect(await screen.findByText(/停止终端失败：.*B stop failure/)).toBeTruthy();
    const reads = mocks.list.mock.calls.length;
    await act(async () => oldRefresh.resolve([pty("conv-a", "term-a", false)]));
    expect(screen.getByText(/停止终端失败：.*B stop failure/)).toBeTruthy();
    expect(screen.queryByText("未能确认终端已删除，请重试。")).toBeNull();
    expect(mocks.list.mock.calls).toHaveLength(reads);
    expect(useAppStore.getState().terminalSessions.map(item => item.id)).toEqual(["term-b"]);
    expect(mocks.send.mock.calls.some(([command]) => command.type === "terminal.kill")).toBe(false);
  });

  it("does not publish a background conversation's server URL into the selected conversation", async () => {
    mocks.list.mockResolvedValue([pty("conv-b", "term-b")]);
    await switchOwner("conv-b");
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: "conv-b" });

    act(() => mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: "http://localhost:3123" }));

    expect(useAppStore.getState().previewServers).toEqual([]);
    expect(screen.queryByText("localhost:3123")).toBeNull();
  });

  it("publishes parsed Xterm titles through inventory, directory, background owner and renderer lifetimes", async () => {
    const cwdByOwner: Record<string, string> = { "conv-a": "C:/conv-a", "conv-b": "C:/conv-b" };
    let aSessionId = "term-a";
    mocks.list.mockImplementation(async (owner: string) => [pty(owner, owner === "conv-a" ? aSessionId : "term-b")]);
    mocks.snapshot.mockImplementation(async (id: string, owner: string) => ({ ...pty(owner, id), cwd: cwdByOwner[owner] }));
    useAppStore.setState({
      conversations: ["conv-a", "conv-b"].map(id => ({ id, title: id, updatedAt: "", executionCwd: cwdByOwner[id] })),
      draft: "A preserved draft", attachments: [{ id: "a", name: "a.txt", type: "text/plain", size: 1, status: "ready" }],
    });
    const terminalRef = createRef<TerminalPanelHandle>();
    const onTabsChanged = vi.fn();
    const view = render(<TerminalPanel ref={terminalRef} onTabsChanged={onTabsChanged} />);
    await screen.findByRole("tab", { name: "conv-a", exact: true });
    await waitFor(() => expect(mocks.instances.some(instance => instance.host?.dataset.terminalSession === "term-a" && instance.titleChanged)).toBe(true));
    const first = mocks.instances.find(instance => instance.host?.dataset.terminalSession === "term-a")!;
    act(() => first.titleChanged!("C:/conv-a: pnpm dev"));
    await screen.findByRole("tab", { name: "pnpm dev", exact: true });
    expect(onTabsChanged).toHaveBeenLastCalledWith([{ id: "term-a", title: "pnpm dev", active: true, status: "running", closing: false }]);
    expect(useAppStore.getState().terminalSessions[0].rawShellTitle).toBe("C:/conv-a: pnpm dev");
    const unchanged = useAppStore.getState();
    act(() => first.titleChanged!("C:/conv-a: pnpm dev"));
    expect(useAppStore.getState()).toBe(unchanged);

    await act(async () => terminalRef.current!.refresh());
    expect(screen.getByRole("tab", { name: "pnpm dev", exact: true })).toBeTruthy();
    expect(first.disposed).toBe(false);
    expect(mocks.instances.filter(instance => instance.host?.dataset.terminalSession === "term-a")).toEqual([first]);
    cwdByOwner["conv-a"] = "C:/moved";
    await act(async () => terminalRef.current!.refresh());
    await screen.findByRole("tab", { name: "C:/conv-a: pnpm dev", exact: true });
    expect(useAppStore.getState().terminalSessions[0]).toMatchObject({ cwd: "C:/moved", rawShellTitle: "C:/conv-a: pnpm dev" });
    act(() => first.titleChanged!("C:/moved"));
    await screen.findByRole("tab", { name: "moved", exact: true });

    act(() => useAppStore.getState().snapshotWorkbenchState("conv-a"));
    await switchOwner("conv-b");
    act(() => useAppStore.setState({ draft: "B preserved draft", attachments: [] }));
    await screen.findByRole("tab", { name: "conv-b", exact: true });
    expect(first.disposed).toBe(false);
    expect(first.host!.hidden).toBe(true);
    act(() => first.titleChanged!("C:/moved: background task"));
    expect(useAppStore.getState().conversationWorkbenchStates["conv-a"]).toMatchObject({
      draft: "A preserved draft", attachments: [{ id: "a", name: "a.txt" }],
      terminalSessions: [{ id: "term-a", conversationId: "conv-a", rawShellTitle: "C:/moved: background task" }],
    });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-b", draft: "B preserved draft", attachments: [] });
    expect(useAppStore.getState().terminalSessions[0].rawShellTitle).toBeUndefined();
    expect(screen.getByRole("tab", { name: "conv-b", exact: true })).toBeTruthy();

    await act(async () => {
      useAppStore.setState({ conversationId: "conv-a", workingDirectory: "C:/moved" });
      useAppStore.getState().restoreWorkbenchState("conv-a");
    });
    await screen.findByRole("tab", { name: "background task", exact: true });
    await waitFor(() => expect(first.host!.hidden).toBe(false));
    expect(first.disposed).toBe(false);
    expect(useAppStore.getState().draft).toBe("A preserved draft");

    aSessionId = "term-a-next";
    await act(async () => terminalRef.current!.refresh());
    await screen.findByRole("tab", { name: "moved", exact: true });
    await waitFor(() => expect(first.disposed).toBe(true));
    expect(useAppStore.getState().terminalSessions).toMatchObject([{ id: "term-a-next", conversationId: "conv-a" }]);
    expect(useAppStore.getState().terminalSessions[0].rawShellTitle).toBeUndefined();
    const replacementState = useAppStore.getState();
    act(() => first.titleChanged!("disposed old title"));
    expect(useAppStore.getState()).toBe(replacementState);
    const replacement = mocks.instances.find(instance => instance.host?.dataset.terminalSession === "term-a-next")!;
    expect(replacement.titleChanged).toBeTypeOf("function");
    view.unmount();
    const closedState = useAppStore.getState();
    act(() => replacement.titleChanged!("disposed replacement title"));
    expect(useAppStore.getState()).toBe(closedState);
  });

  it("publishes real terminal tabs into the shell and creates through the source Meta+T shortcut", async () => {
    mocks.list.mockResolvedValue([pty()]);
    const host = document.createElement("div");
    host.setAttribute("role", "tablist"); document.body.appendChild(host);
    const onTabsChanged = vi.fn();
    const view = render(<TerminalPanel tabHosts={{ "term-a": host }} onTabsChanged={onTabsChanged} />);
    try {
      const tab = await screen.findByRole("tab", { name: "conv-a", exact: true });
      expect(host.contains(tab)).toBe(true);
      expect(view.container.querySelector(".mc-terminal-tabs")).toBeNull();
      expect(screen.queryByRole("button", { name: "清空终端" })).toBeNull();
      await waitFor(() => expect(mocks.instances.some(instance => instance.host?.dataset.terminalSession === "term-a" && instance.keyHandler)).toBe(true));
      const terminal = mocks.instances.find(instance => instance.host?.dataset.terminalSession === "term-a")!;
      for (const type of ["keyup", "keypress"]) {
        const released = terminalKey(terminal, { key: "t", metaKey: true }, type);
        expect(released.result).toBe(true); expect(released.event.defaultPrevented).toBe(false);
      }
      for (const extra of [{ ctrlKey: true }, { altKey: true }, { shiftKey: true }]) {
        const modified = terminalKey(terminal, { key: "t", metaKey: true, ...extra });
        expect(modified.result).toBe(true); expect(modified.event.defaultPrevented).toBe(false);
      }
      expect(mocks.spawn).not.toHaveBeenCalled();
      const event = new KeyboardEvent("keydown", { key: "t", metaKey: true, cancelable: true });
      act(() => expect(terminal.keyHandler!(event)).toBe(false));
      expect(event.defaultPrevented).toBe(true);
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith("C:/conv-a", "conv-a"));
      await waitFor(() => expect(onTabsChanged).toHaveBeenLastCalledWith([
        { id: "term-a", title: "conv-a 1", active: false, status: "running", closing: false }, { id: "conv-a-new", title: "conv-a 2", active: true, status: "running", closing: false },
      ]));
    } finally { view.unmount(); host.remove(); }
  });

  it("writes Cmd line editing bytes only on keydown with exact modifiers", async () => {
    mocks.list.mockResolvedValue([pty()]);
    render(<TerminalPanel />);
    const terminal = await terminalFor("term-a");
    const keys = ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Backspace", "Delete"];
    for (const key of keys) {
      const handled = terminalKey(terminal, { key, metaKey: true });
      expect(handled.result).toBe(false); expect(handled.event.defaultPrevented).toBe(true);
      expect(handled.stopPropagation).toHaveBeenCalledOnce();
    }
    expect(mocks.write.mock.calls).toEqual([
      ["term-a", "\x01", "conv-a"], ["term-a", "\x01", "conv-a"],
      ["term-a", "\x05", "conv-a"], ["term-a", "\x05", "conv-a"],
      ["term-a", "\x15", "conv-a"], ["term-a", "\x0b", "conv-a"],
    ]);
    for (const key of keys) {
      for (const type of ["keyup", "keypress"]) {
        const released = terminalKey(terminal, { key, metaKey: true }, type);
        expect(released.result).toBe(true); expect(released.event.defaultPrevented).toBe(false);
      }
      for (const extra of [{ ctrlKey: true }, { altKey: true }, { shiftKey: true }]) {
        const modified = terminalKey(terminal, { key, metaKey: true, ...extra });
        expect(modified.result).toBe(true); expect(modified.event.defaultPrevented).toBe(false);
        expect(modified.stopPropagation).not.toHaveBeenCalled();
      }
    }
    expect(mocks.write).toHaveBeenCalledTimes(6);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.send.mock.calls.some(([command]) => command.type === "terminal.input")).toBe(false);
  });

  it("keeps keyboard and onData input bound to each captured session and conversation", async () => {
    mocks.list.mockImplementation(async (owner: string) => owner === "conv-a"
      ? [pty(owner, "term-a"), pty(owner, "term-a-second")] : [pty(owner, "term-b")]);
    useAppStore.setState({ conversations: ["conv-a", "conv-b"].map(id => ({ id, title: id, updatedAt: "" })) });
    render(<TerminalPanel />);
    const first = await terminalFor("term-a");
    act(() => useAppStore.getState().setActiveTerminalSession("term-a-second"));
    const second = await terminalFor("term-a-second");
    await waitFor(() => expect(second.host!.hidden).toBe(false));
    act(() => { first.input!("first input\r"); second.input!("second input\r"); });
    terminalKey(first, { key: "Delete", metaKey: true });
    terminalKey(second, { key: "ArrowRight", metaKey: true });
    expect(mocks.write.mock.calls).toEqual([
      ["term-a", "first input\r", "conv-a"], ["term-a-second", "second input\r", "conv-a"],
      ["term-a", "\x0b", "conv-a"], ["term-a-second", "\x05", "conv-a"],
    ]);
    await switchOwner("conv-b");
    const current = await terminalFor("term-b");
    await waitFor(() => expect(current.host!.hidden).toBe(false));
    expect(first.disposed).toBe(false); expect(first.host!.hidden).toBe(true);
    act(() => useAppStore.setState({ draft: "B current draft", attachments: [] }));
    const selectedState = useAppStore.getState();
    act(() => { first.input!("old A input\r"); second.input!("old A second input\r"); });
    terminalKey(first, { key: "ArrowLeft", metaKey: true });
    terminalKey(second, { key: "Backspace", metaKey: true });
    expect(mocks.write).toHaveBeenCalledTimes(4);
    expect(useAppStore.getState()).toBe(selectedState);
    act(() => current.input!("B input\r"));
    terminalKey(current, { key: "ArrowUp", metaKey: true });
    expect(mocks.write.mock.calls.slice(4)).toEqual([
      ["term-b", "B input\r", "conv-b"], ["term-b", "\x01", "conv-b"],
    ]);
  });

  it("leaves Mac copy and paste to the default terminal DOM path", async () => {
    mocks.list.mockResolvedValue([pty()]);
    render(<TerminalPanel />);
    const terminal = await terminalFor("term-a");
    terminal.selectionText = "selected output";
    for (const key of ["c", "v"]) {
      const delegated = terminalKey(terminal, { key, metaKey: true });
      expect(delegated.result).toBe(true); expect(delegated.event.defaultPrevented).toBe(false);
      expect(delegated.stopPropagation).not.toHaveBeenCalled();
    }
    expect(mocks.clipboardRead).not.toHaveBeenCalled(); expect(mocks.clipboardWrite).not.toHaveBeenCalled();
    expect(terminal.paste).not.toHaveBeenCalled(); expect(terminal.clearSelection).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(["win32", "linux"])("copies precise %s shortcuts without clearing selection or restoring terminal focus", async platform => {
    mocks.platform = platform; mocks.list.mockResolvedValue([pty()]);
    const copy = pending<void>(); mocks.clipboardWrite.mockReturnValueOnce(copy.promise);
    render(<TerminalPanel />);
    const terminal = await terminalFor("term-a");
    await waitFor(() => expect(document.activeElement).toBe(terminal.host!.querySelector("pre")));
    const selection = { start: { x: 1, y: 2 }, end: { x: 8, y: 2 } };
    terminal.selection = selection; terminal.selectionText = "selected output";
    const outside = document.createElement("button"); document.body.appendChild(outside); outside.focus();
    const focusCalls = terminal.focusCalls;
    try {
      const handled = terminalKey(terminal, { key: "c", ctrlKey: true });
      expect(handled.result).toBe(false); expect(handled.event.defaultPrevented).toBe(true);
      expect(handled.stopPropagation).toHaveBeenCalledOnce();
      expect(mocks.clipboardWrite).toHaveBeenCalledExactlyOnceWith("selected output");
      await act(async () => copy.resolve());
      expect(terminal.selection).toBe(selection); expect(terminal.selectionText).toBe("selected output");
      expect(terminal.clearSelection).not.toHaveBeenCalled(); expect(terminal.focusCalls).toBe(focusCalls);
      expect(document.activeElement).toBe(outside);
      for (const init of [{ key: "C", ctrlKey: true, shiftKey: true }, { key: "Insert", ctrlKey: true }]) {
        const copied = terminalKey(terminal, init);
        expect(copied.result).toBe(false); expect(copied.event.defaultPrevented).toBe(true);
        expect(copied.stopPropagation).toHaveBeenCalledOnce();
      }
      await waitFor(() => expect(mocks.clipboardWrite).toHaveBeenCalledTimes(3));
      expect(mocks.clipboardWrite.mock.calls).toEqual([["selected output"], ["selected output"], ["selected output"]]);
      for (const type of ["keyup", "keypress"]) {
        const released = terminalKey(terminal, { key: "c", ctrlKey: true, shiftKey: true }, type);
        expect(released.result).toBe(true); expect(released.event.defaultPrevented).toBe(false);
      }
      for (const init of [
        { key: "c", ctrlKey: true, altKey: true }, { key: "c", ctrlKey: true, metaKey: true },
        { key: "C", ctrlKey: true, shiftKey: true, altKey: true }, { key: "Insert", ctrlKey: true, shiftKey: true },
      ]) {
        const delegated = terminalKey(terminal, init);
        expect(delegated.result).toBe(true); expect(delegated.event.defaultPrevented).toBe(false);
        expect(delegated.stopPropagation).not.toHaveBeenCalled();
      }
      terminal.selectionText = ""; terminal.selection = undefined;
      const interrupt = terminalKey(terminal, { key: "c", ctrlKey: true });
      expect(interrupt.result).toBe(true); expect(interrupt.event.defaultPrevented).toBe(false);
      expect(mocks.clipboardWrite).toHaveBeenCalledTimes(3);
      expect(mocks.clipboardRead).not.toHaveBeenCalled(); expect(mocks.write).not.toHaveBeenCalled();
    } finally { outside.remove(); }
  });

  it.each(["win32", "linux"])("passes complete clipboard payloads to xterm for the precise %s paste shortcuts", async platform => {
    mocks.platform = platform; mocks.list.mockResolvedValue([pty()]);
    const payload = "first\r\nsecond\nthird\rfourth"; mocks.clipboardRead.mockResolvedValue(payload);
    render(<TerminalPanel />);
    const terminal = await terminalFor("term-a");
    const controlV = terminalKey(terminal, { key: "v", ctrlKey: true });
    expect(controlV.result).toBe(platform !== "win32");
    expect(controlV.event.defaultPrevented).toBe(platform === "win32");
    const nativeControlCount = platform === "win32" ? 1 : 0;
    await act(async () => {});
    expect(mocks.clipboardRead).toHaveBeenCalledTimes(nativeControlCount);
    expect(terminal.paste).toHaveBeenCalledTimes(nativeControlCount);
    for (const init of [{ key: "V", ctrlKey: true, shiftKey: true }, { key: "Insert", shiftKey: true }]) {
      const handled = terminalKey(terminal, init);
      expect(handled.result).toBe(false); expect(handled.event.defaultPrevented).toBe(true);
      expect(handled.stopPropagation).toHaveBeenCalledOnce();
    }
    await waitFor(() => expect(terminal.paste).toHaveBeenCalledTimes(nativeControlCount + 2));
    expect(terminal.paste.mock.calls).toEqual(Array.from({ length: nativeControlCount + 2 }, () => [payload]));
    for (const type of ["keyup", "keypress"]) {
      const released = terminalKey(terminal, { key: "v", ctrlKey: true, shiftKey: true }, type);
      expect(released.result).toBe(true); expect(released.event.defaultPrevented).toBe(false);
    }
    for (const init of [
      { key: "v", ctrlKey: true, altKey: true }, { key: "v", ctrlKey: true, metaKey: true },
      { key: "V", ctrlKey: true, shiftKey: true, altKey: true }, { key: "Insert", shiftKey: true, altKey: true },
      { key: "Insert", shiftKey: true, metaKey: true }, { key: "Insert", ctrlKey: true, shiftKey: true },
    ]) {
      const delegated = terminalKey(terminal, init);
      expect(delegated.result).toBe(true); expect(delegated.event.defaultPrevented).toBe(false);
      expect(delegated.stopPropagation).not.toHaveBeenCalled();
    }
    expect(mocks.clipboardRead).toHaveBeenCalledTimes(nativeControlCount + 2);
    expect(terminal.paste).toHaveBeenCalledTimes(nativeControlCount + 2);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("pastes into the captured terminal when selection moves within the same conversation", async () => {
    mocks.platform = "win32"; mocks.list.mockResolvedValue([pty(), pty("conv-a", "term-a-second")]);
    const clipboard = pending<string>(); mocks.clipboardRead.mockReturnValueOnce(clipboard.promise);
    render(<TerminalPanel />);
    const first = await terminalFor("term-a");
    terminalKey(first, { key: "v", ctrlKey: true });
    act(() => useAppStore.getState().setActiveTerminalSession("term-a-second"));
    const second = await terminalFor("term-a-second");
    await waitFor(() => expect(second.host!.hidden).toBe(false));
    await act(async () => clipboard.resolve("captured\r\nclipboard\n"));
    expect(first.paste).toHaveBeenCalledExactlyOnceWith("captured\r\nclipboard\n");
    expect(second.paste).not.toHaveBeenCalled(); expect(mocks.write).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-a-second");
  });

  it("does not paste into either conversation when the clipboard resolves after an owner switch", async () => {
    mocks.platform = "win32";
    mocks.list.mockImplementation(async (owner: string) => [pty(owner, owner === "conv-a" ? "term-a" : "term-b")]);
    useAppStore.setState({ conversations: ["conv-a", "conv-b"].map(id => ({ id, title: id, updatedAt: "" })) });
    const clipboard = pending<string>(); mocks.clipboardRead.mockReturnValueOnce(clipboard.promise);
    render(<TerminalPanel />);
    const first = await terminalFor("term-a");
    terminalKey(first, { key: "V", ctrlKey: true, shiftKey: true });
    expect(mocks.clipboardRead).toHaveBeenCalledOnce();
    await switchOwner("conv-b");
    const second = await terminalFor("term-b");
    await waitFor(() => expect(second.host!.hidden).toBe(false));
    expect(first.disposed).toBe(false);
    act(() => useAppStore.setState({ draft: "B clipboard draft", attachments: [] }));
    const selectedState = useAppStore.getState();
    await act(async () => clipboard.resolve("old A clipboard\r\n"));
    expect(first.paste).not.toHaveBeenCalled(); expect(second.paste).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled(); expect(useAppStore.getState()).toBe(selectedState);
    expect(screen.queryByText(/粘贴终端文本失败/)).toBeNull();
  });

  it.each(["copy", "paste"])("keeps the real %s rejection visible without changing the selected session", async operation => {
    mocks.platform = "win32"; mocks.list.mockResolvedValue([pty()]);
    const rejection = new Error("Clipboard permission denied");
    if (operation === "copy") mocks.clipboardWrite.mockRejectedValueOnce(rejection);
    else mocks.clipboardRead.mockRejectedValueOnce(rejection);
    useAppStore.setState({ draft: "clipboard failure draft", attachments: [] });
    render(<TerminalPanel />);
    const terminal = await terminalFor("term-a");
    const selection = { start: { x: 1, y: 0 }, end: { x: 5, y: 0 } };
    terminal.selection = selection; terminal.selectionText = "selected output";
    const handled = terminalKey(terminal, { key: operation === "copy" ? "c" : "v", ctrlKey: true });
    expect(handled.result).toBe(false); expect(handled.event.defaultPrevented).toBe(true);
    const message = operation === "copy" ? /复制终端文本失败：.*Clipboard permission denied/ : /粘贴终端文本失败：.*Clipboard permission denied/;
    expect(await screen.findByText(message)).toBeTruthy();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-a", activeTerminalSessionId: "term-a", draft: "clipboard failure draft", attachments: [] });
    expect(terminal.selection).toBe(selection); expect(terminal.selectionText).toBe("selected output");
    expect(terminal.clearSelection).not.toHaveBeenCalled(); expect(terminal.paste).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("clears only the focused visible terminal and retains the actual clear cursor", async () => {
    mocks.list.mockResolvedValue([pty()]);
    mocks.clearPty.mockResolvedValue({ cleared: true, outputCursor: 20 });
    const view = render(<TerminalPanel />);
    await screen.findByRole("tab", { name: "conv-a", exact: true });
    await waitFor(() => expect(mocks.instances.some(instance => instance.host?.dataset.terminalSession === "term-a" && !instance.host.hidden)).toBe(true));
    const terminal = mocks.instances.find(instance => instance.host?.dataset.terminalSession === "term-a")!;
    const focus = () => (terminal.host!.querySelector("pre") as HTMLElement).focus();
    focus();
    fireEvent(window, new Event("clear-active-terminal"));
    await waitFor(() => expect(mocks.clearPty).toHaveBeenCalledExactlyOnceWith("term-a", "conv-a"));
    await waitFor(() => expect(useAppStore.getState().terminalSnapshots["term-a"].outputEndCursor).toBe(20));
    expect(terminal.content).toBe("");
    expect(mocks.send).toHaveBeenCalledWith({ type: "terminal.clear", session_id: "term-a", conversation_id: "conv-a", workspace_root: "C:/conv-a" }, { silent: true });
    view.rerender(<TerminalPanel visible={false} />);
    focus(); fireEvent(window, new Event("clear-active-terminal"));
    expect(mocks.clearPty).toHaveBeenCalledTimes(1);
    view.rerender(<TerminalPanel />);
    const outside = document.createElement("button"); document.body.appendChild(outside); outside.focus();
    fireEvent(window, new Event("clear-active-terminal"));
    expect(mocks.clearPty).toHaveBeenCalledTimes(1);
    outside.remove();
    act(() => mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: "AFTER_CLEAR", startCursor: 20, endCursor: 31 }));
    expect(terminal.content).toBe("AFTER_CLEAR");
  });

  it("closes a terminal tab immediately while ptyKill finishes in background and supports retry on failure", async () => {
    const firstKill = pending<boolean>();
    mocks.list.mockResolvedValue([pty("conv-a", "term-a"), pty("conv-a", "term-b")]);
    mocks.kill.mockReturnValueOnce(firstKill.promise).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    const terminalRef = createRef<TerminalPanelHandle>();
    const onTabClosed = vi.fn(), onLastTabClosed = vi.fn();
    useAppStore.setState({ draft: "retained terminal draft" });
    const panel = (visible: boolean) => <TerminalPanel ref={terminalRef} visible={visible} onTabClosed={onTabClosed} onLastTabClosed={onLastTabClosed} />;
    const view = render(panel(true));
    await screen.findByRole("tab", { name: "conv-a 1", exact: true });
    // Closing the active tab removes it immediately and switches to the adjacent tab while ptyKill is still pending.
    await act(async () => expect(await terminalRef.current!.close("term-a")).toBe(true));
    expect(useAppStore.getState().terminalSessions.map(session => session.id)).toEqual(["term-b"]);
    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-b");
    expect(onTabClosed).toHaveBeenCalledExactlyOnceWith("term-a", true);
    expect(onLastTabClosed).not.toHaveBeenCalled();

    // Rejecting/unconfirming the background kill restores the session with retry feedback.
    await act(async () => firstKill.resolve(false));
    expect(await screen.findByText("未能确认终端已删除，请重试。")).toBeTruthy();
    expect(useAppStore.getState().terminalSessions.map(session => session.id)).toContain("term-a");

    await act(async () => expect(await terminalRef.current!.close("term-a")).toBe(true));
    await act(async () => expect(await terminalRef.current!.close("term-b")).toBe(true));
    await waitFor(() => expect(onLastTabClosed).toHaveBeenCalledOnce());
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("retained terminal draft");
    view.rerender(panel(false)); view.rerender(panel(true));
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith("C:/conv-a", "conv-a"));
  });

  it("reopens BottomDock and SidebarRight on last-tab kill failure/exception, retries deletion, and isolates cross-owner failures", async () => {
    const bottomFalse = pending<boolean>();
    const rightReject = pending<boolean>();
    const ownerAFail = pending<boolean>();

    // Part A: BottomDock last-tab failure returning false -> collapses dock -> reopens dock with retry action.
    mocks.list.mockResolvedValue([pty("conv-a", "term-bot")]);
    mocks.kill.mockReturnValueOnce(bottomFalse.promise).mockResolvedValueOnce(true);
    useAppStore.setState({
      appMode: "chat",
      defaultTerminalLocation: "bottom",
      dockCollapsed: false,
      activeBottomTab: "terminal",
      rightPanelOpen: false,
      rightStackTab: "tasks",
      draft: "keep bottom draft",
      conversations: [
        { id: "conv-a", title: "A", updatedAt: "" },
        { id: "conv-b", title: "B", updatedAt: "" },
      ],
    });
    const bottomView = render(<BottomDock />);
    const closeBottomBtn = await screen.findByRole("button", { name: "删除终端 conv-a" });
    await waitFor(() => expect(mocks.instances.some((item) => item.host?.dataset.terminalSession === "term-bot")).toBe(true));

    fireEvent.click(closeBottomBtn);
    await waitFor(() => expect(useAppStore.getState().dockCollapsed).toBe(true));
    expect(mocks.spawn).not.toHaveBeenCalled();

    await act(async () => bottomFalse.resolve(false));
    await waitFor(() => expect(useAppStore.getState().dockCollapsed).toBe(false));
    expect(useAppStore.getState().terminalSessions.map((item) => item.id)).toEqual(["term-bot"]);
    expect(await screen.findByText("未能确认终端已删除，请重试。")).toBeTruthy();
    expect(mocks.spawn).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "重试删除" }));
    await waitFor(() => expect(useAppStore.getState().dockCollapsed).toBe(true));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.kill", session_id: "term-bot", conversation_id: "conv-a" }), expect.anything()));
    expect(useAppStore.getState().draft).toBe("keep bottom draft");
    bottomView.unmount();

    // Part B: SidebarRight last-tab kill rejects AFTER TerminalPanel unmounts -> reopens right sidebar & shows Retry delete.
    mocks.list.mockImplementation(async (owner: string) => [pty(owner, owner === "conv-a" ? "term-right" : "term-b")]);
    mocks.kill
      .mockReturnValueOnce(rightReject.promise)
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(ownerAFail.promise);
    useAppStore.setState({
      conversationId: "conv-a",
      workingDirectory: "C:/conv-a",
      appMode: "chat",
      defaultTerminalLocation: "right",
      dockCollapsed: true,
      rightPanelOpen: true,
      rightStackTab: "terminal",
      rightStackTabLocked: true,
      terminalSessions: [],
      activeTerminalSessionId: null,
      draft: "keep right draft",
    });
    const rightView = render(<SidebarRight />);
    const closeRightBtn = await screen.findByRole("button", { name: "删除终端 conv-a" });
    await waitFor(() => expect(mocks.instances.some((item) => item.host?.dataset.terminalSession === "term-right")).toBe(true));

    fireEvent.click(closeRightBtn);
    await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));
    expect(useAppStore.getState().terminalSessions).toEqual([]);
    expect(mocks.spawn).not.toHaveBeenCalled();

    await act(async () => rightReject.reject(new Error("Kill channel rejected")));
    await waitFor(() => {
      expect(useAppStore.getState().rightPanelOpen).toBe(true);
      expect(useAppStore.getState().rightStackTab).toBe("terminal");
    });
    expect(await screen.findByText("停止终端失败：Error: Kill channel rejected")).toBeTruthy();
    expect(useAppStore.getState().terminalSessions.map((item) => item.id)).toEqual(["term-right"]);
    expect(mocks.spawn).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "重试删除" }));
    await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.kill", session_id: "term-right", conversation_id: "conv-a" }), expect.anything()));
    expect(useAppStore.getState().draft).toBe("keep right draft");

    // Part C: Non-last/last delayed failure in conv-a after switching to conv-b must not pollute conv-b,
    // and retains failure/session state under conv-a.
    mocks.list.mockImplementation(async (owner: string) => [pty(owner, owner === "conv-a" ? "term-a" : "term-b")]);
    act(() => useAppStore.getState().openTerminal());
    const closeABtn = await screen.findByRole("button", { name: "删除终端 conv-a" });
    fireEvent.click(closeABtn);
    await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));

    await act(async () => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-b" }));
    await act(async () => useAppStore.getState().openTerminal());
    await screen.findByRole("button", { name: "删除终端 conv-b" });

    await act(async () => ownerAFail.resolve(false));
    expect(screen.queryByText("未能确认终端已删除，请重试。")).toBeNull();
    expect(useAppStore.getState().terminalSessions.map((item) => item.id)).toEqual(["term-b"]);
    expect(useAppStore.getState().terminalRemovalFeedbackByConversation["conv-a"]?.message).toBe("未能确认终端已删除，请重试。");

    await act(async () => useAppStore.getState().applyConversationSwitched({ conversationId: "conv-a" }));
    expect(await screen.findByText("未能确认终端已删除，请重试。")).toBeTruthy();
    expect(useAppStore.getState().terminalSessions.map((item) => item.id)).toContain("term-a");
    rightView.unmount();
  });

  it("spawns a fresh right-sidebar terminal without resurrecting a slow-exiting session on rapid reopen", async () => {
    const slowKill = pending<boolean>();
    let termOldClosing = false;
    mocks.list.mockImplementation(async (owner: string) => (
      owner === "conv-a" ? [{ ...pty("conv-a", "term-old"), closing: termOldClosing }] : []
    ));
    mocks.snapshot.mockImplementation(async (id: string, owner: string) => (
      id === "term-old" ? { ...pty(owner, "term-old"), closing: termOldClosing } : pty(owner, id)
    ));
    mocks.kill.mockImplementationOnce(() => {
      termOldClosing = true;
      return slowKill.promise;
    });
    mocks.spawn.mockResolvedValueOnce(pty("conv-a", "term-fresh"));

    useAppStore.setState({
      conversationId: "conv-a",
      workingDirectory: "C:/conv-a",
      appMode: "chat",
      defaultTerminalLocation: "right",
      dockCollapsed: true,
      rightPanelOpen: true,
      rightStackTab: "terminal",
      rightStackTabLocked: true,
      conversations: [{ id: "conv-a", title: "A", updatedAt: "" }],
    });

    const view = render(<SidebarRight />);
    const closeOldBtn = await screen.findByRole("button", { name: "删除终端 conv-a" });
    await waitFor(() => expect(mocks.instances.some((item) => item.host?.dataset.terminalSession === "term-old")).toBe(true));

    // Close last right terminal -> panel closes & unmounts TerminalPanel while slow kill is still pending.
    fireEvent.click(closeOldBtn);
    await waitFor(() => expect(useAppStore.getState().rightPanelOpen).toBe(false));
    expect(useAppStore.getState().terminatingTerminalSessions["term-old"]).toEqual({ conversationId: "conv-a" });

    // Rapid reopen before slowKill settles -> must ignore dying term-old and spawn term-fresh.
    act(() => useAppStore.getState().openTerminal());
    await waitFor(() => expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith("C:/conv-a", "conv-a"));
    await waitFor(() => expect(useAppStore.getState().terminalSessions.map((item) => item.id)).toEqual(["term-fresh"]));
    expect(useAppStore.getState().terminalSessions.some((item) => item.id === "term-old")).toBe(false);
    expect(await screen.findByRole("button", { name: "删除终端 conv-a" })).toBeTruthy();

    // Late data from dying term-old and delayed kill completion must leave term-fresh alive & active.
    act(() => mocks.output?.({ sessionId: "term-old", conversationId: "conv-a", data: "stale-bye", startCursor: 20, endCursor: 29 }));
    await act(async () => slowKill.resolve(true));
    await waitFor(() => {
      expect(useAppStore.getState().terminatingTerminalSessions["term-old"]).toBeUndefined();
      expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.kill", session_id: "term-old", conversation_id: "conv-a" }), expect.anything());
    });
    expect(useAppStore.getState().terminalSessions.map((item) => item.id)).toEqual(["term-fresh"]);
    expect(useAppStore.getState().activeTerminalSessionId).toBe("term-fresh");
    expect(mocks.instances.find((item) => item.host?.dataset.terminalSession === "term-fresh")?.disposed).toBe(false);
    view.unmount();
  });

  it("localizes no-conversation and missing-workspace status guidance without spawning or altering owner draft", async () => {
    useAppStore.setState({ conversationId: null, workingDirectory: "", draft: "keep-terminal-draft" });
    const view = render(<LanguageProvider locale="en-US"><TerminalPanel visible={false} /></LanguageProvider>);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Select a conversation before opening a terminal."));
    expect(screen.getByRole("button", { name: "New terminal" })).toBeTruthy();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();

    view.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel visible={false} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toBe("请先选择会话，再打开终端。");
    expect(screen.getByRole("button", { name: "新建终端" })).toBeTruthy();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("keep-terminal-draft");

    view.unmount();
    useAppStore.setState({ conversationId: "conv-a", workingDirectory: "" });
    const workspaceView = render(<LanguageProvider locale="en-US"><TerminalPanel /></LanguageProvider>);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Open a workspace before starting a terminal or running commands."));
    expect(mocks.spawn).not.toHaveBeenCalled();
    workspaceView.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toBe("请先打开工作区，再启动终端或运行命令。");
    workspaceView.unmount();
  });

  it("localizes inventory and startup failure prefixes live while preserving raw backend errors and API call counts", async () => {
    useAppStore.setState({ draft: "keep-error-draft" });
    mocks.list.mockRejectedValueOnce(new Error("Original owned PTY inventory error")).mockResolvedValue([]);
    const listView = render(<LanguageProvider locale="en-US"><TerminalPanel visible={false} /></LanguageProvider>);
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Failed to refresh terminals: Error: Original owned PTY inventory error");
    });

    listView.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel visible={false} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toContain("刷新终端失败：Error: Original owned PTY inventory error");
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).not.toHaveBeenCalled();

    listView.rerender(<LanguageProvider locale="en-US"><TerminalPanel visible={false} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toContain("Failed to refresh terminals: Error: Original owned PTY inventory error");

    fireEvent.click(screen.getByRole("button", { name: "Refresh terminals" }));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(mocks.spawn).not.toHaveBeenCalled();
    listView.unmount();

    mocks.list.mockResolvedValue([]);
    mocks.spawn.mockRejectedValueOnce(new Error("Original owned PTY startup error"));
    const spawnView = render(<LanguageProvider locale="en-US"><TerminalPanel visible={false} /></LanguageProvider>);
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Failed to start terminal: Error: Original owned PTY startup error");
    });
    const spawnCalls = mocks.spawn.mock.calls.length;
    spawnView.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel visible={false} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toContain("启动终端失败：Error: Original owned PTY startup error");
    spawnView.rerender(<LanguageProvider locale="en-US"><TerminalPanel visible={false} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toContain("Failed to start terminal: Error: Original owned PTY startup error");
    expect(mocks.list).toHaveBeenCalledTimes(3);
    expect(mocks.spawn).toHaveBeenCalledTimes(spawnCalls);
    expect(useAppStore.getState().draft).toBe("keep-error-draft");
  });

  it("localizes fallback runner status and banner live without refetches and preserves typed input once user types", async () => {
    mocks.spawn.mockResolvedValueOnce(null);
    useAppStore.setState({ draft: "runner-draft" });
    const view = render(<LanguageProvider locale="en-US"><TerminalPanel /></LanguageProvider>);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Command runner is ready. Type a command and press Enter."));
    await waitFor(() => expect(mocks.instances.some((term) => term.content.includes("Command runner. Commands run in the current workspace and do not support interactive input."))).toBe(true));

    const listCalls = mocks.list.mock.calls.length;
    const spawnCalls = mocks.spawn.mock.calls.length;
    const fallback = mocks.instances.find((term) => term.host?.dataset.terminalSession === "fallback:conv-a")!;

    view.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toBe("命令运行器已就绪。输入命令后按 Enter。");
    expect(screen.getByRole("button", { name: "新建终端" })).toBeTruthy();
    expect(fallback.content).toContain("命令运行器。命令在当前工作区运行，不支持交互式操作。");

    view.rerender(<LanguageProvider locale="en-US"><TerminalPanel /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toBe("Command runner is ready. Type a command and press Enter.");
    expect(fallback.content).toContain("Command runner. Commands run in the current workspace and do not support interactive input.");
    expect(mocks.list).toHaveBeenCalledTimes(listCalls);
    expect(mocks.spawn).toHaveBeenCalledTimes(spawnCalls);

    act(() => mocks.input!("echo typed-draft"));
    view.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel /></LanguageProvider>);
    expect(fallback.content).toContain("echo typed-draft");
    expect(useAppStore.getState().draft).toBe("runner-draft");
  });

  it("localizes kill, restart, input, clipboard, clear, and gap notices for real PTY sessions without recreating or resetting them", async () => {
    mocks.platform = "win32";
    let reportedAlive = true;
    mocks.list.mockImplementation(async () => [pty("conv-a", "term-a", reportedAlive)]);
    mocks.snapshot.mockImplementation(async () => pty("conv-a", "term-a", reportedAlive));
    mocks.ackExit.mockResolvedValueOnce(false);
    mocks.kill.mockRejectedValueOnce(new Error("Kill channel error"));
    mocks.restart.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Restart timeout"));
    mocks.write.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("Write EPIPE"));
    mocks.clipboardWrite.mockRejectedValueOnce(new Error("Clipboard copy denied"));
    mocks.clipboardRead.mockRejectedValueOnce(new Error("Clipboard paste denied"));
    mocks.clearPty.mockResolvedValueOnce({ cleared: false, outputCursor: 20 }).mockRejectedValueOnce(new Error("Clear transport error"));

    const terminalRef = createRef<TerminalPanelHandle>();
    useAppStore.setState({ draft: "real-pty-draft" });
    const view = render(<LanguageProvider locale="en-US"><TerminalPanel ref={terminalRef} /></LanguageProvider>);
    const term = await terminalFor("term-a");
    act(() => mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: "KEEP_REAL_OUTPUT\r\n", startCursor: 20, endCursor: 38 }));
    term.buffer.active.viewportY = 42;
    const savedSelection = { start: { x: 1, y: 0 }, end: { x: 7, y: 0 } };
    term.selection = savedSelection;
    term.selectionText = "KEEP_RE";

    // Gap notice in en-US and live state preservation across locale toggle
    act(() => mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: "AFTER_GAP", startCursor: 50, endCursor: 59 }));
    expect(term.content).toContain("[Some output was not retained while disconnected]");
    expect(term.content).toContain("AFTER_GAP");

    const resetCountBeforeToggle = mocks.resetScreen.mock.calls.length;
    const listCountBeforeToggle = mocks.list.mock.calls.length;
    view.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel ref={terminalRef} /></LanguageProvider>);
    expect(term.disposed).toBe(false);
    expect(mocks.resetScreen).toHaveBeenCalledTimes(resetCountBeforeToggle);
    expect(mocks.list).toHaveBeenCalledTimes(listCountBeforeToggle);
    expect(useAppStore.getState().draft).toBe("real-pty-draft");
    expect(useAppStore.getState().conversationId).toBe("conv-a");

    // Gap notice in zh-CN on new cursor skip
    act(() => mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: "ZH_GAP", startCursor: 80, endCursor: 86 }));
    expect(term.content).toContain("[断开期间的部分输出未保留]");

    view.rerender(<LanguageProvider locale="en-US"><TerminalPanel ref={terminalRef} /></LanguageProvider>);

    // Write false / write throw
    act(() => term.input!("one"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Terminal input was not written. Refresh the terminal list."));
    act(() => term.input!("two"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Terminal input failed: Error: Write EPIPE"));

    // Clipboard copy / paste failure
    term.selection = savedSelection;
    term.selectionText = "selected";
    terminalKey(term, { key: "c", ctrlKey: true });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed to copy terminal text: Error: Clipboard copy denied"));
    terminalKey(term, { key: "v", ctrlKey: true });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed to paste terminal text: Error: Clipboard paste denied"));

    // Clear unowned / clear throw
    await act(async () => terminalRef.current!.clear());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Cannot clear terminal because this session no longer belongs to the current conversation."));
    await act(async () => terminalRef.current!.clear());
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed to clear terminal: Error: Clear transport error"));

    // Restart null / throw + exited input warning
    await act(async () => useAppStore.getState().upsertTerminalSession({ ...pty("conv-a", "term-a", false), id: "term-a", status: "exited" }));
    act(() => term.input!("when-exited"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Terminal session has stopped. Restart or create a new terminal."));
    fireEvent.click(screen.getByRole("button", { name: "Restart terminal" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed to restart terminal. Create a new terminal to continue."));
    fireEvent.click(screen.getByRole("button", { name: "Restart terminal" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed to restart terminal: Error: Restart timeout"));

    // Live switch back to zh-CN updates active restart error without resetting PTY or calling APIs
    const callsSnapshot = {
      list: mocks.list.mock.calls.length,
      spawn: mocks.spawn.mock.calls.length,
      kill: mocks.kill.mock.calls.length,
      restart: mocks.restart.mock.calls.length,
    };
    view.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel ref={terminalRef} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toContain("重新启动终端失败：Error: Restart timeout");
    expect(mocks.list).toHaveBeenCalledTimes(callsSnapshot.list);
    expect(mocks.spawn).toHaveBeenCalledTimes(callsSnapshot.spawn);
    expect(mocks.kill).toHaveBeenCalledTimes(callsSnapshot.kill);
    expect(mocks.restart).toHaveBeenCalledTimes(callsSnapshot.restart);
    expect(term.disposed).toBe(false);

    // Kill unconfirmed / throw in en-US and live switch
    view.rerender(<LanguageProvider locale="en-US"><TerminalPanel ref={terminalRef} /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Delete terminal conv-a" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Terminal removal could not be confirmed. Try again."));
    view.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel ref={terminalRef} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toContain("未能确认终端已删除，请重试。");

    view.rerender(<LanguageProvider locale="en-US"><TerminalPanel ref={terminalRef} /></LanguageProvider>);
    reportedAlive = true;
    await act(async () => useAppStore.getState().upsertTerminalSession({ ...pty("conv-a", "term-a", true), id: "term-a", status: "running" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete terminal conv-a" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Failed to stop terminal: Error: Kill channel error"));
    view.rerender(<LanguageProvider locale="zh-CN"><TerminalPanel ref={terminalRef} /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toContain("停止终端失败：Error: Kill channel error");
    expect(useAppStore.getState().draft).toBe("real-pty-draft");
    expect(term.disposed).toBe(false);
    view.unmount();
  });

  it("FE-TERMINAL-MOD-K-CLEAR-ENTRY-MISSING: routes Mod+K (Cmd+K on macOS, Ctrl+K on Win/Linux) across SidebarRight and BottomDock without opening CommandPalette or writing PTY", async () => {
    function ShortcutHarness() {
      useKeyboardShortcuts();
      return null;
    }

    try {
      for (const scenario of [
        { platform: "darwin", navPlatform: "MacIntel", matchInit: { key: "k", metaKey: true }, nonMatchInit: { key: "k", ctrlKey: true } },
        { platform: "linux", navPlatform: "Linux x86_64", matchInit: { key: "k", ctrlKey: true }, nonMatchInit: { key: "k", metaKey: true } },
      ]) {
        mocks.platform = scenario.platform;
        vi.spyOn(navigator, "platform", "get").mockReturnValue(scenario.navPlatform);
        mocks.clearPty.mockReset().mockResolvedValue({ cleared: true, outputCursor: 40 });
        mocks.write.mockReset();
        mocks.send.mockReset();

        // 1. SidebarRight host (visible) + hidden TerminalPanel host
        mocks.instances.length = 0;
        mocks.list.mockResolvedValue([pty("conv-a", "term-right")]);
        mocks.snapshot.mockImplementation(async (id: string, owner: string) => pty(owner, id));
        useAppStore.setState({
          conversationId: "conv-a",
          workingDirectory: "C:/conv-a",
          appMode: "chat",
          defaultTerminalLocation: "right",
          dockCollapsed: true,
          rightPanelOpen: true,
          rightStackTab: "terminal",
          rightStackTabLocked: true,
          commandPaletteOpen: false,
          settingsOpen: false,
          modelsOpen: false,
          quickOpenVisible: false,
          shortcutsHelpOpen: false,
          liveArtifactsOpen: false,
          agentEditorOpen: false,
          activeTerminalSessionId: "term-right",
          terminalSessions: [],
          draft: `keep-terminal-draft-${scenario.platform}`,
        });

        const rightView = render(
          <>
            <ShortcutHarness />
            <SidebarRight />
            <div data-testid="hidden-terminal-host">
              <TerminalPanel visible={false} panelId="hidden-term" tabIdPrefix="hidden-tab" />
            </div>
            <button type="button" aria-label="Outside chat button">Outside</button>
          </>,
        );

        await waitFor(() => expect(
          mocks.instances.some(item => item.host?.dataset.terminalSession === "term-right" && item.keyHandler && item.host.querySelector("pre")),
        ).toBe(true));
        const rightTerm = mocks.instances.find(item => item.host?.dataset.terminalSession === "term-right")!;
        const rightPre = rightTerm.host!.querySelector("pre") as HTMLElement;
        expect((rightTerm.host!.closest(".mc-terminal-panel") as HTMLElement).dataset.terminalVisible).toBe("true");
        const hiddenHostEl = screen.getByTestId("hidden-terminal-host").querySelector(".mc-terminal-panel") as HTMLElement;
        expect(hiddenHostEl.dataset.terminalVisible).toBe("false");

        // Mismatched platform modifier does NOT clear terminal (Cmd+K on Linux, Ctrl+K on macOS).
        rightPre.focus();
        const nonMatch = terminalKey(rightTerm, scenario.nonMatchInit);
        expect(nonMatch.result).toBe(true);
        expect(mocks.clearPty).not.toHaveBeenCalled();

        // Matching Mod+K via xterm key handler clears focused visible SidebarRight terminal, prevents default & writes 0 bytes to PTY.
        const firstClear = terminalKey(rightTerm, scenario.matchInit);
        expect(firstClear.result).toBe(false);
        expect(firstClear.event.defaultPrevented).toBe(true);
        await waitFor(() => expect(mocks.clearPty).toHaveBeenCalledExactlyOnceWith("term-right", "conv-a"));
        expect(useAppStore.getState().commandPaletteOpen).toBe(false);
        expect(mocks.write).not.toHaveBeenCalled();

        // Keydown reaching window ShortcutHarness (e.g. canvas/tab focus inside visible panel) also clears without CommandPalette.
        rightPre.focus();
        fireEvent.keyDown(rightPre, { ...scenario.matchInit, bubbles: true, cancelable: true });
        await waitFor(() => expect(mocks.clearPty).toHaveBeenCalledTimes(2));
        expect(useAppStore.getState().commandPaletteOpen).toBe(false);

        // Rebinding CommandPalette off Mod+K still lets Mod+K clear focused terminal.
        act(() => useAppStore.getState().setShortcutBinding("commandPalette", "Mod+Shift+K"));
        fireEvent.keyDown(rightPre, { ...scenario.matchInit, bubbles: true, cancelable: true });
        await waitFor(() => expect(mocks.clearPty).toHaveBeenCalledTimes(3));
        expect(useAppStore.getState().commandPaletteOpen).toBe(false);

        // Hidden terminal host ignores clear even if an inner tab holds focus.
        act(() => useAppStore.getState().setShortcutBinding("commandPalette", "Mod+K"));
        const hiddenTab = hiddenHostEl.querySelector('[role="tab"]') as HTMLElement;
        hiddenTab.focus();
        fireEvent.keyDown(hiddenTab, { ...scenario.matchInit, bubbles: true, cancelable: true });
        expect(mocks.clearPty).toHaveBeenCalledTimes(3);

        // Outside terminal focus opens CommandPalette with default binding without clearing PTY.
        act(() => useAppStore.setState({ commandPaletteOpen: false }));
        const outsideBtn = screen.getByRole("button", { name: "Outside chat button" });
        outsideBtn.focus();
        fireEvent.keyDown(outsideBtn, { ...scenario.matchInit, bubbles: true, cancelable: true });
        expect(mocks.clearPty).toHaveBeenCalledTimes(3);
        expect(useAppStore.getState().commandPaletteOpen).toBe(true);

        rightView.unmount();

        // 2. BottomDock host (visible) also routes Mod+K cleanly to clear-active-terminal without CommandPalette.
        mocks.instances.length = 0;
        mocks.list.mockResolvedValue([pty("conv-a", "term-bottom")]);
        useAppStore.setState({
          defaultTerminalLocation: "bottom",
          dockCollapsed: false,
          activeBottomTab: "terminal",
          rightPanelOpen: false,
          commandPaletteOpen: false,
          activeTerminalSessionId: "term-bottom",
          terminalSessions: [],
        });

        const bottomView = render(
          <>
            <ShortcutHarness />
            <BottomDock />
          </>,
        );
        await waitFor(() => expect(
          mocks.instances.some(item => item.host?.dataset.terminalSession === "term-bottom" && item.keyHandler && item.host.querySelector("pre")),
        ).toBe(true));
        const bottomTerm = mocks.instances.find(item => item.host?.dataset.terminalSession === "term-bottom")!;
        const bottomPre = bottomTerm.host!.querySelector("pre") as HTMLElement;
        bottomPre.focus();
        const bottomClear = terminalKey(bottomTerm, scenario.matchInit);
        expect(bottomClear.result).toBe(false);
        expect(bottomClear.event.defaultPrevented).toBe(true);
        await waitFor(() => expect(mocks.clearPty).toHaveBeenLastCalledWith("term-bottom", "conv-a"));
        expect(mocks.clearPty).toHaveBeenCalledTimes(4);
        expect(useAppStore.getState().commandPaletteOpen).toBe(false);
        expect(mocks.write).not.toHaveBeenCalled();
        expect(useAppStore.getState().conversationId).toBe("conv-a");
        expect(useAppStore.getState().draft).toBe(`keep-terminal-draft-${scenario.platform}`);
        bottomView.unmount();
      }
    } finally {
      mocks.platform = "darwin";
    }
  });

  it("AUDIT261204-TERMINAL-08: forwards desktop shellProfile to PTY spawn, prevents Web split collapse before terminal.created, and targets secondary split pane for focus/drop/context-menu", async () => {
    // 1. Desktop shellProfile forwarding via TerminalShellProfilePicker
    mocks.list.mockResolvedValue([pty("conv-a", "term-a")]);
    mocks.spawn.mockResolvedValueOnce(pty("conv-a", "term-zsh"));
    const desktopView = render(<TerminalPanel />);
    try {
      await terminalFor("term-a");
      fireEvent.click(screen.getByRole("button", { name: "选择终端配置" }));
      const bashItem = await screen.findByRole("menuitem", { name: /bash/i });
      fireEvent.click(bashItem);
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledWith("C:/conv-a", "conv-a", { shellProfile: "bash" }));
      const secondaryTerm = await terminalFor("term-zsh");

      // Split desktop view into primary (term-split-primary) + secondary (term-zsh) and test secondary pane focus/drop/context-menu.
      mocks.spawn.mockResolvedValueOnce(pty("conv-a", "term-split-primary"));
      fireEvent.click(screen.getByRole("button", { name: "分屏终端" }));
      const primaryTerm = await terminalFor("term-split-primary");
      expect(primaryTerm.host?.dataset.splitPane).toBe("primary");
      expect(secondaryTerm.host?.dataset.splitPane).toBe("secondary");

      // Clicking the secondary pane focuses secondary (never snaps back to old primary)
      const prevPrimaryFocus = primaryTerm.focusCalls;
      const prevSecondaryFocus = secondaryTerm.focusCalls;
      fireEvent.mouseDown(secondaryTerm.host!.querySelector("pre")!);
      expect(secondaryTerm.focusCalls).toBeGreaterThan(prevSecondaryFocus);
      expect(primaryTerm.focusCalls).toBe(prevPrimaryFocus);

      // Re-identify secondary pane after focus swap (now term-split-primary is secondary)
      const nowSecondaryHost = primaryTerm.host!;
      expect(nowSecondaryHost.dataset.splitPane).toBe("secondary");

      // Dropping a file onto the secondary pane writes strictly to the secondary session
      mocks.write.mockClear();
      fireEvent.drop(nowSecondaryHost, {
        dataTransfer: {
          types: ["Files"],
          files: [{ path: "C:/conv-a/src/app.ts", name: "app.ts" }],
          getData: () => "",
        },
      });
      expect(mocks.write).toHaveBeenCalledWith("term-split-primary", expect.stringContaining("src/app.ts"), "conv-a");

      // Right-clicking secondary pane with selection opens ContextMenu and copies secondary selection (not primary)
      primaryTerm.selectionText = "SECONDARY_ERR_LINE";
      secondaryTerm.selectionText = "PRIMARY_UNRELATED";
      fireEvent.contextMenu(nowSecondaryHost, { clientX: 120, clientY: 140 });
      const copyItem = await screen.findByRole("menuitem", { name: /复制|Copy/ });
      fireEvent.click(copyItem);
      await waitFor(() => expect(mocks.clipboardWrite).toHaveBeenCalledWith("SECONDARY_ERR_LINE"));
    } finally {
      desktopView.unmount();
    }

    // 2. Web mode split must NOT collapse when terminal.create command.result resolves before terminal.created WS event arrives
    mocks.native = false;
    mocks.instances.length = 0;
    mocks.awaitResult.mockResolvedValue({ type: "command.result", level: "success" });
    useAppStore.setState({
      conversationId: "conv-a",
      workingDirectory: "C:/conv-a",
      terminalSessions: [
        { id: "web-term-1", conversationId: "conv-a", pid: 101, shell: "/bin/bash", cwd: "C:/conv-a", status: "running", terminalMode: "pty" },
      ],
      activeTerminalSessionId: "web-term-1",
    });
    const webView = render(<TerminalPanel />);
    try {
      await terminalFor("web-term-1");
      fireEvent.click(screen.getByRole("button", { name: "分屏终端" }));
      await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "terminal.create" }), "terminal.create"));
      // Flush microtasks/renders while terminal.created has NOT arrived yet — split must remain armed.
      await act(async () => { await Promise.resolve(); });
      // Now delayed terminal.created arrives from WS.
      act(() => {
        useAppStore.getState().upsertTerminalSession({
          id: "web-term-2",
          conversationId: "conv-a",
          pid: 102,
          shell: "/bin/bash",
          cwd: "C:/conv-a",
          status: "running",
          terminalMode: "pty",
        });
      });
      await waitFor(() => {
        const splitBtn = screen.getByRole("button", { name: "关闭分屏" });
        expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
      });
      expect(useAppStore.getState().activeTerminalSessionId).toBe("web-term-2");
    } finally {
      webView.unmount();
      mocks.native = true;
    }
  });

  it("AUDIT261204-PERF-12: bounds output with amortized BoundedTerminalBuffer, batches burst output on consumer side, acks PTY backpressure, and detects dev servers", async () => {
    // Unit check for amortized ring buffer
    const ring = new BoundedTerminalBuffer(100, 160, 8);
    for (let i = 0; i < 30; i += 1) ring.append(`CHUNK_${String(i).padStart(2, "0")}_1234567890`);
    expect(ring.length).toBeLessThanOrEqual(100);
    expect(ring.read()).toContain("CHUNK_29_1234567890");
    expect(ring.read().length).toBe(100);

    mocks.list.mockResolvedValue([pty("conv-a", "term-a")]);
    const view = render(<TerminalPanel />);
    try {
      const term = await terminalFor("term-a");
      mocks.renderOutput.mockClear();
      mocks.ackOutput.mockClear();

      // Emit a burst of 25 rapid chunks within one frame window
      let cursor = 20;
      act(() => {
        for (let i = 0; i < 25; i += 1) {
          const payload = i === 12 ? `ready at http://localhost:5173/app\r\n` : `line-${i}\r\n`;
          mocks.output!({ sessionId: "term-a", conversationId: "conv-a", data: payload, startCursor: cursor, endCursor: cursor + payload.length });
          cursor += payload.length;
        }
      });

      await waitFor(() => expect(term.content).toContain("line-24"), { timeout: 1500 });
      // Burst was coalesced into far fewer xterm writes than 25 individual chunks
      expect(mocks.renderOutput.mock.calls.length).toBeLessThan(10);
      // Consumer backpressure ack reached desktop bridge with final cursor
      expect(mocks.ackOutput).toHaveBeenCalled();
      expect(mocks.ackOutput.mock.calls.some((call) => call[0] === "term-a" && call[2] === "conv-a")).toBe(true);
      // Batched dev-server scan still detected the Vite server URL
      expect(useAppStore.getState().previewServers.some((server) => server.port === 5173)).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it("AUDIT261204-W10UX-08: shows workspace/worktree mismatch warning with Open New Terminal, multi-root Opt+Number switcher, and full terminal ContextMenu (quote to chat & side chat)", async () => {
    const composerFocusSpy = vi.fn();
    window.addEventListener("composer:focus", composerFocusSpy);

    useAppStore.setState({
      conversationId: "conv-a",
      workingDirectory: "/repo/.worktrees/feat-a",
      conversations: [{
        id: "conv-a",
        title: "conv-a",
        updatedAt: "2026-06-01",
        workspaceRoot: "/repo",
        worktreePath: "/repo/.worktrees/feat-a",
        executionCwd: "/repo/.worktrees/feat-a",
        gitIsolated: true,
      }],
      recentWorkspaces: [{
        path: "/repo",
        name: "repo",
        projectType: "local",
        lastOpened: "2026-06-01",
        sourceFolders: ["/repo/frontend", "/repo/backend"],
      }],
    });

    // Terminal starts outside the worktree (at /outside/other) -> warning banner appears
    mocks.list.mockResolvedValue([{ ...pty("conv-a", "term-a"), cwd: "/outside/other", shell: "/bin/zsh" }]);
    mocks.snapshot.mockResolvedValueOnce({ ...pty("conv-a", "term-a"), cwd: "/outside/other", shell: "/bin/zsh" });
    mocks.spawn.mockResolvedValueOnce({ ...pty("conv-a", "term-wt"), cwd: "/repo/.worktrees/feat-a", shell: "/bin/zsh" });

    const view = render(<TerminalPanel />);
    try {
      const term = await terminalFor("term-a");

      // 1. Workspace/Worktree mismatch warning bar & Open new terminal action
      const warning = await screen.findByTestId("terminal-workspace-warning");
      expect(warning.textContent).toContain("此终端不在与此聊天关联的工作空间内");
      expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "打开新终端" }));
      await waitFor(() => expect(mocks.spawn).toHaveBeenCalledWith("/repo/.worktrees/feat-a", "conv-a"));
      await terminalFor("term-wt");

      // OSC 7 cd to /tmp triggers mismatch warning again, and Dismiss hides it
      act(() => { mocks.oscHandlers.get(7)?.("file://localhost/tmp"); });
      expect(await screen.findByTestId("terminal-workspace-warning")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      expect(screen.queryByTestId("terminal-workspace-warning")).toBeNull();

      // 2. Multi-root source directories hint & Opt/Alt+2 shortcut sends shell cd command
      const rootsHint = screen.getByTestId("terminal-workspace-roots-hint");
      expect(rootsHint.getAttribute("aria-label")).toBe("终端源目录");
      expect(rootsHint.textContent).toContain("源目录");
      expect(rootsHint.textContent).toContain("按 ⌥ Opt + 数字键切换目录");
      expect(rootsHint.textContent).toContain("frontend");
      expect(rootsHint.textContent).toContain("backend");
      expect(screen.queryByRole("button", { name: /收起/ })).toBeNull();
      mocks.write.mockClear();
      const wtTerm = mocks.instances.find((inst) => inst.host?.dataset.terminalSession === "term-wt")!;
      // Only event.code Digit[1-9] with Alt (no Shift/IME) is accepted; bare digits pass through.
      const bareDigit = terminalKey(wtTerm, { key: "2", altKey: true });
      expect(bareDigit.result).toBe(true);
      const shifted = terminalKey(wtTerm, { key: "™", code: "Digit2", altKey: true, shiftKey: true });
      expect(shifted.result).toBe(true);
      const composing = terminalKey(wtTerm, { key: "Process", code: "Digit2", altKey: true, keyCode: 229 });
      expect(composing.result).toBe(true);
      expect(mocks.write).not.toHaveBeenCalled();
      const shortcut = terminalKey(wtTerm, { key: "™", code: "Digit2", altKey: true });
      expect(shortcut.result).toBe(false);
      expect(mocks.write).toHaveBeenCalledWith("term-wt", `${formatShellChangeDirectoryCommand("/bin/zsh", "/repo/backend")}\r`, "conv-a");
      // The first shortcut interaction disables Opt+Number and hides the hint (Codex 570327 Z/G).
      await waitFor(() => expect(screen.queryByTestId("terminal-workspace-roots-hint")).toBeNull());
      mocks.write.mockClear();
      const afterInteraction = terminalKey(wtTerm, { key: "™", code: "Digit2", altKey: true });
      expect(afterInteraction.result).toBe(true);
      expect(mocks.write).not.toHaveBeenCalled();

      // 3. ContextMenu quote to chat & ask in side chat (no silent swallow on right-click with selection)
      wtTerm.selectionText = "TypeError: cannot read property 'id' of undefined";
      fireEvent.contextMenu(wtTerm.host!, { clientX: 80, clientY: 90 });
      const quoteChatItem = await screen.findByRole("menuitem", { name: "引用到聊天" });
      fireEvent.click(quoteChatItem);
      expect(useAppStore.getState().quotedMessage?.content).toBe("TypeError: cannot read property 'id' of undefined");
      expect(composerFocusSpy).toHaveBeenCalled();

      fireEvent.contextMenu(wtTerm.host!, { clientX: 80, clientY: 90 });
      const quoteSideItem = await screen.findByRole("menuitem", { name: "在侧聊中提问" });
      fireEvent.click(quoteSideItem);
      expect(useAppStore.getState().sideChatOpen).toBe(true);
      expect(useAppStore.getState().sideChatPendingContext?.text).toBe("TypeError: cannot read property 'id' of undefined");
      expect(term).toBeTruthy();
    } finally {
      window.removeEventListener("composer:focus", composerFocusSpy);
      view.unmount();
    }
  });

  it("F79: hides the source-directory hint and disables Opt+Number after the user types in the terminal session", async () => {
    useAppStore.setState({
      conversationId: "conv-a",
      workingDirectory: "/repo",
      conversations: [{ id: "conv-a", title: "conv-a", updatedAt: "2026-06-01", workspaceRoot: "/repo", executionCwd: "/repo" }],
      recentWorkspaces: [{
        path: "/repo", name: "repo", projectType: "local", lastOpened: "2026-06-01",
        sourceFolders: ["/repo/frontend", "/repo/backend"],
      }],
    });
    mocks.list.mockResolvedValue([{ ...pty("conv-a", "term-a"), cwd: "/repo", shell: "/bin/zsh" }]);
    mocks.snapshot.mockResolvedValueOnce({ ...pty("conv-a", "term-a"), cwd: "/repo", shell: "/bin/zsh" });
    const view = render(<TerminalPanel />);
    try {
      const term = await terminalFor("term-a");
      expect(screen.getByTestId("terminal-workspace-roots-hint")).toBeTruthy();
      mocks.write.mockClear();
      act(() => { term.input!("ls"); });
      expect(mocks.write).toHaveBeenCalledWith("term-a", "ls", "conv-a");
      await waitFor(() => expect(screen.queryByTestId("terminal-workspace-roots-hint")).toBeNull());
      mocks.write.mockClear();
      const afterTyping = terminalKey(term, { key: "™", code: "Digit2", altKey: true });
      expect(afterTyping.result).toBe(true);
      expect(mocks.write).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      view.unmount();
    }
  });
});
