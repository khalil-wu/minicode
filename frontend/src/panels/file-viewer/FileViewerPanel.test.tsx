/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../../tests/support/sidebar-width-host";
import { StrictMode, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { preview: vi.fn(), branches: vi.fn(), diff: vi.fn(), original: vi.fn(), binarySnapshot: vi.fn(), comparisonPreview: vi.fn(), comparisonOriginal: vi.fn(), comparisonDiff: vi.fn(), external: vi.fn(), save: vi.fn(), copy: vi.fn(),
    colorize: vi.fn((_lines: unknown[], _language: string): string[] | null => null), guessLanguage: vi.fn((_path: string) => "plaintext"), treeOwner: vi.fn(),
    createUrl: vi.fn((_blob: Blob) => ""), revokeUrl: vi.fn((_url: string) => {}),
    monacoGate: null as Promise<void> | null, monacoImport: vi.fn(), themeServiceGet: vi.fn(),
    registerTheme: vi.fn((container: HTMLElement) => { const style = document.createElement("style"); style.className = "monaco-colors";
      style.textContent = ".mtk1 { color:#123456; }"; container.append(style); return { dispose: vi.fn() }; }) };
});
vi.mock("../../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "file-viewer-session" }) }));
vi.mock("../../protocol/file-workspace", async importOriginal => ({ ...await importOriginal<typeof import("../../protocol/file-workspace")>(),
  readFileWorkspacePreview: mocks.preview, readFileWorkspaceBranches: mocks.branches, readFileWorkspaceDiff: mocks.diff, readFileWorkspaceOriginal: mocks.original, readFileWorkspaceBinarySnapshot: mocks.binarySnapshot,
  readFileWorkspaceComparisonPreview: mocks.comparisonPreview, readFileWorkspaceComparisonOriginal: mocks.comparisonOriginal, readFileWorkspaceComparisonDiff: mocks.comparisonDiff }));
vi.mock("../../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { fileOpenTarget: "cursor", fileOpenTargetPerPath: {} } }) }));
vi.mock("../../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: { fileOpenTargets: [
  { id: "cursor", label: "Cursor", kind: "editor" }, { id: "fileManager", label: "Files", kind: "fileManager" }], terminalShellTargets: [] } }) }));
vi.mock("../../desktop/runtime", async importOriginal => ({ ...await importOriginal<typeof import("../../desktop/runtime")>(), desktop: () => ({ preferences: sidebarWidthHost, openPreferredPath: mocks.external }), runtime: () => ({}) }));
vi.mock("../../shell/tabs/ConversationFilesTree", () => ({ ConversationFilesTree: ({ renderFrame, owner, browserRoot }: {
  renderFrame?: (tree: ReactNode, navigation: ReactNode) => ReactNode; owner: unknown; browserRoot: string;
}) => {
  mocks.treeOwner(owner, browserRoot);
  const tree = <div role="tree" aria-label="captured file tree" />;
  return renderFrame ? renderFrame(tree, null) : tree;
} }));
vi.mock("../../lib/monaco-colorize", () => ({ guessLanguageFromPath: mocks.guessLanguage, useColorizedLines: mocks.colorize }));
vi.mock("../../lib/save-blob", () => ({ saveBlobFile: mocks.save }));
vi.mock("../../lib/clipboard", () => ({ copyText: mocks.copy }));
vi.mock("../monaco-runtime", async () => { mocks.monacoImport(); await mocks.monacoGate; return {}; });
vi.mock("monaco-editor/editor/standalone/browser/standaloneServices.js", () => ({ StandaloneServices: {
  get: () => { mocks.themeServiceGet(); return { registerEditorContainer: mocks.registerTheme }; },
} }));
vi.mock("monaco-editor/editor/standalone/common/standaloneTheme.js", () => ({ IStandaloneThemeService: Symbol("token-theme-service") }));
import { useAppStore } from "../../stores";
import { FileViewerPanel } from "./FileViewerPanel";
import { FileViewerRenderScope } from "./FileViewerRenderScope";
import { workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import { PanelVisibilityContext } from "../../shell/panel-visibility";
import { defaultThemePreferences } from "../../lib/appearance-themes";
import { useFileBrowserShell } from "../file-browser-state";

beforeEach(() => {
  localStorage.clear();
  useFileBrowserShell.setState({ treeVisible: false, treeWidth: 250, animateTree: false });
  const BrowserURL = URL;
  vi.stubGlobal("URL", class extends BrowserURL { static createObjectURL = mocks.createUrl; static revokeObjectURL = mocks.revokeUrl; });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  mocks.preview.mockReset().mockImplementation(async (_owner, path) => ({ path, file_name: path, content: `saved ${path}`, media_type: "text/plain", kind: "text", truncated: false }));
  mocks.branches.mockReset().mockResolvedValue({ is_git_repo: false, current_branch: null, default_base_branch: null, branches: [], commits: [] });
  mocks.diff.mockReset().mockResolvedValue({ diff: "" }); mocks.external.mockReset(); mocks.save.mockReset();
  mocks.original.mockReset().mockResolvedValue(new Blob(["original bytes"])); mocks.copy.mockReset();
  mocks.binarySnapshot.mockReset();
  mocks.comparisonPreview.mockReset(); mocks.comparisonOriginal.mockReset().mockResolvedValue(new Blob(["selected original\r\n"]));
  mocks.comparisonDiff.mockReset().mockResolvedValue("");
  mocks.treeOwner.mockClear();
  mocks.colorize.mockReset().mockReturnValue(null); mocks.guessLanguage.mockReset().mockReturnValue("plaintext");
  mocks.createUrl.mockReset().mockImplementation(() => `blob:file-viewer-${mocks.createUrl.mock.calls.length}`);
  mocks.revokeUrl.mockClear();
  mocks.monacoGate = null; mocks.monacoImport.mockClear(); mocks.themeServiceGet.mockClear(); mocks.registerTheme.mockClear();
  useAppStore.setState({ workspaceFileTabs: [], isConnected: true, conversationId: null, workingDirectory: "C:/home", previewArtifact: null,
    fileTreeVersion: 0, fileChanges: [], draft: "unsent", panelSlots: [{ id: "chat", kind: "chat", focused: true }], conversations: [],
    resolvedTheme: "light", appearanceThemes: { light: null, dark: null } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const gitBranches = (base = "main") => ({ is_git_repo: true, current_branch: "feature", default_base_branch: base, branches: [base, "feature"], commits: [] });
const openFind = (panel: HTMLElement) => fireEvent.keyDown(panel, { key: "f", ctrlKey: true });
const fileBody = (root: ParentNode = document) => root.querySelector(".mc-file-viewer-render-scope")!.shadowRoot!.querySelector<HTMLElement>(".mc-file-viewer-code")!;
const findFileText = (text: string, root: ParentNode = document) => waitFor(() => within(fileBody(root)).getByText(text));
const toggleRichView = (enabled: boolean) => {
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  const item = screen.getByRole("menuitemcheckbox", { name: "渲染预览", checked: !enabled });
  expect(item.querySelector("[data-source-icon=photo-light-16]")).toBeTruthy();
  expect(Boolean(screen.queryByRole("menuitemcheckbox", { name: "自动换行" }))).toBe(enabled);
  fireEvent.click(item);
  expect(screen.queryByRole("menu")).toBeNull();
};

it.each(["active", "ancestor"])("retains highlighted source nodes and a fresh preview on %s reactivation", async source => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const markup = ['<span style="color: red">first</span>', '<span style="color: blue">last</span>'];
  mocks.preview.mockResolvedValue({ path: "source.ts", file_name: "source.ts", content: "first\nlast\n", media_type: "text/plain", kind: "text", truncated: false });
  mocks.colorize.mockImplementation(rows => rows.length ? markup : null);
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={source === "ancestor" ? visible : true}>
    <FileViewerPanel tabId={id} active={source === "active" ? visible : true} />
  </PanelVisibilityContext.Provider>;
  const view = render(panel(true));
  await findFileText("first");
  const nodes = [...fileBody(view.container).querySelectorAll(".mc-file-viewer-line code > span")];
  const expectRetainedNodes = () => {
    const current = [...fileBody(view.container).querySelectorAll(".mc-file-viewer-line code > span")];
    expect(current).toHaveLength(nodes.length);
    current.forEach((node, index) => expect(node).toBe(nodes[index]));
  };
  const content = view.container.querySelector<HTMLElement>(".mc-file-viewer-content")!;
  content.scrollTop = 120;
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  expectRetainedNodes();
  view.rerender(panel(false));
  expect(mocks.colorize.mock.lastCall?.[0]).toEqual([]);
  expectRetainedNodes();
  view.rerender(panel(true));
  await act(async () => {});
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  expectRetainedNodes();
  expect(content.scrollTop).toBe(120);
  expect(useAppStore.getState().draft).toBe("unsent");
});

it("revalidates the retained preview at the native five-second freshness boundary", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const view = render(<FileViewerPanel tabId={id} />);
  await findFileText("saved source.ts");
  view.rerender(<FileViewerPanel tabId={id} active={false} />);
  now = 4_999;
  view.rerender(<FileViewerPanel tabId={id} />);
  await act(async () => {});
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  view.rerender(<FileViewerPanel tabId={id} active={false} />);
  mocks.preview.mockResolvedValue({ path: "source.ts", file_name: "source.ts", content: "fresh disk bytes", media_type: "text/plain", kind: "text", truncated: false });
  now = 5_000;
  view.rerender(<FileViewerPanel tabId={id} />);
  await findFileText("fresh disk bytes");
  expect(mocks.preview).toHaveBeenCalledTimes(2);
});

it("revalidates after a reconnect while the file is hidden", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const view = render(<FileViewerPanel tabId={id} />);
  await findFileText("saved source.ts");
  view.rerender(<FileViewerPanel tabId={id} active={false} />);
  act(() => useAppStore.setState({ isConnected: false }));
  act(() => useAppStore.setState({ isConnected: true }));
  mocks.preview.mockResolvedValue({ path: "source.ts", file_name: "source.ts", content: "changed while disconnected", media_type: "text/plain", kind: "text", truncated: false });
  view.rerender(<FileViewerPanel tabId={id} />);
  await findFileText("changed while disconnected");
  expect(mocks.preview).toHaveBeenCalledTimes(2);
});

it.each(["active", "ancestor"])("retires file menus on %s hiding and retains reading state and drafts", async (source) => {
  const owner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
  mocks.branches.mockResolvedValue(gitBranches());
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "file.ts");
  const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={source === "ancestor" ? visible : true}>
    <FileViewerPanel tabId={id} active={source === "active" ? visible : true} />
  </PanelVisibilityContext.Provider>;
  const view = render(panel(true));
  await findFileText("saved file.ts");
  await waitFor(() => expect(mocks.diff).toHaveBeenLastCalledWith(owner, workspaceFileAbsolutePath(owner, "file.ts"), "main", expect.any(AbortSignal), owner.executionCwd));
  openFind(screen.getByRole("region", { name: "文件查看器：file.ts" }));
  const search = screen.getByRole("textbox", { name: "在文件中搜索" });
  fireEvent.change(search, { target: { value: "saved" } });
  const content = view.container.querySelector<HTMLElement>(".mc-file-viewer-content")!;
  content.scrollTop = 120;
  const options = screen.getByRole("button", { name: "文件查看选项" });
  fireEvent.click(options);
  expect(screen.getByRole("menu", { name: "文件查看选项" })).toBeTruthy();
  view.rerender(panel(false));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(options.getAttribute("aria-expanded")).toBe("false");
  view.rerender(panel(true));
  await act(async () => {});
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.getByRole("textbox", { name: "在文件中搜索" })).toBe(search);
  expect((search as HTMLInputElement).value).toBe("saved");
  expect(mocks.diff).toHaveBeenLastCalledWith(owner, workspaceFileAbsolutePath(owner, "file.ts"), "main", expect.any(AbortSignal), owner.executionCwd);
  expect(content.scrollTop).toBe(120);
  expect(useAppStore.getState().draft).toBe("unsent");
  fireEvent.click(options);
  view.rerender(panel(false));
  view.rerender(panel(true));
  expect(screen.queryByRole("menu")).toBeNull();
});

it("closes old file actions when the same tab changes owner and opens actions for its current file", async () => {
  const one = { scopeId: "home:C:/one", conversationId: null, executionCwd: "C:/one", browserRoot: "C:/one" };
  const two = { scopeId: "home:D:/two", conversationId: null, executionCwd: "D:/two", browserRoot: "D:/two" };
  const id = useAppStore.getState().openWorkspaceFileTab(one, "first.ts");
  render(<FileViewerPanel tabId={id} />);
  await findFileText("saved first.ts");
  fireEvent.click(screen.getByRole("button", { name: "打开选项菜单" }));
  expect(screen.getByRole("menuitem", { name: "Cursor" })).toBeTruthy();
  await act(async () => useAppStore.setState(state => ({ workspaceFileTabs: state.workspaceFileTabs.map(tab => tab.id === id
    ? { ...tab, owner: two, path: "second.ts", title: "second.ts" } : tab) })));
  await findFileText("saved second.ts");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(mocks.external).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开选项菜单" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Cursor" }));
  expect(mocks.external).toHaveBeenCalledExactlyOnceWith("D:/two/second.ts", undefined,
    { targetId: "cursor", workspaceRoot: "D:/two", persistPreferredTargetPath: "D:/two" });
});

it("requests one comparison per file refresh even when the refreshed branches arrive as a new object", async () => {
  const owner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
  mocks.branches.mockImplementation(async () => gitBranches());
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "file.ts");
  render(<FileViewerPanel tabId={id} />);
  await waitFor(() => expect(mocks.diff).toHaveBeenCalledTimes(1));
  await act(async () => useAppStore.setState({ fileTreeVersion: 1 }));
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(2));
  expect(mocks.branches).toHaveBeenCalledTimes(2);
  expect(mocks.diff).toHaveBeenCalledTimes(2);
  expect(mocks.diff).toHaveBeenLastCalledWith(owner, workspaceFileAbsolutePath(owner, "file.ts"), "main", expect.any(AbortSignal), owner.executionCwd);
  expect(useAppStore.getState().draft).toBe("unsent");
});

it("refreshes only the exact file in its owning workspace", async () => {
  const owner = { scopeId: "home:/one", conversationId: null, executionCwd: "/one", browserRoot: "/one" };
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "src/App.ts");
  render(<FileViewerPanel tabId={id} />);
  await findFileText("saved src/App.ts");
  for (const [workspaceRoot, path] of [["/two", "src/App.ts"], ["/one", "src/app.ts"], ["/one", "other/src/App.ts"]]) {
    await act(async () => {
      useAppStore.setState({ workingDirectory: workspaceRoot });
      useAppStore.getState().addFileChange({ path, event: "modified", timestamp: 1 });
    });
  }
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  await act(async () => {
    useAppStore.setState({ workingDirectory: "/one" });
    useAppStore.getState().addFileChange({ path: "src/App.ts", event: "modified", timestamp: 2 });
  });
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(2));
  expect(useAppStore.getState().fileTreeVersion).toBe(0);
});

it("refreshes original bytes when an image changes without changing media type", async () => {
  const owner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
  const original = new Blob(["first image"]), updated = new Blob(["updated image"]);
  mocks.preview.mockImplementation(async () => ({ path: "picture.png", file_name: "picture.png", content: "", media_type: "image/png", kind: "image", truncated: false }));
  mocks.original.mockResolvedValueOnce(original).mockResolvedValueOnce(updated);
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "picture.png");
  render(<FileViewerPanel tabId={id} />);
  expect((await screen.findByRole("img", { name: "picture.png" })).getAttribute("src")).toBe("blob:file-viewer-1");
  await act(async () => useAppStore.setState({ fileTreeVersion: 1 }));
  await waitFor(() => expect(screen.getByRole("img", { name: "picture.png" }).getAttribute("src")).toBe("blob:file-viewer-2"));
  expect(mocks.original).toHaveBeenCalledTimes(2);
  expect(mocks.createUrl).toHaveBeenLastCalledWith(updated);
  expect(mocks.revokeUrl).toHaveBeenCalledWith("blob:file-viewer-1");
});

it("ignores an old raw-media result after a newer file revision has loaded", async () => {
  const owner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
  let completeOld!: (blob: Blob) => void;
  const current = new Blob(["current bytes"]);
  mocks.preview.mockImplementation(async () => ({ path: "picture.png", file_name: "picture.png", content: "", media_type: "image/png", kind: "image", truncated: false }));
  mocks.original.mockImplementationOnce(() => new Promise<Blob>(resolve => { completeOld = resolve; })).mockResolvedValueOnce(current);
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "picture.png");
  render(<FileViewerPanel tabId={id} />);
  await waitFor(() => expect(mocks.original).toHaveBeenCalledTimes(1));
  const oldSignal = mocks.original.mock.calls[0][2] as AbortSignal;
  await act(async () => useAppStore.setState({ fileTreeVersion: 1 }));
  await screen.findByRole("img", { name: "picture.png" });
  expect(oldSignal.aborted).toBe(true);
  await act(async () => completeOld(new Blob(["obsolete bytes"])));
  expect(mocks.createUrl).toHaveBeenCalledExactlyOnceWith(current);
  expect(screen.getByRole("img", { name: "picture.png" }).getAttribute("src")).toBe("blob:file-viewer-1");
});

it("keeps a new execution owner out of the previous owner's branch and patch state", async () => {
  const one = { scopeId: "home:C:/one", conversationId: null, executionCwd: "C:/one", browserRoot: "C:/one" };
  const two = { scopeId: "home:D:/two", conversationId: null, executionCwd: "D:/two", browserRoot: "D:/two" };
  let completeBranches!: (value: ReturnType<typeof gitBranches>) => void;
  mocks.branches.mockResolvedValueOnce(gitBranches("main")).mockImplementationOnce(() => new Promise(resolve => { completeBranches = resolve; }));
  mocks.preview.mockImplementation(async owner => ({ path: "file.ts", file_name: "file.ts", content: owner.executionCwd === one.executionCwd ? "from-one\n" : "from-two\n", media_type: "text/plain", kind: "text", truncated: false }));
  mocks.diff.mockImplementation(async owner => ({ diff: `--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+${owner.executionCwd === one.executionCwd ? "from-one" : "from-two"}\n` }));
  const id = useAppStore.getState().openWorkspaceFileTab(one, "file.ts");
  render(<FileViewerPanel tabId={id} />);
  await waitFor(() => expect(mocks.diff).toHaveBeenCalledTimes(1));
  await act(async () => useAppStore.setState(state => ({ workspaceFileTabs: state.workspaceFileTabs.map(tab => tab.id === id ? { ...tab, owner: two } : tab) })));
  await findFileText("from-two");
  expect(within(fileBody()).queryByText("from-one")).toBeNull();
  expect(screen.queryByRole("button", { name: "文件比较基线" })).toBeNull();
  expect(mocks.diff).toHaveBeenCalledTimes(1);
  await act(async () => completeBranches(gitBranches("develop")));
  await waitFor(() => expect(mocks.diff).toHaveBeenCalledTimes(2));
  expect(mocks.diff).toHaveBeenLastCalledWith(two, workspaceFileAbsolutePath(two, "file.ts"), "develop", expect.any(AbortSignal), two.executionCwd);
});

it("retains the execution comparison when only the authoritative browsing root is reconciled", async () => {
  const cwd = "C:/tasks/run";
  const owner = { scopeId: "conversation:a", conversationId: "a", executionCwd: cwd, browserRoot: cwd };
  useAppStore.setState({ conversationId: "a", workingDirectory: cwd, pendingConversationSwitchId: null });
  mocks.branches.mockImplementation(async () => gitBranches("feature"));
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "file.ts");
  render(<FileViewerPanel tabId={id} />);
  await waitFor(() => expect(mocks.diff).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mocks.diff).toHaveBeenLastCalledWith(owner, workspaceFileAbsolutePath(owner, "file.ts"), "feature", expect.any(AbortSignal), owner.executionCwd));
  act(() => useAppStore.setState({ conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "C:/tasks" }] }));
  await waitFor(() => expect(mocks.preview).toHaveBeenLastCalledWith({ ...owner, browserRoot: "C:/tasks" }, "run/file.ts", expect.any(AbortSignal)));
  await waitFor(() => expect(mocks.diff).toHaveBeenLastCalledWith(owner, workspaceFileAbsolutePath(owner, "file.ts"), "feature", expect.any(AbortSignal), owner.executionCwd));
  expect(mocks.branches).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "文件比较基线" })).toBeNull();
  expect(workspaceFileAbsolutePath(useAppStore.getState().workspaceFileTabs[0].owner, useAppStore.getState().workspaceFileTabs[0].path)).toBe("C:/tasks/run/file.ts");
});

it("keeps source coloring dormant for a rendered Markdown preview and a hidden file tab", async () => {
  const owner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
  mocks.preview.mockResolvedValue({ path: "report.md", file_name: "report.md", content: "# Report", media_type: "text/markdown", kind: "document", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "report.md", undefined, undefined, { isPreview: true });
  const view = render(<FileViewerPanel tabId={id} />);
  await screen.findByRole("heading", { name: "Report" });
  expect(mocks.colorize.mock.calls.every(([rows]) => rows.length === 0)).toBe(true);
  toggleRichView(false);
  expect(mocks.colorize.mock.lastCall?.[0]).toEqual([expect.objectContaining({ text: "# Report" })]);
  view.rerender(<FileViewerPanel tabId={id} active={false} />);
  expect(mocks.colorize.mock.lastCall?.[0]).toEqual([]);
});

it("keeps two file contents independent and exposes flat installed targets with captured Save As", async () => {
  const owner = { scopeId: "home:C:/home", conversationId: null, executionCwd: "C:/home", browserRoot: "C:/home" };
  const a = useAppStore.getState().openWorkspaceFileTab(owner, "a.ts"), b = useAppStore.getState().openWorkspaceFileTab(owner, "b.ts");
  render(<><FileViewerPanel tabId={a} /><FileViewerPanel tabId={b} /></>);
  const first = screen.getByRole("region", { name: "文件查看器：a.ts" });
  const second = screen.getByRole("region", { name: "文件查看器：b.ts" });
  await findFileText("saved a.ts", first); await findFileText("saved b.ts", second);
  openFind(first);
  fireEvent.change(within(first).getByRole("textbox", { name: "在文件中搜索" }), { target: { value: "saved" } });
  expect(within(first).getByText("1/1")).toBeTruthy();
  expect(within(fileBody(second)).getByText("saved b.ts")).toBeTruthy();
  fireEvent.click(within(first).getByRole("button", { name: "打开选项菜单" }));
  expect(screen.getAllByRole("menuitem").map(item => item.textContent?.trim())).toEqual(["Cursor", "打开所在文件夹", "另存为…"]);
  expect(screen.queryByRole("menuitem", { name: "打开方式" })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "另存为…" }));
  await waitFor(() => expect(mocks.original).toHaveBeenCalledWith(owner, "a.ts", undefined));
  expect(mocks.save).toHaveBeenCalledWith(await mocks.original.mock.results[0].value, "a.ts");
  expect(useAppStore.getState()).toMatchObject({ previewArtifact: null, conversationId: null, workingDirectory: "C:/home", draft: "unsent" });
});

it("rebuilds a restored projectless file reference from canonical owner metadata while preserving its tab and draft", async () => {
  const cwd = "C:/tasks/2026-10-25/report", path = "2026-10-25/report/outputs/alignment-check.md";
  const owner = { scopeId: "conversation:a", conversationId: "a", executionCwd: cwd, browserRoot: cwd };
  const stored = { id: "restored", owner, path: "outputs/alignment-check.md", title: "alignment-check.md", open: true, pinned: true, pane: "right" as const, line: 2 };
  let rejectOld!: (reason: Error) => void;
  mocks.preview.mockImplementation((requestOwner, requestPath) => requestOwner.browserRoot === cwd
    ? new Promise((_resolve, reject) => { rejectOld = reject; })
    : Promise.resolve({ path: requestPath, file_name: "alignment-check.md", content: "# 对齐验收\n右侧栏最近产物验收", media_type: "text/markdown", kind: "document", truncated: false }));
  useAppStore.setState({ workspaceFileTabs: [stored], conversationId: "a", workingDirectory: cwd, conversations: [], rightStackTab: "file:restored" });
  render(<FileViewerPanel tabId={stored.id} />);
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  act(() => useAppStore.setState({ conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "C:/tasks" }] }));
  await findFileText("# 对齐验收");
  await act(async () => { rejectOld(new Error("File not found: outputs/alignment-check.md")); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(mocks.preview).toHaveBeenLastCalledWith({ ...owner, browserRoot: "C:/tasks" }, path, expect.any(AbortSignal));
  expect(useAppStore.getState().workspaceFileTabs).toEqual([{ ...stored, owner: { ...owner, browserRoot: "C:/tasks" }, path }]);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "a", workingDirectory: cwd, rightStackTab: "file:restored", draft: "unsent" });
});

it("passes the real file owner through rendered Markdown links and resolves relative images against the document directory", async () => {
  const base = "C:/tasks", cwd = `${base}/2026-10-25/report`;
  const owner = { scopeId: "conversation:a", conversationId: "a", executionCwd: cwd, browserRoot: base };
  mocks.preview.mockResolvedValue({ path: "2026-10-25/report/outputs/report.md", file_name: "report.md",
    content: `[Linked](<${cwd}/outputs/linked.md#L7>)\n\n![Local](pixel.png)\n\n![Sibling](../assets/logo.png)`, media_type: "text/markdown", kind: "document", truncated: false });
  useAppStore.setState({ conversationId: "a", workingDirectory: cwd, conversations: [{ id: "a", title: "A", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: base }],
    pendingConversationSwitchId: null, workspaceFileTabs: [] });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "2026-10-25/report/outputs/report.md");
  render(<FileViewerPanel tabId={id} />);
  await findFileText(`[Linked](<${cwd}/outputs/linked.md#L7>)`);
  toggleRichView(true);
  fireEvent.click(await screen.findByRole("button", { name: "Linked" }));
  const linked = useAppStore.getState().workspaceFileTabs.at(-1)!;
  expect(linked.owner).toEqual(owner);
  expect(linked.line).toBe(7);
  expect(useAppStore.getState().rightStackTab).toBe(`file:${linked.id}`);
  expect(workspaceFileAbsolutePath(linked.owner, linked.path)).toBe(`${cwd}/outputs/linked.md`);
  const img = screen.getByRole("img", { name: "Local" });
  const raw = new URL(img.getAttribute("src")!);
  expect(raw.pathname).toBe("/api/workspace/browser-raw");
  expect(Object.fromEntries(raw.searchParams)).toMatchObject({ session_id: "file-viewer-session", conversation_id: "a", execution_cwd: cwd,
    path: "2026-10-25/report/outputs/pixel.png" });
  const sibling = new URL(screen.getByRole("img", { name: "Sibling" }).getAttribute("src")!);
  expect(Object.fromEntries(sibling.searchParams)).toMatchObject({ path: "2026-10-25/report/assets/logo.png" });
  fireEvent.click(img.closest("button")!);
  expect(useAppStore.getState().workspaceFileTabs.at(-1)?.owner).toEqual(owner);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "a", workingDirectory: cwd, draft: "unsent" });
});

it("opens a Markdown file reference rendered, while retaining source and file-tree controls", async () => {
  const owner = { scopeId: "conversation:a", conversationId: "a", executionCwd: "C:/project", browserRoot: "C:/project" };
  mocks.preview.mockResolvedValue({ path: "report.md", file_name: "report.md", content: "# Report\n\nReal content.",
    media_type: "text/markdown", kind: "document", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "report.md", "Report link", undefined, { isPreview: true });
  const view = render(<FileViewerPanel tabId={id} />);
  expect(await screen.findByRole("heading", { name: "Report" })).toBeTruthy();
  expect(view.container.querySelector(".mc-file-viewer")?.getAttribute("data-compact-markdown")).toBe("true");
  expect(screen.queryByRole("tree", { name: "captured file tree" })).toBeNull();
  mocks.original.mockResolvedValue({ text: async () => "complete file content" });
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "复制文件内容" }));
  await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("complete file content", "文件内容", "文件内容已复制。"));
  expect(mocks.original).toHaveBeenCalledWith(owner, "report.md", undefined);
  fireEvent.click(screen.getByRole("button", { name: "在 Cursor 中打开" }));
  await waitFor(() => expect(mocks.external).toHaveBeenCalledWith("C:/project/report.md", undefined,
    { targetId: "cursor", workspaceRoot: "C:/project", persistPreferredTargetPath: "C:/project" }));
  toggleRichView(false);
  expect(await findFileText("# Report")).toBeTruthy();
  toggleRichView(true);
  expect(screen.getByRole("heading", { name: "Report" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "显示文件" }));
  expect(screen.getByRole("tree", { name: "captured file tree" })).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("unsent");
});

it.each([
  { selection: { source: "staged" as const }, isDeleted: false },
  { selection: { source: "commit" as const, commitSha: "historical" }, isDeleted: false },
  { selection: { source: "unstaged" as const }, isDeleted: true },
])("previews and saves the selected $selection.source version with deletion=$isDeleted", async ({ selection, isDeleted }) => {
  const owner = { scopeId: "home:/selected-repo", conversationId: null, executionCwd: "/selected-repo", browserRoot: "/selected-repo" };
  const root = "/selected-repo/nested";
  const side = isDeleted ? "old" : "new";
  mocks.branches.mockResolvedValue(gitBranches());
  mocks.comparisonPreview.mockResolvedValue({ path: "file.txt", file_name: "file.txt", content: `selected ${side}`, media_type: "text/plain", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "nested/file.txt", undefined, undefined,
    { workspaceRoot: root, comparisonTarget: selection, isDeleted, transient: true });
  render(<FileViewerPanel tabId={id} />);
  await findFileText(`selected ${side}`);
  expect(mocks.comparisonPreview).toHaveBeenCalledWith(owner, "nested/file.txt", selection, side, expect.any(AbortSignal), root);
  expect(mocks.preview).not.toHaveBeenCalled();
  await waitFor(() => expect(mocks.comparisonDiff).toHaveBeenCalledWith(owner, "nested/file.txt", selection, expect.any(AbortSignal), root));
  fireEvent.click(screen.getByRole("button", { name: "打开选项菜单" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "另存为…" }));
  await waitFor(() => expect(mocks.comparisonOriginal).toHaveBeenCalledWith(owner, "nested/file.txt", selection, side, undefined, root));
  expect(mocks.save).toHaveBeenCalledWith(await mocks.comparisonOriginal.mock.results[0].value, "file.txt");
  expect(mocks.original).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("unsent");
});

it("keeps the comparison repository while a search opens, copies and saves the working file", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const root = "/project/nested";
  const selection = { source: "commit" as const, commitSha: "historical" };
  const path = "nested/file.txt";
  mocks.branches.mockResolvedValue(gitBranches());
  mocks.comparisonPreview.mockResolvedValue({ path, file_name: "file.txt", content: "old version", media_type: "text/plain", kind: "text" });
  mocks.original.mockResolvedValue(new Blob(["disk contents"]));
  const id = useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, undefined,
    { workspaceRoot: root, comparisonTarget: selection, isDeleted: true });
  render(<FileViewerPanel tabId={id} />);
  await findFileText("old version");
  await waitFor(() => expect(mocks.comparisonDiff).toHaveBeenCalledTimes(1));
  act(() => { useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, 1, { workspaceRoot: owner.browserRoot, column: 3 }); });
  await findFileText("saved nested/file.txt");
  expect(mocks.treeOwner).toHaveBeenLastCalledWith(owner, owner.browserRoot);
  expect(mocks.preview).toHaveBeenCalledWith(owner, path, expect.any(AbortSignal));
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "复制文件内容" }));
  await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("disk contents", "文件内容", "文件内容已复制。"));
  fireEvent.click(screen.getByRole("button", { name: "打开选项菜单" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "另存为…" }));
  await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
  expect(mocks.original).toHaveBeenCalledTimes(2);
  expect(mocks.comparisonOriginal).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "显示变更" }));
  await findFileText("old version");
  expect(mocks.comparisonPreview).toHaveBeenLastCalledWith(owner, path, selection, "old", expect.any(AbortSignal), root);
  expect(mocks.comparisonDiff).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "下一处变更" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "隐藏变更" }));
  await findFileText("saved nested/file.txt");
});

it("revalidates a retained same-path tab when its selected comparison changes", async () => {
  const owner = { scopeId: "home:/comparison-revalidation", conversationId: null, executionCwd: "/comparison-revalidation", browserRoot: "/comparison-revalidation" };
  mocks.comparisonPreview.mockImplementation(async (_owner, _path, selection) => ({ path: "file.txt", file_name: "file.txt", content: selection.source, media_type: "text/plain", kind: "text", truncated: false }));
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "file.txt", undefined, undefined, { comparisonTarget: { source: "staged" }, transient: true });
  render(<FileViewerPanel tabId={id} />);
  await findFileText("staged");
  const signal = mocks.comparisonPreview.mock.calls[0][4] as AbortSignal;
  act(() => useAppStore.getState().openWorkspaceFileTab(owner, "file.txt", undefined, undefined, { comparisonTarget: { source: "commit", commitSha: "previous" }, transient: true }));
  await findFileText("commit");
  expect(signal.aborted).toBe(true);
  expect(useAppStore.getState().workspaceFileTabs).toHaveLength(1);
  expect(useAppStore.getState().workspaceFileTabs[0].id).toBe(id);
  expect(mocks.comparisonPreview).toHaveBeenCalledTimes(2);
  act(() => useAppStore.getState().openWorkspaceFileTab(owner, "file.txt", undefined, undefined, { transient: true }));
  await findFileText("commit");
  expect(mocks.comparisonPreview).toHaveBeenCalledTimes(2);
  expect(mocks.preview).not.toHaveBeenCalled();
  expect(useAppStore.getState().workspaceFileTabs[0].comparisonTarget).toEqual({ source: "commit", commitSha: "previous" });
});

it("keeps the original Source for an outside comparison root and the viewer's directory tree", async () => {
  const owner = { scopeId: "conversation:source", conversationId: "source", executionCwd: "file:///source/original",
    browserRoot: "file:///source/original", environmentId: "source-environment" };
  const root = "file:///outside%20%E7%94%A8%E6%88%B7", path = `${root}/a.ts`;
  const selection = { source: "commit" as const, commitSha: "outside-history" };
  useAppStore.setState({ conversationId: "source", conversations: [{ id: "source", title: "Source", updatedAt: "", executionCwd: owner.executionCwd }],
    workingDirectory: "/controller/editor" });
  mocks.branches.mockResolvedValue(gitBranches());
  mocks.comparisonPreview.mockResolvedValue({ path, file_name: "a.ts", content: "outside historical content", media_type: "text/plain", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, undefined, { workspaceRoot: root, comparisonTarget: selection });
  render(<FileViewerPanel tabId={id} />);
  await findFileText("outside historical content");
  const selected = { ...owner, browserRoot: root };
  expect(mocks.branches).toHaveBeenCalledWith(selected, expect.any(AbortSignal), undefined, root);
  expect(mocks.treeOwner).toHaveBeenCalledWith(selected, root);
  expect(mocks.comparisonPreview).toHaveBeenCalledWith(owner, path, selection, "new", expect.any(AbortSignal), root);
  await waitFor(() => expect(mocks.comparisonDiff).toHaveBeenCalledWith(owner, path, selection, expect.any(AbortSignal), root));
  expect(useAppStore.getState().workspaceFileTabs[0].owner).toEqual(owner);
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "/controller/editor", draft: "unsent" });
});

it("keeps non-Markdown file references in the code viewer", async () => {
  const owner = { scopeId: "conversation:a", conversationId: "a", executionCwd: "C:/project", browserRoot: "C:/project" };
  mocks.preview.mockResolvedValue({ path: "note.txt", file_name: "note.txt", content: "# Not a heading",
    media_type: "text/plain", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "note.txt", undefined, undefined, { isPreview: true });
  render(<FileViewerPanel tabId={id} />);
  expect(await findFileText("# Not a heading")).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Not a heading" })).toBeNull();
});

it("shows current source with distinct replacement, addition and deletion gutters", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.branches.mockResolvedValue(gitBranches());
  mocks.preview.mockResolvedValue({ path: "source.ts", file_name: "source.ts", content: "head\nnew-one\nnew-two\nkeep\nadded\nlast\n", media_type: "text/plain", kind: "text", truncated: false });
  mocks.diff.mockResolvedValue({ diff: "--- a/source.ts\n+++ b/source.ts\n@@ -1,5 +1,6 @@\n head\n-old\n+new-one\n+new-two\n keep\n+added\n last\n-deleted\n" });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const { container } = render(<FileViewerPanel tabId={id} />);
  await waitFor(() => expect(fileBody(container).querySelectorAll('[data-file-change-kind="modification"]')).toHaveLength(2));
  const modifications = Array.from(fileBody(container).querySelectorAll<HTMLElement>('[data-file-change-kind="modification"]'));
  expect(modifications.map(marker => marker.parentElement!.textContent)).toEqual(["2", "3"]);
  expect(modifications[0].hasAttribute("data-file-change-run-start")).toBe(true);
  expect(modifications[1].hasAttribute("data-file-change-run-end")).toBe(true);
  expect(fileBody(container).querySelector('[data-file-change-kind="addition"]')?.parentElement?.textContent).toBe("5");
  const deletion = fileBody(container).querySelector('[data-file-change-kind="deletion"]');
  expect(deletion?.parentElement?.textContent).toBe("6");
  expect(deletion?.getAttribute("data-file-change-placement")).toBe("after");
  expect(Array.from(fileBody(container).querySelectorAll(".mc-file-viewer-line code")).map(line => line.textContent)).toEqual(["head", "new-one", "new-two", "keep", "added", "last", " "]);
  expect(screen.queryByRole("button", { name: "文件比较基线" })).toBeNull();
  expect(screen.queryByRole("button", { name: "切换到拆分差异视图" })).toBeNull();
  expect(useAppStore.getState().draft).toBe("unsent");
});

it.each([
  ["keep\n", "--- a/source.ts\n+++ b/source.ts\n@@ -1,2 +1,1 @@\n-deleted\n keep\n", "before"],
  ["", "--- a/source.ts\n+++ b/source.ts\n@@ -1,1 +0,0 @@\n-deleted\n", "before"],
])("retains a pure deletion marker when the current contents are %j", async (content, diff, placement) => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.branches.mockResolvedValue(gitBranches());
  mocks.preview.mockResolvedValue({ path: "source.ts", file_name: "source.ts", content, media_type: "text/plain", kind: "text", truncated: false });
  mocks.diff.mockResolvedValue({ diff });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const { container } = render(<FileViewerPanel tabId={id} />);
  await waitFor(() => expect(fileBody(container).querySelector('[data-file-change-kind="deletion"]')).toBeTruthy());
  const deletion = fileBody(container).querySelector('[data-file-change-kind="deletion"]')!;
  expect(deletion.getAttribute("data-file-change-placement")).toBe(placement);
  expect(deletion.parentElement?.textContent).toBe("1");
  expect(within(fileBody(container)).queryByText("deleted")).toBeNull();
});

it("keeps file options separate from installed targets and retains word wrap through searching", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const { container } = render(<FileViewerPanel tabId={id} />);
  await findFileText("saved source.ts");
  const options = screen.getByRole("button", { name: "文件查看选项" });
  expect(options.closest(".mc-tip")).toBeNull();
  expect(options.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.click(options);
  expect(screen.getAllByRole("menuitem").map(item => item.textContent?.trim())).toEqual(["复制路径", "复制相对路径", "复制文件内容"]);
  expect(screen.getByRole("menuitemcheckbox", { name: "自动换行", checked: false }).querySelector("[data-source-icon=text-wrap-light-16]")).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "复制相对路径" }));
  await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("source.ts", "文件路径", "文件路径已复制。"));
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "自动换行", checked: false }));
  expect(container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(true);
  expect(container.querySelector(".mc-file-viewer-render-scope")?.hasAttribute("data-word-wrap")).toBe(true);
  const panel = screen.getByRole("region", { name: "文件查看器：source.ts" });
  fireEvent.mouseDown(within(fileBody()).getByText("saved source.ts"), { composed: true });
  expect(document.activeElement).toBe(panel);
  openFind(panel);
  fireEvent.change(screen.getByRole("textbox", { name: "在文件中搜索" }), { target: { value: "saved" } });
  expect(screen.getByText("1/1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "关闭搜索" }));
  expect(container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(true);
  expect(container.querySelector(".mc-file-viewer-render-scope")?.hasAttribute("data-word-wrap")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "打开选项菜单" }));
  expect(screen.getAllByRole("menuitem").map(item => item.textContent?.trim())).toEqual(["Cursor", "打开所在文件夹", "另存为…"]);
  expect(useAppStore.getState().draft).toBe("unsent");
});

it.each([false, true])("reveals an initial file location after its real shadow rows mount (StrictMode %s)", async strict => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const source = Array.from({ length: 80 }, (_, index) => `source line ${index + 1}`).join("\n") + "\n";
  let complete!: (value: Awaited<ReturnType<typeof mocks.preview>>) => void;
  mocks.preview.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  const observations: { row: string | undefined; connected: boolean; inShadow: boolean; block?: ScrollLogicalPosition }[] = [];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement, options) {
    observations.push({ row: this.dataset.fileRow, connected: this.isConnected, inShadow: this.getRootNode() instanceof ShadowRoot,
      block: typeof options === "object" ? options.block : undefined });
  });
  const selection = vi.spyOn(document.getSelection()!, "collapse");
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts", "source.ts", 60, { column: 8 });
  const panel = <FileViewerPanel tabId={id} />;
  const view = render(strict ? <StrictMode>{panel}</StrictMode> : panel);
  expect(observations).toEqual([]);
  await waitFor(() => expect(mocks.preview).toHaveBeenCalledTimes(1));
  await act(async () => complete({ path: "source.ts", file_name: "source.ts", content: source, media_type: "text/plain", kind: "text", truncated: false }));
  await findFileText("source line 60", view.container);
  expect(fileBody(view.container).querySelectorAll(".mc-file-viewer-line")).toHaveLength(81);
  expect(fileBody(view.container).querySelector('[data-line-number="81"] code')?.textContent?.trim()).toBe("");
  expect(observations).toEqual([{ row: "59", connected: true, inShadow: true, block: "center" }]);
  expect(selection).toHaveBeenCalledExactlyOnceWith(fileBody(view.container).querySelector('[data-file-row="59"] code')!.firstChild, 7);
});

it.each(["active", "ancestor"])("respects %s file visibility when revealing a retained source location", async visibility => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const source = Array.from({ length: 80 }, (_, index) => `source line ${index + 1}`).join("\n") + "\n";
  mocks.preview.mockResolvedValue({ path: "source.ts", file_name: "source.ts", content: source, media_type: "text/plain", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts", "source.ts", 60);
  const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={visibility === "ancestor" ? visible : true}>
    <FileViewerPanel tabId={id} active={visibility === "active" ? visible : true} />
  </PanelVisibilityContext.Provider>;
  const view = render(panel(true));
  await findFileText("source line 60", view.container);
  const body = fileBody(view.container), scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
  expect(scroll.mock.instances.at(-1)?.getAttribute("data-file-row")).toBe("59");
  scroll.mockClear();
  view.rerender(panel(false));
  act(() => { useAppStore.getState().openWorkspaceFileTab(owner, "source.ts", "source.ts", 70); });
  expect(fileBody(view.container)).toBe(body);
  expect(scroll).not.toHaveBeenCalled();
  view.rerender(panel(true));
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(scroll.mock.instances[0].getAttribute("data-file-row")).toBe("69");
});

it("replays each search request once over an older jump and find without taking focus", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.preview.mockResolvedValue({ kind: "text", content: "old match\n😀 needle needle\nlast line", media_type: "text/plain" });
  const reveal = (column: number) => useAppStore.getState().openWorkspaceFileTab(owner, "source.txt", undefined, 2, { column });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.txt");
  const view = render(<FileViewerPanel tabId={id} />);
  await findFileText("old match");
  const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
  const selection = vi.spyOn(document.getSelection()!, "collapse");
  fireEvent.click(screen.getByRole("button", { name: "转到行 (Ctrl+G)" }));
  fireEvent.change(screen.getByRole("textbox", { name: "行号" }), { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "跳转" }));
  await waitFor(() => expect(scroll.mock.instances.at(-1)?.getAttribute("data-file-row")).toBe("2"));
  openFind(view.container.querySelector<HTMLElement>(".mc-file-viewer")!);
  const find = screen.getByRole("textbox", { name: "在文件中搜索" });
  fireEvent.change(find, { target: { value: "old" } });
  expect(scroll.mock.instances.at(-1)?.getAttribute("data-file-row")).toBe("0");
  scroll.mockClear();
  const line = fileBody().querySelector('[data-line-number="2"] code')!;
  for (const column of [4, 11, 11]) {
    act(() => { reveal(column); });
    expect(scroll.mock.instances.at(-1)?.getAttribute("data-file-row")).toBe("1");
    expect(selection).toHaveBeenLastCalledWith(line.firstChild, column - 1);
    expect(document.activeElement).toBe(find);
  }
  expect(scroll).toHaveBeenCalledTimes(3);
  view.rerender(<FileViewerPanel tabId={id} active={false} />);
  view.rerender(<FileViewerPanel tabId={id} />);
  expect(scroll).toHaveBeenCalledTimes(3);
  fireEvent.change(find, { target: { value: "last" } });
  expect(scroll.mock.instances.at(-1)?.getAttribute("data-file-row")).toBe("2");
});

it("restores a collapsed UTF-16 caret after syntax highlighting expands tabs across tokens", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.preview.mockResolvedValue({ kind: "text", content: "first\n\t😀 needle", media_type: "text/plain" });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts", undefined, 2, { column: 6 });
  const selection = vi.spyOn(document.getSelection()!, "collapse");
  const view = render(<FileViewerPanel tabId={id} />);
  await findFileText("first");
  const line = fileBody().querySelector('[data-line-number="2"] code')!;
  expect(selection).toHaveBeenLastCalledWith(line.firstChild, 5);
  mocks.colorize.mockReturnValue(["first", "<span>&nbsp;&nbsp;😀&nbsp;</span><span>needle</span>"]);
  view.rerender(<FileViewerPanel tabId={id} />);
  expect(selection).toHaveBeenLastCalledWith(line.lastChild!.firstChild, 1);
  expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
});

it.each(["report.md", "rows.csv"])("opens %s search locations as source without changing the rich preference", async path => {
  localStorage.setItem("fileViewerRichPreview.1", "true");
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.preview.mockResolvedValue({ kind: "text", content: "heading,value\nneedle,1", media_type: path.endsWith("md") ? "text/markdown" : "text/csv" });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, 2, { column: 1, isPreview: false });
  render(<FileViewerPanel tabId={id} />);
  expect(await findFileText("needle,1")).toBeTruthy();
  expect(localStorage.getItem("fileViewerRichPreview.1")).toBe("true");
  if (path.endsWith("md")) {
    toggleRichView(true);
    expect(document.querySelector(".mc-file-viewer-markdown")).toBeTruthy();
  } else {
    fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "启用表格预览" }));
    expect(screen.getByTestId("file-viewer-csv-preview")).toBeTruthy();
  }
  fireEvent.click(screen.getByRole("button", { name: "转到行 (Ctrl+G)" }));
  fireEvent.change(screen.getByRole("textbox", { name: "行号" }), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "跳转" }));
  expect(fileBody().querySelector('[data-jump-target="true"]')?.getAttribute("data-line-number")).toBe("1");
  act(() => { useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, 2, { column: 1 }); });
  expect(await findFileText("needle,1")).toBeTruthy();
  expect(fileBody().querySelector('[data-jump-target="true"]')).toBeNull();
});

it.each(["ctrl", "meta"])("searches complete shadow source with the %s file shortcut and reveals each match", async modifier => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.preview.mockResolvedValue({ path: "source.ts", file_name: "source.ts", content: "first\nneedle one\nlast needle\nfourth\n", media_type: "text/plain", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const view = render(<FileViewerPanel tabId={id} />);
  const first = await findFileText("first", view.container);
  fireEvent.mouseDown(first, { button: 0, composed: true });
  expect(document.activeElement).toBe(screen.getByRole("region", { name: "文件查看器：source.ts" }));
  const shortcut = new KeyboardEvent("keydown", { key: "f", ctrlKey: modifier === "ctrl", metaKey: modifier === "meta", bubbles: true, composed: true, cancelable: true });
  act(() => first.dispatchEvent(shortcut));
  expect(shortcut.defaultPrevented).toBe(true);
  const search = screen.getByRole("textbox", { name: "在文件中搜索" });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "needle" } });
  expect(screen.getByText("1/2")).toBeTruthy();
  const body = fileBody(view.container), scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
  expect(body.querySelectorAll("mark")).toHaveLength(2);
  expect(scroll.mock.instances.at(-1)?.getAttribute("data-file-row")).toBe("1");
  fireEvent.click(screen.getByRole("button", { name: "下一个匹配项" }));
  expect(screen.getByText("2/2")).toBeTruthy();
  expect(body.querySelector('[data-search-hit="true"]')?.getAttribute("data-file-row")).toBe("2");
  expect(scroll.mock.instances.at(-1)?.getAttribute("data-file-row")).toBe("2");
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "在文件中搜索" })).toBeNull();
  expect(body.querySelectorAll("mark")).toHaveLength(0);
  expect([...body.querySelectorAll("code")].map(code => code.textContent)).toEqual(["first", "needle one", "last needle", "fourth", " "]);
});

it("shares ordinary source styles across StrictMode hosts while retaining their documents", () => {
  const source = <div data-document="first">first document</div>, second = <div data-document="second">second document</div>;
  const panels = (wrap: boolean) => <StrictMode>
    <FileViewerRenderScope wordWrap={wrap} monacoTokens={false}>{source}</FileViewerRenderScope>
    <FileViewerRenderScope wordWrap={false} monacoTokens={false}>{second}</FileViewerRenderScope>
  </StrictMode>;
  const view = render(panels(false));
  const hosts = [...view.container.querySelectorAll<HTMLElement>(".mc-file-viewer-render-scope")], roots = hosts.map(host => host.shadowRoot!);
  const first = roots[0].querySelector('[data-document="first"]')!;
  expect(roots.map(root => root.childElementCount)).toEqual([1, 1]);
  expect(roots.map(root => root.adoptedStyleSheets.length)).toEqual([1, 1]);
  expect(roots[0].adoptedStyleSheets[0]).toBe(roots[1].adoptedStyleSheets[0]);
  expect(roots[0].querySelectorAll("[data-document]")).toHaveLength(1);
  view.rerender(panels(true));
  expect(hosts[0].hasAttribute("data-word-wrap")).toBe(true);
  expect(roots[0].querySelector('[data-document="first"]')).toBe(first);
  expect(mocks.monacoImport).not.toHaveBeenCalled();
  expect(mocks.registerTheme).not.toHaveBeenCalled();
  view.unmount();
  expect(first.isConnected).toBe(false);
});

it.each(["plaintext", "shiki"])("keeps a %s source out of the Monaco runtime", async kind => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const selection = { ...defaultThemePreferences("light"), codeThemeId: "github" as const };
  if (kind === "shiki") {
    mocks.guessLanguage.mockReturnValue("typescript");
    useAppStore.setState({ appearanceThemes: { light: selection, dark: null } });
    mocks.colorize.mockImplementation(rows => rows.length ? ['<span style="color: #123456">saved source.ts</span>'] : null);
  }
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const view = render(<FileViewerPanel tabId={id} />);
  await findFileText("saved source.ts", view.container);
  expect(mocks.monacoImport).not.toHaveBeenCalled();
  expect(mocks.themeServiceGet).not.toHaveBeenCalled();
  expect(mocks.registerTheme).not.toHaveBeenCalled();
  expect(fileBody(view.container).getRootNode()).toBe(view.container.querySelector(".mc-file-viewer-render-scope")!.shadowRoot);
});

it("does not register a removed source after its asynchronous Monaco import resolves", async () => {
  let release!: () => void;
  mocks.monacoGate = new Promise(resolve => { release = resolve; });
  const view = render(<FileViewerRenderScope wordWrap={false} monacoTokens><div data-document="removed">removed document</div></FileViewerRenderScope>);
  const root = view.container.querySelector(".mc-file-viewer-render-scope")!.shadowRoot!;
  await waitFor(() => expect(mocks.monacoImport).toHaveBeenCalledTimes(1));
  expect(root.querySelectorAll("style.monaco-colors")).toHaveLength(0);
  view.unmount();
  await act(async () => release());
  await waitFor(() => expect(mocks.themeServiceGet).toHaveBeenCalledTimes(1));
  expect(mocks.registerTheme).not.toHaveBeenCalled();
  expect(root.querySelectorAll("style.monaco-colors")).toHaveLength(0);
});

it("retains a hidden Monaco source registration and removes its local styles when the actual token branch changes", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const legacy = ['<span class="mtk1">saved source.ts</span>'], shiki = ['<span style="color: #234567">saved source.ts</span>'];
  mocks.guessLanguage.mockReturnValue("typescript");
  mocks.colorize.mockImplementation(rows => !rows.length ? null : useAppStore.getState().appearanceThemes.light ? shiki : legacy);
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  const view = render(<FileViewerPanel tabId={id} />);
  await findFileText("saved source.ts", view.container);
  await waitFor(() => expect(mocks.registerTheme).toHaveBeenCalledTimes(1));
  const host = view.container.querySelector(".mc-file-viewer-render-scope")!, root = host.shadowRoot!, body = fileBody(view.container);
  const style = root.querySelector("style.monaco-colors")!, firstRegistration = mocks.registerTheme.mock.results[0].value;
  expect(style.isConnected).toBe(true);
  view.rerender(<FileViewerPanel tabId={id} active={false} />);
  act(() => useAppStore.setState({ appearanceThemes: { light: { ...defaultThemePreferences("light"), codeThemeId: "github" }, dark: null } }));
  expect(fileBody(view.container)).toBe(body);
  expect(root.querySelector("style.monaco-colors")).toBe(style);
  expect(firstRegistration.dispose).not.toHaveBeenCalled();
  view.rerender(<FileViewerPanel tabId={id} />);
  expect(fileBody(view.container)).toBe(body);
  expect(root.querySelectorAll("style.monaco-colors")).toHaveLength(0);
  expect(style.isConnected).toBe(false);
  expect(firstRegistration.dispose).toHaveBeenCalledTimes(1);
  act(() => useAppStore.setState({ appearanceThemes: { light: null, dark: null } }));
  expect(mocks.registerTheme).toHaveBeenCalledTimes(2);
  expect(mocks.monacoImport).not.toHaveBeenCalled();
  expect(root.querySelectorAll("style.monaco-colors")).toHaveLength(1);
  expect(fileBody(view.container)).toBe(body);
  const lastStyle = root.querySelector("style.monaco-colors")!, lastRegistration = mocks.registerTheme.mock.results[1].value;
  view.unmount();
  expect(lastRegistration.dispose).toHaveBeenCalledTimes(1);
  expect(lastStyle.isConnected).toBe(false);
});


it("starts one workspace preview read during the StrictMode initial effect replay", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.ts");
  render(<StrictMode><FileViewerPanel tabId={id} /></StrictMode>);
  await findFileText("saved source.ts");
  await act(async () => {});
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  expect((mocks.preview.mock.calls[0][2] as AbortSignal).aborted).toBe(false);
});

it("ignores IME composing Escape, Enter, and Shift+Enter in file search while preserving post-composition navigation and draft", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.preview.mockResolvedValue({ path: "source.txt", file_name: "source.txt", content: "候选一\n候选二\n候选三\n", media_type: "text/plain", kind: "text", truncated: false });
  useAppStore.setState({ draft: "keep-file-find-draft" });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "source.txt");
  render(<FileViewerPanel tabId={id} />);
  await findFileText("候选一");

  openFind(screen.getByRole("region", { name: "文件查看器：source.txt" }));
  const search = screen.getByRole("textbox", { name: "在文件中搜索" }) as HTMLInputElement;
  fireEvent.change(search, { target: { value: "候选" } });
  expect(screen.getByText("1/3")).toBeTruthy();

  fireEvent.compositionStart(search);
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { key: "Process", keyCode: 229 }]) {
    fireEvent.keyDown(search, { key: "Escape", ...extra });
    expect(screen.getByRole("textbox", { name: "在文件中搜索" })).toBeTruthy();
    expect(search.value).toBe("候选");

    fireEvent.keyDown(search, { key: "Enter", ...extra });
    expect(screen.getByText("1/3")).toBeTruthy();

    fireEvent.keyDown(search, { key: "Enter", shiftKey: true, ...extra });
    expect(screen.getByText("1/3")).toBeTruthy();
  }
  fireEvent.compositionEnd(search);

  fireEvent.keyDown(search, { key: "Enter" });
  expect(screen.getByText("2/3")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
  expect(screen.getByText("1/3")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "在文件中搜索" })).toBeNull();
  expect(useAppStore.getState().draft).toBe("keep-file-find-draft");
});

it("FE-FILE-VIEWER-WRAP-PREFERENCE-SCOPE: shares and persists word wrap across files and remounts", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.preview.mockImplementation(async (_owner, path) => ({
    path,
    file_name: path,
    content: `${path === "a.txt" ? "alpha" : "beta"} ${"x".repeat(2800)}\n`,
    media_type: "text/plain",
    kind: "text",
    truncated: false,
  }));
  useAppStore.setState({ draft: "keep-wrap-draft" });
  const idA = useAppStore.getState().openWorkspaceFileTab(owner, "a.txt");
  const idB = useAppStore.getState().openWorkspaceFileTab(owner, "b.txt");

  const view = render(<FileViewerPanel tabId={idA} />);
  await findFileText(`alpha ${"x".repeat(2800)}`, view.container);
  expect(view.container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(false);

  // Enable wrap in file A and confirm persisted shared preference.
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "自动换行", checked: false }));
  expect(localStorage.getItem("wrapCodeDiff.2")).toBe("true");
  expect(view.container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(true);
  expect(view.container.querySelector(".mc-file-viewer-render-scope")?.hasAttribute("data-word-wrap")).toBe(true);

  // Switch to file B: inherits the checked wrap preference.
  view.rerender(<FileViewerPanel tabId={idB} />);
  await findFileText(`beta ${"x".repeat(2800)}`, view.container);
  expect(view.container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(true);
  expect(view.container.querySelector(".mc-file-viewer-render-scope")?.hasAttribute("data-word-wrap")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  expect(screen.getByRole("menuitemcheckbox", { name: "自动换行", checked: true })).toBeTruthy();

  // Disable in B, verify switching back to A reflects disabled state.
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "自动换行", checked: true }));
  expect(localStorage.getItem("wrapCodeDiff.2")).toBe("false");
  expect(view.container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(false);
  view.rerender(<FileViewerPanel tabId={idA} />);
  expect(view.container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(false);

  // Source actions return after the document finishes loading.
  await findFileText(`alpha ${"x".repeat(2800)}`, view.container);
  // Re-enable in A, unmount completely, and remount to verify reload persistence.
  fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "自动换行", checked: false }));
  view.unmount();

  const remounted = render(<FileViewerPanel tabId={idB} />);
  await findFileText(`beta ${"x".repeat(2800)}`, remounted.container);
  expect(remounted.container.querySelector(".mc-file-viewer")?.hasAttribute("data-word-wrap")).toBe(true);
  expect(remounted.container.querySelector(".mc-file-viewer-render-scope")?.hasAttribute("data-word-wrap")).toBe(true);
  expect(useAppStore.getState().draft).toBe("keep-wrap-draft");
});

it.each([
  { label: "文件查看选项", initialLeft: 1144, widenedLeft: 1544, width: 220,
    minWidth: "min(var(--app-menu-min-width, 220px), calc(100vw - 16px))", padding: "var(--app-menu-gutter, 6px)" },
  { label: "打开选项菜单", initialLeft: 1176, widenedLeft: 1576, width: 180, minWidth: "", padding: "4px" },
])("FE-FILE-VIEWER-MENU-ANCHOR-TOGGLE: anchors $label on resize, toggles closed on second pointer sequence, and returns focus", async ({ label, initialLeft, widenedLeft, width, minWidth, padding }) => {
  const resizeTriggers = new Set<() => void>();
  class TrackingResizeObserver {
    private readonly callback: ResizeObserverCallback;
    private readonly targets: Element[] = [];
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      resizeTriggers.add(() => {
        if (!this.targets.length) return;
        const entries = this.targets.map(target => ({
          target,
          contentRect: { width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) },
        }) as unknown as ResizeObserverEntry);
        this.callback(entries, this as unknown as ResizeObserver);
      });
    }
    observe(target: Element) { this.targets.push(target); }
    unobserve(target: Element) {
      const idx = this.targets.indexOf(target);
      if (idx >= 0) this.targets.splice(idx, 1);
    }
    disconnect() { this.targets.length = 0; }
  }
  vi.stubGlobal("ResizeObserver", TrackingResizeObserver);
  const originalInnerWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
  const offsetWidthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.getAttribute("role") === "menu" ? width : 0;
  });
  const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.getAttribute("role") === "menu" ? 140 : 0;
  });

  try {
    const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
    useAppStore.setState({ draft: "keep-menu-anchor-draft" });
    const id = useAppStore.getState().openWorkspaceFileTab(owner, "note.txt");
    let currentLeft = initialLeft;
    const pointerClick = (target: HTMLElement) => {
      fireEvent.pointerDown(target, { button: 0 });
      fireEvent.mouseDown(target, { button: 0 });
      fireEvent.pointerUp(target, { button: 0 });
      fireEvent.mouseUp(target, { button: 0 });
      fireEvent.click(target, { button: 0, detail: 1 });
    };

    const panel = (visible: boolean) => (
      <PanelVisibilityContext.Provider value={visible}>
        <FileViewerPanel tabId={id} />
      </PanelVisibilityContext.Provider>
    );
    const view = render(panel(true));
    await findFileText("saved note.txt", view.container);

    const trigger = screen.getByRole("button", { name: label });
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => new DOMRect(currentLeft, 40, 28, 28));

    pointerClick(trigger);
    const menu = screen.getByRole("menu", { name: label });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(menu.style.minWidth).toBe(minWidth);
    expect(menu.style.padding).toBe(padding);
    expect(parseFloat(menu.style.left)).toBe(initialLeft + 28 - width);

    // Let ContextMenu's micro-delayed window mousedown listener attach.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    // Widen window + shift button +400px: anchored menu must track button right-edge alignment.
    currentLeft = widenedLeft;
    window.innerWidth = 1680;
    act(() => {
      window.dispatchEvent(new Event("resize"));
      for (const triggerResize of resizeTriggers) triggerResize();
    });
    expect(parseFloat(screen.getByRole("menu", { name: label }).style.left)).toBe(widenedLeft + 28 - width);

    // Real pointerdown -> mouseDown -> pointerUp -> mouseUp -> click on same button must toggle closed cleanly.
    pointerClick(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Re-open, flush listener, then Escape closes and restores focus to trigger.
    pointerClick(trigger);
    expect(screen.getByRole("menu", { name: label })).toBeTruthy();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    fireEvent.keyDown(screen.getByRole("menu", { name: label }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-open, hide panel -> closes; reveal panel -> remains closed and keeps file content & draft.
    pointerClick(trigger);
    expect(screen.getByRole("menu", { name: label })).toBeTruthy();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    view.rerender(panel(false));
    expect(screen.queryByRole("menu")).toBeNull();
    view.rerender(panel(true));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(within(fileBody(view.container)).getByText("saved note.txt")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("keep-menu-anchor-draft");
  } finally {
    offsetWidthSpy.mockRestore();
    offsetHeightSpy.mockRestore();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalInnerWidth });
  }
});

it("FE-FILE-VIEWER-MENU-KEYBOARD: focuses and roves only keyboard-opened viewer options, then restores focus", async () => {
  const owner = { scopeId: "home:/proj", conversationId: null, executionCwd: "/proj", browserRoot: "/proj" };
  const path = "keyboard.html";
  mocks.preview.mockResolvedValue({ path, file_name: path, content: "<p>keyboard preview</p>", media_type: "text/html", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, path);
  const view = render(<FileViewerPanel tabId={id} />);
  await screen.findByTitle("HTML 预览");
  const options = () => within(screen.getByRole("group", { name: "预览控件" })).getByRole("button", { name: "文件查看选项" });
  const items = () => within(screen.getByRole("menu", { name: "文件查看选项" })).getAllByRole("menuitem");
  const key = (value: string) => fireEvent.keyDown(document.activeElement!, { key: value });
  const openByKeyboard = async (button: HTMLElement) => {
    button.focus();
    fireEvent.click(button, { detail: 0 });
  };
  const expectFocused = async (element: HTMLElement) => waitFor(() => expect(document.activeElement).toBe(element));

  await openByKeyboard(options());
  await expectFocused(items()[0]);
  key("ArrowDown");
  await expectFocused(items()[1]);
  key("ArrowUp");
  await expectFocused(items()[0]);
  key("ArrowUp");
  await expectFocused(items()[0]);
  key("End");
  await expectFocused(items()[2]);
  key("ArrowDown");
  await expectFocused(items()[2]);
  key("Home");
  await expectFocused(items()[0]);
  key("ArrowDown");
  const relativePath = items()[1];
  expect(relativePath.textContent).toContain("复制相对路径");
  key("Enter");
  fireEvent.click(relativePath, { detail: 0 });
  await waitFor(() => expect(mocks.copy).toHaveBeenCalledOnce());
  await expectFocused(options());
  expect(screen.queryByRole("menu", { name: "文件查看选项" })).toBeNull();

  await openByKeyboard(options());
  await expectFocused(items()[0]);
  fireEvent.keyDown(document, { key: "Escape" });
  await expectFocused(options());
  expect(screen.queryByRole("menu", { name: "文件查看选项" })).toBeNull();

  fireEvent.click(options(), { detail: 1 });
  expect(screen.getByRole("menu", { name: "文件查看选项" })).toBeTruthy();
  expect(document.activeElement).not.toBe(items()[0]);
  fireEvent.keyDown(document, { key: "Escape" });
  await expectFocused(options());

  fireEvent.click(within(view.container).getByRole("button", { name: "查看源代码" }));
  const sourceOptions = options();
  await openByKeyboard(sourceOptions);
  await expectFocused(items()[0]);
  key("ArrowDown");
  await expectFocused(items()[1]);
  fireEvent.keyDown(document, { key: "Escape" });
  await expectFocused(sourceOptions);

  const openOptions = within(view.container).getByRole("button", { name: "打开选项菜单" });
  await openByKeyboard(openOptions);
  const openMenu = screen.getByRole("menu", { name: "打开选项菜单" });
  const firstOpenItem = within(openMenu).getByRole("menuitem", { name: "Cursor" });
  expect(document.activeElement).not.toBe(firstOpenItem);
  key("ArrowDown");
  await expectFocused(firstOpenItem);
  fireEvent.keyDown(document, { key: "Escape" });
  await expectFocused(openOptions);
});

it("FE-FILE-VIEWER-FIND-OCCURRENCE-COUNT & FE-FILE-VIEWER-FIND-REFOCUS: counts every occurrence on a line, navigates offsets, and refocuses+selects on Cmd+F", async () => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const source = "first\nneedle needle\nmiddle needle\nfourth\nsame same\n";
  mocks.preview.mockResolvedValue({ path: "search.txt", file_name: "search.txt", content: source, media_type: "text/plain", kind: "text", truncated: false });
  useAppStore.setState({ draft: "keep-find-occurrence-draft" });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "search.txt");
  const view = render(<FileViewerPanel tabId={id} />);
  await findFileText("first", view.container);

  const panel = screen.getByRole("region", { name: "文件查看器：search.txt" });
  const firstEl = within(fileBody(view.container)).getByText("first");
  fireEvent.mouseDown(firstEl, { button: 0, composed: true });
  expect(document.activeElement).toBe(panel);

  // Open search and inspect same-line + multi-line occurrence navigation for "needle" (3 total).
  openFind(panel);
  const search = screen.getByRole("textbox", { name: "在文件中搜索" }) as HTMLInputElement;
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "needle" } });
  expect(screen.getByText("1/3")).toBeTruthy();

  const body = fileBody(view.container);
  expect(body.querySelectorAll("mark")).toHaveLength(3);
  const currentMarkInfo = () => {
    const current = body.querySelector<HTMLElement>('mark[data-search-current="true"]');
    return current ? {
      row: current.closest<HTMLElement>("[data-file-row]")?.getAttribute("data-file-row"),
      start: current.getAttribute("data-search-match-start"),
      text: current.textContent,
    } : null;
  };
  expect(currentMarkInfo()).toEqual({ row: "1", start: "0", text: "needle" });

  // Second occurrence on line index 1 (offset 7).
  fireEvent.click(screen.getByRole("button", { name: "下一个匹配项" }));
  expect(screen.getByText("2/3")).toBeTruthy();
  expect(currentMarkInfo()).toEqual({ row: "1", start: "7", text: "needle" });

  // Third occurrence on line index 2 (offset 7).
  fireEvent.click(screen.getByRole("button", { name: "下一个匹配项" }));
  expect(screen.getByText("3/3")).toBeTruthy();
  expect(currentMarkInfo()).toEqual({ row: "2", start: "7", text: "needle" });

  // Wrap around forward -> 1/3, backward -> 3/3 -> 2/3.
  fireEvent.click(screen.getByRole("button", { name: "下一个匹配项" }));
  expect(screen.getByText("1/3")).toBeTruthy();
  expect(currentMarkInfo()).toEqual({ row: "1", start: "0", text: "needle" });

  fireEvent.click(screen.getByRole("button", { name: "上一个匹配项" }));
  expect(screen.getByText("3/3")).toBeTruthy();
  expect(currentMarkInfo()).toEqual({ row: "2", start: "7", text: "needle" });

  fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
  expect(screen.getByText("2/3")).toBeTruthy();
  expect(currentMarkInfo()).toEqual({ row: "1", start: "7", text: "needle" });

  // Single-line multiple occurrences query ("same same") must show 1/2 -> 2/2 and update current offset.
  fireEvent.change(search, { target: { value: "same" } });
  expect(screen.getByText("1/2")).toBeTruthy();
  expect(currentMarkInfo()).toEqual({ row: "4", start: "0", text: "same" });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(screen.getByText("2/2")).toBeTruthy();
  expect(currentMarkInfo()).toEqual({ row: "4", start: "5", text: "same" });

  // FE-FILE-VIEWER-FIND-REFOCUS: click content body (moves focus to section), then press Cmd+F -> refocuses & selects query.
  fireEvent.change(search, { target: { value: "CONTROL" } });
  fireEvent.mouseDown(firstEl, { button: 0, composed: true });
  expect(document.activeElement).toBe(panel);
  fireEvent.keyDown(panel, { key: "f", metaKey: true });
  expect(document.activeElement).toBe(search);
  expect(search.value).toBe("CONTROL");
  expect(search.selectionStart).toBe(0);
  expect(search.selectionEnd).toBe("CONTROL".length);

  // Typing replacement works without losing find bar or escaping focus; Escape closes and Cmd+F reopens cleanly.
  fireEvent.change(search, { target: { value: "first" } });
  expect(screen.getByText("1/1")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "在文件中搜索" })).toBeNull();
  openFind(panel);
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "在文件中搜索" }));
  expect(useAppStore.getState().draft).toBe("keep-find-occurrence-draft");
});

it("W10UX-02: resolves exact filePath + startLine..endLine from shadow DOM selection and adds quote/edit to composer store", async () => {
  const { useSelectionQuoteStore, selectionQuoteOwnerKey } = await import("../../chat/selection-quote-store");
  const owner = { scopeId: "conversation:file-sel", conversationId: "file-sel", executionCwd: "/proj", browserRoot: "/proj" };
  useAppStore.setState({ conversationId: "file-sel" });
  useSelectionQuoteStore.getState().clearOwner(selectionQuoteOwnerKey("file-sel", null));
  mocks.preview.mockResolvedValue({
    path: "src/engine.ts",
    file_name: "engine.ts",
    content: "line one\nconst alpha = 1;\nconst beta = 2;\nline four\n",
    media_type: "text/plain",
    kind: "text",
    truncated: false,
  });

  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(0); return 1; });
  try {
    const id = useAppStore.getState().openWorkspaceFileTab(owner, "src/engine.ts");
    const view = render(<FileViewerPanel tabId={id} />);
    await findFileText("const alpha = 1;", view.container);

    const body = fileBody(view.container);
    const lines = body.querySelectorAll<HTMLElement>(".mc-file-viewer-line");
    expect(lines[1].dataset.lineNumber).toBe("2");
    expect(lines[2].dataset.lineNumber).toBe("3");

    const range = document.createRange();
    const startText = lines[1].querySelector("code")!.firstChild!;
    const endText = lines[2].querySelector("code")!.firstChild!;
    range.setStart(startText, 0);
    range.setEnd(endText, endText.textContent!.length);
    range.getBoundingClientRect = () => new DOMRect(160, 240, 220, 36);

    const shadowRoot = body.getRootNode() as ShadowRoot & { getSelection?: () => unknown };
    shadowRoot.getSelection = () => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "const alpha = 1;\nconst beta = 2;",
      getRangeAt: () => range,
      removeAllRanges: vi.fn(),
    });

    fireEvent.mouseUp(view.container.querySelector(".mc-file-viewer-content")!);

    const toolbar = await screen.findByRole("toolbar", { name: "选区操作" });
    expect(toolbar.getAttribute("data-selected-text-overlay")).toBe("file");
    expect(toolbar.textContent).toContain("engine.ts:2-3");
    expect(within(toolbar).getByRole("button", { name: "修改" })).toBeTruthy();

    fireEvent.click(within(toolbar).getByRole("button", { name: "添加到聊天" }));
    const quotes = useSelectionQuoteStore.getState().byOwner[selectionQuoteOwnerKey("file-sel", null)] ?? [];
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toMatchObject({
      kind: "file_quote",
      filePath: "src/engine.ts",
      startLine: 2,
      endLine: 3,
      text: "const alpha = 1;\nconst beta = 2;",
    });
  } finally {
    rafSpy.mockRestore();
    window.getSelection()?.removeAllRanges();
  }
});

it("W11UI-23 / W10FW7-04..06: supports Show/Hide changes stepper, Ctrl+G Go to Line, CSV table, GitHub URL without .git/config 403, LSP binding header + caret column + server-provided Calls filter + status pill, and TS/JS non-422 routing", async () => {
  const { buildGitHubBlobUrl, resolveGitHubRemoteFromDelivery } = await import("./github-links");
  const { classifyReferenceKind } = await import("./lsp-locations");
  const { parseDelimitedTable } = await import("../../lib/delimited-table");
  expect(buildGitHubBlobUrl({
    remoteUrl: "git@github.com:acme/minicode.git",
    branch: "main",
    relativePath: "src/app.ts",
    line: 42,
  })).toBe("https://github.com/acme/minicode/blob/main/src/app.ts#L42");
  expect(resolveGitHubRemoteFromDelivery({
    branch: "feat/demo",
    pull_request: { url: "https://github.com/acme/minicode/pull/99" },
  })).toBe("https://github.com/acme/minicode");
  expect(classifyReferenceKind("return computeScore(user)", "computeScore")).toBe("calls");
  expect(classifyReferenceKind("def computeScore(user):", "computeScore")).toBe("definition");
  expect(parseDelimitedTable("name,score\nBob,10\nAlice,25\n")).toEqual({
    headers: ["name", "score"],
    rows: [["Bob", "10"], ["Alice", "25"]],
  });

  // 1. CSV structured preview with sort, filter, and raw toggle
  const csvOwner = { scopeId: "conversation:csv-1", conversationId: "csv-1", executionCwd: "/proj", browserRoot: "/proj" };
  useAppStore.setState({ conversationId: "csv-1", draft: "" });
  mocks.preview.mockResolvedValue({
    path: "data/metrics.csv",
    file_name: "metrics.csv",
    content: "name,score\nBob,10\nAlice,25\n",
    media_type: "text/csv",
    kind: "text",
    truncated: false,
  });
  const csvTabId = useAppStore.getState().openWorkspaceFileTab(csvOwner, "data/metrics.csv");
  const csvView = render(<FileViewerPanel tabId={csvTabId} />);
  const tablePreview = await screen.findByTestId("file-viewer-csv-preview");
  expect(within(tablePreview).getByText("Alice")).toBeTruthy();
  fireEvent.change(within(tablePreview).getByRole("textbox", { name: "筛选表格行" }), { target: { value: "Alice" } });
  expect(within(tablePreview).queryByText("Bob")).toBeNull();
  fireEvent.click(within(tablePreview).getByRole("button", { name: "查看原文" }));
  expect(screen.queryByTestId("file-viewer-csv-preview")).toBeNull();
  csvView.unmount();

  // 2. Python code file: existing toolbar controls, Ctrl+G, binding token, exact column, and backend reference metadata.
  mocks.guessLanguage.mockImplementation((path: string) =>
    path.endsWith(".py") ? "python" : path.endsWith(".ts") ? "typescript" : "plaintext",
  );
  mocks.branches.mockResolvedValue({ is_git_repo: true, default_base_branch: "HEAD", current_branch: "main", branches: ["main"] });
  mocks.diff.mockResolvedValue({ diff: "@@ -1,2 +1,3 @@\n def compute_score(x):\n+    return compute_score(x)\n compute_score = 2\n" });
  mocks.preview.mockClear();
  mocks.preview.mockResolvedValue({
    path: "src/calc.py",
    file_name: "calc.py",
    content: "def compute_score(x):\n    return compute_score(x)\ncompute_score = 2\nprint(compute_score)\n",
    media_type: "text/plain",
    kind: "text",
    truncated: false,
  });
  const apiMod = await import("../../protocol/api");
  const seenLspRequests: Array<{ bindingToken: string | null; body: Record<string, unknown> }> = [];
  const lspFetchSpy = vi.spyOn(apiMod, "fetchWithTimeout").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/api/workspace/git/delivery")) {
      return new Response(JSON.stringify({
        is_git_repo: true,
        repo_root: "/proj",
        branch: "main",
        github: { host: "github.com", repository: "acme/minicode", branch: "main" },
      }), { status: 200 });
    }
    if (url.includes("/api/workspace/language/status")) {
      return new Response(JSON.stringify({ status: "ready", server_id: "pyright" }), { status: 200 });
    }
    if (url.includes("/api/workspace/language")) {
      const bindingToken = new Headers(init?.headers).get("x-minicode-window-binding-token");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenLspRequests.push({ bindingToken, body });
      const primaryDoc = Array.isArray(body.documents) ? (body.documents[0] as Record<string, unknown>) : undefined;
      if (primaryDoc?.language === "typescript") {
        return new Response(JSON.stringify({
          status: "success",
          result: [
            {
              uri: "file:///proj/src/helper.ts",
              range: { start: { line: 0, character: 16 }, end: { line: 0, character: 26 } },
              referenceType: "declaration",
              lineText: "export function formatUser(name: string) { return name; }",
            },
            {
              uri: "file:///proj/src/helper.ts",
              range: { start: { line: 1, character: 12 }, end: { line: 1, character: 22 } },
              referenceType: "call",
              lineText: "const out = formatUser('ada');",
            },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        status: "success",
        result: [
          { uri: "file:///proj/src/calc.py", range: { start: { line: 0, character: 4 }, end: { line: 0, character: 17 } } },
          { uri: "file:///proj/src/calc.py", range: { start: { line: 1, character: 11 }, end: { line: 1, character: 24 } } },
          { uri: "file:///proj/src/calc.py", range: { start: { line: 2, character: 0 }, end: { line: 2, character: 13 } } },
        ],
      }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });

  try {
    const codeTabId = useAppStore.getState().openWorkspaceFileTab(csvOwner, "src/calc.py");
    const codeView = render(<FileViewerPanel tabId={codeTabId} />);
    const stepper = await screen.findByTestId("file-viewer-change-stepper");
    expect(within(stepper).getByText("1/1")).toBeTruthy();
    expect(screen.getByTestId("file-viewer-lsp-status").getAttribute("data-lsp-status")).toBe("ready");
    fireEvent.click(within(stepper).getByRole("button", { name: "隐藏变更" }));
    expect(within(stepper).getByRole("button", { name: "显示变更" })).toBeTruthy();

    // Ctrl+G opens Go to Line dialog and jumps to line 3
    const panel = screen.getByRole("region", { name: "文件查看器：calc.py" });
    fireEvent.keyDown(panel, { key: "g", ctrlKey: true });
    const gotoDialog = screen.getByRole("dialog", { name: "转到行" });
    fireEvent.change(within(gotoDialog).getByRole("textbox", { name: "行号" }), { target: { value: "3" } });
    fireEvent.click(within(gotoDialog).getByRole("button", { name: "跳转" }));
    expect(screen.queryByRole("dialog", { name: "转到行" })).toBeNull();

    // Right-click `    return compute_score(x)` -> skips `return` keyword -> sends compute_score column + non-empty binding token
    const lines = fileBody(codeView.container).querySelectorAll(".mc-file-viewer-line");
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "查找所有引用" }));
    const lspPanel = await screen.findByTestId("file-viewer-lsp-panel");
    expect(within(lspPanel).queryAllByRole("tab")).toHaveLength(0);
    expect(lspPanel.querySelectorAll('[data-location-result="true"]')).toHaveLength(3);
    expect(seenLspRequests[0]?.bindingToken).toBeTruthy();
    expect(seenLspRequests[0]?.body.character).toBe(11);

    // Open line on GitHub resolves from delivery metadata and NEVER attempts to read `.git/config`
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "在 GitHub 上打开此行" }));
    await waitFor(() => {
      const requestedGitConfig = mocks.preview.mock.calls.some((call) => String(call[1]).includes(".git/config"));
      expect(requestedGitConfig).toBe(false);
    });

    // When LSP fails, Fix in chat populates composer draft
    lspFetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ disabled: true, disabled_reason: "pyright not installed" }), { status: 200 }));
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "转到定义" }));
    const fixBtn = await within(screen.getByTestId("file-viewer-lsp-panel")).findByRole("button", { name: "在聊天中修复" });
    fireEvent.click(fixBtn);
    expect(useAppStore.getState().draft).toContain("pyright not installed");
    codeView.unmount();

    // 3. TypeScript file routes to real backend semantic LSP `/api/workspace/language` (never text-search fake)
    const callsBeforeTs = seenLspRequests.length;
    mocks.preview.mockResolvedValue({
      path: "src/helper.ts",
      file_name: "helper.ts",
      content: "export function formatUser(name: string) { return name; }\nconst out = formatUser('ada');\n",
      media_type: "text/plain",
      kind: "text",
      truncated: false,
    });
    const tsTabId = useAppStore.getState().openWorkspaceFileTab(csvOwner, "src/helper.ts");
    const tsView = render(<FileViewerPanel tabId={tsTabId} />);
    await waitFor(() => expect(fileBody(tsView.container).querySelectorAll(".mc-file-viewer-line").length).toBe(3));
    const tsLines = fileBody(tsView.container).querySelectorAll(".mc-file-viewer-line");
    fireEvent.contextMenu(tsLines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "查找所有引用" }));
    const tsLspPanel = await screen.findByTestId("file-viewer-lsp-panel");
    fireEvent.click(within(tsLspPanel).getByRole("tab", { name: "调用" }));
    expect(within(tsLspPanel).getByRole("status").textContent).toBe("1 条结果");
    fireEvent.click(within(tsLspPanel).getByRole("tab", { name: "声明" }));
    expect(within(tsLspPanel).getByRole("status").textContent).toBe("1 条结果");
    expect(seenLspRequests.length).toBe(callsBeforeTs + 1);
    expect(seenLspRequests.at(-1)?.bindingToken).toBeTruthy();
    tsView.unmount();
  } finally {
    lspFetchSpy.mockRestore();
  }
});

it("switches an HTML preview in its own tab without changing other previews or the saved rich-view preference", async () => {
  const owner = { scopeId: "home:/proj", conversationId: null, executionCwd: "/proj", browserRoot: "/proj" };
  mocks.preview.mockImplementation(async (_, path) => ({ path, file_name: path, content: `<h1>${path}</h1>`,
    media_type: "text/html", kind: "text", truncated: false }));
  const open = (name: string) => useAppStore.getState().openWorkspaceFileTab(owner, name, name, undefined, { isPreview: true });
  const a = open("a.html"), b = open("b.htm");
  const tabs = useAppStore.getState().workspaceFileTabs;
  const viewA = render(<FileViewerPanel tabId={a} />);
  const viewB = render(<FileViewerPanel tabId={b} />);
  const button = (label: string) => within(viewA.container).getByRole("button", { name: label });
  const frame = await within(viewB.container).findByTitle("HTML 预览");
  await within(viewA.container).findByTitle("HTML 预览");
  expect(viewA.container.querySelector(".mc-file-browser-header")?.getAttribute("data-viewer-density")).toBe("compact");
  const toggle = button("查看源代码");
  fireEvent.click(toggle);
  expect(await findFileText("<h1>a.html</h1>", viewA.container)).toBeTruthy();
  expect(button("查看预览")).toBe(toggle);
  expect(within(viewA.container).queryByTitle("HTML 预览")).toBeNull();
  expect(within(viewB.container).getByTitle("HTML 预览")).toBe(frame);
  viewA.rerender(<FileViewerPanel tabId={a} active={false} />);
  viewA.rerender(<FileViewerPanel tabId={a} />);
  fireEvent.click(button("查看预览"));
  const iframe = within(viewA.container).getByTitle("HTML 预览");
  expect(iframe.getAttribute("sandbox")).toBe("");
  expect(iframe.getAttribute("srcdoc")).toBe("<h1>a.html</h1>");
  expect(localStorage.getItem("fileViewerRichPreview.1")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ workspaceFileTabs: tabs, draft: "unsent" });
  expect(mocks.preview).toHaveBeenCalledTimes(2);
  expect(mocks.external).not.toHaveBeenCalled();
});

it("opens and reopens ordinary HTML tabs rendered even with rich Markdown disabled, and copies the file in either mode", async () => {
  const owner = { scopeId: "home:/proj", conversationId: null, executionCwd: "/proj", browserRoot: "/proj" };
  const path = "panel-source.html", contents = "<h1>Title</h1>\r\n<p>原文</p>\r\n";
  localStorage.setItem("fileViewerRichPreview.1", "false");
  mocks.branches.mockResolvedValue(gitBranches());
  mocks.preview.mockResolvedValue({ path, file_name: path, content: contents, media_type: "text/html", kind: "text", truncated: false });
  mocks.original.mockResolvedValue({ text: async () => contents });
  const open = () => useAppStore.getState().openWorkspaceFileTab(owner, path);
  const id = open();
  const view = render(<FileViewerPanel tabId={id} />);
  const copy = async (mode: "preview" | "source") => {
    const group = within(screen.getByRole("group", { name: "预览控件" }));
    const toggle = group.getByRole("button", { name: mode === "preview" ? "查看源代码" : "查看预览" });
    const options = group.getByRole("button", { name: "文件查看选项" });
    expect(group.getAllByRole("button")).toEqual([toggle, options]);
    fireEvent.click(options);
    expect(options.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("menuitemcheckbox", { name: "渲染预览" })).toBeNull();
    expect(screen.queryAllByRole("menuitemcheckbox", { name: "自动换行" })).toHaveLength(mode === "preview" ? 0 : 1);
    expect(screen.queryAllByRole("menuitemcheckbox", { name: "Git 逐行追溯" })).toHaveLength(mode === "preview" ? 0 : 1);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制文件内容" }));
    expect(options.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledTimes(mode === "preview" ? 1 : 2));
    expect(mocks.copy).toHaveBeenLastCalledWith(contents, "文件内容", "文件内容已复制。");
    expect(mocks.original).toHaveBeenLastCalledWith(owner, path, undefined);
  };
  const frame = await screen.findByTitle("HTML 预览");
  expect(frame.getAttribute("srcdoc")).toBe(contents);
  await copy("preview");
  expect(screen.getByTitle("HTML 预览")).toBe(frame);
  fireEvent.click(screen.getByRole("button", { name: "查看源代码" }));
  await findFileText("<p>原文</p>");
  await copy("source");
  expect(screen.getByRole("button", { name: "查看预览" })).toBeTruthy();
  act(() => useAppStore.getState().closeWorkspaceFileTab(id));
  expect(view.container.querySelector(".mc-file-viewer")).toBeNull();
  const next = open();
  expect(next).not.toBe(id);
  view.rerender(<FileViewerPanel tabId={next} />);
  expect((await screen.findByTitle("HTML 预览")).getAttribute("sandbox")).toBe("");
  expect(localStorage.getItem("fileViewerRichPreview.1")).toBe("false");
  expect(useAppStore.getState().draft).toBe("unsent");
});

it("resolves negative line numbers in Markdown source and lets the viewer return to rich preview", async () => {
  const owner = { scopeId: "home:/proj", conversationId: null, executionCwd: "/proj", browserRoot: "/proj" };
  mocks.preview.mockResolvedValue({ path: "x.md", file_name: "x.md", content: "# Report\n\nLast",
    media_type: "text/markdown", kind: "document", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "x.md", undefined, undefined, { isPreview: true });
  render(<FileViewerPanel tabId={id} />);
  expect(await screen.findByRole("heading", { name: "Report" })).toBeTruthy();
  openFind(document.querySelector<HTMLElement>(".mc-file-viewer")!);
  fireEvent.change(screen.getByRole("textbox", { name: "在文件中搜索" }), { target: { value: "Report" } });
  for (const [input, target] of [[" -1 ", "3"], ["-2", "2"], ["-999", "1"], ["999", "3"]]) {
    fireEvent.click(screen.getByRole("button", { name: "转到行 (Ctrl+G)" }));
    expect(screen.queryByRole("textbox", { name: "在文件中搜索" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "行号" }), { target: { value: input } });
    fireEvent.click(screen.getByRole("button", { name: "跳转" }));
    expect(fileBody().querySelector('[data-jump-target="true"]')?.getAttribute("data-line-number")).toBe(target);
    if (input === " -1 ") expect(localStorage.getItem("fileViewerRichPreview.1")).toBeNull();
    toggleRichView(true);
    expect(screen.getByRole("heading", { name: "Report" })).toBeTruthy();
  }
});

it("keeps HTML rendered on cancelled navigation and reveals the selected source line on submit", async () => {
  const owner = { scopeId: "home:/proj", conversationId: null, executionCwd: "/proj", browserRoot: "/proj" };
  mocks.preview.mockResolvedValue({ path: "x.html", file_name: "x.html", content: "<p>top</p>\n<p>target</p>",
    media_type: "text/html", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "x.html", undefined, undefined, { isPreview: true });
  render(<FileViewerPanel tabId={id} />);
  const frame = await screen.findByTitle("HTML 预览");
  const goToLine = screen.getByRole("button", { name: "转到行 (Ctrl+G)" });
  fireEvent.click(goToLine);
  fireEvent.click(screen.getByRole("button", { name: "跳转" }));
  expect(screen.getByTitle("HTML 预览")).toBe(frame);
  const input = screen.getByRole("textbox", { name: "行号" });
  expect(input.getAttribute("aria-invalid")).toBe("true");
  for (const value of ["0", "2.5", "2abc", "9007199254740992"]) {
    fireEvent.change(input, { target: { value } });
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "跳转" }));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input.getAttribute("aria-errormessage")!)?.textContent).toBe("请输入有效的整数行号");
    expect(screen.getByTitle("HTML 预览")).toBe(frame);
  }
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.getByTitle("HTML 预览")).toBe(frame);
  fireEvent.click(goToLine);
  expect((screen.getByRole("textbox", { name: "行号" }) as HTMLInputElement).value).toBe("");
  expect(screen.getByRole("textbox", { name: "行号" }).hasAttribute("aria-invalid")).toBe(false);
  fireEvent.change(screen.getByRole("textbox", { name: "行号" }), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "跳转" }));
  expect(screen.queryByTitle("HTML 预览")).toBeNull();
  expect(fileBody().querySelector('[data-jump-target="true"]')?.getAttribute("data-line-number")).toBe("2");
  fireEvent.click(screen.getByRole("button", { name: "查看预览" }));
  expect(screen.getByTitle("HTML 预览").getAttribute("sandbox")).toBe("");
  expect(localStorage.getItem("fileViewerRichPreview.1")).toBeNull();
});

it("keeps a line reveal in HTML source mode and never renders the document in place of the target", async () => {
  const owner = { scopeId: "home:/proj", conversationId: null, executionCwd: "/proj", browserRoot: "/proj" };
  mocks.preview.mockResolvedValue({ path: "x.html", file_name: "x.html", content: "<p>top</p>\n<p>target</p>",
    media_type: "text/html", kind: "text", truncated: false });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "x.html", "x.html", 2, { isPreview: true });
  render(<FileViewerPanel tabId={id} />);
  await waitFor(() => expect(mocks.preview).toHaveBeenCalled());
  expect(screen.queryByTitle("HTML 预览")).toBeNull();
  expect(screen.queryByRole("button", { name: /查看源代码|查看预览/ })).toBeNull();
  expect(await findFileText("<p>target</p>")).toBeTruthy();
});

it("inherits active-line blame across source tabs until the viewer stores its own value", async () => {
  const owner = { scopeId: "home:/repo", conversationId: null, executionCwd: "/repo", browserRoot: "/repo" };
  mocks.branches.mockResolvedValue(gitBranches());
  localStorage.setItem("git-active-line-blame-enabled", "true");
  const api = await import("../../protocol/api");
  const requests = vi.spyOn(api, "fetchWithTimeout").mockImplementation(async () => new Response(JSON.stringify({ available: false, lines: [] })));
  for (const file of ["one.ts", "two.ts"]) {
    const id = useAppStore.getState().openWorkspaceFileTab(owner, file);
    const view = render(<FileViewerPanel tabId={id} />);
    await findFileText('saved ' + file, view.container);
    fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
    const toggle = await screen.findByRole("menuitemcheckbox", { name: "Git 逐行追溯", checked: file === "one.ts" });
    if (file === "one.ts") {
      expect(localStorage.getItem("fileSourceGitBlame")).toBeNull();
      fireEvent.click(toggle);
      expect(localStorage.getItem("fileSourceGitBlame")).toBe("false");
      expect(localStorage.getItem("git-active-line-blame-enabled")).toBe("true");
    }
    view.unmount();
  }
  const reads = requests.mock.calls.map(([url]) => new URL(String(url))).filter(url => url.pathname.endsWith("/git/blame"));
  expect(reads.map(url => url.searchParams.get("file"))).toEqual(["one.ts"]);
});

it("FE8-07: supports sandboxed HTML preview, persisted rich-view preference, Git Blame annotations, and HexBinaryViewer reuse", async () => {
  const apiMod = await import("../../protocol/api");
  const owner = { scopeId: "conversation:fe8-07", conversationId: "fe8-07", executionCwd: "/proj", browserRoot: "/proj" };
  useAppStore.setState({ conversationId: "fe8-07", draft: "" });

  // 1. HTML uses its tab control. Markdown keeps the rich view preference across remounts.
  mocks.preview.mockResolvedValue({
    path: "preview.html",
    file_name: "preview.html",
    content: "<h1>Hello Sandbox</h1><script>window.__xss=1</script>",
    media_type: "text/html",
    kind: "text",
    truncated: false,
  });
  const htmlTab = useAppStore.getState().openWorkspaceFileTab(owner, "preview.html");
  const htmlView = render(<FileViewerPanel tabId={htmlTab} />);
  fireEvent.click(await screen.findByRole("button", { name: "查看源代码" }));
  await findFileText("<h1>Hello Sandbox</h1><script>window.__xss=1</script>", htmlView.container);
  fireEvent.click(screen.getByRole("button", { name: "查看预览" }));
  const iframe = await screen.findByTestId("file-viewer-html-preview") as HTMLIFrameElement;
  expect(iframe.getAttribute("sandbox")).toBe("");
  expect(iframe.getAttribute("srcdoc")).toContain("Hello Sandbox");
  expect(localStorage.getItem("fileViewerRichPreview.1")).toBeNull();
  htmlView.unmount();

  const htmlTab2 = useAppStore.getState().openWorkspaceFileTab(owner, "preview2.html");
  const htmlView2 = render(<FileViewerPanel tabId={htmlTab2} />);
  expect(await screen.findByTestId("file-viewer-html-preview")).toBeTruthy();
  htmlView2.unmount();

  mocks.preview.mockImplementation(async (_, path) => ({ path, file_name: path, content: "# Persisted",
    media_type: "text/markdown", kind: "document", truncated: false }));
  const markdown = render(<FileViewerPanel tabId={useAppStore.getState().openWorkspaceFileTab(owner, "one.md")} />);
  await findFileText("# Persisted");
  toggleRichView(true);
  expect(localStorage.getItem("fileViewerRichPreview.1")).toBe("true");
  markdown.unmount();
  const nextMarkdown = render(<FileViewerPanel tabId={useAppStore.getState().openWorkspaceFileTab(owner, "two.md")} />);
  await screen.findByRole("heading", { name: "Persisted" });
  toggleRichView(false);
  expect(localStorage.getItem("fileViewerRichPreview.1")).toBe("false");
  nextMarkdown.unmount();

  // 2. Git Blame view toggle fetches /api/workspace/git/blame and renders line gutter annotations
  mocks.branches.mockResolvedValue(gitBranches("main"));
  mocks.preview.mockResolvedValue({
    path: "src/blamed.ts",
    file_name: "blamed.ts",
    content: "const a = 1;\nconst b = 2;\n",
    media_type: "text/plain",
    kind: "text",
    truncated: false,
  });
  const fetchSpy = vi.spyOn(apiMod, "fetchWithTimeout").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/api/workspace/git/blame")) {
      return new Response(JSON.stringify({
        available: true,
        lines: [
          { line: 1, sha: "abcdef123456", short_sha: "abcdef1", author: "Ada", author_time: Math.floor(Date.now() / 1000) - 120, summary: "init", uncommitted: false },
          { line: 2, sha: "0000000", short_sha: "0000000", author: "Not Committed Yet", author_time: 0, summary: "", uncommitted: true },
        ],
      }), { status: 200 });
    }
    if (url.includes("/api/workspace/hex")) {
      return new Response(JSON.stringify({
        offset: 0,
        size_bytes: 4,
        bytes_b64: btoa("TEST"),
      }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });
  try {
    const blameTab = useAppStore.getState().openWorkspaceFileTab(owner, "src/blamed.ts");
    const blameView = render(<FileViewerPanel tabId={blameTab} />);
    await findFileText("const a = 1;", blameView.container);
    fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
    const toggle = screen.getByRole("menuitemcheckbox", { name: "Git 逐行追溯", checked: false });
    expect(screen.getAllByRole("menuitemcheckbox").at(-1)).toBe(toggle);
    expect(toggle.querySelector('[data-source-icon="clock-arrow-rotate-counterclockwise-light-16"]')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(localStorage.getItem("fileSourceGitBlame")).toBe("true");
    await waitFor(() => expect(fileBody(blameView.container).querySelectorAll('[data-file-blame="true"]')).toHaveLength(2));
    // Keep the gutter aligned for the trailing empty row without attributing it to Git.
    const trailingGutter = fileBody(blameView.container).querySelector('[data-line-number="3"] .mc-file-viewer-blame');
    expect(trailingGutter?.getAttribute("aria-hidden")).toBe("true");
    expect(trailingGutter?.textContent).toBe("");
    expect(fileBody(blameView.container).textContent).toContain("Ada · abcdef1");
    fireEvent.click(screen.getByRole("button", { name: "文件查看选项" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Git 逐行追溯", checked: true }));
    expect(fileBody(blameView.container).querySelectorAll('[data-file-blame="true"]')).toHaveLength(0);
    expect(localStorage.getItem("fileSourceGitBlame")).toBe("false");
    blameView.unmount();

    // 3. Binary file reuses HexBinaryViewer
    mocks.branches.mockResolvedValue({ is_git_repo: false, current_branch: null, default_base_branch: null, branches: [], commits: [] });
    mocks.preview.mockResolvedValue({
      path: "firmware.bin",
      file_name: "firmware.bin",
      content: "",
      media_type: "application/octet-stream",
      kind: "binary",
      truncated: false,
    });
    const binTab = useAppStore.getState().openWorkspaceFileTab(owner, "firmware.bin");
    const binView = render(<FileViewerPanel tabId={binTab} />);
    await waitFor(() => expect(binView.container.textContent).toContain("54455354"));
    expect(binView.container.textContent).toContain("TEST");
    binView.unmount();
  } finally {
    fetchSpy.mockRestore();
  }
});

it("W14B-HOLD-02: integrates FileViewerPanel Shadow DOM search with unified ChatSearch without rendering a duplicate find bar", async () => {
  const { ChatSearch } = await import("../../chat/ChatSearch");
  const searchOwner = { scopeId: "conversation:c-search", conversationId: "c-search", executionCwd: "/workspace", browserRoot: "/workspace" };
  mocks.branches.mockResolvedValue({ is_git_repo: false, current_branch: null, default_base_branch: null, branches: [], commits: [] });
  mocks.preview.mockResolvedValue({
    path: "src/search-target.ts",
    file_name: "search-target.ts",
    content: "const alpha = 1;\nconst beta = alpha + alpha;\n",
    media_type: "text/typescript",
    kind: "code",
    truncated: false,
  });
  const tabId = useAppStore.getState().openWorkspaceFileTab(searchOwner, "src/search-target.ts");
  useAppStore.setState({ rightPanelOpen: true, rightStackTab: `file:${tabId}` });
  const chatContainerRef = { current: document.createElement("div") };
  const view = render(
    <>
      <ChatSearch containerRef={chatContainerRef} onClose={() => {}} />
      <FileViewerPanel tabId={tabId} active />
    </>,
  );
  await waitFor(() => expect(fileBody(view.container).textContent).toContain("const alpha = 1;"));

  const filePill = document.querySelector<HTMLButtonElement>('[data-search-scope-pill="file"]');
  expect(filePill).toBeTruthy();
  fireEvent.click(filePill!);
  fireEvent.change(screen.getByLabelText("搜索对话内容"), { target: { value: "alpha" } });

  // Single find bar only: FileViewerPanel's internal .mc-file-viewer-find must NOT render.
  expect(view.container.querySelector(".mc-file-viewer-find")).toBeNull();
  await waitFor(() => expect(screen.getByText("1 个结果，共 3 个结果")).toBeTruthy());

  // Next match advances real Shadow DOM match ordinal.
  fireEvent.click(screen.getByRole("button", { name: "下一个匹配项" }));
  await waitFor(() => expect(screen.getByText("2 个结果，共 3 个结果")).toBeTruthy());

  view.unmount();
});

it("AUDIT261205-FE-008: reflects real TS/JS language server status and surfaces unavailable/typeDefinition/implementation without text-search fallback", async () => {
  const apiMod = await import("../../protocol/api");
  const openWorkspace = await import("../../workspace/open-workspace-folder");
  const openSourceSpy = vi.spyOn(openWorkspace, "openWorkspaceSourceFile").mockImplementation(() => {});
  const owner = { scopeId: "conversation:fe008", conversationId: "fe008", executionCwd: "/proj", browserRoot: "/proj" };
  useAppStore.setState({ conversationId: "fe008", draft: "" });
  mocks.guessLanguage.mockImplementation((path: string) => (path.endsWith(".ts") ? "typescript" : "plaintext"));
  mocks.preview.mockResolvedValue({
    path: "src/app.ts",
    file_name: "app.ts",
    content: 'import { User, Greeter } from "./lib";\nconst user: User = { id: "1" };\nlet g: Greeter;\n',
    media_type: "text/plain",
    kind: "text",
    truncated: false,
  });

  const postedMethods: string[] = [];
  let serverAvailable = false;
  const fetchSpy = vi.spyOn(apiMod, "fetchWithTimeout").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes("/api/workspace/language/status")) {
      return new Response(
        JSON.stringify(
          serverAvailable
            ? { status: "ready", server_id: "typescript-language-server", backend_kind: "tsserver" }
            : { status: "unavailable", reason: "server_not_installed", server_id: "typescript-language-server" },
        ),
        { status: 200 },
      );
    }
    if (url.includes("/api/workspace/language")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      postedMethods.push(String(body.method ?? ""));
      if (!serverAvailable) {
        return new Response(
          JSON.stringify({ detail: { code: "editor.language_unavailable", status: "unavailable", message: "TS language server not installed" } }),
          { status: 503 },
        );
      }
      if (body.method === "typeDefinition") {
        return new Response(
          JSON.stringify({
            status: "success",
            result: [{ uri: "file:///proj/src/lib.ts", range: { start: { line: 0, character: 17 }, end: { line: 0, character: 21 } } }],
          }),
          { status: 200 },
        );
      }
      if (body.method === "implementation") {
        return new Response(
          JSON.stringify({
            status: "success",
            result: [{ uri: "file:///proj/src/lib.ts", range: { start: { line: 2, character: 13 }, end: { line: 2, character: 27 } } }],
          }),
          { status: 200 },
        );
      }
    }
    return new Response("{}", { status: 200 });
  });

  try {
    const tabId = useAppStore.getState().openWorkspaceFileTab(owner, "src/app.ts");
    const view = render(<FileViewerPanel tabId={tabId} />);
    await waitFor(() => expect(fileBody(view.container).querySelectorAll(".mc-file-viewer-line").length).toBe(4));
    // Clicking Go to Type Definition while unavailable reports real failure and NEVER opens a guessed target
    const lines = fileBody(view.container).querySelectorAll(".mc-file-viewer-line");
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "转到类型定义" }));
    const errPanel = await screen.findByTestId("file-viewer-lsp-panel");
    expect(errPanel.getAttribute("data-lsp-query-status")).toBe("unavailable");
    expect(errPanel.textContent).toContain("TS language server not installed");
    expect(openSourceSpy).not.toHaveBeenCalled();

    // Once real TS server is available, typeDefinition and implementation jump directly to lib.ts semantic targets
    serverAvailable = true;
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "转到类型定义" }));
    await waitFor(() => expect(openSourceSpy).toHaveBeenCalledWith("/proj/src/lib.ts", "/proj", 1));

    fireEvent.contextMenu(lines[2]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "转到实现" }));
    await waitFor(() => expect(openSourceSpy).toHaveBeenCalledWith("/proj/src/lib.ts", "/proj", 3));
    expect(postedMethods).toEqual(["typeDefinition", "typeDefinition", "implementation"]);
    view.unmount();
  } finally {
    fetchSpy.mockRestore();
    openSourceSpy.mockRestore();
  }
});

it("AUDIT261205-FE-009: invalidates late navigation responses on close, newer query B, and file switch without reopening panel or triggering stale jumps", async () => {
  const apiMod = await import("../../protocol/api");
  const openWorkspace = await import("../../workspace/open-workspace-folder");
  const openSourceSpy = vi.spyOn(openWorkspace, "openWorkspaceSourceFile").mockImplementation(() => {});
  const owner = { scopeId: "conversation:fe009", conversationId: "fe009", executionCwd: "/proj", browserRoot: "/proj" };
  useAppStore.setState({ conversationId: "fe009", draft: "" });
  mocks.guessLanguage.mockImplementation((path: string) => (path.endsWith(".py") ? "python" : "plaintext"));
  mocks.preview.mockImplementation(async (_owner, path: string) => ({
    path,
    file_name: path.split("/").pop() || path,
    content: path.endsWith("b.py")
      ? "def other_fn():\n    return 2\n"
      : "def alpha():\n    return alpha()\n    return beta()\n",
    media_type: "text/plain",
    kind: "text",
    truncated: false,
  }));

  type DeferredRequest = {
    method: string;
    signal?: AbortSignal;
    resolve: (res: Response) => void;
  };
  const pending: DeferredRequest[] = [];
  const fetchSpy = vi.spyOn(apiMod, "fetchWithTimeout").mockImplementation((input, init) => {
    const url = String(input);
    if (url.includes("/api/workspace/language/status")) {
      return Promise.resolve(new Response(JSON.stringify({ status: "ready" }), { status: 200 }));
    }
    if (url.includes("/api/workspace/language")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      return new Promise<Response>((resolve) => {
        pending.push({ method: String(body.method ?? ""), signal: init?.signal ?? undefined, resolve });
      });
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  });

  try {
    const tabId = useAppStore.getState().openWorkspaceFileTab(owner, "src/a.py");
    const view = render(<FileViewerPanel tabId={tabId} />);
    await waitFor(() => expect(fileBody(view.container).querySelectorAll(".mc-file-viewer-line").length).toBe(4));
    const lines = fileBody(view.container).querySelectorAll(".mc-file-viewer-line");

    // 1. Slow query A -> Close panel -> A resolves with single cross-file definition -> MUST NOT reopen panel or jump
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "转到定义" }));
    const panelA = await screen.findByTestId("file-viewer-lsp-panel");
    expect(pending).toHaveLength(1);
    fireEvent.click(within(panelA).getByRole("button", { name: "关闭代码导航" }));
    expect(screen.queryByTestId("file-viewer-lsp-panel")).toBeNull();
    expect(pending[0].signal?.aborted).toBe(true);
    await act(async () => {
      pending[0].resolve(
        new Response(
          JSON.stringify({
            status: "success",
            result: [{ uri: "file:///proj/src/stale_a.py", range: { start: { line: 4, character: 0 }, end: { line: 4, character: 5 } } }],
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
    });
    expect(screen.queryByTestId("file-viewer-lsp-panel")).toBeNull();
    expect(openSourceSpy).not.toHaveBeenCalled();

    // 2. Slow query A -> Fast query B completes first -> Late A resolves (single jump) -> B stays intact, NO jump from A
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "转到定义" }));
    expect(pending).toHaveLength(2);
    const reqSlowA = pending[1];

    fireEvent.contextMenu(lines[2]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "查找所有引用" }));
    expect(pending).toHaveLength(3);
    const reqFastB = pending[2];
    expect(reqSlowA.signal?.aborted).toBe(true);

    await act(async () => {
      reqFastB.resolve(
        new Response(
          JSON.stringify({
            status: "success",
            capabilities: { referenceTypeOrder: ["call"] },
            result: [
              { uri: "file:///proj/src/a.py", range: { start: { line: 0, character: 4 }, end: { line: 0, character: 8 } }, referenceType: "definition" },
              { uri: "file:///proj/src/a.py", range: { start: { line: 2, character: 11 }, end: { line: 2, character: 15 } }, referenceType: "call" },
            ],
          }),
          { status: 200 },
        ),
      );
    });
    const panelB = await screen.findByTestId("file-viewer-lsp-panel");
    expect(panelB.textContent).toContain("beta");
    fireEvent.click(within(panelB).getByRole("tab", { name: "调用" }));
    expect(within(panelB).getByRole("status").textContent).toBe("1 条结果");

    await act(async () => {
      reqSlowA.resolve(
        new Response(
          JSON.stringify({
            status: "success",
            capabilities: { referenceTypeOrder: ["definition"] },
            result: [{ uri: "file:///proj/src/stale_override.py", range: { start: { line: 9, character: 0 }, end: { line: 9, character: 5 } } }],
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
    });
    expect(screen.getByTestId("file-viewer-lsp-panel").textContent).toContain("beta");
    expect(within(panelB).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["全部", "调用", "定义"]);
    expect(openSourceSpy).not.toHaveBeenCalled();

    // 3. Slow query C (single definition) -> Tab file path switches to src/b.py -> Late C resolves -> NO jump & NO reopen
    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "转到定义" }));
    expect(pending).toHaveLength(4);
    const reqSwitchC = pending[3];

    act(() => {
      useAppStore.setState((state) => ({
        workspaceFileTabs: state.workspaceFileTabs.map((t) =>
          t.id === tabId ? { ...t, path: "src/b.py", title: "b.py" } : t,
        ),
      }));
    });
    await waitFor(() => expect(screen.queryByTestId("file-viewer-lsp-panel")).toBeNull());
    expect(reqSwitchC.signal?.aborted).toBe(true);

    await act(async () => {
      reqSwitchC.resolve(
        new Response(
          JSON.stringify({
            status: "success",
            result: [{ uri: "file:///proj/src/stale_file_switch.py", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } } }],
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
    });
    expect(screen.queryByTestId("file-viewer-lsp-panel")).toBeNull();
    expect(openSourceSpy).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    fetchSpy.mockRestore();
    openSourceSpy.mockRestore();
  }
});

it("AUDIT261205-FE-010: loads real cross-file code previews with highlights and accurate definition/write/calls/unavailable classification in FileViewerPanel", async () => {
  const apiMod = await import("../../protocol/api");
  const owner = { scopeId: "conversation:fe010", conversationId: "fe010", executionCwd: "/proj", browserRoot: "/proj" };
  useAppStore.setState({ conversationId: "fe010", draft: "" });
  mocks.guessLanguage.mockImplementation((path: string) => (path.endsWith(".py") ? "python" : "plaintext"));
  mocks.preview.mockImplementation(async (_owner, path: string) => {
    if (path.endsWith("main.py")) {
      return {
        path: "src/main.py",
        file_name: "main.py",
        content: "from other import compute_total\nresult = compute_total(items)\n",
        media_type: "text/plain",
        kind: "text",
        truncated: false,
      };
    }
    if (path.endsWith("other.py")) {
      return {
        path: "src/other.py",
        file_name: "other.py",
        content: "def compute_total(items):\n    return sum(items)\ncompute_total = wrap(compute_total)\nvalue = compute_total(items)\n",
        media_type: "text/plain",
        kind: "text",
        truncated: false,
      };
    }
    throw new Error("File unreadable");
  });

  const fetchSpy = vi.spyOn(apiMod, "fetchWithTimeout").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/api/workspace/language/status")) {
      return new Response(JSON.stringify({ status: "ready" }), { status: 200 });
    }
    if (url.includes("/api/workspace/language")) {
      return new Response(
        JSON.stringify({
          status: "success",
          result: [
            { uri: "file:///proj/src/other.py", range: { start: { line: 0, character: 4 }, end: { line: 0, character: 17 } } },
            { uri: "file:///proj/src/other.py", range: { start: { line: 2, character: 0 }, end: { line: 2, character: 13 } } },
            { uri: "file:///proj/src/other.py", range: { start: { line: 3, character: 8 }, end: { line: 3, character: 21 } } },
            { uri: "file:///proj/src/broken.py", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 13 } } },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 200 });
  });

  try {
    const tabId = useAppStore.getState().openWorkspaceFileTab(owner, "src/main.py");
    const view = render(<FileViewerPanel tabId={tabId} />);
    await waitFor(() => expect(fileBody(view.container).querySelectorAll(".mc-file-viewer-line").length).toBe(3));
    const lines = fileBody(view.container).querySelectorAll(".mc-file-viewer-line");

    fireEvent.contextMenu(lines[1]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "查找所有引用" }));
    const lspPanel = await screen.findByTestId("file-viewer-lsp-panel");

    // Wait for cross-file previews to finish hydrating; Python LSP omits referenceType so FE-035 renders 0 fabricated filter tabs
    await waitFor(() => expect(lspPanel.textContent).toContain("def compute_total(items):"));
    expect(within(lspPanel).queryAllByRole("tab")).toHaveLength(0);

    // Real code lines rendered instead of duplicated `other.py:4` path strings
    expect(lspPanel.textContent).toContain("def compute_total(items):");
    expect(lspPanel.textContent).toContain("value = compute_total(items)");
    expect(lspPanel.textContent).toContain("预览不可用");
    const marks = lspPanel.querySelectorAll("mark.mc-file-viewer-lsp-match");
    expect(marks).toHaveLength(3);
    view.unmount();
  } finally {
    fetchSpy.mockRestore();
  }
});

it.each([
  ["xlsx", "document", "spreadsheet"],
  ["pptx", "presentation", "presentation"],
])("opens parsed %s previews with the original bytes and keeps the text preview", async (ext, kind, artifactType) => {
  const { closeArtifactEditor, getArtifactEditorRoute } = await import("../../lib/artifact-editor-navigation");
  const path = "report." + ext;
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  mocks.preview.mockResolvedValue({ path, file_name: path, kind, media_type: "application/octet-stream", content: "parsed text", truncated: true });
  mocks.original.mockResolvedValue({ arrayBuffer: async () => new Uint8Array([80, 75, 3]).buffer });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, path);
  render(<FileViewerPanel tabId={id} active />);
  await findFileText("parsed text");
  try {
    fireEvent.click(screen.getByTestId("file-viewer-open-rich-editor"));
    await waitFor(() => expect(getArtifactEditorRoute()).toMatchObject({ open: true, artifactType, filePath: "/project/" + path,
      sourceFormat: ext, sourceBytesBase64: "UEsD" }));
  } finally { closeArtifactEditor(); }
});

it.each([
  ["xlsx", "binary", false],
  ["pptx", "binary", false],
  ["csv", "text", false],
  ["tsv", "text", true],
] as const)("keeps Git %s previews separate from the writable workspace file", async (ext, kind, truncated) => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const path = "report." + ext;
  const preview = { path, file_name: path, kind, media_type: kind === "binary" ? "application/octet-stream" : "text/plain",
    content: "a,b", truncated };
  mocks.preview.mockResolvedValue(preview);
  mocks.comparisonPreview.mockResolvedValue(preview);
  const id = useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, undefined, { transient: true });
  render(<FileViewerPanel tabId={id} active />);
  const { closeArtifactEditor, getArtifactEditorRoute } = await import("../../lib/artifact-editor-navigation");
  let finish!: () => void;
  mocks.original.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ arrayBuffer: async () => new ArrayBuffer(1), text: async () => "a,b" });
  }));
  const edit = await screen.findByTestId("file-viewer-open-rich-editor");
  fireEvent.click(edit);
  act(() => { useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, undefined,
    { transient: true, comparisonTarget: { source: "staged" } }); });
  await waitFor(() => expect(mocks.comparisonPreview).toHaveBeenCalled());
  if (kind === "binary") await screen.findByText("以十六进制查看");
  else await screen.findByTestId("file-viewer-csv-preview");
  expect(screen.queryByTestId("file-viewer-open-rich-editor")).toBeNull();
  try {
    await act(async () => { finish(); });
    expect(getArtifactEditorRoute().open).toBe(false);
  } finally { closeArtifactEditor(); }
});

it.each(["csv", "tsv"] as const)("uses the current %s bytes for both import and save conflict detection", async ext => {
  const { closeArtifactEditor, getArtifactEditorRoute } = await import("../../lib/artifact-editor-navigation");
  const path = "report." + ext;
  const owner = { scopeId: ext === "csv" ? "home:/project" : "conversation:file-source",
    conversationId: ext === "csv" ? null : "file-source", executionCwd: "/project", browserRoot: "/project" };
  const delimiter = ext === "tsv" ? "\t" : ",";
  const current = "new" + delimiter + "value\r\n";
  mocks.preview.mockResolvedValue({ path, file_name: path, kind: "text", media_type: "text/plain",
    content: "old" + delimiter + "value", truncated: ext === "tsv" });
  mocks.original.mockResolvedValue({ arrayBuffer: async () => new TextEncoder().encode(current).buffer, text: async () => current });
  const id = useAppStore.getState().openWorkspaceFileTab(owner, path);
  render(<FileViewerPanel tabId={id} active />);
  try {
    fireEvent.click(await screen.findByTestId("file-viewer-open-rich-editor"));
    await waitFor(() => expect(getArtifactEditorRoute()).toMatchObject({ open: true, filePath: "/project/" + path,
      sourceFormat: ext, delimiter, sourceBytesBase64: btoa(current), initialCsvContent: undefined,
      workspaceOwner: ext === "csv" ? null : { session_id: "file-viewer-session", conversation_id: "file-source" } }));
  } finally { closeArtifactEditor(); }
});

it.each([
  { selection: { source: "staged" as const }, isDeleted: false },
  { selection: { source: "commit" as const, commitSha: "historical" }, isDeleted: true },
])("pages through the selected $selection.source binary without reading the working tree", async ({ selection, isDeleted }) => {
  const owner = { scopeId: "home:/project", conversationId: null, executionCwd: "/project", browserRoot: "/project" };
  const path = "firmware.bin";
  mocks.comparisonPreview.mockResolvedValue({ path, file_name: path, content: "", media_type: "application/octet-stream", kind: "binary", truncated: false });
  mocks.comparisonOriginal.mockResolvedValue(new Blob(["FIRST".padEnd(4096, "."), "LAST"]));
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
  try {
    const id = useAppStore.getState().openWorkspaceFileTab(owner, path, undefined, undefined, { comparisonTarget: selection, isDeleted, transient: true });
    render(<FileViewerPanel tabId={id} />);
    await screen.findByText(/^FIRST/);
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await screen.findByText("LAST");
    expect(mocks.comparisonOriginal).toHaveBeenCalledWith(owner, path, selection, isDeleted ? "old" : "new", expect.any(AbortSignal), "/project");
    expect(mocks.comparisonOriginal).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("/api/workspace/hex"))).toBe(false);
  } finally { fetchSpy.mockRestore(); }
});

it.each([
  { browserRoot: "/outside", environmentId: "local" },
  { browserRoot: "/project", environmentId: "source" },
])("switches a binary comparison to the matching $environmentId browser snapshot at $browserRoot", async ({ browserRoot, environmentId }) => {
  const owner = { scopeId: "conversation:binary", conversationId: "binary", executionCwd: "/project", browserRoot, environmentId };
  useAppStore.setState({ conversationId: "binary" });
  const preview = { path: "a.bin", file_name: "a.bin", content: "", media_type: "application/octet-stream", kind: "binary", truncated: false };
  mocks.preview.mockResolvedValue(preview);
  mocks.comparisonPreview.mockResolvedValue(preview);
  mocks.comparisonOriginal.mockResolvedValue(new Blob(["HISTORY"]));
  mocks.binarySnapshot.mockResolvedValue(new Blob(["CURRENT".padEnd(4096, "."), "END"]));
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "a.bin", undefined, undefined,
    { workspaceRoot: browserRoot, comparisonTarget: { source: "staged" } });
  render(<FileViewerPanel tabId={id} />);
  await screen.findByText("HISTORY");
  fireEvent.click(screen.getByRole("button", { name: "隐藏变更" }));
  await screen.findByText(/^CURRENT/);
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  await screen.findByText("END");
  expect(mocks.binarySnapshot).toHaveBeenCalledExactlyOnceWith(owner, "a.bin", expect.any(AbortSignal));
  expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("/api/workspace/hex"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "显示变更" }));
  await screen.findByText("HISTORY");
});

it("applies the dark controlSurface override only to .mc-file-view-mode and keeps .mc-file-view-mode-group::before on --codex-shadow-viewer-surface", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const postcss = (await import("postcss")).default;
  const css = readFileSync(resolve(process.cwd(), "src/panels/FileViewModeButton.css"), "utf8");
  const root = postcss.parse(css);
  const shadows = new Map<string, string>();
  root.walkRules((rule) => {
    rule.walkDecls("box-shadow", (decl) => {
      shadows.set(rule.selector.replace(/\s+/g, " ").trim(), decl.value.trim());
    });
  });
  expect(shadows.get(".mc-file-view-mode:where([data-theme=\"dark\"])")).toBe(
    "0 0 0 var(--hairline-width) var(--codex-border-default), var(--codex-shadow-xl-spread)",
  );
  expect(shadows.get(".mc-file-view-mode-group::before")).toBe("var(--codex-shadow-viewer-surface)");

  const style = document.createElement("style");
  style.textContent = css;
  const host = document.createElement("div");
  const btn = document.createElement("button");
  btn.className = "mc-file-view-mode";
  const group = document.createElement("div");
  group.className = "mc-file-view-mode-group";
  const groupedBtn = document.createElement("button");
  groupedBtn.className = "mc-file-view-mode";
  group.appendChild(groupedBtn);
  const nestedLight = document.createElement("div");
  nestedLight.setAttribute("data-theme", "light");
  const nestedLightBtn = document.createElement("button");
  nestedLightBtn.className = "mc-file-view-mode";
  nestedLight.appendChild(nestedLightBtn);
  host.append(btn, group, nestedLight);
  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  document.documentElement.removeAttribute("data-theme");
  document.head.appendChild(style);
  document.body.appendChild(host);
  try {
    expect(getComputedStyle(btn).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    expect(getComputedStyle(groupedBtn).boxShadow).toBe("none");
    // Self-matching controlSurface: ancestor data-theme="dark" must not trigger the dark override directly.
    host.setAttribute("data-theme", "dark");
    expect(getComputedStyle(btn).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    expect(getComputedStyle(nestedLightBtn).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    // Nested dark -> light with explicit data-theme="light" on the control also stays on --codex-shadow-viewer-surface.
    nestedLightBtn.setAttribute("data-theme", "light");
    expect(getComputedStyle(nestedLightBtn).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    // Self-matching [data-theme="dark"] on the control applies the dark ring override.
    btn.setAttribute("data-theme", "dark");
    expect(getComputedStyle(btn).boxShadow).toBe(
      "0 0 0 var(--hairline-width) var(--codex-border-default), var(--codex-shadow-xl-spread)",
    );
    expect(getComputedStyle(groupedBtn).boxShadow).toBe("none");
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    host.remove();
    style.remove();
  }
});
