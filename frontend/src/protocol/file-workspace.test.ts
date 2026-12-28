import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sessionId: "session-a" as string | null, fetch: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => mocks.sessionId ? { sessionId: mocks.sessionId } : null }));
vi.mock("./api", () => ({ apiBase: () => "http://127.0.0.1:8000", authHeaders: () => ({ "X-MiniCode-Token": "secret" }), fetchWithTimeout: mocks.fetch,
  ApiError: class extends Error { constructor(public status: number, message: string) { super(message); } }, errorMessageFromResponseText: (body: string) => JSON.parse(body).detail }));
import { fileWorkspaceOwner, readFileWorkspaceApplyPatch, readFileWorkspaceBranches, readFileWorkspaceChanges, readFileWorkspaceDiff,
  readFileWorkspaceComparisonDiff, readFileWorkspaceComparisonOriginal, readFileWorkspaceComparisonPreview,
  readFileWorkspaceBinarySnapshot, readFileWorkspaceOriginal, readFileWorkspacePreview, readFileWorkspaceTree, reconcileWorkspaceFileTab, searchFileWorkspace, workspaceFileAbsolutePath, workspaceFileSystemRoot } from "./file-workspace";
import type { WorkspaceFileOwner, WorkspaceFileTab } from "../stores/types";

const home: WorkspaceFileOwner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
const chat: WorkspaceFileOwner = { scopeId: "conversation:a", conversationId: "a", executionCwd: "C:/tasks/a", browserRoot: "C:/Users/a/Documents", environmentId: "local-a" };
beforeEach(() => { mocks.fetch.mockReset().mockImplementation(async () => new Response(JSON.stringify({ entries: [], results: [], files: [], diff: "", is_git_repo: true }))); mocks.sessionId = "session-a"; });
const urlAt = (index: number) => new URL(String(mocks.fetch.mock.calls[index][0]));

describe("captured file workspace HTTP ownership", () => {
  it("reads Home without creating a conversation and preserves literal paths", async () => {
    mocks.sessionId = null;
    await readFileWorkspaceTree(home);
    await readFileWorkspaceOriginal(home, "notes/a#b & c.txt");
    await searchFileWorkspace(home, "deep child");
    expect(urlAt(0).pathname).toBe("/api/workspace/tree");
    expect(urlAt(1).searchParams.get("path")).toBe("notes/a#b & c.txt");
    for (const call of mocks.fetch.mock.calls) {
      const url = new URL(String(call[0]));
      expect(url.searchParams.get("workspace_root")).toBe("C:/home");
      expect(url.searchParams.has("session_id")).toBe(false);
      expect(url.searchParams.has("conversation_id")).toBe(false);
    }
    expect(urlAt(2).searchParams.get("query")).toBe("deep child");
  });

  it.each(["/", "C:/"])("uses a non-empty relative request for the real %s filesystem root", async root => {
    await readFileWorkspaceTree({ scopeId: `home:${root}`, conversationId: null, executionCwd: root, browserRoot: root }, root);
    expect(Object.fromEntries(urlAt(0).searchParams)).toEqual({ workspace_root: root, path: "." });
  });

  it("keeps browser reads and comparisons with the captured executor", async () => {
    await readFileWorkspaceTree(chat);
    await readFileWorkspaceBranches(chat, undefined, "origin/main");
    await readFileWorkspaceChanges(chat, { source: "commit", commitSha: "abc" }, true);
    await readFileWorkspaceApplyPatch(chat, { source: "branch", baseBranch: "origin/main" });
    expect(urlAt(0).pathname).toBe("/api/workspace/browser-tree");
    expect(urlAt(0).searchParams.get("execution_cwd")).toBe(chat.executionCwd);
    expect(urlAt(0).searchParams.get("browser_root")).toBe(chat.browserRoot);
    for (const call of mocks.fetch.mock.calls) {
      const params = new URL(String(call[0])).searchParams;
      expect(params.get("conversation_id")).toBe("a"); expect(params.get("session_id")).toBe("session-a");
      expect(params.get("environment_id")).toBe("local-a");
    }
    expect(urlAt(1).searchParams.get("base_branch")).toBe("origin/main");
    expect(Object.fromEntries(urlAt(2).searchParams)).toMatchObject({ workspace_root: chat.executionCwd, source: "commit", commit_sha: "abc", hide_whitespace: "true" });
    expect(Object.fromEntries(urlAt(3).searchParams)).toMatchObject({ source: "branch", base_branch: "origin/main", for_apply: "true" });
  });

  it("selects a child repository directory without replacing its executor owner", async () => {
    await readFileWorkspaceBranches(chat, undefined, "origin/main", "C:/tasks/a/nested");
    await readFileWorkspaceChanges(chat, { source: "staged" }, false, undefined, "C:/tasks/a/nested");
    expect(urlAt(0).searchParams.get("path")).toBe("C:/tasks/a/nested");
    expect(Object.fromEntries(urlAt(1).searchParams)).toMatchObject({ workspace_root: chat.executionCwd, conversation_id: "a", path: "C:/tasks/a/nested", source: "staged" });
  });

  it("reads selected historical bytes and a per-file patch from the captured child checkout", async () => {
    const root = `${chat.executionCwd}/nested 用户 % #`;
    const path = `${root}/notes/a # 100%.md`;
    const selection = { source: "commit" as const, commitSha: "historical-commit" };
    const controller = new AbortController();
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ kind: "text", content: "historical content" })))
      .mockResolvedValueOnce(new Response(new Uint8Array([0, 255, 13, 10])))
      .mockResolvedValueOnce(new Response(JSON.stringify({ is_git_repo: true, status: "success", diff: "all patches", files: [
        { path: "another.md", patch: "another patch" }, { path: "notes/a # 100%.md", patch: "selected patch" },
      ] })));
    expect(await readFileWorkspaceComparisonPreview(chat, path, selection, "old", controller.signal, root)).toMatchObject({ content: "historical content" });
    const original = await readFileWorkspaceComparisonOriginal(chat, path, selection, "new", controller.signal, root);
    expect(Array.from(new Uint8Array(await original.arrayBuffer()))).toEqual([0, 255, 13, 10]);
    expect(await readFileWorkspaceComparisonDiff(chat, path, selection, controller.signal, root)).toBe("selected patch");
    for (let index = 0; index < 3; index++) {
      expect(Object.fromEntries(urlAt(index).searchParams)).toMatchObject({ workspace_root: chat.executionCwd, path: root,
        session_id: "session-a", conversation_id: "a", environment_id: "local-a", source: "commit", commit_sha: selection.commitSha });
      expect(mocks.fetch.mock.calls[index][1].signal).toBe(controller.signal);
    }
    expect(urlAt(0).pathname).toBe("/api/workspace/git/file");
    expect(Object.fromEntries(urlAt(0).searchParams)).toMatchObject({ file: "notes/a # 100%.md", side: "old", format: "preview" });
    expect(Object.fromEntries(urlAt(1).searchParams)).toMatchObject({ file: "notes/a # 100%.md", side: "new", format: "raw" });
  });

  it("keeps the captured executor when selecting a browser repository outside its cwd", async () => {
    await readFileWorkspaceComparisonOriginal(chat, "deleted.txt", { source: "staged" }, "old", undefined, chat.browserRoot);
    const url = urlAt(0);
    expect(url.pathname).toBe("/api/workspace/git/file");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      workspace_root: chat.executionCwd,
      path: chat.browserRoot,
      session_id: "session-a",
      conversation_id: "a",
      environment_id: "local-a",
      file: "deleted.txt",
      source: "staged",
      side: "old",
      format: "raw",
    });
  });

  it("preserves actual selected-content errors without reading the working file", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "Selected Git content is unavailable: gone.txt" }), { status: 404 }));
    await expect(readFileWorkspaceComparisonPreview(home, "gone.txt", { source: "unstaged" }, "new")).rejects.toMatchObject({
      status: 404, message: "Selected Git content is unavailable: gone.txt",
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(urlAt(0).pathname).toBe("/api/workspace/git/file");
  });

  it("uses the projectless browser namespace for FS and the original cwd for the same file's Git diff", async () => {
    const state = { workingDirectory: "C:/tasks/2026-10-25/report", conversations: [{ id: "a", title: "Report", updatedAt: "",
      executionCwd: "C:/tasks/2026-10-25/report", projectlessBrowserRoot: "C:/tasks" }] };
    const owner = fileWorkspaceOwner(state, "a");
    const path = "2026-10-25/report/outputs/alignment-check.md";
    expect(owner).toMatchObject({ executionCwd: state.workingDirectory, browserRoot: "C:/tasks" });
    await readFileWorkspacePreview(owner, path);
    await readFileWorkspaceOriginal(owner, path);
    await readFileWorkspaceTree(owner, "2026-10-25/report");
    await searchFileWorkspace(owner, "alignment");
    await readFileWorkspaceBranches(owner, undefined, "origin/main");
    await readFileWorkspaceDiff(owner, path, "origin/main");
    expect(urlAt(0).pathname).toBe("/api/workspace/browser-preview");
    for (let index = 0; index < 4; index++) {
      expect(urlAt(index).searchParams.get("execution_cwd")).toBe(state.workingDirectory);
      expect(urlAt(index).searchParams.get("browser_root")).toBe(owner.browserRoot);
    }
    expect(urlAt(0).searchParams.get("path")).toBe(path);
    expect(urlAt(1).searchParams.get("path")).toBe(path);
    expect(urlAt(2).searchParams.get("path")).toBe("2026-10-25/report");
    expect(urlAt(3).searchParams.get("query")).toBe("alignment");
    expect(urlAt(4).searchParams.get("workspace_root")).toBe(state.workingDirectory);
    expect(Object.fromEntries(urlAt(5).searchParams)).toMatchObject({ workspace_root: state.workingDirectory,
      file: "outputs/alignment-check.md", base_ref: "origin/main" });
    expect(workspaceFileAbsolutePath(owner, path)).toBe(`${state.workingDirectory}/outputs/alignment-check.md`);
  });

  it("rebases a captured reference by absolute identity only after matching canonical owner metadata", () => {
    const cwd = "C:/tasks/2026-10-25/report";
    const tab: WorkspaceFileTab = { id: "kept", owner: { scopeId: "conversation:a", conversationId: "a", executionCwd: cwd,
      browserRoot: cwd, environmentId: "local-a" }, path: "outputs/a # 100%.md", title: "a # 100%.md", open: false, pinned: true, pane: "left", line: 9 };
    const state = { workingDirectory: cwd, conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "C:/tasks" }] };
    const rebased = reconcileWorkspaceFileTab(tab, state);
    expect(rebased).toMatchObject({ id: tab.id, title: tab.title, open: false, pinned: true, pane: "left", line: 9,
      path: "2026-10-25/report/outputs/a # 100%.md", owner: { executionCwd: cwd, browserRoot: "C:/tasks", environmentId: "local-a" } });
    expect(workspaceFileAbsolutePath(rebased.owner, rebased.path)).toBe(workspaceFileAbsolutePath(tab.owner, tab.path));
    expect(reconcileWorkspaceFileTab(rebased, state)).toBe(rebased);
    expect(reconcileWorkspaceFileTab(tab, { ...state, conversations: [] })).toBe(tab);
    expect(reconcileWorkspaceFileTab(tab, { ...state, conversations: [{ ...state.conversations[0], executionCwd: "C:/another-owner" }] })).toBe(tab);
  });

  it("preserves native aliases and literal file URI characters without changing the browser owner", () => {
    expect(workspaceFileAbsolutePath(home, "notes/../a#b & c.txt")).toBe("C:/home/a#b & c.txt");
    const remote = { ...chat, executionCwd: "file:///remote/work", browserRoot: "file:///remote/work" };
    expect(workspaceFileAbsolutePath(remote, "outputs/a#b %.md")).toBe("file:///remote/work/outputs/a%23b%20%25.md");
    const uri = "file:///remote/work/outputs/a%23b%20%25.md";
    expect(workspaceFileAbsolutePath(remote, uri)).toBe(uri);
  });

  it("keeps an explicitly selected Source browser root through canonical projectless reconciliation and all browser reads", async () => {
    const owner = { ...chat, executionCwd: "file:///tasks/original", browserRoot: "file:///outside%20%23%25" };
    const tab: WorkspaceFileTab = { id: "selected-source", owner, path: "a # %.md", title: "a # %.md", open: true, pinned: true, pane: "left" };
    const state = { workingDirectory: owner.executionCwd, conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: owner.executionCwd,
      projectlessBrowserRoot: "file:///tasks" }] };
    expect(reconcileWorkspaceFileTab(tab, state)).toBe(tab);
    await readFileWorkspaceTree(owner); await readFileWorkspacePreview(owner, tab.path);
    await readFileWorkspaceOriginal(owner, tab.path); await searchFileWorkspace(owner, "a #");
    for (const call of mocks.fetch.mock.calls) {
      const params = new URL(String(call[0])).searchParams;
      expect(Object.fromEntries(params)).toMatchObject({ execution_cwd: owner.executionCwd, browser_root: owner.browserRoot,
        conversation_id: "a", session_id: "session-a", environment_id: "local-a" });
    }
    expect(urlAt(1).searchParams.get("path")).toBe("a # %.md");
    expect(workspaceFileAbsolutePath(owner, tab.path)).toBe("file:///outside%20%23%25/a%20%23%20%25.md");
  });

  it("bounds a raw browser snapshot before consuming an oversized body or an unbounded stream", async () => {
    const signal = new AbortController().signal;
    const cancel = vi.fn();
    const bytes = new Uint8Array(1024 * 1024);
    const stream = () => new ReadableStream({ pull(controller) { controller.enqueue(bytes); }, cancel });
    mocks.fetch.mockResolvedValueOnce(new Response(stream(), { headers: { "content-length": String(51 * bytes.length) } }))
      .mockResolvedValueOnce(new Response(stream()))
      .mockResolvedValueOnce(new Response(new Uint8Array([0, 255, 65])));
    for (let i = 0; i < 2; i++) await expect(readFileWorkspaceBinarySnapshot(chat, "a.bin", signal)).rejects.toMatchObject({ status: 413 });
    expect(cancel).toHaveBeenCalledTimes(2);
    const blob = await readFileWorkspaceBinarySnapshot(chat, "a.bin", signal);
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([0, 255, 65]);
    expect(urlAt(2).pathname).toBe("/api/workspace/browser-raw");
    expect(Object.fromEntries(urlAt(2).searchParams)).toMatchObject({ browser_root: chat.browserRoot, execution_cwd: chat.executionCwd,
      path: "a.bin", session_id: "session-a", conversation_id: "a", environment_id: chat.environmentId });
  });

  it("shows the native static filesystem root for a null Files path", () => {
    expect(workspaceFileSystemRoot("")).toBe("/"); expect(workspaceFileSystemRoot("/tasks/original")).toBe("/");
    expect(workspaceFileSystemRoot("C:/tasks/original")).toBe("C:"); expect(workspaceFileSystemRoot("file:///C:/tasks/original")).toBe("C:");
  });
});
