/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { fileGlyphColor } from "../lib/file-icons";
import { nativeCodeFileIconDefinition } from "../lib/native-code-file-icons";
// Unit setup preloads the actual lazy editor; the Chromium companion checks its packaged loading.
import "./LiveMarkdownEditor";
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
// DOM surface. The Chromium companion verifies native breadcrumb geometry and activation with the unmodified Monaco wrapper.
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
const root = "/breadcrumb-icon-fixture";
const longPath = "src/very-long-component-directory/deep/widgets/App.tsx";
const source = "export const dirty = 1;\nexport const keep = 2;\n";
const baseState = () => ({ appMode: "code" as const, conversationId: "breadcrumb-icon-owner", workingDirectory: root,
  pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
  editorOpenRequests: [], activeEditorOpenRequestId: null, activeEditorPath: null, editorTabs: [], activeTabPath: null,
  editorExplorerOpen: false, fileTreeRevealRequests: [], fileTreeVersion: 0, fileChanges: [], workspaceSearchOpen: false,
  requestGitChanges: () => {}, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
  panelSlots: [{ id: "editor", kind: "editor" as const, label: "Editor", focused: true }], sideChats: {}, turnDiffs: {}, diffReview: null,
  draft: "KEEP_BREADCRUMB_COMPOSER", messages: [], conversationWorkbenchStates: {}, agentEditReviewKept: {} });
const nav = () => screen.getByRole("navigation", { name: "文件路径" });
const fileName = (path: string) => path.split("/").at(-1)!;
async function ready(path: string, width: number, dirty = false) {
  fixture.width = width;
  useAppStore.setState({ editorTabs: [{ id: "breadcrumb-original", path, content: source, original: dirty ? "original bytes" : source,
    loading: false, preview: false }], activeTabPath: path });
  render(<EditorPanel />);
  if (path.endsWith(".md")) await screen.findByRole("textbox", { name: "Markdown 实时编辑器" });
  else await waitFor(() => expect(screen.getByTestId("focus-model-surface").dataset.modelPath).toContain(path), { timeout: 6000 });
  return within(nav()).getByRole("button", { name: fileName(path), exact: true });
}
const preserve = () => {
  const state = useAppStore.getState();
  expect(state.draft).toBe("KEEP_BREADCRUMB_COMPOSER");
  expect(state.sideChats["breadcrumb-side"]?.draft).toBe("KEEP_BREADCRUMB_SIDE");
};
beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); localStorage.clear(); vi.clearAllMocks(); fixture.width = 900;
  fixture.list.mockImplementation(async (_workspace: string, directory = ".") => ({ name: directory, path: directory, is_dir: true,
    children: directory === longPath.slice(0, longPath.lastIndexOf("/")) ? [
      { name: "App.tsx", path: longPath, is_dir: false },
      { name: "Button.tsx", path: longPath.replace("App.tsx", "Button.tsx"), is_dir: false },
    ] : [] }));
  fixture.read.mockImplementation(async (path: string) => ({ path, content: "export const Button = 1;", content_hash: "button-source" }));
  useAppStore.setState(baseState());
  useAppStore.getState().ensureSideChat("breadcrumb-side", { workspaceRoot: root, parentConversationId: "breadcrumb-icon-owner", permissionMode: "confirm" });
  useAppStore.getState().setSideChatDraft("breadcrumb-side", "KEEP_BREADCRUMB_SIDE");
});
afterEach(async () => {
  cleanup(); const monaco = await import("monaco-editor/editor/editor.api.js");
  monaco.editor.getModels().forEach(model => model.dispose()); useAppStore.setState({ requestGitChanges: originalGit });
});

describe("actual EditorPanel terminal breadcrumb file icon", () => {
  it.each([900, 240].flatMap(width => ["src/components/App.tsx", "docs/readme.md", "misc/archive.unknownext"].map(path => ({ width, path }))))(
    "reuses the tab glyph for $path at declared $width width", async ({ width, path }) => {
      const terminal = await ready(path, width);
      await waitFor(() => expect(terminal.querySelector(".mc-file-icon")).toBeTruthy());
      const glyph = terminal.querySelector<HTMLElement>(".mc-code-file-icon")!;
      const tabGlyph = screen.getByRole("tab", { name: fileName(path), exact: true }).querySelector<HTMLElement>(".mc-code-file-icon")!;
      expect(glyph.getAttribute("data-code-icon")).toBe(tabGlyph.getAttribute("data-code-icon"));
      expect(glyph.getAttribute("data-code-icon")).toBe(nativeCodeFileIconDefinition(path, useAppStore.getState().resolvedTheme === "light").id);
      expect(glyph.style.width).toBe("16px"); expect(glyph.style.fontSize).toBe("19.5px");
      expect(glyph.getAttribute("aria-hidden")).toBe("true");
      expect(glyph.parentElement!.getAttribute("aria-hidden")).toBe("true");
      expect(glyph.parentElement!.style.color).toBe(fileGlyphColor(path));
      expect(glyph.parentElement!.style.color).toBe(tabGlyph.parentElement!.style.color);
      const buttons = within(nav()).getAllByRole("button");
      expect(buttons.map(button => button.textContent)).toEqual(path.split("/"));
      expect(buttons.slice(0, -1).every(button => !button.querySelector(".mc-file-icon"))).toBe(true);
      expect(nav().querySelectorAll(".mc-file-icon")).toHaveLength(1);
      expect(nav().querySelectorAll(".mc-editor-breadcrumb-separator")).toHaveLength(path.split("/").length - 1);
      expect(terminal.tabIndex).toBe(0); expect(buttons.slice(0, -1).every(button => button.tabIndex === -1)).toBe(true);
      expect(terminal.getAttribute("aria-haspopup")).toBe("tree"); expect(terminal.title).toBe(path);
      preserve();
    });
  it.each([900, 240])("keeps long-path navigation, icon click, picker Enter and Escape focus at declared %d width", async width => {
    const terminal = await ready(longPath, width, true);
    const buttons = within(nav()).getAllByRole("button");
    terminal.focus();
    fireEvent.keyDown(terminal, { key: "ArrowLeft" }); expect(document.activeElement).toBe(buttons.at(-2));
    fireEvent.keyDown(document.activeElement!, { key: "Home" }); expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0], { key: "ArrowLeft" }); expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0], { key: "ArrowRight" }); expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1], { key: "End" }); expect(document.activeElement).toBe(terminal);
    fireEvent.keyDown(terminal, { key: "ArrowRight" }); expect(document.activeElement).toBe(terminal);
    fireEvent.keyDown(terminal, { key: "Enter" });
    const current = await screen.findByRole("treeitem", { name: "App.tsx", exact: true });
    expect(terminal.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(current, { key: "Escape" }); expect(screen.queryByRole("tree")).toBeNull();
    expect(document.activeElement).toBe(terminal);
    const target = terminal.querySelector(".mc-file-icon") ?? terminal;
    fireEvent.pointerDown(target, { pointerType: "mouse", button: 0 }); fireEvent.click(target);
    const tree = await screen.findByRole("tree", { name: "文件路径" });
    fireEvent.keyDown(tree, { key: "End" });
    const sibling = screen.getByRole("treeitem", { name: "Button.tsx", exact: true });
    expect(document.activeElement).toBe(sibling); fireEvent.keyDown(sibling, { key: "Enter" });
    const next = longPath.replace("App.tsx", "Button.tsx");
    await waitFor(() => expect(useAppStore.getState().editorTabs.find(tab => tab.path === next)?.loading).toBe(false));
    expect(useAppStore.getState().activeTabPath).toBe(next); expect(screen.queryByRole("tree")).toBeNull();
    expect(fixture.list).toHaveBeenCalledWith(root, longPath.slice(0, longPath.lastIndexOf("/")), undefined);
    expect(useAppStore.getState().editorTabs.find(tab => tab.id === "breadcrumb-original")).toMatchObject({ content: source, original: "original bytes" });
    fireEvent.click(screen.getByRole("tab", { name: "App.tsx", exact: true }));
    await waitFor(() => expect(screen.getByTestId("focus-model-surface").dataset.modelPath).toContain(longPath));
    const monaco = await import("monaco-editor/editor/editor.api.js");
    expect(monaco.editor.getModels().find(model => model.uri.path.endsWith(longPath))?.getValue()).toBe(source);
    preserve();
  });
});
