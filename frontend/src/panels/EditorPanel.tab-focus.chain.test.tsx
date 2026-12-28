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
vi.mock("./monaco-theme", () => ({ defineMiniCodeMonacoTheme() {}, miniCodeMonacoThemeName: () => "vs" }));
vi.mock("../protocol/workspace", async load => ({
  ...await load<typeof import("../protocol/workspace")>(),
  readWorkspaceFile: files.read, listWorkspaceTree: files.list, searchWorkspaceFiles: files.search,
}));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(), desktop: () => null, isDesktop: () => false,
}));

// JSDOM cannot lay out a native code editor. This wrapper supplies an actual
// Monaco text model and calls the real EditorPanel onMount with a focusable
// DOM surface. The Chromium companion verifies native tab activation with the unmodified Monaco wrapper.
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

const tab = (name: string) => screen.getByRole("tab", { name, exact: true });
const surface = () => screen.getByTestId("focus-model-surface");
async function loaded() {
  await ready();
  act(() => useAppStore.getState().openEditorFile("a.txt", undefined, { exact: true }));
  await screen.findByTestId("focus-model-surface", {}, { timeout: 6000 }); await settle();
  act(() => useAppStore.getState().openEditorFile("b.txt", undefined, { exact: true })); await settle();
  await waitFor(() => expect(surface().dataset.modelPath).toMatch(/b\.txt$/));
}
describe("file tab activation → existing guarded editor reveal", () => {
  it("ordinary mouse activation focuses the selected loaded native model", async () => {
    await loaded(); fullClick(tab("a.txt")); await settle();
    expect(surface().dataset.modelPath).toMatch(/a\.txt$/);
    expect(document.activeElement).toBe(surface());
    expect(useAppStore.getState().draft).toBe("Keep composer");
  });
  it.each(["a.txt", "b.txt"])("button activation also focuses an already active %s tab", async name => {
    await loaded(); fullClick(tab(name)); await settle();
    tab(name).focus(); fireEvent.click(tab(name), { detail: 0 }); await settle();
    expect(document.activeElement).toBe(surface());
    expect(surface().dataset.modelPath).toMatch(new RegExp(`${name.replace(".", "\\.")}$`));
  });
  it("Arrow/Home/End navigation keeps the actual tab focused", async () => {
    await loaded(); tab("b.txt").focus();
    for (const [key, name] of [["Home", "a.txt"], ["End", "b.txt"], ["ArrowLeft", "a.txt"], ["ArrowRight", "b.txt"]]) {
      const focused = document.activeElement as HTMLElement;
      const before = useAppStore.getState().activeTabPath;
      fireEvent.keyDown(focused, { key }); await settle();
      expect(document.activeElement).toBe(focused);
      expect(useAppStore.getState().activeTabPath).toBe(before);
      fireEvent.keyUp(focused, { key }); await settle();
      expect(document.activeElement).toBe(tab(name));
      expect(useAppStore.getState().activeTabPath).toBe(name);
    }
  });
  it("a loading tab focuses only after its actual model is ready", async () => {
    await loaded(); const read = pending<{path:string;content:string}>();
    files.read.mockReturnValueOnce(read.promise);
    act(() => useAppStore.getState().openEditorFile("c.txt", undefined, { exact: true, preserveFocus: true }));
    await waitFor(() => expect(tab("c.txt")).toBeTruthy()); fullClick(tab("c.txt"));
    await act(async () => read.resolve({ path: "c.txt", content: "delayed c" })); await settle();
    expect(surface().dataset.modelPath).toMatch(/c\.txt$/); expect(document.activeElement).toBe(surface());
  });
  it("later user focus cancels a delayed tab activation", async () => {
    await loaded(); const read = pending<{path:string;content:string}>(); files.read.mockReturnValueOnce(read.promise);
    act(() => useAppStore.getState().openEditorFile("c.txt", undefined, { exact: true, preserveFocus: true }));
    await waitFor(() => expect(tab("c.txt")).toBeTruthy()); fullClick(tab("c.txt"));
    const outside = screen.getByRole("button", { name: "外部焦点" }); outside.focus();
    await act(async () => read.resolve({ path: "c.txt", content: "delayed c" })); await settle();
    expect(document.activeElement).toBe(outside);
  });
  it("a workspace/owner switch discards the pending activation", async () => {
    await loaded(); fullClick(tab("a.txt"));
    const outside = screen.getByRole("button", { name: "外部焦点" }); outside.focus();
    act(() => useAppStore.setState({ workingDirectory: "/different-owner", conversationId: "different-owner", editorTabs: [], activeTabPath: null }));
    await settle(); expect(document.activeElement).toBe(outside);
  });
  it("replacing a pending tab at the same path cannot focus its replacement", async () => {
    await loaded(); fullClick(tab("a.txt"));
    const outside = screen.getByRole("button", { name: "外部焦点" }); outside.focus();
    act(() => useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(entry => entry.path === "a.txt" ? { ...entry, id: "replacement-tab" } : entry) })));
    await settle(); expect(document.activeElement).toBe(outside);
  });
  it("close and middle-click remain close actions without activating their tab", async () => {
    await loaded(); const outside = screen.getByRole("button", { name: "外部焦点" }); outside.focus();
    fireEvent.click(screen.getByRole("button", { name: "关闭 a.txt" })); await settle();
    expect(screen.queryByRole("tab", { name: "a.txt", exact: true })).toBeNull();
    expect(document.activeElement).toBe(outside);
    fireEvent(tab("b.txt").parentElement!, new MouseEvent("auxclick", { button: 1, bubbles: true })); await settle();
    expect(screen.queryByRole("tab", { name: "b.txt", exact: true })).toBeNull();
    expect(document.activeElement).toBe(outside);
  });
});
