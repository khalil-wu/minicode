/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { EditorPanel } from "./EditorPanel";

const fixture = vi.hoisted(() => ({ read: vi.fn(), list: vi.fn(), width: 900,
  platform: process.env.MINICODE_EDITOR_TEST_PLATFORM || "MacIntel", observers: new Set<() => void>() }));
vi.hoisted(() => {
  Object.defineProperty(navigator, "platform", { configurable: true, get: () => fixture.platform });
  document.queryCommandSupported = () => false;
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value.replace(/[^\w-]/g, character => `\\${character}`) } });
  const rect = new DOMRect(0, 0, 900, 24);
  Range.prototype.getBoundingClientRect = () => rect;
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect, [Symbol.iterator]: function* () { yield rect; } }) as DOMRectList;
  HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get() {
    return this.matches(".mc-editor-toolbar, .mc-editor-tabbar") ? fixture.width : 900;
  } });
  vi.stubGlobal("ResizeObserver", class {
    callback: () => void;
    constructor(callback: () => void) { this.callback = callback; }
    observe() { fixture.observers.add(this.callback); }
    disconnect() { fixture.observers.delete(this.callback); }
    unobserve() {}
  });
});
vi.mock("./monaco-theme", () => ({ defineMiniCodeMonacoTheme() {}, miniCodeMonacoThemeName: () => "vs" }));
vi.mock("../protocol/workspace", async load => ({
  ...await load<typeof import("../protocol/workspace")>(), readWorkspaceFile: fixture.read, listWorkspaceTree: fixture.list,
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
        getAction: (id: string) => id === "editor.action.gotoLine" ? { run() {} } : null,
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
const paths = ["a.txt", "b.txt", "c.txt", "readme.md", "second.md"];
const markdownSource = "needle first\n\nneedle second\n\nneedle third\n\nlast line";
const tab = (name: string) => screen.getByRole("tab", { name, exact: true });
const nativeMarkdown = () => EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
const body = () => screen.getByRole("textbox", { name: "Markdown 实时编辑器" });
const gotoInput = () => document.querySelector<HTMLInputElement>(".cm-goto-line input[name=line]");
const status = () => document.querySelector<HTMLButtonElement>("button.mc-editor-status-cursor")!;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const expectedGoto = () => formatShortcutForDisplay("Mod+Alt+G");
const preserved = () => {
  const state = useAppStore.getState();
  expect(state.draft).toBe("KEEP_CONTROLS_COMPOSER");
  expect(state.sideChats["controls-side"]?.draft).toBe("KEEP_CONTROLS_SIDE");
  expect(state.editorTabs.every(tab => tab.content === tab.original)).toBe(true);
};
const key = (target: HTMLElement, letter: string, altKey = false) => fireEvent.keyDown(target, {
  key: letter, code: `Key${letter.toUpperCase()}`, altKey,
  metaKey: fixture.platform.startsWith("Mac"), ctrlKey: !fixture.platform.startsWith("Mac"),
});
const tabKey = (target: HTMLElement, key: string, ctrlKey = false) => {
  const before = useAppStore.getState().activeTabPath;
  fireEvent.keyDown(target, { key, ctrlKey });
  expect(useAppStore.getState().activeTabPath).toBe(before);
  const released = new KeyboardEvent("keyup", { key, ctrlKey, bubbles: true, cancelable: true });
  fireEvent(target, released);
  return released;
};
async function open(path: string) {
  act(() => useAppStore.getState().openEditorFile(path, undefined, { exact: true }));
  await waitFor(() => expect(useAppStore.getState().editorTabs.find(tab => tab.path === path)?.loading).toBe(false));
  if (path.endsWith(".md")) await screen.findByRole("textbox", { name: "Markdown 实时编辑器" });
  else await waitFor(() => expect(screen.getByTestId("focus-model-surface").dataset.modelPath).toMatch(new RegExp(`${path.replace(".", "\\.")}$`)), { timeout: 6000 });
  await settle();
}
async function ready(mode: "code" | "chat" = "code") {
  useAppStore.setState({ appMode: mode }); render(<EditorPanel />);
  await waitFor(() => expect(document.querySelector('[role="treeitem"][data-tree-path="a.txt"]')).toBeTruthy());
}
async function gotoFromKeys(line = "5:2") {
  body().focus(); key(body(), "g", true);
  await waitFor(() => expect(gotoInput()).toBeTruthy());
  fireEvent.change(gotoInput()!, { target: { value: line } });
  fireEvent.submit(gotoInput()!.closest("form")!); await settle();
  expect(gotoInput()).toBeNull();
}
beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); localStorage.clear(); vi.clearAllMocks(); fixture.width = 900;
  fixture.list.mockResolvedValue({ name: "controls-fixture", path: ".", is_dir: true,
    children: paths.map(path => ({ name: path, path, is_dir: false })) });
  fixture.read.mockImplementation(async (path: string) => ({ path, content: path.endsWith(".md") ? markdownSource : `${path} first\nsecond\nthird` }));
  useAppStore.setState({ appMode: "code", conversationId: "controls-owner", workingDirectory: "/controls-fixture",
    pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
    editorOpenRequests: [], activeEditorOpenRequestId: null, activeEditorPath: null, editorTabs: [], activeTabPath: null,
    editorExplorerOpen: true, fileTreeRevealRequests: [], fileTreeVersion: 0, fileChanges: [], workspaceSearchOpen: false,
    requestGitChanges: () => {}, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }], sideChats: {}, turnDiffs: {}, diffReview: null,
    draft: "KEEP_CONTROLS_COMPOSER", messages: [], conversationWorkbenchStates: {}, agentEditReviewKept: {} });
  useAppStore.getState().ensureSideChat("controls-side", { workspaceRoot: "/controls-fixture", parentConversationId: "controls-owner", permissionMode: "confirm" });
  useAppStore.getState().setSideChatDraft("controls-side", "KEEP_CONTROLS_SIDE");
});
afterEach(async () => {
  cleanup(); const monaco = await import("monaco-editor/editor/editor.api.js");
  monaco.editor.getModels().forEach(model => model.dispose()); useAppStore.setState({ requestGitChanges: originalGit });
});

describe(`real EditorPanel controls on ${fixture.platform}`, () => {
  it.each([["c.txt", "ArrowRight"], ["a.txt", "ArrowLeft"]])("keeps %s at the %s boundary", async (name, direction) => {
    await ready(); for (const path of paths.slice(0, 3)) await open(path);
    tab("c.txt").focus(); tabKey(tab("c.txt"), name === "a.txt" ? "Home" : "End"); await settle();
    const before = useAppStore.getState().editorTabs.map(tab => ({ id: tab.id, path: tab.path, preview: tab.preview }));
    const boundary = tabKey(tab(name), direction); await settle();
    expect(boundary.defaultPrevented).toBe(false);
    expect(useAppStore.getState().activeTabPath).toBe(name); expect(tab(name).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab(name));
    expect(screen.getByTestId("focus-model-surface").dataset.modelPath).toMatch(new RegExp(`${name.replace(".", "\\.")}$`));
    expect(useAppStore.getState().editorTabs.map(tab => ({ id: tab.id, path: tab.path, preview: tab.preview }))).toEqual(before); preserved();
  });
  it("retains middle arrows, Home/End, ignored modifiers and explicit mouse activation", async () => {
    await ready(); for (const path of paths.slice(0, 3)) await open(path); tab("c.txt").focus();
    for (const [direction, name] of [["ArrowLeft", "b.txt"], ["ArrowUp", "a.txt"], ["ArrowRight", "b.txt"], ["ArrowDown", "c.txt"], ["Home", "a.txt"], ["End", "c.txt"]]) {
      expect(tabKey(document.activeElement as HTMLElement, direction).defaultPrevented).toBe(true); await settle();
      expect(document.activeElement).toBe(tab(name)); expect(useAppStore.getState().activeTabPath).toBe(name);
    }
    expect(tabKey(tab("c.txt"), "ArrowLeft", true).defaultPrevented).toBe(false); await settle();
    expect(useAppStore.getState().activeTabPath).toBe("c.txt");
    tab("b.txt").focus(); fireEvent.click(tab("b.txt")); await settle(); expect(document.activeElement).toBe(screen.getByTestId("focus-model-surface")); preserved();
  });
  it("reads the mounted CodeMirror keymap for wide goto and status hints and consumes the shown key", async () => {
    await ready("chat"); await open("readme.md");
    act(() => useAppStore.setState({ appMode: "chat" })); await settle();
    expect(screen.getByRole("button", { name: "跳转到行", exact: true }).title).toBe(`跳转到行 · ${expectedGoto()}`);
    expect(status().title).toContain(`跳转到行/列 · ${expectedGoto()}`);
    await gotoFromKeys();
    expect(nativeMarkdown().state.doc.lineAt(nativeMarkdown().state.selection.main.head).number).toBe(5);
    expect(nativeMarkdown().state.selection.main.head - nativeMarkdown().state.doc.line(5).from).toBe(2);
    fireEvent.click(status()); await waitFor(() => expect(gotoInput()).toBeTruthy()); preserved();
  });
  it("shows the same actual goto and replace bindings in compact overflow", async () => {
    fixture.width = 220; await ready("chat"); await open("readme.md");
    expect(screen.queryByRole("button", { name: "跳转到行", exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    expect(screen.getByRole("menuitem", { name: /^跳转到行/ }).textContent).toBe(`跳转到行${expectedGoto()}`);
    const expectedReplace = formatShortcutForDisplay(fixture.platform.startsWith("Mac") ? "Mod+Alt+F" : "Mod+H");
    expect(screen.getByRole("menuitem", { name: /查找并替换/ }).textContent?.trim()).toBe(`查找并替换${expectedReplace}`);
    fireEvent.click(screen.getByRole("menuitem", { name: /查找并替换/ })); await settle();
    const replace = document.querySelector<HTMLInputElement>('.cm-search input[name="replace"]')!;
    expect(replace).toBeTruthy(); expect(replace.closest<HTMLElement>(".live-md-replace-part")?.hidden).toBe(false);
    expect(document.querySelector('.cm-search')?.contains(document.activeElement)).toBe(true); preserved();
  });
  it("keeps Mod+G as real find-next without modifying the Markdown document", async () => {
    await ready("chat"); await open("readme.md");
    act(() => useAppStore.setState({ appMode: "chat" })); await settle();
    fireEvent.click(screen.getByRole("button", { name: "查找", exact: true }));
    const search = document.querySelector<HTMLInputElement>('.cm-search input[name="search"]')!;
    fireEvent.change(search, { target: { value: "needle" } });
    for (const line of [1, 3, 5]) {
      body().focus(); key(body(), "g"); await settle();
      expect(nativeMarkdown().state.doc.lineAt(nativeMarkdown().state.selection.main.from).number).toBe(line);
      expect(nativeMarkdown().state.sliceDoc(nativeMarkdown().state.selection.main.from, nativeMarkdown().state.selection.main.to)).toBe("needle");
      expect(gotoInput()).toBeNull();
    }
    expect(nativeMarkdown().state.sliceDoc()).toBe(markdownSource); preserved();
  });
  it("keeps per-surface hints across Markdown → code → a different Markdown view → restored Markdown", async () => {
    await ready("chat"); await open("readme.md"); const firstId = useAppStore.getState().editorTabs.find(tab => tab.path === "readme.md")!.id;
    expect(status().title).toContain(expectedGoto()); await open("a.txt");
    expect(status().title).toContain(formatShortcutForDisplay("Ctrl+G")); expect(status().title).not.toContain(expectedGoto());
    await open("second.md"); expect(status().title).toContain(expectedGoto());
    expect(useAppStore.getState().editorTabs.find(tab => tab.path === "second.md")!.id).not.toBe(firstId);
    fireEvent.click(tab("readme.md")); await settle(); expect(status().title).toContain(expectedGoto());
    await gotoFromKeys("3"); expect(nativeMarkdown().state.doc.lineAt(nativeMarkdown().state.selection.main.head).number).toBe(3); preserved();
  });
  it("cleans up the old Markdown view on workspace change and mounts hints for the new owner", async () => {
    await ready("chat"); await open("readme.md"); const oldView = nativeMarkdown(); const oldId = useAppStore.getState().editorTabs[0].id;
    act(() => useAppStore.setState({ workingDirectory: "/other-controls", conversationId: "other-owner", editorTabs: [], activeTabPath: null }));
    await settle(); expect(oldView.dom.isConnected).toBe(false); expect(document.querySelector("button.mc-editor-status-cursor")).toBeNull();
    await open("a.txt"); expect(status().title).toContain(formatShortcutForDisplay("Ctrl+G")); expect(status().title).not.toContain(expectedGoto());
    await open("readme.md"); expect(useAppStore.getState().editorTabs.find(tab => tab.path === "readme.md")!.id).not.toBe(oldId);
    expect(status().title).toContain(expectedGoto()); await gotoFromKeys("5");
    expect(nativeMarkdown().state.doc.lineAt(nativeMarkdown().state.selection.main.head).number).toBe(5);
  });
});
