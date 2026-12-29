/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true, writable: true,
    value: () => ({ matches: false, media: "", onchange: null, addEventListener() {},
      removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
  });
});
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn(), dismissToast: vi.fn() }));

import { initialSessionSyncSnapshot } from "../../tests/support/initial-session-sync";
import { ProjectScopePicker } from "../composer/ProjectScopePicker";
import type { ClientCommand } from "../protocol/events";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { resetEditorDraftStorageForTests } from "../stores/editor-drafts";
import {
  getPendingClientCommandAckIdsForTests,
  getWebSocket,
  resetPendingClientCommandAcksForTests,
  resetRecentInboundEventIdsForTests,
  useWebSocketConnection,
} from "./useWebSocket";

type SocketListener = (event: Event | MessageEvent) => void;
class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  readonly listeners = new Map<string, Set<SocketListener>>();
  constructor(readonly url: string, readonly protocols?: string | string[]) {
    MockWebSocket.instances.push(this);
  }
  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    const callback: SocketListener = typeof listener === "function"
      ? listener as SocketListener : event => listener.handleEvent(event);
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(callback);
    this.listeners.set(type, listeners);
  }
  send = vi.fn();
  close = vi.fn(() => { this.readyState = MockWebSocket.CLOSED; });
  emit(type: "open" | "close", code = 1000) {
    this.readyState = type === "open" ? MockWebSocket.OPEN : MockWebSocket.CLOSED;
    for (const listener of this.listeners.get(type) ?? []) listener(Object.assign(new Event(type), { code }));
  }
  emitMessage(payload: unknown) {
    for (const listener of this.listeners.get("message") ?? []) {
      listener(new MessageEvent("message", { data: JSON.stringify(payload) }));
    }
  }
}

const sent = (socket: MockWebSocket): ClientCommand[] => socket.send.mock.calls
  .map(([payload]) => JSON.parse(String(payload)) as ClientCommand);
const projects = (socket: MockWebSocket) => sent(socket).filter(command => command.type === "workspace.recent");
const syncSnapshot = (socket: MockWebSocket) => initialSessionSyncSnapshot(
  new URL(socket.url).searchParams.get("session_id")!,
  sent(socket).find(command => command.type === "session.sync")!.client_command_id,
);
const flushCommands = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const Harness = ({ picker = false }: { picker?: boolean }) => {
  useWebSocketConnection();
  return picker ? <ProjectScopePicker /> : null;
};
const mount = (picker = false) => {
  render(<Harness picker={picker} />);
  act(() => vi.advanceTimersByTime(0));
  return MockWebSocket.instances[0];
};
const originalRefreshDraft = useAppStore.getState().refreshConversationDraftSelection;

describe("project inventory belongs to completed session recovery in every app mode", () => {
  beforeEach(async () => {
    await waitComposerDraftRecovery();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
    localStorage.clear();
    resetPendingClientCommandAcksForTests();
    resetRecentInboundEventIdsForTests();
    useAppStore.setState({
      appMode: "code", isConnected: false, connectionPhase: "connecting", reconnectAttempt: 0,
      reconnectMaxAttempts: null, connectionError: null, runtimeSession: null, conversationId: null,
      activeConversationDraftId: null, pendingConversationSwitchId: null, pendingConversationCreateId: null,
      conversationDrafts: {}, conversations: [], messages: [], conversationMessages: {}, conversationStreaming: {},
      conversationWorkbenchStates: {}, conversationAgentStates: {}, sideChats: {}, isStreaming: false,
      workingDirectory: "", workspaceGit: null, currentModel: "", draft: "Preserve unsent Code task",
      recentWorkspaces: [], recentWorkspacesStatus: "idle", recentWorkspacesError: null,
      refreshConversationDraftSelection: originalRefreshDraft,
    });
  });
  afterEach(async () => {
    cleanup();
    useAppStore.setState({ refreshConversationDraftSelection: originalRefreshDraft });
    await resetEditorDraftStorageForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("loads the real Code project picker after sync without mounting the Cowork sidebar", async () => {
    const socket = mount(true);
    fireEvent.click(screen.getByRole("button", { name: "选择项目" }));
    expect(screen.queryByRole("option", { name: "Recovery fixture" })).toBeNull();
    act(() => socket.emit("open"));
    expect(sent(socket).map(command => command.type)).toEqual(["session.sync"]);
    act(() => socket.emitMessage({ type: "client.command.ack", command_type: "session.sync",
      client_command_id: sent(socket)[0].client_command_id, accepted: true }));
    expect(projects(socket)).toHaveLength(0);
    expect(useAppStore.getState().isConnected).toBe(false);

    act(() => socket.emitMessage(syncSnapshot(socket)));
    await flushCommands();
    expect(projects(socket)).toHaveLength(1);
    expect(useAppStore.getState().connectionPhase).toBe("connected");
    act(() => socket.emitMessage({ type: "workspace.recent.list", client_command_id: projects(socket)[0].client_command_id,
      client_command_type: "workspace.recent", projects: [{ path: "/recovery/fixture", name: "Recovery fixture",
        project_type: "node", last_opened: 1_797_000_000, source_folders: ["/recovery/fixture"], named: true }] }));
    await flushCommands();
    expect(screen.getByRole("option", { name: "Recovery fixture" })).toBeTruthy();
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", draft: "Preserve unsent Code task",
      recentWorkspacesStatus: "loaded", recentWorkspaces: [{ path: "/recovery/fixture", name: "Recovery fixture" }] });

    // Live snapshots and mode switches must not create another inventory owner.
    act(() => socket.emitMessage({ type: "session.synced", active_conversation_id: null,
      replayed_events: 0, session: { active_conversation_id: null } }));
    act(() => useAppStore.setState({ appMode: "cowork" }));
    act(() => useAppStore.setState({ appMode: "code" }));
    await flushCommands();
    expect(projects(socket)).toHaveLength(1);
  });

  it("waits for snapshot, owner switch and replay, replacing unacknowledged project reads once", async () => {
    const first = mount();
    act(() => { first.emit("open"); first.emitMessage(syncSnapshot(first)); });
    await flushCommands();
    act(() => { expect(getWebSocket()!.send({ type: "workspace.recent", client_command_id: "old-project-read" })).toBe(true); });
    expect(getPendingClientCommandAckIdsForTests()).toContain("old-project-read");
    const oldIds = projects(first).map(command => command.client_command_id);
    act(() => first.emit("close", 1006));
    act(() => vi.advanceTimersByTime(1_500));
    const resumed = MockWebSocket.instances[1];
    act(() => resumed.emit("open"));
    expect(projects(resumed)).toHaveLength(0);
    act(() => resumed.emitMessage({ type: "session.restored", active_conversation_id: "project-owner",
      conversation_switched_follows: true, last_seq: 0, current_seq: 1, replayed_events: 1,
      requested_last_seq: 0, session: { active_conversation_id: "project-owner" } }));
    expect(projects(resumed)).toHaveLength(0);
    expect(useAppStore.getState().connectionPhase).toBe("reconnecting");
    act(() => resumed.emitMessage({ type: "conversation.switched", conversation_id: "project-owner",
      conversation: { id: "project-owner", title: "Recovered", updated_at: "2026-12-12T00:00:00Z", messages: [] } }));
    expect(projects(resumed)).toHaveLength(0);
    expect(useAppStore.getState().connectionPhase).toBe("reconnecting");
    act(() => resumed.emitMessage({ type: "session.replay", last_seq: 0, current_seq: 1, replayed_events: 1,
      events: [{ type: "done", conversation_id: "project-owner", message_id: "project-recovered-message",
        status: "completed", usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0, input_includes_cache_read: false },
        seq: 1, previous_replay_seq: 0, event_id: "project-recovery-done-1" }] }));
    await flushCommands();
    expect(useAppStore.getState().connectionPhase).toBe("connected");
    expect(projects(resumed)).toHaveLength(1);
    expect(oldIds).not.toContain(projects(resumed)[0].client_command_id);
    expect(getPendingClientCommandAckIdsForTests()).not.toContain("old-project-read");
  });

  it("refreshes project inventory before the local draft's catalog early return without replacing its body", async () => {
    const refreshDraft = vi.fn(async () => true);
    useAppStore.setState({ activeConversationDraftId: "local-code-draft", refreshConversationDraftSelection: refreshDraft });
    const socket = mount();
    act(() => { socket.emit("open"); socket.emitMessage(syncSnapshot(socket)); });
    await flushCommands();
    expect(refreshDraft).toHaveBeenCalledExactlyOnceWith("local-code-draft");
    expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: "local-code-draft",
      conversationId: null, draft: "Preserve unsent Code task", appMode: "code" });
    expect(projects(socket)).toHaveLength(1);
    expect(sent(socket).filter(command => command.type === "commands.list" || command.type === "skills.list")).toEqual([]);
  });

  it("does not fetch inventory when session recovery fails", async () => {
    const socket = mount();
    act(() => socket.emit("open"));
    const sync = sent(socket)[0];
    act(() => socket.emitMessage({ type: "command.result", command: "session.sync", level: "error",
      message: "Fixture recovery failed", client_command_id: sync.client_command_id, client_command_type: "session.sync" }));
    await flushCommands();
    expect(useAppStore.getState()).toMatchObject({ connectionPhase: "failed", isConnected: false,
      draft: "Preserve unsent Code task" });
    expect(projects(socket)).toHaveLength(0);
  });
});
