/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./index";
import { flushEditorDrafts } from "./editor-drafts";
import { clearEditorWorkspaceBufferCacheForTests, loadEditorViewState, loadPersistedEditorTabs, persistEditorViewState } from "./shared-helpers";
import type { EditorTab } from "./types";

const root = "/tab-order-A";
const tab = (path: string, extra: Partial<EditorTab> = {}): EditorTab => ({ id: `order-${path}`, path,
  content: `saved ${path}`, original: `saved ${path}`, contentHash: `hash-${path}`, loading: false, recoveryPending: false,
  workspaceOwner: { session_id: "order-session", conversation_id: "order-conversation", environment_id: "order-environment", path_uri: `file://${root}/${path}` }, ...extra });

beforeEach(async () => {
  await flushEditorDrafts();
  localStorage.clear();
  clearEditorWorkspaceBufferCacheForTests();
  useAppStore.setState({ workingDirectory: root, appMode: "code", editorTabs: [], activeTabPath: null, activeEditorPath: null,
    activeEditorOpenRequestId: null, editorOpenRequests: [], conversationId: null, draft: "ORDER_MAIN_DRAFT", workspaceComposerDrafts: {},
    panelSlots: [{ id: "order-editor", kind: "editor", label: "File", focused: true }] });
});
afterEach(async () => { await flushEditorDrafts(); });

describe("FE-EDITOR tab reorder and sticky store contracts", () => {
  it("moves an existing dirty tab to the beginning and end without replacing its buffer, owner or view state", () => {
    const pendingBufferTransactions = [{ id: "preserve-transaction", before: "saved c.ts", after: "dirty c.ts" }];
    const tabs = [tab("a.ts"), tab("b.ts"), tab("c.ts", { content: "dirty c.ts", pendingBufferTransactions })];
    useAppStore.setState({ editorTabs: tabs, activeTabPath: "a.ts", activeEditorPath: "a.ts" });
    const viewState = { selection: { startLineNumber: 1, startColumn: 3, endLineNumber: 1, endColumn: 7 }, scrollTop: 185 };
    persistEditorViewState(root, "c.ts", viewState);
    useAppStore.getState().moveEditorTab(tabs[2].id, 0, root);
    expect(useAppStore.getState().editorTabs).toEqual([tabs[2], tabs[0], tabs[1]]);
    expect(useAppStore.getState().editorTabs[0]).toBe(tabs[2]);
    expect(useAppStore.getState().editorTabs[0].pendingBufferTransactions).toBe(pendingBufferTransactions);
    expect(loadEditorViewState(root, "c.ts")).toEqual(viewState);
    useAppStore.getState().moveEditorTab(tabs[2].id, 2, root);
    expect(useAppStore.getState().editorTabs).toEqual(tabs);
    expect(useAppStore.getState()).toMatchObject({ activeTabPath: "a.ts", activeEditorPath: "a.ts", draft: "ORDER_MAIN_DRAFT" });
  });

  it("keeps a moved preview while preserving its stable ID and ordinary status", () => {
    const preview = tab("c.ts", { preview: true });
    useAppStore.setState({ editorTabs: [tab("a.ts"), tab("b.ts"), preview], activeTabPath: "c.ts", activeEditorPath: "c.ts" });
    useAppStore.getState().moveEditorTab(preview.id, 0, root);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ ...preview, preview: false });
    expect(useAppStore.getState().editorTabs[0].pinned).toBeUndefined();
    expect(useAppStore.getState().activeTabPath).toBe("c.ts");
  });

  it("reorders within the existing pinned and ordinary partitions without changing pinned membership", () => {
    const tabs = [tab("p1.ts", { pinned: true }), tab("p2.ts", { pinned: true }), tab("a.ts"), tab("b.ts")];
    useAppStore.setState({ editorTabs: tabs, activeTabPath: "a.ts", activeEditorPath: "a.ts" });
    useAppStore.getState().moveEditorTab(tabs[3].id, 0, root);
    expect(useAppStore.getState().editorTabs).toEqual([tabs[0], tabs[1], tabs[3], tabs[2]]);
    useAppStore.getState().moveEditorTab(tabs[1].id, 3, root);
    expect(useAppStore.getState().editorTabs).toEqual([tabs[0], tabs[1], tabs[3], tabs[2]]);
    useAppStore.getState().moveEditorTab(tabs[1].id, 0, root);
    expect(useAppStore.getState().editorTabs).toEqual([tabs[1], tabs[0], tabs[3], tabs[2]]);
    expect(useAppStore.getState().editorTabs.map(item => Boolean(item.pinned))).toEqual([true, true, false, false]);
  });

  it("rejects stale workspaces, removed tab identities and invalid indices without changing order", () => {
    const tabs = [tab("a.ts"), tab("b.ts")];
    useAppStore.setState({ editorTabs: tabs, activeTabPath: "a.ts" });
    useAppStore.getState().moveEditorTab("removed-buffer", 0, root);
    useAppStore.getState().moveEditorTab(tabs[1].id, Number.NaN, root);
    useAppStore.getState().moveEditorTab(tabs[1].id, 0, "/tab-order-B");
    expect(useAppStore.getState().editorTabs).toBe(tabs);
  });

  it("persists each workspace's tab order separately and restores the dirty buffer on a round trip", async () => {
    const tabs = [tab("a.ts"), tab("b.ts"), tab("c.ts", { content: "DIRTY_C_PRESERVED" })];
    useAppStore.setState({ editorTabs: tabs, activeTabPath: "a.ts", activeEditorPath: "a.ts" });
    useAppStore.getState().moveEditorTab(tabs[2].id, 0, root);
    await flushEditorDrafts();
    expect(loadPersistedEditorTabs(root).map(item => item.path)).toEqual(["c.ts", "a.ts", "b.ts"]);
    useAppStore.getState().setWorkingDirectory("/tab-order-B");
    expect(useAppStore.getState().draft).toBe("");
    useAppStore.getState().setDraft("ORDER_OTHER_DRAFT");
    const other = [tab("d.ts"), tab("e.ts")];
    useAppStore.setState({ editorTabs: other, activeTabPath: "d.ts", activeEditorPath: "d.ts" });
    useAppStore.getState().moveEditorTab(other[1].id, 0, "/tab-order-B");
    useAppStore.getState().setWorkingDirectory(root);
    expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["c.ts", "a.ts", "b.ts"]);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ id: tabs[2].id, content: "DIRTY_C_PRESERVED", original: tabs[2].original, workspaceOwner: tabs[2].workspaceOwner });
    expect(useAppStore.getState().activeTabPath).toBe("a.ts");
    expect(useAppStore.getState().draft).toBe("ORDER_MAIN_DRAFT");
    useAppStore.getState().setWorkingDirectory("/tab-order-B");
    expect(useAppStore.getState().editorTabs.map(item => item.path)).toEqual(["e.ts", "d.ts"]);
    expect(useAppStore.getState().draft).toBe("ORDER_OTHER_DRAFT");
  });

  it("ordinary Close All retains sticky buffers and their pending open requests", () => {
    const sticky = tab("a.ts", { pinned: true, content: "PINNED_DIRTY" });
    useAppStore.setState({ editorTabs: [sticky, tab("b.ts")], activeTabPath: "b.ts", activeEditorPath: "b.ts",
      editorOpenRequests: [{ id: "keep-request", path: "a.ts" }, { id: "remove-request", path: "b.ts" }], activeEditorOpenRequestId: "keep-request" });
    useAppStore.getState().closeAllEditorTabs();
    expect(useAppStore.getState().editorTabs).toEqual([sticky]);
    expect(useAppStore.getState().editorTabs[0]).toBe(sticky);
    expect(useAppStore.getState()).toMatchObject({ activeTabPath: "a.ts", activeEditorPath: "a.ts", editorOpenRequests: [{ id: "keep-request", path: "a.ts" }], activeEditorOpenRequestId: "keep-request", draft: "ORDER_MAIN_DRAFT" });
  });

  it("ordinary Close Others retains sticky buffers and keeps the explicit context preview", () => {
    const sticky = tab("p.ts", { pinned: true, content: "PINNED_DIRTY" });
    const selected = tab("a.ts", { preview: true });
    useAppStore.setState({ editorTabs: [sticky, selected, tab("b.ts")], activeTabPath: "b.ts" });
    useAppStore.getState().closeOtherEditorTabs(selected.path);
    expect(useAppStore.getState().editorTabs).toEqual([sticky, { ...selected, preview: false }]);
    expect(useAppStore.getState().editorTabs[0]).toBe(sticky);
    expect(useAppStore.getState().editorTabs[1].pinned).toBeUndefined();
  });
});
