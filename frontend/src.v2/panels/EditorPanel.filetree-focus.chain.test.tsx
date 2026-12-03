/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { EditorPanel } from "./EditorPanel";

const files = vi.hoisted(() => ({ read: vi.fn(), list: vi.fn(), search: vi.fn(), git: vi.fn() }));
vi.hoisted(() => {
  document.queryCommandSupported = () => false;
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value.replace(/[^\w-]/g, character => `\\${character}`) } });
});
vi.mock("./monacoTheme", () => ({ defineMiniCodeMonacoTheme() {}, miniCodeMonacoThemeName: () => "vs" }));
vi.mock("../protocol/workspace", async load => ({
  ...await load<typeof import("../protocol/workspace")>(),
  readWorkspaceFile: files.read, listWorkspaceTree: files.list, searchWorkspaceFiles: files.search,
}));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(), desktop: () => null, isDesktop: () => false,
}));

// JSDOM cannot lay out a native code editor. This wrapper supplies an actual
// Monaco text model and calls the real EditorPanel onMount with a focusable
// DOM surface. The Chromium companion uses the unmodified Monaco wrapper.
vi.mock("@monaco-editor/react", async () => {
  const React = await import("react");
  const monaco = await import("monaco-editor/editor/editor.api.js");
  return { loader: { config() {} }, default: function ModelSurface({ value, path, beforeMount, onMount }: {
    value: string; path: string; beforeMount?: (api: typeof monaco) => void; onMount: (editor: unknown) => void;
  }) {
    const element = React.useRef<HTMLDivElement>(null);
    const model = React.useMemo(() => monaco.editor.getModel(monaco.Uri.parse(path))
      ?? monaco.editor.createModel(value, "plaintext", monaco.Uri.parse(path)), [path]);
    const current = React.useRef(model); current.current = model;
    const position = React.useRef({ lineNumber: 1, column: 1 });
    const modelListeners = React.useRef(new Set<() => void>());
    React.useEffect(() => { model.setValue(value); }, [model, value]);
    React.useEffect(() => {
      beforeMount?.(monaco);
      const disposals: Array<() => void> = [];
      const surface = new Proxy({
        getModel: () => current.current,
        focus: () => element.current!.focus(),
        hasTextFocus: () => document.activeElement === element.current,
        getDomNode: () => element.current,
        getPosition: () => position.current,
        setPosition: (next: { lineNumber: number; column: number }) => { position.current = next; },
        getSelection: () => new monaco.Selection(position.current.lineNumber, position.current.column, position.current.lineNumber, position.current.column),
        getSelections: () => [new monaco.Selection(1, 1, 1, 1)],
        saveViewState: () => null,
        getAction: () => null,
        addAction: () => ({ dispose() {} }),
        createDecorationsCollection: () => ({ clear() {}, set() {}, dispose() {} }),
        onDidChangeModel: (listener: () => void) => { modelListeners.current.add(listener); return { dispose: () => modelListeners.current.delete(listener) }; },
        onDidDispose: (listener: () => void) => { disposals.push(listener); },
      }, { get(target, key) {
        if (key in target) return target[key as keyof typeof target];
        if (String(key).startsWith("onDid") || key === "onKeyDown") return () => ({ dispose() {} });
        return () => undefined;
      } });
      onMount(surface);
      return () => { disposals.forEach(dispose => dispose()); };
    }, []);
    React.useEffect(() => {
      modelListeners.current.forEach(listener => listener());
      return () => model.dispose();
    }, [model]);
    return <div ref={element} tabIndex={0} role="textbox" aria-label="声明的模型焦点表面"
      data-testid="focus-model-surface" data-model-path={path}>{value}</div>;
  } };
});

const originalGit = useAppStore.getState().requestGitChanges;
const row = (path: string) => document.querySelector<HTMLElement>(`[role="treeitem"][data-tree-path="${path}"]`)!;
const fullClick = (target: HTMLElement, detail = 1) => {
  fireEvent.pointerDown(target); fireEvent.mouseDown(target); target.focus();
  fireEvent.mouseUp(target); fireEvent.click(target, { detail });
};
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
function Host() { return <><button>外部焦点</button><EditorPanel /></>; }
async function ready(search = false) {
  render(<Host />); await waitFor(() => expect(row("a.txt")).toBeTruthy());
  if (search) {
    fireEvent.click(screen.getByRole("button", { name: "在树中查找文件" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "match" } });
    await waitFor(() => expect(files.search).toHaveBeenCalled());
    await waitFor(() => expect(row("a.txt").title).toBe("a.txt"));
  }
}
const pending = <T,>() => { let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); vi.clearAllMocks(); localStorage.clear();
  files.list.mockResolvedValue({ name: "focus-fixture", path: ".", is_dir: true, children: [
    { name: "a.txt", path: "a.txt", is_dir: false }, { name: "b.txt", path: "b.txt", is_dir: false },
  ] });
  files.search.mockResolvedValue([{ name: "a.txt", path: "a.txt", kind: "file" }, { name: "b.txt", path: "b.txt", kind: "file" }]);
  files.read.mockImplementation(async (path: string) => ({ path, content: `${path} first\nsecond\nthird` }));
  useAppStore.setState({ appMode: "code", conversationId: "focus-owner", workingDirectory: "/focus-fixture",
    pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
    editorOpenRequests: [], activeEditorOpenRequestId: null, activeEditorPath: null, editorTabs: [], activeTabPath: null,
    editorExplorerOpen: true, fileTreeRevealRequests: [], fileTreeVersion: 0, fileChanges: [], workspaceSearchOpen: false,
    requestGitChanges: files.git, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }], sideChats: {}, turnDiffs: {}, diffReview: null,
    draft: "Keep composer", messages: [], conversationWorkbenchStates: {}, agentEditReviewKept: {} });
});
afterEach(async () => {
  cleanup();
  const monaco = await import("monaco-editor/editor/editor.api.js");
  monaco.editor.getModels().forEach(model => model.dispose());
  useAppStore.setState({ requestGitChanges: originalGit }); vi.restoreAllMocks();
});

describe("real file row → openEditorFile → request → EditorPanel reveal", () => {
  it.each([false, true])("single-click preserves %s search-row focus and ArrowDown reaches the next file", async search => {
    await ready(search); fullClick(row("a.txt"));
    await screen.findByTestId("focus-model-surface", {}, { timeout: 6000 }); await settle();
    expect(screen.getByTestId("focus-model-surface").textContent).toContain("a.txt first");
    expect(document.activeElement).toBe(row("a.txt"));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" }); expect(document.activeElement).toBe(row("b.txt"));
    expect(useAppStore.getState().editorTabs[0].preview).toBe(true);
    expect(useAppStore.getState().draft).toBe("Keep composer");
  });
  it.each([false, true])("full click/click/dblclick still pins and explicitly focuses the %s search file", async search => {
    await ready(search); fullClick(row("a.txt"), 1); fullClick(row("a.txt"), 2); fireEvent.doubleClick(row("a.txt"));
    await screen.findByTestId("focus-model-surface", {}, { timeout: 6000 }); await settle();
    expect(document.activeElement).toBe(screen.getByTestId("focus-model-surface"));
    expect(useAppStore.getState().editorTabs[0].preview).toBe(false);
  });
  it.each([false, true])("Enter remains an explicit focus request for the %s search file", async search => {
    await ready(search); row("a.txt").focus(); fireEvent.keyDown(row("a.txt"), { key: "Enter" });
    await screen.findByTestId("focus-model-surface", {}, { timeout: 6000 }); await settle();
    expect(document.activeElement).toBe(screen.getByTestId("focus-model-surface"));
    expect(useAppStore.getState().editorTabs[0].preview).toBe(true);
  });
  it("delayed preview cannot steal a later user focus", async () => {
    const read = pending<{ path: string; content: string }>(); files.read.mockReturnValueOnce(read.promise);
    await ready(); fullClick(row("a.txt")); await waitFor(() => expect(files.read).toHaveBeenCalled());
    screen.getByRole("button", { name: "外部焦点" }).focus();
    await act(async () => read.resolve({ path: "a.txt", content: "delayed content" })); await settle();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "外部焦点" }));
  });
  it("a delayed preview superseded by explicit double-click cannot replace its focus intent", async () => {
    const read = pending<{ path: string; content: string }>(); files.read.mockReturnValueOnce(read.promise);
    await ready(); fullClick(row("a.txt"), 1); fullClick(row("a.txt"), 2); fireEvent.doubleClick(row("a.txt"));
    await waitFor(() => expect(files.read).toHaveBeenCalled());
    await act(async () => read.resolve({ path: "a.txt", content: "delayed content" })); await settle();
    expect(document.activeElement).toBe(screen.getByTestId("focus-model-surface"));
    expect(useAppStore.getState().editorTabs[0].preview).toBe(false);
  });
  it("an explicit line request continues to position and focus", async () => {
    await ready(); act(() => useAppStore.getState().openEditorFile("b.txt", undefined, { exact: true, line: 2, column: 2 }));
    await screen.findByTestId("focus-model-surface", {}, { timeout: 6000 }); await settle();
    expect(document.activeElement).toBe(screen.getByTestId("focus-model-surface"));
    expect(screen.getByText("第 2 行，第 2 列")).toBeTruthy();
  });
  it("a failed preview leaves the tree focus in place", async () => {
    files.read.mockRejectedValueOnce(new Error("Declared read failure"));
    await ready(); fullClick(row("a.txt")); await screen.findByText(/Declared read failure/); await settle();
    expect(document.activeElement).toBe(row("a.txt"));
  });
  it("a late old-workspace read cannot focus the next workspace", async () => {
    const read = pending<{ path: string; content: string }>(); files.read.mockReturnValueOnce(read.promise);
    await ready(); fullClick(row("a.txt")); await waitFor(() => expect(files.read).toHaveBeenCalled());
    act(() => useAppStore.setState({ workingDirectory: "/next-workspace", conversationId: "next-owner", editorTabs: [], activeTabPath: null }));
    screen.getByRole("button", { name: "外部焦点" }).focus();
    await act(async () => read.resolve({ path: "a.txt", content: "Old workspace result" })); await settle();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "外部焦点" }));
    expect(useAppStore.getState().workingDirectory).toBe("/next-workspace");
  });
  it("excludes .file-tree-find-input from the global input focus-visible shadow cascade", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const uiPolish = fs.readFileSync(
      path.resolve(process.cwd(), "src.v2/styles/ui-polish.css"),
      "utf-8",
    );
    const focusRule = uiPolish.match(/#root :where\(\s*input:not\(([\s\S]*?)\),[\s\S]*?\):focus-visible/);
    expect(focusRule).not.toBeNull();
    expect(focusRule![1]).toContain(".file-tree-find-input");
  });
});
