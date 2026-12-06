/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { EditorView } from "@codemirror/view";
import { redoDepth, undoDepth } from "@codemirror/commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { DEFAULT_SHORTCUT_BINDINGS, findShortcutConflict } from "../lib/keyboard-shortcuts";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useDesktopEvents } from "../hooks/useDesktopEvents";
import "./LiveMarkdownEditor";
import { EditorPanel } from "./EditorPanel";

const fixture = vi.hoisted(() => ({ read: vi.fn(), list: vi.fn(), write: vi.fn(),
  platform: process.env.MINICODE_EDITOR_TEST_PLATFORM || "MacIntel" }));
vi.hoisted(() => {
  Object.defineProperty(navigator, "platform", { configurable: true, get: () => fixture.platform });
  document.queryCommandSupported = () => false;
  const rect = new DOMRect(0, 0, 900, 24);
  Range.prototype.getBoundingClientRect = () => rect;
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect,
    [Symbol.iterator]: function* () { yield rect; } }) as DOMRectList;
  HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 900 });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("CSS", { escape: (value: string) => value.replace(/[^\w-]/g, character => `\\${character}`) });
});
vi.mock("../protocol/workspace", async load => ({
  ...await load<typeof import("../protocol/workspace")>(), readWorkspaceFile: fixture.read,
  listWorkspaceTree: fixture.list, compareWriteWorkspaceFile: fixture.write,
}));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(), desktop: () => null, isDesktop: () => false,
  onEmbeddedBrowserEvent: () => () => {},
}));
// These cases mount the actual Markdown EditorView. A Monaco render is an
// unexpected fixture path; existing Monaco chain suites cover its own surface.
vi.mock("@monaco-editor/react", () => ({ loader: { config() {} }, default: () => {
  throw new Error("Unexpected Monaco render in the Markdown shortcut fixture");
} }));

const root = "/markdown-shortcuts-fixture";
const owner = "markdown-shortcuts-owner";
const source = "ALPHA\nBETA\nGAMMA";
const originalGit = useAppStore.getState().requestGitChanges;
const view = () => EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const key = (letter: string, modifiers: { shiftKey?: boolean; altKey?: boolean; isComposing?: boolean; keyCode?: number; ctrlKey?: boolean; metaKey?: boolean } = {}) =>
  fireEvent.keyDown(view().contentDOM, { key: letter, code: `Key${letter.toUpperCase()}`, keyCode: letter.toUpperCase().charCodeAt(0),
    metaKey: fixture.platform.startsWith("Mac"), ctrlKey: !fixture.platform.startsWith("Mac"), ...modifiers });
const sideSnapshot = () => {
  const state = useAppStore.getState();
  return structuredClone({ sideChats: state.sideChats, sideChatOpen: state.sideChatOpen,
    activeSideChatId: state.activeSideChatId, pending: state.sideChatPendingContext,
    rightPanelOpen: state.rightPanelOpen, rightStackTab: state.rightStackTab, draft: state.draft,
    attachments: state.attachments, richDraft: state.richDraft, messages: state.messages });
};
function Hooks() { useKeyboardShortcuts(); useDesktopEvents(); return null; }

// Native services are declared leaves. The production menu builder/state/
// execute functions run verbatim in a VM; no Save All menu entry is invented.
function nativeMenu() {
  const text = readFileSync(resolve(process.cwd(), "../desktop/main.js"), "utf8");
  const start = text.indexOf("const applicationMenuStates = new WeakMap();");
  const end = text.indexOf("// Startup failure window", start);
  if (start < 0 || end <= start) throw new Error("Native menu source boundaries missing");
  let menu: any[] = [];
  const events: string[] = [];
  const emit = (channel: string) => {
    events.push(channel);
    if (channel !== "minicode:menu:toggle-sidebar") throw new Error(`Unexpected native menu action: ${channel}`);
    // The original preload IPC mapping dispatches exactly this renderer event.
    window.dispatchEvent(new Event("toggle-sidebar"));
  };
  const nativeOwner = { isDestroyed: () => false, webContents: {
    id: 51, setIgnoreMenuShortcuts() {}, getZoomFactor: () => 1, setZoomFactor() {}, send: emit,
  } };
  const moduleValue = { exports: {} as any };
  const wrap = (items: any[]) => { for (const item of items) {
    item.enabled ??= true;
    if (item.submenu) wrap(item.submenu);
    const callback = item.click;
    if (callback) item.click = (event: unknown, focusedWindow: unknown) => callback(item, focusedWindow, event);
  } return items; };
  const find = (items: any[], id: string): any => { for (const item of items) {
    if (item.id === id) return item;
    const nested = item.submenu && find(item.submenu, id); if (nested) return nested;
  } };
  runInNewContext(text.slice(start, end) + "\nmodule.exports = {setApplicationMenuState, executeApplicationMenuAction};", {
    module: moduleValue, process: { platform: fixture.platform.startsWith("Mac") ? "darwin" : "win32" },
    dictationHotkeys: { suspend: async () => {} }, app: { getLocale: () => "en-US", getName: () => "MiniCode", getVersion: () => "0.2.0" },
    desktopPreferences: { getPreferences: () => ({ localeOverride: null }) },
    windowManager: { getFocusedMainWindow: () => nativeOwner, publishWindowState() {} },
    webContents: { getFocusedWebContents: () => nativeOwner.webContents }, sendWorkbenchMenuEvent: emit,
    embeddedBrowserManager: { canReloadVisiblePage: () => false, runMenuCommand: () => false },
    updater: { getStatus: () => ({ status: "idle", codeSigned: true }), isAvailable: () => false },
    Menu: { buildFromTemplate: wrap, setApplicationMenu: (value: any[]) => { menu = value; },
      getApplicationMenu: () => ({ getMenuItemById: (id: string) => find(menu, id) }) },
  });
  const setState = vi.fn(async state => { moduleValue.exports.setApplicationMenuState(nativeOwner, state); });
  const execute = vi.fn(async action => moduleValue.exports.executeApplicationMenuAction(nativeOwner, action));
  window.__MINICODE_RUNTIME__ = { desktop: { menu: { setState, execute },
    windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {} },
    onDeepLink: () => () => {}, hideNotifications: async () => 0,
  } } as never;
  return { setState, execute, events, menu: () => menu,
    sidebarAccelerators: () => menu.find(item => item.id === "minicode-menu-view")?.submenu
      .filter((item: any) => item.label === "Toggle Sidebar" && item.accelerator).map((item: any) => item.accelerator) };
}
async function ready(options: { native?: boolean; dirty?: boolean; readOnly?: boolean; pending?: boolean } = {}) {
  if (options.dirty) useAppStore.setState({ editorTabs: [
    { id: "shortcut-md", path: "sample.md", content: source + "\nEDIT", original: source, contentHash: "md-original", loading: false, preview: false },
    { id: "shortcut-txt", path: "second.txt", content: "SECOND EDIT", original: "SECOND", contentHash: "txt-original", loading: false, preview: false },
  ] });
  if (options.readOnly) useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(tab => ({ ...tab, readOnly: true })) }));
  if (options.pending) useAppStore.setState(state => ({ sideChats: { "other-side": state.sideChats["other-side"] }, activeSideChatId: null }));
  const menu = options.native ? nativeMenu() : null;
  render(<><button data-testid="outside">Outside</button><EditorPanel /><Hooks /></>);
  await screen.findByRole("textbox", { name: "Markdown 实时编辑器" });
  await settle();
  act(() => view().focus()); await settle();
  return menu;
}
async function selectBeta(empty = false) {
  act(() => { view().dispatch({ selection: { anchor: 6, head: empty ? 6 : 10 } }); view().focus(); });
  await settle();
  expect(view().state.sliceDoc(view().state.selection.main.from, view().state.selection.main.to)).toBe(empty ? "" : "BETA");
}
beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); localStorage.clear(); vi.clearAllMocks(); window.__MINICODE_RUNTIME__ = undefined;
  fixture.list.mockResolvedValue({ name: "fixture", path: ".", is_dir: true, children: [] });
  fixture.read.mockImplementation(async (path: string) => ({ path, content: path === "sample.md" ? source : "SECOND", content_hash: path === "sample.md" ? "md-original" : "txt-original" }));
  fixture.write.mockImplementation(async (path: string, hash: string, content: string, workspace: string) => {
    if (workspace !== root || !["sample.md", "second.txt"].includes(path)) throw new Error("Unexpected write owner/path");
    return { ok: true, file: { path, content, content_hash: hash + "-saved", size_bytes: content.length } };
  });
  useAppStore.setState({ appMode: "code", conversationId: owner, workingDirectory: root,
    pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
    editorOpenRequests: [], activeEditorOpenRequestId: null, activeEditorPath: null,
    editorTabs: [{ id: "shortcut-md", path: "sample.md", content: source, original: source, contentHash: "md-original", loading: false, preview: false }],
    activeTabPath: "sample.md", editorExplorerOpen: false, fileTreeRevealRequests: [], fileTreeVersion: 0, fileChanges: [], workspaceSearchOpen: false,
    requestGitChanges: () => {}, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "Editor", focused: true }], sideChats: {}, turnDiffs: {}, diffReview: null,
    draft: "KEEP_SHORTCUT_MAIN", richDraft: null, attachments: [], messages: [], conversationWorkbenchStates: {}, agentEditReviewKept: {},
    sideChatOpen: false, sideChatPendingContext: null, rightPanelOpen: false, rightPanelExpanded: false, rightStackTab: "tasks", rightStackTabLocked: false,
    settingsOpen: false, modelsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false, commandPaletteOpen: false,
    quickOpenVisible: false, shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false,
    isConnected: false, isStreaming: false, conversations: [], conversationHydration: {},
    leftSidebarWidth: 320, leftSidebarExpandedWidth: 320, shortcutKeymap: [], shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS },
    workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, aiEnabled: false, formatOnSave: false } });
  for (const [id, parent] of [["owned-side", owner], ["other-side", "other-owner"]]) {
    useAppStore.getState().ensureSideChat(id, { workspaceRoot: root, parentConversationId: parent, permissionMode: "confirm" });
    useAppStore.getState().setSideChatDraft(id, "KEEP_" + id);
  }
  useAppStore.setState(state => ({ sideChats: { ...state.sideChats,
    "owned-side": { ...state.sideChats["owned-side"], selectedContext: { text: "OLD_CONTEXT", source: "old.md", workspaceRoot: root } } }, activeSideChatId: "owned-side" }));
});
afterEach(() => { cleanup(); window.__MINICODE_RUNTIME__ = undefined; useAppStore.setState({ requestGitChanges: originalGit }); });

describe(`actual Markdown shortcut consumers on ${fixture.platform}`, () => {
  it.each([false, true])("saves both writable dirty files from Markdown with native menu=%s", async native => {
    const menu = await ready({ dirty: true, native });
    const sidebar = useAppStore.getState().leftSidebarWidth, side = sideSnapshot();
    const saveAll = vi.fn(); window.addEventListener("editor:save-all", saveAll);
    try {
      key("S", { shiftKey: true });
      await waitFor(() => expect(fixture.write).toHaveBeenCalledTimes(2));
      expect(saveAll).toHaveBeenCalledOnce();
      expect(fixture.write.mock.calls.map(call => call.slice(0, 4))).toEqual([
        ["sample.md", "md-original", source + "\nEDIT", root], ["second.txt", "txt-original", "SECOND EDIT", root],
      ]);
      expect(useAppStore.getState().editorTabs.every(tab => tab.content === tab.original)).toBe(true);
      expect(useAppStore.getState().leftSidebarWidth).toBe(sidebar); expect(sideSnapshot()).toEqual(side);
      if (menu) {
        expect(menu.setState).toHaveBeenLastCalledWith(expect.objectContaining({ editorFocused: true }));
        expect(menu.sidebarAccelerators()).not.toContain("CommandOrControl+Shift+S");
        expect(menu.execute).not.toHaveBeenCalled();
      }
    } finally { window.removeEventListener("editor:save-all", saveAll); }
  });
  it("saves only the active file for single save and preserves a guarded conflict", async () => {
    await ready({ dirty: true });
    fixture.write.mockResolvedValueOnce({ ok: false, conflict: true, message: "Changed on disk" });
    key("s"); await waitFor(() => expect(fixture.write).toHaveBeenCalledOnce());
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: source + "\nEDIT", original: source, externalChanged: true });
    expect(useAppStore.getState().editorTabs[1]).toMatchObject({ content: "SECOND EDIT", original: "SECOND" });
    expect(useAppStore.getState().leftSidebarWidth).toBe(320);
  });
  it("consumes the actual Save All menu entry without an editor key", async () => {
    await ready({ dirty: true }); fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^保存全部/ }));
    await waitFor(() => expect(fixture.write).toHaveBeenCalledTimes(2));
    expect(useAppStore.getState().editorTabs.every(tab => tab.content === tab.original)).toBe(true);
  });
  it("honors a unique custom Save All chord and an unbound default", async () => {
    await ready({ dirty: true, native: true });
    expect(findShortcutConflict(DEFAULT_SHORTCUT_BINDINGS, "saveAllFiles", "Mod+Alt+Shift+Y")).toBeNull();
    act(() => useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, saveAllFiles: ["Mod+Alt+Shift+Y"] } }));
    key("Y", { altKey: true, shiftKey: true }); await waitFor(() => expect(fixture.write).toHaveBeenCalledTimes(2));
    fixture.write.mockClear();
    act(() => useAppStore.setState({ shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS, saveAllFiles: [] } }));
    key("S", { shiftKey: true }); await settle(); expect(fixture.write).not.toHaveBeenCalled();
    expect(useAppStore.getState().leftSidebarWidth).toBe(0);
  });
  it("leaves noneditor and Markdown search focus to the original sidebar binding", async () => {
    const menu = (await ready({ dirty: true, native: true }))!;
    const outside = screen.getByTestId("outside"); act(() => outside.focus()); await settle();
    fireEvent.keyDown(outside, { key: "S", code: "KeyS", shiftKey: true, metaKey: fixture.platform.startsWith("Mac"), ctrlKey: !fixture.platform.startsWith("Mac") });
    await settle(); expect(useAppStore.getState().leftSidebarWidth).toBe(0); expect(fixture.write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^查找(?!并替换)/ }));
    const search = document.querySelector<HTMLInputElement>('.cm-search input[name="search"]')!;
    act(() => search.focus()); await settle();
    expect(menu.setState).toHaveBeenLastCalledWith(expect.objectContaining({ editorFocused: false }));
    expect(menu.sidebarAccelerators()).toContain("CommandOrControl+Shift+S");
  });
  it.each([false, true])("deletes the selected line and undoes it without replacing side context, pending=%s", async pending => {
    await ready({ pending }); await selectBeta(); const before = sideSnapshot();
    key("K", { shiftKey: true }); await settle();
    expect(view().state.sliceDoc()).toBe("ALPHA\nGAMMA"); expect(undoDepth(view().state)).toBe(1);
    expect(useAppStore.getState().editorTabs[0].content).toBe("ALPHA\nGAMMA"); expect(sideSnapshot()).toEqual(before);
    key("z"); await settle(); expect(view().state.sliceDoc()).toBe(source);
    expect(undoDepth(view().state)).toBe(0); expect(redoDepth(view().state)).toBe(1);
    expect(useAppStore.getState().editorTabs[0]).toMatchObject({ content: source, original: source }); expect(sideSnapshot()).toEqual(before);
    expect(fixture.write).not.toHaveBeenCalled();
  });
  it("keeps empty-selection deleteLine and undo", async () => {
    await ready(); await selectBeta(true); const before = sideSnapshot();
    key("K", { shiftKey: true }); await settle(); expect(view().state.sliceDoc()).toBe("ALPHA\nGAMMA");
    key("z"); await settle(); expect(view().state.sliceDoc()).toBe(source); expect(sideSnapshot()).toEqual(before);
  });
  it.each([false, true])("keeps bare Mod+K and the actual selection button, click=%s", async click => {
    await ready(); await selectBeta(); const other = structuredClone(useAppStore.getState().sideChats["other-side"]);
    if (click) fireEvent.click(screen.getByRole("button", { name: /^提问/ })); else key("k");
    await settle(); const state = useAppStore.getState();
    expect(state.sideChatOpen).toBe(true); expect(state.rightStackTab).toBe("sidechat");
    expect(state.sideChats["owned-side"].selectedContext).toEqual({ text: "BETA", source: "sample.md", workspaceRoot: root,
      range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 5 } });
    expect(state.sideChats["other-side"]).toEqual(other); expect(state.draft).toBe("KEEP_SHORTCUT_MAIN");
    expect(state.sideChats["owned-side"].draft).toBe("KEEP_owned-side"); expect(view().state.sliceDoc()).toBe(source);
  });
  it("does not ask for extra/wrong modifiers or composition and protects readonly deletion", async () => {
    await ready({ readOnly: true }); await selectBeta(); const before = sideSnapshot();
    for (const modifiers of [{ altKey: true }, { metaKey: true, ctrlKey: true }, { isComposing: true }, { keyCode: 229 }]) {
      key("k", modifiers); await settle(); expect(sideSnapshot()).toEqual(before); expect(view().state.sliceDoc()).toBe(source);
    }
    key("K", { shiftKey: true }); await settle(); expect(view().state.sliceDoc()).toBe(source);
    expect(undoDepth(view().state)).toBe(0); expect(sideSnapshot()).toEqual(before); expect(fixture.write).not.toHaveBeenCalled();
  });
});
