/* @vitest-environment jsdom */

import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { TerminalPanel } from "./TerminalPanel";
import { consumeTerminalTask, requestTerminalTask } from "../lib/workspace-tasks";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  return {
    list: vi.fn(),
    snapshot: vi.fn(),
    spawn: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    clearPty: vi.fn(),
    restart: vi.fn(),
    ackExit: vi.fn(),
  };
});

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ subscribe: () => () => {} }) }));
vi.mock("../desktop/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../desktop/runtime")>()),
  isDesktop: () => true,
  desktop: () => ({
    preferences: sidebarWidthHost,
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    pty: {
      onData: () => () => {},
      onExit: () => () => {},
    },
  }),
  ptyList: mocks.list,
  ptySnapshot: mocks.snapshot,
  ptySpawn: mocks.spawn,
  ptyRestart: mocks.restart,
  ptyClear: mocks.clearPty,
  ptyWrite: mocks.write,
  ptyResize: mocks.resize,
  ptyKill: mocks.kill,
  ptyAckExit: mocks.ackExit,
}));
vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../protocol/ws-outbox")>()),
  sendClientCommand: vi.fn(),
  sendClientCommandAwaitResult: vi.fn(),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    buffer = { active: { viewportY: 0, baseY: 0 } };
    clear() {}
    reset() {}
    write(_d: string, cb?: () => void) { cb?.(); }
    writeln() {}
    onData() {}
    onTitleChange() {}
    loadAddon() {}
    open(host: HTMLElement) { host.appendChild(document.createElement("pre")); }
    dispose() {}
    focus() {}
    attachCustomKeyEventHandler() {}
    getSelection() { return ""; }
    hasSelection() { return false; }
    clearSelection() {}
    scrollToLine() {}
    scrollToBottom() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    activate() {}
    fit() {}
  },
}));

describe("TerminalPanel task isolation and ownership (E04, E05)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    consumeTerminalTask();
    mocks.snapshot.mockResolvedValue({ data: "", cursor: 0 });
    mocks.write.mockResolvedValue(undefined);
    mocks.resize.mockResolvedValue(undefined);
    mocks.list.mockResolvedValue([
      {
        sessionId: "user-pty-1",
        conversationId: "conv-a",
        pid: 101,
        shell: "/bin/zsh",
        cwd: "/tmp/workspace-a",
        status: "running",
      },
    ]);
    mocks.spawn.mockResolvedValue({
      sessionId: "task-pty-2",
      conversationId: "conv-a",
      pid: 202,
      shell: "/bin/zsh",
      cwd: "/tmp/workspace-a/sub",
      status: "running",
    });

    useAppStore.setState({
      workingDirectory: "/tmp/workspace-a",
      conversationId: "conv-a",
      terminalOpen: true,
      terminalSessions: [
        {
          id: "user-pty-1",
          conversationId: "conv-a",
          pid: 101,
          shell: "/bin/zsh",
          cwd: "/tmp/workspace-a",
          status: "running",
          createdAt: Date.now(),
          terminalMode: "pty",
          sessionKind: "user",
        },
      ],
      activeTerminalSessionId: "user-pty-1",
    });
  });

  afterEach(() => {
    cleanup();
    consumeTerminalTask();
  });

  it("spawns a dedicated task-owned terminal instead of injecting into the user's interactive terminal (E05)", async () => {
    render(
      <LanguageProvider locale="zh-CN">
        <TerminalPanel visible />
      </LanguageProvider>,
    );

    await waitFor(() => {
      expect(mocks.list).toHaveBeenCalled();
    });

    act(() => {
      requestTerminalTask({
        id: "vscode:build",
        label: "build",
        command: "npm run build",
        executionCommand: "cd '/tmp/workspace-a/sub' && npm run build",
        cwd: "/tmp/workspace-a/sub",
        workspaceRoot: "/tmp/workspace-a",
        conversationId: "conv-a",
        createdAt: Date.now(),
      });
    });

    await waitFor(() => {
      expect(mocks.spawn).toHaveBeenCalledWith("/tmp/workspace-a/sub", "conv-a");
    });

    await waitFor(() => {
      expect(mocks.write).toHaveBeenCalledWith(
        "task-pty-2",
        "cd '/tmp/workspace-a/sub' && npm run build\r",
        "conv-a",
      );
    });

    // The user's interactive PTY must NEVER have received the task command.
    expect(mocks.write).not.toHaveBeenCalledWith("user-pty-1", expect.anything());
    const taskSession = useAppStore.getState().terminalSessions.find((s) => s.id === "task-pty-2");
    expect(taskSession?.sessionKind).toBe("task");
    expect(taskSession?.taskLabel).toBe("build");
  });

  it("discards a queued task request if workspace or conversation changed before execution (E04)", async () => {
    // Enqueue a task for workspace-a / conv-a, then switch to workspace-b / conv-b before TerminalPanel mounts.
    requestTerminalTask({
      id: "npm:deploy-a",
      label: "npm: deploy-a",
      command: "npm run deploy-a",
      executionCommand: "npm run deploy-a",
      cwd: "/tmp/workspace-a",
      workspaceRoot: "/tmp/workspace-a",
      conversationId: "conv-a",
      createdAt: Date.now(),
    });

    mocks.list.mockResolvedValue([
      {
        sessionId: "user-pty-b",
        conversationId: "conv-b",
        pid: 303,
        shell: "/bin/zsh",
        cwd: "/tmp/workspace-b",
        status: "running",
      },
    ]);
    useAppStore.setState({
      workingDirectory: "/tmp/workspace-b",
      conversationId: "conv-b",
      terminalSessions: [
        {
          id: "user-pty-b",
          conversationId: "conv-b",
          pid: 303,
          shell: "/bin/zsh",
          cwd: "/tmp/workspace-b",
          status: "running",
          createdAt: Date.now(),
          terminalMode: "pty",
          sessionKind: "user",
        },
      ],
      activeTerminalSessionId: "user-pty-b",
    });

    render(
      <LanguageProvider locale="zh-CN">
        <TerminalPanel visible />
      </LanguageProvider>,
    );

    await waitFor(() => {
      expect(mocks.list).toHaveBeenCalled();
    });
    await new Promise((r) => setTimeout(r, 200));

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
