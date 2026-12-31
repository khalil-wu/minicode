/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { WorkspaceFileOwner } from "../stores/types";
import { LanguageProvider } from "../i18n";
import { findLocaleCatalog } from "../i18n/locale";
import { loadLocaleMessages } from "../i18n/locale-loader";

const io = vi.hoisted(() => ({
  pick: vi.fn<() => Promise<string | null>>(),
  tree: vi.fn(async (owner: WorkspaceFileOwner) => ({
    workspace_root: owner.browserRoot, requested_path: ".",
    entries: [{ name: "compare.ts", path: "compare.ts", is_dir: false, size_bytes: 20, modified_at: "", has_children: false }],
  })),
  preview: vi.fn(async (owner: WorkspaceFileOwner, path: string) => ({
    path, file_name: path, kind: "text", media_type: "text/plain", content: `from ${owner.browserRoot}/${path}`, truncated: false,
  })),
}));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), pickWorkspaceDirectory: io.pick }));
vi.mock("../protocol/file-workspace", async load => ({
  ...await load<typeof import("../protocol/file-workspace")>(),
  readFileWorkspaceTree: io.tree,
  readFileWorkspacePreview: io.preview,
  readFileWorkspaceBranches: async () => ({ is_git_repo: false, branches: [], commits: [] }),
}));
vi.mock("../lib/monaco-colorize", () => ({ guessLanguageFromPath: () => "plaintext", useColorizedLines: () => null }));

import { clearFileBrowserTreeViewCache, useFileBrowserShell } from "../panels/file-browser-state";
import { useAppStore } from "../stores";
import { SidebarRight } from "./SidebarRight";

const localeDirectory = path.resolve(__dirname, "../../public/locales");
beforeAll(async () => {
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    const file = String(url).split("/").at(-1)!;
    const bytes = fs.readFileSync(path.join(localeDirectory, file));
    return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  });
  const chinese = findLocaleCatalog("zh-CN");
  if (chinese) await loadLocaleMessages(chinese);
});
afterAll(() => vi.unstubAllGlobals());

const ownerA = { scopeId: "conversation:A", conversationId: "A", executionCwd: "/workspace/A", browserRoot: "/workspace/A" };
const roots = { "conversation:A": "/remembered", "conversation:B": "/other" };
const active = (id: string) => ({ conversationId: id, workingDirectory: `/workspace/${id}`, draft: `unsent ${id}` });
const state = useAppStore.getState;

beforeEach(() => {
  vi.clearAllMocks();
  io.pick.mockReset();
  localStorage.removeItem("app-shell-file-tree-open");
  localStorage.removeItem("minicode:right-panel-tabs:v1");
  clearFileBrowserTreeViewCache();
  useFileBrowserShell.setState({ treeVisible: false, animateTree: false });
  useAppStore.setState({
    ...active("A"), appMode: "code", isConnected: true, pendingConversationSwitchId: null,
    conversations: ["A", "B"].map(id => ({ id, title: id, updatedAt: "", executionCwd: `/workspace/${id}` })),
    rightStackTab: "tasks", rightStackTabLocked: false, rightSidebarWidth: 430, rightPanelOpen: true, rightPanelExpanded: false, quickOpenVisible: false,
    fileBrowserRoots: { ...roots }, workspaceFileTabs: [], pendingWorkspaceFileTabId: null, fileTreeRevealRequests: [],
    panelSlots: [{ id: "chat", kind: "chat", focused: false, size: 1 }, { id: "editor", kind: "editor", focused: true, size: 1 }],
    editorTabs: [], editorExplorerOpen: false,
  });
});
afterEach(cleanup);

async function openNewTab(locale: "zh-CN" | "en-US" = "zh-CN") {
  const entry = findLocaleCatalog(locale);
  if (entry) await loadLocaleMessages(entry);
  render(<LanguageProvider locale={locale} catalogEntry={entry}><SidebarRight /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: locale === "en-US" ? "New tab" : "新标签页" }));
  return screen.findByRole("button", { name: locale === "en-US" ? "More tools and shortcut options" : "更多工具和快捷方式选项" });
}

async function browseDirectory(locale: "zh-CN" | "en-US" = "zh-CN") {
  fireEvent.click(await openNewTab(locale));
  const menu = screen.getByRole("menu", { name: "更多工具和快捷方式选项" });
  fireEvent.click(within(menu).getByRole("button", { name: "浏览另一目录…" }));
  expect(io.pick).toHaveBeenCalledOnce();
}

async function expectPreview(owner: WorkspaceFileOwner, path: string) {
  // SidebarRight lazy-loads the real viewer. Flush that import and Suspense
  // before timing the preview read and shadow-root render.
  await act(async () => { await vi.dynamicImportSettled(); });
  await waitFor(() => {
    const scope = document.querySelector(".mc-file-viewer-render-scope")?.shadowRoot;
    expect(scope?.querySelector(".mc-file-viewer-code")?.textContent).toContain(`from ${owner.browserRoot}/${path}`);
  });
  expect(io.preview).toHaveBeenCalledWith(owner, path, expect.any(AbortSignal));
}

// Direct contracts from the old WorkbenchShell.code-chat suite. The source
// CodeWorkspaceFrame owns a different Explorer and doesn't mount SidebarRight.
describe("SidebarRight Code Files component", () => {
  it("uses the loaded Chinese dynamic aria-label and the unprefixed Files exception", async () => {
    await openNewTab("zh-CN");
    expect(screen.getByRole("tab", { name: "打开 新标签页" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "文件" }));
    await screen.findByText("compare.ts");
    expect(screen.getByRole("tab", { name: "文件" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "打开 文件" })).toBeNull();
  });

  it("uses the default English dynamic aria-label and the unprefixed Files exception", async () => {
    await openNewTab("en-US");
    expect(screen.getByRole("tab", { name: "Open New tab" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    await screen.findByText("compare.ts");
    expect(screen.getByRole("tab", { name: "Files" })).toBeTruthy();
  });

  it.each(["A", "B"])("routes the Files tile to the existing %s Explorer without reading a second tree", async id => {
    const root = `/workspace/${id}`;
    useAppStore.setState({ ...active(id), fileBrowserRoots: { [`conversation:${id}`]: root } });
    await openNewTab();
    fireEvent.click(screen.getByRole("button", { name: "文件" }));
    await waitFor(() => expect(state().rightPanelOpen).toBe(false));
    expect(state()).toMatchObject({ ...active(id), rightStackTab: "files", editorExplorerOpen: true,
      fileTreeRevealRequests: [{ path: root, kind: "folder", workspaceRoot: root }], rightSidebarWidth: 430 });
    expect(io.tree).not.toHaveBeenCalled();
    expect(io.pick).not.toHaveBeenCalled();
  });

  it.each(["/workspace/A", "file:///workspace/A", "file:///C:/work/A"])("restores %s without replacing the dirty editor or reading a duplicate tree", async browserRoot => {
    const executionCwd = browserRoot.includes("C:") ? "C:/Work/A" : ownerA.executionCwd;
    const dirty = { id: "dirty", path: "shared.ts", content: "unsaved", original: "disk", loading: false };
    useAppStore.setState({ workingDirectory: executionCwd, conversations: [{ id: "A", title: "A", updatedAt: "", executionCwd }],
      editorTabs: [dirty], rightStackTab: "files", fileBrowserRoots: { "conversation:A": browserRoot } });
    render(<SidebarRight />);
    await act(async () => {});
    expect(state()).toMatchObject({ conversationId: "A", workingDirectory: executionCwd, draft: "unsent A", editorTabs: [dirty],
      fileBrowserRoots: { "conversation:A": browserRoot }, rightPanelOpen: false, editorExplorerOpen: true,
      fileTreeRevealRequests: [{ path: executionCwd, workspaceRoot: executionCwd, kind: "folder" }] });
    expect(io.tree).not.toHaveBeenCalled();
  });

  it("returns from expanded Files to chat without discarding the selected tab or remembered root", async () => {
    await openNewTab();
    fireEvent.click(screen.getByRole("button", { name: "文件" }));
    await screen.findByText("compare.ts");
    expect(io.tree).toHaveBeenCalledExactlyOnceWith({ ...ownerA, browserRoot: "/remembered" }, ".", expect.any(AbortSignal));
    fireEvent.click(screen.getByRole("button", { name: "进入完整视图" }));
    expect(state().rightPanelExpanded).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "返回主聊天" }));
    expect(state()).toMatchObject({ ...active("A"), rightPanelExpanded: false, rightPanelOpen: false, rightStackTab: "files",
      rightSidebarWidth: 430, fileBrowserRoots: roots, quickOpenVisible: false });
    expect(state().panelSlots.find(slot => slot.focused)?.kind).toBe("chat");
    expect(io.pick).not.toHaveBeenCalled();
  });

  it.each(["/comparison", "/workspace/a"])("keeps %s separate from cwd through the picker, preview and return to Files", async browserRoot => {
    io.pick.mockResolvedValueOnce(browserRoot);
    await browseDirectory();
    const file = await screen.findByText("compare.ts");
    const owner = { ...ownerA, browserRoot };
    expect(io.tree).toHaveBeenCalledExactlyOnceWith(owner, ".", expect.any(AbortSignal));
    expect(screen.getByRole("button", { name: "选择文件树根目录" }).title).toBe(browserRoot);
    expect(screen.queryByRole("tab", { name: "打开新标签页" })).toBeNull();
    expect(state().rightStackTab).toBe("files");
    fireEvent.click(file);
    await expectPreview(owner, "compare.ts");
    const [tab] = state().workspaceFileTabs;
    expect(state()).toMatchObject({ rightStackTab: `file:${tab.id}`, workspaceFileTabs: [
      { owner, path: "compare.ts", workspaceRoot: browserRoot, open: true, pane: "right" },
    ] });
    fireEvent.click(screen.getByRole("tab", { name: "文件" }));
    expect(await within(document.querySelector<HTMLElement>(".mc-files-panel")!).findByText("compare.ts")).toBeTruthy();
    expect(state()).toMatchObject({ ...active("A"), rightPanelOpen: true, rightStackTab: "files", quickOpenVisible: false,
      fileBrowserRoots: { ...roots, "conversation:A": browserRoot }, fileTreeRevealRequests: [], workspaceFileTabs: [{ id: tab.id, owner }] });
    expect(state().conversations[0].executionCwd).toBe(owner.executionCwd);
  });

  it.each(["cancel", "switch", "pending switch", "cwd change"])("keeps New Tab and reads no files when a pending picker ends with %s", async outcome => {
    let finish!: (path: string | null) => void;
    io.pick.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await browseDirectory();
    const id = outcome === "switch" ? "B" : "A";
    if (outcome === "switch") act(() => useAppStore.setState(active("B")));
    if (outcome === "pending switch") act(() => useAppStore.setState({ pendingConversationSwitchId: "B" }));
    if (outcome === "cwd change") act(() => useAppStore.setState({
      conversations: [{ id: "A", title: "A", updatedAt: "", executionCwd: "/moved" }],
    }));
    await act(async () => finish(outcome === "cancel" ? null : "/stale-A"));
    expect(screen.getByRole("tab", { name: "打开 新标签页" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("tab", { name: "文件" })).toBeNull();
    expect(state()).toMatchObject({ ...active(id), rightStackTab: "newtab", rightPanelOpen: true,
      workspaceFileTabs: [], fileTreeRevealRequests: [], quickOpenVisible: false });
    expect(state().fileBrowserRoots).toEqual(roots);
    expect(io.tree).not.toHaveBeenCalled();
    expect(io.preview).not.toHaveBeenCalled();
  });

  it("restores a pinned same-root file in the real viewer without replacing its tab with Files", async () => {
    useAppStore.setState({ fileBrowserRoots: {} });
    const id = state().openWorkspaceFileTab(ownerA, "shared.ts", "Saved shared.ts");
    state().pinWorkspaceFileTab(id, true);
    const chineseCatalog = findLocaleCatalog("zh-CN");
    render(<LanguageProvider locale="zh-CN" catalogEntry={chineseCatalog}><SidebarRight /></LanguageProvider>);
    await expectPreview(ownerA, "shared.ts");
    expect(screen.getByRole("tab", { name: "打开 Saved shared.ts" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("tab", { name: "文件" })).toBeNull();
    expect(state()).toMatchObject({ ...active("A"), rightPanelOpen: true, rightStackTab: `file:${id}`, fileTreeRevealRequests: [],
      workspaceFileTabs: [{ id, owner: ownerA, pinned: true, open: true, pane: "right", path: "shared.ts" }] });
  });
});
