/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { useAppStore } from "../../stores";
import { __resetOpenWebInBrowserForTests, subscribeBrowserRequests } from "../open-web-in-browser";
import { openPreferredWebLink } from "../../lib/open-preferred-target";

const mocks = vi.hoisted(() => ({
  openPreferredPath: vi.fn(), openExternal: vi.fn(), openEditor: vi.fn(), preview: vi.fn(),
  navigate: vi.fn(async (conversationId: string, id: string, url: string) => ({
    conversationId, id, url, type: "updated", title: "Native page", loading: false, canGoBack: false, canGoForward: false,
  })),
  close: vi.fn(async () => true),
  preferences: { urlOpenTarget: "external-browser", localUrlOpenTarget: "in-app-browser", externalBrowserLinkShortcut: "unassigned" },
}));
vi.mock("../../desktop/runtime", () => ({
  runtime: () => (typeof window !== "undefined" ? window.__MINICODE_RUNTIME__ : undefined),
  isDesktop: () => true,
  desktop: () => ({ preferences: sidebarWidthHost, openPreferredPath: mocks.openPreferredPath }),
  getDesktopPreferences: async () => mocks.preferences,
  openExternal: mocks.openExternal, openPath: vi.fn(), revealPath: vi.fn(),
  embeddedBrowserNavigate: mocks.navigate, embeddedBrowserClose: mocks.close,
}));
vi.mock("../open-attachment-preview", () => ({
  openWorkspaceFilePreview: mocks.preview, openArtifactPreview: vi.fn(), openLocalFilePreview: vi.fn(),
}));
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "preferences-owner", send: vi.fn() }) }));

beforeEach(() => {
  vi.clearAllMocks();
  __resetOpenWebInBrowserForTests();
  mocks.preferences.urlOpenTarget = "external-browser";
  mocks.preferences.localUrlOpenTarget = "in-app-browser";
  mocks.preferences.externalBrowserLinkShortcut = "unassigned";
  useAppStore.setState({ conversationId: "owner", pendingConversationSwitchId: null, workingDirectory: "C:/owner",
    rightStackTab: "tasks", rightPanelOpen: false, openEditorFile: mocks.openEditor });
});
afterEach(() => { cleanup(); __resetOpenWebInBrowserForTests(); vi.restoreAllMocks(); });

it("honors the native preferred file target without opening an internal editor", async () => {
  mocks.openPreferredPath.mockResolvedValue({ openInEditor: false, path: "C:/owner/src/app.ts" });
  render(<MarkdownRenderer content="[file](src/app.ts:7)" workspaceRoot="C:/owner" conversationId="owner" />);
  fireEvent.click(screen.getByRole("button", { name: "file" }));
  await waitFor(() => expect(mocks.openPreferredPath).toHaveBeenCalledWith("C:/owner/src/app.ts", 7, { workspaceRoot: "C:/owner" }));
  expect(mocks.openEditor).not.toHaveBeenCalled();
  expect(mocks.preview).not.toHaveBeenCalled();
});

it("keeps the file's original owner when the reader changes workspace while native preference resolution is pending", async () => {
  let release!: (result: { openInEditor: boolean; path: string }) => void;
  mocks.openPreferredPath.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  render(<MarkdownRenderer content="[file](src/app.ts:7)" workspaceRoot="C:/owner" conversationId="owner" />);
  fireEvent.click(screen.getByRole("button", { name: "file" }));
  await waitFor(() => expect(mocks.openPreferredPath).toHaveBeenCalled());
  act(() => useAppStore.setState({ conversationId: "other", workingDirectory: "C:/other" }));
  await act(async () => release({ openInEditor: true, path: "C:/owner/src/app.ts" }));
  expect(mocks.preview).toHaveBeenCalledWith(expect.objectContaining({ path: "src/app.ts", workspaceRoot: "C:/owner", conversationId: "owner" }));
  expect(mocks.openEditor).not.toHaveBeenCalled();
});

it("applies distinct external and local URL preferences through the actual generic Markdown click path", async () => {
  const requested: string[] = [];
  const unsubscribe = subscribeBrowserRequests(request => requested.push(request.url));
  render(<MarkdownRenderer content="[remote](https://example.com/docs) [local](http://127.0.0.1:12345/)" />);
  fireEvent.click(screen.getByRole("link", { name: "remote" }));
  await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/docs"));
  expect(requested).toEqual([]);
  fireEvent.click(screen.getByRole("link", { name: "local" }));
  await waitFor(() => expect(requested).toEqual(["http://127.0.0.1:12345/"]));
  expect(useAppStore.getState().rightStackTab).toBe("browser");
  unsubscribe();
});

it.each(["https://example.com/docs", "http://127.0.0.1:12345/"])("uses the native background destination despite global external preference for %s", async url => {
  mocks.preferences.urlOpenTarget = "external-browser";
  mocks.preferences.localUrlOpenTarget = "external-browser";
  const requested: Array<{ kind: string; url: string; targetId?: string }> = [];
  const unsubscribe = subscribeBrowserRequests(request => requested.push({ kind: request.kind, url: request.url,
    targetId: request.kind === "background" ? request.target.id : undefined }));
  render(<MarkdownRenderer content={`[Native link](${url})`} conversationId="owner" />);
  const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
  fireEvent(screen.getByRole("link", { name: "Native link" }), event);
  expect(event.defaultPrevented).toBe(true);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("owner", expect.stringMatching(/^manual_[a-zA-Z0-9_-]+$/), url));
  expect(requested[0]).toMatchObject({ kind: "background", url, targetId: expect.stringMatching(/^manual_[a-zA-Z0-9_-]+$/) });
  expect(mocks.openExternal).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ rightStackTab: "tasks", rightPanelOpen: false });
  unsubscribe();
});

it("routes Shift-middle to an independent foreground tab request without using the global external preference", async () => {
  const requested: Array<{ kind: string; targetId?: string }> = [];
  const unsubscribe = subscribeBrowserRequests(request => requested.push({ kind: request.kind,
    targetId: request.kind === "open" ? request.targetId : undefined }));
  render(<MarkdownRenderer content="[Native link](https://example.com/docs)" conversationId="owner" />);
  fireEvent(screen.getByRole("link", { name: "Native link" }), new MouseEvent("auxclick", {
    bubbles: true, cancelable: true, button: 1, shiftKey: true,
  }));
  await waitFor(() => expect(requested).toEqual([{ kind: "open", targetId: expect.stringMatching(/^manual_[a-zA-Z0-9_-]+$/) }]));
  expect(mocks.openExternal).not.toHaveBeenCalled();
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ rightStackTab: "browser", rightPanelOpen: true });
  unsubscribe();
});

it.each([false, true])("retains an exact external shortcut override for middle Shift=%s", async shiftKey => {
  mocks.preferences.externalBrowserLinkShortcut = shiftKey ? "primaryShift" : "primary";
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  render(<MarkdownRenderer content="[Native link](https://example.com/docs)" conversationId="owner" />);
  fireEvent(screen.getByRole("link", { name: "Native link" }), new MouseEvent("auxclick", {
    bubbles: true, cancelable: true, button: 1, ctrlKey: true, shiftKey,
  }));
  await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/docs"));
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(useAppStore.getState().rightStackTab).toBe("tasks");
  vi.restoreAllMocks();
});

it("gives an explicit external target priority over a background disposition", async () => {
  await openPreferredWebLink("https://example.com/explicit", "owner", { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false },
    { disposition: "new-background-tab", openTarget: "external-browser" });
  expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/explicit");
  expect(mocks.navigate).not.toHaveBeenCalled();
});
