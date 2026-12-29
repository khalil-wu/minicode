/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { beforeEach, expect, it, vi } from "vitest";
import { browserOwnerId, currentBrowserOwnerId, draftBrowserOwnerId, getOwnedElsewhereBrowserTabIds, projectBrowserWorkbenchEvent, readBrowserWorkbench,
  reconcilePersistedBrowserWorkbench, restoreBrowserWorkbenchTab, startBrowserTabLifecycleBridge, transferDraftBrowserWorkbench, writeBrowserWorkbench } from "./browser-workbench";
import { useAppStore } from "./index";
import { __resetOpenWebInBrowserForTests, acknowledgeBrowserRequest, openNewBrowserTab, subscribeBrowserRequests,
  transferDraftBrowserRequests } from "../chat/open-web-in-browser";
import type { ConversationDraftContext } from "./types";

const native = vi.hoisted(() => ({
  transfer: vi.fn(),
  getPageRestoreResults: vi.fn(),
  acknowledgeTeardown: vi.fn(),
  restoreTab: vi.fn(),
  teardownListeners: new Set<(payload: any) => void>(),
  eventListeners: new Set<(payload: any) => void>(),
}));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(),
  desktop: () => ({
    embeddedBrowser: {
      transferOwner: native.transfer,
      getPageRestoreResults: native.getPageRestoreResults,
      acknowledgeTeardown: native.acknowledgeTeardown,
      restoreTab: native.restoreTab,
      onTeardownRequest: (cb: (payload: any) => void) => {
        native.teardownListeners.add(cb);
        return () => { native.teardownListeners.delete(cb); };
      },
      onEvent: (cb: (payload: any) => void) => {
        native.eventListeners.add(cb);
        return () => { native.eventListeners.delete(cb); };
      },
    },
    preferences: { ...sidebarWidthHost, get: async () => ({ defaultTaskDirectory: "", defaultPermissionMode: "confirm" }) },
  }),
}));
const context = { id: "local", workspaceRoot: "", adopted: false } as ConversationDraftContext;
const state = { conversationId: null, activeConversationDraftId: "local", conversationDrafts: { local: context } };

beforeEach(() => {
  localStorage.clear(); __resetOpenWebInBrowserForTests();
  native.transfer.mockReset().mockResolvedValue(1);
  native.getPageRestoreResults.mockReset();
  native.acknowledgeTeardown.mockReset();
  native.restoreTab.mockReset();
  native.teardownListeners.clear();
  native.eventListeners.clear();
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "browser-test-window" };
});

it("separates browser ownership from backend identity and includes its native window", () => {
  expect(browserOwnerId(state)).toBe("client-draft:browser-test-window:local");
  expect(browserOwnerId({ ...state, conversationId: "server" })).toBe("server");
  expect(browserOwnerId({ ...state, conversationDrafts: { local: { ...context, adopted: true, conversationId: "real" } } })).toBe("real");
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "another-window" };
  expect(browserOwnerId(state)).toBe("client-draft:another-window:local");
});

it("waits for native ownership transfer before moving persisted tabs and selected address", async () => {
  const source = draftBrowserOwnerId("local");
  writeBrowserWorkbench(source, { tabs: [{ id: "page", title: "Actual", url: "https://example.com/", draftUrl: "unsent" }], activeId: "page",
    layout: { rightPanelOpen: true, rightPanelExpanded: false, rightStackTab: "browser", rightStackTabLocked: false } });
  let finish!: (n: number) => void;
  native.transfer.mockReturnValueOnce(new Promise<number>(done => { finish = done; }));
  const moving = transferDraftBrowserWorkbench("local", "real");
  expect(readBrowserWorkbench("real")).toBeNull();
  expect(readBrowserWorkbench(source)?.activeId).toBe("page");
  finish(1); await moving;
  expect(native.transfer).toHaveBeenCalledWith({ fromOwner: source, toOwner: "real" });
  expect(readBrowserWorkbench(source)).toBeNull();
  expect(readBrowserWorkbench("real")).toMatchObject({ activeId: "page", tabs: [{ id: "page", draftUrl: "unsent" }], layout: { rightStackTab: "browser" } });
  expect(currentBrowserOwnerId(source)).toBe("real");
});

it("keeps the source snapshot when the real native transfer fails", async () => {
  writeBrowserWorkbench(draftBrowserOwnerId("failed"), { tabs: [], activeId: "" });
  native.transfer.mockRejectedValueOnce(new Error("actual transfer error"));
  await expect(transferDraftBrowserWorkbench("failed", "real")).rejects.toThrow("actual transfer error");
  expect(readBrowserWorkbench(draftBrowserOwnerId("failed"))).toEqual({ tabs: [], activeId: "" });
  expect(readBrowserWorkbench("real")).toBeNull();
});

it("merges native updates arriving during transfer without replacing source address edits, order or selection", async () => {
  const source = draftBrowserOwnerId("moving");
  writeBrowserWorkbench(source, { tabs: [
    { id: "blank", title: "New tab", url: "", draftUrl: "" },
    { id: "page", title: "Old page", url: "https://example.com/old", draftUrl: "unfinished address" },
  ], activeId: "blank" });
  let finish!: (n: number) => void;
  native.transfer.mockReturnValueOnce(new Promise<number>(done => { finish = done; }));
  const moving = transferDraftBrowserWorkbench("moving", "real");
  projectBrowserWorkbenchEvent({ id: "page", conversationId: "real", type: "updated", title: "Newest native title",
    url: "https://example.com/new", loading: false, canGoBack: true, canGoForward: false });
  projectBrowserWorkbenchEvent({ id: "native-child", conversationId: "real", type: "page", title: "Native child",
    url: "https://example.com/child", active: false, loading: false, canGoBack: false, canGoForward: false });
  finish(1); await moving;
  const result = readBrowserWorkbench("real")!;
  expect(result.activeId).toBe("blank");
  expect(result.tabs.map(tab => tab.id)).toEqual(["blank", "page", "native-child"]);
  expect(result.tabs[1]).toMatchObject({ url: "https://example.com/new", title: "Newest native title", draftUrl: "unfinished address" });
});

it("does not resurrect a source page closed after native transfer but before the IPC response", async () => {
  const source = draftBrowserOwnerId("closed-during-move");
  writeBrowserWorkbench(source, { tabs: [{ id: "closed-page", title: "Page", url: "https://example.com/", draftUrl: "unsent" }], activeId: "closed-page" });
  let finish!: (n: number) => void;
  native.transfer.mockReturnValueOnce(new Promise<number>(done => { finish = done; }));
  const moving = transferDraftBrowserWorkbench("closed-during-move", "real");
  projectBrowserWorkbenchEvent({ id: "closed-page", conversationId: "real", type: "closed", title: "Page", url: "https://example.com/",
    loading: false, canGoBack: false, canGoForward: false });
  finish(1); await moving;
  expect(readBrowserWorkbench("real")).toEqual({ tabs: [], activeId: "" });
});

it("keeps presentation independent from the selected tab across cold, hidden, suspended and restored events", () => {
  const owner = "browser-state";
  const url = "https://example.com/";
  writeBrowserWorkbench(owner, { activeId: "tab", tabs: [{ id: "tab", url, title: "Page", draftUrl: "edited" }] });
  const event = {
    id: "tab", conversationId: owner, url, title: "Page", active: true,
    canGoBack: false, canGoForward: false, loading: false,
  };
  for (const [type, sessionState] of [
    ["updated", "cold"],
    ["updated", "live-attached"],
    ["updated", "live-detached"],
    ["suspended", "suspended"],
    ["restored", "live-attached"],
  ] as const) {
    projectBrowserWorkbenchEvent({ ...event, type, sessionState });
    expect(readBrowserWorkbench(owner)).toMatchObject({
      activeId: "tab", tabs: [{ id: "tab", sessionState, draftUrl: "edited" }],
    });
  }
});

it("does not synchronously rewrite storage for loading events with unchanged persisted fields", () => {
  writeBrowserWorkbench("loading", { tabs: [{ id: "page", title: "Page", url: "https://example.com/", draftUrl: "https://example.com/" }], activeId: "page" });
  const writes = vi.spyOn(Storage.prototype, "setItem");
  projectBrowserWorkbenchEvent({ id: "page", conversationId: "loading", type: "loading", title: "Page", url: "https://example.com/",
    loading: true, canGoBack: false, canGoForward: false });
  expect(writes).not.toHaveBeenCalled();
  writes.mockRestore();
});

it("does not add a native round trip to first send when the draft never opened the browser", async () => {
  await transferDraftBrowserWorkbench("unused", "real");
  expect(native.transfer).not.toHaveBeenCalled();
});

it("projects background native updates and close to their owner without changing the selected chat", () => {
  useAppStore.setState({ conversationId: "selected", draft: "Keep selected draft" });
  writeBrowserWorkbench("background", { tabs: [{ id: "bg", title: "Old", url: "https://example.com/", draftUrl: "edited address" }], activeId: "bg" });
  const event = { id: "bg", conversationId: "background", type: "updated" as const, title: "Loaded", url: "https://example.com/",
    loading: false, canGoBack: false, canGoForward: false };
  projectBrowserWorkbenchEvent(event);
  expect(readBrowserWorkbench("background")?.tabs[0]).toMatchObject({ title: "Loaded", draftUrl: "edited address" });
  projectBrowserWorkbenchEvent({ ...event, type: "closed" });
  expect(readBrowserWorkbench("background")).toEqual({ tabs: [], activeId: "" });
  expect(useAppStore.getState()).toMatchObject({ conversationId: "selected", draft: "Keep selected draft" });
});

it("keeps every new-tab click isolated by owner and migrates unconsumed draft requests", () => {
  useAppStore.setState(state);
  openNewBrowserTab(); openNewBrowserTab();
  useAppStore.setState({ conversationId: "different" }); openNewBrowserTab();
  transferDraftBrowserRequests(draftBrowserOwnerId("local"), "real");
  const seen: { id: number; conversationId: string }[] = [];
  const stop = subscribeBrowserRequests(request => { seen.push(request); acknowledgeBrowserRequest(request.id); }); stop();
  expect(seen.map(request => request.conversationId)).toEqual(["real", "real", "different"]);
  expect(new Set(seen.map(request => request.id)).size).toBe(3);
});

it("DESK-001: bridges teardown acks, reconciles all 4 page-restore statuses, and restores suspended tab navigation history", async () => {
  writeBrowserWorkbench("conv-lifecycle", {
    tabs: [
      { id: "tab-live", title: "Live", url: "https://live.example/", draftUrl: "https://live.example/", browserStorageId: "bs-live" },
      { id: "tab-snap", title: "Snap", url: "https://old.example/", draftUrl: "https://old.example/", browserStorageId: "bs-snap" },
      { id: "tab-miss", title: "Miss", url: "https://miss.example/", draftUrl: "https://miss.example/", browserStorageId: "bs-miss" },
      { id: "tab-other", title: "Other", url: "https://other.example/", draftUrl: "https://other.example/", browserStorageId: "bs-other" },
    ],
    activeId: "tab-snap",
  });

  // 1) Bridge teardown request -> acknowledgeTeardown -> projects suspended snapshot
  native.acknowledgeTeardown.mockResolvedValueOnce({
    finalized: true,
    suspended: true,
    browserStorageId: "bs-live",
    snapshot: {
      url: "https://live.example/step-2",
      title: "Live Step 2",
      canGoBack: true,
      canGoForward: false,
      navigation: {
        currentIndex: 1,
        entries: [
          { url: "https://live.example/step-1", title: "Step 1" },
          { url: "https://live.example/step-2", title: "Live Step 2" },
        ],
      },
    },
  });
  const stopBridge = startBrowserTabLifecycleBridge();
  for (const listener of native.teardownListeners) {
    listener({
      id: "tab-live",
      browserTabId: "tab-live",
      conversationId: "conv-lifecycle",
      browserStorageId: "bs-live",
      teardownId: "td-1",
      mountGeneration: 3,
      reason: "idle-suspend",
    });
  }
  await vi.waitFor(() => {
    const saved = readBrowserWorkbench("conv-lifecycle");
    expect(saved?.tabs.find(t => t.id === "tab-live")).toMatchObject({
      isSuspended: true,
      sessionState: "suspended",
      canGoBack: true,
      url: "https://live.example/step-2",
    });
  });
  expect(native.acknowledgeTeardown).toHaveBeenCalledWith(expect.objectContaining({
    browserTabId: "tab-live",
    teardownId: "td-1",
    mountGeneration: 3,
  }));
  stopBridge();

  // 2) Reconcile all 4 restore statuses
  native.getPageRestoreResults.mockResolvedValueOnce([
    {
      status: "already-live",
      browserStorageId: "bs-live",
      snapshot: { url: "https://live.example/step-2", title: "Live Step 2", canGoBack: true, canGoForward: false, sessionState: "live-detached" },
    },
    {
      status: "snapshot-ready",
      browserStorageId: "bs-snap",
      snapshot: {
        url: "https://snap.example/page2",
        title: "Snap Page 2",
        canGoBack: true,
        canGoForward: true,
        navigation: {
          currentIndex: 1,
          entries: [
            { url: "https://snap.example/page1", title: "Page 1" },
            { url: "https://snap.example/page2", title: "Snap Page 2" },
            { url: "https://snap.example/page3", title: "Page 3" },
          ],
        },
      },
    },
    { status: "missing", browserStorageId: "bs-miss" },
    { status: "owned-by-another-window", browserStorageId: "bs-other", ownerWindowId: "win-2" },
  ]);
  const reconciled = await reconcilePersistedBrowserWorkbench("conv-lifecycle");
  expect(reconciled.ownedElsewhereIds.has("tab-other")).toBe(true);
  expect(getOwnedElsewhereBrowserTabIds("conv-lifecycle").has("tab-other")).toBe(true);
  const afterReconcile = readBrowserWorkbench("conv-lifecycle")!;
  expect(afterReconcile.tabs.find(t => t.id === "tab-live")?.isSuspended).toBe(false);
  expect(afterReconcile.tabs.find(t => t.id === "tab-snap")).toMatchObject({
    isSuspended: true,
    sessionState: "suspended",
    url: "https://snap.example/page2",
    canGoBack: true,
    canGoForward: true,
  });
  expect(afterReconcile.tabs.find(t => t.id === "tab-snap")?.navigation?.entries).toHaveLength(3);
  expect(afterReconcile.tabs.find(t => t.id === "tab-miss")?.browserStorageId).toBeUndefined();

  // 3) Restore suspended tab via restoreTab IPC
  native.restoreTab.mockResolvedValueOnce({
    restored: true,
    browserStorageId: "bs-snap",
    snapshot: {
      url: "https://snap.example/page2",
      title: "Snap Page 2",
      canGoBack: true,
      canGoForward: true,
      navigation: {
        currentIndex: 1,
        entries: [
          { url: "https://snap.example/page1", title: "Page 1" },
          { url: "https://snap.example/page2", title: "Snap Page 2" },
          { url: "https://snap.example/page3", title: "Page 3" },
        ],
      },
    },
  });
  const restoreRes = await restoreBrowserWorkbenchTab("conv-lifecycle", "tab-snap");
  expect(restoreRes?.restored).toBe(true);
  expect(readBrowserWorkbench("conv-lifecycle")?.tabs.find(t => t.id === "tab-snap")).toMatchObject({
    isSuspended: false,
    sessionState: "live-detached",
    canGoBack: true,
    canGoForward: true,
  });
});
