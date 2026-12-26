// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { useAppStore } from "../stores";
import type { EditorTab } from "../stores/types";
import { selectCommandRecentFiles } from "./commandRecentFiles";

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

  it("caps the deduplicated list at ten, sorted by latest activation", () => {
    const editorTabs = Array.from({ length: 16 }, (_, i) => tab(i + ".ts", i + 1));
    expect(paths({ editorTabs: [...editorTabs, tab("/repo/15.ts", 17)] })).toEqual(
      Array.from({ length: 10 }, (_, i) => "/repo/" + (15 - i) + ".ts"));
  });
});
