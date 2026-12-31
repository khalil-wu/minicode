/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { WorkspaceFileTab } from "../stores/types";
import {
  PINNED_CONTENT_TAB_UNPINNED_EVENT,
  PINNED_CONTENT_TABS_CHANGED_EVENT,
  getPinnedContentTabsStorageSnapshot,
  mergePinnedContentTabs,
  notifyPinnedContentTabsChanged,
  registerPinnedContentTabRevealHandler,
  revealPinnedContentTab,
  unpinPinnedContentTab,
  type PinnedContentTabRecord,
} from "./pinned-content-tabs";

const PERSIST_KEY = "minicode:right-panel-tabs:v1";
const LEGACY_KEY = "minicode:right-pinned-tabs:v1";

function fileTab(overrides: Partial<WorkspaceFileTab> = {}): WorkspaceFileTab {
  return {
    id: "file-1",
    owner: { scopeId: "conversation:conv-file", conversationId: "conv-file", executionCwd: "C:/ws", browserRoot: "C:/ws" },
    path: "src/app.ts",
    title: "app.ts",
    open: true,
    pinned: true,
    pane: "right",
    ...overrides,
  };
}

let originalSwitch: ReturnType<typeof useAppStore.getState>["requestConversationSwitch"];

beforeEach(() => {
  originalSwitch = useAppStore.getState().requestConversationSwitch;
  localStorage.removeItem(PERSIST_KEY);
  localStorage.removeItem(LEGACY_KEY);
  useAppStore.setState({
    workspaceFileTabs: [],
    conversationId: null,
    workingDirectory: "C:/ws",
    rightPanelOpen: false,
    rightStackTab: "tasks",
    pendingConversationSwitchId: null,
  });
  notifyPinnedContentTabsChanged();
});

afterEach(() => {
  useAppStore.setState({ requestConversationSwitch: originalSwitch, workspaceFileTabs: [] });
  localStorage.removeItem(PERSIST_KEY);
  localStorage.removeItem(LEGACY_KEY);
  notifyPinnedContentTabsChanged();
});

describe("pinned content tabs aggregation", () => {
  it("flattens persisted scope pins and legacy keys with scope, kind and route metadata", () => {
    localStorage.setItem(PERSIST_KEY, JSON.stringify({
      "conv-a": {
        tabs: ["tasks"],
        order: [],
        active: "tasks",
        pins: [
          { key: "browser:tab-1", panel: "browser", nativeId: "tab-1", title: "Docs", routePath: "https://example.com", order: 2 },
          { key: "diff", panel: "diff", title: "变更", order: 1 },
        ],
      },
      "embedded:preview": {
        tabs: ["tasks"], order: [], active: "tasks",
        pins: [{ key: "tasks", panel: "tasks", order: 0 }],
      },
    }));
    localStorage.setItem(LEGACY_KEY, JSON.stringify({
      "conv-a": ["browser:tab-1", "terminal:term-9"],
      "conv-b": ["tasks"],
    }));
    notifyPinnedContentTabsChanged();

    const records = getPinnedContentTabsStorageSnapshot();
    expect(records.map(record => [record.scope, record.key, record.tabKind, record.order])).toEqual([
      ["conv-a", "diff", "diff", 1],
      ["conv-a", "browser:tab-1", "browser", 2],
      ["conv-a", "terminal:term-9", "terminal", 3],
      ["conv-b", "tasks", "tasks", 4],
    ]);
    const browser = records.find(record => record.key === "browser:tab-1")!;
    expect(browser).toMatchObject({ panel: "browser", nativeId: "tab-1", title: "Docs", routePath: "https://example.com", scope: "conv-a" });
    expect(records.find(record => record.key === "terminal:term-9")).toMatchObject({ nativeId: "term-9", panel: "terminal", routePath: "terminal:term-9" });
  });

  it("merges pinned workspace files once and enriches stale file routes", () => {
    const stored: PinnedContentTabRecord[] = [{
      key: "file:file-1", panel: "file:file-1", tabKind: "file", scope: "conv-file",
      title: "old title", path: "old/path.ts", order: 1, fileTabId: "file-1",
    }];
    const current = fileTab({ line: 12, column: 4 });
    const other = fileTab({
      id: "file-2", path: "docs/readme.md", title: "readme.md",
      owner: { scopeId: "home:C:/ws", conversationId: null, executionCwd: "C:/ws", browserRoot: "C:/ws" },
    });
    const merged = mergePinnedContentTabs(stored, [current, other]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      key: "file:file-1", scope: "conv-file", tabKind: "file", title: "app.ts", path: "src/app.ts",
      routePath: "src/app.ts", fileTabId: "file-1",
    });
    expect(merged[1]).toMatchObject({
      key: "file:file-2", scope: "home:C:/ws", tabKind: "file", title: "readme.md", path: "docs/readme.md",
      routePath: "docs/readme.md", conversationId: null, order: 2,
    });
  });
});

describe("pinned content tab unpin and reveal", () => {
  it("removes a pin from the snapshot, legacy map and pinned file tab and notifies listeners", () => {
    localStorage.setItem(PERSIST_KEY, JSON.stringify({
      "conv-file": {
        tabs: ["file:file-1"], order: [], active: "file:file-1",
        pins: [{ key: "file:file-1", panel: "file:file-1", fileTabId: "file-1", path: "src/app.ts", order: 1 }],
      },
    }));
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ "conv-file": ["file:file-1"] }));
    useAppStore.setState({ workspaceFileTabs: [fileTab()], conversationId: "conv-file" });
    notifyPinnedContentTabsChanged();
    const changed = vi.fn();
    const unpinned = vi.fn();
    window.addEventListener(PINNED_CONTENT_TABS_CHANGED_EVENT, changed);
    window.addEventListener(PINNED_CONTENT_TAB_UNPINNED_EVENT, unpinned);

    unpinPinnedContentTab({ scope: "conv-file", key: "file:file-1", fileTabId: "file-1" });

    window.removeEventListener(PINNED_CONTENT_TABS_CHANGED_EVENT, changed);
    window.removeEventListener(PINNED_CONTENT_TAB_UNPINNED_EVENT, unpinned);
    expect(changed).toHaveBeenCalled();
    expect(unpinned.mock.calls[0][0].detail).toEqual({ scope: "conv-file", keys: ["file:file-1"] });
    expect(JSON.parse(localStorage.getItem(PERSIST_KEY)! )["conv-file"].pins).toEqual([]);
    expect(JSON.parse(localStorage.getItem(LEGACY_KEY)! )["conv-file"]).toEqual([]);
    expect(useAppStore.getState().workspaceFileTabs[0].pinned).toBe(false);
    expect(getPinnedContentTabsStorageSnapshot()).toEqual([]);
  });

  it("reveals a pinned file tab through the workspace store and reports missing files unavailable", async () => {
    useAppStore.setState({ workspaceFileTabs: [fileTab({ open: false, pane: "right" })], conversationId: "conv-file" });
    const revealed = await revealPinnedContentTab({
      key: "file:file-1", panel: "file:file-1", tabKind: "file", scope: "conv-file", fileTabId: "file-1", path: "src/app.ts",
    });
    expect(revealed).toBe("revealed");
    expect(useAppStore.getState().workspaceFileTabs[0].open).toBe(true);

    const unavailable = await revealPinnedContentTab({
      key: "file:gone", panel: "file:gone", tabKind: "file", scope: "conv-file", fileTabId: "gone",
    });
    expect(unavailable).toBe("unavailable");
  });

  it("routes same-scope reveals to the mounted right panel and reports unavailable without a handler", async () => {
    useAppStore.setState({ conversationId: "conv-reveal" });
    const pin: PinnedContentTabRecord = { key: "diff", panel: "diff", tabKind: "diff", scope: "conv-reveal", order: 1 };
    await expect(revealPinnedContentTab(pin)).resolves.toBe("unavailable");
    const handler = vi.fn(async () => "revealed" as const);
    const unregister = registerPinnedContentTabRevealHandler("conv-reveal", handler);
    try {
      await expect(revealPinnedContentTab(pin)).resolves.toBe("revealed");
      expect(handler).toHaveBeenCalledWith(pin);
    } finally {
      unregister();
    }
  });

  it("switches to the owning conversation and reveals once the right panel registers for that scope", async () => {
    const requestConversationSwitch = vi.fn();
    useAppStore.setState({ conversationId: "conv-home", requestConversationSwitch });
    const pin: PinnedContentTabRecord = {
      key: "tasks", panel: "tasks", tabKind: "tasks", scope: "conv-target", conversationId: "conv-target", order: 1,
    };
    const pending = revealPinnedContentTab(pin);
    expect(requestConversationSwitch).toHaveBeenCalledExactlyOnceWith("conv-target");
    useAppStore.setState({ conversationId: "conv-target" });
    const handler = vi.fn(async () => "revealed" as const);
    const unregister = registerPinnedContentTabRevealHandler("conv-target", handler);
    try {
      await expect(pending).resolves.toBe("revealed");
      expect(handler).toHaveBeenCalledWith(pin);
    } finally {
      unregister();
    }
  });
});
