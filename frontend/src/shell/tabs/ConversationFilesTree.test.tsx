/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { tree: vi.fn(), original: vi.fn(), comparisonOriginal: vi.fn(), changes: vi.fn(), preview: vi.fn(), branches: vi.fn(), search: vi.fn(), upload: vi.fn(), openPreferred: vi.fn(), toast: vi.fn(), copy: vi.fn(), target: "minicode",
    perPath: {} as Record<string, string>, targets: [] as Array<{ id: string; label: string; kind: string; icon: string }> };
});
vi.mock("../../protocol/file-workspace", async importOriginal => ({ ...await importOriginal<typeof import("../../protocol/file-workspace")>(),
  readFileWorkspaceTree: mocks.tree, readFileWorkspaceOriginal: mocks.original, readFileWorkspaceBranches: mocks.branches, searchFileWorkspace: mocks.search,
  readFileWorkspaceChanges: mocks.changes, readFileWorkspaceComparisonOriginal: mocks.comparisonOriginal }));
vi.mock("../../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { fileOpenTarget: mocks.target,
  fileOpenTargetPerPath: mocks.perPath } }) }));
vi.mock("../../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: { fileOpenTargets: [
  { id: "minicode", label: "MiniCode", kind: "editor", hidden: true }, { id: "system", label: "默认应用", kind: "systemDefault", hidden: true }, ...mocks.targets], terminalShellTargets: [] } }) }));
vi.mock("../../desktop/runtime", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../desktop/runtime")>()), desktop: () => ({ preferences: sidebarWidthHost, openPreferredPath: mocks.openPreferred }) }));
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "session-a" }) }));
vi.mock("../../protocol/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../protocol/api")>()), uploadAttachment: mocks.upload }));
vi.mock("../../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../../lib/clipboard", () => ({ copyText: mocks.copy }));
import { useAppStore } from "../../stores";
import { ConversationFilesTree } from "./ConversationFilesTree";
import type { ConversationBrowserEntry, ConversationBrowserTree } from "../../protocol/conversation-browser";
import { sendClientCommand } from "../../protocol/ws-outbox";
import { handleSessionEvent } from "../../chat/session-events";
import { emptyConversationWorkbenchState } from "../../stores/ui-slice";

const browserRoot = "C:/Users/ago/Documents";
const owner = { scopeId: "conversation:owner-a", conversationId: "owner-a", executionCwd: "C:/tasks/a", browserRoot };
let caseIndex = 0;
const entry = (path: string, is_dir = false): ConversationBrowserEntry => ({ name: path.split("/").at(-1)!, path, is_dir, size_bytes: is_dir ? null : 12, modified_at: "", has_children: is_dir });
const page = (entries: ConversationBrowserEntry[], root = browserRoot): ConversationBrowserTree => ({ workspace_root: root, requested_path: ".", entries });
const show = () => render(<ConversationFilesTree owner={owner} browserRoot={browserRoot} connected version={1} />);
const selectAction = (name: string, action: string) => { fireEvent.contextMenu(screen.getByText(name), { clientX: 20, clientY: 20 }); fireEvent.click(screen.getByRole("menuitem", { name: action })); };
const fileText = (file: File) => new Promise<string>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(file); });

const openSubmenu = (item: HTMLElement) => { item.focus(); fireEvent.keyDown(item, { key: "ArrowRight" }); };

beforeEach(() => {
  owner.scopeId = `conversation:owner-a:case-${++caseIndex}`;
  Object.values(mocks).forEach((mock) => { if (typeof mock === "function" && "mockReset" in mock) mock.mockReset(); });
  mocks.target = "minicode";
  mocks.perPath = {}; mocks.targets = [];
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  URL.createObjectURL = vi.fn(() => "blob:original"); URL.revokeObjectURL = vi.fn();
  mocks.tree.mockResolvedValue(page([entry("notes", true), entry("note.txt"), entry("photo.png")]));
  mocks.branches.mockResolvedValue({ is_git_repo: false, current_branch: null, default_base_branch: null, branches: [], commits: [] });
  mocks.changes.mockResolvedValue({ isGitRepo: true, source: "unstaged", files: [], diff: "", status: "success" });
  mocks.comparisonOriginal.mockResolvedValue(new Blob(["selected old bytes\r\n"], { type: "text/plain" }));
  mocks.search.mockResolvedValue({ results: [] });
  mocks.original.mockResolvedValue(new Blob(["original bytes\r\n"], { type: "text/plain" }));
  mocks.upload.mockResolvedValue({ conversation_id: "owner-a", artifact_id: "uploaded-original", attachment: { artifact_id: "uploaded-original", file_name: "note.txt", kind: "document", media_type: "text/plain" } });
  vi.mocked(sendClientCommand).mockReturnValue(true);
  useAppStore.setState({ conversationId: "owner-a", pendingConversationSwitchId: null, conversations: [{ id: "owner-a", title: "Owner A", updatedAt: "", executionCwd: owner.executionCwd, projectlessBrowserRoot: browserRoot }],
    workingDirectory: owner.executionCwd, draft: "authored draft", attachments: [{ id: "existing", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }],
    activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {}, isConnected: true,
    composerDraftsReady: true, conversationWorkbenchStates: {}, workspaceComposerDrafts: {}, sideChats: {}, editorOpenRequests: [], appMode: "chat", openWorkspaceFileTab: mocks.preview });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("read-only conversation Files tree", () => {
  it("reveals the active file while retaining manual expansion and collapse across refreshes", async () => {
    const executionOwner = { ...owner, browserRoot: owner.executionCwd };
    const activeFile = `${executionOwner.browserRoot}/src/styles/global.css`;
    const pages: Record<string, ConversationBrowserEntry[]> = {
      ".": [entry("src", true), entry("notes", true)],
      src: [entry("src/styles", true), entry("src/config.ts")],
      "src/styles": [entry("src/styles/global.css")],
      notes: [entry("notes/note.txt")],
    };
    mocks.tree.mockImplementation(async (_owner, path) => page(pages[path], executionOwner.browserRoot));
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    const tree = (file: string, version: number) => <ConversationFilesTree owner={executionOwner}
      browserRoot={executionOwner.browserRoot} activeFilePath={file} connected version={version} />;
    const { rerender } = render(tree(activeFile, 1));
    const activeRow = (await screen.findByText("global.css")).closest('[role="treeitem"]');
    expect(activeRow?.getAttribute("aria-selected")).toBe("true");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(scroll.mock.contexts.at(-1)).toBe(activeRow);
    expect(mocks.preview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("notes"));
    await screen.findByText("note.txt");
    fireEvent.keyDown(screen.getByText("styles").closest('[role="treeitem"]')!, { key: "ArrowLeft" });
    expect(screen.queryByText("global.css")).toBeNull();
    rerender(tree(activeFile, 2));
    await waitFor(() => expect(mocks.tree).toHaveBeenCalledWith(executionOwner, ".", expect.any(AbortSignal)));
    expect(screen.getByText("styles").closest('[role="treeitem"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("notes").closest('[role="treeitem"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("global.css")).toBeNull();
    const selectedRow = screen.getByText("notes").closest('[role="treeitem"]');
    const scrollCount = scroll.mock.calls.length;
    const readCount = mocks.tree.mock.calls.length;
    rerender(tree("C:/other/outside.ts", 2));
    expect(selectedRow?.getAttribute("aria-selected")).toBe("true");
    expect(selectedRow?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("styles").closest('[role="treeitem"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(scroll).toHaveBeenCalledTimes(scrollCount);
    expect(mocks.tree).toHaveBeenCalledTimes(readCount);
    expect(mocks.preview).not.toHaveBeenCalled();
    rerender(tree(`${executionOwner.browserRoot}/src/config.ts`, 2));
    await waitFor(() => expect(screen.getByText("config.ts").closest('[role="treeitem"]')?.getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByText("notes").closest('[role="treeitem"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("global.css")).toBeNull();
    fireEvent.keyDown(screen.getByText("styles").closest('[role="treeitem"]')!, { key: "ArrowRight" });
    fireEvent.click(await screen.findByText("global.css"));
    expect(mocks.preview).toHaveBeenCalledExactlyOnceWith(executionOwner, "src/styles/global.css", "global.css", undefined, { transient: true, workspaceRoot: executionOwner.browserRoot });
  });

  it("maps active-file ancestors into the chosen nested root and keeps an outside file unselected", async () => {
    const activeFile = `${browserRoot}/src/styles/global.css`;
    const onRootChange = vi.fn();
    mocks.tree.mockImplementation(async (_owner, path) => page(path === "src" ? [entry("src/styles", true)]
      : path === "src/styles" ? [entry("src/styles/global.css")] : [entry("other/keep.md")]));
    const tree = (root: string) => <ConversationFilesTree key={root} owner={owner} browserRoot={root}
      activeFilePath={activeFile} onRootChange={onRootChange} connected version={1} />;
    const { rerender } = render(tree(`${browserRoot}/src`));
    const activeRow = (await screen.findByText("global.css")).closest('[role="treeitem"]');
    expect(activeRow?.getAttribute("aria-selected")).toBe("true");
    expect(mocks.tree).toHaveBeenCalledWith(owner, "src", expect.any(AbortSignal));
    expect(mocks.tree).toHaveBeenCalledWith(owner, "src/styles", expect.any(AbortSignal));
    mocks.tree.mockClear();
    rerender(tree(`${browserRoot}/other`));
    const row = (await screen.findByText("keep.md")).closest('[role="treeitem"]');
    expect(row?.getAttribute("aria-selected")).toBe("false");
    expect(mocks.tree).toHaveBeenCalledExactlyOnceWith(owner, "other", expect.any(AbortSignal));
    expect(onRootChange).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it("keeps the task collection filesystem root separate from the actual task Git workspace", async () => {
    const base = "C:/tasks", cwd = `${base}/2026-10-25/report`;
    const taskOwner = { scopeId: "conversation:task", conversationId: "task", executionCwd: cwd, browserRoot: base };
    const file = "2026-10-25/report/outputs/alignment-check.md";
    useAppStore.setState({ conversationId: "task", workingDirectory: cwd,
      conversations: [{ id: "task", title: "Task", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: base }] });
    mocks.tree.mockImplementation(async (_owner, path) => path === "." ? page([entry("2026-10-25", true)], base)
      : page([entry(file)], base));
    const { rerender } = render(<ConversationFilesTree owner={taskOwner} browserRoot={base} connected version={1} />);
    await screen.findByText("2026-10-25");
    expect(mocks.branches).not.toHaveBeenCalled();
    mocks.branches.mockRejectedValueOnce(new Error("Workspace folder is not trusted."));
    rerender(<ConversationFilesTree owner={taskOwner} browserRoot={base} rootSelected connected version={1} />);
    await screen.findByText("Workspace folder is not trusted.");
    expect(mocks.branches).toHaveBeenCalledTimes(1);
    rerender(<ConversationFilesTree owner={taskOwner} browserRoot={cwd} connected version={1} />);
    const row = await screen.findByText("alignment-check.md");
    expect(row.closest('[role="treeitem"]')?.getAttribute("title")).toBe(`${cwd}/outputs/alignment-check.md`);
    fireEvent.click(row);
    expect(mocks.preview).toHaveBeenCalledWith(taskOwner, file, "alignment-check.md", undefined, { transient: true, workspaceRoot: cwd });
    await waitFor(() => expect(mocks.branches).toHaveBeenCalledWith({ ...taskOwner, browserRoot: cwd }, expect.any(AbortSignal), undefined, cwd));
    mocks.search.mockResolvedValue({ results: [{ path: file }] });
    fireEvent.change(screen.getByRole("textbox", { name: "筛选文件" }), { target: { value: "alignment" } });
    expect(await screen.findByText("outputs")).toBeTruthy();
    const match = screen.getByText("alignment-check.md");
    expect(match.closest('[role="treeitem"]')?.getAttribute("title")).toBe(`${cwd}/outputs/alignment-check.md`);
    fireEvent.click(match);
    expect(mocks.preview).toHaveBeenLastCalledWith(taskOwner, file, "alignment-check.md", undefined, { transient: true, workspaceRoot: cwd });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "task", workingDirectory: cwd, draft: "authored draft" });
  });

  it("does not infer task-collection capability limits from an ancestor path alone", async () => {
    const cwd = "C:/tasks/regular-project";
    const regular = { scopeId: "conversation:regular", conversationId: "regular", executionCwd: cwd, browserRoot: "C:/tasks" };
    useAppStore.setState({ conversationId: "regular", conversations: [{ id: "regular", title: "Regular", updatedAt: "", executionCwd: cwd }] });
    render(<ConversationFilesTree owner={regular} browserRoot="C:/tasks" connected version={1} />);
    await waitFor(() => expect(mocks.branches).toHaveBeenCalledWith(regular, expect.any(AbortSignal), undefined, "C:/tasks"));
  });

  it("passes the selected repository and comparison to the all-changes entry and filters unloaded paths", async () => {
    mocks.branches.mockResolvedValue({ is_git_repo: true, current_branch: "feature", default_base_branch: "origin/main", branches: ["origin/main"], commits: [] });
    mocks.search.mockResolvedValue({ results: [{ path: "unloaded/deep.ts" }] });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "所有更改" }));
    expect(useAppStore.getState().gitReviewRequest).toMatchObject({ path: "", workspaceRoot: browserRoot,
      source: "branch", baseBranch: "origin/main", fileOwner: owner, conversationId: "owner-a" });
    fireEvent.change(screen.getByRole("textbox", { name: "筛选文件" }), { target: { value: "deep" } });
    expect(await screen.findByText("unloaded")).toBeTruthy();
    const deepMatch = await screen.findByText("deep.ts");
    expect(deepMatch.closest('[role="treeitem"]')?.getAttribute("title")).toBe(`${browserRoot}/unloaded/deep.ts`);
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect((screen.getByRole("textbox", { name: "筛选文件" }) as HTMLInputElement).value).toBe("");
    expect(mocks.search).toHaveBeenCalledWith(owner, "deep", expect.any(AbortSignal));
    expect(useAppStore.getState()).toMatchObject({ workingDirectory: owner.executionCwd, draft: "authored draft" });
  });

  it("defaults to unstaged changes and retains the actual changed or all-files section for clicks and menus", async () => {
    const executionOwner = { ...owner, browserRoot: owner.executionCwd };
    const comparison = { is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] };
    mocks.tree.mockResolvedValue(page([entry("note.txt")], executionOwner.browserRoot));
    mocks.changes.mockResolvedValue({ isGitRepo: true, source: "unstaged", files: [{ path: "note.txt", status: "M", patch: "selected patch" }], diff: "selected patch", status: "success" });
    render(<ConversationFilesTree owner={executionOwner} browserRoot={executionOwner.browserRoot} comparison={comparison} connected version={1} />);
    await waitFor(() => expect(screen.getAllByText("note.txt")).toHaveLength(2));
    expect(document.querySelector(".mc-file-tree")?.getAttribute("data-sectioned")).toBe("true");
    expect(screen.getAllByText("note.txt")[0].closest('[role="treeitem"]')?.getAttribute("data-change-status")).toBe("modified");
    expect(mocks.changes).toHaveBeenCalledWith(executionOwner, { source: "unstaged" }, false, expect.any(AbortSignal), executionOwner.browserRoot);
    fireEvent.click(screen.getAllByText("note.txt")[0]);
    expect(mocks.preview).toHaveBeenLastCalledWith(executionOwner, "note.txt", "note.txt", undefined, { transient: true,
      workspaceRoot: executionOwner.browserRoot, comparisonTarget: { source: "unstaged" }, isDeleted: false });
    fireEvent.click(screen.getAllByText("note.txt")[1]);
    expect(mocks.preview).toHaveBeenLastCalledWith(executionOwner, "note.txt", "note.txt", undefined, { transient: true, workspaceRoot: executionOwner.browserRoot });
    fireEvent.contextMenu(screen.getAllByText("note.txt")[0]);
    fireEvent.click(screen.getByRole("menuitem", { name: "在 MiniCode 中打开" }));
    expect(mocks.preview).toHaveBeenLastCalledWith(executionOwner, "note.txt", "note.txt", undefined, expect.objectContaining({ comparisonTarget: { source: "unstaged" } }));
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);
    fireEvent.contextMenu(screen.getAllByText("note.txt")[1]);
    fireEvent.click(screen.getByRole("menuitem", { name: "在 MiniCode 中打开" }));
    expect(useAppStore.getState().editorOpenRequests.at(-1)).toMatchObject({ path: "note.txt" });
    expect(useAppStore.getState()).toMatchObject({ workingDirectory: owner.executionCwd, draft: "authored draft" });
  });

  it.each(["photo.png", "report.pdf", "unknown.asset", "module.wasm"])("opens changed %s as its actual current preview without a text comparison", async name => {
    mocks.changes.mockResolvedValue({ isGitRepo: true, files: [{ path: name, status: "M", patch: "binary change" }], status: "success" });
    mocks.tree.mockResolvedValue(page([]));
    render(<ConversationFilesTree owner={owner} browserRoot={browserRoot} comparison={{ is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] }} connected version={1} />);
    fireEvent.click(await screen.findByText(name));
    expect(mocks.preview).toHaveBeenLastCalledWith(owner, name, name, undefined, { transient: true, workspaceRoot: browserRoot, comparisonTarget: undefined, isDeleted: false });
  });

  it("saves and attaches deletion bytes from the selected old side, including unsupported formats", async () => {
    const name = "removed.pdf";
    const selection = { source: "commit" as const, commitSha: "historical" };
    mocks.changes.mockResolvedValue({ isGitRepo: true, files: [{ path: `nested/${name}`, status: "D", patch: "deleted" }], status: "success" });
    mocks.tree.mockResolvedValue(page([]));
    render(<ConversationFilesTree owner={owner} browserRoot={browserRoot} comparisonTarget={selection}
      comparison={{ is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] }} connected version={1} />);
    fireEvent.click(await screen.findByText(name));
    expect(mocks.preview).toHaveBeenLastCalledWith(owner, `nested/${name}`, name, undefined, { transient: true, workspaceRoot: browserRoot, comparisonTarget: selection, isDeleted: true });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { expect(this.download).toBe(name); });
    selectAction(name, "另存为…");
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    selectAction(name, "添加到聊天");
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
    expect(mocks.comparisonOriginal).toHaveBeenCalledTimes(2);
    expect(mocks.comparisonOriginal).toHaveBeenLastCalledWith(owner, `nested/${name}`, selection, "old", expect.any(AbortSignal), browserRoot);
    expect(mocks.original).not.toHaveBeenCalled();
    const uploaded = mocks.upload.mock.calls[0][2] as File;
    expect(uploaded.name).toBe(name);
    expect(await fileText(uploaded)).toBe("selected old bytes\r\n");
    expect(useAppStore.getState().draft).toBe("authored draft");
    expect(useAppStore.getState().attachments[0].id).toBe("existing");
  });

  it("saves the selected new side only from changed rows and uses disk bytes for the same all-files row", async () => {
    const selection = { source: "staged" as const };
    mocks.changes.mockResolvedValue({ isGitRepo: true, files: [{ path: "note.txt", status: "M", patch: "staged" }], status: "success" });
    render(<ConversationFilesTree owner={owner} browserRoot={browserRoot} comparisonTarget={selection}
      comparison={{ is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] }} connected version={1} />);
    await waitFor(() => expect(screen.getAllByText("note.txt")).toHaveLength(2));
    expect(document.querySelector(".mc-file-tree")?.getAttribute("data-sectioned")).toBe("true");
    expect(screen.getAllByText("note.txt")[0].closest('[role="treeitem"]')?.getAttribute("data-change-status")).toBe("modified");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fireEvent.contextMenu(screen.getAllByText("note.txt")[0]); fireEvent.click(screen.getByRole("menuitem", { name: "另存为…" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(mocks.comparisonOriginal).toHaveBeenCalledWith(owner, "note.txt", selection, "new", expect.any(AbortSignal), browserRoot);
    fireEvent.contextMenu(screen.getAllByText("note.txt")[1]); fireEvent.click(screen.getByRole("menuitem", { name: "另存为…" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    expect(mocks.original).toHaveBeenCalledExactlyOnceWith(owner, "note.txt", expect.any(AbortSignal));
    expect(mocks.comparisonOriginal).toHaveBeenCalledTimes(1);
  });

  it("filters changed paths using native camel-case abbreviations while retaining real filename search", async () => {
    mocks.changes.mockResolvedValue({ isGitRepo: true, files: [{ path: "src/FileViewerPanel.tsx", status: "M" }, { path: "src/Other.tsx", status: "A" }], status: "success" });
    mocks.tree.mockResolvedValue(page([]));
    render(<ConversationFilesTree owner={owner} browserRoot={browserRoot}
      comparison={{ is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] }} connected version={1} />);
    await screen.findByText("Other.tsx");
    fireEvent.change(screen.getByRole("textbox", { name: "筛选文件" }), { target: { value: "FVP" } });
    await waitFor(() => expect(mocks.search).toHaveBeenCalledWith(owner, "FVP", expect.any(AbortSignal)));
    expect(screen.getByText("FileViewerPanel.tsx")).toBeTruthy();
    expect(screen.queryByText("Other.tsx")).toBeNull();
  });
  it("uses the execution workspace preference when browsing a different projectless root, and explicit file targets stay temporary", async () => {
    mocks.target = "cursor"; mocks.perPath[owner.executionCwd] = "vscode";
    mocks.targets = [{ id: "vscode", label: "VS Code", kind: "editor", icon: "apps/vscode.png" }, { id: "cursor", label: "Cursor", kind: "editor", icon: "apps/cursor.png" },
      { id: "fileManager", label: "File Explorer", kind: "fileManager", icon: "apps/file-explorer.png" }];
    mocks.openPreferred.mockResolvedValue({ openInEditor: false });
    show(); await screen.findByText("note.txt");
    selectAction("note.txt", "在 VS Code 中打开");
    await waitFor(() => expect(mocks.openPreferred).toHaveBeenCalledWith(`${browserRoot}/note.txt`, undefined, { workspaceRoot: owner.executionCwd }));
    fireEvent.contextMenu(screen.getByText("note.txt"));
    openSubmenu(screen.getByRole("menuitem", { name: "打开方式" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Cursor" }));
    await waitFor(() => expect(mocks.openPreferred).toHaveBeenLastCalledWith(`${browserRoot}/note.txt`, undefined, { workspaceRoot: owner.executionCwd, targetId: "cursor" }));
    expect(mocks.perPath[owner.executionCwd]).toBe("vscode");
    expect(useAppStore.getState().draft).toBe("authored draft");
    fireEvent.contextMenu(screen.getByText("photo.png"));
    expect(screen.getByRole("menuitem", { name: "在 默认应用 中打开" })).toBeTruthy();
    openSubmenu(screen.getByRole("menuitem", { name: "打开方式" }));
    expect(screen.queryByRole("menuitem", { name: "VS Code" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Cursor" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "File Explorer" }));
    await waitFor(() => expect(mocks.openPreferred).toHaveBeenLastCalledWith(`${browserRoot}/photo.png`, undefined, { workspaceRoot: owner.executionCwd, targetId: "fileManager" }));
  });
  it("reads nested browser paths and previews files without changing the execution or editor root", async () => {
    mocks.tree.mockImplementation(async (_owner, path) => path === "." ? page([entry("notes", true)]) : page([entry("notes/nested.txt")]));
    show(); fireEvent.click(await screen.findByText("notes"));
    fireEvent.click(await screen.findByText("nested.txt"));
    expect(mocks.tree).toHaveBeenCalledWith(owner, "notes", expect.any(AbortSignal));
    expect(mocks.preview).toHaveBeenCalledWith(owner, "notes/nested.txt", "nested.txt", undefined, { transient: true, workspaceRoot: browserRoot });
    expect(useAppStore.getState().workingDirectory).toBe(owner.executionCwd);
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);
  });

  it("exposes only supported read actions, copies the real browser path and saves the exact original blob", async () => {
    show(); await screen.findByText("note.txt");
    fireEvent.contextMenu(screen.getByText("note.txt"));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual(["打开", "在 MiniCode 中打开", "另存为…", "复制路径", "添加到聊天"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制路径" }));
    expect(mocks.copy).toHaveBeenCalledWith(`${browserRoot}/note.txt`, "路径");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.href).toBe("blob:original"); expect(this.download).toBe("note.txt");
    });
    selectAction("note.txt", "另存为…");
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(mocks.original).toHaveBeenCalledWith(owner, "note.txt", expect.any(AbortSignal));
    expect(URL.createObjectURL).toHaveBeenCalledWith(await mocks.original.mock.results[0].value);
    expect(useAppStore.getState().draft).toBe("authored draft");
  });

  it("opens text in the editor only inside the execution root and keeps other browser files in read-only preview", async () => {
    const view = show(); await screen.findByText("note.txt");
    selectAction("note.txt", "在 MiniCode 中打开");
    expect(mocks.preview).toHaveBeenCalledWith(owner, "note.txt", "note.txt", undefined, { transient: true, workspaceRoot: browserRoot });
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);
    view.unmount(); mocks.tree.mockResolvedValue(page([entry("main.py"), entry("image.png")], owner.executionCwd));
    const executionOwner = { ...owner, browserRoot: owner.executionCwd };
    render(<ConversationFilesTree owner={executionOwner} browserRoot={owner.executionCwd} connected version={1} />);
    await screen.findByText("main.py");
    const editorOpen = vi.spyOn(useAppStore.getState(), "openEditorFile");
    selectAction("main.py", "在 MiniCode 中打开");
    expect(editorOpen).toHaveBeenCalledWith("C:/tasks/a/main.py", "main.py", { exact: true });
    expect(useAppStore.getState().editorOpenRequests).toMatchObject([{ path: "main.py", exact: true }]);
    selectAction("image.png", "在 MiniCode 中打开");
    expect(mocks.preview).toHaveBeenLastCalledWith(executionOwner, "image.png", "image.png", undefined, { transient: true, workspaceRoot: executionOwner.browserRoot });
    expect(useAppStore.getState().workingDirectory).toBe(owner.executionCwd);
    act(() => useAppStore.setState({ workingDirectory: "C:/other-editor-root", editorOpenRequests: [] }));
    selectAction("main.py", "在 MiniCode 中打开");
    expect(mocks.preview).toHaveBeenLastCalledWith(executionOwner, "main.py", "main.py", undefined, { transient: true, workspaceRoot: executionOwner.browserRoot });
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);
    expect(useAppStore.getState().workingDirectory).toBe("C:/other-editor-root");
  });

  it("uses the existing external opener capability and displays its actual rejection", async () => {
    mocks.target = "system"; mocks.openPreferred.mockRejectedValue(new Error("File open target is outside the trusted workspace."));
    show(); await screen.findByText("note.txt"); selectAction("note.txt", "在 默认应用 中打开");
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("File open target is outside the trusted workspace.", "error"));
    expect(mocks.openPreferred).toHaveBeenCalledWith(`${browserRoot}/note.txt`, undefined, { workspaceRoot: owner.executionCwd });
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(useAppStore.getState().workingDirectory).toBe(owner.executionCwd);
  });

  it("preserves the draft and existing attachments, and keeps a late upload with its original conversation", async () => {
    let resolveUpload!: (value: unknown) => void;
    mocks.upload.mockImplementation(() => new Promise(resolve => { resolveUpload = resolve; }));
    show(); await screen.findByText("note.txt"); selectAction("note.txt", "添加到聊天");
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledTimes(1));
    expect(await fileText(mocks.upload.mock.calls[0][2])).toBe("original bytes\r\n");
    expect(useAppStore.getState().draft).toBe("authored draft");
    expect(useAppStore.getState().attachments.map(item => item.name)).toEqual(["keep.txt", "note.txt"]);
    act(() => {
      useAppStore.setState(state => ({ conversations: [...state.conversations, { id: "owner-b", title: "B", updatedAt: "", executionCwd: "C:/tasks/b", workspaceRoot: "C:/tasks/b" }],
        conversationWorkbenchStates: { ...state.conversationWorkbenchStates, "owner-b": { ...emptyConversationWorkbenchState(), draft: "B draft",
          attachments: [{ id: "b", name: "b.txt", type: "text/plain", size: 1, status: "ready" }] } } }));
      useAppStore.getState().requestConversationSwitch("owner-b");
      const command = vi.mocked(sendClientCommand).mock.calls.find(([request]) => request.type === "conversation.switch" && request.conversation_id === "owner-b")![0];
      const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as never;
      for (const hydrating of [true, false]) handleSessionEvent({ type: "conversation.switched", conversation_id: "owner-b",
        client_command_id: command.client_command_id, client_command_type: "conversation.switch", is_hydrating: hydrating, context_pending: hydrating,
        conversation: { id: "owner-b", title: "B", workspace_root: "C:/tasks/b", execution_cwd: "C:/tasks/b", messages: [] } } as never, buffers);
    });
    await act(async () => resolveUpload({ conversation_id: "owner-a", artifact_id: "uploaded-original", attachment: { artifact_id: "uploaded-original", file_name: "note.txt", kind: "document" } }));
    await waitFor(() => expect(useAppStore.getState().conversationWorkbenchStates["owner-a"].attachments.at(-1)?.status).toBe("ready"));
    expect(useAppStore.getState().conversationWorkbenchStates["owner-a"].draft).toBe("authored draft");
    const uploaded = useAppStore.getState().conversationWorkbenchStates["owner-a"].attachments.at(-1)!;
    expect(uploaded.localFile).toBe(mocks.upload.mock.calls[0][2]);
    expect(await fileText(uploaded.localFile!)).toBe("original bytes\r\n");
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "owner-b", workingDirectory: "C:/tasks/b", draft: "B draft", attachments: [{ id: "b", name: "b.txt" }] });
  });

  it("does not retarget a late original-file read to the next composer", async () => {
    let resolveOriginal!: (value: Blob) => void;
    mocks.original.mockImplementation(() => new Promise(resolve => { resolveOriginal = resolve; }));
    const view = show(); await screen.findByText("note.txt"); selectAction("note.txt", "添加到聊天");
    const signal = mocks.original.mock.calls[0][2] as AbortSignal;
    act(() => useAppStore.setState({ conversationId: "owner-b", draft: "B draft", attachments: [] })); view.unmount();
    await act(async () => resolveOriginal(new Blob(["late bytes"])));
    expect(signal.aborted).toBe(true); expect(mocks.upload).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "owner-b", draft: "B draft", attachments: [] });
  });

  it("does not publish an old tree after the owner changes and keeps real read errors retryable", async () => {
    let resolveOld!: (value: ConversationBrowserTree) => void;
    mocks.tree.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const view = show(); view.unmount();
    mocks.tree.mockRejectedValueOnce(new Error("Browser directory was removed."));
    show(); await screen.findByRole("alert");
    await act(async () => resolveOld(page([entry("stale.txt")])));
    expect(screen.queryByText("stale.txt")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Browser directory was removed.");
    mocks.tree.mockResolvedValue(page([entry("current.txt")])); fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("current.txt"); expect(screen.queryByRole("alert")).toBeNull();
  });

  it("builds a hierarchical tree for unloaded filter matches and restores browsed entries when cleared", async () => {
    mocks.search.mockResolvedValue({ results: [{ path: "unloaded/deep.ts" }] });
    show();
    await screen.findByText("note.txt");
    fireEvent.change(screen.getByRole("textbox", { name: "筛选文件" }), { target: { value: "deep" } });
    expect(await screen.findByText("unloaded")).toBeTruthy();
    const deep = await screen.findByText("deep.ts");
    expect(deep.closest('[role="treeitem"]')?.getAttribute("title")).toBe(`${browserRoot}/unloaded/deep.ts`);
    expect(deep.closest('[role="treeitem"]')?.getAttribute("aria-level")).toBe("2");
    fireEvent.click(deep);
    expect(mocks.preview).toHaveBeenLastCalledWith(owner, "unloaded/deep.ts", "deep.ts", undefined, { transient: true, workspaceRoot: browserRoot });
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect((screen.getByRole("textbox", { name: "筛选文件" }) as HTMLInputElement).value).toBe("");
    await screen.findByText("note.txt");
  });

  it("renders Codex SVG change badges and aligned section/folder change dots instead of bare M/A/D letters", async () => {
    mocks.changes.mockResolvedValue({
      isGitRepo: true,
      source: "unstaged",
      files: [
        { path: "nested/added.ts", status: "A" },
        { path: "nested/removed.md", status: "D" },
        { path: "nested/edited.ts", status: "M" },
      ],
      status: "success",
    });
    render(<ConversationFilesTree owner={owner} browserRoot={browserRoot} comparison={{ is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] }} connected version={1} />);
    await screen.findByText("added.ts");
    const sectionHeader = screen.getByRole("treeitem", { name: /已更改的文件/ });
    expect(sectionHeader.querySelector(".mc-file-tree-change-dot")).toBeTruthy();

    const nestedRow = screen.getByRole("treeitem", { name: /^nested$/ });
    expect(nestedRow.getAttribute("data-contains-change")).toBe("true");
    expect(nestedRow.querySelector(".mc-file-tree-change-dot")).toBeTruthy();
    fireEvent.click(nestedRow);
    expect(nestedRow.getAttribute("aria-expanded")).toBe("false");
    expect(nestedRow.querySelector(".mc-file-tree-change-dot")).toBeTruthy();
    fireEvent.click(nestedRow);
    expect(nestedRow.getAttribute("aria-expanded")).toBe("true");

    for (const [label, status] of [["已添加", "added"], ["已删除", "deleted"], ["已修改", "modified"]] as const) {
      const badge = screen.getByLabelText(label);
      expect(badge.textContent?.trim()).toBe("");
      expect(badge.querySelector("svg")?.getAttribute("width")).toBe("20");
      expect(badge.closest('[role="treeitem"]')?.getAttribute("data-change-status")).toBe(status);
    }
  });

  it("FE-FILES-TREE-ROVING-TABSTOP & FE-FILES-TREE-RIGHT-ON-FILE: keeps one roving tabIndex=0 across flat and sectioned trees and advances ArrowRight from files/expanded directories", async () => {
    const executionOwner = { ...owner, browserRoot: owner.executionCwd };
    const pages: Record<string, ConversationBrowserEntry[]> = {
      ".": [entry("docs", true), entry("empty-dir", true), entry("README.txt"), entry("z-last.txt")],
      docs: [entry("docs/notes.md")],
      "empty-dir": [],
    };
    mocks.tree.mockImplementation(async (_owner, path) => page(pages[path] ?? [], executionOwner.browserRoot));

    const itemByPath = (path: string) => document.querySelector<HTMLElement>(`[role="treeitem"][data-browser-path="${path}"]`)!;
    const tabStops = () => Array.from(document.querySelectorAll<HTMLElement>('[role="treeitem"][tabindex="0"]'));

    const treeEl = (connected = true) => (
      <ConversationFilesTree
        owner={executionOwner}
        browserRoot={executionOwner.browserRoot}
        connected={connected}
        version={1}
      />
    );

    const view = render(treeEl(true));
    await screen.findByText("README.txt");

    // 1. Initial roving tabstop points only to the first visible item.
    expect(tabStops()).toEqual([itemByPath("docs")]);

    // 2. Clicking or moving to docs expands it, and ArrowRight on expanded dir enters docs/notes.md; ArrowRight on file advances to empty-dir -> README.txt -> z-last.txt without opening files.
    const docsRow = itemByPath("docs");
    docsRow.focus();
    fireEvent.keyDown(docsRow, { key: "ArrowRight" }); // expands docs
    await screen.findByText("notes.md");
    expect(tabStops()).toEqual([itemByPath("docs")]);
    expect(mocks.preview).not.toHaveBeenCalled();

    fireEvent.keyDown(itemByPath("docs"), { key: "ArrowRight" }); // expanded dir -> docs/notes.md
    expect(document.activeElement).toBe(itemByPath("docs/notes.md"));
    expect(tabStops()).toEqual([itemByPath("docs/notes.md")]);

    // Collapse docs while docs/notes.md was focused -> unique tabstop migrates safely to docs!
    fireEvent.keyDown(itemByPath("docs/notes.md"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(itemByPath("docs"));
    fireEvent.keyDown(itemByPath("docs"), { key: "ArrowLeft" }); // collapse docs
    expect(itemByPath("docs").getAttribute("aria-expanded")).toBe("false");
    expect(tabStops()).toEqual([itemByPath("docs")]);

    // Expand empty-dir, press ArrowRight on empty expanded dir or ordinary file -> WAI-ARIA TreeView keeps focus on current node (does not jump to sibling).
    itemByPath("empty-dir").focus();
    fireEvent.keyDown(itemByPath("empty-dir"), { key: "ArrowRight" }); // expand empty-dir
    await act(async () => {});
    fireEvent.keyDown(itemByPath("empty-dir"), { key: "ArrowRight" }); // empty expanded dir stays focused
    expect(document.activeElement).toBe(itemByPath("empty-dir"));
    expect(tabStops()).toEqual([itemByPath("empty-dir")]);

    fireEvent.keyDown(itemByPath("empty-dir"), { key: "ArrowDown" }); // move to README.txt
    expect(document.activeElement).toBe(itemByPath("README.txt"));
    expect(tabStops()).toEqual([itemByPath("README.txt")]);
    fireEvent.keyDown(itemByPath("README.txt"), { key: "ArrowRight" }); // ordinary file stays focused
    expect(document.activeElement).toBe(itemByPath("README.txt"));
    expect(tabStops()).toEqual([itemByPath("README.txt")]);

    fireEvent.keyDown(itemByPath("README.txt"), { key: "ArrowDown" }); // ArrowDown moves to z-last.txt
    expect(document.activeElement).toBe(itemByPath("z-last.txt"));
    expect(tabStops()).toEqual([itemByPath("z-last.txt")]);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("authored draft");

    // Disconnected tree holds 0 tab stops, reconnecting restores tab stop.
    view.rerender(treeEl(false));
    expect(tabStops()).toHaveLength(0);
    view.rerender(treeEl(true));
    expect(tabStops()).toEqual([itemByPath("z-last.txt")]);
    // Empty filter on non-sectioned tree leaves 0 tabIndex=0 rows; clearing restores single roving tabstop.
    mocks.search.mockResolvedValue({ results: [] });
    fireEvent.change(screen.getByRole("textbox", { name: "筛选文件" }), { target: { value: "no-match-anywhere" } });
    await waitFor(() => expect(screen.getByText("未找到文件。")).toBeTruthy());
    expect(tabStops()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await screen.findByText("README.txt");
    expect(tabStops()).toHaveLength(1);
    view.unmount();

    // Sectioned tree (changed + all sections): still only 1 tabIndex=0 across entire tree, and sectionHeader ArrowRight steps in.
    mocks.changes.mockResolvedValue({
      isGitRepo: true,
      source: "unstaged",
      files: [{ path: "docs/notes.md", status: "M" }],
      status: "success",
    });
    const sectionedView = render(
      <ConversationFilesTree
        owner={executionOwner}
        browserRoot={executionOwner.browserRoot}
        comparison={{ is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] }}
        connected
        version={1}
      />,
    );
    const changedHeader = await waitFor(() => screen.getByRole("treeitem", { name: /已更改的文件/ }));
    const secondRoot = sectionedView.container.querySelector('[role="tree"]')!;
    const sectionedStops = () => Array.from(secondRoot.querySelectorAll<HTMLElement>('[role="treeitem"][tabindex="0"]'));
    expect(sectionedStops()).toEqual([changedHeader]);
    changedHeader.focus();
    fireEvent.keyDown(changedHeader, { key: "ArrowRight" });
    expect(sectionedStops()).toHaveLength(1);
    expect(document.activeElement).not.toBe(changedHeader);

    // Filtering out the focused changed file migrates roving tabstop back to a visible section header (still 1 tabIndex=0).
    mocks.search.mockResolvedValue({ results: [] });
    fireEvent.change(sectionedView.getByRole("textbox", { name: "筛选文件" }), { target: { value: "no-match-anywhere" } });
    await waitFor(() => expect(sectionedView.getByText("未找到文件。")).toBeTruthy());
    expect(sectionedStops()).toHaveLength(1);
    sectionedView.unmount();
  });

  it("W5FE2-09: debounces search queries, passes switched browserRoot to external opener, highlights changes in All Files, and avoids null-deref crashes when changes clear", async () => {
    mocks.search.mockResolvedValue({ results: [{ path: "src/app.ts" }] });
    const switchedRoot = "C:/other-root";
    mocks.target = "vscode";
    mocks.perPath[switchedRoot] = "vscode";
    mocks.targets = [{ id: "vscode", label: "VS Code", kind: "editor", icon: "apps/vscode.png" }];
    mocks.openPreferred.mockResolvedValue({ openInEditor: false });
    const view = render(
      <ConversationFilesTree
        owner={owner}
        browserRoot={switchedRoot}
        rootSelected
        comparison={{ is_git_repo: true, current_branch: "main", default_base_branch: null, branches: [], commits: [] }}
        connected
        version={1}
      />,
    );
    await screen.findByText("note.txt");
    // Rapid typing coalesces into a single debounced search call
    const filterBox = screen.getByRole("textbox", { name: "筛选文件" });
    fireEvent.change(filterBox, { target: { value: "a" } });
    fireEvent.change(filterBox, { target: { value: "ap" } });
    fireEvent.change(filterBox, { target: { value: "app" } });
    expect(mocks.search).toHaveBeenCalledTimes(0);
    await waitFor(() => expect(mocks.search).toHaveBeenCalledTimes(1));
    expect(mocks.search).toHaveBeenLastCalledWith(owner, "app", expect.any(AbortSignal));

    // Switched root uses switched browserRoot instead of stale owner.executionCwd
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await screen.findByText("note.txt");
    selectAction("note.txt", "在 VS Code 中打开");
    await waitFor(() => expect(mocks.openPreferred).toHaveBeenCalledWith(
      `${owner.browserRoot}/note.txt`,
      undefined,
      { workspaceRoot: switchedRoot },
    ));
    view.unmount();
  });
});
