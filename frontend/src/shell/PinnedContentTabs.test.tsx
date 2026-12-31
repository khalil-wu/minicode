/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "../stores";
import type { WorkspaceFileTab } from "../stores/types";
import { ToastContainer } from "../overlays/ToastContainer";
import { PinnedContentTabs } from "./PinnedContentTabs";
import { notifyPinnedContentTabsChanged } from "./pinned-content-tabs";

const PERSIST_KEY = "minicode:right-panel-tabs:v1";
const LEGACY_KEY = "minicode:right-pinned-tabs:v1";

function pinnedFileTab(overrides: Partial<WorkspaceFileTab> = {}): WorkspaceFileTab {
  return {
    id: "file-ui-1",
    owner: { scopeId: "conversation:scope-ui", conversationId: "scope-ui", executionCwd: "C:/ws", browserRoot: "C:/ws" },
    path: "src/ui.ts",
    title: "ui.ts",
    open: true,
    pinned: true,
    pane: "right",
    ...overrides,
  };
}

function seedPins(pins: unknown[], legacy: Record<string, string[]> = {}) {
  localStorage.setItem(PERSIST_KEY, JSON.stringify({
    "scope-ui": { tabs: ["tasks"], order: [], active: "tasks", pins },
  }));
  localStorage.setItem(LEGACY_KEY, JSON.stringify(legacy));
  notifyPinnedContentTabsChanged();
}

const rowFor = (key: string) => document.querySelector<HTMLElement>(`[data-pinned-content-tab-id="scope-ui:${key}"]`);

beforeEach(() => {
  localStorage.removeItem(PERSIST_KEY);
  localStorage.removeItem(LEGACY_KEY);
  useAppStore.setState({
    workspaceFileTabs: [],
    conversationId: "scope-ui",
    workingDirectory: "C:/ws",
    rightStackTab: "tasks",
    rightPanelOpen: true,
  });
  notifyPinnedContentTabsChanged();
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(PERSIST_KEY);
  localStorage.removeItem(LEGACY_KEY);
  notifyPinnedContentTabsChanged();
});

describe("PinnedContentTabs sidebar list", () => {
  it("renders persisted, legacy and pinned file tabs with Codex pin identities and actions", async () => {
    seedPins([
      { key: "diff", panel: "diff", title: "变更", routePath: "diff", tabKind: "diff", conversationId: "scope-ui", order: 1 },
      { key: "browser:tab-1", panel: "browser", nativeId: "tab-1", title: "Docs", routePath: "https://example.com", tabKind: "browser", conversationId: "scope-ui", order: 2 },
      { key: "terminal:term-1", panel: "terminal", nativeId: "term-1", title: "终端 1", tabKind: "terminal", conversationId: "scope-ui", order: 3 },
      { key: "file:gone", panel: "file:gone", fileTabId: "gone", title: "gone.ts", path: "src/gone.ts", tabKind: "file", order: 4 },
    ], { "scope-ui": ["tasks"] });
    useAppStore.setState({ workspaceFileTabs: [pinnedFileTab()] });
    render(<PinnedContentTabs />);

    for (const name of ["变更", "Docs", "终端 1", "gone.ts", "ui.ts", "上下文"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    const diffRow = rowFor("diff")!;
    expect(diffRow.getAttribute("data-pinned-content-tab-scope")).toBe("scope-ui");
    expect(diffRow.getAttribute("data-pinned-content-tab-kind")).toBe("diff");
    expect(diffRow.getAttribute("data-active")).toBeNull();
    expect(rowFor("tasks")!.getAttribute("data-active")).toBe("true");
    expect(rowFor("browser:tab-1")!.getAttribute("data-pinned-content-tab-kind")).toBe("browser");
    expect(screen.getAllByRole("button", { name: "取消置顶标签页" })).toHaveLength(6);
    expect(screen.getAllByRole("button", { name: "选项卡选项" })).toHaveLength(6);
  });

  it("unpins a persisted pinned tab from its row action without disturbing other pins", async () => {
    seedPins([
      { key: "diff", panel: "diff", title: "变更", order: 1 },
      { key: "tasks", panel: "tasks", title: "上下文", order: 2 },
    ], { "scope-ui": ["tasks"] });
    render(<PinnedContentTabs />);

    fireEvent.click(within(rowFor("diff")!).getByRole("button", { name: "取消置顶标签页" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "变更" })).toBeNull());
    expect(screen.getByRole("button", { name: "上下文" })).toBeTruthy();
    const stored = JSON.parse(localStorage.getItem(PERSIST_KEY)!)["scope-ui"];
    expect(stored.pins.map((pin: { key: string }) => pin.key)).toEqual(["tasks"]);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(LEGACY_KEY)!)).toEqual({ "scope-ui": ["tasks"] }));
  });

  it("opens the tab options menu and unpins from the menu item", async () => {
    seedPins([{ key: "browser:tab-1", panel: "browser", nativeId: "tab-1", title: "Docs", order: 1 }]);
    render(<PinnedContentTabs />);

    fireEvent.click(within(rowFor("browser:tab-1")!).getByRole("button", { name: "选项卡选项" }));
    const menu = await screen.findByRole("menu", { name: "选项卡选项" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "从侧边栏取消置顶" }));

    await waitFor(() => expect(rowFor("browser:tab-1")).toBeNull());
    expect(JSON.parse(localStorage.getItem(PERSIST_KEY)!)["scope-ui"].pins).toEqual([]);
  });

  it("opens the same options menu from a row context menu", async () => {
    seedPins([{ key: "diff", panel: "diff", title: "变更", order: 1 }]);
    render(<PinnedContentTabs />);

    fireEvent.contextMenu(rowFor("diff")!, { clientX: 40, clientY: 80 });
    const menu = await screen.findByRole("menu", { name: "选项卡选项" });
    expect(within(menu).getByRole("menuitem", { name: "从侧边栏取消置顶" })).toBeTruthy();
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu", { name: "选项卡选项" })).toBeNull());
  });

  it("reveals a pinned file tab by activating its workspace route", async () => {
    seedPins([{ key: "file:file-ui-1", panel: "file:file-ui-1", fileTabId: "file-ui-1", title: "ui.ts", path: "src/ui.ts", order: 1 }]);
    useAppStore.setState({ workspaceFileTabs: [pinnedFileTab({ open: false })] });
    render(<PinnedContentTabs />);

    fireEvent.click(screen.getByRole("button", { name: "ui.ts" }));

    await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0].open).toBe(true));
  });

  it("shows the Codex unavailable toast with an unpin action when the pinned route is gone", async () => {
    seedPins([{ key: "file:gone-route", panel: "file:gone-route", fileTabId: "gone-route", title: "gone.ts", path: "src/gone.ts", order: 1 }]);
    render(<><PinnedContentTabs /><ToastContainer /></>);

    fireEvent.click(screen.getByRole("button", { name: "gone.ts" }));

    await screen.findByText("此来源标签页不可用。你可以保留置顶状态，也可以取消置顶。");
    fireEvent.click(screen.getByRole("button", { name: "从侧边栏取消置顶" }));

    await waitFor(() => expect(rowFor("file:gone-route")).toBeNull());
    expect(JSON.parse(localStorage.getItem(PERSIST_KEY)!)["scope-ui"].pins).toEqual([]);
  });
});
