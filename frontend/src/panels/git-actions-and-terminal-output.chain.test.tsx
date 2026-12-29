// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { useAppStore } from "../stores";
import { DiffPanel } from "./DiffPanel";
import { TerminalPanel, mergeTerminalOutputByCursor, type TerminalPanelHandle } from "./TerminalPanel";
import { handleCommandResultEvent } from "../chat/command-result-events";
import { handlePeripheralEvent } from "../chat/peripheral-events";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import type { ServerEvent } from "../protocol/events";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { clearGitReviewSelection } from "../chat/diff/git-review-selection";

const runtime = vi.hoisted(() => ({
  receive: null as ((event: unknown) => void) | null,
  terminal: null as { text: string } | null,
}));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ subscribe: (handler: (event: unknown) => void) => {
  runtime.receive = handler;
  return () => { runtime.receive = null; };
} }) }));
vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../chat/diff/git-review-options", () => ({ readGitReviewOptions: vi.fn(async () => ({
  is_git_repo: true, current_branch: "feature", default_base_branch: null, branches: [],
  merge_base_sha: null, commits: [], comparison_status: "expected", reason: "default_branch_unavailable",
})) }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => false, desktop: () => null, runtime: () => undefined }));
vi.mock("../components/MonacoDiffView", () => ({ MonacoDiffView: () => null }));
vi.mock("../lib/monaco-colorize", () => ({
  useColorizedLines: () => [], extractFilePathFromDiff: () => "", guessLanguageFromPath: () => "text",
}));
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  text = "";
  cols = 80;
  rows = 24;
  options = {};
  constructor() { runtime.terminal = this; }
  reset() { this.text = ""; }
  clear() { this.text = ""; }
  write(data: string) { this.text += data; }
  writeln(data: string) { this.text += data + "\r\n"; }
  open() {}
  loadAddon() {}
  onData() {}
  onTitleChange() { return { dispose() {} }; }
  dispose() {}
  focus() {}
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

const terminalSnapshot = (output: string, start: number, end: number): ServerEvent => ({
  type: "terminal.snapshot", session_id: "term-one", conversation_id: "owner",
  terminal_mode: "pipe", output, output_start_cursor: start, output_end_cursor: end,
});
const terminalChunk = (data: string, start: number, end: number, owner = "owner") => ({
  type: "terminal.output", session_id: "term-one", conversation_id: owner,
  data, start_cursor: start, end_cursor: end,
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem("last-explicit-review-diff-filter", JSON.stringify("unstaged"));
  clearGitReviewSelection("owner");
  runtime.terminal = null;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(async (_command, command) => ({
    type: "command.result", command, level: "success", message: "",
  }));
  useAppStore.setState({
    conversationId: "owner", workingDirectory: "C:/audit", messages: [], diffReview: null,
    gitChanges: { workingTree: [{ path: "file.txt", patch: "", additions: 1, deletions: 0 }], staged: [], untracked: [], loading: false,
      comparison: { source: "unstaged", loading: false, status: "success",
        files: [{ path: "file.txt", patch: "", additions: 1, deletions: 0 }],
        snapshot: { source: "unstaged", generation: "file-mode-displayed-1", conversationId: "owner", workspaceRoot: "C:/audit", hideWhitespace: false } } },
    requestGitChanges: vi.fn(), requestGitComparison: vi.fn(), terminalSnapshots: {}, activeTerminalSessionId: "term-one",
    terminalSessions: [{ id: "term-one", conversationId: "owner", shell: "sh", cwd: "C:/audit", status: "running", terminalMode: "pipe" }],
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Git actions and terminal output", () => {
  it("surfaces Git action errors and unlocks the same button for a retry", async () => {
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({
      type: "command.result", command: "diff.git_stage_file", level: "error", message: "index.lock exists",
    });
    render(<DiffPanel />);
    const stage = screen.getByRole("button", { name: "暂存 file.txt" }) as HTMLButtonElement;
    fireEvent.click(stage);
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("index.lock exists", "error", 5000));
    expect(stage.disabled).toBe(false);
    fireEvent.click(stage);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "diff.git_stage_file", path: "file.txt", source: "unstaged", snapshot_generation: "file-mode-displayed-1",
      conversation_id: "owner", workspace: "C:/audit",
    }), "diff.git_stage_file", { silent: true });
  });

  it("only settles the loading query whose command id failed", () => {
    useAppStore.setState((state) => ({ gitChanges: { ...state.gitChanges, loading: true, workingTreeRequestId: "current-query" } }));
    const error: ServerEvent = { type: "command.result", command: "diff.git_working_tree", level: "error", message: "not a repository", client_command_id: "old-query", conversation_id: "owner", workspace_root: "C:/audit" };
    handleCommandResultEvent(error);
    expect(useAppStore.getState().gitChanges.loading).toBe(true);
    handleCommandResultEvent({ ...error, client_command_id: "current-query", workspace_root: "C:/foreign" });
    expect(useAppStore.getState().gitChanges.loading).toBe(true);
    handleCommandResultEvent({ ...error, client_command_id: "current-query" });
    expect(useAppStore.getState().gitChanges.loading).toBe(false);
    expect(useAppStore.getState().gitChanges.error).toBe("not a repository");
    expect(pushToast).toHaveBeenCalledWith("not a repository", "error", 5000);
  });

  it("appends identical post-snapshot output while ignoring stale owner and repeated cursor", async () => {
    handlePeripheralEvent(terminalSnapshot("tick\r\n", 0, 6));
    render(<TerminalPanel />);
    await waitFor(() => expect(runtime.terminal?.text).toBe("tick\r\n"));
    act(() => runtime.receive?.(terminalChunk("tick\r\n", 6, 12)));
    expect(runtime.terminal?.text).toBe("tick\r\ntick\r\n");
    act(() => runtime.receive?.(terminalChunk("tick\r\n", 6, 12)));
    act(() => runtime.receive?.(terminalChunk("foreign", 12, 19, "different-owner")));
    expect(runtime.terminal?.text).toBe("tick\r\ntick\r\n");
  });

  it("merges a snapshot arriving after a matching live chunk by cursor", async () => {
    render(<TerminalPanel />);
    await waitFor(() => expect(runtime.receive).not.toBeNull());
    await waitFor(() => expect(runtime.terminal).not.toBeNull());
    act(() => runtime.receive?.(terminalChunk("tick\r\n", 6, 12)));
    act(() => handlePeripheralEvent(terminalSnapshot("tick\r\n", 0, 6)));
    await waitFor(() => expect(runtime.terminal?.text).toBe("tick\r\ntick\r\n"));
    act(() => handlePeripheralEvent(terminalSnapshot("tick\r\n", 0, 6)));
    expect(runtime.terminal?.text).toBe("tick\r\ntick\r\n");
  });

  it("replaces a disconnected suffix and its notice when a full snapshot fills the gap", async () => {
    handlePeripheralEvent(terminalSnapshot("tick\r\n", 0, 6));
    render(<TerminalPanel />);
    await waitFor(() => expect(runtime.terminal?.text).toBe("tick\r\n"));
    act(() => runtime.receive?.(terminalChunk("tick\r\n", 12, 18)));
    act(() => handlePeripheralEvent(terminalSnapshot("tick\r\ntock\r\ntick\r\n", 0, 18)));
    await waitFor(() => expect(runtime.terminal?.text).toBe("tick\r\ntock\r\ntick\r\n"));
  });

  it.each(["native-menu", "panel-handle"] as const)("keeps post-clear output that arrived before the clear result (%s)", async route => {
    handlePeripheralEvent(terminalSnapshot("tick\r\n", 0, 6));
    let completeClear!: (value: Awaited<ReturnType<typeof sendClientCommandAwaitResult>>) => void;
    vi.mocked(sendClientCommandAwaitResult).mockImplementation(async (_command, command) => {
      if (command === "terminal.clear") return new Promise((resolve) => { completeClear = resolve; });
      return { type: "command.result", command, level: "success", message: "" };
    });
    const terminalRef = createRef<TerminalPanelHandle>();
    render(<TerminalPanel ref={terminalRef} />);
    await waitFor(() => expect(runtime.terminal?.text).toBe("tick\r\n"));
    let clearing: Promise<void> | undefined;
    act(() => {
      if (route === "native-menu") {
        screen.getByRole("tab", { selected: true }).focus();
        window.dispatchEvent(new Event("clear-active-terminal"));
      } else {
        clearing = terminalRef.current!.clear();
      }
    });
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: "terminal.clear", session_id: "term-one", conversation_id: "owner", workspace_root: "C:/audit",
    }), "terminal.clear");
    act(() => runtime.receive?.(terminalChunk("next", 6, 10)));
    await act(async () => {
      completeClear({ type: "command.result", command: "terminal.clear", level: "success", message: "", data: { output_cursor: 6 } });
      await clearing;
    });
    await waitFor(() => expect(runtime.terminal?.text).toBe("next"));
  });

  it("uses UTF-16 offsets and rejects malformed cursor spans at the protocol boundary", () => {
    expect(normalizeInboundServerEvent(terminalChunk("😀", 0, 2))).not.toBeNull();
    expect(normalizeInboundServerEvent(terminalChunk("😀", 0, 1))).toBeNull();
    expect(mergeTerminalOutputByCursor("😀", 0, 2, "😀😀", 4)).toEqual({ output: "😀😀", endCursor: 4 });
    expect(mergeTerminalOutputByCursor("old", 0, 3, "", 3)).toEqual({ output: "", endCursor: 3 });
  });
});
