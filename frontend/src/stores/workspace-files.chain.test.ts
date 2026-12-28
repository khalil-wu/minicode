/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.hoisted(() => { Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }); });
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
import { useAppStore } from "./index";
import { draftWindowOwnerId } from "./draft-window-owner";
import { createWorkspaceSlice } from "./workspace-slice";
import { ensureCodePanelSlots } from "./shared-helpers";
import { emptyConversationWorkbenchState } from "./ui-slice";
import type { WorkspaceFileOwner } from "./types";

const home: WorkspaceFileOwner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
beforeEach(() => {
  localStorage.clear();
  const dirty = { id: "dirty", path: "keep.ts", label: "keep.ts", content: "unsaved", original: "saved", loading: false };
  useAppStore.setState({ workspaceFileTabs: [], fileBrowserRoots: {}, conversationId: null, workingDirectory: "C:/home", conversations: [],
    draft: "home draft", workspaceComposerDrafts: {}, conversationWorkbenchStates: {}, previewArtifact: null, editorTabs: [dirty], activeTabPath: dirty.path,
    appMode: "code", panelSlots: [{ id: "chat", kind: "chat", focused: true }, { id: "editor", kind: "editor", focused: false }],
    pendingConversationSwitchId: null, pendingConversationCreateId: null, pendingWorkspaceFileTabId: null, editorOpenRequests: [] });
});

describe("independent file tabs and persistent references", () => {
  it("opens two Home references without replacing previews, chat drafts or unsaved editor buffers", () => {
    const before = useAppStore.getState();
    const a = before.openWorkspaceFileTab(home, "a.ts");
    const b = useAppStore.getState().openWorkspaceFileTab(home, "b.ts");
    const state = useAppStore.getState();
    expect(state.workspaceFileTabs.map(tab => tab.id)).toEqual([a, b]);
    expect(state).toMatchObject({ conversationId: null, workingDirectory: "C:/home", draft: "home draft", previewArtifact: null, rightStackTab: `file:${b}` });
    expect(state.editorTabs).toBe(before.editorTabs);
    expect(state.conversationWorkbenchStates).toBe(before.conversationWorkbenchStates);
    state.moveWorkspaceFileTab(a, "left"); state.moveWorkspaceFileTab(b, "left");
    expect(ensureCodePanelSlots(useAppStore.getState().panelSlots).filter(slot => slot.kind === "file")).toHaveLength(2);
    useAppStore.getState().openEditorFile("next.ts");
    expect(useAppStore.getState().panelSlots.filter(slot => slot.kind === "file")).toHaveLength(2);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ path: "keep.ts", content: "unsaved", original: "saved" });
  });

  it("restores metadata after slice reconstruction and reopens a closed pin with its exact owner", () => {
    const id = useAppStore.getState().openWorkspaceFileTab(home, "notes/a.ts");
    useAppStore.getState().pinWorkspaceFileTab(id, true);
    useAppStore.getState().moveWorkspaceFileTab(id, "left");
    useAppStore.getState().closeWorkspaceFileTab(id);
    const restored = createWorkspaceSlice(useAppStore.setState, useAppStore.getState, useAppStore);
    expect(restored.workspaceFileTabs).toEqual([{ id, owner: home, path: "notes/a.ts", title: "a.ts", open: false, pinned: true, pane: "left", isPreview: false }]);
    const stored = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!).find(key => key.startsWith("minicode.workspaceFiles."))!;
    expect(localStorage.getItem(stored)).not.toContain("unsaved"); expect(localStorage.getItem(stored)).not.toContain("home draft");
    useAppStore.setState({ workspaceFileTabs: restored.workspaceFileTabs });
    useAppStore.getState().activateWorkspaceFileTab(id);
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: home, open: true, pinned: true, pane: "left" });
  });

  it("restores intact references around malformed entries without rewriting local storage or touching drafts", () => {
    const state = useAppStore.getState();
    const id = state.openWorkspaceFileTab(home, "notes/owner.md");
    state.pinWorkspaceFileTab(id, true);
    state.closeWorkspaceFileTab(id);
    const second = state.openWorkspaceFileTab(home, "notes/current.md", undefined, 2, { column: 3, endLine: 4, endColumn: 5 });
    const clean = useAppStore.getState().workspaceFileTabs;
    const key = "minicode.workspaceFiles." + draftWindowOwnerId();
    const broken = JSON.stringify([null, { ...clean[0], id: "broken", owner: undefined }, clean[0], false,
      { ...clean[1], owner: { ...home, browserRoot: 4 } }, { ...clean[0], path: null }, { ...clean[0], pane: "missing" },
      { ...clean[0], id: "" }, { ...clean[0], title: 5 }, { ...clean[0], open: "yes" }, { ...clean[1], pinned: {} },
      { ...clean[1], owner: { ...home, conversationId: 15 } }, { ...clean[1], owner: { ...home, environmentId: 2 } }, clean[1]]);
    localStorage.setItem(key, broken);
    const restored = createWorkspaceSlice(useAppStore.setState, useAppStore.getState, useAppStore);
    expect(restored.workspaceFileTabs).toEqual(clean);
    expect(localStorage.getItem(key)).toBe(broken);
    useAppStore.setState({ workspaceFileTabs: restored.workspaceFileTabs });
    state.activateWorkspaceFileTab(id);
    expect(useAppStore.getState().workspaceFileTabs).toEqual([{ ...clean[0], open: true }, clean[1]]);
    expect(useAppStore.getState().workspaceFileTabs[1]).toMatchObject({ id: second, line: 2, endLine: 4 });
    expect(useAppStore.getState().editorTabs).toBe(state.editorTabs);
    expect(useAppStore.getState().draft).toBe("home draft");
  });

  it("uses the existing switch request when a pinned reference belongs to another conversation", () => {
    const switchConversation = vi.spyOn(useAppStore.getState(), "requestConversationSwitch").mockImplementation(() => true);
    const owner = { ...home, scopeId: "conversation:owner-b", conversationId: "owner-b", executionCwd: "C:/b", browserRoot: "C:/b" };
    const id = useAppStore.getState().openWorkspaceFileTab(owner, "b.txt");
    expect(switchConversation).toHaveBeenCalledWith("owner-b");
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, pendingWorkspaceFileTabId: id, workingDirectory: "C:/home", draft: "home draft" });
    switchConversation.mockRestore();
  });

  it("clears the pending cross-conversation reference when that tab is closed before the switch lands", () => {
    const switchConversation = vi.spyOn(useAppStore.getState(), "requestConversationSwitch").mockImplementation(() => true);
    const owner = { ...home, scopeId: "conversation:owner-b", conversationId: "owner-b", executionCwd: "C:/b", browserRoot: "C:/b" };
    const id = useAppStore.getState().openWorkspaceFileTab(owner, "b.txt");
    expect(useAppStore.getState().pendingWorkspaceFileTabId).toBe(id);
    useAppStore.getState().closeWorkspaceFileTab(id);
    expect(useAppStore.getState().pendingWorkspaceFileTabId).toBeNull();
    expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
    switchConversation.mockRestore();
  });

  it("restores an older same-owner tab by its original absolute file without touching drafts, buffers or selection", () => {
    const cwd = "C:/tasks/2026-10-25/report";
    const owner = { scopeId: "conversation:a", conversationId: "a", executionCwd: cwd, browserRoot: cwd };
    const legacy = { id: "persisted-file", owner, path: "outputs/alignment-check.md", title: "alignment-check.md",
      open: true, pinned: true, pane: "left" as const, line: 7 };
    useAppStore.setState({ conversationId: "a", workingDirectory: cwd,
      conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "C:/tasks" }],
      workspaceFileTabs: [legacy], rightStackTab: `file:${legacy.id}`,
      panelSlots: [{ id: `workspace-file:${legacy.id}`, kind: "file", fileTabId: legacy.id, focused: true }],
      conversationWorkbenchStates: { a: { ...emptyConversationWorkbenchState(), draft: "hidden draft",
        attachments: [{ id: "hidden-file", name: "hidden.md", type: "text/markdown", size: 3, status: "ready" }] } } });
    const before = useAppStore.getState();
    before.reconcileWorkspaceFileTabs();
    const repaired = useAppStore.getState();
    expect(repaired.workspaceFileTabs).toEqual([{ ...legacy, owner: { ...owner, browserRoot: "C:/tasks" },
      path: "2026-10-25/report/outputs/alignment-check.md" }]);
    expect(repaired.editorTabs).toBe(before.editorTabs);
    expect(repaired.conversationWorkbenchStates).toBe(before.conversationWorkbenchStates);
    expect(repaired.panelSlots).toBe(before.panelSlots);
    expect(repaired).toMatchObject({ conversationId: "a", workingDirectory: cwd, draft: "home draft", rightStackTab: `file:${legacy.id}` });
    const restored = createWorkspaceSlice(useAppStore.setState, useAppStore.getState, useAppStore);
    expect(restored.workspaceFileTabs).toEqual(repaired.workspaceFileTabs);
    const reopened = useAppStore.getState().openWorkspaceFileTab(owner, "outputs/alignment-check.md");
    expect(reopened).toBe(legacy.id);
    expect(useAppStore.getState().workspaceFileTabs).toHaveLength(1);
  });

  it("waits for authoritative metadata and never retargets a genuine stale execution owner", () => {
    const cwd = "C:/tasks/2026-10-25/report";
    const legacy = { id: "late-owner", owner: { scopeId: "conversation:a", conversationId: "a", executionCwd: cwd, browserRoot: cwd },
      path: "outputs/report.md", title: "report.md", open: true, pinned: false, pane: "right" as const };
    useAppStore.setState({ workingDirectory: cwd, workspaceFileTabs: [legacy], conversations: [] });
    useAppStore.getState().reconcileWorkspaceFileTabs();
    expect(useAppStore.getState().workspaceFileTabs[0]).toBe(legacy);
    useAppStore.setState({ conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: "C:/different", projectlessBrowserRoot: "C:/tasks" }] });
    useAppStore.getState().reconcileWorkspaceFileTabs();
    expect(useAppStore.getState().workspaceFileTabs[0]).toBe(legacy);
    useAppStore.setState({ conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "C:/tasks" }] });
    useAppStore.getState().reconcileWorkspaceFileTabs();
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ id: legacy.id, path: "2026-10-25/report/outputs/report.md",
      owner: { executionCwd: cwd, browserRoot: "C:/tasks" } });
  });
});

describe("single-click browsing reuses the scope's transient tab in place", () => {
  it("persists the selected comparison and exact match range, replaces it in place and retains comparison on same-file reopen", () => {
    const root = `${home.browserRoot}/selected`;
    const first = useAppStore.getState().openWorkspaceFileTab(home, "selected/removed.md", undefined, 3,
      { transient: true, workspaceRoot: root, comparisonTarget: { source: "commit", commitSha: "selected-commit" }, isDeleted: true,
        column: 4, endLine: 5, endColumn: 8 });
    const restored = createWorkspaceSlice(useAppStore.setState, useAppStore.getState, useAppStore);
    expect(restored.workspaceFileTabs[0]).toMatchObject({ id: first, owner: home, path: "selected/removed.md", workspaceRoot: root,
      comparisonTarget: { source: "commit", commitSha: "selected-commit" }, isDeleted: true, line: 3, column: 4, endLine: 5, endColumn: 8 });
    const second = useAppStore.getState().openWorkspaceFileTab(home, "selected/staged.txt", undefined, undefined,
      { transient: true, workspaceRoot: root, comparisonTarget: { source: "staged" }, isDeleted: false });
    expect(second).toBe(first);
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ path: "selected/staged.txt", workspaceRoot: root, comparisonTarget: { source: "staged" }, isDeleted: false });
    expect(useAppStore.getState().workspaceFileTabs[0].line).toBeUndefined();
    useAppStore.getState().openWorkspaceFileTab(home, "selected/staged.txt", undefined, 6,
      { transient: true, workspaceRoot: root, column: 2, endLine: 6, endColumn: 5 });
    const state = useAppStore.getState();
    expect(state.workspaceFileTabs[0]).toMatchObject({ id: first, path: "selected/staged.txt", workspaceRoot: root, line: 6, column: 2, endLine: 6, endColumn: 5 });
    expect(state.workspaceFileTabs[0].comparisonTarget).toEqual({ source: "staged" });
    expect(state.workspaceFileTabs[0].isDeleted).toBe(false);
    expect(state).toMatchObject({ workingDirectory: home.executionCwd, draft: "home draft" });
    expect(state.editorTabs[0]).toMatchObject({ content: "unsaved", original: "saved" });
  });

  it("retains a deleted same-file comparison, accepts an explicit new comparison and clears metadata for a different file", () => {
    const root = `${home.browserRoot}/selected`;
    const id = useAppStore.getState().openWorkspaceFileTab(home, "selected/removed.md", undefined, undefined,
      { transient: true, workspaceRoot: root, comparisonTarget: { source: "commit", commitSha: "removed-at-commit" }, isDeleted: true });
    useAppStore.getState().openWorkspaceFileTab(home, "selected/removed.md", undefined, 8, { transient: true, column: 2 });
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ id, line: 8, column: 2, isDeleted: true,
      workspaceRoot: root, comparisonTarget: { source: "commit", commitSha: "removed-at-commit" } });
    useAppStore.getState().openWorkspaceFileTab(home, "selected/removed.md", undefined, undefined,
      { comparisonTarget: { source: "unstaged" }, isDeleted: false });
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ comparisonTarget: { source: "unstaged" }, isDeleted: false });
    expect(useAppStore.getState().openWorkspaceFileTab(home, "next.ts", undefined, undefined, { transient: true })).toBe(id);
    const changed = useAppStore.getState().workspaceFileTabs[0];
    expect(changed).toMatchObject({ id, path: "next.ts" });
    expect(changed.comparisonTarget).toBeUndefined(); expect(changed.isDeleted).toBeUndefined();
    expect(changed.line).toBeUndefined(); expect(changed.workspaceRoot).toBeUndefined();
  });

  it("replaces the transient tab on the next single click and keeps its id so the viewer does not remount", () => {
    const first = useAppStore.getState().openWorkspaceFileTab(home, "a.ts", undefined, undefined, { transient: true });
    const second = useAppStore.getState().openWorkspaceFileTab(home, "sub/b.ts", undefined, undefined, { transient: true });
    const state = useAppStore.getState();
    expect(second).toBe(first);
    expect(state.workspaceFileTabs).toHaveLength(1);
    expect(state.workspaceFileTabs[0]).toMatchObject({ id: first, path: "sub/b.ts", title: "b.ts", transient: true, open: true });
    expect(state.rightStackTab).toBe(`file:${first}`);
  });

  it("keeps a double-clicked or pinned tab and opens the next single click beside it", () => {
    const kept = useAppStore.getState().openWorkspaceFileTab(home, "a.ts", undefined, undefined, { transient: true });
    useAppStore.getState().openWorkspaceFileTab(home, "a.ts", undefined, undefined, { transient: false });
    const next = useAppStore.getState().openWorkspaceFileTab(home, "b.ts", undefined, undefined, { transient: true });
    expect(next).not.toBe(kept);
    expect(useAppStore.getState().workspaceFileTabs.map(tab => [tab.path, tab.transient])).toEqual([["a.ts", false], ["b.ts", true]]);
    useAppStore.getState().pinWorkspaceFileTab(next, true);
    const afterPin = useAppStore.getState().openWorkspaceFileTab(home, "c.ts", undefined, undefined, { transient: true });
    expect(afterPin).not.toBe(next);
    expect(useAppStore.getState().workspaceFileTabs.map(tab => tab.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("never turns an existing permanent tab transient and keeps a different-scope transient tab", () => {
    const permanent = useAppStore.getState().openWorkspaceFileTab(home, "a.ts");
    expect(useAppStore.getState().openWorkspaceFileTab(home, "a.ts", undefined, undefined, { transient: true })).toBe(permanent);
    expect(useAppStore.getState().workspaceFileTabs[0].transient).toBeFalsy();
    const other: WorkspaceFileOwner = { scopeId: "home:C:/other", conversationId: null, executionCwd: "C:/other", browserRoot: "C:/other" };
    const otherTransient = useAppStore.getState().openWorkspaceFileTab(other, "x.ts", undefined, undefined, { transient: true });
    const homeTransient = useAppStore.getState().openWorkspaceFileTab(home, "b.ts", undefined, undefined, { transient: true });
    expect(homeTransient).not.toBe(otherTransient);
    expect(useAppStore.getState().workspaceFileTabs.map(tab => tab.path)).toEqual(["a.ts", "x.ts", "b.ts"]);
  });
});
