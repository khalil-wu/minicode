/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "../stores";
import {
  openAttachmentPreview,
  openArtifactPreview,
  openLocalFilePreview,
  openWorkspaceFileLink,
} from "./open-attachment-preview";
import { releasePreviewScope, resetPreviewRequestScopesForTests } from "./preview-request-scope";

const mocks = vi.hoisted(() => ({
  fetchAttachmentPreview: vi.fn(),
  fetchWorkspaceFilePreview: vi.fn(),
  openPreferredFile: vi.fn(),
  tryOpenWithPluginFileViewer: vi.fn(),
  browserSettings: vi.fn(),
  browserFileUrl: vi.fn(),
  openLocalFileInBrowser: vi.fn(),
  desktopEnabled: false,
}));

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ sessionId: "session-preview" }),
}));

vi.mock("../protocol/api", () => ({
  artifactRawResourceUrlWithToken: () => "http://127.0.0.1:8100/api/artifacts/raw?artifact_id=art-mcp",
  attachmentRawResourceUrlWithToken: () => "",
  fetchAttachmentPreview: (...args: unknown[]) => mocks.fetchAttachmentPreview(...args),
  workspaceRawResourceUrlWithToken: () => "",
}));

vi.mock("../protocol/workspace", () => ({
  fetchWorkspaceFilePreview: (...args: unknown[]) => mocks.fetchWorkspaceFilePreview(...args),
}));

vi.mock("../protocol/ws-outbox", () => ({
  commandResultSucceeded: () => true,
  createClientCommandId: () => "preview-command",
  sendClientCommandAwaitResult: vi.fn(),
}));

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../lib/open-preferred-target", () => ({
  openPreferredFile: mocks.openPreferredFile,
  tryOpenWithPluginFileViewer: mocks.tryOpenWithPluginFileViewer,
}));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => mocks.desktopEnabled,
  desktop: () => mocks.desktopEnabled ? { embeddedBrowser: {} } : null,
  embeddedBrowserGetSettings: mocks.browserSettings,
  embeddedBrowserFileUrl: mocks.browserFileUrl,
}));
vi.mock("./open-web-in-browser", async load => ({
  ...await load<typeof import("./open-web-in-browser")>(),
  openLocalFileInBrowser: mocks.openLocalFileInBrowser,
}));

const originalOpenWorkspaceFileTab = useAppStore.getState().openWorkspaceFileTab;

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
};

describe("attachment preview request generation", () => {
  beforeEach(() => {
    resetPreviewRequestScopesForTests();
    mocks.fetchAttachmentPreview.mockReset();
    mocks.fetchWorkspaceFilePreview.mockReset();
    useAppStore.setState({
      conversationId: "conv-preview",
      conversations: [],
      conversationWorkbenchStates: {},
      previewArtifact: null,
      panelSlots: [],
      rightPanelOpen: false,
    });
  });

  it("opens a binary MCP artifact through the native artifact URL", () => {
    useAppStore.setState({ conversationId: "conv-mcp" });
    expect(openArtifactPreview({ artifactId: "art-mcp", conversationId: "conv-mcp", kind: "binary", mediaType: "text/plain" })).toBe(true);
    expect(useAppStore.getState().conversationWorkbenchStates["conv-mcp"]?.previewArtifact?.url)
      .toContain("/api/artifacts/raw");
  });

  afterEach(() => {
    resetPreviewRequestScopesForTests();
    vi.unstubAllGlobals();
  });

  it("does not let a slow HTTP preview overwrite the newer selection", async () => {
    const first = deferred<Record<string, unknown>>();
    const second = deferred<Record<string, unknown>>();
    mocks.fetchAttachmentPreview.mockImplementation(
      (_sessionId: string, _conversationId: string, artifactId: string) => (
        artifactId === "artifact-a" ? first.promise : second.promise
      ),
    );

    expect(openAttachmentPreview({ artifactId: "artifact-a", conversationId: "conv-preview" })).toBe(true);
    expect(openAttachmentPreview({ artifactId: "artifact-b", conversationId: "conv-preview" })).toBe(true);
    const firstSignal = mocks.fetchAttachmentPreview.mock.calls[0]?.[3] as AbortSignal;
    expect(firstSignal.aborted).toBe(true);

    first.resolve({ artifact_id: "artifact-a", content: "stale", media_type: "text/plain" });
    await Promise.resolve();
    expect(useAppStore.getState().previewArtifact).toMatchObject({
      artifactId: "artifact-b",
      loading: true,
    });

    second.resolve({ artifact_id: "artifact-b", content: "current", media_type: "text/plain" });
    await vi.waitFor(() => {
      expect(useAppStore.getState().previewArtifact).toMatchObject({
        artifactId: "artifact-b",
        content: "current",
        loading: false,
      });
    });
  });

  it("does not let an older local File.text result overwrite a newer file", async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const firstFile = { type: "text/plain", size: 5, text: () => first.promise } as File;
    const secondFile = { type: "text/plain", size: 6, text: () => second.promise } as File;

    openLocalFilePreview({ id: "local-a", name: "a.txt", file: firstFile, conversationId: "conv-preview" });
    openLocalFilePreview({ id: "local-b", name: "b.txt", file: secondFile, conversationId: "conv-preview" });
    first.resolve("stale");
    await Promise.resolve();
    expect(useAppStore.getState().previewArtifact).toMatchObject({
      artifactId: "local:local-b",
      loading: true,
    });

    second.resolve("current");
    await vi.waitFor(() => {
      expect(useAppStore.getState().previewArtifact).toMatchObject({
        artifactId: "local:local-b",
        content: "current",
        loading: false,
      });
    });
  });

  it("keeps object URLs independent across conversation preview slots", () => {
    const createObjectURL = vi.fn()
      .mockReturnValueOnce("blob:conv-a-first")
      .mockReturnValueOnce("blob:conv-b")
      .mockReturnValueOnce("blob:conv-a-second");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
    const imageFile = { type: "image/png", size: 1 } as File;

    openLocalFilePreview({ id: "a-1", name: "a.png", file: imageFile, conversationId: "conv-a" });
    openLocalFilePreview({ id: "b-1", name: "b.png", file: imageFile, conversationId: "conv-b" });
    expect(revokeObjectURL).not.toHaveBeenCalled();

    openLocalFilePreview({ id: "a-2", name: "a2.png", file: imageFile, conversationId: "conv-a" });
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:conv-a-first");
  });

  it("keeps the local SVG blob URL after its text content loads", async () => {
    const createObjectURL = vi.fn(() => "blob:local-svg");
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    const svgFile = {
      type: "image/svg+xml",
      size: 46,
      text: async () => '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    } as File;

    openLocalFilePreview({
      id: "local-svg",
      name: "diagram.svg",
      file: svgFile,
      conversationId: "conv-preview",
    });

    await vi.waitFor(() => expect(useAppStore.getState().previewArtifact).toMatchObject({
      artifactId: "local:local-svg",
      mediaType: "image/svg+xml",
      url: "blob:local-svg",
      loading: false,
    }));
  });

  it("does not revive a file request after the conversation preview is released and reopened", async () => {
    const oldText = deferred<string>();
    const oldFile = { type: "text/plain", size: 3, text: () => oldText.promise } as File;
    const newFile = { type: "text/plain", size: 7, text: async () => "current" } as File;
    openLocalFilePreview({ id: "old", name: "old.txt", file: oldFile, conversationId: "conv-preview" });
    releasePreviewScope("conv-preview");
    openLocalFilePreview({ id: "new", name: "new.txt", file: newFile, conversationId: "conv-preview" });
    await vi.waitFor(() => expect(useAppStore.getState().previewArtifact).toMatchObject({
      artifactId: "local:new", content: "current", loading: false,
    }));

    oldText.resolve("old");
    await Promise.resolve();

    expect(useAppStore.getState().previewArtifact).toMatchObject({
      artifactId: "local:new", content: "current", loading: false,
    });
  });
});

describe("workspace file link native options", () => {
  const openWorkspaceFileTab = vi.fn();
  const nativeFileOptions = { browserEnabled: false, openInSidePanel: false };
  const target = { path: "page.html", workspaceRoot: "/project", conversationId: "conv-file" };

  beforeEach(() => {
    mocks.desktopEnabled = true;
    mocks.tryOpenWithPluginFileViewer.mockReset().mockResolvedValue(false);
    mocks.openPreferredFile.mockReset();
    mocks.openPreferredFile.mockImplementation(async (_path: string, _root?: string, _line?: number, onOpenInApp?: () => void) => {
      onOpenInApp?.();
    });
    mocks.browserSettings.mockReset().mockResolvedValue({ browserEnabled: true });
    mocks.browserFileUrl.mockReset().mockResolvedValue("file:///project/page.html");
    mocks.openLocalFileInBrowser.mockReset();
    openWorkspaceFileTab.mockReset();
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    useAppStore.setState({
      conversationId: "conv-file", activeConversationDraftId: null, pendingConversationSwitchId: null,
      workingDirectory: "/project", conversations: [], draft: "保留草稿",
      openWorkspaceFileTab,
    });
  });

  afterEach(() => {
    mocks.desktopEnabled = false;
    useAppStore.setState({ openWorkspaceFileTab: originalOpenWorkspaceFileTab });
    vi.restoreAllMocks();
  });

  it("allows a created HTML caller to use the real browser setting and the file's conversation owner", async () => {
    const onOpenInApp = vi.fn();
    expect(openWorkspaceFileLink({ ...target, conversationId: "historical-owner" }, undefined, onOpenInApp,
      { browserEnabled: true, openInSidePanel: true })).toBe(true);
    await vi.waitFor(() => expect(mocks.openLocalFileInBrowser)
      .toHaveBeenCalledWith("file:///project/page.html", "historical-owner"));
    expect(mocks.browserSettings).toHaveBeenCalledWith("");
    expect(mocks.browserFileUrl).toHaveBeenCalledExactlyOnceWith("/project/page.html");
    expect(mocks.openPreferredFile).not.toHaveBeenCalled();
    expect(onOpenInApp).not.toHaveBeenCalled();
    expect(openWorkspaceFileTab).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-file", draft: "保留草稿" });
  });

  it("sets the actual HTML fragment without changing the native URL's encoded filename", async () => {
    mocks.browserFileUrl.mockResolvedValue("file:///project/page%23draft%2520.html");
    openWorkspaceFileLink({ ...target, path: "page#draft%20.html", urlFragment: "章节%20A" });
    await vi.waitFor(() => expect(mocks.openLocalFileInBrowser).toHaveBeenCalledExactlyOnceWith(
      "file:///project/page%23draft%2520.html#%E7%AB%A0%E8%8A%82%20A", "conv-file"));
    expect(mocks.browserFileUrl).toHaveBeenCalledExactlyOnceWith("/project/page#draft%20.html");
    expect(openWorkspaceFileTab).not.toHaveBeenCalled();
  });

  it("independently disables HTML browser routing without changing the default side panel", async () => {
    openWorkspaceFileLink(target, undefined, undefined, { browserEnabled: false });
    await vi.waitFor(() => expect(openWorkspaceFileTab).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-file", executionCwd: "/project" }),
      "/project/page.html", "page.html", undefined,
      { column: undefined, endLine: undefined, endColumn: undefined, isPreview: true },
    ));
    expect(mocks.browserSettings).not.toHaveBeenCalled();
    expect(mocks.browserFileUrl).not.toHaveBeenCalled();
    expect(mocks.openPreferredFile).not.toHaveBeenCalled();
  });

  it("retains a standalone environment target on its exact file owner", () => {
    openWorkspaceFileLink({ ...target, environmentId: "original-executor" });
    expect(openWorkspaceFileTab).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-file", executionCwd: "/project", environmentId: "original-executor" }),
      "/project/page.html", "page.html", undefined,
      { column: undefined, endLine: undefined, endColumn: undefined, isPreview: true },
    );
    expect(mocks.tryOpenWithPluginFileViewer).not.toHaveBeenCalled();
    expect(mocks.browserFileUrl).not.toHaveBeenCalled();
  });

  it.each(["page.html", "page.HTM", "source.ts"])("uses the preferred-file owner for an unmodified native file request: %s", path => {
    const onOpenInApp = vi.fn();
    openWorkspaceFileLink({ ...target, path, line: 84 }, undefined, onOpenInApp, nativeFileOptions);
    expect(mocks.openPreferredFile).toHaveBeenCalledExactlyOnceWith(
      "/project/" + path, "/project", 84, expect.any(Function), { column: undefined },
    );
    expect(onOpenInApp).toHaveBeenCalledTimes(1);
    expect(openWorkspaceFileTab).not.toHaveBeenCalled();
    expect(mocks.browserSettings).not.toHaveBeenCalled();
    expect(mocks.browserFileUrl).not.toHaveBeenCalled();
  });

  it("keeps the exact execution owner and location in the preferred receipt's file-view fallback", () => {
    const fileOwner = { scopeId: "conversation:historical-owner", conversationId: "historical-owner",
      executionCwd: "/historical/run", browserRoot: "/historical/browser", environmentId: "historical-environment" };
    openWorkspaceFileLink({ path: "src/page.html", name: "page.html", fileOwner, pathRoot: fileOwner.executionCwd, line: 84 },
      undefined, undefined, nativeFileOptions);
    expect(mocks.openPreferredFile).toHaveBeenCalledExactlyOnceWith(
      "/historical/run/src/page.html", "/historical/run", 84, expect.any(Function), { column: undefined },
    );
    expect(openWorkspaceFileTab).toHaveBeenCalledExactlyOnceWith(
      fileOwner, "/historical/run/src/page.html", "page.html", 84,
      { column: undefined, endLine: undefined, endColumn: undefined, isPreview: false },
    );
  });

  it("resolves the projectless conversation's actual cwd when an absolute file has an empty workspace parameter", () => {
    useAppStore.setState({ workingDirectory: "", conversations: [
      { id: "conv-file", title: "Projectless", updatedAt: "", executionCwd: "/projectless/run",
        projectlessBrowserRoot: "/projectless/browser" },
    ] });
    openWorkspaceFileLink({ ...target, path: "/projectless/run/source.ts", workspaceRoot: "", line: 42 },
      undefined, undefined, nativeFileOptions);
    expect(mocks.openPreferredFile).toHaveBeenCalledExactlyOnceWith(
      "/projectless/run/source.ts", "/projectless/run", 42, expect.any(Function), { column: undefined },
    );
    expect(openWorkspaceFileTab).toHaveBeenCalledExactlyOnceWith(
      { scopeId: "conversation:conv-file", conversationId: "conv-file", executionCwd: "/projectless/run", browserRoot: "/projectless/browser" },
      "/projectless/run/source.ts", "source.ts", 42,
      { column: undefined, endLine: undefined, endColumn: undefined, isPreview: false },
    );
  });

  it("sends an absolute native file through the existing preferred opener without requiring a cwd", () => {
    useAppStore.setState({ conversationId: null, workingDirectory: "", conversations: [] });
    const onOpenInApp = vi.fn();
    openWorkspaceFileLink({ path: "/tmp/source.ts", workspaceRoot: "", conversationId: null, line: 42 },
      undefined, onOpenInApp, nativeFileOptions);
    expect(mocks.openPreferredFile).toHaveBeenCalledExactlyOnceWith(
      "/tmp/source.ts", undefined, 42, expect.any(Function), { column: undefined },
    );
    expect(onOpenInApp).toHaveBeenCalledTimes(1);
  });

  it("retains existing generic-link defaults for a modified HTML file and a modified source file", () => {
    openWorkspaceFileLink({ ...target, line: 27, column: 4, endLine: 31, endColumn: 9 }, { metaKey: true });
    expect(openWorkspaceFileTab).toHaveBeenCalledWith(expect.any(Object), "/project/page.html", "page.html", 27,
      { column: 4, endLine: 31, endColumn: 9, isPreview: false });
    expect(mocks.openPreferredFile).not.toHaveBeenCalled();
    openWorkspaceFileLink({ ...target, path: "source.ts", line: 7 }, { metaKey: true });
    expect(mocks.openPreferredFile).toHaveBeenCalledExactlyOnceWith(
      "/project/source.ts", "/project", 7, expect.any(Function), { column: undefined },
    );
  });

  it.each([
    { conversationId: "other" },
    { activeConversationDraftId: "other-draft" },
    { pendingConversationSwitchId: "other" },
  ])("retains the existing preferred receipt guard after an owner boundary changes: %j", async boundary => {
    const receipt = deferred<void>();
    mocks.openPreferredFile.mockImplementation((_path: string, _root: string, _line: number, onOpenInApp: () => void) =>
      receipt.promise.then(onOpenInApp));
    const onOpenInApp = vi.fn();
    openWorkspaceFileLink({ ...target, line: 84 }, undefined, onOpenInApp, nativeFileOptions);
    useAppStore.setState({ ...boundary, draft: "仍保留草稿" });
    receipt.resolve(undefined);
    await receipt.promise;
    expect(onOpenInApp).not.toHaveBeenCalled();
    expect(openWorkspaceFileTab).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("仍保留草稿");
  });

  for (const browserEnabled of [false, true]) {
    it.each([
      { conversationId: "other" },
      { activeConversationDraftId: "other-draft" },
      { pendingConversationSwitchId: "other" },
    ])(`retains the browser=${browserEnabled} receipt guard after an owner boundary changes: %j`, async boundary => {
      const settings = deferred<{ browserEnabled: boolean }>();
      mocks.browserSettings.mockReturnValue(settings.promise);
      openWorkspaceFileLink(target, undefined, undefined, { browserEnabled: true, openInSidePanel: true });
      await vi.waitFor(() => expect(mocks.browserSettings).toHaveBeenCalled());
      useAppStore.setState({ ...boundary, draft: "仍保留草稿" });
      settings.resolve({ browserEnabled });
      await settings.promise;
      await Promise.resolve();
      expect(openWorkspaceFileTab).not.toHaveBeenCalled();
      expect(mocks.openLocalFileInBrowser).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("仍保留草稿");
    });
  }
});
