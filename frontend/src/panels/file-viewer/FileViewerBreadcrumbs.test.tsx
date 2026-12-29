/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { tree: vi.fn(), branches: vi.fn(), search: vi.fn() };
});
vi.mock("../../protocol/file-workspace", async importOriginal => ({ ...await importOriginal<typeof import("../../protocol/file-workspace")>(),
  readFileWorkspaceTree: mocks.tree, readFileWorkspaceBranches: mocks.branches, searchFileWorkspace: mocks.search }));
vi.mock("../../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { fileOpenTarget: "minicode", fileOpenTargetPerPath: {} } }) }));
vi.mock("../../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: { fileOpenTargets: [], terminalShellTargets: [] } }) }));
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "breadcrumb-session" }) }));
vi.mock("../../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
import { FileViewerBreadcrumbs } from "./FileViewerBreadcrumbs";
import { ConversationFilesTree } from "../../shell/tabs/ConversationFilesTree";
import { PanelVisibilityContext } from "../../shell/panel-visibility";
import { useAppStore } from "../../stores";
import type { ConversationBrowserEntry, ConversationBrowserTree } from "../../protocol/conversation-browser";

const owner = { scopeId: "conversation:owner-a", conversationId: "owner-a", executionCwd: "/workspace", browserRoot: "/workspace" };
const file = "src/styles/global.css";
const entry = (path: string, is_dir = false): ConversationBrowserEntry => ({ name: path.split("/").at(-1)!, path, is_dir, has_children: is_dir, size_bytes: null, modified_at: "" });
const page = (entries: ConversationBrowserEntry[], requested_path = "."): ConversationBrowserTree => ({ workspace_root: owner.browserRoot, requested_path, entries });
const pages: Record<string, ConversationBrowserEntry[]> = {
  ".": [entry("src", true), entry("notes", true)],
  src: [entry("src/styles", true), entry("src/config.ts")],
  "src/styles": [entry("src/styles/nested", true), entry(file), entry("src/styles/other.css")],
  "src/styles/nested": [entry("src/styles/nested/inside.css")],
  notes: [entry("notes/note.md")],
};
const originalOpen = useAppStore.getState().openWorkspaceFileTab;
const resizeCallbacks = new Set<() => void>();
const show = () => render(<FileViewerBreadcrumbs owner={owner} path={file} connected version={1} />);
const trigger = (name: string) => within(screen.getByRole("navigation", { name: "文件路径" })).getByRole("button", { name });
const popup = () => screen.getByRole("menu", { name: "文件" });
const popupRow = async (name: string) => (await within(popup()).findByText(name)).closest<HTMLElement>('[role="treeitem"]')!;

beforeEach(() => {
  mocks.tree.mockReset().mockImplementation(async (_owner, path) => page(pages[path], path));
  mocks.branches.mockReset().mockResolvedValue({ is_git_repo: false, branches: [], commits: [] });
  mocks.search.mockReset().mockResolvedValue({ results: [] });
  resizeCallbacks.clear();
  vi.stubGlobal("ResizeObserver", class {
    callback: () => void;
    constructor(callback: () => void) { this.callback = callback; resizeCallbacks.add(callback); }
    observe() {}
    disconnect() { resizeCallbacks.delete(this.callback); }
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  useAppStore.setState({ conversationId: "owner-a", pendingConversationSwitchId: null, workingDirectory: owner.executionCwd,
    conversations: [{ id: "owner-a", title: "Owner A", updatedAt: "", executionCwd: owner.executionCwd }],
    isConnected: true, workspaceFileTabs: [], fileChanges: [], fileTreeVersion: 0,
    draft: "authored draft", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }],
    panelSlots: [{ id: "chat", kind: "chat", focused: true }], conversationWorkbenchStates: {}, openWorkspaceFileTab: originalOpen });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([
  ["file:///outside%20Git%20%E7%94%A8%E6%88%B7%20%23%25%2520", "src/100%20 #.txt"],
  ["/outside Git 用户 #%%20", "file:///outside%20Git%20%E7%94%A8%E6%88%B7%20%23%25%2520/src/100%2520%20%23.txt"],
] as const)("displays native labels once while keeping the picker bound to %s", async (browserRoot, path) => {
  const captured = { ...owner, browserRoot };
  render(<FileViewerBreadcrumbs owner={captured} path={path} connected version={1} />);
  const nav = screen.getByRole("navigation", { name: "文件路径" });
  expect(within(nav).getAllByRole("button").map(item => item.textContent)).toEqual(["outside Git 用户 #%%20", "src", "100%20 #.txt"]);
  expect(nav.title).toBe("/outside Git 用户 #%%20/src/100%20 #.txt");
  fireEvent.click(trigger("outside Git 用户 #%%20"));
  await popupRow("src");
  expect(mocks.tree).toHaveBeenCalledExactlyOnceWith(captured, ".", expect.any(AbortSignal));
});

it.each([
  ["workspace", ["."], null],
  ["src", [".", "src"], "src"],
  ["styles", ["src", "src/styles"], "src/styles"],
  ["global.css", ["src/styles"], file],
] as const)("opens the %s breadcrumb's parent tree with focused folders and a selected file", async (label, reads, selectedPath) => {
  show();
  fireEvent.click(trigger(label));
  await within(popup()).findByRole("tree");
  await waitFor(() => expect(mocks.tree.mock.calls.map(call => call[1]).sort()).toEqual([...reads].sort()));
  mocks.tree.mock.calls.forEach(call => expect(call[0]).toBe(owner));
  const selected = within(popup()).queryAllByRole("treeitem").filter(row => row.getAttribute("aria-selected") === "true");
  expect(selected.map(row => row.dataset.browserPath)).toEqual(selectedPath === null ? [] : [selectedPath]);
  if (label === "src" || label === "styles") {
    const folder = await popupRow(label);
    expect(folder.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(folder));
  }
  if (label === "src") {
    expect((await popupRow("src")).getAttribute("aria-expanded")).toBe("true");
    expect((await popupRow("styles")).getAttribute("aria-expanded")).toBe("false");
    expect(within(popup()).queryByText("global.css")).toBeNull();
  }
  if (label === "styles") expect((await popupRow("styles")).getAttribute("aria-expanded")).toBe("true");
  if (label === "global.css") {
    expect((await popupRow("nested")).getAttribute("aria-expanded")).toBe("false");
    expect(vi.mocked(HTMLElement.prototype.scrollIntoView)).toHaveBeenCalledWith({ block: "center", inline: "nearest" });
  }
  expect(within(popup()).queryByRole("textbox")).toBeNull();
  expect(within(popup()).queryByRole("button", { name: "选择文件树根目录" })).toBeNull();
  expect(within(popup()).queryByRole("button", { name: "全部更改" })).toBeNull();
  expect(mocks.branches).not.toHaveBeenCalled();
  expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
});

it("consumes tree navigation without activating menu items and closes before opening a preview", async () => {
  const focusOnOpen: Element[] = [];
  const open = vi.fn((...args: Parameters<typeof originalOpen>) => {
    focusOnOpen.push(document.activeElement!);
    return originalOpen(...args);
  });
  useAppStore.setState({ openWorkspaceFileTab: open });
  show();
  const button = trigger("global.css");
  fireEvent.click(button);
  const selected = await popupRow("global.css");
  await waitFor(() => expect(document.activeElement).toBe(selected));
  const nested = await popupRow("nested");
  fireEvent.keyDown(selected, { key: "Home" });
  expect(document.activeElement).toBe(nested);
  fireEvent.keyDown(nested, { key: "ArrowRight" });
  await popupRow("inside.css");
  expect(nested.getAttribute("aria-expanded")).toBe("true");
  expect(selected.getAttribute("aria-selected")).toBe("true");
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(nested, { key: "ArrowLeft" });
  expect(within(popup()).queryByText("inside.css")).toBeNull();
  selected.focus();
  fireEvent.keyDown(selected, { key: "ArrowDown" });
  const other = await popupRow("other.css");
  expect(document.activeElement).toBe(other);
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(other, { key: "Enter" });
  expect(open).toHaveBeenCalledExactlyOnceWith(owner, "src/styles/other.css", "other.css", undefined, { isPreview: true });
  expect(focusOnOpen).toEqual([button]);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner, path: "src/styles/other.css", isPreview: true });
  expect(useAppStore.getState()).toMatchObject({ draft: "authored draft", attachments: [expect.objectContaining({ id: "keep" })] });
});

it("retains an existing pinned source and the user's draft and attachments when a leaf opens", async () => {
  const id = originalOpen(owner, "src/styles/other.css", "other.css", undefined, { isPreview: false });
  useAppStore.getState().pinWorkspaceFileTab(id, true);
  const draft = useAppStore.getState().draft, attachments = useAppStore.getState().attachments;
  show();
  fireEvent.click(trigger("global.css"));
  fireEvent.click(await popupRow("other.css"));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().workspaceFileTabs).toHaveLength(1);
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ id, pinned: true, isPreview: false, path: "src/styles/other.css" });
  expect(useAppStore.getState().draft).toBe(draft);
  expect(useAppStore.getState().attachments).toBe(attachments);
});

it("uses the existing Escape and outside-focus dismissal while returning keyboard focus to its trigger", async () => {
  show();
  const button = trigger("global.css");
  fireEvent.click(button);
  fireEvent.keyDown(await popupRow("global.css"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  await popupRow("global.css");
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(button);
  await popupRow("global.css");
  const outside = document.createElement("button");
  document.body.append(outside);
  act(() => outside.focus());
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(outside);
  outside.remove();
  expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
});

it.each(["hide", "disconnect", "file-change"])("retires an open directory query on %s without reopening it from stale bytes", async reason => {
  let finish!: (value: ConversationBrowserTree) => void;
  mocks.tree.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = (visible: boolean, connected: boolean, path = file) => <PanelVisibilityContext.Provider value={visible}>
    <FileViewerBreadcrumbs owner={owner} path={path} connected={connected} version={1} />
  </PanelVisibilityContext.Provider>;
  const result = render(view(true, true));
  fireEvent.click(trigger("global.css"));
  await waitFor(() => expect(mocks.tree).toHaveBeenCalledTimes(1));
  const signal = mocks.tree.mock.calls[0][2] as AbortSignal;
  result.rerender(view(reason !== "hide", reason !== "disconnect", reason === "file-change" ? "src/config.ts" : file));
  expect(signal.aborted).toBe(true);
  expect(screen.queryByRole("menu")).toBeNull();
  await act(async () => finish(page(pages["src/styles"])));
  result.rerender(view(true, true));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
});

it("keeps the permanent tree's root and manually collapsed folders independent from a breadcrumb picker", async () => {
  const changeRoot = vi.fn();
  render(<>
    <FileViewerBreadcrumbs owner={owner} path={file} connected version={1} />
    <ConversationFilesTree owner={owner} browserRoot={owner.browserRoot} activeFilePath={`${owner.browserRoot}/${file}`}
      connected version={1} comparison={null} onRootChange={changeRoot} />
  </>);
  const permanent = screen.getByRole("region", { name: "文件资源管理器" });
  const styles = (await within(permanent).findByText("styles")).closest<HTMLElement>('[role="treeitem"]')!;
  fireEvent.keyDown(styles, { key: "ArrowLeft" });
  fireEvent.click(within(permanent).getByText("notes"));
  await within(permanent).findByText("note.md");
  mocks.tree.mockClear();
  fireEvent.click(trigger("global.css"));
  await popupRow("global.css");
  expect(mocks.tree).toHaveBeenCalledExactlyOnceWith(owner, "src/styles", expect.any(AbortSignal));
  expect(styles.getAttribute("aria-expanded")).toBe("false");
  expect(within(permanent).queryByText("global.css")).toBeNull();
  expect(within(permanent).getByText("notes").closest('[role="treeitem"]')?.getAttribute("aria-expanded")).toBe("true");
  expect(within(permanent).getByRole("button", { name: "选择文件树根目录" }).getAttribute("title")).toBe(owner.browserRoot);
  expect(changeRoot).not.toHaveBeenCalled();
});

it("collapses whole ancestors in priority order and retains the filename as the width changes", () => {
  let width = 400;
  const measured = { workspace: 72, src: 48, styles: 72, "global.css": 168 };
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mc-file-viewer-path") ? width : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.tagName !== "OL") return 0;
    return [...this.children].filter(child => (child as HTMLElement).style.display !== "none")
      .reduce((sum, child) => sum + measured[child.textContent as keyof typeof measured], 0);
  });
  const result = show();
  const nav = screen.getByRole("navigation", { name: "文件路径" });
  const collapsed = () => [...nav.querySelectorAll<HTMLElement>("[data-viewer-header-collapsed]")].map(node => node.dataset.fileAncestor);
  const resize = (value: number) => { width = value; act(() => resizeCallbacks.forEach(callback => callback())); };
  expect(collapsed()).toEqual([]);
  resize(300); expect(collapsed()).toEqual(["0"]);
  resize(240); expect(collapsed()).toEqual(["0", "1"]);
  resize(100); expect(collapsed()).toEqual(["0", "1", "2"]);
  expect(trigger("global.css").closest("li")?.getAttribute("data-viewer-header-collapsed")).toBeNull();
  expect(trigger("global.css").closest("li")?.style.flex).toBe("");
  resize(0); expect(collapsed()).toEqual([]);
  resize(400); expect(collapsed()).toEqual([]);
  result.unmount();
  expect(resizeCallbacks.size).toBe(0);
});
