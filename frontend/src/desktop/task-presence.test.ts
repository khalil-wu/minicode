/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { buildTaskPresenceSnapshot, startTaskPresenceMirror } from "./task-presence";
import type { AppStore } from "../stores/types";

const bridge = vi.hoisted(() => ({
  update: vi.fn(),
  updateThreadTitle: vi.fn(),
  clear: vi.fn(),
  remote: false,
  bootstrapThreads: [] as Array<Record<string, unknown>>,
  upsertCatalog: vi.fn(),
  listCatalog: vi.fn(),
}));
vi.mock("./runtime", () => ({
  desktop: () => ({
    preferences: sidebarWidthHost,
    taskPresence: {
      update: bridge.update,
      updateThreadTitle: bridge.updateThreadTitle,
      clear: bridge.clear,
    },
    sidebar: {
      getInitialBootstrap: () => ({ hosts: [], threads: bridge.bootstrapThreads }),
    },
    threadCatalog: {
      upsert: bridge.upsertCatalog,
      list: bridge.listCatalog,
    },
  }),
  runtime: () => bridge.remote ? { remoteHost: { id: "ssh-original" } } : {},
}));

let initial: AppStore;
let stop: (() => void) | undefined;
beforeEach(() => {
  initial = useAppStore.getState();
  bridge.remote = false;
  bridge.bootstrapThreads = [];
  bridge.update.mockReset().mockResolvedValue(undefined);
  bridge.updateThreadTitle.mockReset().mockResolvedValue(undefined);
  bridge.clear.mockReset().mockResolvedValue(undefined);
  bridge.upsertCatalog.mockReset().mockResolvedValue({ upserted: 0 });
  bridge.listCatalog.mockReset().mockResolvedValue([]);
  useAppStore.setState({ isConnected: true, runtimeSession: { active_stream_conversation_ids: [], active_subagents: [] },
    conversations: [{ id: "original", title: "Original", updatedAt: "2026-11-14" },
      { id: "hidden", title: "Hidden workspace task", updatedAt: "2026-11-13", workspaceRoot: "/original/project" }],
    pinnedConversationIds: [], pinnedConversationSortMode: "manual", sidebarOrder: null, recentWorkspaces: [],
    conversationId: "original", isStreaming: false, conversationStreaming: {}, backgroundTasks: [], subagents: [],
  });
});
afterEach(() => { stop?.(); stop = undefined; useAppStore.setState(initial, true); });

it("uses confirmed runtime tasks, including hidden owners, and ignores optimistic, queued and cleanup work", () => {
  useAppStore.setState({ isStreaming: true, conversationStreaming: { original: true },
    backgroundTasks: [{ id: "cleanup", command: "Original command", status: "running", timestamp: 1, cleanupPending: true }],
    runtimeSession: { active_stream_conversation_ids: [], queued_user_messages: [{ message_id: "queued", conversation_id: "original" }],
      active_subagents: [{ id: "pending", status: "pending" }, { id: "cleanup", status: "completed", cleanup_pending: true }] },
  } as Partial<AppStore>);
  expect(buildTaskPresenceSnapshot(useAppStore.getState())).toMatchObject({ hasRunningLocalTask: false, runningThreads: [] });
  useAppStore.setState({ runtimeSession: { active_stream_conversation_ids: ["hidden"], active_subagents: [] } });
  expect(buildTaskPresenceSnapshot(useAppStore.getState())).toMatchObject({ hasRunningLocalTask: true,
    runningThreads: [{ conversationId: "hidden", title: "Hidden workspace task" }] });
  useAppStore.setState({ runtimeSession: { active_stream_conversation_ids: [], active_subagents: [{ id: "real-child", status: "running" }] } });
  expect(buildTaskPresenceSnapshot(useAppStore.getState())).toMatchObject({ hasRunningLocalTask: true, runningThreads: [] });
  bridge.remote = true;
  expect(buildTaskPresenceSnapshot(useAppStore.getState()).hasRunningLocalTask).toBe(false);
  bridge.remote = false;
  useAppStore.setState({ isConnected: false });
  expect(buildTaskPresenceSnapshot(useAppStore.getState()).hasRunningLocalTask).toBe(false);
});

it("retains pin order and separates unread chats from recent chats using actual metadata", () => {
  useAppStore.setState({ conversations: [
    { id: "pin-a", title: "First pin", pinned: true, updatedAt: "2026-11-13" },
    { id: "pin-b", title: "Second pin", pinned: true, updatedAt: "2026-11-14" },
    { id: "unread", title: "Unread", hasUnreadTurn: true, updatedAt: "2026-11-14" },
    { id: "recent", title: "Recent", updatedAt: "2026-11-14", workspaceRoot: "/original/project" },
    { id: "archived", title: "Archived", archived: true, updatedAt: "2026-11-14" },
    { id: "child", title: "Child", attachedToThreadId: "recent", updatedAt: "2026-11-14" },
  ], pinnedConversationIds: ["pin-a", "pin-b"],
  recentWorkspaces: [{ path: "/original/project", name: "Original project", projectType: "local", named: true, lastOpened: 1 }] });
  const snapshot = buildTaskPresenceSnapshot(useAppStore.getState());
  expect(snapshot.pinnedThreads.map(thread => thread.conversationId)).toEqual(["pin-a", "pin-b"]);
  expect(snapshot.unreadThreads.map(thread => thread.conversationId)).toEqual(["unread"]);
  expect(snapshot.recentThreads).toEqual([{ conversationId: "recent", title: "Recent", projectLabel: "Original project", isProjectless: false }]);
});

it("publishes native presence changes without retransmitting text-stream updates and clears the owner on teardown", async () => {
  stop = startTaskPresenceMirror();
  expect(bridge.update).toHaveBeenCalledTimes(1);
  useAppStore.setState({ isStreaming: true, draft: "Keep this unsent draft" });
  expect(bridge.update).toHaveBeenCalledTimes(1);
  useAppStore.setState({ runtimeSession: { active_stream_conversation_ids: ["hidden"] } });
  expect(bridge.update).toHaveBeenLastCalledWith(expect.objectContaining({ hasRunningLocalTask: true }));
  useAppStore.setState({ runtimeSession: { active_stream_conversation_ids: ["hidden"] } });
  expect(bridge.update).toHaveBeenCalledTimes(2);
  useAppStore.setState({ runtimeSession: { active_stream_conversation_ids: [] } });
  expect(bridge.update).toHaveBeenLastCalledWith(expect.objectContaining({ hasRunningLocalTask: false }));
  stop(); stop = undefined;
  await Promise.resolve();
  expect(bridge.clear).toHaveBeenCalledOnce();
  expect(useAppStore.getState().draft).toBe("Keep this unsent draft");
});

it("W11DESK-01: calls updateThreadTitle on conversation rename and includes usageLimits when context usage exists", () => {
  useAppStore.setState({
    contextUsage: { used: 40_000, limit: 100_000 },
    usageTotals: { input: 12_000, output: 3_000, cacheRead: 0, cacheWrite: 0, turns: 2 },
  });
  const snap = buildTaskPresenceSnapshot(useAppStore.getState());
  expect(snap.usageLimits).toEqual([
    expect.objectContaining({ id: "context-window", label: expect.stringContaining("40%") }),
    expect.objectContaining({ id: "session-tokens", label: expect.stringContaining("15K") }),
  ]);

  stop = startTaskPresenceMirror();
  expect(bridge.updateThreadTitle).not.toHaveBeenCalled();

  useAppStore.setState({
    conversations: [
      { id: "original", title: "Renamed Live Thread", updatedAt: "2026-11-14" },
      { id: "hidden", title: "Hidden workspace task", updatedAt: "2026-11-13", workspaceRoot: "/original/project" },
    ],
  });
  expect(bridge.updateThreadTitle).toHaveBeenCalledWith("original", "Renamed Live Thread");
});

it("W8DT1-05: hydrates cold-start conversations from sidebar.getInitialBootstrap and upserts authoritative updates to threadCatalog", async () => {
  const { hydrateConversationsFromThreadCatalog, startThreadCatalogSync } = await import("./thread-catalog-sync");
  bridge.bootstrapThreads = [
    {
      hostId: "local",
      threadId: "cached-1",
      title: "Cached Thread",
      preview: "Last snippet",
      workspaceRoot: "/repo/cached",
      branch: "main",
      updatedAt: Date.parse("2026-12-01T10:00:00Z"),
      archived: false,
      pinned: true,
      unread: true,
    },
  ];
  useAppStore.setState({ conversations: [], pinnedConversationIds: [], conversationInventoryRevision: 0 });
  expect(hydrateConversationsFromThreadCatalog()).toBe(1);
  expect(useAppStore.getState().conversations).toMatchObject([
    { id: "cached-1", title: "Cached Thread", workspaceRoot: "/repo/cached", gitBranch: "main", pinned: true, hasUnreadTurn: true },
  ]);
  expect(useAppStore.getState().pinnedConversationIds).toEqual(["cached-1"]);

  // Does not write back before authoritative backend revision > 0
  const stopCatalog = startThreadCatalogSync({ debounceMs: 0 });
  expect(bridge.upsertCatalog).not.toHaveBeenCalled();

  // Authoritative inventory update triggers threadCatalog.upsert
  useAppStore.setState({
    conversationInventoryRevision: 3,
    conversations: [
      { id: "live-1", title: "Live Thread", updatedAt: "2026-12-04T12:00:00Z", workspaceRoot: "/repo/live", pinned: false },
    ],
  });
  expect(bridge.upsertCatalog).toHaveBeenCalledWith(expect.objectContaining({
    hostId: "local",
    hostKind: "local",
    threads: [expect.objectContaining({ threadId: "live-1", title: "Live Thread", workspaceRoot: "/repo/live" })],
  }));
  stopCatalog();
});

it("AUDIT261205-FE-016: preserves cross-host catalog rows and routes cross-host navigation without switching current host to foreign id", async () => {
  const {
    hydrateConversationsFromThreadCatalog,
    listCrossHostCatalogThreads,
    navigateToHostConversation,
    resetCrossHostCatalogForTests,
    resolveCatalogHostDisplayName,
  } = await import("./thread-catalog-sync");
  resetCrossHostCatalogForTests();
  const openConnection = vi.fn(async () => {});
  const switchSpy = vi.fn();
  const originalSwitch = useAppStore.getState().requestConversationSwitch;
  bridge.bootstrapThreads = [
    { hostId: "local", hostKind: "local", hostName: "Local", threadId: "local-1", title: "Local Chat", updatedAt: Date.parse("2026-12-05T10:00:00Z") },
    { hostId: "ssh-prod", hostKind: "ssh", hostName: "Prod Box", threadId: "remote-7", title: "Prod Chat", updatedAt: Date.parse("2026-12-05T11:00:00Z") },
  ];
  useAppStore.setState({
    conversations: [],
    pinnedConversationIds: [],
    conversationInventoryRevision: 0,
    requestConversationSwitch: switchSpy,
  });

  // Hydrate: store.conversations stays scoped to local host, cross-host catalog keeps both hosts.
  expect(hydrateConversationsFromThreadCatalog()).toBe(1);
  expect(useAppStore.getState().conversations.map((c) => c.id)).toEqual(["local-1"]);
  expect(listCrossHostCatalogThreads().map((t) => `${t.hostId}:${t.conversation.id}`)).toEqual(["local:local-1", "ssh-prod:remote-7"]);
  expect(resolveCatalogHostDisplayName("ssh-prod")).toBe("Prod Box");

  // Same-host navigation switches locally.
  const localNav = await navigateToHostConversation({ conversationId: "local-1", hostId: "local" });
  expect(localNav).toMatchObject({ ok: true, crossHost: false, hostId: "local" });
  expect(switchSpy).toHaveBeenCalledWith("local-1");
  switchSpy.mockClear();

  // Cross-host navigation emits event & does not call requestConversationSwitch on Host A.
  const events: Array<Record<string, unknown>> = [];
  const onOpenHost = (ev: Event) => events.push((ev as CustomEvent).detail as Record<string, unknown>);
  window.addEventListener("desktop:open-host-conversation", onOpenHost);
  try {
    // Patch desktop() bridge dynamically through runtime mock not needed when verifying event;
    // verify non-connections fallback doesn't leak foreign ID into Host A store.
    const crossNav = await navigateToHostConversation({ conversationId: "remote-7", hostId: "ssh-prod", hostName: "Prod Box" });
    expect(crossNav.crossHost).toBe(true);
    expect(crossNav.hostId).toBe("ssh-prod");
    expect(switchSpy).not.toHaveBeenCalled();
    expect(events).toEqual([expect.objectContaining({ hostId: "ssh-prod", hostName: "Prod Box", conversationId: "remote-7" })]);
    void openConnection;
  } finally {
    window.removeEventListener("desktop:open-host-conversation", onOpenHost);
    useAppStore.setState({ requestConversationSwitch: originalSwitch });
    resetCrossHostCatalogForTests();
  }
});

it("keeps temporary owners out of native history and title notifications while reporting running work", () => {
  const owner = { id: "private", ephemeral: true, title: "Temporary", updatedAt: "same", hasUnreadTurn: true, pinned: true };
  useAppStore.setState({ conversations: [owner], runtimeSession: { active_stream_conversation_ids: [owner.id] } });
  stop = startTaskPresenceMirror();
  expect(bridge.update).toHaveBeenCalledWith(expect.objectContaining({ hasRunningLocalTask: true,
    recentThreads: [], unreadThreads: [], pinnedThreads: [], runningThreads: [] }));
  useAppStore.setState({ conversations: [{ ...owner, pinned: false, hasUnreadTurn: false, title: "Renamed" }] });
  expect(bridge.update).toHaveBeenCalledOnce();
  expect(bridge.updateThreadTitle).not.toHaveBeenCalled();
});

it("does not copy live temporary metadata into SQLite even during teardown", async () => {
  const { startThreadCatalogSync } = await import("./thread-catalog-sync");
  const saved = { id: "saved", title: "Saved", updatedAt: "2026-11-14" };
  useAppStore.setState({ conversations: [saved], conversationInventoryRevision: 2 });
  stop = startThreadCatalogSync({ debounceMs: 0 });
  expect(bridge.upsertCatalog).toHaveBeenCalledWith(expect.objectContaining({ threads: [expect.objectContaining({ threadId: "saved" })] }));
  useAppStore.setState({ conversations: [saved, { id: "private", title: "New", updatedAt: "2026-11-14", ephemeral: true }] });
  useAppStore.setState({ conversations: [saved] });
  stop(); stop = undefined;
  expect(bridge.upsertCatalog).toHaveBeenCalledOnce();
});

it("does not restore marked temporary catalog records into the local store or cross-host results", async () => {
  const { hydrateConversationsFromThreadCatalog, listCrossHostCatalogThreads, resetCrossHostCatalogForTests } = await import("./thread-catalog-sync");
  resetCrossHostCatalogForTests();
  bridge.bootstrapThreads = [
    { threadId: "private", hostId: "local", ephemeral: true, pinned: true },
    { threadId: "private", hostId: "ssh-other", metadata: { ephemeral: true } },
    { threadId: "ordinary", hostId: "local", pinned: true },
    { threadId: "private", hostId: "ssh-saved" },
  ];
  useAppStore.setState({ conversations: [], conversationInventoryRevision: 0 });
  expect(hydrateConversationsFromThreadCatalog()).toBe(1);
  expect(useAppStore.getState().pinnedConversationIds).toEqual(["ordinary"]);
  expect(listCrossHostCatalogThreads().map(item => [item.hostId, item.conversation.id])).toEqual([
    ["local", "ordinary"], ["ssh-saved", "private"],
  ]);
});

it("excludes temporary conversations from workspace overview shortcuts and preview fallback", async () => {
  const { listFocusableWorkspaceTabs } = await import("./workspace-tabs-bridge");
  const owner = { id: "private", title: "Temporary", ephemeral: true, updatedAt: "today" };
  const getChats = () => listFocusableWorkspaceTabs().filter(item => item.kind === "conversation");
  useAppStore.setState(state => ({ conversationId: owner.id, conversations: [owner, ...state.conversations] }));
  expect(getChats().map(item => item.conversationId)).toEqual(["original", "hidden"]);
  useAppStore.setState({ conversations: [owner] });
  expect(getChats()).toEqual([]);
});
