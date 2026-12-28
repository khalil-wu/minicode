/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  return { search: vi.fn(), directory: vi.fn(), pickDirectory: vi.fn() };
});
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../protocol/file-content-search", async original => ({ ...await original<typeof import("../protocol/file-content-search")>(),
  searchFileContent: mocks.search, readFileSearchDirectory: mocks.directory }));
vi.mock("../desktop/runtime", async original => ({ ...await original<typeof import("../desktop/runtime")>(), pickWorkspaceDirectory: mocks.pickDirectory }));
import { useAppStore, waitEditorDraftRecovery } from "../stores";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import type { WorkspaceFileOwner, WorkspaceFileSearchTarget } from "../stores/types";
import type { FileContentSearchEvent, FileContentSearchMatch } from "../protocol/file-content-search";
import { FileContentSearch } from "./FileContentSearch";
import { fileContentSearchHistoryKey, useFileContentSearchHistory } from "./file-content-search-state";
import { clearGitReviewSelection } from "../chat/diff/git-review-selection";

const owner: WorkspaceFileOwner = { scopeId: "conversation:captured", conversationId: "captured", executionCwd: "/captured", browserRoot: "/captured" };
const target: WorkspaceFileSearchTarget = { owner, root: "/captured/selected", initialQuery: "needle" };
const line: FileContentSearchMatch = { path: `${target.root}/src/main.ts`, root: target.root, relativePath: "src/main.ts",
  line: 3, column: 4, preview: "😀 needle and needle", matchRanges: [{ start: 3, end: 9 }, { start: 14, end: 20 }] };
const done: FileContentSearchEvent = { type: "done", limited: false };
async function* events(...values: FileContentSearchEvent[]) { yield* values; }

beforeEach(async () => {
  localStorage.clear(); useFileContentSearchHistory.setState({ groups: [] });
  clearGitReviewSelection("captured");
  mocks.search.mockReset().mockImplementation(() => events(done));
  mocks.directory.mockReset(); mocks.pickDirectory.mockReset().mockResolvedValue(null);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ conversationId: "captured", workingDirectory: owner.executionCwd,
    conversations: [{ id: "captured", title: "Captured", updatedAt: "", executionCwd: owner.executionCwd }], recentWorkspaces: [],
    messages: [], turnDiffs: {}, diffReview: null, gitReviewRequest: null,
    gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    workspaceFileTabs: [], fileBrowserRoots: {}, workspaceSearchTarget: null, workspaceSearchOpen: false,
    draft: "authored draft", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }],
    editorTabs: [{ id: "dirty", path: "selected/src/main.ts", content: "unsaved needle", original: "saved", loading: false }],
    conversationWorkbenchStates: { hidden: { ...emptyConversationWorkbenchState(), draft: "hidden draft" } },
    workspaceComposerDrafts: {}, appMode: "chat", panelSlots: [{ id: "chat", kind: "chat", focused: true }],
    pendingConversationSwitchId: null, editorOpenRequests: [] });
  await waitEditorDraftRecovery();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const queryInput = () => screen.getByRole("combobox", { name: "在文件中查找" });

describe("Files line search and location navigation", () => {
  it("searches disk and opens only the original line/column while preserving drafts, hidden work and dirty buffers", async () => {
    mocks.search.mockImplementation(() => events({ type: "match", match: line }, done));
    const before = useAppStore.getState();
    const onNavigate = vi.fn();
    render(<FileContentSearch target={target} onNavigate={onNavigate} />);
    const result = await screen.findByRole("option", { name: `${line.path}:3` });
    expect(mocks.search).toHaveBeenCalledWith(owner, { hostId: "local", roots: [target.root], query: "needle", fileMask: "", priorityFolders: [] }, expect.any(AbortSignal));
    expect(result.querySelectorAll("mark")).toHaveLength(2);
    expect(screen.queryByText("替换", { selector: "summary" })).toBeNull();
    fireEvent.click(result);
    const state = useAppStore.getState();
    expect(state.workspaceFileTabs[0]).toMatchObject({ owner, path: "selected/src/main.ts", workspaceRoot: target.root,
      line: 3, column: 4, transient: false, isPreview: false });
    expect(state.workspaceFileTabs[0].endLine).toBeUndefined(); expect(state.workspaceFileTabs[0].endColumn).toBeUndefined();
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(state.editorTabs).toBe(before.editorTabs); expect(state.conversationWorkbenchStates).toBe(before.conversationWorkbenchStates);
    expect(state.attachments).toBe(before.attachments); expect(state.workspaceComposerDrafts).toBe(before.workspaceComposerDrafts);
    expect(state).toMatchObject({ workingDirectory: owner.executionCwd, draft: "authored draft", editorOpenRequests: [] });
  });

  it("reuses the pinned comparison across browsing roots and keeps the exact execution owner", async () => {
    const original = { ...owner, browserRoot: target.root };
    const selection = { source: "commit" as const, commitSha: "previous" };
    const store = useAppStore.getState();
    const other = store.openWorkspaceFileTab({ ...owner, environmentId: "other" }, line.path);
    const id = store.openWorkspaceFileTab(original, "src/main.ts", undefined, undefined,
      { workspaceRoot: original.browserRoot, comparisonTarget: selection, isDeleted: true, transient: true });
    store.pinWorkspaceFileTab(id, true);
    store.moveWorkspaceFileTab(id, "left");
    const match = { ...line, root: owner.browserRoot, relativePath: "selected/src/main.ts" };
    mocks.search.mockImplementation(() => events({ type: "match", match }, done));
    render(<FileContentSearch target={{ ...target, root: match.root }} />);
    const option = await screen.findByRole("option", { name: line.path + ":3" });
    fireEvent.click(option);
    const tabs = useAppStore.getState().workspaceFileTabs;
    expect(tabs).toHaveLength(2);
    expect(tabs[0].id).toBe(other);
    expect(tabs[0].line).toBeUndefined();
    expect(tabs[1]).toMatchObject({ id, owner: original, path: "src/main.ts", pane: "left", pinned: true,
      workspaceRoot: owner.browserRoot, comparisonRoot: target.root, comparisonTarget: selection,
      isDeleted: true, showChanges: false, line: 3, column: 4, transient: false, isPreview: false });
    fireEvent.click(option);
    expect(useAppStore.getState().workspaceFileTabs[1].locationRequestId).not.toBe(tabs[1].locationRequestId);
    expect(useAppStore.getState().draft).toBe("authored draft");
  });

  it("opens a new kept tab at a same-root match", async () => {
    const sameRoot = { ...line, root: owner.browserRoot, path: owner.browserRoot + "/src/main.ts" };
    mocks.search.mockImplementation(() => events({ type: "match", match: sameRoot }, done));
    render(<FileContentSearch target={{ ...target, root: owner.browserRoot }} />);
    fireEvent.click(await screen.findByRole("option", { name: sameRoot.path + ":3" }));
    const tabs = useAppStore.getState().workspaceFileTabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({ owner, path: "src/main.ts", workspaceRoot: owner.browserRoot,
      pane: "right", transient: false, isPreview: false, line: 3, column: 4, locationRequestId: expect.any(String) });
    expect(useAppStore.getState().draft).toBe("authored draft");
  });

  it("keeps an unrelated transient tab when a Source search goes outside its browsing root", async () => {
    const sourceOwner = { ...owner, executionCwd: "file:///source/original", browserRoot: "file:///source/original", environmentId: "original-source" };
    const root = "file:///outside%20%23%25";
    const outside = { ...line, root, path: root + "/main.ts", relativePath: "main.ts" };
    const id = useAppStore.getState().openWorkspaceFileTab(sourceOwner, "existing.ts", undefined, undefined, { transient: true });
    const previous = useAppStore.getState().workspaceFileTabs[0];
    mocks.search.mockImplementation(() => events({ type: "match", match: outside }, done));
    render(<FileContentSearch target={{ owner: sourceOwner, root, initialQuery: "needle" }} />);
    fireEvent.click(await screen.findByRole("option", { name: "/outside #%/main.ts:3" }));
    expect(mocks.search).toHaveBeenCalledWith(sourceOwner, expect.objectContaining({ hostId: "original-source", roots: [root] }), expect.any(AbortSignal));
    const tabs = useAppStore.getState().workspaceFileTabs;
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toBe(previous);
    expect(tabs[1].id).not.toBe(id);
    expect(tabs[1]).toMatchObject({ owner: { ...sourceOwner, browserRoot: root }, path: "main.ts", workspaceRoot: root,
      pane: "right", transient: false, isPreview: false, line: 3, column: 4 });
  });

  it("disambiguates duplicate filenames and reports the native global matching-line limit", async () => {
    const other = { ...line, path: `${target.root}/docs/main.ts`, relativePath: "docs/main.ts", line: 7 };
    mocks.search.mockImplementation(() => events({ type: "match", match: line }, { type: "match", match: other }, { type: "done", limited: true }));
    render(<FileContentSearch target={target} />);
    await screen.findByText("显示前 100 个匹配行");
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.getByText("src/main.ts")).toBeTruthy(); expect(screen.getByText("docs/main.ts")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("显示前 100 个匹配行");
  });

  it("aborts a changed root and excludes the original request's late rows", async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    mocks.search.mockImplementationOnce(() => (async function* () { await pending; yield { type: "match", match: line } as FileContentSearchEvent; yield done; })());
    const mounted = render(<FileContentSearch target={target} />);
    await waitFor(() => expect(mocks.search).toHaveBeenCalledOnce());
    const originalSignal = mocks.search.mock.calls[0][2] as AbortSignal;
    mounted.rerender(<FileContentSearch target={{ ...target, root: "/captured/next" }} />);
    await screen.findByText("无匹配项");
    expect(originalSignal.aborted).toBe(true);
    await act(async () => release());
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByRole("button", { name: "文件夹：next" }).title).toBe("/captured/next");
    mounted.unmount();
    expect((mocks.search.mock.calls[1][2] as AbortSignal).aborted).toBe(true);
  });

  it("keeps the actual original-owner transport error visible", async () => {
    mocks.search.mockImplementation(() => (async function* () { throw new Error("Executor read permission denied: file:///captured/keep.ts"); })());
    render(<FileContentSearch target={target} />);
    expect((await screen.findByRole("alert")).textContent).toBe("Executor read permission denied: file:///captured/keep.ts");
    expect(screen.getByRole("button", { name: "文件夹：selected" }).title).toBe(target.root);
    expect(screen.queryByRole("option")).toBeNull();
  });

  it.each([
    ["invalid-file-mask", "请检查“文件类型”中的模式"],
    ["missing-ripgrep", "请在所选电脑上安装 ripgrep，以搜索文件内容"],
    ["unsupported-host", "此 Windows 主机不支持文件内容搜索"],
    ["search-failed", "无法搜索文件，请重试"],
  ] as const)("renders the native %s error copy", async (code, copy) => {
    mocks.search.mockImplementation(() => events({ type: "error", code }));
    render(<FileContentSearch target={target} />);
    expect((await screen.findByRole("alert")).textContent).toBe(copy);
    expect(screen.queryByRole("option")).toBeNull();
  });
});

describe("native query and mask history", () => {
  it("selects query history with keyboard navigation and commits a mask without moving query selection", async () => {
    const key = fileContentSearchHistoryKey("local", [owner.executionCwd]);
    const remember = useFileContentSearchHistory.getState().remember;
    remember(key, "authored previous", "*.ts", true); remember(key, undefined, "*.md", true);
    render(<FileContentSearch target={{ owner, root: owner.executionCwd }} />);
    expect(screen.getByRole("option", { name: "authored previous" })).toBeTruthy();
    fireEvent.keyDown(queryInput(), { key: "ArrowDown" }); fireEvent.keyDown(queryInput(), { key: "Enter" });
    await waitFor(() => expect(mocks.search).toHaveBeenCalledWith(owner, expect.objectContaining({ query: "authored previous", fileMask: "*.md" }), expect.any(AbortSignal)));
    const mask = screen.getByRole("textbox", { name: "文件类型" });
    fireEvent.keyDown(mask, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "*.ts" }));
    await waitFor(() => expect((mask as HTMLInputElement).value).toBe("*.ts"));
    fireEvent.change(mask, { target: { value: "*.tsx, !*.test.tsx" } }); fireEvent.keyDown(mask, { key: "Enter" });
    expect(document.activeElement).toBe(queryInput());
    expect(useFileContentSearchHistory.getState().groups[0].masks[0]).toBe("*.tsx, !*.test.tsx");
    expect((queryInput() as HTMLInputElement).value).toBe("authored previous");
  });

  it("keeps project history across a chosen directory and searches all explicitly supplied project roots", async () => {
    const roots = ["/project/source", "/project/docs"];
    const key = fileContentSearchHistoryKey("local", roots);
    useFileContentSearchHistory.getState().remember(key, "project history", "*.md", true);
    mocks.pickDirectory.mockResolvedValue("/elsewhere/chosen");
    render(<FileContentSearch target={{ owner, root: "", projectRoots: roots }} />);
    fireEvent.click(screen.getByRole("option", { name: "project history" }));
    await waitFor(() => expect(mocks.search).toHaveBeenCalledWith(owner, expect.objectContaining({ roots, query: "project history", fileMask: "*.md" }), expect.any(AbortSignal)));
    fireEvent.click(screen.getByRole("button", { name: "文件夹" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "选择文件夹…" }));
    await screen.findByRole("button", { name: "在 chosen 中" });
    await waitFor(() => expect(mocks.search).toHaveBeenLastCalledWith(owner, expect.objectContaining({ roots: ["/elsewhere/chosen"], fileMask: "*.md" }), expect.any(AbortSignal)));
    fireEvent.change(queryInput(), { target: { value: "" } });
    expect(screen.getByRole("option", { name: "project history" })).toBeTruthy();
    expect(useFileContentSearchHistory.getState().groups).toHaveLength(1);
  });

  it("rejects an oversized UTF-16 query before issuing a search", () => {
    render(<FileContentSearch target={{ owner, root: owner.executionCwd }} />);
    fireEvent.change(queryInput(), { target: { value: "😀".repeat(129) } });
    expect(screen.getByRole("alert").textContent).toBe("请输入不超过 256 个字符的单行文字");
    expect(mocks.search).not.toHaveBeenCalled();
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("keeps masks, history and validation absent until an empty scope has a folder", () => {
    render(<FileContentSearch target={{ owner, root: "", projectRoots: [], initialQuery: "😀".repeat(129) }} />);
    expect(screen.getByRole("button", { name: "选择文件夹…" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "文件类型" })).toBeNull(); expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("键入文字以搜索文件")).toBeNull(); expect(mocks.search).not.toHaveBeenCalled();
  });
});

describe("directory picking on the original Source", () => {
  const sourceOwner: WorkspaceFileOwner = { ...owner, executionCwd: "file:///tasks/original", browserRoot: "file:///tasks/original", environmentId: "original-source" };
  const sourceTarget: WorkspaceFileSearchTarget = { owner: sourceOwner, root: sourceOwner.browserRoot, initialQuery: "needle" };
  const uri = (native: string) => `file://${native.split("/").map(encodeURIComponent).join("/")}`;

  beforeEach(() => {
    useAppStore.setState({ workingDirectory: sourceOwner.executionCwd,
      conversations: [{ id: "captured", title: "Captured", updatedAt: "", executionCwd: sourceOwner.executionCwd }] });
    mocks.directory.mockImplementation(async (_owner: WorkspaceFileOwner, path: string) => {
      const directoryPath = path.replace(/\/$/, "");
      return { directoryPath, pathUri: uri(directoryPath), parentPath: "/", platform: "macos",
        entries: [{ name: ".hidden", path: `${directoryPath}/.hidden`, type: "directory" }] };
    });
  });

  it("selects an outside folder through the captured Source, shows native labels and retains owner on result open", async () => {
    render(<FileContentSearch target={sourceTarget} />);
    await screen.findByText("无匹配项");
    const directory = screen.getByRole("button", { name: "文件夹：original" });
    fireEvent.click(directory);
    await screen.findByRole("dialog", { name: "选择搜索文件夹" });
    await screen.findByRole("option", { name: ".hidden" });
    fireEvent.change(screen.getByRole("combobox", { name: "已选文件夹路径" }), { target: { value: "/outside 用户 #%/" } });
    fireEvent.click(screen.getByRole("button", { name: "使用文件夹" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "选择搜索文件夹" })).toBeNull());
    const selected = "file:///outside%20%E7%94%A8%E6%88%B7%20%23%25";
    await waitFor(() => expect(mocks.search).toHaveBeenLastCalledWith(sourceOwner, expect.objectContaining({ roots: [selected], hostId: "original-source" }), expect.any(AbortSignal)));
    expect(mocks.directory).toHaveBeenCalledWith(sourceOwner, "/outside 用户 #%/");
    expect(mocks.pickDirectory).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "在 outside 用户 #% 中" }).title).toBe("/outside 用户 #%");
    expect(document.activeElement).toBe(directory);
    const match = { ...line, path: `${selected}/a.ts`, root: selected, relativePath: "a.ts" };
    mocks.search.mockImplementation(() => events({ type: "match", match }, done));
    fireEvent.change(queryInput(), { target: { value: "next" } });
    fireEvent.click(await screen.findByRole("option", { name: "/outside 用户 #%/a.ts:3" }));
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: { ...sourceOwner, browserRoot: selected },
      path: "a.ts", workspaceRoot: selected, line: 3, column: 4 });
    expect(useAppStore.getState().draft).toBe("authored draft");
  });

  it("restores directory-button focus after cancelling without changing roots or drafts", async () => {
    render(<FileContentSearch target={sourceTarget} />);
    await screen.findByText("无匹配项");
    const directory = screen.getByRole("button", { name: "文件夹：original" });
    fireEvent.click(directory);
    await screen.findByRole("dialog", { name: "选择搜索文件夹" });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "选择搜索文件夹" })).toBeNull());
    expect(document.activeElement).toBe(directory); expect(mocks.search).toHaveBeenCalledOnce();
    expect((queryInput() as HTMLInputElement).value).toBe("needle"); expect(useAppStore.getState().draft).toBe("authored draft");
  });

  it("ignores keyCode 229 and isComposing navigation/Enter across matches and history until composition finishes", async () => {
    const second: FileContentSearchMatch = { ...line, path: `${target.root}/src/second.ts`, relativePath: "src/second.ts", line: 9, column: 6 };
    mocks.search.mockImplementation(() => events({ type: "match", match: line }, { type: "match", match: second }, done));
    const onNavigate = vi.fn();
    render(<FileContentSearch target={{ ...target, initialQuery: "候选" }} onNavigate={onNavigate} />);
    await screen.findByRole("option", { name: `${line.path}:3` });
    await screen.findByRole("option", { name: `${second.path}:9` });

    const input = queryInput() as HTMLInputElement;
    const initialDescendant = input.getAttribute("aria-activedescendant");
    for (const keyInit of [
      { key: "Enter", keyCode: 229 },
      { key: "ArrowDown", keyCode: 229 },
      { key: "ArrowUp", keyCode: 229 },
      { key: "Enter", isComposing: true },
      { key: "ArrowDown", isComposing: true },
    ]) {
      fireEvent.keyDown(input, keyInit);
      expect(onNavigate).not.toHaveBeenCalled();
      expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
      expect(input.getAttribute("aria-activedescendant")).toBe(initialDescendant);
      expect(useFileContentSearchHistory.getState().groups).toEqual([]);
      expect(useAppStore.getState().draft).toBe("authored draft");
      expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved needle");
    }

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({
      owner,
      path: "selected/src/second.ts",
      workspaceRoot: target.root,
      line: 9,
      column: 6,
    });
  });

  it("ignores IME composing keys when query history list is shown", () => {
    const key = fileContentSearchHistoryKey("local", [owner.executionCwd]);
    useFileContentSearchHistory.getState().remember(key, "first history", "*.ts", true);
    useFileContentSearchHistory.getState().remember(key, "second history", "*.ts", true);
    render(<FileContentSearch target={{ owner, root: owner.executionCwd }} />);
    const input = queryInput() as HTMLInputElement;
    const initialDescendant = input.getAttribute("aria-activedescendant");

    fireEvent.keyDown(input, { key: "ArrowDown", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(input.value).toBe("");
    expect(input.getAttribute("aria-activedescendant")).toBe(initialDescendant);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("second history");
  });

  it("W7CSS-06: isolates file content search rows from CommandPalette option styling and preserves focus-visible ring", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src.v2/panels/FileContentSearch.css"), "utf8");
    expect(css).toContain(".mc-file-content-search-option");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("margin:0");

    mocks.search.mockImplementation(() => events({ type: "match", match: line }, done));
    render(<FileContentSearch target={target} />);
    const matchOption = await screen.findByRole("option", { name: `${line.path}:3` });
    expect(matchOption.classList.contains("mc-file-content-search-option")).toBe(true);
    expect(matchOption.classList.contains("command-palette-option")).toBe(false);

    const key = fileContentSearchHistoryKey("local", [owner.executionCwd]);
    useFileContentSearchHistory.getState().remember(key, "saved query", "", true);
    cleanup();
    render(<FileContentSearch target={{ owner, root: owner.executionCwd }} />);
    const historyOption = screen.getByRole("option", { name: "saved query" });
    expect(historyOption.classList.contains("mc-file-content-search-option")).toBe(true);
    expect(historyOption.classList.contains("command-palette-option")).toBe(false);
  });
});
