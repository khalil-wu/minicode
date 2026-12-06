/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { EditorPanel } from "../panels/EditorPanel";
import type { EditorOpenRequest } from "../stores/types";

const io = vi.hoisted(() => ({ list: vi.fn(), search: vi.fn(), read: vi.fn(), git: vi.fn(), send: vi.fn() }));
vi.hoisted(() => {
  document.queryCommandSupported = () => false;
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value.replace(/[^\w-]/g, character => `\\${character}`) } });
});
vi.mock("../protocol/workspace", async load => ({ ...await load<typeof import("../protocol/workspace")>(), listWorkspaceTree: io.list, searchWorkspaceFiles: io.search, readWorkspaceFile: io.read }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(), sendClientCommand: io.send }));
vi.mock("../panels/monacoTheme", () => ({ defineMiniCodeMonacoTheme() {}, miniCodeMonacoThemeName: () => "vs" }));
// JSDOM supplies no editor layout. Only the Monaco DOM wrapper is replaced;
// FileTree/menu/store/request consumption and file loading are real. The
// Chromium companion mounts the unmodified Monaco and Markdown editors.
vi.mock("@monaco-editor/react", () => ({ loader: { config() {} }, default: ({ value, path }: { value: string; path: string }) => <textarea aria-label="Declared Monaco DOM value surface" data-model-path={path} value={value} readOnly /> }));

const root = "/menu-editor-chain", owner = "menu-current-owner";
const originals = { requestGitChanges: useAppStore.getState().requestGitChanges };
const editable = ["guide.mdx", "module.mts", "module.cts", "module.cjs", "theme.less", "guide.md", "control.ts", "module.mjs", "control.css"];
const boundaries = ["folder", "photo.png", "vector.svg", "report.pdf", "office.docx", "archive.bin", "audio.wav", "unknown.dat"];
const names = [...editable, ...boundaries];
const content = (path: string) => /\.mdx?$/.test(path) ? `# Menu original ${path}\n\nRetained body ${path}.\n` : `// Menu original ${path}\nconst retained = "${path}";\n`;
const row = (path: string) => document.querySelector<HTMLElement>(`[role="treeitem"][data-tree-path="${path}"]`)!;
let delivered: EditorOpenRequest[], unsubscribe: () => void;
beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); vi.clearAllMocks(); localStorage.clear();
  io.list.mockResolvedValue({ name: "menu-editor-chain", path: ".", is_dir: true, children: names.map(path => ({ name: path, path, is_dir: path === "folder", ...(path === "folder" ? { children: [] } : {}) })) });
  io.search.mockResolvedValue(names.map(path => ({ name: path, path, kind: path === "folder" ? "folder" : "file" })));
  io.read.mockImplementation(async (path: string) => ({ path, content: content(path), session_id: "menu-session", conversation_id: owner }));
  useAppStore.setState({ appMode: "code", conversationId: owner, workingDirectory: root, isConnected: false,
    pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
    editorOpenRequests: [], activeEditorOpenRequestId: null, activeEditorPath: null, activeTabPath: null,
    editorTabs: [{ id: "kept-dirty-tab", path: "kept.txt", original: "ORIGINAL_DISK", content: "UNSAVED_BUFFER", loading: false, preview: false }],
    editorExplorerOpen: true, fileTreeRevealRequests: [], fileTreeVersion: 0, fileChanges: [], workspaceSearchOpen: false,
    requestGitChanges: io.git, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }], sideChats: {}, turnDiffs: {}, diffReview: null,
    draft: "KEEP_MENU_MAIN_DRAFT", messages: [], conversationWorkbenchStates: {}, agentEditReviewKept: {} });
  useAppStore.getState().ensureSideChat("kept-menu-side", { workspaceRoot: root, permissionMode: "confirm", parentConversationId: owner });
  useAppStore.getState().setSideChatDraft("kept-menu-side", "KEEP_MENU_SIDE_DRAFT");
  delivered = [];
  unsubscribe = useAppStore.subscribe((state, previous) => { if (state.editorOpenRequests !== previous.editorOpenRequests) for (const request of state.editorOpenRequests) if (!delivered.includes(request)) delivered.push(request); });
});
afterEach(() => { unsubscribe(); cleanup(); useAppStore.setState(originals); vi.restoreAllMocks(); });
async function ready(search: boolean) {
  render(<EditorPanel />); await waitFor(() => expect(row(editable[0])).toBeTruthy());
  if (search) {
    fireEvent.click(screen.getByRole("button", { name: "在树中查找文件" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索工作区文件" }), { target: { value: "owned-match" } });
    await waitFor(() => expect(io.search).toHaveBeenCalled());
    await waitFor(() => expect(row(editable[0]).title).toBe(editable[0]));
  }
}
const retained = () => {
  const state = useAppStore.getState();
  expect(state.conversationId).toBe(owner); expect(state.workingDirectory).toBe(root);
  expect(state.editorTabs.find(tab => tab.id === "kept-dirty-tab")).toMatchObject({ path: "kept.txt", original: "ORIGINAL_DISK", content: "UNSAVED_BUFFER" });
  expect(state.draft).toBe("KEEP_MENU_MAIN_DRAFT"); expect(state.sideChats["kept-menu-side"].draft).toBe("KEEP_MENU_SIDE_DRAFT");
  expect(state.messages).toEqual([]); expect(io.send).not.toHaveBeenCalled();
};

describe("real file tree menu → exact open request → actual EditorPanel tab/body", () => {
  for (const search of [false, true]) {
    it.each(editable)(`opens %s from the ${search ? "search result" : "ordinary tree"} with retained original owner and buffers`, async path => {
      await ready(search); fireEvent.contextMenu(row(path), { clientX: 100, clientY: 100 });
      fireEvent.click(screen.getByRole("menuitem", { name: "在编辑器中打开", exact: true }));
      await waitFor(() => expect(useAppStore.getState().editorTabs.find(tab => tab.path === path)).toMatchObject({ content: content(path), original: content(path), loading: false }));
      expect(delivered.at(-1)).toMatchObject({ path, exact: true });
      expect(useAppStore.getState().activeTabPath).toBe(path);
      expect(useAppStore.getState().editorOpenRequests).toEqual([]);
      expect(io.read).toHaveBeenCalledWith(path, root, undefined, undefined);
      expect(useAppStore.getState().editorTabs.find(tab => tab.path === path)?.workspaceOwner).toMatchObject({ session_id: "menu-session", conversation_id: owner });
      if (/\.mdx?$/.test(path)) await waitFor(() => expect(document.querySelector(".live-markdown-editor")?.textContent).toContain(`Menu original ${path}`), { timeout: 6000 });
      else expect((await screen.findByRole("textbox", { name: "Declared Monaco DOM value surface" }, { timeout: 6000 }) as HTMLTextAreaElement).value).toBe(content(path));
      expect(screen.queryByRole("menu")).toBeNull(); retained();
    });
    it(`preserves folder/image/PDF/Office/binary boundaries from the ${search ? "search result" : "ordinary tree"}`, async () => {
      await ready(search);
      for (const path of boundaries) {
        fireEvent.contextMenu(row(path), { clientX: 100, clientY: 100 });
        expect(screen.queryByRole("menuitem", { name: "在编辑器中打开", exact: true })).toBeNull();
        if (["photo.png", "vector.svg", "report.pdf"].includes(path)) expect(screen.getByRole("menuitem", { name: "在预览面板中打开", exact: true })).toBeTruthy();
        else expect(screen.queryByRole("menuitem", { name: "在预览面板中打开", exact: true })).toBeNull();
        if (path === "folder") expect(screen.getByRole("menuitem", { name: "新建文件…", exact: true })).toBeTruthy();
        fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
      expect(delivered).toEqual([]); expect(io.read).not.toHaveBeenCalled(); retained();
    });
  }
});

describe("toolbar dismissal preserves the clicked input's focus", () => {
  it.each([false, true])("types into the actual file search after a click with toolbar menu open=%s", async open => {
    await ready(false);
    fireEvent.click(screen.getByRole("button", { name: "在树中查找文件" }));
    const input = screen.getByRole("textbox", { name: "搜索工作区文件" });
    if (open) {
      fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0]));
    }
    fireEvent.pointerDown(input, { button: 0 }); fireEvent.mouseDown(input, { button: 0 });
    // JSDOM does not perform native mousedown focus. Chromium performs this
    // default action itself; here it supplies the state before bubbling click.
    input.focus();
    fireEvent.pointerUp(input, { button: 0 }); fireEvent.mouseUp(input, { button: 0 }); fireEvent.click(input);
    expect(screen.queryByRole("menu")).toBeNull(); expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "TOOLBAR_FOCUS_SENTINEL" } });
    await waitFor(() => expect(io.search).toHaveBeenCalledWith(root, "TOOLBAR_FOCUS_SENTINEL", 60, "all"));
    expect((input as HTMLInputElement).value).toBe("TOOLBAR_FOCUS_SENTINEL"); retained();
  });

  it("retains the original menu arrows, Home/End and Escape return to the toolbar trigger", async () => {
    await ready(false);
    const trigger = screen.getByRole("button", { name: "更多文件操作" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)'));
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    fireEvent.keyDown(menu, { key: "End" }); expect(document.activeElement).toBe(items.at(-1));
    fireEvent.keyDown(menu, { key: "Home" }); expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" }); expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "ArrowUp" }); expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull(); expect(document.activeElement).toBe(trigger); retained();
  });

  it("respects another clicked focusable control without changing owner or existing drafts", async () => {
    await ready(false);
    const external = document.createElement("button"); external.textContent = "Declared external focus control"; document.body.append(external);
    try {
      fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
      await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0]));
      act(() => { external.focus(); });
      fireEvent.click(external);
      expect(screen.queryByRole("menu")).toBeNull(); expect(document.activeElement).toBe(external); retained();
    } finally { external.remove(); }
  });

  it("VSSTYLE-EDITOR-LOCAL-MENU-STATUS: applies editor-local menu surface class to both toolbar More dropdown and root-section WorkspaceContextMenu without affecting non-editor CSS exclusions", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    await ready(false);

    // 1. Toolbar More dropdown portals to document.body and carries mc-dropdown-menu + mc-editor-menu-surface
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    const toolbarMenu = document.getElementById("file-tree-actions-menu");
    expect(toolbarMenu).toBeTruthy();
    expect(toolbarMenu?.parentElement).toBe(document.body);
    expect(toolbarMenu?.classList.contains("mc-dropdown-menu")).toBe(true);
    expect(toolbarMenu?.classList.contains("mc-editor-menu-surface")).toBe(true);
    fireEvent.keyDown(toolbarMenu!, { key: "Escape" });

    // 2. Root-section header right-click opens WorkspaceContextMenu with mc-editor-menu-surface
    const rootHeader = document.querySelector<HTMLButtonElement>(".file-tree-section-header")!;
    fireEvent.contextMenu(rootHeader, { clientX: 80, clientY: 60 });
    const rootMenu = screen.getByRole("menu");
    expect(rootMenu.classList.contains("context-menu-surface")).toBe(true);
    expect(rootMenu.classList.contains("mc-editor-menu-surface")).toBe(true);
    fireEvent.keyDown(rootMenu, { key: "Escape" });

    // 3. CSS contract excludes .mc-editor-menu-surface from ui-polish !important rules and defines 8px/6px/24px in EditorChrome.css
    const uiPolish = readFileSync(resolve(process.cwd(), "src.v2/styles/ui-polish.css"), "utf8");
    const editorChrome = readFileSync(resolve(process.cwd(), "src.v2/panels/EditorChrome.css"), "utf8");
    expect(uiPolish).toContain(".mc-dropdown-menu:not(.composer-add-menu, .composer-menu-list, .composer-picker-menu, .composer-project-menu, .mc-editor-menu-surface)");
    expect(editorChrome).toMatch(/\.mc-dropdown-menu\.mc-editor-menu-surface\s*\{[^}]*border-radius:\s*8px;/s);
    expect(editorChrome).toMatch(/\.mc-dropdown-menu\.mc-editor-menu-surface :where\(button, \[role\^="menuitem"\]\)\s*\{[^}]*height:\s*24px;[^}]*border-radius:\s*6px;/s);
  });
});
