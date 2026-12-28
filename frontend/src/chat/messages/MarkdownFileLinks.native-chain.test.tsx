/* @vitest-environment jsdom */

import { pathToFileURL } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { useAppStore } from "../../stores";
import * as workspaceOwner from "../../protocol/workspace-owner";
import { workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import { openWorkspaceFilePreview } from "../open-attachment-preview";
import { __resetOpenWebInBrowserForTests, subscribeBrowserRequests } from "../open-web-in-browser";

const mocks = vi.hoisted(() => ({
  fileUrl: vi.fn(), settings: vi.fn(), preferences: vi.fn(), preferred: vi.fn(), toast: vi.fn(),
}));

vi.mock("../../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "native-file-owner", send: vi.fn() }) }));

const originalRuntime = window.__MINICODE_RUNTIME__;
const root = "/Volumes/D/AI测试";
const owner = "conv-html-file";
const requests: Array<{ url: string; conversationId: string }> = [];
let unsubscribe: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  __resetOpenWebInBrowserForTests();
  requests.length = 0;
  // Use the production runtime accessors through one preload boundary. The
  // saved viewer preference resolves before the built-in HTML branch starts.
  mocks.preferences.mockResolvedValue({ preferredViewers: {}, preferredUrlViewers: {} });
  window.__MINICODE_RUNTIME__ = {
    desktop: {
      platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
      embeddedBrowser: { fileUrl: mocks.fileUrl, getSettings: mocks.settings },
      openPreferredPath: mocks.preferred,
      preferences: { get: mocks.preferences, initializeSidebarWidth: () => ({ width: 340 }) },
    },
  } as unknown as typeof window.__MINICODE_RUNTIME__;
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
  mocks.fileUrl.mockImplementation(async (path: string) => pathToFileURL(path).href);
  mocks.settings.mockResolvedValue({ browserEnabled: true });
  mocks.preferred.mockImplementation(async (path: string) => ({ path, openInEditor: true }));
  useAppStore.setState({ appMode: "cowork", conversationId: owner, activeConversationDraftId: null, pendingConversationSwitchId: null,
    workingDirectory: root, conversations: [{ id: owner, title: "HTML", updatedAt: "", executionCwd: root }],
    draft: "保留未发送草稿", attachments: [], workspaceFileTabs: [],
    conversationWorkbenchStates: {}, editorTabs: [], editorOpenRequests: [], rightPanelOpen: false, rightStackTab: "tasks", rightStackTabLocked: false });
  unsubscribe = subscribeBrowserRequests(request => requests.push(request));
});
afterEach(() => {
  unsubscribe();
  cleanup();
  __resetOpenWebInBrowserForTests();
  window.__MINICODE_RUNTIME__ = originalRuntime;
  vi.restoreAllMocks();
});

const link = (href: string, label = "打开文件") => render(<MarkdownRenderer content={`已完成：[${label}](${href})`}
  workspaceRoot={root} conversationId={owner} openFileLinksInSidePanel />);

it.each([
  `${root}/genghis-xiongnu.html`,
  `${root}/genghis-xiongnu.html`.split("/").map(encodeURIComponent).join("/"),
  `${root}/战场.HTM`,
])("opens the real Chinese HTML reference in the owner browser through native path conversion: %s", async href => {
  const path = href.includes("%") ? decodeURIComponent(href) : href;
  link(href, "打开动态 HTML《苍狼逐北》");
  const button = screen.getByRole("button", { name: "打开动态 HTML《苍狼逐北》" });
  expect(button.getAttribute("title")).toBe(path);
  fireEvent.click(button);
  await waitFor(() => expect(requests).toMatchObject([{ url: pathToFileURL(path).href, conversationId: owner }]));
  expect(mocks.preferences).toHaveBeenCalledTimes(1);
  expect(mocks.settings).toHaveBeenCalledExactlyOnceWith({ url: "" });
  expect(mocks.fileUrl).toHaveBeenCalledExactlyOnceWith(path);
  expect(mocks.preferred).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: owner, workingDirectory: root,
    draft: "保留未发送草稿", workspaceFileTabs: [], rightStackTab: "browser" });
});

it.each([
  { path: `${root}/genghis-xiongnu.html`, href: `${root}/genghis-xiongnu.html#details`, hash: "#details" },
  { path: `${root}/战场#附录%20.html`, href: `${pathToFileURL(`${root}/战场#附录%20.html`).href}#章节%20A`,
    hash: "#%E7%AB%A0%E8%8A%82%20A" },
])("retains the HTML fragment through parsing, native path conversion and the original browser owner: $href", async ({ path, href, hash }) => {
  link(href);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  await waitFor(() => expect(requests).toMatchObject([{ url: pathToFileURL(path).href + hash, conversationId: owner }]));
  expect(mocks.fileUrl).toHaveBeenCalledExactlyOnceWith(path);
  expect(mocks.preferred).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: owner, draft: "保留未发送草稿", workspaceFileTabs: [] });
});

it.each([
  { platform: "MacIntel", gesture: { metaKey: true } },
  { platform: "Win32", gesture: { ctrlKey: true } },
  { platform: "Linux x86_64", gesture: { ctrlKey: true } },
  { platform: "MacIntel", gesture: { ctrlKey: true, metaKey: true } },
  { platform: "MacIntel", gesture: { button: 1 } },
  { platform: "Win32", gesture: { button: 1 } },
])("opens HTML source on the platform's actual modified gesture %j", ({ platform, gesture }) => {
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
  link(`${root}/genghis-xiongnu.html#details`);
  const button = screen.getByRole("button", { name: "打开文件" });
  if (gesture.button === 1) fireEvent(button, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
  else fireEvent.click(button, gesture);
  const tab = useAppStore.getState().workspaceFileTabs[0];
  expect(tab).toMatchObject({ path: "genghis-xiongnu.html", owner: { conversationId: owner, executionCwd: root }, isPreview: false });
  expect(workspaceFileAbsolutePath(tab.owner, tab.path)).toBe(`${root}/genghis-xiongnu.html`);
  expect(requests).toEqual([]);
  expect(mocks.fileUrl).not.toHaveBeenCalled();
  expect(mocks.preferred).not.toHaveBeenCalled();
});

it.each([
  { platform: "MacIntel", gesture: { ctrlKey: true } },
  { platform: "Win32", gesture: { metaKey: true } },
])("keeps the browser branch for the platform's secondary modifier %j", async ({ platform, gesture }) => {
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
  link(`${root}/genghis-xiongnu.html`);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }), gesture);
  await waitFor(() => expect(requests).toMatchObject([{ conversationId: owner, url: pathToFileURL(`${root}/genghis-xiongnu.html`).href }]));
  expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
  expect(mocks.preferred).not.toHaveBeenCalled();
});

it("retains a real HTML location in the file view", () => {
  link(`${root}/genghis-xiongnu.html:27:4`);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ path: "genghis-xiongnu.html", line: 27, column: 4 });
  expect(requests).toEqual([]); expect(mocks.fileUrl).not.toHaveBeenCalled();
});

it.each([
  { path: "calculator.py", location: "#L7C2-L10C8" },
  { path: "genghis-xiongnu.html", location: "#L7C2-L10C8" },
  { path: "calculator.py", location: ":7:2-10:8" },
  { path: "genghis-xiongnu.html", location: ":7:2-10:8" },
])("retains the complete parsed range in the actual file view: $path$location", ({ path, location }) => {
  link(`${path}${location}`);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ path, line: 7, column: 2, endLine: 10, endColumn: 8 });
  expect(requests).toEqual([]);
  expect(mocks.fileUrl).not.toHaveBeenCalled();
});

it("keeps the native file view when the actual browser setting is disabled", async () => {
  mocks.settings.mockResolvedValue({ browserEnabled: false });
  link(`${root}/genghis-xiongnu.html#details`);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ path: "genghis-xiongnu.html", owner: { conversationId: owner } }));
  expect(requests).toEqual([]);
});

it("does not interpret a connected remote file as a local browser file", () => {
  window.__MINICODE_RUNTIME__ = { ...window.__MINICODE_RUNTIME__,
    remoteHost: { id: "ssh:test", kind: "ssh", displayName: "SSH" },
  } as unknown as typeof window.__MINICODE_RUNTIME__;
  link(`${root}/genghis-xiongnu.html#details`);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: { conversationId: owner } });
  expect(mocks.fileUrl).not.toHaveBeenCalled(); expect(mocks.settings).not.toHaveBeenCalled(); expect(requests).toEqual([]);
});

async function clickPendingHtmlLink() {
  let release!: (settings: { browserEnabled: boolean }) => void;
  mocks.settings.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  link(`${root}/genghis-xiongnu.html#details`);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  await waitFor(() => expect(mocks.settings).toHaveBeenCalledExactlyOnceWith({ url: "" }));
  return (browserEnabled: boolean) => act(async () => release({ browserEnabled }));
}

it("keeps a historical HTML reference bound to its original conversation without changing the reader's pane or draft", async () => {
  useAppStore.setState({ conversationId: "other", workingDirectory: "/other", draft: "另一份草稿", rightStackTab: "tasks" });
  const release = await clickPendingHtmlLink();
  await release(true);
  expect(requests).toMatchObject([{ conversationId: owner, url: pathToFileURL(`${root}/genghis-xiongnu.html`).href + "#details" }]);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other", workingDirectory: "/other", draft: "另一份草稿", rightStackTab: "tasks" });
});

it("drops a pending native browser open when its reader changes during the settings request", async () => {
  const release = await clickPendingHtmlLink();
  act(() => useAppStore.setState({ conversationId: "other", workingDirectory: "/other", draft: "另一份草稿", rightStackTab: "tasks" }));
  await release(true);
  expect(requests).toEqual([]);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other", workingDirectory: "/other",
    draft: "另一份草稿", rightStackTab: "tasks", workspaceFileTabs: [] });
});

it("does not activate a disabled-browser fallback after its original conversation or draft owner changed", async () => {
  const release = await clickPendingHtmlLink();
  act(() => useAppStore.setState({ conversationId: "other", activeConversationDraftId: "other-draft", workingDirectory: "/other",
    draft: "另一份草稿", rightStackTab: "tasks", pendingConversationSwitchId: null, pendingWorkspaceFileTabId: null }));
  await release(false);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other", activeConversationDraftId: "other-draft", workingDirectory: "/other",
    draft: "另一份草稿", rightStackTab: "tasks", pendingConversationSwitchId: null, pendingWorkspaceFileTabId: null, workspaceFileTabs: [] });
  expect(requests).toEqual([]);
});

it("does not activate a preferred-opener receipt after its original conversation owner changed", async () => {
  let release!: (result: { path: string; openInEditor: boolean }) => void;
  mocks.preferred.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  link("calculator.py:7");
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }), { metaKey: true });
  act(() => useAppStore.setState({ conversationId: "other", workingDirectory: "/other", draft: "另一份草稿", rightStackTab: "tasks" }));
  await act(async () => release({ path: `${root}/calculator.py`, openInEditor: true }));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other", workingDirectory: "/other",
    draft: "另一份草稿", rightStackTab: "tasks", workspaceFileTabs: [] });
  expect(requests).toEqual([]);
});

it("preserves encoded reserved characters in an actual filename", async () => {
  const path = `${root}/战场#附录%20.html`;
  link(pathToFileURL(path).href);
  const button = screen.getByRole("button", { name: "打开文件" });
  expect(button.getAttribute("title")).toBe(path);
  fireEvent.click(button);
  await waitFor(() => expect(mocks.fileUrl).toHaveBeenCalledExactlyOnceWith(path));
  expect(requests[0]).toMatchObject({ url: pathToFileURL(path).href, conversationId: owner });
});

it("decodes an internal file location exactly once", () => {
  const path = `${root}/100%23notes#raw.ts`;
  link(`minicode-file-ref:${new URLSearchParams({ path, line: "7", column: "2" })}`);
  const button = screen.getByRole("button", { name: "打开文件" });
  expect(button.getAttribute("title")).toBe(path);
  fireEvent.click(button);
  const tab = useAppStore.getState().workspaceFileTabs[0];
  expect(workspaceFileAbsolutePath(tab.owner, tab.path)).toBe(path);
  expect(tab).toMatchObject({ line: 7, column: 2 });
});

it("keeps a basename followed by a line number as a file target", () => {
  link("calculator.py:7");
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ path: "calculator.py", line: 7 });
});

it("uses one preferred-opener request for a modified source-file click", async () => {
  link("calculator.py:7");
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }), { metaKey: true });
  await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ path: "calculator.py", line: 7 }));
  expect(mocks.preferred).toHaveBeenCalledTimes(1);
  expect(mocks.preferred).toHaveBeenCalledWith(`${root}/calculator.py`, 7, { workspaceRoot: root, column: undefined });
});

it("keeps the real start column for the preferred host and the end range for its file-view receipt", async () => {
  link("calculator.py#L7C2-L10C8");
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }), { metaKey: true });
  await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0])
    .toMatchObject({ path: "calculator.py", line: 7, column: 2, endLine: 10, endColumn: 8 }));
  expect(mocks.preferred).toHaveBeenCalledExactlyOnceWith(`${root}/calculator.py`, 7, { workspaceRoot: root, column: 2 });
  expect(requests).toEqual([]);
});

it("retains the parsed range in the existing editor owner when file links open in the editor", async () => {
  render(<MarkdownRenderer content="[打开文件](calculator.py#L7C2-L10C8)" workspaceRoot={root}
    conversationId={owner} openFileLinksInSidePanel={false} />);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  await waitFor(() => expect(useAppStore.getState().editorOpenRequests)
    .toMatchObject([{ path: "calculator.py", line: 7, column: 2, endLine: 10, endColumn: 8 }]));
  expect(mocks.preferred).toHaveBeenCalledExactlyOnceWith(`${root}/calculator.py`, 7, { workspaceRoot: root, column: 2 });
  expect(useAppStore.getState().draft).toBe("保留未发送草稿");
});

it("retains a real native open error without inventing a successful browser page", async () => {
  mocks.fileUrl.mockRejectedValue(new Error("Actual native file conversion error"));
  link(`${root}/genghis-xiongnu.html`);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("Actual native file conversion error", "error"));
  expect(requests).toEqual([]); expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
});

function enableSourceWorkbench() {
  const runtime = window.__MINICODE_RUNTIME__!;
  runtime.vscodeWorkbench = { available: true };
  Object.assign(runtime.desktop!, { vscodeWorkbench: { openFile: vi.fn() } });
  vi.spyOn(workspaceOwner, "workspaceRequestOwner").mockReturnValue({ session_id: "native-file-owner", conversation_id: owner });
  useAppStore.setState({ appMode: "code" });
}

it.each([
  "comparison/compare.ts", "page.html", "组件.svelte", "settings.ini", "runtime.conf", "debug.log",
  "data.jsonl", "records.ndjson", "intro.rst", "table.tsv",
])("opens %s in the active Code workbench after saved viewer resolution", async path => {
  enableSourceWorkbench();
  link(pathToFileURL(root + "/" + path).href);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  await waitFor(() => expect(useAppStore.getState().editorOpenRequests).toMatchObject([{
    path, preview: true, exact: true, workspaceOwner: { session_id: "native-file-owner", conversation_id: owner },
  }]));
  expect(mocks.preferences).toHaveBeenCalledTimes(1);
  expect(mocks.fileUrl).not.toHaveBeenCalled();
  expect(mocks.preferred).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: root, conversationId: owner, draft: "保留未发送草稿",
    workspaceFileTabs: [], rightPanelOpen: false, rightStackTab: "tasks" });
});

it.each(["calculator.py", "page.html", "logs/data.jsonl", "read.ini", "table.tsv", "info.ndjson", "notes.txt"])("passes the complete %s selection through the Code editor queue", path => {
  enableSourceWorkbench();
  link(path + "#L7C2-L10C8");
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  expect(useAppStore.getState().editorOpenRequests).toMatchObject([{
    path, line: 7, column: 2, endLine: 10, endColumn: 8, preview: true,
    workspaceOwner: { session_id: "native-file-owner", conversation_id: owner },
  }]);
  expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
  expect(mocks.fileUrl).not.toHaveBeenCalled();
  expect(mocks.preferences).not.toHaveBeenCalled();
});

it.each([
  { path: "日志 100%23#raw?.log", suffix: "#L7C2-L10C8" },
  { path: "config/worker.conf", suffix: ":7:2-10:8" },
  { path: "docs/guide.rst", suffix: ":7:2–10:8" },
])("separates a file URL's $suffix from the exact text path $path", ({ path, suffix }) => {
  enableSourceWorkbench();
  link(pathToFileURL(root + "/" + path).href + suffix);
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  expect(useAppStore.getState().editorOpenRequests).toMatchObject([{
    path, line: 7, column: 2, endLine: 10, endColumn: 8, preview: true,
    workspaceOwner: { session_id: "native-file-owner", conversation_id: owner },
  }]);
  expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
  expect(mocks.preferences).not.toHaveBeenCalled();
});

it.each(["inline", "bare"])("opens a known %s text reference at the requested column", format => {
  enableSourceWorkbench();
  const label = "worker.log:7:2";
  const content = format === "inline" ? "检查 `" + label + "`" : "检查 " + label;
  render(<MarkdownRenderer content={content} workspaceRoot={root} conversationId={owner}
    knownFilePaths={["logs/worker.log"]} openFileLinksInSidePanel />);
  fireEvent.click(screen.getByRole("button", { name: label }));
  expect(useAppStore.getState().editorOpenRequests).toMatchObject([{ path: "logs/worker.log", line: 7, column: 2 }]);
  expect(mocks.preferences).not.toHaveBeenCalled();
});

it("keeps a non-text preview in its own viewer even with a location fragment", async () => {
  enableSourceWorkbench();
  link("report.pdf#L7C2-L10C8");
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }));
  await waitFor(() => expect(useAppStore.getState().workspaceFileTabs).toMatchObject([{ path: "report.pdf" }]));
  expect(useAppStore.getState().editorOpenRequests).toEqual([]);
});

it("keeps a modified HTML source link pinned in Code", () => {
  enableSourceWorkbench();
  link("page.html");
  fireEvent.click(screen.getByRole("button", { name: "打开文件" }), { metaKey: true });
  expect(useAppStore.getState().editorOpenRequests).toMatchObject([{ path: "page.html", preview: false }]);
  expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
  expect(mocks.fileUrl).not.toHaveBeenCalled();
});

it.each(["remote", "executor", "other-root", "other-conversation", "unavailable", "binary"])(
  "keeps references out of the current native editor for %s", async boundary => {
    enableSourceWorkbench();
    const runtime = window.__MINICODE_RUNTIME__!;
    const cwd = boundary === "other-root" ? "/other" : root;
    const conversationId = boundary === "other-conversation" ? "historical" : owner;
    if (boundary === "unavailable") runtime.vscodeWorkbench!.available = false;
    if (boundary === "remote") runtime.remoteHost = { id: "remote", displayName: "Remote", kind: "ssh",
      platform: "linux", home: "/home", generation: "1" };
    const fileOwner = { scopeId: "conversation:" + conversationId, conversationId, executionCwd: cwd, browserRoot: cwd,
      environmentId: boundary === "executor" ? "worker" : undefined };
    const path = cwd + (boundary === "binary" ? "/report.pdf" : "/source.ts");
    const tab = vi.fn();
    const previous = useAppStore.getState().openWorkspaceFileTab;
    useAppStore.setState({ openWorkspaceFileTab: tab });
    try {
      render(<MarkdownRenderer content={"[查看](<" + pathToFileURL(path).href + ">)"} fileOwner={fileOwner}
        workspaceRoot={cwd} conversationId={conversationId} openFileLinksInSidePanel />);
      fireEvent.click(screen.getByRole("button", { name: "查看", exact: true }));
      await waitFor(() => expect(tab).toHaveBeenCalledExactlyOnceWith(fileOwner, path, expect.any(String), undefined,
        expect.objectContaining({ isPreview: true })));
      expect(useAppStore.getState()).toMatchObject({ conversationId: owner, workingDirectory: root, editorOpenRequests: [], draft: "保留未发送草稿" });
    } finally {
      useAppStore.setState({ openWorkspaceFileTab: previous });
    }
  },
);

it("does not open a similarly prefixed sibling path in the active Code editor", () => {
  enableSourceWorkbench();
  const path = root + "-other/source.ts";
  openWorkspaceFilePreview({ path, workspaceRoot: root, conversationId: owner });
  expect(useAppStore.getState().editorOpenRequests).toEqual([]);
  expect(useAppStore.getState().workspaceFileTabs).toMatchObject([{ path, owner: { conversationId: owner, executionCwd: root } }]);
});
