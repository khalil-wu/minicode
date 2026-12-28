/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests, editorPathComparisonKey } from "../stores/shared-helpers";
import { renameWorkspacePath } from "../protocol/workspace";
import type { EditorOpenRequest } from "../stores/types";
import { EditorPanel } from "./EditorPanel";

const io = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), index: vi.fn(), git: vi.fn() }));
vi.hoisted(() => {
  document.queryCommandSupported = () => false;
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value.replace(/[^\w-]/g, character => `\\${character}`) } });
});
vi.mock("./monaco-theme", () => ({ defineMiniCodeMonacoTheme() {}, miniCodeMonacoThemeName: () => "vs" }));
vi.mock("../protocol/workspace", async load => ({
  ...await load<typeof import("../protocol/workspace")>(),
  listWorkspaceTree: io.list, readWorkspaceFile: io.read, readWorkspaceProjectIndex: io.index,
}));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(), desktop: () => null, isDesktop: () => false,
}));

// JSDOM has no native editor geometry. The only editor boundary is this DOM
// wrapper: actual Monaco models, the real EditorPanel onMount and DOM cursor
// events remain connected. The Chromium companion uses the native wrapper.
vi.mock("@monaco-editor/react", async () => {
  const React = await import("react");
  const monaco = await import("monaco-editor/editor/editor.api.js");
  return { loader: { config() {} }, default: function ModelSurface({ value, path, beforeMount, onMount, onChange }: {
    value: string; path: string; beforeMount?: (api: typeof monaco) => void;
    onMount: (editor: unknown) => void; onChange?: (value: string) => void;
  }) {
    const input = React.useRef<HTMLTextAreaElement>(null);
    const mountedInput = React.useRef<HTMLTextAreaElement | null>(null);
    const current = React.useRef<monaco.editor.ITextModel | null>(null);
    const callbacks = React.useRef(new Map<string, Set<() => void>>());
    const emit = (name: string) => callbacks.current.get(name)?.forEach(listener => listener());
    const listen = (name: string, listener: () => void) => {
      const listeners = callbacks.current.get(name) ?? new Set<() => void>();
      callbacks.current.set(name, listeners); listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    };
    const node = () => input.current ?? mountedInput.current!;
    const position = () => current.current!.getPositionAt(node().selectionEnd);
    const selection = () => {
      const start = current.current!.getPositionAt(node().selectionStart);
      const end = position();
      return new monaco.Selection(start.lineNumber, start.column, end.lineNumber, end.column);
    };
    const setSelection = (range: monaco.IRange) => {
      const model = current.current!;
      node().setSelectionRange(model.getOffsetAt({ lineNumber: range.startLineNumber, column: range.startColumn }),
        model.getOffsetAt({ lineNumber: range.endLineNumber, column: range.endColumn }));
      emit("selection"); emit("position");
    };
    React.useEffect(() => {
      mountedInput.current = input.current!;
      beforeMount?.(monaco);
      current.current = monaco.editor.getModel(monaco.Uri.parse(path))
        ?? monaco.editor.createModel(value, "plaintext", monaco.Uri.parse(path));
      const surface = new Proxy({
        getModel: () => current.current,
        getDomNode: node,
        hasTextFocus: () => document.activeElement === node(),
        focus: () => node().focus(),
        getPosition: position, getSelection: selection, getSelections: () => [selection()],
        setSelection,
        setPosition: (next: monaco.IPosition) => setSelection({ startLineNumber: next.lineNumber, startColumn: next.column, endLineNumber: next.lineNumber, endColumn: next.column }),
        saveViewState: () => ({ selection: selection(), scrollTop: node().scrollTop }),
        restoreViewState: (state: { selection: monaco.IRange; scrollTop: number } | null) => {
          if (!state) return; setSelection(state.selection); node().scrollTop = state.scrollTop;
        },
        getAction: () => null, addAction: () => ({ dispose() {} }),
        createDecorationsCollection: () => ({ clear() {}, set() {}, dispose() {} }),
        onDidChangeCursorSelection: (listener: () => void) => listen("selection", listener),
        onDidChangeCursorPosition: (listener: () => void) => listen("position", listener),
        onDidChangeModel: (listener: () => void) => listen("model", listener),
        onDidChangeModelContent: (listener: () => void) => listen("content", listener),
        onDidDispose: (listener: () => void) => listen("dispose", listener),
      }, { get(target, key) {
        if (key in target) return target[key as keyof typeof target];
        if (String(key).startsWith("onDid") || key === "onKeyDown") return () => ({ dispose() {} });
        return () => undefined;
      } });
      onMount(surface);
      return () => emit("dispose");
    }, []);
    React.useEffect(() => {
      const next = monaco.editor.getModel(monaco.Uri.parse(path))
        ?? monaco.editor.createModel(value, "plaintext", monaco.Uri.parse(path));
      if (current.current !== next) {
        current.current = next; input.current!.setSelectionRange(0, 0); emit("model");
      }
    }, [path]);
    React.useEffect(() => {
      if (current.current?.getValue() !== value) current.current?.setValue(value);
    }, [value]);
    return <textarea ref={input} data-testid="history-model-surface" data-model-path={path} aria-label="声明的真实模型光标表面"
      value={value} onChange={event => {
        current.current!.setValue(event.currentTarget.value); onChange?.(event.currentTarget.value); emit("content");
      }} onSelect={() => { emit("selection"); emit("position"); }} />;
  } };
});

const root = "/history-fixture", owner = "history-owner", session = "history-session";
const originalGit = useAppStore.getState().requestGitChanges;
let fileMap: Map<string, string>, requests: EditorOpenRequest[], unsubscribe: () => void;
let transport: Array<{ url: string; method: string; body: { path: string; new_path: string }; status: number }>;
let failRename: boolean;
const content = (path: string) => Array.from({ length: 40 }, (_, line) => `${path} line ${line + 1} retained text`).join("\n");
const row = (path: string) => document.querySelector<HTMLElement>(`[role="treeitem"][data-tree-path="${path}"]`)!;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
const surface = () => screen.getByTestId("history-model-surface") as HTMLTextAreaElement;
function tree() {
  const top = { name: "history-fixture", path: ".", is_dir: true, children: [] as Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }> };
  for (const path of fileMap.keys()) {
    const parts = path.split("/"); let parent = top;
    for (let index = 0; index < parts.length; index++) {
      const childPath = parts.slice(0, index + 1).join("/");
      let child = parent.children.find(entry => entry.path === childPath);
      if (!child) { child = { name: parts[index], path: childPath, is_dir: index < parts.length - 1, ...(index < parts.length - 1 ? { children: [] } : {}) }; parent.children.push(child); }
      parent = child as typeof top;
    }
  }
  return top;
}
async function ready(paths = ["a.txt", "b.txt"], workspaceRoot = root) {
  fileMap = new Map(paths.map(path => [path, content(path)]));
  useAppStore.setState({ workingDirectory: workspaceRoot });
  render(<EditorPanel />); await waitFor(() => expect(row(paths[0].split("/")[0])).toBeTruthy());
}
async function open(path: string, line: number, column: number) {
  const parts = path.split("/");
  for (let index = 1; index < parts.length; index++) {
    const parent = row(parts.slice(0, index).join("/"));
    if (parent?.getAttribute("aria-expanded") !== "true") fireEvent.click(parent);
  }
  await waitFor(() => expect(row(path)).toBeTruthy());
  fireEvent.doubleClick(row(path));
  await waitFor(() => expect(surface().dataset.modelPath?.toLowerCase()).toMatch(new RegExp(`${path.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)), { timeout: 6000 });
  await settle();
  surface().focus();
  const currentLine = surface().value.slice(0, surface().selectionEnd).split("\n").length;
  const step = currentLine <= line ? 1 : -1;
  for (let nextLine = currentLine; nextLine !== line + step; nextLine += step) {
    const offset = surface().value.split("\n").slice(0, nextLine - 1).reduce((sum, text) => sum + text.length + 1, 0) + (nextLine === line ? column - 1 : 0);
    surface().setSelectionRange(offset, offset); fireEvent.select(surface());
  }
  await settle();
}
async function rename(path: string, name: string, cancel = false) {
  fireEvent.contextMenu(row(path), { clientX: 80, clientY: 80 });
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名…", exact: true }));
  const dialog = await screen.findByRole("dialog", { name: "重命名", exact: true });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "新名称：" }), { target: { value: name } });
  fireEvent.click(within(dialog).getByRole("button", { name: cancel ? "取消" : "确定", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名", exact: true })).toBeNull());
  if (failRename && !cancel) {
    const error = await screen.findByRole("dialog", { name: "重命名失败", exact: true });
    expect(error.textContent).toContain("Declared rename failure");
    fireEvent.click(within(error).getByRole("button", { name: "确定", exact: true }));
  }
  await settle();
}
async function go(direction: "返回上一位置" | "前进到下一位置", path: string, line: number, column: number) {
  const delivered = requests.length;
  fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作", exact: true }));
  fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${direction}`) }));
  await waitFor(() => expect(requests.length).toBeGreaterThan(delivered));
  expect(requests.at(-1)).toMatchObject({ path, line, column, exact: true });
  await waitFor(() => expect(surface().dataset.modelPath).toMatch(new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)));
  await waitFor(() => {
    const before = surface().value.slice(0, surface().selectionEnd).split("\n");
    expect({ line: before.length, column: before.at(-1)!.length + 1 }).toEqual({ line, column });
  });
  expect(useAppStore.getState().editorOpenRequests).toEqual([]); await settle();
}
function retained() {
  const state = useAppStore.getState();
  expect(state.conversationId).toBe(owner); expect(state.draft).toBe("KEEP_HISTORY_COMPOSER");
  expect(state.sideChats["history-side"].draft).toBe("KEEP_HISTORY_SIDE");
  expect(state.messages).toEqual([]);
}
beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); vi.clearAllMocks(); localStorage.clear(); failRename = false; transport = []; fileMap = new Map();
  io.list.mockImplementation(async () => tree());
  io.index.mockResolvedValue({ workspace_root: root, files: [], complete: true, issues: [], revision: 1 });
  io.read.mockImplementation(async (path: string, workspaceRoot: string) => {
    const found = [...fileMap].find(([candidate]) => editorPathComparisonKey(candidate, workspaceRoot) === editorPathComparisonKey(path, workspaceRoot));
    if (!found) throw Error(`Missing declared file ${path}`);
    return { path, content: found[1], session_id: session, conversation_id: owner, read_only: false };
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, options: RequestInit) => {
    const url = new URL(String(input)), body = JSON.parse(String(options.body));
    if (url.pathname !== "/api/workspace/rename" || options.method !== "POST") throw Error(`Undeclared transport ${url}`);
    const workspaceRoot = url.searchParams.get("workspace_root")!;
    transport.push({ url: url.toString(), method: options.method, body, status: failRename ? 500 : 200 });
    if (failRename) return new Response(JSON.stringify({ detail: "Declared rename failure" }), { status: 500 });
    const sourceKey = editorPathComparisonKey(body.path, workspaceRoot);
    for (const [path, text] of [...fileMap]) {
      const key = editorPathComparisonKey(path, workspaceRoot);
      if (key === sourceKey || key.startsWith(`${sourceKey}/`)) {
        fileMap.delete(path); fileMap.set(`${body.new_path}${path.slice(body.path.length)}`, text);
      }
    }
    return new Response(JSON.stringify({ path: body.new_path, session_id: session, conversation_id: owner, read_only: false }), { status: 200 });
  }));
  useAppStore.setState({ appMode: "code", conversationId: owner, workingDirectory: root,
    pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
    editorOpenRequests: [], activeEditorOpenRequestId: null, activeEditorPath: null, editorTabs: [], activeTabPath: null,
    editorExplorerOpen: true, fileTreeRevealRequests: [], fileTreeVersion: 0, fileChanges: [], workspaceSearchOpen: false,
    requestGitChanges: io.git, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }], sideChats: {}, turnDiffs: {}, diffReview: null,
    draft: "KEEP_HISTORY_COMPOSER", messages: [], conversationWorkbenchStates: {}, agentEditReviewKept: {} });
  useAppStore.getState().ensureSideChat("history-side", { workspaceRoot: root, parentConversationId: owner, permissionMode: "confirm" });
  useAppStore.getState().setSideChatDraft("history-side", "KEEP_HISTORY_SIDE");
  requests = []; unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.editorOpenRequests !== previous.editorOpenRequests) for (const request of state.editorOpenRequests) if (!requests.includes(request)) requests.push(request);
  });
});
afterEach(async () => {
  unsubscribe(); cleanup();
  const monaco = await import("monaco-editor/editor/editor.api.js");
  monaco.editor.getModels().forEach(model => model.dispose());
  useAppStore.setState({ requestGitChanges: originalGit }); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe("real rename dialog → protocol → store notification → history request → model cursor", () => {
  it("renames an inactive dirty file while b stays active, then consumes c at the original coordinates", async () => {
    await ready(); await open("a.txt", 2, 3);
    const original = surface().value;
    const offset = surface().selectionEnd;
    fireEvent.change(surface(), { target: { value: `${original}\nUNSAVED_HISTORY_BUFFER`, selectionStart: offset, selectionEnd: offset } });
    await open("a.txt", 2, 3); const tab = useAppStore.getState().editorTabs.find(tab => tab.path === "a.txt")!;
    await open("b.txt", 15, 4); await rename("a.txt", "c.txt");
    expect(useAppStore.getState().activeTabPath).toBe("b.txt");
    expect(transport).toHaveLength(1); expect(transport[0]).toMatchObject({ method: "POST", body: { path: "a.txt", new_path: "c.txt" }, status: 200 });
    expect(new URL(transport[0].url).searchParams.get("workspace_root")).toBe(root);
    await go("返回上一位置", "c.txt", 2, 3);
    expect(surface().value).toBe(`${original}\nUNSAVED_HISTORY_BUFFER`);
    expect(useAppStore.getState().editorTabs.find(entry => entry.id === tab.id)).toMatchObject({ path: "c.txt", original, content: `${original}\nUNSAVED_HISTORY_BUFFER`, workspaceOwner: tab.workspaceOwner });
    await go("前进到下一位置", "b.txt", 15, 4); retained();
  });
  it("preserves the current history index when the active file is renamed after Back", async () => {
    await ready(); await open("a.txt", 2, 3); await open("b.txt", 15, 4);
    await go("返回上一位置", "a.txt", 2, 3);
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作", exact: true }));
    const beforeBackDisabled = (screen.getByRole("menuitem", { name: /^返回上一位置/ }) as HTMLButtonElement).disabled;
    const beforeForwardDisabled = (screen.getByRole("menuitem", { name: /^前进到下一位置/ }) as HTMLButtonElement).disabled;
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await rename("a.txt", "c.txt");
    await waitFor(() => expect(surface().dataset.modelPath).toContain("/c.txt"));
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作", exact: true }));
    expect((screen.getByRole("menuitem", { name: /^返回上一位置/ }) as HTMLButtonElement).disabled).toBe(beforeBackDisabled);
    expect((screen.getByRole("menuitem", { name: /^前进到下一位置/ }) as HTMLButtonElement).disabled).toBe(beforeForwardDisabled);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await go("前进到下一位置", "b.txt", 15, 4); await go("返回上一位置", "c.txt", 2, 3); retained();
  });
  it("rewrites nested directory history without matching src-old", async () => {
    await ready(["src/a.txt", "src/nested/n.txt", "src-old/x.txt", "b.txt"]);
    await open("src/a.txt", 2, 3); await open("src/nested/n.txt", 12, 5); await open("src-old/x.txt", 20, 6); await open("b.txt", 30, 7);
    await rename("src", "lib");
    await go("返回上一位置", "src-old/x.txt", 20, 6); await go("返回上一位置", "lib/nested/n.txt", 12, 5); await go("返回上一位置", "lib/a.txt", 2, 3);
    await go("前进到下一位置", "lib/nested/n.txt", 12, 5); await go("前进到下一位置", "src-old/x.txt", 20, 6); retained();
  });
  it.each(["cancel", "failure"])("keeps the original path and cursor after rename %s", async mode => {
    await ready(); await open("a.txt", 2, 3); await open("b.txt", 15, 4); failRename = mode === "failure";
    await rename("a.txt", "c.txt", mode === "cancel");
    expect(transport).toHaveLength(mode === "cancel" ? 0 : 1);
    expect(useAppStore.getState().editorTabs.some(tab => tab.path === "c.txt")).toBe(false);
    await go("返回上一位置", "a.txt", 2, 3); await go("前进到下一位置", "b.txt", 15, 4); retained();
  });
  it("retains ordinary navigation and ignores another workspace's successful rename", async () => {
    await ready(); await open("a.txt", 2, 3); await open("b.txt", 15, 4);
    // Another workspace's success producer is real; only its filesystem
    // Response is synthetic. It must not rename the mounted workspace history.
    await act(async () => {
      await renameWorkspacePath("a.txt", "other.txt", "/other-workspace");
      useAppStore.getState().renameEditorPath("a.txt", "other.txt", "/other-workspace");
    });
    fileMap.set("a.txt", content("a.txt"));
    await go("返回上一位置", "a.txt", 2, 3); await go("前进到下一位置", "b.txt", 15, 4); retained();
  });
  it("uses Windows case and directory boundaries for actual history consumers", async () => {
    await ready(["SRC/A.txt", "src-old/x.txt", "b.txt"], "C:\\History-Fixture");
    await open("SRC/A.txt", 2, 3); await open("src-old/x.txt", 20, 6); await open("b.txt", 30, 7);
    // The lower-case directory spelling is a legal Windows rename producer.
    await act(async () => {
      await renameWorkspacePath("src", "lib", "c:/history-fixture");
      useAppStore.getState().renameEditorPath("src", "lib", "c:/history-fixture");
    });
    await go("返回上一位置", "src-old/x.txt", 20, 6); await go("返回上一位置", "lib/A.txt", 2, 3); retained();
  });
});
