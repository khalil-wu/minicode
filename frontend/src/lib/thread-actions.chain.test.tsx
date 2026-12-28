// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { send: vi.fn(), remove: vi.fn(), prompt: vi.fn(), confirm: vi.fn(), copy: vi.fn(), toast: vi.fn() };
});
vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: mocks.send,
  sendConversationDeleteCommand: mocks.remove,
  commandResultSucceeded: (result: { level: string }) => result.level === "success",
}));
vi.mock("../overlays/DialogService", () => ({ showPrompt: mocks.prompt, showConfirm: mocks.confirm }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("./clipboard", () => ({ copyText: mocks.copy }));

import { useAppStore } from "../stores";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useDesktopEvents } from "../hooks/useDesktopEvents";
import { archiveSchedules, watchArchiveSchedules } from "./archive-confirmation";
import { publishSchedulerChange } from "./automations-navigation";
import { DEFAULT_SHORTCUT_BINDINGS } from "./keyboard-shortcuts";
import { canExecuteThreadAction, captureThreadActionOwner, executeThreadAction, THREAD_ACTION_EVENTS } from "./thread-actions";
import { automaticReadHolds } from "../chat/thread-read-state";
import { LS } from "../stores/shared-helpers";
import { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } from "../composer/queued-message-undo";

const KeyboardHarness = () => { useKeyboardShortcuts(); return null; };
const DesktopHarness = () => { useDesktopEvents(); return null; };
const key = (letter: string, modifier: "alt" | "shift" = "alt", target: EventTarget = window) => {
  const event = new KeyboardEvent("keydown", { key: letter, code: `Key${letter.toUpperCase()}`, ctrlKey: true,
    altKey: modifier === "alt", shiftKey: modifier === "shift", bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};
const sixKeys = (target: EventTarget = window) => {
  key("r", "alt", target); key("p", "alt", target); key("a", "shift", target);
  key("l", "alt", target); key("c", "shift", target); key("s", "alt", target);
};

beforeEach(() => {
  vi.clearAllMocks();
  window.__MINICODE_RUNTIME__ = undefined;
  mocks.send.mockResolvedValue({ type: "command.result", level: "success", data: {} });
  mocks.remove.mockResolvedValue(true);
  mocks.prompt.mockResolvedValue("Renamed A");
  mocks.confirm.mockResolvedValue(true);
  mocks.copy.mockResolvedValue(true);
  useAppStore.setState({
    shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS }, appMode: "cowork", conversationId: "A", pendingConversationSwitchId: null,
    activeConversationDraftId: null,
    conversations: [
      { id: "A", title: "Chat A", workspaceRoot: "C:/project/A", executionCwd: "C:/execution/A", updatedAt: "today", readState: { firstUnread: null, revision: "read-A" } },
      { id: "B", title: "Chat B", workspaceRoot: "C:/project/B", updatedAt: "today" },
    ],
    workingDirectory: "C:/visible", permissionMode: "confirm", isConnected: false, isStreaming: true, conversationStreaming: { A: true },
    messages: [{ id: "a-user", role: "user", content: "Inspect A", timestamp: 1 }], conversationMessages: {}, conversationHistoryPages: {},
    draft: "Retain main draft", sideChats: {}, activeSideChatId: null, sideChatOpen: false,
    rightPanelOpen: false, rightStackTab: "tasks", rightStackTabLocked: false,
    commandPaletteOpen: false, settingsOpen: false, shortcutsHelpOpen: false, quickOpenVisible: false, skillsMarketplaceOpen: false,
    projectsOpen: false, liveArtifactsOpen: false, agentEditorOpen: false,
  });
  automaticReadHolds.clear();
});
afterEach(() => { cleanup(); resetQueuedMessageHistoryForTests(); window.__MINICODE_RUNTIME__ = undefined; localStorage.removeItem(LS.shortcutBindings); });

const expectSixActions = async () => {
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(3));
  expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.rename", conversation_id: "A", title: "Renamed A" }, "conversation.rename");
  expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.pin.set", conversation_id: "A", pinned: true }, "conversation.pin.set");
  expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.archive", conversation_id: "A", archived: true, archive_navigation: "home" }, "conversation.archive");
  expect(mocks.confirm).toHaveBeenCalledOnce();
  expect(mocks.copy).toHaveBeenCalledWith("minicode://conversation?conversation_id=A", "复制深度链接");
  expect(mocks.copy).toHaveBeenCalledWith("C:/execution/A", "工作区路径");
  const state = useAppStore.getState();
  expect(state.sideChats[state.activeSideChatId!]).toMatchObject({ parentConversationId: "A", workspaceRoot: "C:/execution/A", permissionMode: "confirm" });
  expect(state).toMatchObject({ conversationId: "A", draft: "Retain main draft", isStreaming: true });
  expect(state.conversations[0]).toMatchObject({ title: "Chat A" });
  expect(state.conversations[0].pinned).not.toBe(true);
  expect(state.conversations[0].archived).not.toBe(true);
};

describe("Source chat shortcut execution", () => {
  it.each(["chat", "cowork", "code"] as const)("executes all six configured actions in %s through real commands and captured owners", async appMode => {
    useAppStore.setState({ appMode });
    render(<KeyboardHarness />);
    sixKeys();
    await expectSixActions();
    expect(useAppStore.getState().appMode).toBe(appMode);
  });

  it("keeps the rename prompt attached to A when selection changes before submission", async () => {
    let finish!: (title: string) => void;
    mocks.prompt.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
    render(<KeyboardHarness />);
    key("r");
    expect(mocks.prompt).toHaveBeenCalledWith(expect.objectContaining({ defaultValue: "Chat A", allowEmpty: true }));
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project/B", draft: "Retain B draft" }));
    await act(async () => finish("Renamed A later"));
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.rename", conversation_id: "A", title: "Renamed A later" }, "conversation.rename");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "Retain B draft" });
  });

  it("ignores a late header confirmation for A after B becomes active", async () => {
    let finish!: (confirmed: boolean) => void;
    mocks.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    render(<KeyboardHarness />);
    key("a", "shift");
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "停止并归档此聊天？", danger: true }));
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project/B", draft: "Retain B draft", isStreaming: false }));
    await act(async () => finish(true));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "Retain B draft" });
  });

  it.each(["session", "host", "generation", "window"])("rejects an old %s even when the replacement has the same conversation id", async change => {
    const socket = await import("../hooks/useWebSocket");
    const current = { sessionId: "one", send: vi.fn(), close: vi.fn(), reconnect: vi.fn(), subscribe: vi.fn() };
    const connection = vi.spyOn(socket, "getWebSocket").mockReturnValue(current);
    const host = { id: "alpha", generation: "v1", displayName: "Alpha", kind: "ssh" as const, platform: "linux", home: "/tmp/alpha" };
    window.__MINICODE_RUNTIME__ = { remoteHost: host, windowInstanceId: "first" };
    try {
      const owner = captureThreadActionOwner()!;
      let answer!: (confirmed: boolean) => void;
      mocks.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }));
      const pending = executeThreadAction("archiveThread", owner);
      if (change === "session") current.sessionId = "two";
      if (change === "host") host.id = "beta";
      if (change === "generation") host.generation = "v2";
      if (change === "window") window.__MINICODE_RUNTIME__!.windowInstanceId = "second";
      answer(true);
      await pending;
      await executeThreadAction("archiveThread", owner);
      expect(mocks.confirm).toHaveBeenCalledOnce();
      expect(mocks.send).not.toHaveBeenCalled();
      expect(dispatchQueuedMessageHistory("undo")).toBe(false);
      await executeThreadAction("archiveThread", captureThreadActionOwner()!);
      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.archive", conversation_id: "A", archived: true, archive_navigation: "home" }, "conversation.archive");
      expect(useAppStore.getState().draft).toBe("Retain main draft");
    } finally { connection.mockRestore(); }
  });

  it("closes the old dialog when another window archives the selected chat", async () => {
    const { showConfirm } = await vi.importActual<typeof import("../overlays/DialogService")>("../overlays/DialogService");
    mocks.confirm.mockImplementation(showConfirm);
    render(<KeyboardHarness />);
    act(() => { key("a", "shift"); });
    const dialog = await screen.findByRole("dialog");
    act(() => useAppStore.setState({ conversations: useAppStore.getState().conversations.filter(chat => chat.id !== "A") }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  });

  it("discards a late schedule list and invalidates a live warning across host changes", async () => {
    const { showConfirm } = await vi.importActual<typeof import("../overlays/DialogService")>("../overlays/DialogService");
    mocks.confirm.mockImplementation(showConfirm);
    useAppStore.setState({ isConnected: true, isStreaming: false, conversationStreaming: {} });
    let release!: () => void;
    mocks.send.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { level: "success", data: { tasks: [{ name: "local", kind: "heartbeat", conversation_id: "A" }] } };
    });
    const stop = watchArchiveSchedules();
    try {
      render(<DesktopHarness />);
      fireEvent(window, new Event("archive-thread"));
      const dialog = await screen.findByRole("dialog");
      window.__MINICODE_RUNTIME__ = { remoteHost: { id: "new", generation: "1", displayName: "Remote", kind: "ssh", platform: "linux", home: "/tmp/remote" } };
      await act(async () => release());
      expect(archiveSchedules()).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "归档" }));
      expect(dialog.isConnected).toBe(false);
      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list", { silent: true });
      expect(dispatchQueuedMessageHistory("undo")).toBe(false);
    } finally { stop(); }
  });

  it.each(["undo", "redo"] as const)("refuses to %s a previous window's archive on another host", async direction => {
    await executeThreadAction("archiveThread", captureThreadActionOwner()!);
    if (direction === "redo") {
      expect(dispatchQueuedMessageHistory("undo")).toBe(true);
      await waitForQueuedMessageHistory();
    }
    const previous = mocks.send.mock.calls.length;
    window.__MINICODE_RUNTIME__ = { remoteHost: { id: "new", generation: "1", displayName: "Remote", kind: "ssh", platform: "linux", home: "/tmp/remote" } };
    expect(dispatchQueuedMessageHistory(direction)).toBe(true);
    await waitForQueuedMessageHistory();
    expect(mocks.send).toHaveBeenCalledTimes(previous);
    expect(mocks.toast).toHaveBeenLastCalledWith(direction === "redo" ? "无法重新归档聊天，请重试。" : "无法取消归档聊天，请重试。", "error");
    expect(dispatchQueuedMessageHistory(direction)).toBe(false);
  });

  it("redoes the captured archive in the background after the reader moves away", async () => {
    await executeThreadAction("archiveThread", captureThreadActionOwner()!);
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await waitForQueuedMessageHistory();
    useAppStore.setState({ conversationId: "B", draft: "B is still editing" });
    expect(dispatchQueuedMessageHistory("redo")).toBe(true);
    await waitForQueuedMessageHistory();
    expect(mocks.send).toHaveBeenLastCalledWith({ type: "conversation.archive", conversation_id: "A", archived: true }, "conversation.archive");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "B is still editing" });
  });

  it("guards shortcut and native archive against pending, failed, stale and refreshed global replies", async () => {
    const { showConfirm } = await vi.importActual<typeof import("../overlays/DialogService")>("../overlays/DialogService");
    mocks.confirm.mockImplementation(showConfirm);
    useAppStore.setState({ isConnected: true, isStreaming: false, conversationStreaming: {} });
    const ack = (tasks: object[]) => ({ type: "command.result", command: "scheduler.list", level: "success", data: { tasks } });
    let release!: () => void;
    mocks.send.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return ack([]);
    }).mockRejectedValueOnce(new Error("scheduler unavailable"));
    const stop = watchArchiveSchedules();
    try {
      render(<><KeyboardHarness /><DesktopHarness /></>);
      act(() => { key("a", "shift"); key("a", "shift"); });
      const dialog = await screen.findByRole("dialog", { name: "归档对话？" });
      const scoped = within(dialog);
      const warning = scoped.getByText("归档还会移除与此聊天关联的所有已安排的任务");
      expect(dialog.textContent).toContain("稍后可在已归档的聊天中找到。");
      expect(document.activeElement).toBe(scoped.getByRole("button", { name: "归档" }));
      await act(async () => publishSchedulerChange());
      await act(async () => release());
      expect(warning.isConnected).toBe(true);
      expect(mocks.toast).not.toHaveBeenCalled();
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(dispatchQueuedMessageHistory("undo")).toBe(false);
      const task = { id: "heartbeat", kind: "heartbeat", conversation_id: "A", name: "A regular task" };
      mocks.send.mockResolvedValueOnce(ack([task]));
      await act(async () => publishSchedulerChange());
      fireEvent(window, new Event("archive-thread"));
      const second = await screen.findByRole("dialog", { name: "要归档聊天并移除已安排的任务吗？" });
      expect(second.querySelector("strong")?.textContent).toBe(task.name);
      // session.restored names the current owner as pending while its
      // conversation.switched projection is still being hydrated.
      act(() => useAppStore.setState({ isConnected: false }));
      expect(second.textContent).toContain("归档还会移除与此聊天关联的所有已安排的任务");
      await act(async () => useAppStore.setState({ pendingConversationSwitchId: "A" }));
      expect(second.isConnected).toBe(true);
      mocks.send.mockResolvedValueOnce(ack([{ ...task, name: "Reconnected task" }]));
      await act(async () => useAppStore.setState({ isConnected: true, pendingConversationSwitchId: null }));
      expect(second.querySelector("strong")?.textContent).toBe("Reconnected task");
      act(() => useAppStore.setState({ pendingConversationSwitchId: "B" }));
      await waitFor(() => expect(second.isConnected).toBe(false));
      expect(mocks.send.mock.calls.filter(([command]) => command.type === "conversation.archive")).toHaveLength(0);
      act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
      fireEvent(window, new Event("archive-thread"));
      const confirm = await screen.findByRole("button", { name: "归档并移除" });
      fireEvent.click(confirm);
      await waitFor(() => expect(mocks.send).toHaveBeenLastCalledWith({ type: "conversation.archive", conversation_id: "A", archived: true, archive_navigation: "home" }, "conversation.archive"));
      act(() => useAppStore.setState({ conversationId: "B", draft: "Keep B draft", isStreaming: true }));
      expect(mocks.send.mock.calls.filter(([command]) => command.type === "conversation.archive")).toHaveLength(1);
      expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "Keep B draft", isStreaming: true });
    } finally { stop(); }
  });

  it("archives without a prompt only for a fresh inventory with no matching heartbeat, and releases the minute timer", async () => {
    vi.useFakeTimers();
    useAppStore.setState({ isConnected: true, isStreaming: false, conversationStreaming: {} });
    const tasks = [{ kind: "cron", conversation_id: "A" }, { kind: "heartbeat", conversation_id: "B" }];
    mocks.send.mockResolvedValue({ type: "command.result", level: "success", data: { tasks } });
    const stop = watchArchiveSchedules();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const owner = captureThreadActionOwner()!;
      await executeThreadAction("archiveThread", owner);
      expect(mocks.confirm).not.toHaveBeenCalled();
      expect(mocks.send).toHaveBeenLastCalledWith({ type: "conversation.archive", conversation_id: "A", archived: true, archive_navigation: "home" }, "conversation.archive");
      mocks.send.mockResolvedValueOnce({ type: "command.result", level: "error", data: { tasks: [] } });
      await vi.advanceTimersByTimeAsync(60_000);
      mocks.confirm.mockResolvedValueOnce(false);
      await executeThreadAction("archiveThread", owner);
      expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "归档对话？", initialFocus: "confirm" }));
      expect(mocks.send).toHaveBeenCalledTimes(3);
    } finally {
      stop();
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
    }
    expect(mocks.send).toHaveBeenCalledTimes(3);
  });

  it("does not send an archive command after the running-owner confirmation is cancelled", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    render(<KeyboardHarness />);
    key("a", "shift");
    await act(async () => {});
    expect(mocks.send).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ isStreaming: true, draft: "Retain main draft" });
  });

  it.each([{ pendingConversationSwitchId: "B" }, { conversationId: "missing" }])("does not act without a canonical owner: %j", state => {
    useAppStore.setState(state);
    render(<KeyboardHarness />);
    sixKeys();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats).toEqual({});
  });

  it("uses edits and explicit removals immediately without invoking the old chord", () => {
    render(<KeyboardHarness />);
    act(() => useAppStore.getState().setShortcutBinding("copyDeeplink", "Mod+Alt+Y"));
    expect(key("l").defaultPrevented).toBe(false);
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(key("y").defaultPrevented).toBe(true);
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("minicode://conversation?conversation_id=A", "复制深度链接");
    act(() => useAppStore.getState().setShortcutBinding("copyDeeplink", ""));
    expect(key("y").defaultPrevented).toBe(false);
    expect(mocks.copy).toHaveBeenCalledOnce();
    expect(useAppStore.getState().draft).toBe("Retain main draft");
  });

  it("creates a new side owner each time and retains the previous side draft and permission", () => {
    render(<KeyboardHarness />);
    key("s");
    const first = useAppStore.getState().activeSideChatId!;
    act(() => {
      useAppStore.getState().setSideChatDraft(first, "Retain side A draft");
      useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project/B", permissionMode: "bypass" });
    });
    key("s");
    const state = useAppStore.getState();
    expect(state.activeSideChatId).not.toBe(first);
    expect(state.sideChats[first]).toMatchObject({ parentConversationId: "A", draft: "Retain side A draft", permissionMode: "confirm" });
    expect(state.sideChats[state.activeSideChatId!]).toMatchObject({ parentConversationId: "B", workspaceRoot: "C:/project/B", permissionMode: "bypass" });
    expect(state.draft).toBe("Retain main draft");
  });

  it("retains archived and child-chat action availability from the existing header", () => {
    useAppStore.setState({ conversations: [{ ...useAppStore.getState().conversations[0], archived: true }] });
    render(<KeyboardHarness />);
    sixKeys();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats).toEqual({});
    expect(mocks.copy).toHaveBeenCalledTimes(2);
    act(() => useAppStore.setState({ conversations: [{ ...useAppStore.getState().conversations[0], archived: false, conversationType: "side_chat" }] }));
    key("p");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reports real command rejection and transport errors without optimistic pin or archive state", async () => {
    mocks.send.mockResolvedValueOnce({ type: "command.result", level: "error", message: "pin denied" });
    render(<KeyboardHarness />);
    key("p");
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("pin denied", "error"));
    mocks.send.mockRejectedValueOnce(new Error("connection lost"));
    key("a", "shift");
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("connection lost", "error"));
    expect(useAppStore.getState().conversations[0].pinned).not.toBe(true);
    expect(useAppStore.getState().conversations[0].archived).not.toBe(true);
    expect(useAppStore.getState().draft).toBe("Retain main draft");
  });

  it("keeps thread mutations out of modal inputs and active shortcut recording", () => {
    useAppStore.setState({ settingsOpen: true, settingsTab: "shortcuts" });
    render(<><button data-shortcut-recording="true">Record</button><KeyboardHarness /></>);
    sixKeys();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats).toEqual({});
  });
});

describe("desktop thread action consumers", () => {
  it("dispatches each actual native command once and uses the edited and removed bindings", () => {
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    render(<KeyboardHarness />);
    sixKeys();
    expect(execute.mock.calls).toEqual([["renameThread"], ["toggleThreadPin"], ["archiveThread"], ["copyDeeplink"], ["copyWorkingDirectory"], ["openSideChat"]]);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
    act(() => useAppStore.getState().setShortcutBinding("copyDeeplink", "Mod+Alt+Y"));
    expect(key("l").defaultPrevented).toBe(false);
    expect(key("y").defaultPrevented).toBe(true);
    expect(execute).toHaveBeenLastCalledWith("copyDeeplink");
    expect(execute).toHaveBeenCalledTimes(7);
    act(() => useAppStore.getState().setShortcutBinding("copyDeeplink", ""));
    expect(key("y").defaultPrevented).toBe(false);
    expect(execute).toHaveBeenCalledTimes(7);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", draft: "Retain main draft" });
  });

  it.each(["settings", "dialog"])("does not dispatch native chat keys from an active %s context", context => {
    const execute = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = { desktop: { menu: { execute } } } as never;
    if (context === "settings") useAppStore.setState({ settingsOpen: true });
    render(<>{context === "dialog" && <div role="dialog"><input aria-label="Dialog input" /></div>}<KeyboardHarness /></>);
    const target = document.querySelector<HTMLInputElement>("input");
    target?.focus();
    sixKeys(target ?? window);
    expect(execute).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
  });

  it("routes all six desktop events through the same owner and actual action chain", async () => {
    render(<DesktopHarness />);
    for (const action of ["rename-thread", "toggle-thread-pin", "archive-thread", "copy-deeplink", "copy-working-directory", "open-side-chat"]) {
      fireEvent(window, new Event(action));
    }
    await expectSixActions();
  });

  it.each(["settings", "dialog"])("keeps all six desktop actions out of an active %s context", context => {
    if (context === "settings") useAppStore.setState({ settingsOpen: true });
    render(<>{context === "dialog" && <div role="dialog"><input aria-label="Dialog input" /></div>}<DesktopHarness /></>);
    document.querySelector<HTMLInputElement>("input")?.focus();
    for (const action of ["rename-thread", "toggle-thread-pin", "archive-thread", "copy-deeplink", "copy-working-directory", "open-side-chat"]) {
      fireEvent(window, new Event(action));
    }
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats).toEqual({});
  });

  it("ignores pending owners and removes the thread action listeners on unmount", () => {
    const { unmount } = render(<DesktopHarness />);
    act(() => useAppStore.setState({ pendingConversationSwitchId: "B" }));
    fireEvent(window, new Event("copy-deeplink"));
    fireEvent(window, new Event("open-side-chat"));
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(useAppStore.getState().sideChats).toEqual({});
    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
    unmount();
    fireEvent(window, new Event("copy-deeplink"));
    expect(mocks.copy).not.toHaveBeenCalled();
  });

  it("captures persisted running metadata even after renderer streaming has stopped", () => {
    useAppStore.setState({ isStreaming: false, conversationStreaming: {},
      conversations: [{ ...useAppStore.getState().conversations[0], sessionStatus: "waiting" }] });
    expect(captureThreadActionOwner()).toMatchObject({ id: "A", workspaceRoot: "C:/execution/A", isRunning: true, permissionMode: "confirm" });
  });
});

describe("new source chat action chains", () => {
  it("copies the actual last complete assistant code block through its physical default chord", async () => {
    useAppStore.setState({ messages: [
      { id: "assistant", role: "assistant", content: "```ts\nconst last = 1;\n```\n```ts\nincomplete", timestamp: 1 },
      { id: "user", role: "user", content: "```ts\nuserText()\n```", timestamp: 2 },
    ] });
    render(<KeyboardHarness />);
    fireEvent.keyDown(window, { key: ":", code: "Semicolon", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("const last = 1;", "代码块", "已复制代码块到剪贴板"));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", draft: "Retain main draft" });
  });

  it.each([false, true])("deletes the captured owner with cleanup determined by real gitIsolated=%s", async gitIsolated => {
    let finish!: (confirmed: boolean) => void;
    mocks.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    useAppStore.setState({ conversations: [{ ...useAppStore.getState().conversations[0], worktreePath: "C:/worktree/A", gitIsolated },
      useAppStore.getState().conversations[1]] });
    const captured = captureThreadActionOwner()!;
    expect(captured).toMatchObject({ id: "A", isWorktree: true, gitIsolated });
    const action = executeThreadAction("deleteChat", captured);
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "删除聊天？", danger: true, confirmLabel: "删除" }));
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project/B", draft: "Retain B draft" }));
    await act(async () => { finish(true); await action; });
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ type: "conversation.delete", conversation_id: "A", cleanup_worktree: gitIsolated });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "Retain B draft" });
    expect(useAppStore.getState().conversations.map(conversation => conversation.id)).toEqual(["A", "B"]);
  });

  it("preserves the owner and unsent content when deletion is cancelled or its existing cleanup fence rejects", async () => {
    const captured = captureThreadActionOwner()!;
    mocks.confirm.mockResolvedValueOnce(false);
    await executeThreadAction("deleteChat", captured);
    expect(mocks.remove).not.toHaveBeenCalled();
    mocks.remove.mockResolvedValueOnce(false);
    await executeThreadAction("deleteChat", captured);
    expect(mocks.remove).toHaveBeenCalledOnce();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", draft: "Retain main draft" });
    expect(useAppStore.getState().conversations.map(conversation => conversation.id)).toEqual(["A", "B"]);
  });

  it("marks A unread with its captured revision and holds automatic reads while its actual acknowledgement is pending", async () => {
    let finish!: (result: unknown) => void;
    mocks.send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<KeyboardHarness />);
    key("u", "shift");
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.read_state.set", conversation_id: "A",
      has_unread_turn: true, expected_revision: "read-A" }, "conversation.read_state.set");
    expect(automaticReadHolds.has("A")).toBe(true);
    expect(useAppStore.getState().conversations[0].readState).toEqual({ firstUnread: null, revision: "read-A" });
    act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/project/B", draft: "Retain B draft" }));
    await act(async () => finish({ type: "command.result", level: "success", data: {
      readState: { firstUnread: { type: "threadStart" }, revision: "read-A-2" }, revision: 2,
    } }));
    expect(useAppStore.getState().conversations[0]).toMatchObject({ hasUnreadTurn: true,
      readState: { firstUnread: { type: "threadStart" }, revision: "read-A-2" } });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "Retain B draft" });
    expect(automaticReadHolds.has("A")).toBe(true);
  });

  it("preserves a newer reader revision and reports the real unread conflict or transport error", async () => {
    const captured = captureThreadActionOwner()!;
    act(() => useAppStore.setState({ conversations: [{ ...useAppStore.getState().conversations[0],
      readState: { firstUnread: null, revision: "read-newer" } }, useAppStore.getState().conversations[1]] }));
    mocks.send.mockResolvedValueOnce({ type: "command.result", level: "error", message: "reader changed", data: {
      reason: "readStateConflict", readState: { firstUnread: { type: "threadStart" }, revision: "stale-read" },
    } });
    await executeThreadAction("markThreadUnread", captured);
    expect(mocks.toast).toHaveBeenCalledWith("已读状态已变更，请先查看最新结果后再重试。", "error");
    expect(useAppStore.getState().conversations[0].readState).toEqual({ firstUnread: null, revision: "read-newer" });
    expect(automaticReadHolds.has("A")).toBe(true);
    mocks.send.mockRejectedValueOnce(new Error("reader connection lost"));
    await executeThreadAction("markThreadUnread", captureThreadActionOwner()!);
    expect(mocks.toast).toHaveBeenCalledWith("reader connection lost", "error");
    expect(useAppStore.getState().draft).toBe("Retain main draft");
  });

  it("does not synthesize an unread revision for a chat whose backend metadata has none", async () => {
    useAppStore.setState({ conversations: [{ ...useAppStore.getState().conversations[0], readState: undefined }] });
    const captured = captureThreadActionOwner()!;
    expect(canExecuteThreadAction("markThreadUnread", captured)).toBe(false);
    await executeThreadAction("markThreadUnread", captured);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(automaticReadHolds.size).toBe(0);
  });

  it("opens the captured local main chat through the existing native window owner after selection changes", async () => {
    const openConversation = vi.fn(async () => {});
    window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { isDesktop: true, platform: "win32" },
      windowControls: { openConversation } } } as never;
    const captured = captureThreadActionOwner()!;
    act(() => useAppStore.setState({ conversationId: "B", draft: "Retain B draft" }));
    await executeThreadAction("openThreadInNewWindow", captured);
    expect(openConversation).toHaveBeenCalledExactlyOnceWith("A");
    for (const restriction of [{ archived: true }, { conversationType: "side_chat" as const }, { environment: "remote" as const }, { environment: "ssh" as const }]) {
      await executeThreadAction("openThreadInNewWindow", { ...captured, ...restriction });
    }
    expect(openConversation).toHaveBeenCalledOnce();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "B", draft: "Retain B draft" });
  });

  it("routes all four added preload events through their actual thread action consumers", async () => {
    const openConversation = vi.fn(async () => {});
    window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { isDesktop: true, platform: "win32" },
      menu: { setState: vi.fn(async () => {}) }, windowControls: { openConversation, onStateChanged: () => () => {}, getState: async () => ({ isFocused: false }) },
      embeddedBrowser: { onEvent: () => () => {} }, onDeepLink: () => () => {}, hideNotifications: vi.fn(async () => 0),
    } } as never;
    useAppStore.setState({ messages: [{ id: "assistant", role: "assistant", content: "```ts\nfromEvent()\n```", timestamp: 1 }] });
    render(<DesktopHarness />);
    for (const action of ["copyLastCodeBlock", "deleteChat", "markThreadUnread", "openThreadInNewWindow"] as const) {
      fireEvent(window, new Event(THREAD_ACTION_EVENTS[action]));
    }
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledOnce());
    expect(mocks.copy).toHaveBeenCalledExactlyOnceWith("fromEvent()", "代码块", "已复制代码块到剪贴板");
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.read_state.set", conversation_id: "A", has_unread_turn: true,
      expected_revision: "read-A" }, "conversation.read_state.set");
    expect(openConversation).toHaveBeenCalledExactlyOnceWith("A");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "A", draft: "Retain main draft" });
  });

  it.each(["settings", "dialog"])("keeps the four added desktop events outside the active %s keyboard boundary", context => {
    if (context === "settings") useAppStore.setState({ settingsOpen: true });
    render(<>{context === "dialog" && <div role="dialog"><input /></div>}<DesktopHarness /></>);
    document.querySelector<HTMLInputElement>("input")?.focus();
    for (const action of ["copyLastCodeBlock", "deleteChat", "markThreadUnread", "openThreadInNewWindow"] as const) {
      fireEvent(window, new Event(THREAD_ACTION_EVENTS[action]));
    }
    expect(mocks.copy).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled(); expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("records pin and unpin app undo transactions and restores neighbor placement with Cmd+Z / Cmd+Shift+Z", async () => {
    useAppStore.setState({
      isStreaming: false,
      conversationId: "A",
      pinnedConversationIds: ["P1", "A", "P2"],
      conversations: [
        { id: "P1", title: "Pin 1", workspaceRoot: "C:/P1", updatedAt: "today", pinned: true },
        { id: "A", title: "Chat A", workspaceRoot: "C:/project/A", updatedAt: "today", pinned: true },
        { id: "P2", title: "Pin 2", workspaceRoot: "C:/P2", updatedAt: "today", pinned: true },
      ],
    });
    const nonEditBtn = document.createElement("button");
    document.body.appendChild(nonEditBtn);
    nonEditBtn.focus();
    render(<KeyboardHarness />);

    await executeThreadAction("toggleThreadPin", captureThreadActionOwner()!);
    expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.pin.set", conversation_id: "A", pinned: false }, "conversation.pin.set");
    act(() => {
      useAppStore.setState({
        pinnedConversationIds: ["P1", "P2"],
        conversations: [
          { id: "P1", title: "Pin 1", workspaceRoot: "C:/P1", updatedAt: "today", pinned: true },
          { id: "A", title: "Chat A", workspaceRoot: "C:/project/A", updatedAt: "today", pinned: false },
          { id: "P2", title: "Pin 2", workspaceRoot: "C:/P2", updatedAt: "today", pinned: true },
        ],
      });
    });

    fireEvent.keyDown(nonEditBtn, { key: "z", code: "KeyZ", ctrlKey: true });
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.send).toHaveBeenCalledWith({
      type: "conversation.pin.set",
      conversation_id: "A",
      pinned: true,
      before_conversation_id: "P2",
    }, "conversation.pin.set");

    fireEvent.keyDown(nonEditBtn, { key: "z", code: "KeyZ", ctrlKey: true, shiftKey: true });
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.send).toHaveBeenLastCalledWith({
      type: "conversation.pin.set",
      conversation_id: "A",
      pinned: false,
    }, "conversation.pin.set");
    nonEditBtn.remove();
  });

  it("undoes and redoes header archive back to B when triggered on home via menu event or Cmd+Z without keeping native undo hijack", async () => {
    useAppStore.setState({
      isStreaming: false,
      conversationId: "B",
      pinnedConversationIds: ["P1", "B"],
      conversations: [
        { id: "P1", title: "Pin 1", workspaceRoot: "C:/P1", updatedAt: "today", pinned: true },
        { id: "B", title: "Chat B", workspaceRoot: "C:/project/B", updatedAt: "today", pinned: true },
      ],
    });
    const originalSwitch = useAppStore.getState().requestConversationSwitch;
    const requestSwitch = vi.fn();
    useAppStore.setState({ requestConversationSwitch: requestSwitch });
    render(<><KeyboardHarness /><DesktopHarness /></>);
    try {
      await executeThreadAction("archiveThread", captureThreadActionOwner()!);
      expect(mocks.send).toHaveBeenCalledWith({
        type: "conversation.archive",
        conversation_id: "B",
        archived: true,
        archive_navigation: "home",
      }, "conversation.archive");
      act(() => {
        useAppStore.setState({
          conversationId: null,
          pinnedConversationIds: ["P1"],
          conversations: [
            { id: "P1", title: "Pin 1", workspaceRoot: "C:/P1", updatedAt: "today", pinned: true },
            { id: "B", title: "Chat B", workspaceRoot: "C:/project/B", updatedAt: "today", pinned: true, archived: true },
          ],
        });
      });

      fireEvent(window, new Event("undo-app-action"));
      await act(async () => { await waitForQueuedMessageHistory(); });
      expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({
        type: "conversation.unarchive",
        conversation_id: "B",
        archived: false,
        restore_pin: true,
      }), "conversation.unarchive");
      expect(requestSwitch).toHaveBeenCalledWith("B");
      expect(mocks.toast).toHaveBeenCalledWith("已恢复聊天", "success");

      act(() => useAppStore.setState({ conversationId: "B" }));
      fireEvent(window, new Event("redo-app-action"));
      await act(async () => { await waitForQueuedMessageHistory(); });
      expect(mocks.send).toHaveBeenLastCalledWith({
        type: "conversation.archive",
        conversation_id: "B",
        archived: true,
        archive_navigation: "home",
      }, "conversation.archive");
    } finally {
      useAppStore.setState({ requestConversationSwitch: originalSwitch });
    }
  });

  it("does not register fake undo transactions on rejection, confirmation cancel, or expiry and surfaces undo errors", async () => {
    mocks.send.mockResolvedValueOnce({ type: "command.result", level: "error", message: "pin rejected" });
    await executeThreadAction("toggleThreadPin", captureThreadActionOwner()!);
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);

    mocks.confirm.mockResolvedValueOnce(false);
    await executeThreadAction("archiveThread", captureThreadActionOwner()!);
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);

    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await executeThreadAction("toggleThreadPin", captureThreadActionOwner()!);
      spy.mockReturnValue(now + 60_001);
      expect(dispatchQueuedMessageHistory("undo")).toBe(false);

      spy.mockReturnValue(now);
      await executeThreadAction("toggleThreadPin", captureThreadActionOwner()!);
      mocks.send.mockResolvedValueOnce({ type: "command.result", level: "error", message: "backend undo failed" });
      expect(dispatchQueuedMessageHistory("undo")).toBe(true);
      await act(async () => { await waitForQueuedMessageHistory(); });
      expect(mocks.toast).toHaveBeenCalledWith("backend undo failed", "error");
      expect(dispatchQueuedMessageHistory("redo")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("W10APP-04: syncs activeConversationId to native menu state and handles native copy-session-id event", async () => {
    const setState = vi.fn(async () => undefined);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        menu: { setState },
        windowControls: { onStateChanged: () => () => {}, getState: async () => ({ isFocused: true }) },
        embeddedBrowser: { onEvent: () => () => {} },
        onDeepLink: () => () => {},
        ackDeepLink: async () => true,
        hideNotifications: async () => 0,
      },
    } as never;
    render(<DesktopHarness />);
    expect(setState).toHaveBeenCalledWith(expect.objectContaining({ activeConversationId: "A" }));
    fireEvent(window, new Event("copy-session-id"));
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("A", "会话 ID", "已复制会话 ID"));
  });

  it("W5FE1-12: treats navigating to Home/New Chat after archive landing as user navigation and preserves section metadata on pin redo", async () => {
    // 1. Archive active chat A -> lands on B -> user clicks New Chat (conversationId: null) -> Undo must NOT yank back to A.
    const switchSpy = vi.fn();
    const originalSwitch = useAppStore.getState().requestConversationSwitch;
    useAppStore.setState({ requestConversationSwitch: switchSpy, isStreaming: false, conversationStreaming: {} });
    try {
      mocks.send.mockImplementationOnce(async () => {
        useAppStore.setState({ conversationId: "B" });
        return { type: "command.result", level: "success", data: {} };
      });
      await executeThreadAction("archiveThread", captureThreadActionOwner()!);
      act(() => useAppStore.setState({ conversationId: null, activeConversationDraftId: "draft-new" }));
      expect(dispatchQueuedMessageHistory("undo")).toBe(true);
      await act(async () => { await waitForQueuedMessageHistory(); });
      expect(switchSpy).not.toHaveBeenCalled();

      // 2. Pin from custom section -> Undo restores section -> Redo preserves ordering/guards deleted conversation.
      useAppStore.setState({
        conversationId: "A",
        conversations: [
          { id: "A", title: "Chat A", workspaceRoot: "C:/project/A", updatedAt: "today", pinned: false },
          { id: "B", title: "Chat B", workspaceRoot: "C:/project/B", updatedAt: "today", pinned: true },
        ],
        pinnedConversationIds: ["B"],
      });
      mocks.send.mockReset();
      mocks.send
        .mockResolvedValueOnce({
          type: "command.result",
          level: "success",
          data: { previous_section_id: "sec-custom", previous_section_item_keys: ["conv:A", "conv:C"] },
        })
        .mockResolvedValueOnce({ type: "command.result", level: "success", data: {} })
        .mockResolvedValueOnce({ type: "command.result", level: "success", data: {} });

      await executeThreadAction("toggleThreadPin", captureThreadActionOwner()!);
      useAppStore.setState({
        conversations: [
          { id: "A", title: "Chat A", workspaceRoot: "C:/project/A", updatedAt: "today", pinned: true },
          { id: "B", title: "Chat B", workspaceRoot: "C:/project/B", updatedAt: "today", pinned: true },
        ],
        pinnedConversationIds: ["A", "B"],
      });
      expect(dispatchQueuedMessageHistory("undo")).toBe(true);
      await act(async () => { await waitForQueuedMessageHistory(); });
      expect(mocks.send).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          type: "conversation.pin.set",
          conversation_id: "A",
          pinned: false,
          restore_section_id: "sec-custom",
          previous_section_item_keys: ["conv:A", "conv:C"],
        }),
        "conversation.pin.set",
      );

      // Redo re-pins A at its remembered position before B.
      useAppStore.setState({ pinnedConversationIds: ["B"] });
      expect(dispatchQueuedMessageHistory("redo")).toBe(true);
      await act(async () => { await waitForQueuedMessageHistory(); });
      expect(mocks.send).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
          type: "conversation.pin.set",
          conversation_id: "A",
          pinned: true,
          before_conversation_id: "B",
        }),
        "conversation.pin.set",
      );

      // If A is deleted before a subsequent undo, undo must reject cleanly without issuing pin command.
      useAppStore.setState({ conversations: [{ id: "B", title: "Chat B", workspaceRoot: "C:/project/B", updatedAt: "today", pinned: true }] });
      expect(dispatchQueuedMessageHistory("undo")).toBe(true);
      await act(async () => { await waitForQueuedMessageHistory(); });
      expect(mocks.send).toHaveBeenCalledTimes(3);
    } finally {
      useAppStore.setState({ requestConversationSwitch: originalSwitch });
    }
  });
});
