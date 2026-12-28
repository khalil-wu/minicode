// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { useAppStore } from "../stores";
import { currentFileWorkspaceOwner } from "../protocol/file-workspace";
import type { EditorTab } from "../stores/types";
import { selectCommandRecentFiles } from "./command-recent-files";

type State = Parameters<typeof selectCommandRecentFiles>[0];
const tab = (path: string, lastActivated: number): EditorTab => ({
  id: path, path, loading: false, content: "", original: "", lastActivated,
});
const change = (path: string, timestamp: number, event = "modified", workspaceRoot = "/repo") =>
  ({ path, timestamp, event, workspaceRoot, sequence: timestamp });
const base: State = {
  workingDirectory: "/repo", conversationId: null, conversations: [], pendingConversationSwitchId: null,
  editorTabs: [], closedEditorTabs: [], fileChanges: [], workspaceFileTabs: [],
  gitChanges: { workspaceRoot: "/repo", workingTree: [], staged: [], untracked: [], loading: false },
};
const paths = (state: Partial<State>) => selectCommandRecentFiles({ ...base, ...state }).map(item => item.path);

describe("desktop search recent files", () => {
  it("uses the actual editor and workspace switch history without crossing roots", () => {
    const before = useAppStore.getState();
    try {
      useAppStore.setState({ ...base, activeConversationDraftId: null });
      const state = useAppStore.getState();
      state.openEditorTab("src/input.ts");
      state.markTabLoaded("src/input.ts", "input");
      expect(selectCommandRecentFiles(useAppStore.getState())).toEqual([{ path: "/repo/src/input.ts", name: "input.ts" }]);
      state.closeEditorTab("src/input.ts");
      state.setWorkingDirectory("/else");
      expect(selectCommandRecentFiles(useAppStore.getState())).toEqual([]);
      state.setWorkingDirectory("/repo");
      expect(selectCommandRecentFiles(useAppStore.getState())).toEqual([{ path: "/repo/src/input.ts", name: "input.ts" }]);
      state.addFileChange({ path: "src/input.ts", timestamp: Date.now(), event: "deleted" });
      expect(selectCommandRecentFiles(useAppStore.getState())).toEqual([]);
    } finally {
      useAppStore.setState(before, true);
    }
  });

  it("merges real edit times and tab activation, dropping deleted paths and unconfirmed directories", () => {
    const state = {
      ...base, editorTabs: [tab("a.txt", 12), tab("src/b.ts", 20), tab("gone", 30)],
      closedEditorTabs: ["old.md", "src/b.ts", "new.md"],
      fileChanges: [change("src", 40), change("./a.txt", 25), change("gone", 30, "deleted"),
        change("d.ts", 21), change("src/b.ts", 33, "modify", "/other")],
      gitChanges: { ...base.gitChanges, untracked: ["d.ts", "not-recent.md"] },
    };
    expect(selectCommandRecentFiles(state)).toEqual([
      { path: "/repo/a.txt", name: "a.txt" }, { path: "/repo/d.ts", name: "d.ts" },
      { path: "/repo/src/b.ts", name: "b.ts" }, { path: "/repo/new.md", name: "new.md" },
      { path: "/repo/old.md", name: "old.md" },
    ]);
    expect(state.closedEditorTabs).toEqual(["old.md", "src/b.ts", "new.md"]);
  });

  it("allows a newer recreation, with the same timestamp favoring a deletion", () => {
    const closedEditorTabs = ["gone", "back"];
    expect(paths({ closedEditorTabs, fileChanges: [
      change("back", 12, "created"), change("/repo/back", 10, "removed"),
      change("gone", 17, "delete"), change("gone", 17),
    ] })).toEqual(["/repo/back"]);
  });

  it("preserves Windows case for display, resolves aliases and rejects virtual and escaping paths", () => {
    expect(paths({ workingDirectory: "C:\\Repo", closedEditorTabs: [
      "C:/repository/file", "C:\\Repo\\..\\escape", "file:///C:/Repo/%2e%2e/bad", "D:/other",
      "file://remote/share/file", "scm-multi-diff-source:comparison", "untitled:1", "relative/../../out",
      "FOLDER\\main.ts", "file:///c:/repo/folder/Main.ts", "folder/", "a\0b", ".",
    ] })).toEqual(["c:/repo/folder/Main.ts"]);
    expect(paths({ closedEditorTabs: ["File", "file", "/Repo/x", "/repo2/x"] })).toEqual(["/repo/file", "/repo/File"]);
  });

  it("does not mix a remote host, a stale workspace, or a pending thread switch into local results", () => {
    const state = { ...base, editorTabs: [tab("a", 1)] };
    expect(selectCommandRecentFiles(state, "ssh-team")).toEqual([]);
    expect(paths({ ...state, workingDirectory: "" })).toEqual([]);
    expect(paths({ ...state, pendingConversationSwitchId: "next" })).toEqual([]);
    expect(paths({ ...state, conversationId: "t", conversations: [
      { id: "t", title: "other", updatedAt: "", executionCwd: "/other" },
    ] })).toEqual([]);
  });

  it("checks viewer ownership and ignores invalid, failed and background buffers", () => {
    const owner = { scopeId: "home:/repo", conversationId: null, browserRoot: "/repo", executionCwd: "/repo" };
    const view = { id: "view", owner, path: "notes.txt", title: "notes", open: true, pinned: false, pane: "right" as const };
    expect(paths({
      workspaceFileTabs: [view, { ...view, path: "gone", isDeleted: true },
        { ...view, path: "foreign", owner: { ...owner, conversationId: "other" } },
        { ...view, path: "stale", owner: { ...owner, browserRoot: "/else" } }],
      editorTabs: [{ ...tab("error", 9), error: "load failed" }, tab("inactive", 0), { ...tab("wait", 2), loading: true },
        { ...tab("outside", 4), workspaceOwner: { session_id: "a", conversation_id: "", path_uri: "file:///outside" } }],
    })).toEqual(["/repo/notes.txt"]);
  });

  it("reopens a projectless file from a broader browser root without duplicating the viewer tab", () => {
    const before = useAppStore.getState();
    const cwd = "C:/tasks/2026-10-25/report";
    try {
      useAppStore.setState({ ...base, conversationId: "a", workingDirectory: cwd, draft: "keep this",
        conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "C:/tasks" }] });
      const state = useAppStore.getState();
      const owner = currentFileWorkspaceOwner(state);
      const path = cwd + "/outputs/alignment-check.md";
      const id = state.openWorkspaceFileTab(owner, path);
      const active = useAppStore.getState();
      expect(active.workspaceFileTabs[0]).toMatchObject({ id, owner, path: "2026-10-25/report/outputs/alignment-check.md" });
      const hits = selectCommandRecentFiles(active);
      expect(hits).toEqual([{ path, name: "alignment-check.md" }]);
      expect(active.openWorkspaceFileTab(currentFileWorkspaceOwner(active), hits[0].path, hits[0].name)).toBe(id);
      expect(useAppStore.getState().workspaceFileTabs).toHaveLength(1);
      expect(useAppStore.getState()).toMatchObject({ rightStackTab: `file:${id}`, draft: "keep this" });
      active.addFileChange({ path: "outputs/alignment-check.md", event: "deleted", timestamp: 1 });
      expect(selectCommandRecentFiles(useAppStore.getState())).toEqual([]);
    } finally {
      useAppStore.setState(before, true);
    }
  });

  it("restricts projectless viewer history to files inside the active execution root", () => {
    const owner = { scopeId: "conversation:t", conversationId: "t", browserRoot: "/tasks", executionCwd: "/tasks/one" };
    const view = { id: "v", owner, path: "one/report.md", title: "report.md", open: true, pinned: false, pane: "right" as const };
    const state = { workingDirectory: owner.executionCwd, conversationId: "t",
      conversations: [{ id: "t", title: "T", updatedAt: "", executionCwd: owner.executionCwd, projectlessBrowserRoot: "/tasks" }] };
    expect(paths({ ...state, workspaceFileTabs: [
      view, { ...view, path: "other/secret.md" }, { ...view, path: "one/../other/hidden.md" },
      { ...view, path: "one/remote.md", owner: { ...owner, environmentId: "ssh" } },
      { ...view, path: "one/stale.md", owner: { ...owner, executionCwd: "/tasks/other" } },
      { ...view, path: "tasks/one/alien.md", owner: { ...owner, browserRoot: "/" } },
      { ...view, path: "one/deleted.md", isDeleted: true }, { ...view, path: "one/closed.md", open: false },
    ] })).toEqual(["/tasks/one/report.md"]);
  });

  it("keeps an absolute POSIX path when previewing from the filesystem root", () => {
    const owner = { scopeId: "conversation:t", conversationId: "t", browserRoot: "/", executionCwd: "/tasks/one" };
    expect(paths({ workingDirectory: owner.executionCwd, conversationId: "t",
      conversations: [{ id: "t", title: "T", updatedAt: "", executionCwd: owner.executionCwd, projectlessBrowserRoot: "/" }],
      workspaceFileTabs: [{ id: "v", owner, path: "tasks/one/data.txt", title: "data.txt", open: true, pinned: false, pane: "right" }],
    })).toEqual(["/tasks/one/data.txt"]);
  });

  it("caps the deduplicated list at ten, sorted by latest activation", () => {
    const editorTabs = Array.from({ length: 16 }, (_, i) => tab(i + ".ts", i + 1));
    expect(paths({ editorTabs: [...editorTabs, tab("/repo/15.ts", 17)] })).toEqual(
      Array.from({ length: 10 }, (_, i) => "/repo/" + (15 - i) + ".ts"));
  });
});
