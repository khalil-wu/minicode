/* @vitest-environment jsdom */

import { createRequire } from "node:module";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { useAppStore } from "../stores";
import { applyReducedMotion, reducedMotionFor } from "../stores/shared-helpers";
import { closeCodeReview, openCodeReview } from "../lib/code-review-navigation";
import { handlePreviewEvent } from "../chat/preview-events";
import type { ServerEvent } from "../protocol/events";
import { embeddedBrowserSettings, embeddedBrowserSettingsSnapshot } from "../../tests/support/browser-settings";
import type { EmbeddedBrowserState, EmbeddedBrowserSettingsSnapshot, EmbeddedBrowserSettingsPatch } from "../desktop/runtime";
import { BrowserPanel, formatUnfocusedBrowserAddress, normalizeBrowserInput, type BrowserPanelHandle } from "./BrowserPanel";
import { BrowserDownloadsControl } from "./BrowserDownloadsPopover";
import { useDesktopEvents } from "../hooks/useDesktopEvents";
import { ContextMenu } from "../components/ContextMenu";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { hydrateMessages } from "../chat/transcript-hydration";
import { __resetOpenWebInBrowserForTests, focusBrowserAddressBar, isBackgroundBrowserPage, openLocalFileInBrowser, openWebInBrowser, projectBrowserRequestEvent, refreshWebInBrowser, reopenBrowserTab, returnToBrowserPage, subscribeBrowserRequests } from "../chat/open-web-in-browser";
import { readBrowserWorkbench, writeBrowserWorkbench } from "../stores/browser-workbench";
import * as toastModule from "../overlays/ToastContainer";
const preferencesMock = vi.hoisted(() => ({ current: null as { showFullUrl: boolean; localUrlOpenTarget?: string; urlOpenTarget?: string; annotationScreenshotsMode?: string } | null }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: preferencesMock.current, error: "", update: vi.fn() }) }));
vi.mock("./browser-annotation-capture", () => ({ captureBrowserAnnotationAttachments: vi.fn(async () => ({ attachments: [], attachmentRefs: [], composerAttachments: [] })) }));
const recentOpen = vi.hoisted(() => ({ artifact: vi.fn(), attachment: vi.fn(), workspace: vi.fn(), resources: vi.fn() }));
vi.mock("../chat/open-attachment-preview", async load => {
  const actual = await load<typeof import("../chat/open-attachment-preview")>();
  return { ...actual, openArtifactPreview: recentOpen.artifact, openAttachmentPreview: recentOpen.attachment,
    openWorkspaceFilePreview: (target: import("../chat/open-attachment-preview").WorkspaceFilePreviewTarget) => {
      recentOpen.workspace(target); return actual.openWorkspaceFilePreview(target);
    } };
});
vi.mock("../protocol/conversation-resources", async load => ({
  ...await load<typeof import("../protocol/conversation-resources")>(), fetchConversationResources: recentOpen.resources,
}));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

const runtimeMocks = vi.hoisted(() => ({
  capture: vi.fn(async ({ expectedUrl }: { expectedUrl: string }) => ({ mimeType: "image/png" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", width: 1, height: 1, url: expectedUrl })),
  pageCommand: vi.fn(async () => ({ zoomFactor: 1, origin: "https://example.com", hostname: "example.com", secure: true, cookieCount: 2 })),
  create: vi.fn(async () => ({ id: "browser-created", type: "updated", url: "about:blank", title: "新标签页", loading: false, canGoBack: false, canGoForward: false })),
  list: vi.fn(async () => []),
  navigate: vi.fn(async (conversationId: string, id: string, url: string) => ({
    id,
    conversationId,
    type: "updated" as const,
    url,
    title: url,
    loading: false,
    canGoBack: false,
    canGoForward: false,
  })),
  activate: vi.fn(async () => true),
  restoreTab: vi.fn<() => Promise<{ restored: boolean; superseded?: boolean }>>(),
  setBounds: vi.fn(async () => true),
  runAction: vi.fn(async () => true),
  getNavigationHistory: vi.fn(async () => [{ id: "native-entry", label: "Previous page", faviconUrl: null }]),
  goToHistoryEntry: vi.fn(async () => true),
  cloneTab: vi.fn(async () => true),
  inspect: vi.fn(async () => ({ ok: true, value: [] as unknown })),
  getSettings: vi.fn(async () => embeddedBrowserSettings({ origin: "https://example.com" })),
  setSettings: vi.fn(async (payload: EmbeddedBrowserSettingsPatch) => embeddedBrowserSettings({
    promptForDownloadLocation: payload.promptForDownloadLocation ?? false,
    origin: payload.origin ?? "https://example.com",
    permissions: payload.permission && payload.allowed ? [payload.permission] : [],
  })),
  clearSiteData: vi.fn(async () => true),
  close: vi.fn(async () => true),
  onEvent: vi.fn((_callback: (event: EmbeddedBrowserState) => void) => () => {}),
  onSettingsChanged: vi.fn((_callback: (settings: EmbeddedBrowserSettingsSnapshot) => void) => () => {}),
  history: vi.fn(async () => [] as Array<{ id: string; url: string; title: string; visitTime: number; source: "agent" | "other" }>),
  bookmarks: vi.fn(async () => [] as Array<{ id: string; url: string; title: string; folder?: string; addedAt?: number }>),
  addBookmark: vi.fn(async (item: { title: string; url: string; folder?: string }) => ({
    id: `desk-bm-${item.url}`,
    title: item.title,
    url: item.url,
    folder: item.folder ?? "",
    addedAt: Date.now(),
  })),
  removeBookmarks: vi.fn(async () => true),
  openExternal: vi.fn(async () => true),
  commentOverlay: vi.fn(async (payload: Record<string, unknown>) => {
    if (payload.action === "list") return { ok: true, sessions: [], comments: [] };
    if (payload.action === "open") {
      return {
        ok: true,
        sessionId: "sess-1",
        url: "https://example.com/",
        text: String(payload.text || ""),
        primaryAnchor: payload.primaryAnchor,
        additionalAnchors: [],
      };
    }
    if (payload.action === "add-anchor") {
      return {
        ok: true,
        sessionId: "sess-1",
        url: "https://example.com/",
        text: "",
        primaryAnchor: { id: "a1", selector: ".hero-cta", text: ".hero-cta" },
        additionalAnchors: [payload.anchor],
      };
    }
    if (payload.action === "submit-direct") {
      return {
        ok: true,
        comment: {
          id: "comment-1",
          url: "https://example.com/",
          text: String(payload.text || ""),
          primaryAnchor: { id: "a1", selector: ".hero-cta", text: ".hero-cta" },
          additionalAnchors: [{ id: "a2", selector: ".footer-link", text: ".footer-link" }],
          createdAt: Date.now(),
        },
        comments: [],
      };
    }
    return { ok: true };
  }),
  designOverlay: vi.fn(async (payload: Record<string, unknown>) => {
    if (payload.action === "list") return { ok: true, enabled: false, selectedSelector: "", entries: [] };
    if (payload.action === "upsert") {
      return {
        ok: true,
        enabled: true,
        selectedSelector: String(payload.selector || ".hero"),
        entries: [{ selector: String(payload.selector || ".hero"), styles: payload.styles || {} }],
      };
    }
    return { ok: true, enabled: true, selectedSelector: String(payload.selector || ""), entries: [] };
  }),
  recover: vi.fn(async () => ({ ok: true, recoveredUrl: "https://example.com/" })),
  downloads: vi.fn(async () => [] as Array<Record<string, unknown>>),
  downloadAction: vi.fn(async () => ({ ok: true })),
  onDownloadsChanged: vi.fn((_cb: (records: Array<Record<string, unknown>>) => void) => () => {}),
  onDownloadPeek: vi.fn((_cb: (record: Record<string, unknown>) => void) => () => {}),
  cursorArrived: vi.fn(async () => ({ ok: true })),
  releaseAgentControl: vi.fn(async () => 1),
  onCursorState: vi.fn((_cb: (state: Record<string, unknown>) => void) => () => {}),
  cuaPip: { current: null as null | Record<string, unknown> },
  pets: { current: null as null | Record<string, unknown> },
  windowControls: { current: null as null | Record<string, unknown> },
  setSitePolicy: vi.fn(async () => ({ sites: [] })),
  setAudioMuted: { current: null as null | ((request: { browserTabId: string; conversationId: string; muted: boolean }) => Promise<unknown> | unknown) },
}));
const nativeListeners = new Set<(event: EmbeddedBrowserState) => void>();
const downloadListListeners = new Set<(records: Array<Record<string, unknown>>) => void>();
const downloadPeekListeners = new Set<(record: Record<string, unknown>) => void>();
const cursorStateListeners = new Set<(state: Record<string, unknown>) => void>();
const emitNative = (event: EmbeddedBrowserState) => { for (const listener of [...nativeListeners]) listener(event); };
const emitDownloadsChanged = (records: Array<Record<string, unknown>>) => { for (const listener of [...downloadListListeners]) listener(records); };
const emitDownloadPeek = (record: Record<string, unknown>) => { for (const listener of [...downloadPeekListeners]) listener(record); };
const emitCursorState = (state: Record<string, unknown>) => { for (const listener of [...cursorStateListeners]) listener(state); };
const feedbackMocks = vi.hoisted(() => ({ send: vi.fn(async (_options: Record<string, unknown>) => true) }));
vi.mock("../chat/send-chat-message", () => ({ sendChatMessage: feedbackMocks.send }));

vi.mock("../desktop/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../desktop/runtime")>();
  return {
    ...actual,
    desktop: () => ({ onDeepLink: () => () => {}, hideNotifications: async () => true, menu: { setState: vi.fn(async () => true) }, embeddedBrowser: {
      pageCommand: runtimeMocks.pageCommand,
      getSitePolicy: vi.fn(async () => null),
      setSitePolicy: runtimeMocks.setSitePolicy,
      ...(runtimeMocks.setAudioMuted.current ? { setAudioMuted: runtimeMocks.setAudioMuted.current } : {}),
      commentOverlay: runtimeMocks.commentOverlay,
      designOverlay: runtimeMocks.designOverlay,
      recover: runtimeMocks.recover,
      restoreTab: runtimeMocks.restoreTab,
      downloads: runtimeMocks.downloads,
      downloadAction: runtimeMocks.downloadAction,
      onDownloadsChanged: runtimeMocks.onDownloadsChanged,
      onDownloadPeek: runtimeMocks.onDownloadPeek,
      cursorArrived: runtimeMocks.cursorArrived,
      releaseAgentControl: runtimeMocks.releaseAgentControl,
      onCursorState: runtimeMocks.onCursorState,
    }, windowControls: { getState: async () => ({ isFocused: false }), onStateChanged: () => () => {}, ...runtimeMocks.windowControls.current }, ...(runtimeMocks.cuaPip.current ? { cuaPip: runtimeMocks.cuaPip.current } : {}), ...(runtimeMocks.pets.current ? { pets: runtimeMocks.pets.current } : {}), browser: { history: runtimeMocks.history, bookmarks: runtimeMocks.bookmarks, addBookmark: runtimeMocks.addBookmark, removeBookmarks: runtimeMocks.removeBookmarks }, preferences: { ...sidebarWidthHost, get: async () => ({
      defaultTaskDirectory: "C:/browser-tasks", defaultPermissionMode: "bypass", defaultWorkspaceFullView: false,
    }) } }),
    browserBookmarksList: runtimeMocks.bookmarks,
    browserBookmarkAdd: runtimeMocks.addBookmark,
    browserBookmarksRemove: runtimeMocks.removeBookmarks,
    browserHistorySearch: runtimeMocks.history,
    isDesktop: () => true,
    embeddedBrowserCreate: runtimeMocks.create,
    embeddedBrowserCapture: runtimeMocks.capture,
    embeddedBrowserList: runtimeMocks.list,
    embeddedBrowserActivate: runtimeMocks.activate,
    embeddedBrowserSetBounds: runtimeMocks.setBounds,
    embeddedBrowserNavigate: runtimeMocks.navigate,
    embeddedBrowserRunAction: runtimeMocks.runAction,
    embeddedBrowserGetNavigationHistory: runtimeMocks.getNavigationHistory,
    embeddedBrowserGoToHistoryEntry: runtimeMocks.goToHistoryEntry,
    embeddedBrowserCloneTab: runtimeMocks.cloneTab,
    embeddedBrowserInspect: runtimeMocks.inspect,
    embeddedBrowserGetSettings: runtimeMocks.getSettings,
    embeddedBrowserSetSettings: runtimeMocks.setSettings,
    embeddedBrowserClearSiteData: runtimeMocks.clearSiteData,
    embeddedBrowserClose: runtimeMocks.close,
    onEmbeddedBrowserEvent: runtimeMocks.onEvent,
    onEmbeddedBrowserSettingsChanged: runtimeMocks.onSettingsChanged,
    openExternal: runtimeMocks.openExternal,
  };
});

const loadOccludedSnapshot = async () => {
  await waitFor(() => expect(document.querySelector(".mc-browser-occluded-snapshot")).not.toBeNull());
  fireEvent.load(document.querySelector(".mc-browser-occluded-snapshot")!);
};

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const pending = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

const page = (id: string, title: string, url: string, active?: boolean) => ({
  id, title, url, active,
  conversationId: "conv-browser",
  type: "updated" as const,
  loading: false, canGoBack: false, canGoForward: false,
});

const openBrowserAction = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name: "浏览器选项" }));
  fireEvent.click((screen.queryByRole("menuitem", { name }) ?? screen.getByRole("menuitemcheckbox", { name })));
};

const testSelection = (selector = "#target") => ({
  ok: true,
  value: { selector, text: "Test target", rect: { x: 10, y: 20, width: 110, height: 44 }, viewport: { width: 800, height: 600 } },
});

const selectAnnotation = async () => {
  runtimeMocks.inspect.mockResolvedValueOnce(testSelection());
  fireEvent.contextMenu(screen.getByRole("button", { name: "询问 ChatGPT" }));
  return screen.findByRole("region", { name: "页面批注" });
};

describe("BrowserPanel", () => {
  it.each(["close button", "Escape"])("returns focus to the downloads trigger after %s dismissal", async dismissal => {
    runtimeMocks.downloads.mockResolvedValueOnce([{ id: "test", state: "completed", filename: "Test.txt" }]);
    render(<BrowserDownloadsControl />);
    const trigger = await screen.findByRole("button", { name: "下载" });
    fireEvent.click(trigger);
    const close = await screen.findByRole("button", { name: "关闭下载列表" });
    close.focus();
    expect(document.activeElement).toBe(close);
    if (dismissal === "Escape") fireEvent.keyDown(close, { key: "Escape" });
    else fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "浏览器下载" })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps focus on an outside control when its pointer dismisses the downloads popover", async () => {
    runtimeMocks.downloads.mockResolvedValueOnce([{ id: "test", state: "completed", filename: "Test.txt" }]);
    render(<><button type="button">Outside</button><BrowserDownloadsControl /></>);
    fireEvent.click(await screen.findByRole("button", { name: "下载" }));
    await screen.findByRole("dialog", { name: "浏览器下载" });
    const outside = screen.getByRole("button", { name: "Outside" });
    outside.focus();
    fireEvent.pointerDown(outside);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "浏览器下载" })).toBeNull());
    expect(document.activeElement).toBe(outside);
  });

  it("opens and resubmits a native local-file request without turning the file URL into a search", async () => {
    const url = "file:///Volumes/D/AI%E6%B5%8B%E8%AF%95/genghis-xiongnu.html";
    render(<BrowserPanel />);
    act(() => { expect(openLocalFileInBrowser(url, "conv-browser")).toBe(true); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledWith("conv-browser", expect.any(String), url));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    await waitFor(() => expect(address.value).toBe(url));
    const id = runtimeMocks.navigate.mock.calls[0][1];
    expect(normalizeBrowserInput(url)).toBe(url);
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(2));
    expect(runtimeMocks.navigate).toHaveBeenLastCalledWith("conv-browser", id, url);
    expect(runtimeMocks.openExternal).not.toHaveBeenCalled();
  });

  it("hides the previous native page while a new local blank tab is selected", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("visible-page", "Visible native page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Visible native page" });
    runtimeMocks.setBounds.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenCalledWith({
      id: "visible-page", conversationId: "conv-browser", x: 0, y: 0, width: 0, height: 0,
    }));
    expect((screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement).value).toBe("");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Visible native page" }));
    await waitFor(() => expect(runtimeMocks.activate).toHaveBeenCalledWith("conv-browser", "visible-page"));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("does not expose a temporary, closable tab before the saved page is restored", async () => {
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    const changed = vi.fn();
    render(<BrowserPanel externalTabs onTabsChanged={changed} />);
    expect(changed.mock.calls.every(([tabs]) => tabs.length === 0)).toBe(true);
    await act(async () => listing.resolve([page("saved", "Saved", "https://preview.example", true)]));
    expect(changed.mock.calls.at(-1)![0]).toMatchObject([{ id: "saved", active: true }]);
    expect(changed.mock.calls.flatMap(([tabs]) => tabs).every(tab => tab.id === "saved")).toBe(true);
  });

  it.each(["newTabRight", "duplicate"] as const)("inserts %s next to the chosen page without stealing a later focus change", async command => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser" });
    runtimeMocks.list.mockResolvedValueOnce([
      page("source", "Source", "https://preview.example/source"),
      page("end", "End", "https://preview.example/end", true),
    ]);
    const ref = createRef<BrowserPanelHandle>();
    const changed = vi.fn();
    render(<><textarea aria-label="Draft" /><BrowserPanel ref={ref} externalTabs onTabsChanged={changed} /></>);
    await waitFor(() => expect(runtimeMocks.activate).toHaveBeenCalledWith("conv-browser", "end"));
    const draft = screen.getByRole("textbox", { name: "Draft" });
    act(() => draft.focus());
    act(() => { ref.current![command]!("source"); });
    const tabs = changed.mock.calls.at(-1)![0];
    expect(tabs).toMatchObject([{ id: "source", active: false },
      { url: command === "duplicate" ? "https://preview.example/source" : "", active: true }, { id: "end", active: false }]);
    if (command === "newTabRight") {
      expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索或输入网址" }));
      act(() => draft.focus());
      await act(() => new Promise<void>(resolve => window.setTimeout(resolve, 0)));
      expect(document.activeElement).toBe(draft);
    }
    act(() => { ref.current![command]!("gone"); });
    expect(changed.mock.calls.at(-1)![0]).toHaveLength(3);
  });

  it.each(["keyboard", "pointer"])("replaces only the local blank when accepting an open-tab suggestion by %s", async method => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", draft: "Unsent test draft" });
    runtimeMocks.list.mockResolvedValueOnce([
      page("guide", "Guide", "https://preview.example/guide"),
      page("index", "Index", "https://preview.example/index", true),
    ]);
    const ref = createRef<BrowserPanelHandle>();
    const onTabClosed = vi.fn();
    const onLastTabClosed = vi.fn();
    const onTabsChanged = vi.fn();
    render(<BrowserPanel ref={ref} externalTabs onTabClosed={onTabClosed} onLastTabClosed={onLastTabClosed} onTabsChanged={onTabsChanged} />);
    await waitFor(() => expect(runtimeMocks.activate).toHaveBeenCalledWith("conv-browser", "index"));
    act(() => ref.current!.newTabRight!("index"));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    await waitFor(() => expect(document.activeElement).toBe(address));
    const blank = readBrowserWorkbench("conv-browser")!.activeId;
    fireEvent.change(address, { target: { value: "Guide" } });
    const option = screen.getByRole("option", { name: /Guide/ });
    if (method === "keyboard") {
      fireEvent.keyDown(address, { key: "ArrowDown" });
      expect(option.getAttribute("aria-selected")).toBe("true");
      fireEvent.submit(address.closest("form")!);
    } else {
      fireEvent.mouseDown(option);
    }
    expect(onTabClosed).toHaveBeenCalledExactlyOnceWith(blank, false);
    expect(onLastTabClosed).not.toHaveBeenCalled();
    expect(onTabsChanged).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: "guide", active: true }), expect.objectContaining({ id: "index", active: false }),
    ]);
    expect(readBrowserWorkbench("conv-browser")?.tabs.map(tab => tab.id)).toEqual(["guide", "index"]);
    expect(runtimeMocks.activate).toHaveBeenLastCalledWith("conv-browser", "guide");
    expect(runtimeMocks.close).not.toHaveBeenCalled();
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Unsent test draft");
  });

  it("keeps a native blank with history when switching via an open-tab suggestion", async () => {
    runtimeMocks.list.mockResolvedValueOnce([
      { ...page("previous", "Previous", "about:blank", true), canGoBack: true },
      page("guide", "Guide", "https://preview.example/guide"),
    ]);
    const onTabClosed = vi.fn();
    render(<BrowserPanel onTabClosed={onTabClosed} />);
    await screen.findByRole("tab", { name: "Previous" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "Guide" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: /Guide/ }));
    expect(screen.getByRole("tab", { name: "Guide", selected: true })).toBeTruthy();
    expect(readBrowserWorkbench("conv-browser")?.tabs.map(tab => tab.id)).toEqual(["previous", "guide"]);
    expect(onTabClosed).not.toHaveBeenCalled();
    expect(runtimeMocks.close).not.toHaveBeenCalled();
  });

  it("adopts a native child page without replaying its POST navigation and applies the saved new-tab device preference", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", draft: "Keep source draft" });
    runtimeMocks.list.mockResolvedValueOnce([page("original-opener", "Original opener", "https://source.example/", true)]);
    runtimeMocks.getSettings.mockResolvedValueOnce(embeddedBrowserSettings({ deviceToolbarAlwaysOnNewTabs: true, origin: "https://example.com" }));
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Original opener" });
    await act(async () => { await Promise.resolve(); });
    act(() => emitNative({ ...page("native-child", "Original POST destination", "https://source.example/submitted"), type: "page" }));
    await screen.findByRole("tab", { name: "Original POST destination" });
    expect(screen.getByRole("tab", { name: "Original POST destination" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("group", { name: "设备工具栏" })).toBeTruthy();
    expect((screen.getByRole("spinbutton", { name: "视口宽度" }) as HTMLInputElement).value).toBe("390");
    expect(runtimeMocks.create).not.toHaveBeenCalled(); expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep source draft");
  });

  it("inserts a native background page beside its source while preserving the selected tab, address draft and navigation", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", draft: "Keep source draft" });
    runtimeMocks.list.mockResolvedValueOnce([
      page("original-opener", "Original opener", "https://source.example/", true),
      page("existing-next", "Existing next", "https://source.example/next"),
    ]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Original opener" });
    await act(async () => { await Promise.resolve(); });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "https://unsent.example/original-draft" } });
    runtimeMocks.activate.mockClear(); runtimeMocks.setBounds.mockClear();
    act(() => emitNative({ ...page("native-background", "Original background page", "https://source.example/background", false),
      type: "page", insertToRightOfTabId: "original-opener" }));
    await screen.findByRole("tab", { name: "Original background page" });
    act(() => emitNative({ ...page("native-background", "Loaded background page", "https://source.example/background"), type: "updated" }));
    expect(screen.getAllByRole("tab").map(tab => tab.getAttribute("title"))).toEqual([
      "Original opener", "Loaded background page", "Existing next",
    ]);
    expect(screen.getByRole("tab", { name: "Original opener" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Loaded background page" }).getAttribute("aria-selected")).toBe("false");
    expect((address as HTMLInputElement).value).toBe("https://unsent.example/original-draft");
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds.mock.calls.some(([bounds]) => bounds.id === "native-background")).toBe(false);
    expect(runtimeMocks.create).not.toHaveBeenCalled(); expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep source draft");
    fireEvent.click(screen.getByRole("tab", { name: "Loaded background page" }));
    await waitFor(() => expect(runtimeMocks.activate).toHaveBeenCalledWith("conv-browser", "native-background"));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    act(() => emitNative({ ...page("original-opener", "Original opener", "https://source.example/"), type: "closed" }));
    expect(screen.getByRole("tab", { name: "Loaded background page" }).getAttribute("aria-selected")).toBe("true");
  });

  it.each(["toggle-annotation-mode", "bookmark-page"] as const)("routes %s only from the active guest to the visible browser", async type => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser" });
    runtimeMocks.list.mockResolvedValueOnce([page("active-native", "Active native page", "https://source.example/", true)]);
    const name = `browser:${type}`, command = vi.fn();
    window.addEventListener(name, command);
    try {
      render(<BrowserPanel />);
      await screen.findByRole("tab", { name: "Active native page" });
      const event = { ...page("active-native", "Active native page", "https://source.example/"), type };
      act(() => emitNative({ ...event, id: "another-tab" }));
      act(() => emitNative({ ...event, conversationId: "another-owner" }));
      expect(command).not.toHaveBeenCalled();
      act(() => emitNative(event));
      expect(command).toHaveBeenCalledTimes(1);
      act(() => useAppStore.setState({ pendingConversationSwitchId: "new-owner" }));
      act(() => emitNative(event));
      act(() => useAppStore.setState({ pendingConversationSwitchId: null, rightPanelOpen: false }));
      act(() => emitNative(event));
      expect(command).toHaveBeenCalledTimes(1);
      expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    } finally { window.removeEventListener(name, command); }
  });

  it("routes native guest number shortcuts through the existing tab and chat consumers with the original owner", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", draft: "Keep source draft" });
    runtimeMocks.list.mockResolvedValueOnce([page("active-native", "Active native page", "https://source.example/", true)]);
    const tab = vi.fn(), chat = vi.fn();
    window.addEventListener("select-numbered-tab", tab); window.addEventListener("select-numbered-chat", chat);
    try {
      render(<BrowserPanel />);
      await screen.findByRole("tab", { name: "Active native page" });
      act(() => emitNative({ ...page("active-native", "Active native page", "https://source.example/"), type: "numbered-shortcut", numberedShortcut: { target: "tabs", index: 2 } }));
      act(() => emitNative({ ...page("active-native", "Active native page", "https://source.example/"), type: "numbered-shortcut", numberedShortcut: { target: "sidebar", index: 1 } }));
      expect(tab).toHaveBeenCalledTimes(1); expect(chat).toHaveBeenCalledTimes(1);
      expect((tab.mock.calls[0][0] as CustomEvent).detail).toEqual({ index: 2, conversationId: "conv-browser", surface: "sidebar" });
      expect((chat.mock.calls[0][0] as CustomEvent).detail).toEqual({ index: 1, conversationId: "conv-browser", surface: "sidebar" });
      expect(useAppStore.getState().draft).toBe("Keep source draft");
      expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("select-numbered-tab", tab); window.removeEventListener("select-numbered-chat", chat);
    }
  });

  it("keeps native guest number commands out of other tabs, switched conversations and hidden surfaces", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser" });
    runtimeMocks.list.mockResolvedValueOnce([page("active-native", "Active native page", "https://source.example/", true)]);
    const select = vi.fn(); window.addEventListener("select-numbered-tab", select);
    try {
      render(<BrowserPanel />);
      await screen.findByRole("tab", { name: "Active native page" });
      const event: EmbeddedBrowserState = { ...page("active-native", "Active native page", "https://source.example/"), type: "numbered-shortcut", numberedShortcut: { target: "tabs", index: 1 } };
      act(() => emitNative({ ...event, id: "other-native", title: "Never create this page" }));
      act(() => emitNative({ ...event, conversationId: "retired-owner" }));
      act(() => useAppStore.setState({ pendingConversationSwitchId: "next-owner" }));
      act(() => emitNative(event));
      act(() => useAppStore.setState({ pendingConversationSwitchId: null, rightPanelOpen: false }));
      act(() => emitNative(event));
      expect(select).not.toHaveBeenCalled();
      expect(screen.queryByRole("tab", { name: "Never create this page" })).toBeNull();
    } finally { window.removeEventListener("select-numbered-tab", select); }
  });

  it("opens a native guest external link through the existing action without borrowing a new tab or conversation", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", draft: "Keep source draft" });
    runtimeMocks.list.mockResolvedValueOnce([page("active-native", "Active native page", "https://source.example/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Active native page" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "https://unsent.example/draft" } });
    const event: EmbeddedBrowserState = { ...page("active-native", "Active native page", "https://source.example/"), type: "external-link-request", requestedUrl: "https://destination.example/actually-clicked" };
    act(() => emitNative(event));
    expect(runtimeMocks.openExternal).toHaveBeenCalledExactlyOnceWith("https://destination.example/actually-clicked");
    expect((address as HTMLInputElement).value).toBe("https://unsent.example/draft");
    expect(useAppStore.getState().draft).toBe("Keep source draft");
    act(() => emitNative({ ...event, id: "other-native" }));
    act(() => emitNative({ ...event, conversationId: "retired-owner" }));
    act(() => useAppStore.setState({ pendingConversationSwitchId: "next-owner" }));
    act(() => emitNative(event));
    act(() => useAppStore.setState({ conversationId: "next-owner", pendingConversationSwitchId: null, draft: "Keep next draft" }));
    act(() => emitNative(event));
    expect(runtimeMocks.openExternal).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled(); expect(runtimeMocks.create).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep next draft");
  });

  it("keeps unsupported inspection controls out of every browser menu and closes the final native tab through its host", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("last-page", "Final page", "https://example.com/", true)]);
    const onLastTabClosed = vi.fn();
    render(<BrowserPanel onLastTabClosed={onLastTabClosed} />);
    await screen.findByRole("tab", { name: "Final page" });
    expect(screen.queryByRole("button", { name: "选择元素" })).toBeNull();
    expect(screen.queryByRole("button", { name: "添加页面批注" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "浏览器选项" }));
    expect(screen.queryByRole("menuitem", { name: "打开页面诊断" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu", { name: "浏览器选项" }), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "关闭 Final page" }));
    await waitFor(() => expect(onLastTabClosed).toHaveBeenCalledTimes(1));
    expect(runtimeMocks.close).toHaveBeenCalledWith("conv-browser", "last-page");
  });
  it("preserves an unsubmitted address through same-URL title/favicon/loading events", async () => {
    const listeners = new Set<(event: EmbeddedBrowserState) => void>();
    runtimeMocks.onEvent.mockImplementation(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; });
    runtimeMocks.list.mockResolvedValueOnce([page("address-draft", "Initial title", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Initial title" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://unsent.example/new" } });
    act(() => { for (const listener of listeners) listener({ ...page("address-draft", "New title", "https://example.com/", true), loading: true, favicon: "https://example.com/favicon.ico" }); });
    expect(address.value).toBe("https://unsent.example/new");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledWith("conv-browser", "address-draft", "https://unsent.example/new"));
  });
  beforeEach(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith("minicode.browserWorkbench:")) localStorage.removeItem(key);
    preferencesMock.current = null;
    vi.clearAllMocks();
    recentOpen.artifact.mockImplementation(() => { useAppStore.getState().setRightStackTab("preview"); return true; });
    feedbackMocks.send.mockReset().mockResolvedValue(true);
    nativeListeners.clear();
    downloadListListeners.clear();
    downloadPeekListeners.clear();
    cursorStateListeners.clear();
    runtimeMocks.cuaPip.current = null;
    runtimeMocks.pets.current = null;
    runtimeMocks.onEvent.mockImplementation(callback => { nativeListeners.add(callback); return () => { nativeListeners.delete(callback); }; });
    runtimeMocks.onDownloadsChanged.mockImplementation(callback => { downloadListListeners.add(callback); return () => { downloadListListeners.delete(callback); }; });
    runtimeMocks.onDownloadPeek.mockImplementation(callback => { downloadPeekListeners.add(callback); return () => { downloadPeekListeners.delete(callback); }; });
    runtimeMocks.onCursorState.mockImplementation(callback => { cursorStateListeners.add(callback); return () => { cursorStateListeners.delete(callback); }; });
    runtimeMocks.onSettingsChanged.mockImplementation((_callback) => () => {});
    __resetOpenWebInBrowserForTests();
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    useAppStore.setState({
      conversationId: "conv-browser",
      pendingConversationSwitchId: null,
      rightStackTab: "tasks",
      rightPanelOpen: false,
      rightStackTabLocked: false,
      permissionMode: "bypass",
      workingDirectory: "C:/browser",
      conversationWorkbenchStates: {},
      conversations: [],
      sideChats: {},
      conversationMessages: {},
      previewLaunchProcesses: [],
      previewServers: [],
      livePreviewUrl: null,
      previewVerification: null,
      browserAnnotations: [],
      selectedMentions: [],
      messages: [],
      turnDiffs: {},
      diffReview: null,
    });
  });

  it("projects existing output recents with real type/time while excluding uploads and execution transport", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    const timestamp = Date.now() - 60_000;
    useAppStore.setState({ activeConversationDraftId: null, rightPanelOpen: true, rightStackTab: "browser", previewArtifact: null,
      messages: hydrateMessages([
        { id: "input", role: "user", content: "Use this input", timestamp,
          attachmentRefs: [{ id: "input-file", artifactId: "input-file", name: "private-input.txt", kind: "file", mediaType: "text/plain" }] },
        { id: "output", role: "assistant", content: "Produced output", timestamp,
          artifacts: [{ artifactId: "report", kind: "file", summary: "report.pdf", mediaType: "application/pdf" },
            { artifactId: "transport", kind: "text", summary: "Script completed" }],
          tool_calls: [{ id: "exec", name: "tool_exec", args: {}, status: "success", artifact_id: "transport", artifact_kind: "text", display_summary: "Script completed", started_at: timestamp }],
          reply_attachments: [{ path: "reports/output.csv", size: 12 }] },
      ]) });
    render(<BrowserPanel />);
    const recents = await screen.findByRole("region", { name: "最近工作" });
    expect(within(recents).getByRole("button", { name: "report.pdf" })).toBeTruthy();
    expect(within(recents).getByText("PDF")).toBeTruthy();
    expect(within(recents).getByText("电子表格")).toBeTruthy();
    expect(recents.querySelector("time")?.getAttribute("datetime")).toBe(new Date(timestamp).toISOString());
    expect(within(recents).queryByRole("button", { name: "private-input.txt" })).toBeNull();
    expect(within(recents).queryByRole("button", { name: "Script completed" })).toBeNull();
    expect(recentOpen.resources).not.toHaveBeenCalled();
  });

  it("reuses output state across repeated new tabs and owner switches without history reads or server creates", async ({ onTestFinished }) => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    const originalCreate = useAppStore.getState().createConversation;
    const create = vi.fn(originalCreate);
    onTestFinished(() => useAppStore.setState({ createConversation: originalCreate }));
    const output = (owner: string) => hydrateMessages([{ id: `${owner}-output`, role: "assistant", content: "", timestamp: 1000,
      artifacts: [{ artifactId: `${owner}-file`, kind: "file", summary: `${owner}.pdf`, mediaType: "application/pdf" }] }]);
    useAppStore.setState({ createConversation: create, activeConversationDraftId: null, rightPanelOpen: true, rightStackTab: "browser",
      messages: output("A"), previewArtifact: null });
    render(<BrowserPanel />);
    await screen.findByRole("button", { name: "A.pdf" });
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    act(() => useAppStore.setState({ conversationId: "owner-b", messages: output("B") }));
    await screen.findByRole("button", { name: "B.pdf" });
    act(() => useAppStore.setState({ conversationMessages: { "conv-browser": output("Background A") } }));
    expect(screen.queryByRole("button", { name: "Background A.pdf" })).toBeNull();
    expect(screen.queryByRole("button", { name: "A.pdf" })).toBeNull();
    act(() => useAppStore.setState({ conversationId: "conv-browser", messages: output("A") }));
    await screen.findByRole("button", { name: "A.pdf" });
    expect(recentOpen.resources).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled(); expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.list.mock.calls.map(([owner]) => owner)).toEqual(["conv-browser", "owner-b", "conv-browser"]);
  });

  it("opens an owned recent once and replaces exactly its blank tab without dropping the draft", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    const closed = vi.fn();
    useAppStore.setState({ activeConversationDraftId: null, rightPanelOpen: true, rightStackTab: "browser", draft: "Keep unsent input",
      messages: hydrateMessages([{ id: "produced", role: "assistant", content: "", timestamp: 1234,
        artifacts: [{ artifactId: "owned-report", kind: "file", summary: "owned.pdf", mediaType: "application/pdf" }] }]), previewArtifact: null });
    render(<BrowserPanel onLastTabClosed={closed} />);
    const row = await screen.findByRole("button", { name: "owned.pdf" });
    fireEvent.click(row); fireEvent.click(row);
    expect(recentOpen.artifact).toHaveBeenCalledExactlyOnceWith({ artifactId: "owned-report", name: "owned.pdf", mediaType: "application/pdf", kind: "file", conversationId: "conv-browser" });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "preview", draft: "Keep unsent input" });
    expect(runtimeMocks.close).not.toHaveBeenCalled();
  });

  it("keeps a declined recent open request retryable and does not replace its blank tab", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    recentOpen.artifact.mockReturnValueOnce(false);
    const closed = vi.fn();
    useAppStore.setState({ activeConversationDraftId: null, rightPanelOpen: true, rightStackTab: "browser", previewArtifact: null,
      messages: hydrateMessages([{ id: "produced", role: "assistant", content: "", timestamp: 1,
        artifacts: [{ artifactId: "retry", kind: "file", summary: "retry.pdf", mediaType: "application/pdf" }] }]) });
    render(<BrowserPanel onLastTabClosed={closed} />);
    fireEvent.click(await screen.findByRole("button", { name: "retry.pdf" }));
    expect(closed).not.toHaveBeenCalled();
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    fireEvent.click(screen.getByRole("button", { name: "retry.pdf" }));
    expect(recentOpen.artifact).toHaveBeenCalledTimes(2); expect(closed).toHaveBeenCalledTimes(1);
  });

  it("opens a produced workspace file through its real file-tab owner and keeps existing Tools available", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    const closed = vi.fn();
    useAppStore.setState({ activeConversationDraftId: null, rightPanelOpen: true, rightStackTab: "browser", previewArtifact: null,
      conversations: [{ id: "conv-browser", title: "Owner", executionCwd: "C:/actual-executor", workspaceRoot: "C:/project" }],
      workspaceFileTabs: [], messages: hydrateMessages([{ id: "produced", role: "assistant", content: "", timestamp: 1,
        reply_attachments: [{ path: "reports/output.md", size: 10 }] }]) });
    render(<BrowserPanel onLastTabClosed={closed} />);
    expect(await screen.findByRole("button", { name: "文件", exact: true })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "output.md" }));
    expect(recentOpen.workspace).toHaveBeenCalledWith(expect.objectContaining({ path: "reports/output.md", conversationId: "conv-browser" }));
    expect(useAppStore.getState().workspaceFileTabs.find(tab => tab.path === "reports/output.md")?.owner).toMatchObject({ conversationId: "conv-browser", executionCwd: "C:/actual-executor" });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("measures Recents after an initially hidden browser panel becomes visible", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      record: typeof observers[number];
      constructor(callback: ResizeObserverCallback) { this.record = { callback, targets: [] }; observers.push(this.record); }
      observe(target: Element) { this.record.targets.push(target); }
      unobserve() {} disconnect() {}
    });
    useAppStore.setState({ activeConversationDraftId: null, rightPanelOpen: false, rightStackTab: "browser", previewArtifact: null,
      messages: hydrateMessages([{ id: "produced", role: "assistant", content: "", timestamp: 1,
        artifacts: [{ artifactId: "measure", kind: "file", summary: "measure.pdf", mediaType: "application/pdf" }] }]) });
    render(<BrowserPanel />);
    expect(screen.queryByRole("region", { name: "最近工作" })).toBeNull();
    act(() => useAppStore.setState({ rightPanelOpen: true }));
    const list = await screen.findByRole("list", { name: "最近工作" });
    const root = list.closest<HTMLElement>("[data-new-tab-scroll-root]")!;
    const row = list.firstElementChild as HTMLElement;
    root.style.paddingBottom = "32px";
    Object.defineProperty(root, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(root, "offsetHeight", { configurable: true, value: 600 });
    Object.defineProperty(row, "offsetHeight", { configurable: true, value: 56 });
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue({ top: 0, height: 600 } as DOMRect);
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 240, height: 308 } as DOMRect);
    const observer = observers.find(item => item.targets.includes(list))!;
    act(() => observer.callback([], {} as ResizeObserver));
    expect(list.style.maxHeight).toBe("308px");
  });

  it("presents an authorized tool's exact native target and reports the real pane bounds", async () => {
    const listeners = new Set<(event: EmbeddedBrowserState) => void>();
    runtimeMocks.onEvent.mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
    const bounds = { x: 650, y: 80, left: 650, top: 80, right: 1330, bottom: 840, width: 680, height: 760, toJSON: () => ({}) };
    const originalBounds = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      return this.classList.contains("mc-browser-surface") ? bounds : originalBounds.call(this);
    });
    const target = { ...page("tool-native", "Tool page", "https://tool.example/"), type: "presentation-requested" as const };
    runtimeMocks.list.mockResolvedValueOnce([page("existing", "Existing page", "https://existing.example/", true), target]);
    const Harness = () => {
      useDesktopEvents();
      const visible = useAppStore(state => state.rightPanelOpen && state.rightStackTab === "browser");
      return visible ? <BrowserPanel /> : null;
    };
    render(<Harness />);
    act(() => { for (const listener of [...listeners]) listener(target); });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Tool page" }).getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(runtimeMocks.activate).toHaveBeenCalledWith("conv-browser", "tool-native"));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenCalledWith(expect.objectContaining({
      id: "tool-native", conversationId: "conv-browser", x: 650, y: 80, width: 680, height: 760,
    })));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled();
    expect(useAppStore.getState().rightStackTabLocked).toBe(false);
  });

  it.each(["closed", "switched"] as const)("does not reopen or reactivate a tool page after the user %s during native listing", async (action) => {
    const listeners = new Set<(event: EmbeddedBrowserState) => void>();
    runtimeMocks.onEvent.mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    const target = { ...page("tool-native", "Tool page", "https://tool.example/"), type: "presentation-requested" as const };
    const Harness = () => {
      useDesktopEvents();
      const visible = useAppStore(state => state.rightPanelOpen && state.rightStackTab === "browser");
      return visible ? <BrowserPanel /> : null;
    };
    render(<Harness />);
    act(() => { for (const listener of [...listeners]) listener(target); });
    await waitFor(() => expect(runtimeMocks.list).toHaveBeenCalledWith("conv-browser"));
    act(() => {
      if (action === "closed") useAppStore.getState().toggleRightPanel();
      else useAppStore.setState({ conversationId: "next-owner", rightPanelOpen: false });
    });
    runtimeMocks.activate.mockClear();
    await act(async () => listing.resolve([target]));
    act(() => { for (const listener of [...listeners]) listener(target); });
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled();
    act(() => useAppStore.getState().setRightStackTab("browser"));
    await screen.findByText("工具");
    expect(screen.queryByRole("tab", { name: "Tool page" })).toBeNull();
  });

  it("does not let a background owner or pending navigation steal the current pane", () => {
    const listeners = new Set<(event: EmbeddedBrowserState) => void>();
    runtimeMocks.onEvent.mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
    const Harness = () => { useDesktopEvents(); return null; };
    render(<Harness />);
    const target = { ...page("background", "Background", "https://background.example/"), type: "presentation-requested" as const };
    act(() => { for (const listener of listeners) listener({ ...target, conversationId: "another-owner" }); });
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    act(() => useAppStore.setState({ pendingConversationSwitchId: "next-owner" }));
    act(() => { for (const listener of listeners) listener(target); });
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(runtimeMocks.list).not.toHaveBeenCalled();
  });

  it("does not reactivate a native page when navigation resolves after the panel unmounts", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true)]);
    const navigation = pending<ReturnType<typeof page>>();
    const view = render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    runtimeMocks.navigate.mockReturnValueOnce(navigation.promise);
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "https://late.example/" } });
    fireEvent.submit(address.closest("form")!);
    view.unmount(); runtimeMocks.activate.mockClear();
    await act(async () => navigation.resolve(page("a", "Late page", "https://late.example/")));
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
  });

  it.each(["activate", "reconcile"])("reports an actual native %s failure while selecting a restored tab", async (operation) => {
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true)]);
    if (operation === "activate") runtimeMocks.activate.mockRejectedValueOnce(new Error("Native tab no longer available"));
    else {
      runtimeMocks.activate.mockResolvedValueOnce(false);
      runtimeMocks.list.mockRejectedValueOnce(new Error("Native tab no longer available"));
    }
    render(<BrowserPanel />);
    expect((await screen.findByRole("alert")).textContent).toContain("Native tab no longer available");
  });

  it("uses browser tab keyboard navigation and keeps IME Enter from submitting the address form", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true), page("b", "Page B", "https://b.example/")]);
    render(<BrowserPanel />);
    const first = await screen.findByRole("tab", { name: "Page A" });
    first.focus(); fireEvent.keyDown(first, { key: "ArrowRight" });
    const second = screen.getByRole("tab", { name: "Page B" });
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(second);
    expect(first.tabIndex).toBe(-1);
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    expect(fireEvent.keyDown(address, { key: "Enter", isComposing: true })).toBe(false);
    expect(fireEvent.keyDown(address, { key: "Enter", keyCode: 229 })).toBe(false);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("does not offer another conversation's turn changes from the preview", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("preview-tab", "Local preview", "http://localhost:4173/", true)]);
    useAppStore.setState({
      messages: [{ id: "answer", role: "assistant", content: "Done", artifacts: [], timestamp: 1, turnId: "turn-other" }],
      turnDiffs: { "conv-browser": { threadId: "another-owner", turnId: "turn-other", diff: "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new", updatedAt: 1 } },
    });
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Local preview" });
    expect(screen.queryByRole("button", { name: /审阅本轮/ })).toBeNull();
  });

  const restoreOwner = "conv-browser";
  const savedLocalTab = { id: "restored-origin", title: "Local page", url: "http://127.0.0.1:4173/annotation" };
  const saveTab = (snapshot = true) => writeBrowserWorkbench(restoreOwner, {
    activeId: savedLocalTab.id,
    tabs: [{ ...savedLocalTab, draftUrl: savedLocalTab.url, ...(snapshot ? { browserStorageId: "stored-page" } : {}) }],
  });

  it.each(["cancelled", "rejected"])("keeps %s history restoration failed until an explicit request reopens the same page", async failure => {
    saveTab();
    const { id, url, title } = savedLocalTab;
    if (failure === "cancelled") runtimeMocks.restoreTab.mockResolvedValueOnce({ restored: false });
    else runtimeMocks.restoreTab.mockRejectedValueOnce(new Error("User declined the browser request"));
    render(<BrowserPanel />);
    await screen.findByRole("alert");
    expect(runtimeMocks.restoreTab).toHaveBeenCalledWith({ id, conversationId: restoreOwner, browserStorageId: "stored-page" });
    act(() => emitNative({ ...page(id, title, url), type: "restored", isSuspended: false }));
    act(() => emitNative(page(id, title, url)));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(runtimeMocks.restoreTab).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    act(() => {
      returnToBrowserPage({ conversationId: restoreOwner, targetId: id, url });
      returnToBrowserPage({ conversationId: restoreOwner, targetId: id, url });
    });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.navigate).toHaveBeenCalledWith(restoreOwner, id, url);
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("uses automatic authorization for persisted URLs with no snapshot and stops after rejection", async () => {
    saveTab(false);
    runtimeMocks.navigate.mockRejectedValueOnce(new Error("Local navigation was cancelled"));
    render(<BrowserPanel />);
    expect((await screen.findByRole("alert")).textContent).toContain("cancelled");
    expect(runtimeMocks.restoreTab).not.toHaveBeenCalled();
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.navigate).toHaveBeenCalledWith(restoreOwner, savedLocalTab.id, savedLocalTab.url, { automaticRestore: true });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(runtimeMocks.navigate).toHaveBeenLastCalledWith(restoreOwner, savedLocalTab.id, savedLocalTab.url);
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(2);
  });

  it("does not retry or mark a newer same-tab navigation failed when an old restore completes", async () => {
    saveTab();
    const restore = pending<{ restored: boolean }>();
    runtimeMocks.restoreTab.mockReturnValueOnce(restore.promise);
    render(<BrowserPanel />);
    await waitFor(() => expect(runtimeMocks.restoreTab).toHaveBeenCalledTimes(1));
    const { id, url } = savedLocalTab;
    act(() => returnToBrowserPage({ conversationId: restoreOwner, targetId: id, url }));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    const next = "https://example.com/new-page";
    act(() => returnToBrowserPage({ conversationId: restoreOwner, targetId: id, url: next }));
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledWith(restoreOwner, id, next));
    await act(async () => restore.resolve({ restored: false }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
    expect(readBrowserWorkbench(restoreOwner)?.tabs[0].url).toBe(next);
  });

  it("ignores a superseded native restore and a late rejection after conversation switch", async () => {
    saveTab();
    const restore = pending<{ restored: boolean }>();
    runtimeMocks.restoreTab.mockReturnValueOnce(restore.promise);
    render(<BrowserPanel />);
    await waitFor(() => expect(runtimeMocks.restoreTab).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ conversationId: "another" }));
    await waitFor(() => expect(runtimeMocks.list).toHaveBeenCalledWith("another"));
    await act(async () => restore.reject(new Error("User declined the previous page")));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    runtimeMocks.restoreTab.mockResolvedValueOnce({ restored: false, superseded: true });
    act(() => useAppStore.setState({ conversationId: restoreOwner }));
    await waitFor(() => expect(runtimeMocks.restoreTab).toHaveBeenCalledTimes(2));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("returns to the saved page in its original tab after that tab navigated elsewhere", async () => {
    runtimeMocks.list.mockResolvedValueOnce([
      page("preview-a", "Preview A", "https://example.com/other", true),
      page("preview-b", "Preview B", "http://localhost:4173/"),
    ]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Preview A" });
    act(() => returnToBrowserPage({ conversationId: "conv-browser", targetId: "preview-a", url: "http://localhost:4173/" }));
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledWith("conv-browser", "preview-a", "http://localhost:4173/"));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("reopens a closed browser route with its original identity and viewport through automatic restore", async () => {
    const ref = createRef<BrowserPanelHandle>();
    const route = { targetId: "closed", conversationId: "conv-browser", url: "https://example.org/",
      viewport: { width: 390, height: 844, mobile: true }, index: 0 };
    runtimeMocks.list.mockResolvedValueOnce([page("other", "Other page", "https://example.com/", true)]);
    render(<BrowserPanel ref={ref} />);
    await screen.findByRole("tab", { name: "Other page" });
    act(() => reopenBrowserTab({ ...route, conversationId: "someone-else" }));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    act(() => reopenBrowserTab(route));
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledWith(route.conversationId,
      route.targetId, route.url, { automaticRestore: true }));
    expect(ref.current?.getViewport?.(route.targetId)).toEqual(route.viewport);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    act(() => reopenBrowserTab(route));
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
  });

  it("reopens a closed preview and ignores a return request belonging to another conversation", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("other", "Other page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Other page" });
    act(() => returnToBrowserPage({ conversationId: "someone-else", targetId: "closed", url: "http://localhost:4173/" }));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    act(() => returnToBrowserPage({ conversationId: "conv-browser", targetId: "closed", url: "http://localhost:4173/" }));
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledWith("conv-browser", expect.stringMatching(/^browser_/), "http://localhost:4173/"));
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  afterEach(() => {
    cleanup();
    preferencesMock.current = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["MacIntel", "Linux x86_64"])("clones navigation with the platform modifier or middle click on %s", async platform => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    runtimeMocks.list.mockResolvedValueOnce([{ ...page("site", "Current", "https://example.com/b", true), canGoBack: true, canGoForward: true }]);
    render(<BrowserPanel />);
    const navigation = await screen.findByRole("group", { name: "导航" });
    const back = within(navigation).getByRole("button", { name: "返回" });
    const next = within(navigation).getByRole("button", { name: "前进" });
    const modifier = platform === "MacIntel" ? { metaKey: true } : { ctrlKey: true };
    fireEvent.click(back, modifier);
    fireEvent.click(next, { ...modifier, shiftKey: true });
    const middle = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
    fireEvent(back, middle);
    expect(middle.defaultPrevented).toBe(true);
    fireEvent(next, new MouseEvent("auxclick", { button: 2, bubbles: true }));
    expect(runtimeMocks.cloneTab.mock.calls).toEqual([
      ["conv-browser", "site", "back", false],
      ["conv-browser", "site", "forward", true],
      ["conv-browser", "site", "back", false],
    ]);
    expect(runtimeMocks.runAction).not.toHaveBeenCalledWith("conv-browser", "site", "back");
    fireEvent.click(back, { shiftKey: true });
    expect(runtimeMocks.runAction).toHaveBeenCalledWith("conv-browser", "site", "back");
  });

  it.each(["ArrowDown", "ContextMenu", "Shift+F10", "right-click"])("opens native history with %s and selects only the returned token", async gesture => {
    runtimeMocks.list.mockResolvedValueOnce([{ ...page("site", "Current", "https://example.com/b", true), canGoBack: true }]);
    render(<BrowserPanel />);
    const navigation = await screen.findByRole("group", { name: "导航" });
    const back = within(navigation).getByRole("button", { name: "返回" });
    if (gesture === "right-click") fireEvent.contextMenu(back);
    else fireEvent.keyDown(back, { key: gesture === "Shift+F10" ? "F10" : gesture, shiftKey: gesture === "Shift+F10" });
    const previous = await screen.findByRole("menuitem", { name: "Previous page" });
    expect(runtimeMocks.getNavigationHistory).toHaveBeenCalledWith("conv-browser", "site", "back");
    if (gesture !== "right-click") expect(document.activeElement).toBe(previous);
    fireEvent.click(previous);
    expect(runtimeMocks.goToHistoryEntry).toHaveBeenCalledWith("conv-browser", "site", "native-entry");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(runtimeMocks.runAction).not.toHaveBeenCalledWith("conv-browser", "site", "back");
  });

  it("honors the drag threshold and long press, cancels on release and consumes the ensuing mouse click", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    runtimeMocks.list.mockResolvedValueOnce([{ ...page("site", "Current", "https://example.com/b", true), canGoForward: true }]);
    render(<BrowserPanel />);
    const forward = await screen.findByRole("button", { name: "前进" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.pointerDown(forward, { clientY: 21 });
      fireEvent.pointerMove(window, { clientY: 28 });
      fireEvent.pointerUp(window);
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(runtimeMocks.getNavigationHistory).not.toHaveBeenCalled();
      fireEvent.pointerDown(forward, { clientY: 21 });
      await act(async () => vi.advanceTimersByTimeAsync(499));
      expect(runtimeMocks.getNavigationHistory).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(runtimeMocks.getNavigationHistory).toHaveBeenCalledWith("conv-browser", "site", "forward");
      fireEvent.pointerUp(forward);
      fireEvent.click(forward, { detail: 1 });
      expect(runtimeMocks.runAction).not.toHaveBeenCalledWith("conv-browser", "site", "forward");
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.pointerDown(forward, { clientY: 21 });
      await act(async () => { fireEvent.pointerMove(window, { clientY: 29 }); });
      expect(runtimeMocks.getNavigationHistory).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("menu")).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it("cancels stale history on a new gesture and supports Shift reload without affecting normal reloads", async () => {
    runtimeMocks.list.mockResolvedValueOnce([{ ...page("site", "Current", "https://example.com/b", true), canGoBack: true }]);
    const history = pending<{ id: string; label: string; faviconUrl: null }[]>();
    runtimeMocks.getNavigationHistory.mockReturnValueOnce(history.promise);
    render(<BrowserPanel />);
    const back = await screen.findByRole("button", { name: "返回" });
    fireEvent.contextMenu(back);
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => history.resolve([{ id: "stale", label: "Old", faviconUrl: null }]));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(back);
    expect(runtimeMocks.runAction).toHaveBeenCalledWith("conv-browser", "site", "back");
    const reload = screen.getByRole("button", { name: "重新加载页面" });
    fireEvent.click(reload, { shiftKey: true });
    expect(runtimeMocks.runAction).toHaveBeenCalledWith("conv-browser", "site", "reload", true);
    fireEvent.click(reload);
    expect(runtimeMocks.runAction).toHaveBeenCalledWith("conv-browser", "site", "reload");
  });

  it("normalizes domains, local addresses, and search queries", () => {
    expect(normalizeBrowserInput("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeBrowserInput("localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeBrowserInput("MiniCode browser")).toBe("https://www.google.com/search?q=MiniCode+browser");
  });

  it("yields the native view to overlapping menus and restores it after all overlays close", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("context-menu-surface")
        ? new DOMRect(740, 90, 240, 300)
        : new DOMRect(700, 150, 300, 600);
    });
    render(<BrowserPanel />);
    const address = await screen.findByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "example.com" } });
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 })));

    const menu = render(<ContextMenu position={{ x: 740, y: 90 }} items={[{ label: "文件" }]} onClose={() => {}} />);
    await loadOccludedSnapshot();
    expect((document.querySelector(".mc-browser-occluded-snapshot") as HTMLImageElement).style.width).toBe("100%");
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 })));
    const modal = render(<div role="dialog" aria-modal="true">Modal</div>);
    await act(async () => {});
    menu.unmount();
    await act(async () => {});
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 }));
    modal.unmount();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 })));
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(runtimeMocks.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: "conv-browser", expectedUrl: "https://example.com/" }));
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
  });

  it("yields to full-page code review without a screenshot or losing the live page", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    runtimeMocks.list.mockResolvedValueOnce([page("review-page", "Review page", "https://example.com/review", true)]);
    render(<BrowserPanel />);
    const live = expect.objectContaining({ id: "review-page", width: 300, height: 600 });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(live));
    try {
      act(() => openCodeReview());
      await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
        id: "review-page", width: 0, height: 0,
      })));
      expect(runtimeMocks.capture).not.toHaveBeenCalled();
      expect(runtimeMocks.close).not.toHaveBeenCalled();
    } finally {
      act(() => closeCodeReview());
    }
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(live));
    expect(screen.getByRole("tab", { name: "Review page" }).getAttribute("aria-selected")).toBe("true");
  });

  it("hides a collapsed native surface with retained geometry and restores its page, device viewport and drafts", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 600, 700));
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser", draft: "Keep the conversation draft" });
    runtimeMocks.list.mockResolvedValueOnce([
      page("collapse-page", "Retained native page", "https://example.com/submitted", true),
      page("background-page", "Retained background page", "https://example.com/background"),
    ]);
    runtimeMocks.getSettings.mockResolvedValueOnce(embeddedBrowserSettings({ deviceToolbarAlwaysOnNewTabs: true, origin: "https://example.com" }));
    const view = render(<PanelVisibilityContext.Provider value={true}><BrowserPanel /></PanelVisibilityContext.Provider>);
    const address = await screen.findByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://unsent.example/draft" } });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "collapse-page", x: 843, y: 150, width: 314, height: 680,
      viewport: expect.objectContaining({ width: 390, height: 844, scale: 680 / 844 }),
    })));
    runtimeMocks.activate.mockClear();
    const overlay = render(<div role="dialog" aria-modal="true">Overlapping overlay</div>);
    await loadOccludedSnapshot();
    view.rerender(<PanelVisibilityContext.Provider value={false}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith({
      id: "collapse-page", conversationId: "conv-browser", x: 0, y: 0, width: 0, height: 0,
    }));
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(runtimeMocks.close).not.toHaveBeenCalled();
    overlay.unmount();
    fireEvent(window, new Event("resize"));
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 }));
    view.rerender(<PanelVisibilityContext.Provider value={true}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "collapse-page", x: 843, y: 150, width: 314, height: 680,
      viewport: expect.objectContaining({ width: 390, height: 844, scale: 680 / 844 }),
    })));
    expect(screen.getByRole("tab", { name: "Retained native page" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Retained background page" })).toBeTruthy();
    expect(address.value).toBe("https://unsent.example/draft");
    expect(useAppStore.getState().draft).toBe("Keep the conversation draft");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled();
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.close).not.toHaveBeenCalled();
  });

  it("discards an in-flight occlusion capture when the retained browser surface closes", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    runtimeMocks.list.mockResolvedValueOnce([page("pending-collapse", "Pending capture page", "https://example.com/", true)]);
    const frame = pending<Awaited<ReturnType<typeof runtimeMocks.capture>>>();
    runtimeMocks.capture.mockReturnValueOnce(frame.promise);
    const view = render(<PanelVisibilityContext.Provider value={true}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await screen.findByRole("tab", { name: "Pending capture page" });
    const overlay = render(<div role="dialog" aria-modal="true">Overlapping overlay</div>);
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledOnce());
    view.rerender(<PanelVisibilityContext.Provider value={false}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await act(async () => frame.resolve({ mimeType: "image/png", data: "captured-page", width: 300, height: 600, url: "https://example.com/" }));
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "pending-collapse", width: 0, height: 0 }));
    overlay.unmount();
    view.rerender(<PanelVisibilityContext.Provider value={true}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "pending-collapse", width: 300, height: 600 })));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.close).not.toHaveBeenCalled();
  });

  it("centres the actual device frame, keeps grips only on responsive presets, and restores the full pane on exit", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      return this.classList.contains("mc-browser-surface") ? new DOMRect(700, 150, 600, 700) : new DOMRect();
    });
    runtimeMocks.getSettings.mockResolvedValueOnce(embeddedBrowserSettings({ deviceToolbarAlwaysOnNewTabs: true, origin: "https://example.com" }));
    runtimeMocks.list.mockResolvedValueOnce([page("device-page", "Device page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    const address = await screen.findByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://unsubmitted.example/" } });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "device-page", conversationId: "conv-browser", x: 843, y: 150, width: 314, height: 680,
      viewport: expect.objectContaining({ width: 390, height: 844, scale: 680 / 844 }),
    })));
    expect(document.querySelectorAll(".mc-browser-device-handle")).toHaveLength(5);
    expect((screen.getByRole("combobox", { name: "浏览器缩放" }) as HTMLSelectElement).value).toBe("81");
    const grips = document.querySelector(".mc-browser-device-handles") as HTMLElement;
    expect(grips.style.left).toBe("143px");
    expect(grips.style.width).toBe("314px");
    expect(grips.style.height).toBe("680px");
    fireEvent.change(screen.getByRole("combobox", { name: "设备视口" }), { target: { value: "iphone-15-pro" } });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "device-page", width: 314, height: 680, viewport: expect.objectContaining({ width: 393, height: 852, scale: 680 / 852 }),
    })));
    expect(document.querySelectorAll(".mc-browser-device-handle")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "退出设备工具栏模式" }));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "device-page", x: 700, y: 150, width: 600, height: 700, viewport: null,
    })));
    expect(address.value).toBe("https://unsubmitted.example/");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled();
  });

  it("yields the same native device page during grip dragging and restores its frame without changing the draft", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      return this.classList.contains("mc-browser-surface") ? new DOMRect(700, 150, 600, 700) : new DOMRect();
    });
    runtimeMocks.getSettings.mockResolvedValueOnce(embeddedBrowserSettings({ deviceToolbarAlwaysOnNewTabs: true, origin: "https://example.com" }));
    runtimeMocks.list.mockResolvedValueOnce([page("device-drag", "Drag page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    const right = await screen.findByRole("button", { name: "从右边缘调整设备视口" });
    right.setPointerCapture = vi.fn();
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "unsent address" } });
    const width = screen.getByRole("spinbutton", { name: "视口宽度" }) as HTMLInputElement;
    act(() => width.focus());
    fireEvent.change(width, { target: { value: "100" } });
    expect(width.value).toBe("100");
    fireEvent.pointerDown(right, { clientX: 1157, clientY: 300 });
    expect(width.value).toBe("390");
    await loadOccludedSnapshot();
    const image = document.querySelector(".mc-browser-occluded-snapshot") as HTMLImageElement;
    expect(image.style.left).toBe("143px");
    expect(image.style.width).toBe("314px");
    expect(image.style.height).toBe("680px");
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "device-drag", conversationId: "conv-browser", width: 0, height: 0,
      viewport: expect.objectContaining({ width: 390, height: 844, scale: 680 / 844 }),
    })));
    fireEvent.pointerUp(right);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "device-drag", conversationId: "conv-browser", x: 843, y: 150, width: 314, height: 680,
    })));
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(runtimeMocks.capture).toHaveBeenCalledExactlyOnceWith({ id: "device-drag", conversationId: "conv-browser", expectedUrl: "https://example.com/", purpose: "occlusion" });
    expect(address.value).toBe("unsent address");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled();
  });

  it("yields the live native view immediately while occlusion capture is pending and discards stale snapshot if overlay closes", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    runtimeMocks.list.mockResolvedValueOnce([page("capture-owner", "Capture page", "https://example.com/", true)]);
    const frame = pending<Awaited<ReturnType<typeof runtimeMocks.capture>>>();
    runtimeMocks.capture.mockReturnValueOnce(frame.promise);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Capture page" });
    const overlay = render(<div role="dialog" aria-modal="true">Overlay</div>);
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledOnce());
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "capture-owner", width: 0, height: 0 }));
    overlay.unmount();
    await act(async () => frame.resolve({ mimeType: "image/png", data: "captured-page", width: 300, height: 600, url: "https://example.com/" }));
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "capture-owner", width: 300, height: 600 }));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("tracks a mounted left sidebar only while floating and covering native browser pixels", async () => {
    let sidebarWidth = 260;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.tagName === "ASIDE" ? new DOMRect(0, 0, sidebarWidth, 760) : new DOMRect(260, 150, 640, 600);
    });
    runtimeMocks.list.mockResolvedValueOnce([page("split", "Split", "https://example.com/", true)]);
    const { container } = render(<><aside /><BrowserPanel /></>);
    const aside = container.querySelector("aside")!;
    const full = expect.objectContaining({ id: "split", width: 640, height: 600 });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(full));
    // Merely touching the browser's edge must not freeze the live page.
    aside.setAttribute("data-app-shell-floating-left-panel", "");
    await act(async () => { await new Promise(requestAnimationFrame); });
    expect(runtimeMocks.capture).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(full);
    sidebarWidth += 1;
    fireEvent.resize(window);
    await loadOccludedSnapshot();
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "split", width: 0, height: 0 }));
    aside.removeAttribute("data-app-shell-floating-left-panel");
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(full));
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.capture).toHaveBeenCalledExactlyOnceWith({
      id: "split", conversationId: "conv-browser", expectedUrl: "https://example.com/", purpose: "occlusion",
    });
  });

  it("tracks composer resizes only while the draft can overlap the native page", async () => {
    const observed = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { observed.set(target, this.callback); }
      unobserve(target: Element) { observed.delete(target); }
      disconnect() {
        for (const [target, callback] of observed) if (this.callback === callback) observed.delete(target);
      }
    });
    let surfaceX = 700;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-pane-composer-region")
        ? new DOMRect(900, 630, 90, 100) : new DOMRect(surfaceX, 150, 300, 600);
    });
    useAppStore.setState({ rightPanelOpen: true, rightPanelExpanded: false });
    runtimeMocks.list.mockResolvedValueOnce([page("split", "Split", "https://example.com/", true)]);
    const { container } = render(<>
      <div className="workbench-primary" data-floating="false"><div className="chat-pane-composer-region" /></div>
      <div className="mc-sidebar-right-content"><BrowserPanel /></div>
    </>);
    const full = expect.objectContaining({ id: "split", width: 300, height: 600 });
    const clipped = expect.objectContaining({ id: "split", width: 300, height: 472 });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(full));
    const primary = container.querySelector<HTMLElement>(".workbench-primary")!;
    const composer = primary.firstElementChild!;
    const surface = container.querySelector(".mc-browser-surface")!;
    expect(observed.has(surface)).toBe(true);
    expect(observed.has(composer)).toBe(false);
    // The content stays full width while the clip reveals it from the right.
    const clip = container.querySelector(".mc-sidebar-right-content")!;
    expect(observed.has(clip)).toBe(true);
    surfaceX = 720;
    act(() => observed.get(clip)!([{ target: clip } as ResizeObserverEntry], {} as ResizeObserver));
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ x: 720, width: 300 }));
    primary.dataset.floating = "true";
    act(() => useAppStore.getState().setRightPanelExpanded(true));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(clipped));
    expect(observed.has(composer)).toBe(true);
    primary.dataset.floatingComposerHidden = "true";
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(full));
    expect(observed.has(composer)).toBe(false);
    delete primary.dataset.floatingComposerHidden;
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(clipped));
    expect(observed.has(composer)).toBe(true);
    composer.remove();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(full));
    expect(observed.has(composer)).toBe(false);
    primary.append(composer);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(clipped));
    expect(observed.has(composer)).toBe(true);
    primary.dataset.floating = "false";
    act(() => useAppStore.getState().setRightPanelExpanded(false));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(full));
    expect(observed.has(composer)).toBe(false);
    expect(observed.has(surface)).toBe(true);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("reserves the floating composer strip and updates it as the draft grows without navigating again", async () => {
    let composerTop = 630;
    let resize!: ResizeObserverCallback;
    vi.stubGlobal("ResizeObserver", class extends ResizeObserverMock {
      constructor(callback: ResizeObserverCallback) { super(); resize = callback; }
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("chat-pane-composer-region")
        ? new DOMRect(900, composerTop, 90, 100)
        : new DOMRect(700, 150, 300, 600);
    });
    useAppStore.setState({ rightPanelOpen: true, rightPanelExpanded: true });
    const { container } = render(<>
      <div className="workbench-primary" data-floating="true"><div className="chat-pane-composer-region" /></div>
      <BrowserPanel />
    </>);
    const address = await screen.findByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "example.com" } });
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 472 })));
    composerTop = 400;
    act(() => resize([], {} as ResizeObserver));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 242 })));
    container.querySelector(".workbench-primary")!.setAttribute("data-floating", "false");
    act(() => useAppStore.getState().setRightPanelExpanded(false));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 })));
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
  });

  it("keeps the native page inside its own modal drawer visible while yielding to a separate dialog", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    runtimeMocks.list.mockResolvedValueOnce([page("drawer-page", "Drawer preview", "http://localhost:4173/", true)]);
    render(<div role="dialog" aria-modal="true" aria-label="右侧面板"><BrowserPanel /></div>);
    await screen.findByRole("tab", { name: "Drawer preview" });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "drawer-page", width: 300, height: 600 })));
    const externalDialog = render(<div role="dialog" aria-modal="true" aria-label="独立弹窗">需要处理的操作</div>);
    await loadOccludedSnapshot();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "drawer-page", width: 0, height: 0 })));
    externalDialog.unmount();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "drawer-page", width: 300, height: 600 })));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("leaves the native view visible for non-overlapping popups and avoids IPC for streaming text", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu"
        ? new DOMRect(10, 90, 240, 300)
        : new DOMRect(700, 150, 300, 600);
    });
    render(<BrowserPanel />);
    const address = await screen.findByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "example.com" } });
    fireEvent.submit(address.closest("form")!);
    const menu = render(<div role="menu">Menu</div>);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 })));
    await act(async () => { await new Promise(requestAnimationFrame); });
    runtimeMocks.setBounds.mockClear();
    const text = render(<div>streaming</div>);
    text.rerender(<div>streaming more text</div>);
    await act(async () => {});
    expect(runtimeMocks.setBounds).not.toHaveBeenCalled();
    menu.unmount();
  });

  it("ignores sibling scrolls but follows the browser and overlay ancestors while visible", async () => {
    const surfaceRead = vi.fn();
    let menuX = 20;
    let surfaceY = 150;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-browser-surface")) surfaceRead();
      return this.getAttribute("role") === "menu" ? new DOMRect(menuX, 120, 180, 160) : new DOMRect(700, surfaceY, 300, 600);
    });
    runtimeMocks.list.mockResolvedValueOnce([page("scroll", "Scroll", "https://example.com/", true)]);
    const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={visible}>
      <div data-testid="chat-scroll" />
      <div data-testid="overlay-scroll"><div role="menu" /></div>
      <div data-testid="browser-scroll"><BrowserPanel /></div>
    </PanelVisibilityContext.Provider>;
    const view = render(panel(true));
    const shown = expect.objectContaining({ id: "scroll", width: 300, height: 600 });
    const hidden = expect.objectContaining({ id: "scroll", width: 0, height: 0 });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(shown));
    await act(async () => { await new Promise(requestAnimationFrame); });
    runtimeMocks.setBounds.mockClear();
    surfaceRead.mockClear();
    for (let i = 0; i < 65; i++) fireEvent.scroll(screen.getByTestId("chat-scroll"));
    expect(surfaceRead).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds).not.toHaveBeenCalled();

    surfaceY = 125;
    fireEvent.scroll(screen.getByTestId("browser-scroll"));
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ y: 125 }));
    menuX = 750;
    fireEvent.scroll(screen.getByTestId("overlay-scroll"));
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(hidden);
    menuX = 20;
    fireEvent.scroll(document);
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(shown);

    view.rerender(panel(false));
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(hidden);
    runtimeMocks.setBounds.mockClear();
    fireEvent.scroll(document);
    fireEvent.resize(window);
    fireEvent.scroll(screen.getByTestId("browser-scroll"));
    expect(runtimeMocks.setBounds).not.toHaveBeenCalled();
    menuX = 750;
    view.rerender(panel(true));
    expect(runtimeMocks.setBounds).toHaveBeenCalledWith(hidden);
    expect(runtimeMocks.setBounds).not.toHaveBeenCalledWith(shown);
    menuX = 20;
    fireEvent.scroll(screen.getByTestId("overlay-scroll"));
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(shown);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("does not queue guest bounds on address blur but still hides the guest for downloads and panel teardown", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    runtimeMocks.list.mockResolvedValueOnce([page("layout", "Page", "https://example.com/", true)]);
    const view = render(<BrowserPanel />);
    const frame = () => act(async () => { await new Promise(requestAnimationFrame); });
    const visible = expect.objectContaining({ id: "layout", width: 300, height: 600 });
    const hidden = expect.objectContaining({ id: "layout", width: 0, height: 0 });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(visible));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    act(() => address.focus());
    await frame();
    runtimeMocks.setBounds.mockClear();
    fireEvent.focusOut(address, { relatedTarget: null });
    await frame();
    expect(runtimeMocks.setBounds).not.toHaveBeenCalled();

    expect(screen.queryByRole("button", { name: "下载" })).toBeNull();
    act(() => emitDownloadsChanged([{ id: "test", state: "completed", filename: "Test.txt" }]));
    fireEvent.click(screen.getByRole("button", { name: "下载" }));
    await frame();
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(hidden);
    fireEvent.click(screen.getByRole("button", { name: "关闭下载列表" }));
    await frame();
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(visible);
    runtimeMocks.setBounds.mockClear();
    view.unmount();
    await frame();
    expect(runtimeMocks.setBounds).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.setBounds).toHaveBeenCalledWith(hidden);
  });

  it("measures an overlay again when its entrance animation ends and ignores other animations", async () => {
    let menuBounds = new DOMRect(10, 90, 240, 300);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "menu" ? menuBounds : new DOMRect(700, 150, 300, 600);
    });
    render(<BrowserPanel />);
    const address = await screen.findByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "example.com" } });
    fireEvent.submit(address.closest("form")!);
    const menu = render(<div role="menu">Menu<span>item</span></div>);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 })));
    await act(async () => { await new Promise(requestAnimationFrame); });
    runtimeMocks.setBounds.mockClear();
    fireEvent.animationEnd(screen.getByText("item"));
    expect(runtimeMocks.setBounds).not.toHaveBeenCalled();
    menuBounds = new DOMRect(10, 90, 220, 280);
    fireEvent.animationEnd(screen.getByRole("menu"));
    expect(runtimeMocks.setBounds).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 }));
    fireEvent.animationEnd(address.closest(".mc-browser-panel")!.parentElement!);
    expect(runtimeMocks.setBounds).toHaveBeenCalledTimes(2);
    menu.unmount();
  });

  it("removes externally closed native tabs without reintroducing them as page updates", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("closed-page", "Closing page", "https://one.example/", true), page("kept-page", "Kept page", "https://two.example/")]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Closing page" });
    const dispatch = emitNative;
    act(() => dispatch({ ...page("closed-page", "Closing page", "https://one.example/"), type: "closed" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Closing page" })).toBeNull());
    expect(screen.getByRole("tab", { name: "Kept page" })).toBeTruthy();
    act(() => dispatch({ ...page("kept-page", "Kept page", "https://two.example/"), conversationId: "other-owner", type: "closed" }));
    expect(screen.getByRole("tab", { name: "Kept page" })).toBeTruthy();
  });

  it("renders a native-browser shell and opens typed addresses in the embedded view", async () => {
    render(<BrowserPanel />);

    expect(await screen.findByText("工具")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /新标签页/ })).toBeTruthy();
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    fireEvent.change(address, { target: { value: "example.com" } });
    fireEvent.submit(address.closest("form")!);

    await waitFor(() => {
      expect(runtimeMocks.navigate).toHaveBeenCalledWith(
        "conv-browser",
        expect.stringMatching(/^browser_/),
        "https://example.com/",
      );
    });
  });

  it("reuses the initial blank tab when opening a requested web source", async () => {
    render(<BrowserPanel />);

    expect(openWebInBrowser("https://docs.example/guide")).toBe(true);

    await waitFor(() => {
      expect(runtimeMocks.navigate).toHaveBeenCalledWith(
        "conv-browser",
        expect.stringMatching(/^browser_/),
        "https://docs.example/guide",
      );
    });
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(runtimeMocks.create).not.toHaveBeenCalled();
  });

  it("presents the existing preview target across readiness events without a timing window", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("original-preview", "Preview", "https://preview.example/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Preview" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      act(() => { openWebInBrowser("https://preview.example/"); });
      clock.mockReturnValue(5000);
      act(() => { openWebInBrowser("https://preview.example/"); });
      expect(screen.getAllByRole("tab")).toHaveLength(1);
      expect(runtimeMocks.create).not.toHaveBeenCalled();
      expect(runtimeMocks.navigate).not.toHaveBeenCalled();
      expect(runtimeMocks.runAction).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it("delivers a ready preview received before mount to the owning native browser", async () => {
    useAppStore.setState({
      workingDirectory: "C:/browser", conversationWorkbenchStates: {},
      previewLaunchProcesses: [], previewServers: [], livePreviewUrl: null, previewVerification: null,
    });
    handlePreviewEvent({
      type: "preview.launch.started", conversation_id: "conv-browser", workspace_root: "C:/browser",
      id: "web", name: "web", command: "npm run dev", cwd: "C:/browser", port: 4173, url: "", status: "starting",
    });
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    handlePreviewEvent({
      type: "preview.server.ready", conversation_id: "conv-browser", workspace_root: "C:/browser",
      id: "web", port: 4173, url: "http://localhost:4173",
    });

    render(<BrowserPanel />);

    await waitFor(() => {
      expect(runtimeMocks.navigate).toHaveBeenCalledExactlyOnceWith(
        "conv-browser", expect.stringMatching(/^browser_/), "http://localhost:4173/",
      );
    });
    expect(useAppStore.getState().rightStackTab).toBe("browser");
  });

  it("restores browser tabs created by an agent before the panel opened", async () => {
    runtimeMocks.list.mockResolvedValueOnce([{
      id: "agent_browser",
      conversationId: "conv-browser",
      type: "page",
      url: "https://docs.example/guide",
      title: "Guide",
      faviconUrl: "https://docs.example/icon.png",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      active: true,
    }]);

    render(<BrowserPanel />);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Guide/ })).toBeTruthy();
    });
    const icon = document.querySelector<HTMLImageElement>('.brand-icon-remote[src="https://docs.example/icon.png"]')!;
    expect(icon.hidden).toBe(true);
    expect(icon.parentElement?.querySelector("svg")).toBeTruthy();
    fireEvent.load(icon);
    expect(icon.hidden).toBe(false);
    expect(document.querySelector('[data-brand="website"] img')).toBe(icon);
    expect(runtimeMocks.create).not.toHaveBeenCalled();
  });

  it.each(["updated", "error", "blank"])("keeps a live %s event instead of overwriting it with the initial list", async (eventKind) => {
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    render(<BrowserPanel />);
    const url = eventKind === "blank" ? "about:blank" : "https://live.example/document";
    const liveEvent: EmbeddedBrowserState = {
      ...page("native", "Live page", url),
      type: eventKind === "error" ? "error" : "updated",
      error: eventKind === "error" ? "Live navigation failed" : undefined,
      faviconUrl: "",
    };
    act(() => emitNative(liveEvent));
    await act(async () => listing.resolve([
      { ...page("native", "Old page", "https://old.example/", true), faviconUrl: "https://old.example/icon.png" },
    ]));

    expect((screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement).value).toBe(eventKind === "blank" ? "" : url);
    expect(screen.getByRole("tab", { name: "Live page" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Old page" })).toBeNull();
    expect(document.querySelector('img[src="https://old.example/icon.png"]')).toBeNull();
    if (eventKind === "error") expect(screen.getByRole("alert").textContent).toContain("Live navigation failed");
    if (eventKind === "blank") expect(screen.getByText("工具")).toBeTruthy();
  });

  it("preserves a native page received before the restoration request fails", async () => {
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    render(<BrowserPanel />);
    act(() => emitNative(page("native", "Live page", "https://live.example/")));

    await act(async () => listing.reject(new Error("Native listing failed")));

    expect(screen.getByRole("tab", { name: "Live page" }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement).value).toBe("https://live.example/");
    expect(screen.getByRole("alert").textContent).toContain("Native listing failed");
  });

  it("allocates distinct tabs for batched requests instead of overwriting the first blank tab", async () => {
    render(<BrowserPanel />);
    await screen.findByText("工具");

    act(() => {
      openWebInBrowser("https://first.example/");
      openWebInBrowser("https://second.example/");
    });

    await screen.findByRole("tab", { name: "https://first.example/" });
    expect(screen.getByRole("tab", { name: "https://second.example/" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(new Set(runtimeMocks.navigate.mock.calls.map((call) => call[1])).size).toBe(2);
    expect(runtimeMocks.navigate.mock.calls.map((call) => call[2])).toEqual(["https://first.example/", "https://second.example/"]);
  });

  it.each(["native-first", "open-first"])("keeps both pages when %s occurs in the same React batch", async (order) => {
    render(<BrowserPanel />);
    await screen.findByText("工具");
    const emit = () => emitNative(page("native", "Native page", "https://native.example/"));

    act(() => {
      if (order === "native-first") emit();
      openWebInBrowser("https://requested.example/");
      if (order === "open-first") emit();
    });

    await screen.findByRole("tab", { name: "https://requested.example/" });
    expect(screen.getByRole("tab", { name: "Native page" })).toBeTruthy();
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("clears an explicitly empty native favicon when the page changes", async () => {
    runtimeMocks.list.mockResolvedValueOnce([
      { ...page("native", "Old page", "https://old.example/", true), faviconUrl: "https://old.example/icon.png" },
    ]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Old page" });
    expect(document.querySelector('img[src="https://old.example/icon.png"]')).toBeTruthy();

    act(() => emitNative({
      ...page("native", "New page", "https://new.example/"), faviconUrl: "",
    }));

    expect(screen.getByRole("tab", { name: "New page" })).toBeTruthy();
    expect(document.querySelector('img[src="https://old.example/icon.png"]')).toBeNull();
  });

  it("keeps a native blank page hidden and reuses it for the next web request", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("native", "Old page", "https://old.example/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Old page" });
    act(() => emitNative(page("native", "Blank page", "about:blank")));
    expect(screen.getByText("工具")).toBeTruthy();

    act(() => openWebInBrowser("https://new.example/"));

    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledExactlyOnceWith("conv-browser", "native", "https://new.example/"));
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("selects the next live tab when closing the middle tab", async () => {
    runtimeMocks.list.mockResolvedValueOnce([
      page("first", "First page", "https://first.example/"),
      page("middle", "Middle page", "https://middle.example/", true),
      page("last", "Last page", "https://last.example/"),
    ]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Middle page" });

    fireEvent.click(screen.getByRole("button", { name: "关闭 Middle page" }));

    await waitFor(() => expect(screen.queryByRole("tab", { name: "Middle page" })).toBeNull());
    expect(screen.getByRole("tab", { name: "Last page" }).getAttribute("aria-selected")).toBe("true");
  });

  it.each(["page", "empty", "blank", "failed"])("opens a pending link after delayed %s restoration", async (restoration) => {
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    openWebInBrowser("https://requested.example/guide");
    render(<BrowserPanel />);

    expect(screen.getByRole("status").textContent).toContain("正在恢复浏览器标签页");
    expect(screen.queryByRole("textbox", { name: "搜索或输入网址" })).toBeNull();
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();

    await act(async () => {
      if (restoration === "failed") listing.reject(new Error("Native listing failed"));
      else listing.resolve(restoration === "empty" ? [] : [
        page("existing", "Existing page", restoration === "blank" ? "about:blank" : "https://existing.example/", true),
      ]);
    });

    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledExactlyOnceWith(
      "conv-browser", expect.any(String), "https://requested.example/guide",
    ));
    expect((screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement).value).toBe("https://requested.example/guide");
    expect(screen.getByRole("tab", { name: "https://requested.example/guide" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("tab")).toHaveLength(restoration === "page" ? 2 : 1);
    if (restoration === "page") expect(screen.getByRole("tab", { name: "Existing page" })).toBeTruthy();
    if (restoration === "blank") expect(runtimeMocks.navigate).toHaveBeenCalledWith("conv-browser", "existing", expect.any(String));
  });

  it("reselects a long address from the start on repeated focus requests without overwriting edits", async () => {
    const url = `https://example.com/${"section/".repeat(20)}`;
    runtimeMocks.list.mockResolvedValueOnce([page("address", "Page", url, true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page" });
    const address = screen.getByRole<HTMLInputElement>("textbox", { name: "搜索或输入网址" });
    act(() => address.focus());
    const draft = `${url}draft`;
    fireEvent.change(address, { target: { value: draft } });
    address.setSelectionRange(17, 17);
    address.scrollLeft = 80;
    act(() => focusBrowserAddressBar());
    await waitFor(() => expect(address.selectionEnd).toBe(draft.length));
    expect(address.selectionStart).toBe(0);
    expect(address.selectionDirection).toBe("forward");
    expect(address.scrollLeft).toBe(0);
    expect(address.value).toBe(draft);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("preserves the address on window blur and releases the native menu when the active guest takes input", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("address", "Page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page" });
    const address = screen.getByRole<HTMLInputElement>("textbox", { name: "搜索或输入网址" });
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "unfinished address" } });
    // Losing Blink document focus leaves the input active through focusout, before guest pointer-down IPC.
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const resample = vi.fn();
    try {
      fireEvent.focusOut(address, { relatedTarget: null });
      document.addEventListener("focusout", resample);
      const pointer = { ...page("address", "Page", "https://example.com/", true), type: "pointer-down" as const };
      act(() => emitNative({ ...pointer, id: "background" }));
      expect(document.activeElement).toBe(address);
      expect(resample).not.toHaveBeenCalled();
      act(() => emitNative(pointer));
      expect(document.activeElement).not.toBe(address);
      expect(resample).toHaveBeenCalled();
      expect(address.value).toBe("unfinished address");
      expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("focusout", resample);
      focused.mockRestore();
    }
  });

  it("only ends a focused address edit when the active page actually changes URL", async () => {
    const initial = page("address", "Page", "https://example.com/first", true);
    const other = page("other", "Other", "https://other.example/", false);
    runtimeMocks.list.mockResolvedValueOnce([initial, other]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page" });
    const address = screen.getByRole<HTMLInputElement>("textbox", { name: "搜索或输入网址" });
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "unfinished address" } });
    act(() => emitNative({ ...other, url: "https://other.example/next" }));
    act(() => emitNative({ ...initial, type: "loading", loading: true }));
    act(() => emitNative({ ...initial, type: "unresponsive", url: "about:blank" }));
    expect(document.activeElement).toBe(address);
    expect(address.value).toBe("unfinished address");
    const url = "https://next.example/";
    act(() => emitNative({ ...initial, url: "", snapshot: {
      ...initial, url, committedUrl: url, faviconUrl: null, isSuspended: false, navigation: { currentIndex: null, entries: [] },
    } }));
    expect(document.activeElement).not.toBe(address);
    act(() => address.focus());
    expect(address.value).toBe(url);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("retains a native address-focus request until the existing page finishes hydration without adding a tab", async () => {
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    render(<BrowserPanel />);
    act(() => focusBrowserAddressBar());
    expect(screen.queryByRole("textbox", { name: "搜索或输入网址" })).toBeNull();
    await act(async () => listing.resolve([page("current", "Existing page", "https://existing.example/", true)]));
    const address = await screen.findByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(address));
    expect(address.selectionStart).toBe(0);
    expect(address.selectionEnd).toBe(address.value.length);
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled();
  });

  it.each([false, true])("waits for the new owner's restoration after switching from hydrated=%s", async (alreadyHydrated) => {
    const firstList = pending<ReturnType<typeof page>[]>();
    const secondList = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(firstList.promise).mockReturnValueOnce(secondList.promise);
    render(<BrowserPanel />);
    if (alreadyHydrated) {
      await act(async () => firstList.resolve([page("first-tab", "First owner", "https://first.example/", true)]));
      await screen.findByRole("tab", { name: "First owner" });
    }

    act(() => {
      useAppStore.setState({ conversationId: "conv-other" });
      openWebInBrowser("https://second.example/guide");
    });
    expect(screen.getByRole("status")).toBeTruthy();
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    await act(async () => secondList.resolve([
      { ...page("second-tab", "Second owner", "https://second.example/", true), conversationId: "conv-other" },
    ]));
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledExactlyOnceWith(
      "conv-other", expect.any(String), "https://second.example/guide",
    ));
    if (!alreadyHydrated) {
      await act(async () => firstList.resolve([page("first-tab", "First owner", "https://first.example/", true)]));
    }

    expect(screen.queryByRole("tab", { name: "First owner" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Second owner" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement).value).toBe("https://second.example/guide");
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
  });

  it("reloads a restarted preview whose desktop workspace uses Windows separators and case", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("preview", "Preview", "http://localhost:4173/", true)]);
    useAppStore.setState({ workingDirectory: "C:\\Browser" });
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Preview" });

    act(() => { refreshWebInBrowser("http://localhost:4173/", "conv-browser", "c:\\browser"); });

    await waitFor(() => expect(runtimeMocks.runAction).toHaveBeenCalledExactlyOnceWith("conv-browser", "preview", "reload"));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
  });

  it("reloads all tabs on the refreshed preview origin without navigating or stealing focus", async () => {
    runtimeMocks.list.mockResolvedValueOnce([
      page("preview-a", "Preview A", "http://localhost:4173/first"),
      page("preview-b", "Preview B", "http://localhost:4173/second"),
      page("other-preview", "Other preview", "http://localhost:5173/"),
      page("website", "Website", "https://example.com/", true),
    ]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Website" });
    runtimeMocks.activate.mockClear();

    act(() => handlePreviewEvent({
      type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
      url: "http://localhost:4173/source", path: "src/app.ts",
    }));

    await waitFor(() => expect(runtimeMocks.runAction.mock.calls).toEqual([
      ["conv-browser", "preview-a", "reload"],
      ["conv-browser", "preview-b", "reload"],
    ]));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(screen.getAllByRole("tab")).toHaveLength(4);
    expect(screen.getByRole("tab", { name: "Website" }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement).value).toBe("https://example.com/");
  });

  it.each([
    { replayed: true },
    { conversation_id: "conv-background" },
    { workspace_root: "C:/other" },
    { url: "http://localhost:5173/" },
    { url: undefined },
  ])("does not reload unrelated or historical refresh evidence: %j", async (override) => {
    useAppStore.setState({ conversationMessages: { "conv-background": [] } });
    runtimeMocks.list.mockResolvedValueOnce([page("preview", "Preview", "http://localhost:4173/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Preview" });

    act(() => handlePreviewEvent({
      type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
      url: "http://localhost:4173/", ...override,
    } as ServerEvent));

    expect(runtimeMocks.runAction).not.toHaveBeenCalled();
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("uses the owning live preview when an explicit refresh has no URL", async () => {
    useAppStore.setState({ livePreviewUrl: "http://localhost:4173/app" });
    runtimeMocks.list.mockResolvedValueOnce([
      page("preview", "Preview", "http://localhost:4173/route"),
      page("website", "Website", "https://example.com/", true),
    ]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Website" });

    act(() => handlePreviewEvent({
      type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
    }));

    await waitFor(() => expect(runtimeMocks.runAction).toHaveBeenCalledExactlyOnceWith("conv-browser", "preview", "reload"));
    expect(screen.getByRole("tab", { name: "Website" }).getAttribute("aria-selected")).toBe("true");
  });

  it("retains and coalesces refreshes until browser hydration completes", async () => {
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    render(<BrowserPanel />);
    act(() => {
      for (const url of ["http://localhost:4173/first", "http://localhost:4173/latest", "http://localhost:5173/docs"]) {
        handlePreviewEvent({
          type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser", url,
        });
      }
    });
    expect(runtimeMocks.runAction).not.toHaveBeenCalled();

    await act(async () => listing.resolve([
      page("web", "Web preview", "http://localhost:4173/app"),
      page("docs", "Docs preview", "http://localhost:5173/guide"),
      page("website", "Website", "https://example.com/", true),
    ]));

    await waitFor(() => expect(runtimeMocks.runAction.mock.calls).toEqual([
      ["conv-browser", "web", "reload"],
      ["conv-browser", "docs", "reload"],
    ]));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "Website" }).getAttribute("aria-selected")).toBe("true");
  });

  it("retains refreshes while unmounted and consumes them just once after remount", async () => {
    const pages = [
      page("preview", "Preview", "http://localhost:4173/app"),
      page("website", "Website", "https://example.com/", true),
    ];
    runtimeMocks.list.mockResolvedValueOnce(pages).mockResolvedValueOnce(pages).mockResolvedValueOnce(pages);
    const initial = render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Website" });
    initial.unmount();
    act(() => handlePreviewEvent({
      type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
      url: "http://localhost:4173/",
    }));
    expect(runtimeMocks.runAction).not.toHaveBeenCalled();

    const restored = render(<BrowserPanel />);
    await waitFor(() => expect(runtimeMocks.runAction).toHaveBeenCalledExactlyOnceWith("conv-browser", "preview", "reload"));
    expect(screen.getByRole("tab", { name: "Website" }).getAttribute("aria-selected")).toBe("true");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    restored.unmount();
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Website" });
    expect(runtimeMocks.runAction).toHaveBeenCalledTimes(1);
  });

  it("discards a pending refresh when its workspace changes before restoration", async () => {
    const listing = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(listing.promise);
    render(<BrowserPanel />);
    act(() => {
      handlePreviewEvent({
        type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
        url: "http://localhost:4173/",
      });
      useAppStore.setState({ workingDirectory: "C:/other" });
    });

    await act(async () => listing.resolve([page("preview", "Preview", "http://localhost:4173/", true)]));

    await screen.findByRole("tab", { name: "Preview" });
    expect(runtimeMocks.runAction).not.toHaveBeenCalled();
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("keeps a pending refresh with its original conversation until that browser is restored", async () => {
    handlePreviewEvent({
      type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
      url: "http://localhost:4173/",
    });
    useAppStore.setState({ conversationId: "conv-other" });
    runtimeMocks.list.mockResolvedValueOnce([
      { ...page("other", "Other owner", "http://localhost:4173/", true), conversationId: "conv-other" },
    ]).mockResolvedValueOnce([page("original", "Original owner", "http://localhost:4173/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Other owner" });
    expect(runtimeMocks.runAction).not.toHaveBeenCalled();

    act(() => useAppStore.setState({ conversationId: "conv-browser" }));

    await screen.findByRole("tab", { name: "Original owner" });
    expect(runtimeMocks.runAction).toHaveBeenCalledExactlyOnceWith("conv-browser", "original", "reload");
  });

  it.each([false, true])("shows an automatic refresh failure with IPC rejection=%s", async (reject) => {
    const preview = page("preview", "Preview", "http://localhost:4173/", true);
    runtimeMocks.list.mockResolvedValueOnce([preview]).mockResolvedValueOnce([preview]);
    if (reject) runtimeMocks.runAction.mockRejectedValueOnce(new Error("Native reload failed"));
    else runtimeMocks.runAction.mockResolvedValueOnce(false);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Preview" });

    act(() => handlePreviewEvent({
      type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
      url: "http://localhost:4173/",
    }));

    expect((await screen.findByRole("alert")).textContent).toContain(reject ? "Native reload failed" : "浏览器未接受刷新操作");
  });

  it("does not let an old automatic refresh failure overwrite a newer navigation", async () => {
    const reload = pending<boolean>();
    runtimeMocks.list.mockResolvedValueOnce([page("preview", "Preview", "http://localhost:4173/", true)]);
    runtimeMocks.runAction.mockReturnValueOnce(reload.promise);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Preview" });
    act(() => handlePreviewEvent({
      type: "preview.refreshed", conversation_id: "conv-browser", workspace_root: "C:/browser",
      url: "http://localhost:4173/",
    }));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://new.example/" } });
    fireEvent.submit(address.closest("form")!);
    await screen.findByRole("tab", { name: "https://new.example/" });

    await act(async () => reload.reject(new Error("Old automatic refresh failed")));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(address.value).toBe("https://new.example/");
    expect(runtimeMocks.list).toHaveBeenCalledTimes(1);
  });

  it("keeps the selected tab visible when a background navigation completes", async () => {
    runtimeMocks.list.mockResolvedValueOnce([
      page("a", "Page A", "https://a.example/", true),
      page("b", "Page B", "https://b.example/"),
    ]);
    const navigation = pending<ReturnType<typeof page>>();
    runtimeMocks.navigate.mockReturnValueOnce(navigation.promise);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://slow.example/" } });
    fireEvent.submit(address.closest("form")!);
    fireEvent.click(screen.getByRole("tab", { name: "Page B" }));
    await waitFor(() => expect(runtimeMocks.activate).toHaveBeenLastCalledWith("conv-browser", "b"));
    runtimeMocks.activate.mockClear();
    runtimeMocks.setBounds.mockClear();

    await act(async () => navigation.resolve(page("a", "Slow A", "https://slow.example/")));

    expect(address.value).toBe("https://b.example/");
    expect(screen.getByRole("tab", { name: "Page B" }).getAttribute("aria-selected")).toBe("true");
    expect(runtimeMocks.activate).toHaveBeenCalledWith("conv-browser", "b");
    expect(runtimeMocks.setBounds.mock.calls.at(-1)?.[0]).toMatchObject({ id: "b" });
  });

  it("ignores an earlier navigation failure after a newer navigation succeeded", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true)]);
    const earlier = pending<ReturnType<typeof page>>();
    runtimeMocks.navigate.mockReturnValueOnce(earlier.promise);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://first.example/" } });
    fireEvent.submit(address.closest("form")!);
    fireEvent.change(address, { target: { value: "https://latest.example/" } });
    fireEvent.submit(address.closest("form")!);
    await waitFor(() => expect(address.value).toBe("https://latest.example/"));

    await act(async () => earlier.reject(new Error("net::ERR_ABORTED")));

    expect(address.value).toBe("https://latest.example/");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["navigate", "reload", "reload-rejected"])("keeps a newer page when an old %s reconciliation finishes", async (operation) => {
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    const reconciliation = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockReturnValueOnce(reconciliation.promise);
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    if (operation === "navigate") {
      runtimeMocks.navigate.mockRejectedValueOnce(new Error("Old navigation failed"));
      fireEvent.change(address, { target: { value: "https://old.example/" } });
      fireEvent.submit(address.closest("form")!);
    } else {
      if (operation === "reload-rejected") runtimeMocks.runAction.mockRejectedValueOnce(new Error("Old reload failed"));
      else runtimeMocks.runAction.mockResolvedValueOnce(false);
      fireEvent.click(screen.getByRole("button", { name: "重新加载页面" }));
    }
    await waitFor(() => expect(runtimeMocks.list).toHaveBeenCalledTimes(2));
    fireEvent.change(address, { target: { value: "https://latest.example/" } });
    fireEvent.submit(address.closest("form")!);
    await screen.findByRole("tab", { name: "https://latest.example/" });

    await act(async () => reconciliation.resolve([page("a", "Stale page", "https://old.example/", true)]));

    expect(address.value).toBe("https://latest.example/");
    expect(screen.getByRole("tab", { name: "https://latest.example/" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores a pending reload rejection after another navigation succeeds", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true)]);
    const reload = pending<boolean>();
    runtimeMocks.runAction.mockReturnValueOnce(reload.promise);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    fireEvent.click(screen.getByRole("button", { name: "重新加载页面" }));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "https://latest.example/" } });
    fireEvent.submit(address.closest("form")!);
    await screen.findByRole("tab", { name: "https://latest.example/" });

    await act(async () => reload.reject(new Error("Old reload failed")));

    expect(runtimeMocks.list).toHaveBeenCalledTimes(1);
    expect(address.value).toBe("https://latest.example/");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not restore a closed tab from an earlier activation reconciliation", async () => {
    const pages = [page("a", "Page A", "https://a.example/", true), page("b", "Page B", "https://b.example/")];
    const reconciliation = pending<ReturnType<typeof page>[]>();
    runtimeMocks.list.mockResolvedValueOnce(pages).mockReturnValueOnce(reconciliation.promise);
    runtimeMocks.activate.mockResolvedValueOnce(false);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    await waitFor(() => expect(runtimeMocks.list).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "关闭 Page A" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Page A" })).toBeNull());

    await act(async () => reconciliation.resolve(pages));

    expect(screen.queryByRole("tab", { name: "Page A" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Page B" }).getAttribute("aria-selected")).toBe("true");
  });

  it.each(["rejected", "error"])("returns false from a %s close and retains the native tab and error", async failure => {
    const pages = [page("a", "Page A", "https://a.example/", true)];
    runtimeMocks.list.mockResolvedValueOnce(pages).mockResolvedValueOnce(pages);
    if (failure === "rejected") runtimeMocks.close.mockResolvedValueOnce(false);
    else runtimeMocks.close.mockRejectedValueOnce(new Error("Native close failed"));
    const ref = createRef<BrowserPanelHandle>();
    const onLastTabClosed = vi.fn();
    render(<BrowserPanel ref={ref} onLastTabClosed={onLastTabClosed} />);
    await screen.findByRole("tab", { name: "Page A" });
    let result: boolean | undefined;
    await act(async () => { result = await ref.current!.close("a"); });
    expect(result).toBe(false);
    expect(runtimeMocks.close).toHaveBeenCalledExactlyOnceWith("conv-browser", "a");
    expect(screen.getByRole("tab", { name: "Page A" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain(failure === "rejected" ? "Desktop browser rejected the close request." : "Native close failed");
    expect(onLastTabClosed).not.toHaveBeenCalled();
  });

  it("acknowledges a close once when the native closed event arrives before its response", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true), page("b", "Page B", "https://b.example/")]);
    const closing = pending<boolean>();
    runtimeMocks.close.mockReturnValueOnce(closing.promise);
    const ref = createRef<BrowserPanelHandle>();
    const onTabClosed = vi.fn();
    render(<BrowserPanel ref={ref} onTabClosed={onTabClosed} />);
    await screen.findByRole("tab", { name: "Page A" });
    let result!: Promise<boolean>;
    act(() => { result = ref.current!.close("a"); });
    act(() => emitNative({ ...page("a", "Page A", "https://a.example/"), type: "closed" }));
    expect(screen.queryByRole("tab", { name: "Page A" })).toBeNull();
    await act(async () => { closing.resolve(true); expect(await result).toBe(true); });
    expect(onTabClosed).toHaveBeenCalledExactlyOnceWith("a", true);
    expect(screen.getByRole("tab", { name: "Page B" }).getAttribute("aria-selected")).toBe("true");
  });

  it.each([false, true])("rejects a late close response (%s) after changing conversation", async success => {
    const closing = pending<boolean>();
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true)]);
    runtimeMocks.close.mockReturnValueOnce(closing.promise);
    const ref = createRef<BrowserPanelHandle>();
    const onLastTabClosed = vi.fn();
    render(<BrowserPanel ref={ref} onLastTabClosed={onLastTabClosed} />);
    await screen.findByRole("tab", { name: "Page A" });
    let result!: Promise<boolean>;
    act(() => { result = ref.current!.close("a"); });
    runtimeMocks.list.mockResolvedValueOnce([{ ...page("a", "Page B", "https://b.example/", true), conversationId: "conv-other" }]);
    act(() => useAppStore.setState({ conversationId: "conv-other" }));
    await screen.findByRole("tab", { name: "Page B" });
    await act(async () => { closing.resolve(success); expect(await result).toBe(false); });
    expect(screen.getByRole("tab", { name: "Page B" })).toBeTruthy();
    expect(onLastTabClosed).not.toHaveBeenCalled();
  });

  it("does not reconcile a failed close against a new conversation", async () => {
    const closing = pending<boolean>();
    runtimeMocks.list.mockResolvedValueOnce([page("a", "Page A", "https://a.example/", true)]);
    runtimeMocks.close.mockReturnValueOnce(closing.promise);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    fireEvent.click(screen.getByRole("button", { name: "关闭 Page A" }));
    await waitFor(() => expect(runtimeMocks.close).toHaveBeenCalledWith("conv-browser", "a"));
    runtimeMocks.list.mockResolvedValueOnce([{ ...page("a", "Page B", "https://b.example/", true), conversationId: "conv-other" }]);
    act(() => useAppStore.setState({ conversationId: "conv-other" }));
    await screen.findByRole("tab", { name: "Page B" });
    const listCalls = runtimeMocks.list.mock.calls.length;

    await act(async () => closing.reject(new Error("Old conversation close failed")));

    expect(runtimeMocks.list.mock.calls.length).toBe(listCalls);
    expect(screen.queryByText("Old conversation close failed")).toBeNull();
    expect(screen.getByRole("tab", { name: "Page B" })).toBeTruthy();
  });

  it("preserves the real sidebar after hit pixels and yields the same native page during its drag", async ({ onTestFinished }) => {
    const originalStyle = window.getComputedStyle;
    let projected: DOMRect | null = null;
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      if (element.classList.contains("mc-sidebar-right-resize-target") && pseudo === "::after") {
        return { left: "8px", marginLeft: "-1px" } as CSSStyleDeclaration;
      }
      return originalStyle.call(window, element, pseudo);
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      if (this.classList.contains("mc-browser-surface")) return new DOMRect(700, 150, 300, 600);
      if (this.classList.contains("mc-sidebar-right-resize-target")) return new DOMRect(692, 0, 16, 900);
      if (this.classList.contains("mc-browser-native-stage") && projected) return projected;
      return new DOMRect();
    });
    runtimeMocks.list.mockResolvedValueOnce([page("sidebar-hit-owner", "Sidebar hit page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Sidebar hit page" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: "unsent sidebar address" } });
    const target = document.createElement("div");
    target.className = "mc-sidebar-right-resize-target";
    target.setAttribute("aria-hidden", "true");
    document.body.append(target);
    onTestFinished(() => target.remove());
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "sidebar-hit-owner", x: 715, y: 150, width: 285, height: 600,
    })));
    expect(runtimeMocks.capture).not.toHaveBeenCalled();
    act(() => { target.dataset.resizing = "true"; });
    const snapshot = await waitFor(() => {
      const image = document.querySelector<HTMLImageElement>(".mc-browser-occluded-snapshot");
      expect(image).not.toBeNull();
      return image!;
    });
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "sidebar-hit-owner", x: 715, y: 150, width: 0, height: 0,
    }));
    fireEvent.load(snapshot);
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "sidebar-hit-owner", conversationId: "conv-browser", width: 0, height: 0,
    })));
    expect(runtimeMocks.capture).toHaveBeenCalledExactlyOnceWith({ id: "sidebar-hit-owner", conversationId: "conv-browser", expectedUrl: "https://example.com/", purpose: "occlusion" });
    act(() => { delete target.dataset.resizing; });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ x: 715, width: 285, height: 600 })));
    // Blink rounds a fractional zoom independently from the computed CSS inset.
    projected = new DOMRect(714.99997, 150, 285.00003, 600);
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      x: 714.99997, width: 285.00003, height: 600,
    })));
    act(() => target.remove());
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ x: 700, width: 300, height: 600 })));
    expect(address.value).toBe("unsent sidebar address");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    expect(runtimeMocks.create).not.toHaveBeenCalled();
  });

  it("only yields the guest to a painted hint that actually overlaps the surface", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-tip-bubble")) {
        return new DOMRect(700, this.dataset.overlap ? 136 : 120, 120, 30);
      }
      return new DOMRect(700, 150, 300, 600);
    });
    runtimeMocks.list.mockResolvedValueOnce([page("hint-page", "Target page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Target page" });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 })));
    const outside = render(<span role="tooltip" className="mc-tip-bubble">Outside</span>);
    await act(async () => {});
    expect(runtimeMocks.capture).not.toHaveBeenCalled();
    outside.unmount();
    const inside = render(<span role="tooltip" className="mc-tip-bubble" data-overlap="yes">Inside</span>);
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledExactlyOnceWith({
      id: "hint-page", conversationId: "conv-browser", expectedUrl: "https://example.com/", purpose: "occlusion",
    }));
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 })));
    inside.unmount();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 300, height: 600 })));
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
  });

  it("does not occlude or capture the native view when only a tooltip renders", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    runtimeMocks.list.mockResolvedValueOnce([page("tooltip-owner", "Tooltip page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Tooltip page" });
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "tooltip-owner", width: 300, height: 600 })));

    const tooltip = render(<div role="tooltip">Hint text</div>);
    await act(async () => {});
    expect(runtimeMocks.capture).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: "tooltip-owner", width: 300, height: 600 }));
    tooltip.unmount();
  });

  it.each([
    ["http://127.255.10.20/", "提出修改要求"],
    ["https://docs.localhost./index", "提出修改要求"],
    ["http://[::1]:8999/", "提出修改要求"],
    ["http://0.0.0.0/", "提出修改要求"],
    ["https://localhost.example/", "询问 ChatGPT"],
    ["https://example.org/", "询问 ChatGPT"],
    ["file:///workspace/index.html", "为此页面添加批注"],
  ])("chooses the annotation button label for %s from the committed document", async (url, label) => {
    const native = page("annotation", "Annotation page", url, true);
    runtimeMocks.list.mockResolvedValueOnce([native]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: native.title });
    const trigger = await screen.findByRole("button", { name: label });
    expect(trigger.getAttribute("aria-pressed")).toBe("false");
    expect(trigger.querySelector("svg")?.getAttribute("data-source-icon")).toBe("cursor-frame-light-16");
    fireEvent.change(screen.getByRole("textbox", { name: "搜索或输入网址" }), { target: { value: "https://other.example/" } });
    expect(screen.getByRole("button", { name: label })).toBe(trigger);
  });

  it("cancels an annotation on disable, ignores late replies and admits a fresh attempt after reactivation", async () => {
    const native = page("guarded", "Guarded", "https://guarded.example/", true);
    const original = pending<ReturnType<typeof embeddedBrowserSettings>>();
    runtimeMocks.getSettings.mockReturnValueOnce(original.promise);
    runtimeMocks.list.mockResolvedValueOnce([native]);
    const pendingPick = pending<ReturnType<typeof testSelection>>();
    runtimeMocks.inspect.mockReturnValueOnce(pendingPick.promise);
    render(<BrowserPanel />);
    const trigger = await screen.findByRole("button", { name: "询问 ChatGPT" }) as HTMLButtonElement;
    const change = runtimeMocks.onSettingsChanged.mock.calls[0][0];
    fireEvent.click(trigger);
    await waitFor(() => expect(runtimeMocks.inspect).toHaveBeenCalledWith("conv-browser", "guarded", "annotation",
      expect.objectContaining({ expectedUrl: native.url })));
    act(() => change(embeddedBrowserSettingsSnapshot({ browserEnabled: false })));
    await waitFor(() => expect(runtimeMocks.inspect).toHaveBeenLastCalledWith("conv-browser", "guarded", "cancel-annotation",
      expect.objectContaining({ expectedUrl: native.url })));
    await act(async () => {
      original.resolve(embeddedBrowserSettings());
      pendingPick.resolve(testSelection("#stale"));
    });
    expect(trigger.disabled).toBe(true);
    act(() => { window.dispatchEvent(new Event("browser:toggle-annotation-mode")); });
    expect(trigger.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("region", { name: "页面批注" })).toBeNull();
    act(() => change(embeddedBrowserSettingsSnapshot({ browserEnabled: true })));
    const panel = await selectAnnotation();
    expect(panel.querySelector(".mc-browser-selected-target")?.getAttribute("title")).toBe("#target");
    expect(panel.querySelector('[title="#stale"]')).toBeNull();
  });

  it("opens an inline comment at once, cancels to a live picker and keeps the manual form off the page", async () => {
    const target = { ...page("batch", "Batch", "https://example.com/", true), navigationGeneration: 4 };
    const next = pending<ReturnType<typeof testSelection>>();
    runtimeMocks.list.mockResolvedValueOnce([target]);
    runtimeMocks.inspect.mockResolvedValueOnce(testSelection()).mockReturnValueOnce(next.promise);
    render(<BrowserPanel />);
    const trigger = await screen.findByRole("button", { name: "询问 ChatGPT" });
    fireEvent.click(trigger);
    const input = await screen.findByRole("textbox", { name: "添加评论…" });
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("region", { name: "页面批注" })).toBeNull();
    expect(screen.getByRole("button", { name: "调整" })).toBeTruthy();
    expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({
      action: "open", primaryAnchor: expect.objectContaining({ selector: "#target" }), navigationGeneration: 4,
    }));
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(runtimeMocks.inspect).toHaveBeenCalledTimes(2));
    expect(trigger.getAttribute("aria-pressed")).toBe("true");
    expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({ action: "cancel", sessionId: "sess-1" }));
    expect(screen.queryByRole("region", { name: "页面批注" })).toBeNull();
    await act(async () => next.resolve(testSelection("")));
    await screen.findByRole("textbox", { name: "添加评论…" });
    expect(screen.queryByRole("button", { name: "调整" })).toBeNull();
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("region", { name: "页内评论气泡" })).toBeNull();
  });

  it("sends one captured area on direct submit with selection metadata and no composer uploads", async ({ onTestFinished }) => {
    const original = runtimeMocks.commentOverlay.getMockImplementation()!;
    onTestFinished(() => { runtimeMocks.commentOverlay.mockImplementation(original); });
    const socket = await import("../hooks/useWebSocket");
    vi.spyOn(socket, "getWebSocket").mockReturnValue({ sessionId: "annotating" } as ReturnType<typeof socket.getWebSocket>);
    const api = await import("../protocol/api");
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue({
      conversation_id: "conv-browser", file_name: "crop.png", artifact_id: "image", doc_id: "doc",
      attachment: { id: "image", kind: "image", media_type: "image/png", artifact_id: "image" },
    } as Awaited<ReturnType<typeof api.uploadAttachment>>);
    const pageInfo = { ...page("direct-region", "Area", "https://example.com/", true), navigationGeneration: 4 };
    const region = { ...testSelection("").value, id: "region", viewportSize: { width: 800, height: 600 } };
    const button = { id: "cta", selector: "#submit", tagName: "BUTTON", text: "Submit" };
    const previewDataUrl = "data:image/png;base64,cG5n";
    runtimeMocks.commentOverlay.mockImplementation(async payload => {
      if (payload.action !== "submit-direct") return original(payload);
      return { ok: true, comment: { id: "comment-region", text: String(payload.text), primaryAnchor: region,
        additionalAnchors: [button], anchors: [region, button], url: pageInfo.url, previewDataUrl, createdAt: 1, updatedAt: 1 },
        comments: [] };
    });
    useAppStore.setState({ isConnected: true, currentModel: "visual", availableModelOptions: [], draft: "Do not send" });
    runtimeMocks.list.mockResolvedValueOnce([pageInfo]);
    runtimeMocks.inspect.mockResolvedValueOnce(testSelection(""));
    render(<BrowserPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "询问 ChatGPT" }));
    const input = await screen.findByRole("textbox", { name: "添加评论…" });
    fireEvent.change(input, { target: { value: "Inspect both" } });
    expect(upload).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, metaKey: true });
    await waitFor(() => expect(feedbackMocks.send).toHaveBeenCalledTimes(1));
    expect(upload).toHaveBeenCalledExactlyOnceWith("annotating", "conv-browser", expect.objectContaining({
      type: "image/png", size: 3,
    }), { workspaceRoot: "C:/browser" });
    const [sent] = feedbackMocks.send.mock.calls[0];
    expect(sent).toMatchObject({
      attachments: [{ artifact_id: "image" }], attachmentRefs: [{ artifactId: "image", dataUrl: previewDataUrl }],
      contextRefs: [{ viewportWidth: 800, browserSelections: [{ kind: "region" }] },
        { browserSelections: [{ kind: "element", elementType: "button", immediateText: "Submit" }] }],
    });
    expect(JSON.stringify(sent.contextRefs)).not.toContain(previewDataUrl);
    expect(useAppStore.getState().draft).toBe("Do not send");
    expect(useAppStore.getState().selectedMentions).toEqual([]);
  });

  it("opens annotation mode from the toolbar toggle, supports region capture, and previews saved screenshots via openAttachmentPreview", async () => {
    useAppStore.setState({ isConnected: true });
    const { captureBrowserAnnotationAttachments } = await import("./browser-annotation-capture");
    vi.mocked(captureBrowserAnnotationAttachments).mockResolvedValueOnce({
      attachments: [{ id: "att-1" }],
      attachmentRefs: [{ id: "att-1", name: "shot.png", kind: "image", mediaType: "image/png", sizeBytes: 12, artifactId: "art-shot" }],
      composerAttachments: [{ id: "att-1", name: "shot.png", type: "image/png", size: 12, status: "ready", progress: 100, conversationId: "conv-browser", workspaceRoot: "", artifactId: "art-shot" }],
    });
    runtimeMocks.list.mockResolvedValueOnce([page("annotate-page", "Annotate", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Annotate" });
    const panel = await selectAnnotation();
    expect(runtimeMocks.inspect).toHaveBeenCalledWith("conv-browser", "annotate-page", "annotation",
      expect.objectContaining({ expectedUrl: "https://example.com/" }));
    fireEvent.click(within(panel).getByRole("button", { name: "移除元素 1" }));
    runtimeMocks.inspect.mockResolvedValueOnce({
      ok: true,
      value: { selector: "", text: "Hero banner", rect: { x: 10, y: 20, width: 120, height: 40 }, viewport: { width: 800, height: 600 } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "框选区域" }));
    await waitFor(() => expect(runtimeMocks.inspect).toHaveBeenCalledWith("conv-browser", "annotate-page", "region"));
    await screen.findByText("已选择 120 × 40 px");
    fireEvent.change(screen.getByRole("textbox", { name: "批注内容" }), { target: { value: "Fix contrast" } });
    fireEvent.click(screen.getByRole("button", { name: "加入对话" }));
    await waitFor(() => expect(useAppStore.getState().attachments.some((item) => item.artifactId === "art-shot")).toBe(true));
    const { buildContextPayload } = await import("../composer/context-payload");
    expect(await buildContextPayload(useAppStore.getState().selectedMentions)).toContain(
      "Page URL: https://example.com/\nFrame: top document\nArea rectangle: x=10, y=20, width=120, height=40\nComment:\nFix contrast");
    fireEvent.keyDown(screen.getByRole("button", { name: "询问 ChatGPT" }), { key: "F10", shiftKey: true });
    const previewButton = await screen.findByRole("button", { name: "预览截图" });
    fireEvent.click(previewButton);
    expect(recentOpen.attachment).toHaveBeenCalledWith({
      artifactId: "art-shot",
      name: "shot.png",
      mediaType: "image/png",
      conversationId: "conv-browser",
    });
  });

  it("shows side chat and history-derived recommended sites on a blank tab", async () => {
    localStorage.removeItem("minicode.browserDismissedSites");
    runtimeMocks.history.mockResolvedValueOnce([
      { id: "h1", url: "https://mail.example.com/inbox", title: "Example Mail", visitTime: 200, source: "other" },
      { id: "h2", url: "https://mail.example.com/sent", title: "Example Mail", visitTime: 100, source: "other" },
      { id: "h3", url: "https://docs.example.com/", title: "Docs", visitTime: 150, source: "other" },
    ]);
    render(<BrowserPanel />);
    const suggested = await screen.findByRole("region", { name: "推荐" });
    expect(within(suggested).getByRole("button", { name: "Example Mail" })).toBeTruthy();
    expect(within(suggested).getByRole("button", { name: "Docs" })).toBeTruthy();
    fireEvent.click(within(suggested).getByRole("button", { name: "忽略 Docs" }));
    expect(within(suggested).queryByRole("button", { name: "Docs" })).toBeNull();
    fireEvent.click(within(suggested).getByRole("button", { name: "Example Mail" }));
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledWith("conv-browser", expect.any(String), "https://mail.example.com/inbox"));

    // Blank tab tools include 侧边聊天 which creates a side chat tab.
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(await screen.findByRole("button", { name: "侧边聊天" }));
    expect(useAppStore.getState().rightStackTab).toBe("sidechat");
  });

  it("dismisses open host menus, site settings, and blurs the address bar on native pointer-down", async () => {
    const listeners = new Set<(event: EmbeddedBrowserState) => void>();
    runtimeMocks.onEvent.mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
    runtimeMocks.list.mockResolvedValueOnce([page("pointer-page", "Pointer page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Pointer page" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    address.focus();
    expect(document.activeElement).toBe(address);
    fireEvent.click(screen.getByRole("button", { name: "查看网站信息" }));
    expect(await screen.findByRole("dialog", { name: "站点信息" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "浏览器选项" }));
    expect(await screen.findByRole("menu")).toBeTruthy();

    act(() => {
      for (const listener of listeners) {
        listener({ ...page("pointer-page", "Pointer page", "https://example.com/", true), type: "pointer-down" });
      }
    });

    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "站点信息" })).toBeNull();
    expect(document.activeElement).not.toBe(address);
  });

  it("restores page focus to the active visible native page after closing find bar, falls back to panel container, and cancels on switch/close", async () => {
    runtimeMocks.list.mockResolvedValueOnce([
      page("find-page", "Find page", "https://example.com/", true),
      page("other-page", "Other page", "https://other.example/"),
    ]);
    const view = render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Find page" });
    await act(async () => { await Promise.resolve(); });

    const callOrder: string[] = [];
    runtimeMocks.pageCommand.mockImplementation(async (payload: { action?: string; text?: string }) => {
      callOrder.push(`page:${payload.action}:${payload.text ?? ""}`);
      return { requestId: 1, zoomFactor: 1, origin: "https://example.com", hostname: "example.com", secure: true, cookieCount: 2 };
    });
    runtimeMocks.runAction.mockImplementation(async (owner, id, action) => {
      callOrder.push(`action:${owner}:${id}:${action}`);
      return true;
    });

    fireEvent(window, new CustomEvent("browser:find", { detail: "find-page" }));
    const findInput = await screen.findByRole("textbox", { name: "在页面中查找" });
    fireEvent.change(findInput, { target: { value: "needle" } });
    fireEvent.keyDown(findInput, { key: "Escape" });
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(callOrder.slice(-2)).toEqual(["page:find:", "action:conv-browser:find-page:focus"]);

    fireEvent(window, new CustomEvent("browser:find", { detail: "find-page" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(callOrder.slice(-2)).toEqual(["page:find:", "action:conv-browser:find-page:focus"]);

    runtimeMocks.runAction.mockClear();
    fireEvent(window, new CustomEvent("browser:find", { detail: "find-page" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在页面中查找" }), { key: "Escape" });
    fireEvent.click(screen.getByRole("tab", { name: "Other page" }));
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(runtimeMocks.runAction).not.toHaveBeenCalledWith("conv-browser", "find-page", "focus");

    fireEvent.click(screen.getByRole("tab", { name: "Find page" }));
    fireEvent(window, new CustomEvent("browser:find", { detail: "find-page" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在页面中查找" }), { key: "Escape" });
    act(() => useAppStore.setState({ conversationId: "other-owner" }));
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(runtimeMocks.runAction).not.toHaveBeenCalledWith("conv-browser", "find-page", "focus");

    act(() => useAppStore.setState({ conversationId: "conv-browser" }));
    localStorage.clear();
    runtimeMocks.list.mockResolvedValueOnce([page("fallback-page", "Fallback page", "https://example.com/", true)]);
    view.rerender(<PanelVisibilityContext.Provider value={true}><BrowserPanel key="fallback" /></PanelVisibilityContext.Provider>);
    await screen.findByRole("tab", { name: "Fallback page" });
    fireEvent.click(screen.getByRole("tab", { name: "Fallback page" }));
    runtimeMocks.runAction.mockResolvedValueOnce(false);
    fireEvent(window, new CustomEvent("browser:find", { detail: "fallback-page" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在页面中查找" }), { key: "Escape" });
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".mc-browser-panel")));
    expect(screen.queryByRole("alert")).toBeNull();

    runtimeMocks.runAction.mockRejectedValueOnce(new Error("Focus refused"));
    fireEvent(window, new CustomEvent("browser:find", { detail: "fallback-page" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在页面中查找" }), { key: "Escape" });
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector(".mc-browser-panel")));
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent(window, new CustomEvent("browser:find", { detail: "fallback-page" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在页面中查找" }), { key: "Escape" });
    view.rerender(<PanelVisibilityContext.Provider value={false}><BrowserPanel key="fallback" /></PanelVisibilityContext.Provider>);
    runtimeMocks.runAction.mockClear();
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(runtimeMocks.runAction).not.toHaveBeenCalled();

    view.rerender(<PanelVisibilityContext.Provider value={true}><BrowserPanel key="fallback" /></PanelVisibilityContext.Provider>);
    fireEvent(window, new CustomEvent("browser:find", { detail: "fallback-page" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在页面中查找" }), { key: "Escape" });
    act(() => emitNative({ ...page("fallback-page", "Fallback page", "https://example.com/", true), type: "closed" }));
    await act(async () => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(runtimeMocks.runAction).not.toHaveBeenCalledWith("conv-browser", "fallback-page", "focus");
  });

  it("cancels unsubmitted address edits on non-IME Escape, restores current URL, and keeps uncancelled tab drafts", async () => {
    preferencesMock.current = { showFullUrl: false, localUrlOpenTarget: "in-app-browser", urlOpenTarget: "in-app-browser", annotationScreenshotsMode: "always" };
    runtimeMocks.list.mockResolvedValueOnce([
      page("addr-a", "Original", "https://example.com/original", true),
      page("addr-b", "Second", "https://other.example/second"),
    ]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Original" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    expect(address.value).toBe("example.com");

    act(() => address.focus());
    expect(document.activeElement).toBe(address);
    expect(address.value).toBe("https://example.com/original");
    fireEvent.change(address, { target: { value: "https://unsubmitted.example/edited" } });

    fireEvent.keyDown(address, { key: "Escape", isComposing: true });
    fireEvent.keyDown(address, { key: "Escape", keyCode: 229 });
    expect(address.value).toBe("https://unsubmitted.example/edited");
    expect(document.activeElement).toBe(address);

    const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      address.dispatchEvent(escapeEvent);
    });
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(address);
    expect(address.value).toBe("example.com");
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();

    act(() => address.focus());
    expect(address.value).toBe("https://example.com/original");
    fireEvent.change(address, { target: { value: "https://kept-on-switch.example/draft" } });
    fireEvent.click(screen.getByRole("tab", { name: "Second" }));
    fireEvent.click(screen.getByRole("tab", { name: "Original" }));
    expect(address.value).toBe("https://kept-on-switch.example/draft");
  });

  it("converges stopped provisional navigations back to the committed page while preserving committed stops and typed drafts", async () => {
    preferencesMock.current = { showFullUrl: false, localUrlOpenTarget: "in-app-browser", urlOpenTarget: "in-app-browser", annotationScreenshotsMode: "always" };
    const urlA = "http://127.0.0.1:4173/a?slow-base=two";
    const urlB = "http://127.0.0.1:4173/slow-header?token=stop-header";
    runtimeMocks.list.mockResolvedValueOnce([page("nav-stop", "Page A", urlA, true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    expect(address.value).toBe("127.0.0.1:4173/a?slow-base=two");

    const pendingNav = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReturnValueOnce(pendingNav.promise);
    fireEvent.focus(address);
    fireEvent.change(address, { target: { value: urlB } });
    fireEvent.submit(address.closest("form")!);
    expect(document.activeElement).not.toBe(address);
    expect(address.value).toBe(urlB);

    act(() => emitNative({ ...page("nav-stop", "Page A", urlA, true), loading: true }));
    fireEvent.click(screen.getByRole("button", { name: "停止加载" }));
    await waitFor(() => expect(runtimeMocks.runAction).toHaveBeenCalledWith("conv-browser", "nav-stop", "stop"));
    act(() => emitNative({ ...page("nav-stop", "Page A", urlA, true), loading: false }));
    await act(async () => {
      pendingNav.reject(new Error("ERR_ABORTED (-3) loading"));
      await Promise.resolve();
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(address.value).toBe("127.0.0.1:4173/a?slow-base=two");
    fireEvent.focus(address);
    expect(address.value).toBe(urlA);
    fireEvent.blur(address);

    runtimeMocks.runAction.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "重新加载页面" }));
    await waitFor(() => expect(runtimeMocks.runAction).toHaveBeenCalledExactlyOnceWith("conv-browser", "nav-stop", "reload"));
    expect(address.value).toBe("127.0.0.1:4173/a?slow-base=two");

    // Partial HTML committed B before Stop must keep B.
    const committedNav = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReturnValueOnce(committedNav.promise);
    fireEvent.change(address, { target: { value: urlB } });
    fireEvent.submit(address.closest("form")!);
    act(() => emitNative({ ...page("nav-stop", "Slow B", urlB, true), loading: true }));
    fireEvent.click(screen.getByRole("button", { name: "停止加载" }));
    act(() => emitNative({ ...page("nav-stop", "Slow B", urlB, true), loading: false }));
    await act(async () => {
      committedNav.resolve({ ...page("nav-stop", "Slow B", urlB, true), loading: false });
      await Promise.resolve();
    });
    expect(address.value).toBe("127.0.0.1:4173/slow-header?token=stop-header");

    // Manual edit while loading converts pending navigation into a preserved unsubmitted draft.
    const manualNav = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReturnValueOnce(manualNav.promise);
    fireEvent.change(address, { target: { value: "http://127.0.0.1:4173/slow-2" } });
    fireEvent.submit(address.closest("form")!);
    act(() => emitNative({ ...page("nav-stop", "Slow B", urlB, true), loading: true }));
    fireEvent.change(address, { target: { value: "https://manual-draft.example/typing" } });
    fireEvent.click(screen.getByRole("button", { name: "停止加载" }));
    act(() => emitNative({ ...page("nav-stop", "Slow B", urlB, true), loading: false }));
    act(() => emitNative({ ...page("nav-stop", "Other owner", "https://evil.example/", true), conversationId: "other-owner" }));
    await act(async () => {
      manualNav.reject(new Error("ERR_ABORTED (-3)"));
      await Promise.resolve();
    });
    expect(address.value).toBe("https://manual-draft.example/typing");
  });

  it("formats unfocused addresses like Codex CQzT.G8 across local hosts, HTTP/HTTPS, file URLs, and toggles showFullUrl", async () => {
    expect(formatUnfocusedBrowserAddress("http://127.0.0.1:64890/visual/page?owner=address-audit#anchor")).toBe("127.0.0.1:64890/visual/page?owner=address-audit#anchor");
    expect(formatUnfocusedBrowserAddress("http://localhost:5173/")).toBe("localhost:5173");
    expect(formatUnfocusedBrowserAddress("http://localhost:5173/?a=1")).toBe("localhost:5173/?a=1");
    expect(formatUnfocusedBrowserAddress("http://localhost:5173/#h")).toBe("localhost:5173/#h");
    expect(formatUnfocusedBrowserAddress("https://app.localhost:3000/dashboard?x=1")).toBe("app.localhost:3000/dashboard?x=1");
    expect(formatUnfocusedBrowserAddress("http://[::1]:8080/api?k=v#anchor")).toBe("[::1]:8080/api?k=v#anchor");
    expect(formatUnfocusedBrowserAddress("http://0.0.0.0:4173/demo")).toBe("0.0.0.0:4173/demo");
    expect(formatUnfocusedBrowserAddress("https://www.example.com/docs?q=1#s")).toBe("example.com");
    expect(formatUnfocusedBrowserAddress("https://docs.example.com:8443/guide")).toBe("docs.example.com:8443");
    expect(formatUnfocusedBrowserAddress("http://example.com/docs?q=1")).toBe("http://example.com");
    expect(formatUnfocusedBrowserAddress("file:///Volumes/D/AI%E6%B5%8B%E8%AF%95/page.html")).toBe("/Volumes/D/AI测试/page.html");
    expect(formatUnfocusedBrowserAddress("not a valid url")).toBe("not a valid url");

    const localUrl = "http://127.0.0.1:64890/visual/page?owner=address-audit#anchor";
    preferencesMock.current = { showFullUrl: false, localUrlOpenTarget: "in-app-browser", urlOpenTarget: "in-app-browser", annotationScreenshotsMode: "always" };
    runtimeMocks.list.mockResolvedValueOnce([page("local-addr", "Local visual", localUrl, true)]);
    const view = render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Local visual" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    expect(address.value).toBe("127.0.0.1:64890/visual/page?owner=address-audit#anchor");
    fireEvent.focus(address);
    expect(address.value).toBe(localUrl);
    fireEvent.blur(address);
    expect(address.value).toBe("127.0.0.1:64890/visual/page?owner=address-audit#anchor");

    preferencesMock.current = { showFullUrl: true, localUrlOpenTarget: "in-app-browser", urlOpenTarget: "in-app-browser", annotationScreenshotsMode: "always" };
    view.rerender(<BrowserPanel />);
    expect(address.value).toBe(localUrl);

    preferencesMock.current = { showFullUrl: false, localUrlOpenTarget: "in-app-browser", urlOpenTarget: "in-app-browser", annotationScreenshotsMode: "always" };
    view.rerender(<BrowserPanel />);
    expect(address.value).toBe("127.0.0.1:64890/visual/page?owner=address-audit#anchor");
  });

  it.each([true, false])("keeps same-URL middle links independent without changing the selected tab, address or focus when visible=%s", async visible => {
    runtimeMocks.list.mockReset().mockResolvedValue([page("middle-source", "Middle source", "https://same.example/", true)]);
    runtimeMocks.navigate.mockReset().mockImplementation(async (owner, id, url) => ({ ...page(id, "Native page", url), conversationId: owner }));
    useAppStore.setState({ rightPanelOpen: visible, rightStackTab: visible ? "browser" : "tasks", rightStackTabLocked: true, draft: "Preserve authored chat" });
    const view = render(<PanelVisibilityContext.Provider value={visible}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await screen.findByRole("tab", { name: "Middle source" });
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.activeId).toBe("middle-source"));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "https://unsent.example/keep-this-address" } });
    const loading = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReturnValueOnce(loading.promise);
    runtimeMocks.activate.mockClear(); runtimeMocks.setBounds.mockClear();
    let target!: EmbeddedBrowserState;
    const unsubscribe = subscribeBrowserRequests(request => { if (request.kind === "background") target = { ...request.target }; });
    act(() => { expect(openWebInBrowser("https://same.example/", { conversationId: "conv-browser", disposition: "new-background-tab" })).toBe(true); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledExactlyOnceWith("conv-browser", target.id, "https://same.example/"));
    act(() => emitNative({ ...page(target.id, "Early middle title", "https://same.example/"), type: "loading", loading: true }));
    await screen.findByRole("tab", { name: "Early middle title" });
    expect(target.id).not.toBe("middle-source");
    expect(screen.getByRole("tab", { name: "Middle source" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Early middle title" }).getAttribute("aria-selected")).toBe("false");
    expect(address.value).toBe("https://unsent.example/keep-this-address");
    expect(document.activeElement).toBe(address);
    await act(async () => { loading.resolve(page(target.id, "Loaded middle title", "https://same.example/")); });
    await screen.findByRole("tab", { name: "Loaded middle title" });
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "Middle source" }).getAttribute("aria-selected")).toBe("true");
    expect(readBrowserWorkbench("conv-browser")).toMatchObject({ activeId: "middle-source", tabs: [
      { id: "middle-source", draftUrl: "https://unsent.example/keep-this-address" }, { id: target.id },
    ] });
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: visible, rightStackTab: visible ? "browser" : "tasks", rightStackTabLocked: true, draft: "Preserve authored chat" });
    expect(document.activeElement).toBe(address);
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds.mock.calls.some(([bounds]) => bounds.id === target.id)).toBe(false);
    act(() => emitNative({ ...page(target.id, "Loaded middle title", "https://same.example/"), type: "closed" }));
    expect(screen.queryByRole("tab", { name: "Loaded middle title" })).toBeNull();
    expect(isBackgroundBrowserPage(target)).toBe(false);
    expect(address.value).toBe("https://unsent.example/keep-this-address");
    unsubscribe(); view.unmount();
  });

  it("preserves a dirty blank for middle-click and creates another same-URL foreground tab for Shift-middle", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    runtimeMocks.navigate.mockReset().mockImplementation(async (owner, id, url) => ({ ...page(id, "Loaded link", url), conversationId: owner }));
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser" });
    render(<BrowserPanel />);
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.tabs).toHaveLength(1));
    const originalId = readBrowserWorkbench("conv-browser")!.activeId;
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "unfinished original address" } });
    let backgroundId = "", foregroundId = "";
    const unsubscribe = subscribeBrowserRequests(request => {
      if (request.kind === "background") backgroundId = request.target.id;
      if (request.kind === "open" && request.targetId) foregroundId = request.targetId;
    });
    act(() => { openWebInBrowser("https://same.example/", { disposition: "new-background-tab" }); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.tabs).toHaveLength(2));
    expect(readBrowserWorkbench("conv-browser")).toMatchObject({ activeId: originalId, tabs: [
      { id: originalId, url: "", draftUrl: "unfinished original address" }, { id: backgroundId, url: "https://same.example/" },
    ] });
    expect(address.value).toBe("unfinished original address");
    expect(document.activeElement).toBe(address);
    act(() => { openWebInBrowser("https://same.example/", { disposition: "new-tab" }); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(foregroundId));
    expect(new Set([originalId, backgroundId, foregroundId]).size).toBe(3);
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(readBrowserWorkbench("conv-browser")?.tabs[0]).toMatchObject({ id: originalId, url: "", draftUrl: "unfinished original address" });
    expect(runtimeMocks.navigate).toHaveBeenLastCalledWith("conv-browser", foregroundId, "https://same.example/");
    act(() => { openWebInBrowser("https://same.example/"); });
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(backgroundId));
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("adopts a background page opened before a hidden panel mounts without a second navigation or stale pending title", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    const loading = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReset().mockReturnValueOnce(loading.promise);
    let target!: EmbeddedBrowserState;
    const unsubscribe = subscribeBrowserRequests(request => { if (request.kind === "background") target = { ...request.target }; });
    openWebInBrowser("https://before-mount.example/", { conversationId: "conv-browser", disposition: "new-background-tab" });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1));
    expect(readBrowserWorkbench("conv-browser")?.activeId).toBe("");
    projectBrowserRequestEvent({ ...page(target.id, "Early native title", "https://before-mount.example/"), type: "loading", loading: true });
    runtimeMocks.list.mockResolvedValueOnce([{ ...page(target.id, "Early native title", "https://before-mount.example/"), loading: true }]);
    render(<PanelVisibilityContext.Provider value={false}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await screen.findByRole("tab", { name: "Early native title" });
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.tabs).toHaveLength(2));
    const saved = readBrowserWorkbench("conv-browser")!;
    expect(saved.activeId).not.toBe(target.id);
    expect(saved.tabs.find(tab => tab.id === saved.activeId)).toMatchObject({ url: "", draftUrl: "" });
    expect(screen.getByRole("tab", { name: "Early native title" }).getAttribute("aria-selected")).toBe("false");
    runtimeMocks.activate.mockClear(); runtimeMocks.setBounds.mockClear();
    await act(async () => { loading.resolve(page(target.id, "Ready native title", "https://before-mount.example/")); });
    await screen.findByRole("tab", { name: "Ready native title" });
    expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(saved.activeId);
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds.mock.calls.some(([bounds]) => bounds.id === target.id)).toBe(false);
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightStackTab: "tasks" });
    unsubscribe();
  });

  it("keeps a real blank and early background native state when a stale native listing finishes later", async () => {
    const listing = pending<ReturnType<typeof page>[]>();
    const loading = pending<EmbeddedBrowserState>();
    runtimeMocks.list.mockReset().mockReturnValueOnce(listing.promise);
    runtimeMocks.navigate.mockReset().mockReturnValueOnce(loading.promise);
    render(<><PanelVisibilityContext.Provider value={false}><BrowserPanel /></PanelVisibilityContext.Provider><input aria-label="Hydration chat focus" /></>);
    await waitFor(() => expect(runtimeMocks.list).toHaveBeenCalledWith("conv-browser"));
    const focus = screen.getByRole("textbox", { name: "Hydration chat focus" });
    act(() => focus.focus());
    let target!: EmbeddedBrowserState;
    const unsubscribe = subscribeBrowserRequests(request => { if (request.kind === "background") target = { ...request.target }; });
    act(() => { openWebInBrowser("https://hydration.example/", { disposition: "new-background-tab" }); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1));
    act(() => emitNative({ ...page(target.id, "Fresh background event", "https://hydration.example/"), type: "loading", loading: true }));
    await act(async () => { listing.resolve([page(target.id, "Stale list title", "https://hydration.example/")]); });
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.tabs).toHaveLength(2));
    expect(screen.getByRole("tab", { name: "Fresh background event" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.queryByRole("tab", { name: "Stale list title" })).toBeNull();
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    expect(address.value).toBe("");
    expect(document.activeElement).toBe(focus);
    const saved = readBrowserWorkbench("conv-browser")!;
    expect(saved.tabs.find(tab => tab.id === saved.activeId)).toMatchObject({ url: "", draftUrl: "" });
    runtimeMocks.activate.mockClear(); runtimeMocks.setBounds.mockClear();
    await act(async () => { loading.resolve(page(target.id, "Fresh loaded event", "https://hydration.example/")); });
    await screen.findByRole("tab", { name: "Fresh loaded event" });
    expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(saved.activeId);
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds.mock.calls.some(([bounds]) => bounds.id === target.id)).toBe(false);
    unsubscribe();
  });

  it("finishes an authorized background open only in its original workbench after the selected conversation changes", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([]);
    const loading = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReset().mockReturnValueOnce(loading.promise);
    render(<PanelVisibilityContext.Provider value={false}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.tabs).toHaveLength(1));
    let target!: EmbeddedBrowserState;
    const unsubscribe = subscribeBrowserRequests(request => { if (request.kind === "background") target = { ...request.target }; });
    act(() => { openWebInBrowser("https://old-owner.example/", { conversationId: "conv-browser", disposition: "new-background-tab" }); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1));
    writeBrowserWorkbench("next-owner", { activeId: "next-blank", tabs: [
      { id: "next-blank", title: "Next blank", url: "", draftUrl: "next owner's unsent address" },
    ] });
    act(() => useAppStore.setState({ conversationId: "next-owner", draft: "Next owner's authored message", rightPanelOpen: false, rightStackTab: "tasks" }));
    await screen.findByRole("tab", { name: "Next blank" });
    await waitFor(() => expect(runtimeMocks.list).toHaveBeenCalledWith("next-owner"));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    act(() => address.focus());
    const before = readBrowserWorkbench("next-owner");
    runtimeMocks.activate.mockClear(); runtimeMocks.setBounds.mockClear();
    await act(async () => { loading.resolve(page(target.id, "Old owner completed", "https://old-owner.example/")); });
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.tabs.find(tab => tab.id === target.id)?.title).toBe("Old owner completed"));
    expect(readBrowserWorkbench("next-owner")).toEqual(before);
    expect(screen.queryByRole("tab", { name: "Old owner completed" })).toBeNull();
    expect(address.value).toBe("next owner's unsent address");
    expect(document.activeElement).toBe(address);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "next-owner", draft: "Next owner's authored message", rightPanelOpen: false, rightStackTab: "tasks" });
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds.mock.calls.some(([bounds]) => bounds.id === target.id)).toBe(false);
    unsubscribe();
  });

  it.each([false, true])("cancels a pending background navigation before any loading event, native close event first=%s", async eventFirst => {
    runtimeMocks.list.mockReset().mockResolvedValue([page("pending-close-source", "Pending close source", "https://source.example/", true)]);
    const loading = pending<EmbeddedBrowserState>();
    const closing = pending<boolean>();
    runtimeMocks.navigate.mockReset().mockReturnValueOnce(loading.promise);
    runtimeMocks.close.mockReset().mockReturnValueOnce(closing.promise);
    const ref = createRef<BrowserPanelHandle>();
    const onTabClosed = vi.fn();
    useAppStore.setState({ draft: "Preserve chat during pending close" });
    render(<PanelVisibilityContext.Provider value={false}><BrowserPanel ref={ref} onTabClosed={onTabClosed} /></PanelVisibilityContext.Provider>);
    await screen.findByRole("tab", { name: "Pending close source" });
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.activeId).toBe("pending-close-source"));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "https://source.example/unfinished-address" } });
    let target!: EmbeddedBrowserState;
    const unsubscribe = subscribeBrowserRequests(request => { if (request.kind === "background") target = { ...request.target }; });
    act(() => { openWebInBrowser("https://dns-pending.example/", { disposition: "new-background-tab" }); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledExactlyOnceWith("conv-browser", target.id, "https://dns-pending.example/"));
    expect(isBackgroundBrowserPage(target)).toBe(true);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    runtimeMocks.activate.mockClear(); runtimeMocks.setBounds.mockClear();

    let result!: Promise<boolean>;
    act(() => { result = ref.current!.close(target.id); });
    // Native DNS/private-network confirmation can be pending before a page
    // exists and before its first loading event. Close must cancel that request.
    expect(runtimeMocks.close).toHaveBeenCalledExactlyOnceWith("conv-browser", target.id);
    if (eventFirst) act(() => emitNative({ ...target, type: "closed" }));
    await act(async () => { closing.resolve(true); expect(await result).toBe(true); });
    expect(isBackgroundBrowserPage(target)).toBe(false);
    await act(async () => { loading.resolve(page(target.id, "Late cancelled background response", "https://dns-pending.example/")); });

    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.queryByRole("tab", { name: "Late cancelled background response" })).toBeNull();
    expect(onTabClosed).toHaveBeenCalledExactlyOnceWith(target.id, false);
    expect(readBrowserWorkbench("conv-browser")).toMatchObject({ activeId: "pending-close-source", tabs: [
      { id: "pending-close-source", draftUrl: "https://source.example/unfinished-address" },
    ] });
    expect(document.activeElement).toBe(address);
    expect(address.value).toBe("https://source.example/unfinished-address");
    expect(useAppStore.getState()).toMatchObject({ draft: "Preserve chat during pending close", rightPanelOpen: false, rightStackTab: "tasks" });
    expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds.mock.calls.some(([bounds]) => bounds.id === target.id)).toBe(false);
    const replay: unknown[] = [];
    const stopReplay = subscribeBrowserRequests(request => replay.push(request));
    expect(replay).toEqual([]);
    stopReplay(); unsubscribe();
  });

  it("retains a pending background page and its owner when native close is rejected before loading", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([page("rejected-close-source", "Rejected close source", "https://source.example/", true)]);
    const loading = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReset().mockReturnValueOnce(loading.promise);
    runtimeMocks.close.mockReset().mockResolvedValueOnce(false);
    const ref = createRef<BrowserPanelHandle>();
    const onTabClosed = vi.fn();
    render(<PanelVisibilityContext.Provider value={false}><BrowserPanel ref={ref} onTabClosed={onTabClosed} /></PanelVisibilityContext.Provider>);
    await screen.findByRole("tab", { name: "Rejected close source" });
    let target!: EmbeddedBrowserState;
    const unsubscribe = subscribeBrowserRequests(request => { if (request.kind === "background") target = { ...request.target }; });
    act(() => { openWebInBrowser("https://pending-kept.example/", { disposition: "new-background-tab" }); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1));
    await act(async () => { expect(await ref.current!.close(target.id)).toBe(false); });
    expect(runtimeMocks.close).toHaveBeenCalledExactlyOnceWith("conv-browser", target.id);
    expect(isBackgroundBrowserPage(target)).toBe(true);
    expect(onTabClosed).not.toHaveBeenCalled();
    await act(async () => { loading.resolve(page(target.id, "Pending page kept by native", "https://pending-kept.example/")); });
    expect(screen.getByRole("tab", { name: "Pending page kept by native" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("tab", { name: "Rejected close source" }).getAttribute("aria-selected")).toBe("true");
    expect(readBrowserWorkbench("conv-browser")?.tabs).toHaveLength(2);
    unsubscribe();
  });

  it("removes only the failed background page while retaining its source tab, unsent address and focus", async () => {
    runtimeMocks.list.mockReset().mockResolvedValue([page("failure-source", "Failure source", "https://source.example/", true)]);
    const loading = pending<EmbeddedBrowserState>();
    runtimeMocks.navigate.mockReset().mockReturnValueOnce(loading.promise);
    runtimeMocks.close.mockReset().mockResolvedValue(true);
    useAppStore.setState({ draft: "Keep failure source draft" });
    render(<PanelVisibilityContext.Provider value={false}><BrowserPanel /></PanelVisibilityContext.Provider>);
    await screen.findByRole("tab", { name: "Failure source" });
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.activeId).toBe("failure-source"));
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "https://failure-source.example/unsent" } });
    let target!: EmbeddedBrowserState;
    const unsubscribe = subscribeBrowserRequests(request => { if (request.kind === "background") target = { ...request.target }; });
    act(() => { openWebInBrowser("https://failing.example/", { disposition: "new-background-tab" }); });
    await waitFor(() => expect(runtimeMocks.navigate).toHaveBeenCalledTimes(1));
    act(() => emitNative({ ...page(target.id, "Failed background page", "https://failing.example/"), type: "loading", loading: true }));
    await screen.findByRole("tab", { name: "Failed background page" });
    runtimeMocks.activate.mockClear(); runtimeMocks.setBounds.mockClear();
    await act(async () => { loading.reject(new Error("Rejected background navigation")); });
    await waitFor(() => expect(runtimeMocks.close).toHaveBeenCalledExactlyOnceWith("conv-browser", target.id));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Failed background page" })).toBeNull());
    expect(isBackgroundBrowserPage(target)).toBe(false);
    expect(readBrowserWorkbench("conv-browser")).toMatchObject({ activeId: "failure-source", tabs: [
      { id: "failure-source", draftUrl: "https://failure-source.example/unsent" },
    ] });
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(address.value).toBe("https://failure-source.example/unsent");
    expect(document.activeElement).toBe(address);
    expect(useAppStore.getState()).toMatchObject({ draft: "Keep failure source draft", rightPanelOpen: false, rightStackTab: "tasks" });
    expect(runtimeMocks.activate).not.toHaveBeenCalled();
    expect(runtimeMocks.setBounds.mock.calls.some(([bounds]) => bounds.id === target.id)).toBe(false);
    const replay: unknown[] = [];
    const stopReplay = subscribeBrowserRequests(request => replay.push(request));
    expect(replay).toEqual([]);
    stopReplay(); unsubscribe();
  });

  it("D-BROWSER-MODIFIER-TAB-ID-REJECTED: enforces real desktop assertViewId on foreground/background tabs and keeps failed tabs recoverable and closable", async () => {
    const managerPath = decodeURIComponent(
      new URL("../../../desktop/embedded-browser-manager.js", import.meta.url).pathname.replace(/^\/@fs/, ""),
    );
    const desktopRequire = createRequire(managerPath);
    const nodeModule = desktopRequire("node:module") as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
    const nodeFs = desktopRequire("node:fs") as typeof import("node:fs");
    const nodeOs = desktopRequire("node:os") as typeof import("node:os");
    const origLoad = nodeModule._load;
    nodeModule._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === "electron") {
        return {
          BrowserWindow: class {},
          WebContentsView: class {},
          app: { getPath: () => nodeOs.tmpdir(), getLocale: () => "zh-CN" },
          clipboard: {},
          dialog: {},
          ipcMain: {},
          session: {},
          shell: {},
          Menu: {},
        };
      }
      if (request === "write-file-atomic") {
        try {
          return origLoad.call(this, request, parent, isMain);
        } catch {
          return { sync: (filePath: string, data: string) => nodeFs.writeFileSync(filePath, data) };
        }
      }
      return origLoad.call(this, request, parent, isMain);
    };
    let desktopManager!: {
      assertViewId: (value: unknown) => string;
      ID_PATTERN: RegExp;
    };
    try {
      desktopManager = desktopRequire(managerPath) as {
        assertViewId: (value: unknown) => string;
        ID_PATTERN: RegExp;
      };
    } finally {
      nodeModule._load = origLoad;
    }

    const nativeTargets = new Map<string, EmbeddedBrowserState>();
    let failNextNavigate = false;
    runtimeMocks.list.mockReset().mockImplementation(async () => Array.from(nativeTargets.values()));
    runtimeMocks.navigate.mockReset().mockImplementation(async (owner: string, id: string, url: string) => {
      desktopManager.assertViewId(id);
      if (failNextNavigate) {
        failNextNavigate = false;
        throw new Error("Simulated desktop navigation failure");
      }
      const next = { ...page(id, `Title ${url}`, url), conversationId: owner };
      nativeTargets.set(id, next);
      return next;
    });
    runtimeMocks.close.mockReset().mockImplementation(async (_owner: string, id: string) => {
      desktopManager.assertViewId(id);
      return nativeTargets.delete(id);
    });

    const ref = createRef<BrowserPanelHandle>();
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "tasks", draft: "KEEP_BROWSER_CHAT_DRAFT" });
    render(<BrowserPanel ref={ref} />);
    await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.tabs).toHaveLength(1));
    const blankId = readBrowserWorkbench("conv-browser")!.activeId;
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" }) as HTMLInputElement;
    act(() => address.focus());
    fireEvent.change(address, { target: { value: "UNSENT_EXISTING_ADDRESS" } });

    // 1) Ordinary open A creates a working native page while keeping dirty blank tab -> navigate replaces dirty? Wait: blank is reusableBlank when !url!
    // Open A first, then enter unsent address on A.
    const openedForegroundIds: string[] = [];
    const openedBackgroundIds: string[] = [];
    const unsubscribe = subscribeBrowserRequests(request => {
      if (request.kind === "background" && request.phase === "pending") openedBackgroundIds.push(request.target.id);
      if (request.kind === "open" && request.targetId) openedForegroundIds.push(request.targetId);
    });
    try {
      act(() => { openWebInBrowser("https://owned.example/page-a"); });
      await waitFor(() => expect(nativeTargets.has(blankId)).toBe(true));
      await waitFor(() => expect(screen.getByRole("tab", { name: "Title https://owned.example/page-a" })).toBeTruthy());
      expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(blankId);

      // Preserve unsent address draft on active tab A.
      fireEvent.change(address, { target: { value: "UNSENT_EXISTING_ADDRESS" } });

      // 2) Background open B uses desktop-valid manual_<uuid>, loads B in background, preserves A active + address draft + rightStackTab/chat draft.
      useAppStore.getState().setRightStackTab("tasks");
      act(() => { expect(openWebInBrowser("https://owned.example/page-b", { disposition: "new-background-tab" })).toBe(true); });
      await waitFor(() => expect(openedBackgroundIds).toHaveLength(1));
      const bgId = openedBackgroundIds[0];
      expect(desktopManager.ID_PATTERN.test(bgId)).toBe(true);
      await waitFor(() => expect(nativeTargets.has(bgId)).toBe(true));
      expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(blankId);
      expect(address.value).toBe("UNSENT_EXISTING_ADDRESS");
      expect(useAppStore.getState()).toMatchObject({ rightStackTab: "tasks", draft: "KEEP_BROWSER_CHAT_DRAFT" });

      // 3) Shift foreground new-tab B creates a second desktop-valid manual_<uuid> tab and activates it.
      act(() => { expect(openWebInBrowser("https://owned.example/page-b", { disposition: "new-tab" })).toBe(true); });
      await waitFor(() => expect(openedForegroundIds).toHaveLength(1));
      const fgId = openedForegroundIds[0];
      expect(desktopManager.ID_PATTERN.test(fgId)).toBe(true);
      expect(fgId).not.toBe(bgId);
      await waitFor(() => expect(nativeTargets.has(fgId)).toBe(true));
      await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(fgId));
      expect(useAppStore.getState()).toMatchObject({ rightStackTab: "browser", draft: "KEEP_BROWSER_CHAT_DRAFT" });

      // 4) Ordinary click on B reuses a healthy native page instead of spawning another tab.
      const countBeforeReuse = nativeTargets.size;
      act(() => { openWebInBrowser("https://owned.example/page-b"); });
      expect(nativeTargets.size).toBe(countBeforeReuse);
      expect(screen.getAllByRole("tab")).toHaveLength(3);

      // 5) Failed new-tab C must NOT be reused on subsequent ordinary click C and MUST be cleanly closable.
      failNextNavigate = true;
      act(() => { expect(openWebInBrowser("https://owned.example/page-c", { disposition: "new-tab" })).toBe(true); });
      await waitFor(() => expect(openedForegroundIds).toHaveLength(2));
      const failedId = openedForegroundIds[1];
      await waitFor(() => expect(screen.getByText("Simulated desktop navigation failure")).toBeTruthy());
      expect(nativeTargets.has(failedId)).toBe(false);

      // Ordinary click on page-c creates a fresh working tab rather than selecting the failed tab.
      act(() => { expect(openWebInBrowser("https://owned.example/page-c")).toBe(true); });
      await waitFor(() => expect(Array.from(nativeTargets.values()).some(item => item.url === "https://owned.example/page-c")).toBe(true));
      const workingC = Array.from(nativeTargets.values()).find(item => item.url === "https://owned.example/page-c")!;
      expect(workingC.id).not.toBe(failedId);
      await waitFor(() => expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(workingC.id));

      // Closing the failed tab removes it cleanly without desktop close rejection.
      await act(async () => { expect(await ref.current!.close(failedId)).toBe(true); });
      expect(readBrowserWorkbench("conv-browser")?.tabs.some(tab => tab.id === failedId)).toBe(false);
      expect(readBrowserWorkbench("conv-browser")?.activeId).toBe(workingC.id);
      expect(useAppStore.getState().draft).toBe("KEEP_BROWSER_CHAT_DRAFT");
    } finally {
      unsubscribe();
    }
  });

  it("keeps an unpainted page behind the dialog and captures again on the next opening", async () => {
    const toast = vi.spyOn(toastModule, "pushToast");
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 88, 398, 652));
    const active = page("index", "Index", "https://example.com/index", true);
    runtimeMocks.list.mockResolvedValueOnce([active]);
    runtimeMocks.capture.mockRejectedValueOnce(new Error("UnknownVizError"));
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: active.title });

    const request = { id: active.id, conversationId: active.conversationId, expectedUrl: active.url, purpose: "occlusion" };
    const dialog = <div role="dialog" aria-modal="true">Close pinned tab?</div>;
    const first = render(dialog);
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledExactlyOnceWith(request));
    fireEvent(window, new Event("resize"));
    expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: active.id, width: 0, height: 0 }));
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(toast).not.toHaveBeenCalled();
    first.unmount();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ id: active.id, width: 398, height: 652 })));
    expect(runtimeMocks.capture).toHaveBeenCalledOnce();

    const second = render(dialog);
    await loadOccludedSnapshot();
    expect(runtimeMocks.capture).toHaveBeenCalledTimes(2);
    expect(runtimeMocks.capture).toHaveBeenLastCalledWith(request);
    expect(runtimeMocks.navigate).not.toHaveBeenCalled();
    second.unmount();
  });

  it("suppresses transient occlusion capture errors during navigation, avoids annotation toasts, and safely recaptures once settled", async () => {
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    useAppStore.setState({ conversationId: "conv-browser", draft: "KEEP_OCCLUSION_MAIN_DRAFT", rightPanelOpen: true, rightStackTab: "browser" });
    runtimeMocks.list.mockResolvedValueOnce([
      { ...page("preview-loading", "Loading preview", "http://127.0.0.1:4173/", true), loading: true },
    ]);
    runtimeMocks.capture
      .mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:embeddedBrowser:capture': Error: 浏览器页面正在切换，已放弃过期的遮挡快照。"))
      .mockResolvedValueOnce({ mimeType: "image/png", data: "settled-snapshot", width: 300, height: 600, url: "http://127.0.0.1:4173/" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Loading preview" });

    const menuOverlay = render(<div role="dialog" aria-modal="true">预览服务菜单</div>);
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(1));
    expect(runtimeMocks.capture).toHaveBeenNthCalledWith(1, {
      id: "preview-loading",
      conversationId: "conv-browser",
      expectedUrl: "http://127.0.0.1:4173/",
      purpose: "occlusion",
    });
    expect(toastSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/批注|Error invoking remote method|minicode:embeddedBrowser:capture/);
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();

    // Once navigation finishes (loading: false), BrowserPanel safely recaptures the settled page.
    act(() => {
      emitNative({
        ...page("preview-loading", "Ready preview", "http://127.0.0.1:4173/", true),
        loading: false,
      });
    });

    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(2));
    const snapshot = await waitFor(() => {
      const img = document.querySelector<HTMLImageElement>(".mc-browser-occluded-snapshot");
      expect(img).not.toBeNull();
      return img!;
    });
    expect(snapshot.getAttribute("src")).toContain("settled-snapshot");
    expect(toastSpy).not.toHaveBeenCalled();

    menuOverlay.unmount();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      id: "preview-loading",
      width: 300,
      height: 600,
    })));
    expect(useAppStore.getState().conversationId).toBe("conv-browser");
    expect(useAppStore.getState().draft).toBe("KEEP_OCCLUSION_MAIN_DRAFT");
    toastSpy.mockRestore();
  });

  it("clears a displayed occlusion frame on same-URL reload even if the next frame fails", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 88, 398, 652));
    const active = { ...page("same-url", "Preview", "https://example.com/preview", true), navigationGeneration: 1 };
    runtimeMocks.list.mockResolvedValueOnce([active]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: active.title });
    const dialog = render(<div role="dialog" aria-modal="true">Menu</div>);
    await loadOccludedSnapshot();
    const visibleFrame = () => document.querySelector(".mc-browser-occluded-snapshot");
    act(() => emitNative({ ...active, title: "New title" }));
    expect(visibleFrame()).not.toBeNull();
    expect(runtimeMocks.capture).toHaveBeenCalledOnce();
    const next = pending<Awaited<ReturnType<typeof runtimeMocks.capture>>>();
    runtimeMocks.capture.mockImplementationOnce(() => next.promise);
    act(() => emitNative({ ...active, navigationGeneration: 2 }));
    expect(visibleFrame()).toBeNull();
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(2));
    await act(async () => next.reject(new Error("UnknownVizError")));
    expect(visibleFrame()).toBeNull();
    dialog.unmount();
  });

  it("never asks a detached guest for another frame while the same menu covers its reload", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(16, 88, 398, 652));
    const active = { ...page("detached-reload", "Preview", "https://example.com/", true), navigationGeneration: 1 };
    runtimeMocks.list.mockResolvedValueOnce([active]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: active.title });
    const dialog = render(<div role="dialog" aria-modal="true">Menu</div>);
    await loadOccludedSnapshot();
    for (const loading of [true, false]) {
      act(() => emitNative({ ...active, navigationGeneration: 2, sessionState: "live-detached", loading }));
      fireEvent(window, new Event("resize"));
      expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
      expect(runtimeMocks.capture).toHaveBeenCalledOnce();
    }
    dialog.unmount();
    await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 398, height: 652 })));
    const reopened = render(<div role="dialog" aria-modal="true">Menu</div>);
    await loadOccludedSnapshot();
    expect(runtimeMocks.capture).toHaveBeenCalledTimes(2);
    reopened.unmount();
  });

  it("discards late occlusion snapshots after the tab navigates or ownership changes", async () => {
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 150, 300, 600));
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: true, rightStackTab: "browser" });
    runtimeMocks.list.mockResolvedValue([
      page("race-tab", "Page A", "https://page-a.example/", true),
    ]);
    const pageACapture = pending<Awaited<ReturnType<typeof runtimeMocks.capture>>>();
    const pageBCapture = pending<Awaited<ReturnType<typeof runtimeMocks.capture>>>();
    const otherOwnerCapture = pending<Awaited<ReturnType<typeof runtimeMocks.capture>>>();
    const defaultCaptureImpl = runtimeMocks.capture.getMockImplementation();
    runtimeMocks.capture.mockImplementation(({ expectedUrl }: { expectedUrl: string }) => {
      if (expectedUrl === "https://page-a.example/") return pageACapture.promise;
      if (expectedUrl === "https://page-b.example/") return pageBCapture.promise;
      return otherOwnerCapture.promise;
    });
    try {
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Page A" });
    const menuOverlay = render(<div role="dialog" aria-modal="true">菜单遮挡</div>);
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(1));

    // Tab navigates from Page A to Page B while Page A's capture is still in flight.
    act(() => {
      emitNative(page("race-tab", "Page B", "https://page-b.example/", true));
    });
    await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(2));

    // Late Page A snapshot resolves: it must NOT paint onto Page B.
    await act(async () => {
      pageACapture.resolve({ mimeType: "image/png", data: "stale-page-a", width: 300, height: 600, url: "https://page-a.example/" });
    });
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();

    // Switch conversation owner while Page B's capture is also in flight; late resolve must also be discarded.
    runtimeMocks.list.mockResolvedValueOnce([
      { ...page("other-tab", "Other Page", "https://other.example/", true), conversationId: "conv-other" },
    ]);
    act(() => {
      useAppStore.setState({ conversationId: "conv-other" });
    });
    await act(async () => {
      pageBCapture.resolve({ mimeType: "image/png", data: "stale-page-b", width: 300, height: 600, url: "https://page-b.example/" });
    });
    expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
    expect(toastSpy).not.toHaveBeenCalled();

    menuOverlay.unmount();
    } finally {
      if (defaultCaptureImpl) runtimeMocks.capture.mockImplementation(defaultCaptureImpl);
      toastSpy.mockRestore();
    }
  });

  it("sends all manual feedback targets once and keeps them editable after a failed send", async () => {
    useAppStore.setState({ isConnected: true, draft: "Do not send the composer" });
    runtimeMocks.list.mockResolvedValueOnce([page("feedback", "Manual feedback", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Manual feedback" });
    const editor = within(await selectAnnotation());
    runtimeMocks.inspect.mockResolvedValueOnce({ ok: true, value: {
      selector: "", text: "Selected area", rect: { x: 4, y: 6, width: 88, height: 45 }, viewport: { width: 800, height: 600 },
    } });
    fireEvent.click(editor.getByRole("button", { name: "框选区域" }));
    await editor.findByText("已选择 88 × 45 px");
    const note = editor.getByRole<HTMLTextAreaElement>("textbox", { name: "批注内容" });
    fireEvent.change(note, { target: { value: "Align both" } });
    feedbackMocks.send.mockRejectedValueOnce(new Error("transport closed"));
    fireEvent.click(editor.getByRole("button", { name: "发送页面反馈" }));
    await editor.findByText("消息发送失败，请重试。");
    expect(note.value).toBe("Align both");
    expect(useAppStore.getState().browserAnnotations).toHaveLength(0);
    const [sent] = feedbackMocks.send.mock.calls[0];
    expect(sent).toMatchObject({ displayContent: "Align both", conversationId: "conv-browser",
      contextRefs: [{ selector: "#target", targetId: "feedback" }, { browserSelections: [{ kind: "region" }] }] });
    expect(sent.backendContent).toContain("Target selector: #target\nSelected area 1:\nPage URL: https://example.com/");
    expect(sent.backendContent).toContain("Area rectangle: x=4, y=6, width=88, height=45");
    expect(String(sent.backendContent).split("Align both")).toHaveLength(2);
    fireEvent.click(editor.getByRole("button", { name: "发送页面反馈" }));
    await waitFor(() => expect(note.value).toBe(""));
    expect(feedbackMocks.send).toHaveBeenCalledTimes(2);
    expect(feedbackMocks.send.mock.calls[1][0].backendContent).toBe(sent.backendContent);
    expect(useAppStore.getState().browserAnnotations).toHaveLength(2);
    expect(useAppStore.getState().draft).toBe("Do not send the composer");
  });

  it("blocks explicit annotation submission on real page changes and strips raw IPC method prefixes", async () => {
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    useAppStore.setState({ isConnected: true, conversationId: "conv-browser" });
    const { captureBrowserAnnotationAttachments } = await import("./browser-annotation-capture");
    vi.mocked(captureBrowserAnnotationAttachments).mockRejectedValueOnce(
      new Error("Error invoking remote method 'minicode:embeddedBrowser:capture': Error: 浏览器页面已经变化，请重新选择批注位置。"),
    );
    runtimeMocks.list.mockResolvedValueOnce([page("annotate-guard", "Annotate Guard", "https://example.com/", true)]);

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Annotate Guard" });
    await selectAnnotation();
    const noteBox = screen.getByRole("textbox", { name: "批注内容" }) as HTMLTextAreaElement;
    fireEvent.change(noteBox, { target: { value: "Keep my annotation text" } });
    fireEvent.click(screen.getByRole("button", { name: "发送页面反馈" }));

    const status = await screen.findByRole("status");
    expect(status.textContent).toBe("浏览器页面已经变化，请重新选择批注位置。");
    expect(status.textContent).not.toMatch(/Error invoking remote method|minicode:embeddedBrowser:capture/);
    expect(feedbackMocks.send).not.toHaveBeenCalled();
    expect(noteBox.value).toBe("Keep my annotation text");
    expect(toastSpy).not.toHaveBeenCalled();
    toastSpy.mockRestore();
  });

  it("FE-BROWSER-OCCLUSION-CAPTURE-WAITS-UNTIL-CLOSE: renders the real manager occlusion snapshot while menu remains open and guards stale navigation/owner results", async () => {
    const managerPath = decodeURIComponent(
      new URL("../../../desktop/embedded-browser-manager.js", import.meta.url).pathname.replace(/^\/@fs/, ""),
    );
    const desktopRequire = createRequire(managerPath);
    const nodeFs = desktopRequire("node:fs") as typeof import("node:fs");
    const nodePath = desktopRequire("node:path") as typeof import("node:path");
    const nodeOs = desktopRequire("node:os") as typeof import("node:os");
    const nodeVm = desktopRequire("node:vm") as typeof import("node:vm");
    const { EventEmitter } = desktopRequire("node:events") as typeof import("node:events");

    const mockSession = {
      webRequest: { onBeforeRequest() {}, onHeadersReceived() {} },
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {},
      setDevicePermissionHandler() {},
      on() {},
    };
    let capturedView: {
      bounds: { x: number; y: number; width: number; height: number };
      visible: boolean;
      webContents: InstanceType<typeof EventEmitter> & { url: string; title: string };
    } | null = null;
    let captureGate: (() => void) | null = null;
    let nextCaptureData = "live-occ-png-1";
    let executeJsCalls = 0;

    class MockWebContentsView {
      bounds = { x: 0, y: 0, width: 0, height: 0 };
      visible = false;
      webContents: InstanceType<typeof EventEmitter> & Record<string, unknown>;
      constructor() {
        capturedView = this as unknown as typeof capturedView;
        this.webContents = Object.assign(new EventEmitter(), {
          id: 91,
          session: mockSession,
          url: "about:blank",
          title: "Stable Page",
          navigationHistory: {},
          destroyed: false,
          bgThrottling: true,
          setWindowOpenHandler() {},
          getURL() { return this.url as string; },
          getTitle() { return this.title as string; },
          isLoading: () => false,
          isDestroyed() { return Boolean(this.destroyed); },
          getBackgroundThrottling() { return Boolean(this.bgThrottling); },
          setBackgroundThrottling(value: boolean) { this.bgThrottling = Boolean(value); },
          close() { this.destroyed = true; },
          async loadURL(url: string) { this.url = url; },
          executeJavaScript() {
            executeJsCalls += 1;
            return Promise.resolve(undefined);
          },
          capturePage() {
            const payloadData = nextCaptureData;
            return new Promise((resolve) => {
              captureGate = () => resolve({
                isEmpty: () => false,
                getSize: () => ({ width: 300, height: 600 }),
                crop: () => ({ isEmpty: () => false, getSize: () => ({ width: 50, height: 50 }), toPNG: () => Buffer.from("crop") }),
                toPNG: () => Buffer.from(payloadData),
              });
            });
          },
        });
      }
      getBounds() { return this.bounds; }
      setBounds(bounds: { x: number; y: number; width: number; height: number }) { this.bounds = { ...bounds }; }
      setVisible(visible: boolean) { this.visible = Boolean(visible); }
    }

    const ownerWindow = {
      isDestroyed: () => false,
      webContents: { send() {}, getZoomFactor: () => 1 },
      getContentBounds: () => ({ width: 1200, height: 900 }),
      contentView: { addChildView() {}, removeChildView() {} },
    };
    const managerBox = { exports: {} as Record<string, (...args: unknown[]) => unknown> };
    const nodeModule = desktopRequire("node:module") as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
    const electronStub = {
      BrowserWindow: class {},
      WebContentsView: MockWebContentsView,
      app: { getPath: () => nodeOs.tmpdir(), getLocale: () => "zh-CN" },
      clipboard: {},
      dialog: {},
      ipcMain: {},
      Menu: {},
      shell: {},
      session: { fromPartition: () => mockSession },
    };
    const origLoad = nodeModule._load;
    nodeModule._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === "electron") return electronStub;
      if (request === "write-file-atomic") {
        try {
          return origLoad.call(this, request, parent, isMain);
        } catch {
          return { sync: (filePath: string, data: string) => nodeFs.writeFileSync(filePath, data) };
        }
      }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      nodeVm.runInNewContext(nodeFs.readFileSync(managerPath, "utf8"), {
        module: managerBox,
        exports: managerBox.exports,
        __dirname: nodePath.dirname(managerPath),
        __filename: managerPath,
        process,
        console,
        URL,
        Buffer,
        AbortController,
        Date,
        setTimeout,
        clearTimeout,
        require(name: string) {
          if (name === "electron") return electronStub;
          return desktopRequire(name);
        },
      }, { filename: managerPath });
    } finally {
      nodeModule._load = origLoad;
    }

    const manager = managerBox.exports as {
      init: (opts: unknown) => void;
      create: (payload: unknown) => Promise<unknown>;
      activate: (id: string, owner: string, win: string) => boolean;
      listTargets: (owner: string, win: string) => Array<Record<string, unknown>>;
      setBounds: (payload: unknown) => boolean;
      capture: (payload: unknown) => Promise<{ data: string; mimeType: "image/png"; width: number; height: number; url: string }>;
      disposeAll: () => void;
    };
    manager.init({
      getWindowByInstanceId: (id: string) => (id === "win-occ" ? ownerWindow : null),
      browserSettingsPath: nodePath.join(nodeOs.tmpdir(), `.nonexistent-fe-occ-${Date.now()}.json`),
    });

    await manager.create({ id: "live-occ-tab", conversation_id: "conv-browser", url: "about:blank", window_instance_id: "win-occ" });
    capturedView!.webContents.url = "https://stable.example/app";
    manager.activate("live-occ-tab", "conv-browser", "win-occ");

    const prevList = runtimeMocks.list.getMockImplementation();
    const prevActivate = runtimeMocks.activate.getMockImplementation();
    const prevSetBounds = runtimeMocks.setBounds.getMockImplementation();
    const prevCapture = runtimeMocks.capture.getMockImplementation();
    const toastSpy = vi.spyOn(toastModule, "pushToast");

    try {
      runtimeMocks.list.mockImplementation(async (owner: string) =>
        manager.listTargets(owner, "win-occ").map((target) => ({
          ...page(String(target.id), String(target.title), String(target.url), Boolean(target.active)),
          conversationId: owner,
        })),
      );
      runtimeMocks.activate.mockImplementation(async (owner: string, id: string) =>
        manager.activate(id, owner, "win-occ"),
      );
      runtimeMocks.setBounds.mockImplementation(async (payload: Record<string, unknown>) =>
        manager.setBounds({ ...payload, conversation_id: payload.conversationId, window_instance_id: "win-occ" }),
      );
      runtimeMocks.capture.mockImplementation(async (payload: Record<string, unknown>) =>
        manager.capture({ ...payload, conversation_id: payload.conversationId, window_instance_id: "win-occ" }),
      );

      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("context-menu-surface")
          ? new DOMRect(740, 90, 240, 300)
          : new DOMRect(700, 150, 300, 600);
      });
      useAppStore.setState({ conversationId: "conv-browser", draft: "KEEP_OCCLUSION_WAIT_DRAFT", rightPanelOpen: true, rightStackTab: "browser" });

      render(<BrowserPanel />);
      await screen.findByRole("tab", { name: "Stable Page" });
      await waitFor(() => expect(capturedView?.visible).toBe(true));
      expect(capturedView?.bounds).toEqual({ x: 700, y: 150, width: 300, height: 600 });

      // 1) Open menu overlapping browser surface: capture starts immediately while setBounds(0, 0) defers hide.
      const menu = render(<ContextMenu position={{ x: 740, y: 90 }} items={[{ label: "文件" }]} onClose={() => {}} />);
      await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(runtimeMocks.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ width: 0, height: 0 })));
      expect(executeJsCalls).toBe(0);
      expect(capturedView?.visible).toBe(true);
      expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();

      // Release capturePage() while the menu is STILL open: snapshot mounts and native view hides immediately.
      await act(async () => {
        captureGate!();
        await Promise.resolve();
      });
      const snapshot = await waitFor(() => {
        const img = document.querySelector<HTMLImageElement>(".mc-browser-occluded-snapshot");
        expect(img).not.toBeNull();
        return img!;
      });
      expect(snapshot.getAttribute("src")).toBe(`data:image/png;base64,${Buffer.from("live-occ-png-1").toString("base64")}`);
      expect(capturedView?.visible).toBe(false);
      expect(capturedView?.bounds).toEqual({ x: 700, y: 150, width: 0, height: 0 });
      fireEvent.load(snapshot);

      // Close menu: native view restores bounds/visibility, snapshot clears, owner and draft remain intact.
      menu.unmount();
      await waitFor(() => expect(capturedView?.visible).toBe(true));
      expect(capturedView?.bounds).toEqual({ x: 700, y: 150, width: 300, height: 600 });
      expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
      expect(useAppStore.getState().conversationId).toBe("conv-browser");
      expect(useAppStore.getState().draft).toBe("KEEP_OCCLUSION_WAIT_DRAFT");

      // 2) Stale URL / owner guard: navigation during pending occlusion capture discards the old capture cleanly.
      captureGate = null;
      nextCaptureData = "stale-after-nav";
      const menu2 = render(<ContextMenu position={{ x: 740, y: 90 }} items={[{ label: "文件" }]} onClose={() => {}} />);
      await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(2));
      const staleGate = captureGate!;
      capturedView!.webContents.url = "https://stable.example/other";
      act(() => {
        emitNative(page("live-occ-tab", "Other Page", "https://stable.example/other", true));
      });
      await waitFor(() => expect(runtimeMocks.capture).toHaveBeenCalledTimes(3));
      const nextGate = captureGate!;
      await act(async () => {
        staleGate();
        await Promise.resolve();
      });
      expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
      useAppStore.setState({ conversationId: "conv-other" });
      await act(async () => {
        nextGate();
        await Promise.resolve();
      });
      expect(document.querySelector(".mc-browser-occluded-snapshot")).toBeNull();
      expect(toastSpy).not.toHaveBeenCalled();
      menu2.unmount();
    } finally {
      toastSpy.mockRestore();
      manager.disposeAll();
      if (prevList) runtimeMocks.list.mockImplementation(prevList);
      if (prevActivate) runtimeMocks.activate.mockImplementation(prevActivate);
      if (prevSetBounds) runtimeMocks.setBounds.mockImplementation(prevSetBounds);
      if (prevCapture) runtimeMocks.capture.mockImplementation(prevCapture);
    }
  });

  it("W10SF2-03: syncs imported Desktop browser-bookmarks.json into the bookmarks bar and persists add/remove via Desktop IPC", async () => {
    const { notifyBrowserBookmarksUpdated } = await import("./browser-bookmarks");
    runtimeMocks.bookmarks.mockResolvedValue([
      { id: "bm-imported-1", title: "Imported Docs", url: "https://docs.example.com/", folder: "Imported", addedAt: 1700000000000 },
    ]);
    runtimeMocks.list.mockResolvedValueOnce([
      { id: "tab-bm", conversationId: "conv-1", type: "updated", url: "https://new-site.example/", title: "New Site", loading: false, canGoBack: false, canGoForward: false, active: true },
    ]);
    useAppStore.setState({ conversationId: "conv-1", rightPanelOpen: true, rightStackTab: "browser" });

    render(<BrowserPanel />);
    expect(await screen.findByText("Imported Docs")).toBeTruthy();

    // Importing more bookmarks from settings notifies BrowserPanel to immediately refresh.
    runtimeMocks.bookmarks.mockResolvedValue([
      { id: "bm-imported-1", title: "Imported Docs", url: "https://docs.example.com/", folder: "Imported", addedAt: 1700000000000 },
      { id: "bm-imported-2", title: "Chrome Favorite", url: "https://favorite.example.com/", folder: "Chrome", addedAt: 1700000001000 },
    ]);
    act(() => notifyBrowserBookmarksUpdated());
    expect(await screen.findByText("Chrome Favorite")).toBeTruthy();
  });

  it("opens a comment from the selected page target, rejects stale acknowledgements and does not repick", async () => {
    const target = page("picked", "Document", "https://example.com/", true);
    runtimeMocks.list.mockResolvedValueOnce([target]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Document" });
    const editor = within(await selectAnnotation());
    fireEvent.change(editor.getByRole("textbox", { name: "批注内容" }), { target: { value: "Existing annotation" } });
    fireEvent.click(editor.getByRole("button", { name: "评论" }));
    const draft = await screen.findByRole("textbox", { name: "添加评论…" });
    expect(runtimeMocks.inspect).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({
      id: target.id, conversationId: target.conversationId, expectedUrl: target.url, action: "open",
      primaryAnchor: { selector: "#target", text: "Test target", rect: testSelection().value.rect, viewportSize: { width: 800, height: 600 } },
      additionalAnchors: [], viewport: { width: 800, height: 600 }, text: "Existing annotation",
    }));
    expect(document.activeElement).toBe(draft);
    fireEvent.change(draft, { target: { value: "Unsent comment" } });
    for (const key of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { repeat: true }]) {
      fireEvent.keyDown(draft, { key: "Enter", ...key });
    }
    expect(runtimeMocks.commentOverlay).not.toHaveBeenCalledWith(expect.objectContaining({ action: "save" }));
    expect(runtimeMocks.commentOverlay).not.toHaveBeenCalledWith(expect.objectContaining({ action: "submit-direct" }));
    const opened = { ...target, type: "comment-overlay-opened" as const, commentOverlay: {
      sessionId: "sess-1", url: target.url, text: "Unsent comment",
      primaryAnchor: { id: "active", selector: "#target" }, additionalAnchors: [], createdAt: 10, updatedAt: 11,
    } };
    act(() => emitNative(opened));
    act(() => emitNative({ ...opened, url: "https://other.example/", commentOverlay: {
      ...opened.commentOverlay, url: "https://other.example/", text: "A stale page",
    } }));
    expect(screen.getByRole("textbox", { name: "添加评论…" })).toBe(draft);
    expect((draft as HTMLTextAreaElement).value).toBe("Unsent comment");
    fireEvent.click(screen.getByRole("region", { name: "页内评论气泡" }).querySelector("summary")!);
    fireEvent.click(screen.getByRole("button", { name: "关闭评论气泡" }));
    act(() => emitNative(opened));
    expect(screen.queryByRole("region", { name: "页内评论气泡" })).toBeNull();
    expect(editor.getByRole<HTMLTextAreaElement>("textbox", { name: "批注内容" }).value).toBe("Existing annotation");
  });

  it("requires the current marker mount and document before reopening or replacing a saved editor", async () => {
    const target = { ...page("marker", "Document", "https://example.com/", true), navigationGeneration: 7 };
    runtimeMocks.list.mockResolvedValueOnce([target]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Document" });
    await selectAnnotation();
    const mount = runtimeMocks.commentOverlay.mock.calls.find(([call]) => call.action === "set-markers")?.[0];
    expect(mount).toMatchObject({ visible: true, expectedUrl: target.url, navigationGeneration: 7 });
    act(() => emitNative({ ...target, type: "loading", loading: true }));
    act(() => emitNative({ ...target, type: "updated", loading: false }));
    expect(runtimeMocks.commentOverlay.mock.calls.filter(([call]) => call.action === "set-markers")).toHaveLength(1);
    const event: EmbeddedBrowserState = {
      ...target, type: "comment-overlay-opened", fromMarker: true, markerRequestId: String(mount?.requestId),
      commentOverlay: {
        sessionId: "saved-1", editCommentId: "saved-1", url: target.url, text: "Saved note",
        primaryAnchor: { id: "first", selector: "#target" }, additionalAnchors: [], createdAt: 1, updatedAt: 1,
      },
    };
    for (const patch of [{ navigationGeneration: 6 }, { markerRequestId: "previous" }, { id: "other" }]) {
      act(() => emitNative({ ...event, ...patch }));
      expect(screen.queryByRole("region", { name: "页内评论气泡" })).toBeNull();
    }
    const response = pending<{ ok: true; sessions: never[]; comments: never[] }>();
    runtimeMocks.commentOverlay.mockReturnValueOnce(response.promise);
    act(() => emitNative(event));
    await screen.findByRole("region", { name: "页内评论气泡" });
    act(() => emitNative(event));
    await act(async () => response.resolve({ ok: true, sessions: [], comments: [] }));
    const card = within(await screen.findByRole("dialog", { name: "评论" }));
    const input = card.getByRole<HTMLTextAreaElement>("textbox", { name: "添加评论…" });
    expect(input.value).toBe("Saved note");
    fireEvent.change(input, { target: { value: "Local revision" } });
    act(() => emitNative({ ...event, markerRequestId: "previous" }));
    expect(input.value).toBe("Local revision");
    expect(card.getByRole("button", { name: "保存" })).toBeTruthy();
    act(() => emitNative({ ...target, navigationGeneration: 8 }));
    expect(screen.queryByRole("region", { name: "页内评论气泡" })).toBeNull();
  });

  it("keeps the current annotation on list failure and starts no session after dismissal", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("pending", "Pending", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Pending" });
    const editor = within(await selectAnnotation());
    const show = editor.getByRole("button", { name: "评论" });
    runtimeMocks.commentOverlay.mockRejectedValueOnce(new Error("private IPC detail"));
    fireEvent.click(show);
    expect((await screen.findByRole("alert")).textContent).toBe("无法打开评论，请重试。");
    fireEvent.click(show);
    const response = pending<{ ok: true; sessions: never[]; comments: never[] }>();
    runtimeMocks.commentOverlay.mockReturnValueOnce(response.promise);
    fireEvent.click(show);
    fireEvent.click(screen.getByRole("button", { name: "关闭评论气泡" }));
    await act(async () => response.resolve({ ok: true, sessions: [], comments: [] }));
    expect(runtimeMocks.commentOverlay.mock.calls.map(([call]) => call.action)).toEqual(["set-markers", "list", "list"]);
    expect(editor.getByText("Test target")).toBeTruthy();
  });

  const openDirectComment = async () => {
    useAppStore.setState({ draft: "Original draft", isConnected: true });
    runtimeMocks.list.mockResolvedValueOnce([page("tab-comment", "Source page", "https://example.com/", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Source page" });
    const editor = within(await selectAnnotation());
    fireEvent.click(editor.getByRole("button", { name: "评论" }));
    const body = await screen.findByRole("textbox", { name: "添加评论…" });
    fireEvent.change(body, { target: { value: "Do not lose this note" } });
    fireEvent.click(screen.getByRole("region", { name: "页内评论气泡" }).querySelector("summary")!);
    return screen.getByRole("button", { name: "立即发送到聊天" });
  };

  it("restores only declined comment references and reconciles a late receipt without touching newer edits", async () => {
    feedbackMocks.send.mockResolvedValueOnce(false);
    const send = await openDirectComment();
    act(() => { send.click(); send.click(); });
    await waitFor(() => expect(useAppStore.getState().selectedMentions).toHaveLength(2));
    expect(screen.queryByRole("region", { name: "页内评论气泡" })).toBeNull();
    expect(runtimeMocks.commentOverlay.mock.calls.filter(([call]) => call.action === "submit-direct")).toHaveLength(1);
    expect(feedbackMocks.send).toHaveBeenCalledTimes(1);
    const { draft, selectedMentions } = useAppStore.getState();
    expect(draft).toBe("Original draft");
    expect(selectedMentions.map(ref => ref.path)).toEqual(["browser-comment:comment-1:0", "browser-comment:comment-1:1"]);
    expect(selectedMentions[0]).toMatchObject({ note: "Do not lose this note", selector: ".hero-cta" });
    expect(selectedMentions[0]).not.toHaveProperty("targetId");
    const [options] = feedbackMocks.send.mock.calls[0];
    expect(options).toMatchObject({ awaitAdmission: true, conversationId: "conv-browser",
      contextRefs: [expect.objectContaining({ targetId: "tab-comment" }), expect.objectContaining({ targetId: "tab-comment" })] });
    const edited = { ...selectedMentions[1], note: "Keep this replacement" };
    act(() => {
      useAppStore.setState({ draft: "Updated draft", selectedMentions: [selectedMentions[0], edited] });
      (options.onAdmission as () => void)();
      (options.onModelAccepted as () => void)();
    });
    expect(useAppStore.getState()).toMatchObject({ draft: "Updated draft", selectedMentions: [edited] });
  });

  it("keeps a failed send with the source even after switching away", async () => {
    const response = pending<boolean>();
    feedbackMocks.send.mockReturnValueOnce(response.promise);
    fireEvent.click(await openDirectComment());
    await waitFor(() => expect(feedbackMocks.send).toHaveBeenCalledTimes(1));
    const [options] = feedbackMocks.send.mock.calls[0];
    expect((options.active as () => boolean)()).toBe(true);
    act(() => useAppStore.setState({ conversationId: "other-owner", draft: "Unrelated" }));
    expect((options.active as () => boolean)()).toBe(false);
    await act(async () => response.reject(new Error("transport closed")));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "other-owner", draft: "Unrelated", selectedMentions: [] });
    expect(useAppStore.getState().conversationWorkbenchStates["conv-browser"].selectedMentions).toHaveLength(2);
    expect(feedbackMocks.send).toHaveBeenCalledTimes(1);
  });

  it("leaves a rejected overlay session editable and retries once without attaching accepted input", async () => {
    const send = await openDirectComment();
    runtimeMocks.commentOverlay.mockRejectedValueOnce(new Error("temporarily unavailable"));
    fireEvent.click(send);
    expect((await screen.findByRole("alert")).textContent).toContain("temporarily unavailable");
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "添加评论…" }).value).toBe("Do not lose this note");
    expect(feedbackMocks.send).not.toHaveBeenCalled();
    fireEvent.click(send);
    await waitFor(() => expect(feedbackMocks.send).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState()).toMatchObject({ draft: "Original draft", selectedMentions: [] });
  });

  it("W11DESK-02: drives embeddedBrowser.commentOverlay open, multi-anchor add, and direct submit into chat", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("tab-comment", "Comment Page", "https://example.com/", true)]);
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: true, rightStackTab: "browser" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Comment Page" });

    const manual = within(await selectAnnotation());
    fireEvent.click(manual.getByRole("button", { name: "移除元素 1" }));
    fireEvent.click(manual.getByRole("button", { name: "评论" }));
    const overlay = await screen.findByRole("region", { name: "页内评论气泡" });
    await waitFor(() => expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({
      id: "tab-comment",
      conversationId: "conv-browser",
      action: "list",
    })));

    const selectorInput = within(overlay).getByRole("textbox", { name: "评论锚点选择器" });
    fireEvent.change(selectorInput, { target: { value: ".hero-cta" } });
    fireEvent.submit(selectorInput.closest("form")!);
    await waitFor(() => expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({
      action: "open",
      primaryAnchor: expect.objectContaining({ selector: ".hero-cta" }),
    })));

    fireEvent.click(overlay.querySelector("summary")!);
    fireEvent.change(selectorInput, { target: { value: ".footer-link" } });
    fireEvent.submit(selectorInput.closest("form")!);
    await waitFor(() => expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({
      action: "add-anchor",
      sessionId: "sess-1",
      anchor: expect.objectContaining({ selector: ".footer-link" }),
    })));

    const commentBox = within(overlay).getByRole("textbox", { name: "添加评论…" });
    fireEvent.change(commentBox, { target: { value: "请把按钮间距调大 8px" } });
    fireEvent.click(within(overlay).getByRole("button", { name: /立即发送到聊天/ }));
    await waitFor(() => expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({
      action: "submit-direct",
      sessionId: "sess-1",
      text: "请把按钮间距调大 8px",
    })));
    await waitFor(() => expect(feedbackMocks.send).toHaveBeenCalledWith(expect.objectContaining({
      backendContent: expect.stringContaining(".hero-cta"),
    })));

    // W10FW4-06: Switching to a tab with no active comment overlay sessions clears stale draft/session state.
    act(() => emitNative({ ...page("tab-clean", "Clean Page", "https://clean.example/", true), type: "page" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Clean Page" }));
    const clean = within(await selectAnnotation());
    fireEvent.click(clean.getByRole("button", { name: "移除元素 1" }));
    fireEvent.click(clean.getByRole("button", { name: "评论" }));
    await waitFor(() => expect(runtimeMocks.commentOverlay).toHaveBeenCalledWith(expect.objectContaining({
      id: "tab-clean",
      action: "list",
    })));
    expect(document.querySelector('[data-comment-session-id]')).toBeNull();
  });

  it("W11DESK-03: drives embeddedBrowser.designOverlay set-enabled, multi-element upsert, and direct send to agent", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("tab-design", "Design Page", "https://example.com/", true)]);
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: true, rightStackTab: "browser" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Design Page" });

    fireEvent.click(within(await selectAnnotation()).getByRole("button", { name: "调整" }));
    const panel = await screen.findByRole("region", { name: "样式调优" });
    await waitFor(() => expect(runtimeMocks.designOverlay).toHaveBeenCalledWith(expect.objectContaining({
      id: "tab-design",
      conversationId: "conv-browser",
      action: "set-enabled",
      enabled: true,
    })));

    const selectorInput = within(panel).getByRole("textbox", { name: "目标元素选择器" });
    fireEvent.change(selectorInput, { target: { value: ".hero-card" } });
    fireEvent.submit(selectorInput.closest("form")!);
    const marginTop = await within(panel).findByRole("textbox", { name: "margin-top" });
    fireEvent.change(marginTop, { target: { value: "20px" } });

    await waitFor(() => expect(runtimeMocks.designOverlay).toHaveBeenCalledWith(expect.objectContaining({
      action: "upsert",
      selector: ".hero-card",
      styles: expect.objectContaining({ marginTop: "20px" }),
    })));

    fireEvent.click(within(panel).getByRole("button", { name: /发送给 Agent/ }));
    await waitFor(() => expect(feedbackMocks.send).toHaveBeenCalledWith(expect.objectContaining({
      backendContent: expect.stringContaining(".hero-card"),
    })));
  });

  it("W11DESK-04: renders download progress ring, dual-section popover actions, and completion peek bubble", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("tab-dl", "Download Page", "https://example.com/", true)]);
    runtimeMocks.downloads.mockResolvedValueOnce([
      {
        id: "dl-active",
        filename: "installer.dmg",
        url: "https://example.com/installer.dmg",
        state: "progressing",
        receivedBytes: 512,
        totalBytes: 1024,
        speedBytesPerSec: 128,
        remainingMs: 4000,
        canPause: true,
        canCancel: true,
        canResume: false,
        fileExists: false,
        unacknowledged: false,
      },
      {
        id: "dl-done",
        filename: "report.pdf",
        url: "https://example.com/report.pdf",
        state: "completed",
        receivedBytes: 2048,
        totalBytes: 2048,
        canResume: false,
        fileExists: true,
        unacknowledged: true,
      },
    ]);
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: true, rightStackTab: "browser" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Download Page" });

    const dlBtn = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-browser-downloads-trigger="true"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(dlBtn.querySelector(".mc-browser-downloads-ring")).not.toBeNull();
    expect(dlBtn.querySelector(".mc-browser-downloads-badge")?.textContent).toBe("1");

    // Emit download peek before opening popover
    act(() => emitDownloadPeek({
      id: "dl-done",
      filename: "report.pdf",
      url: "https://example.com/report.pdf",
      state: "completed",
      receivedBytes: 2048,
      totalBytes: 2048,
      canResume: false,
      fileExists: true,
      unacknowledged: true,
    }));
    const peek = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-browser-download-peek="true"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(within(peek).getByText("report.pdf")).toBeTruthy();

    fireEvent.click(dlBtn);
    await waitFor(() => expect(runtimeMocks.downloadAction).toHaveBeenCalledWith({ action: "acknowledge" }));
    const popover = document.querySelector<HTMLElement>('[data-browser-downloads-popover="true"]')!;
    expect(within(popover).getByText("installer.dmg")).toBeTruthy();
    expect(within(popover).getByText("report.pdf")).toBeTruthy();

    fireEvent.click(within(popover).getByRole("button", { name: "暂停 installer.dmg" }));
    await waitFor(() => expect(runtimeMocks.downloadAction).toHaveBeenCalledWith({ action: "pause", id: "dl-active" }));

    fireEvent.click(within(popover).getByRole("button", { name: "清空已完成" }));
    await waitFor(() => expect(runtimeMocks.downloadAction).toHaveBeenCalledWith({ action: "clear" }));
  });

  it("W11DESK-05: renders structured diagnostic error page, unresponsive banner, and crash recovery calling embeddedBrowser.recover", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("tab-err", "Error Page", "https://broken.example/", true)]);
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: true, rightStackTab: "browser" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Error Page" });

    act(() => emitNative({
      ...page("tab-err", "Error Page", "https://broken.example/", true),
      type: "load-error",
      loadError: {
        category: "dns",
        errorCode: -105,
        errorDescription: "ERR_NAME_NOT_RESOLVED",
        validatedURL: "https://broken.example/",
        title: "找不到服务器 IP",
        message: "无法解析域名 broken.example",
        navigationGeneration: 3,
      },
    }));
    const dnsPage = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-browser-error-category="dns"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(within(dnsPage).getByText("找不到服务器 IP")).toBeTruthy();
    fireEvent.click(within(dnsPage).getByRole("button", { name: "重试恢复" }));
    await waitFor(() => expect(runtimeMocks.recover).toHaveBeenCalledWith(expect.objectContaining({
      id: "tab-err",
      conversationId: "conv-browser",
      url: "https://broken.example/",
      navigationGeneration: 3,
    })));

    // Desktop confirms recovery before page later becomes unresponsive
    act(() => emitNative({
      ...page("tab-err", "Error Page", "https://broken.example/", true),
      type: "recovered",
    }));
    // Unresponsive banner
    act(() => emitNative({
      ...page("tab-err", "Error Page", "https://broken.example/", true),
      type: "unresponsive",
      unresponsive: true,
    }));
    const banner = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-browser-unresponsive="true"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(within(banner).getByText(/暂时无响应/)).toBeTruthy();

    // Crash recovery page
    act(() => emitNative({
      ...page("tab-err", "Error Page", "https://broken.example/", true),
      type: "crashed",
      crashed: { reason: "oom", exitCode: 137, url: "https://broken.example/", at: Date.now() },
    }));
    const crashPage = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-browser-error-category="crashed"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(crashPage).getByRole("button", { name: "一键恢复标签页" }));
    await waitFor(() => expect(runtimeMocks.recover).toHaveBeenCalledWith(expect.objectContaining({
      id: "tab-err",
      conversationId: "conv-browser",
      url: "https://broken.example/",
    })));
  });

  it.each(["MacIntel", "Linux x86_64"])("routes zoom keys only to the active browser focus area on %s", async platform => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const modifier = platform === "MacIntel" ? { metaKey: true } : { ctrlKey: true };
    const target = page("tab-keys", "Shortcut page", "https://example.com/", true);
    runtimeMocks.list.mockResolvedValueOnce([target]);
    const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={visible}>
      <button>Outside</button>
      <aside className="mc-sidebar-right">
        <button>Sidebar</button>
        <textarea aria-label="Composer" />
        <BrowserPanel />
      </aside>
    </PanelVisibilityContext.Provider>;
    const view = render(panel(true));
    await screen.findByRole("tab", { name: "Shortcut page" });
    const address = screen.getByRole("textbox", { name: "搜索或输入网址" });
    act(() => address.focus());
    const minus = { key: "-", code: "Minus", ...modifier };
    expect(fireEvent.keyDown(address, { ...minus, repeat: true })).toBe(true);
    expect(fireEvent.keyDown(address, { ...minus, altKey: true })).toBe(true);
    expect(fireEvent.keyDown(address, { ...minus, isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(address, minus)).toBe(false);
    const zoomCall = { action: "zoom", id: target.id, conversationId: target.conversationId };
    expect(runtimeMocks.pageCommand).toHaveBeenCalledWith({ ...zoomCall, zoomFactor: 0.9 });
    const sidebar = screen.getByRole("button", { name: "Sidebar" });
    act(() => sidebar.focus());
    expect(fireEvent.keyDown(sidebar, { key: "+", code: "Equal", shiftKey: true, ...modifier })).toBe(false);
    expect(runtimeMocks.pageCommand).toHaveBeenCalledWith({ ...zoomCall, zoomFactor: 1 });
    runtimeMocks.pageCommand.mockClear();
    for (const outside of [screen.getByLabelText("Composer"), screen.getByText("Outside")]) {
      act(() => outside.focus());
      expect(fireEvent.keyDown(outside, minus)).toBe(true);
    }
    view.rerender(panel(false));
    expect(fireEvent.keyDown(address, minus)).toBe(true);
    expect(runtimeMocks.pageCommand).not.toHaveBeenCalledWith(expect.objectContaining({ action: "zoom" }));
  });

  it("expires the zoom banner after two seconds or on leaving after that deadline", async () => {
    const target = page("tab-hover", "Hover page", "https://example.com/", true);
    runtimeMocks.list.mockResolvedValueOnce([target]);
    const view = render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Hover page" });
    const banner = () => document.querySelector<HTMLElement>(".mc-browser-zoom-banner");
    const show = () => act(() => emitNative({ ...target, type: "zoom-changed", zoomPercent: 100 }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      show();
      expect(banner()!.parentElement).toBe(document.querySelector(".mc-browser-surface"));
      expect((within(banner()!).getByRole("button", { name: "重置" }) as HTMLButtonElement).disabled).toBe(true);
      act(() => vi.advanceTimersByTime(1999));
      expect(banner()).not.toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(banner()).toBeNull();
      show();
      fireEvent.mouseEnter(banner()!);
      act(() => vi.advanceTimersByTime(2100));
      expect(banner()).not.toBeNull();
      fireEvent.mouseLeave(banner()!);
      expect(banner()).toBeNull();
      show();
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("animates the first zoom step after dismissal and clears both icons when app or system motion changes", async ({ onTestFinished }) => {
    const { reducedMotionPreference, reducedMotion } = useAppStore.getState();
    const media = window.matchMedia;
    let systemReduced = false;
    vi.stubGlobal("matchMedia", (query: string) => ({
      ...media(query), matches: query === "(prefers-reduced-motion: reduce)" && systemReduced,
    }));
    onTestFinished(() => {
      applyReducedMotion(reducedMotion);
      useAppStore.setState({ reducedMotionPreference, reducedMotion });
    });
    const motion = (preference: "on" | "off" | "system") => act(() => {
      const reduced = reducedMotionFor(preference);
      applyReducedMotion(reduced);
      useAppStore.setState({ reducedMotionPreference: preference, reducedMotion: reduced });
    });
    motion("system");
    const target = page("tab-motion", "Motion page", "https://example.com/", true);
    runtimeMocks.list.mockResolvedValueOnce([target]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Motion page" });
    const zoom = (zoomPercent: number, showBanner = true) =>
      act(() => emitNative({ ...target, type: "zoom-changed", zoomPercent, showBanner }));
    const flags = () => ["out", "in"].map(direction =>
      screen.getByTestId(`browser-sidebar-zoom-${direction}-icon`).dataset.animating);
    zoom(110);
    expect(flags()).toEqual(["false", "true"]);
    zoom(100);
    expect(flags()).toEqual(["true", "true"]);
    motion("on");
    expect(flags()).toEqual(["false", "false"]);
    zoom(125);
    expect(flags()).toEqual(["false", "false"]);
    motion("system");
    expect(flags()).toEqual(["false", "false"]);
    zoom(150, false);
    expect(screen.queryByTestId("browser-sidebar-zoom-in-icon")).toBeNull();
    zoom(125);
    expect(flags()).toEqual(["true", "false"]);
    systemReduced = true;
    motion("system");
    expect(flags()).toEqual(["false", "false"]);
    zoom(100);
    expect(flags()).toEqual(["false", "false"]);
    motion("off");
    zoom(110);
    expect(flags()).toEqual(["false", "true"]);
  });

  it("shares device zoom with the menu and banner, silences toolbar changes and discards replies after leaving the page", async ({ onTestFinished }) => {
    // setup-browser.ts simulates system reduce motion before every test.
    // Enable animation for this overlap scenario without persisting settings.
    const { reducedMotionPreference, reducedMotion } = useAppStore.getState();
    onTestFinished(() => {
      applyReducedMotion(reducedMotion);
      useAppStore.setState({ reducedMotionPreference, reducedMotion });
    });
    applyReducedMotion(false);
    useAppStore.setState({ reducedMotionPreference: "off", reducedMotion: reducedMotionFor("off") });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      return this.classList.contains("mc-browser-surface") ? new DOMRect(700, 150, 600, 442) : new DOMRect();
    });
    runtimeMocks.getSettings.mockResolvedValueOnce(embeddedBrowserSettings({ deviceToolbarAlwaysOnNewTabs: true, origin: "https://example.com" }));
    const target = page("tab-scale", "Fitted page", "https://example.com/", true);
    runtimeMocks.list.mockResolvedValueOnce([target, page("tab-other", "Other page", "https://other.example/", false)]);
    render(<BrowserPanel />);
    const zoom = await screen.findByRole("combobox", { name: "浏览器缩放" }) as HTMLSelectElement;
    await waitFor(() => expect(zoom.value).toBe("50"));
    const banner = () => document.querySelector<HTMLElement>(".mc-browser-zoom-banner");
    act(() => emitNative({ ...target, type: "zoom-changed", zoomPercent: 150 }));
    expect(within(banner()!).getByText("75%")).toBeTruthy();
    expect(banner()!.firstElementChild?.textContent).toBe("75%");
    expect(within(banner()!).getAllByRole("button").map(el => el.getAttribute("aria-label") ?? el.textContent))
      .toEqual(["缩小", "放大", "重置"]);
    expect(within(banner()!).getByRole("button", { name: "重置" }).querySelector("svg")).toBeNull();
    expect(zoom.value).toBe("75");
    act(() => emitNative({ ...target, type: "zoom-changed", zoomPercent: 200, showBanner: false }));
    expect(zoom.value).toBe("100");
    expect(banner()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "浏览器选项" }));
    const menu = await screen.findByRole("menu", { name: "浏览器选项" });
    expect(within(menu).getByText("100%")).toBeTruthy();
    expect((within(menu).getByRole("button", { name: "重置" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(menu, { key: "Escape" });
    act(() => emitNative({ ...target, type: "zoom-changed", zoomPercent: 250 }));
    expect(within(banner()!).getByText("125%")).toBeTruthy();
    expect(within(banner()!).getByTestId("browser-sidebar-zoom-in-icon").dataset.animating).toBe("true");
    const delayed = pending<{ zoomFactor: number }>();
    runtimeMocks.pageCommand.mockReturnValueOnce(delayed.promise as never);
    fireEvent.click(within(banner()!).getByRole("button", { name: "放大" }));
    expect(runtimeMocks.pageCommand).toHaveBeenLastCalledWith(expect.objectContaining({ id: "tab-scale", zoomFactor: 3 }));
    expect(within(banner()!).getByText("150%")).toBeTruthy();
    const increase = within(banner()!).getByTestId("browser-sidebar-zoom-in-icon");
    expect(increase.dataset.animating).toBe("true");
    expect(within(banner()!).getByTestId("browser-sidebar-zoom-out-icon").dataset.animating).toBe("false");
    // React 18 selects webkitAnimationEnd when jsdom exposes WebkitAnimation
    // without the AnimationEvent constructor. Blink uses animationend.
    const endEvent = !("AnimationEvent" in window) && "WebkitAnimation" in increase.style
      ? "webkitAnimationEnd" : "animationend";
    const next = pending<{ zoomFactor: number }>();
    runtimeMocks.pageCommand.mockReturnValueOnce(next.promise as never);
    fireEvent.click(within(banner()!).getByRole("button", { name: "放大" }));
    expect(runtimeMocks.pageCommand).toHaveBeenLastCalledWith(expect.objectContaining({ id: "tab-scale", zoomFactor: 3.5 }));
    const restarted = within(banner()!).getByTestId("browser-sidebar-zoom-in-icon");
    expect(restarted).not.toBe(increase);
    fireEvent(increase, new Event(endEvent, { bubbles: true }));
    await act(async () => delayed.resolve({ zoomFactor: 3 }));
    expect(within(banner()!).getByText("175%")).toBeTruthy();
    expect(restarted.dataset.animating).toBe("true");
    fireEvent(restarted, new Event(endEvent, { bubbles: true }));
    expect(within(banner()!).getByTestId("browser-sidebar-zoom-in-icon").dataset.animating).toBe("false");
    fireEvent.click(screen.getByRole("tab", { name: "Other page" }));
    await act(async () => next.resolve({ zoomFactor: 3.5 }));
    expect(banner()).toBeNull();
  });

  it("W11DESK-08: displays auto-fading zoomBanner on zoom-changed with reset-100% and triggers copy-screenshot command", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("tab-zoom", "Zoom Page", "https://example.com/", true)]);
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: true, rightStackTab: "browser" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Zoom Page" });

    act(() => emitNative({
      ...page("tab-zoom", "Zoom Page", "https://example.com/", true),
      type: "zoom-changed",
      zoomFactor: 1.25,
    }));

    const banner = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-browser-zoom-banner="true"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(within(banner).getByText("125%")).toBeTruthy();
    fireEvent.click(within(banner).getByRole("button", { name: /重置/ }));
    await waitFor(() => expect(runtimeMocks.pageCommand).toHaveBeenCalledWith(expect.objectContaining({
      id: "tab-zoom",
      conversationId: "conv-browser",
      action: "zoom",
      zoomFactor: 1,
    })));

    fireEvent.click(screen.getByRole("button", { name: "浏览器选项" }));
    const options = screen.getByRole("menu", { name: "浏览器选项" });
    expect(within(options).queryByText("复制屏幕截图")).toBeNull();
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    const target = page("tab-zoom", "Zoom Page", "https://example.com/", true);
    try {
      fireEvent.click(within(options).getByRole("menuitem", { name: "截取屏幕截图" }));
      await waitFor(() => expect(runtimeMocks.pageCommand).toHaveBeenCalledWith({
        id: target.id, conversationId: target.conversationId, action: "copy-screenshot",
      }));
      act(() => {
        emitNative({ ...target, type: "screenshot-copied", id: "another-tab" });
        emitNative({ ...target, type: "screenshot-copy-failed", conversationId: "another-chat" });
      });
      expect(toastSpy).not.toHaveBeenCalled();
      act(() => emitNative({ ...target, type: "screenshot-copied" }));
      expect(toastSpy).toHaveBeenCalledWith("截图已保存到剪贴板", "success");
      openBrowserAction("截取屏幕截图");
      act(() => emitNative({ ...target, type: "screenshot-copy-failed", error: "Clipboard unavailable" }));
      expect(toastSpy).toHaveBeenLastCalledWith("无法截取屏幕截图", "error");
      expect(toastSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Clipboard unavailable")).toBeNull();
    } finally {
      toastSpy.mockRestore();
    }
  });

  it("W11DESK-07 & W10FW4-03: renders Agent control bar OUTSIDE surfaceRef, ACKs cursorArrived, clears on takeover & conversation switch", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("tab-cua", "Agent Page", "https://agent.example/", true)]);
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: true, rightStackTab: "browser" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Agent Page" });

    act(() => emitNative({
      ...page("tab-cua", "Agent Page", "https://agent.example/", true),
      type: "browser-use-viewport",
      viewport: { width: 1280, height: 720, locked: true },
    }));
    act(() => emitCursorState({
      id: "tab-cua",
      conversationId: "conv-browser",
      visible: true,
      x: 160,
      y: 92,
      moveSequence: 7,
      animateMovement: false,
      action: "click",
      label: "Clicking Checkout",
    }));

    const cursorEl = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-browser-ai-cursor="true"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(cursorEl.getAttribute("data-move-sequence")).toBe("7");
    expect(cursorEl.textContent).toContain("Clicking Checkout");
    await waitFor(() => expect(runtimeMocks.cursorArrived).toHaveBeenCalledWith({
      id: "tab-cua",
      conversation_id: "conv-browser",
      moveSequence: 7,
    }));

    const controlBar = document.querySelector<HTMLElement>('[data-browser-agent-control-bar="true"]')!;
    const surface = document.querySelector<HTMLElement>(".mc-browser-surface")!;
    expect(controlBar).not.toBeNull();
    // W10FW4-03: Control bar MUST sit outside surfaceRef so native WebContentsView never occludes it.
    expect(surface.contains(controlBar)).toBe(false);
    expect(controlBar.querySelector('[data-browser-ai-viewport="1280x720"]')).not.toBeNull();

    // Switching conversations clears stale agent control state immediately.
    runtimeMocks.list.mockResolvedValueOnce([page("tab-other", "Other Page", "https://other.example/", true)]);
    act(() => useAppStore.setState({ conversationId: "conv-other" }));
    await waitFor(() => expect(document.querySelector('[data-browser-agent-control-bar="true"]')).toBeNull());

    // Switch back and verify Take over button calls releaseAgentControl.
    runtimeMocks.list.mockResolvedValueOnce([page("tab-cua", "Agent Page", "https://agent.example/", true)]);
    act(() => useAppStore.setState({ conversationId: "conv-browser" }));
    await screen.findByRole("tab", { name: "Agent Page" });
    act(() => emitNative({
      ...page("tab-cua", "Agent Page", "https://agent.example/", true),
      type: "browser-use-viewport",
      viewport: { width: 1280, height: 720, locked: true },
    }));
    const barAgain = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-browser-agent-control-bar="true"]');
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(barAgain.querySelector<HTMLButtonElement>('[data-browser-takeover-control="true"]')!);
    await waitFor(() => expect(runtimeMocks.releaseAgentControl).toHaveBeenCalledWith({
      conversation_id: "conv-browser",
    }));
    await waitFor(() => expect(document.querySelector('[data-browser-agent-control-bar="true"]')).toBeNull());
  });

  it("W11DESK-14 & W10FW4-04: drives desktop.cuaPip show(force:true), Move to sidebar, Send to pet, togglePosition, and hide controls", async () => {
    let pipState = {
      visible: false,
      position: "bottom-right",
      width: 360,
      height: 240,
      conversationId: null as string | null,
      hiddenGlobally: false,
      hiddenConversations: [] as string[],
    };
    const showPip = vi.fn(async (payload: { conversationId?: string; force?: boolean }) => {
      pipState = { ...pipState, visible: true, conversationId: payload.conversationId ?? null };
      return pipState;
    });
    const hidePip = vi.fn(async () => {
      pipState = { ...pipState, visible: false };
      return pipState;
    });
    const togglePosition = vi.fn(async () => {
      pipState = { ...pipState, position: "top-left" };
      return pipState;
    });
    const setHiddenForChat = vi.fn(async (cid: string, hidden: boolean) => {
      pipState = { ...pipState, hiddenConversations: hidden ? [cid] : [] };
      return pipState;
    });
    const setHiddenGlobally = vi.fn(async (hidden: boolean) => {
      pipState = { ...pipState, hiddenGlobally: hidden };
      return pipState;
    });
    const toggleMini = vi.fn(async () => ({ miniOpen: true }));
    runtimeMocks.pets.current = {
      getState: vi.fn(async () => ({ miniOpen: false })),
      toggleMini,
    };
    runtimeMocks.cuaPip.current = {
      getState: vi.fn(async () => pipState),
      show: showPip,
      hide: hidePip,
      pushFrame: vi.fn(async () => true),
      togglePosition,
      setHiddenForChat,
      setHiddenGlobally,
      onStateChanged: vi.fn(() => () => {}),
    };
    runtimeMocks.list.mockResolvedValueOnce([page("tab-pip", "PiP Page", "https://pip.example/", true)]);
    useAppStore.setState({ conversationId: "conv-browser", rightPanelOpen: false, rightStackTab: "tasks" });

    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "PiP Page" });

    expect(document.querySelector('[data-cua-pip-trigger="true"]')).toBeNull();
    act(() => emitNative({
      ...page("tab-pip", "PiP Page", "https://pip.example/", true),
      type: "browser-use-viewport", viewport: { width: 1280, height: 720, locked: true },
    }));
    const pipBtn = document.querySelector<HTMLButtonElement>('[data-cua-pip-trigger="true"]')!;
    expect(pipBtn).not.toBeNull();
    fireEvent.click(pipBtn);
    const popover = document.querySelector<HTMLElement>('[data-cua-pip-popover="true"]')!;
    expect(popover).not.toBeNull();

    fireEvent.click(within(popover).getByRole("button", { name: "显示画中画窗口" }));
    await waitFor(() => expect(showPip).toHaveBeenCalledWith({ conversationId: "conv-browser", force: true }));

    fireEvent.click(popover.querySelector<HTMLButtonElement>("[data-cua-pip-position]")!);
    await waitFor(() => expect(togglePosition).toHaveBeenCalledOnce());

    fireEvent.click(within(popover).getByRole("switch", { name: "本对话禁用画中画" }));
    await waitFor(() => expect(setHiddenForChat).toHaveBeenCalledWith("conv-browser", true));

    fireEvent.click(within(popover).getByRole("switch", { name: "全局隐藏画中画" }));
    await waitFor(() => expect(setHiddenGlobally).toHaveBeenCalledWith(true));

    // Move to sidebar hides PiP and opens right browser sidebar
    fireEvent.click(within(popover).getByRole("button", { name: "移至侧栏" }));
    await waitFor(() => expect(hidePip).toHaveBeenCalled());
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(useAppStore.getState().rightStackTab).toBe("browser");

    // Reopen popover and click Send to pet -> fallback hides PiP and opens pet mini window
    fireEvent.click(pipBtn);
    const popover2 = document.querySelector<HTMLElement>('[data-cua-pip-popover="true"]')!;
    fireEvent.click(within(popover2).getByRole("button", { name: "发往宠物" }));
    await waitFor(() => expect(toggleMini).toHaveBeenCalledOnce());
  });

  it("keeps same-origin tab mute local and follows native updates after a site sound change", async () => {
    const guide = page("guide", "Guide", "http://127.0.0.1:8100/guide", false);
    const index = page("index", "Index", "http://127.0.0.1:8100/index", true);
    runtimeMocks.list.mockResolvedValueOnce([guide, index]);
    const setAudioMuted = vi.fn(async ({ muted }: { muted: boolean }) => ({ audioMuted: muted }));
    runtimeMocks.setAudioMuted.current = setAudioMuted;
    try {
      render(<BrowserPanel />);
      await screen.findByRole("tab", { name: "Index", selected: true });
      fireEvent.contextMenu(screen.getByRole("tab", { selected: true }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "静音标签页" }));
      await screen.findByRole("button", { name: "取消静音 Index" });
      expect(setAudioMuted).toHaveBeenCalledWith({ browserTabId: "index", conversationId: "conv-browser", muted: true });
      expect(screen.queryByRole("button", { name: "取消静音 Guide" })).toBeNull();
      act(() => emitNative({ ...index, audioMuted: false }));
      expect(screen.queryByRole("button", { name: "取消静音 Index" })).toBeNull();
      act(() => emitNative({ ...guide, audioMuted: true }));
      setAudioMuted.mockResolvedValueOnce({ audioMuted: true });
      fireEvent.click(screen.getByRole("button", { name: "取消静音 Guide" }));
      await waitFor(() => expect(setAudioMuted).toHaveBeenLastCalledWith({ browserTabId: "guide", conversationId: "conv-browser", muted: false }));
      expect(screen.getByRole("button", { name: "取消静音 Guide" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Index", selected: true })).toBeTruthy();
      expect(runtimeMocks.setSitePolicy).not.toHaveBeenCalled();
    } finally {
      runtimeMocks.setAudioMuted.current = null;
    }
  });

  it("keeps a live tab on failed moves, blocks editing and duplicate requests, and retries without closing its guest", async () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "browser" });
    const source = page("guide", "Guide", "https://preview.example/guide", true);
    const end = page("index", "Index", "https://preview.example/index", false);
    runtimeMocks.list.mockResolvedValueOnce([source, end]);
    const reply = pending<{ transferred: boolean }>();
    const detachTarget = vi.fn().mockReturnValueOnce(reply.promise).mockResolvedValueOnce({ transferred: true });
    runtimeMocks.windowControls.current = { detachTarget };
    const removed = vi.fn();
    const ref = createRef<BrowserPanelHandle>();
    const canMove = () => ref.current!.getTab?.(source.id)?.canDetach;
    const move = () => ref.current!.detach!(source.id);
    try {
      render(<BrowserPanel ref={ref} externalTabs onTabClosed={removed} />);
      await waitFor(() => expect(canMove()).toBe(true));
      act(() => { window.dispatchEvent(new Event("browser:toggle-annotation-mode")); });
      expect(canMove()).toBe(false);
      expect(await move()).toBe(false);
      expect(detachTarget).not.toHaveBeenCalled();
      act(() => { window.dispatchEvent(new Event("browser:toggle-annotation-mode")); });
      const first = move();
      expect(canMove()).toBe(false);
      expect(await move()).toBe(false);
      expect(detachTarget).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        requireTransfer: true, viewId: source.id, conversationId: source.conversationId, url: source.url,
      }));
      reply.resolve({ transferred: false });
      expect(await first).toBe(false);
      expect(removed).not.toHaveBeenCalled();
      expect(canMove()).toBe(true);
      await act(async () => { expect(await move()).toBe(true); });
      expect(removed).toHaveBeenCalledExactlyOnceWith(source.id, true);
      expect(ref.current?.getTab?.(source.id)).toBeNull();
      expect(runtimeMocks.close).not.toHaveBeenCalled();
    } finally {
      runtimeMocks.windowControls.current = null;
    }
  });

  it("removes the mute badge and menu while a tab is suspended, including a late mute reply", async () => {
    const guide = page("guide", "Guide", "http://127.0.0.1:8100/guide", false);
    const index = page("index", "Index", "http://127.0.0.1:8100/index", true);
    runtimeMocks.list.mockResolvedValueOnce([{ ...guide, audioMuted: true }, index]);
    const reply = pending<{ audioMuted: boolean }>();
    const setAudioMuted = vi.fn(() => reply.promise);
    runtimeMocks.setAudioMuted.current = setAudioMuted;
    runtimeMocks.windowControls.current = { detachTarget: vi.fn() };
    const ref = createRef<BrowserPanelHandle>();
    try {
      render(<BrowserPanel ref={ref} />);
      fireEvent.click(await screen.findByRole("button", { name: "取消静音 Guide" }));
      act(() => emitNative({ ...guide, type: "suspended", isSuspended: true }));
      await act(async () => reply.resolve({ audioMuted: true }));
      expect(screen.queryByRole("button", { name: "取消静音 Guide" })).toBeNull();
      fireEvent.contextMenu(screen.getByRole("tab", { name: "Guide" }));
      expect(await screen.findByRole("menuitem", { name: "关闭" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: /静音标签页/ })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "在新窗口中打开" })).toBeNull();
      expect(screen.getByRole("tab", { name: "Guide" }).parentElement?.draggable).toBe(false);
      await ref.current?.toggleMute?.("guide");
      expect(setAudioMuted).toHaveBeenCalledTimes(1);
      expect(runtimeMocks.setSitePolicy).not.toHaveBeenCalled();
    } finally {
      runtimeMocks.windowControls.current = null;
      runtimeMocks.setAudioMuted.current = null;
    }
  });

  it("keeps the current tab selected when a suspended background page loads again under a sound block", async () => {
    const guide = page("guide", "Guide", "http://127.0.0.1:8100/guide");
    const index = page("index", "Index", "http://127.0.0.1:8100/index", true);
    runtimeMocks.list.mockResolvedValueOnce([guide, index]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Index", selected: true });
    act(() => emitNative({ ...guide, type: "suspended", isSuspended: true, audioMuted: false }));
    act(() => emitNative({ ...guide, type: "loading", loading: true, isSuspended: false }));
    act(() => emitNative({ ...guide, type: "restored", isSuspended: false, audioMuted: true }));
    expect(screen.getByRole("button", { name: "取消静音 Guide" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Index", selected: true })).toBeTruthy();
    expect(runtimeMocks.activate).not.toHaveBeenCalledWith("conv-browser", "guide");
  });

  it("does not change site permissions when the native tab mute method is unavailable", async () => {
    runtimeMocks.list.mockResolvedValueOnce([page("index", "Index", "http://127.0.0.1:8100/index", true)]);
    render(<BrowserPanel />);
    await screen.findByRole("tab", { name: "Index" });
    fireEvent.contextMenu(screen.getByRole("tab", { selected: true }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "静音标签页" }));
    expect(runtimeMocks.setSitePolicy).not.toHaveBeenCalled();
    expect(document.querySelector(".mc-browser-tab-audio")).toBeNull();
  });

  it("sends the background tab owner from a local blank and leaves site permissions untouched on rejection", async () => {
    const guide = page("guide", "Guide", "http://127.0.0.1:8100/guide", true);
    runtimeMocks.list.mockResolvedValueOnce([guide]);
    const setAudioMuted = vi.fn().mockRejectedValueOnce(new Error("Tab unavailable"));
    const toast = vi.spyOn(toastModule, "pushToast");
    runtimeMocks.setAudioMuted.current = setAudioMuted;
    try {
      render(<BrowserPanel />);
      const tab = await screen.findByRole("tab", { name: "Guide" });
      fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
      fireEvent.contextMenu(tab);
      fireEvent.click(await screen.findByRole("menuitem", { name: "静音标签页" }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Tab unavailable", "error"));
      expect(setAudioMuted).toHaveBeenCalledWith({ browserTabId: "guide", conversationId: "conv-browser", muted: true });
      expect(runtimeMocks.setSitePolicy).not.toHaveBeenCalled();
      expect(tab.getAttribute("aria-selected")).toBe("false");
      expect(document.querySelector(".mc-browser-tab-audio")).toBeNull();
    } finally {
      runtimeMocks.setAudioMuted.current = null;
    }
  });

  it("AUDIT261204-DESKTOP-03 / W9FDR-05 / W10UX-09: passes viewId on detachTarget without destroying transferred views, toggles per-tab audio mute, and exposes Always-on-top + Move to sidebar in detached windows", async () => {
    const detachTarget = vi.fn(async () => ({ transferred: true, viewId: "tab-live-1", detached: true }));
    const restoreDetachedTarget = vi.fn(async () => ({ restored: true, transferred: true }));
    const setAlwaysOnTop = vi.fn(async (flag: boolean) => flag);
    const setAudioMuted = vi.fn(async () => true);
    runtimeMocks.windowControls.current = { detachTarget, restoreDetachedTarget, setAlwaysOnTop };
    runtimeMocks.setAudioMuted.current = setAudioMuted;
    runtimeMocks.list.mockResolvedValueOnce([page("tab-live-1", "Audio Site", "https://media.example/watch", true)]);
    useAppStore.setState({ conversationId: "conv-browser", workingDirectory: "C:/browser" });

    try {
      const first = render(<BrowserPanel />);
      const tabButton = await screen.findByRole("tab", { name: "Audio Site" });

      // Mute through the active tab menu and verify the native view and tab badge.
      fireEvent.contextMenu(screen.getByRole("tab", { selected: true }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "静音标签页" }));
      await waitFor(() => expect(setAudioMuted).toHaveBeenCalledWith({ browserTabId: "tab-live-1", conversationId: "conv-browser", muted: true }));
      expect(document.querySelector(".mc-browser-tab-audio")?.getAttribute("data-muted")).toBe("true");

      // 2. Context menu detachTarget passes real viewId + workspaceRoot + conversationId and does NOT call embeddedBrowserClose when transferred=true
      fireEvent.contextMenu(tabButton);
      fireEvent.click(await screen.findByRole("menuitem", { name: "在新窗口中打开" }));
      await waitFor(() => expect(detachTarget).toHaveBeenCalledWith(expect.objectContaining({
        kind: "browser",
        url: "https://media.example/watch",
        workspaceRoot: "C:/browser",
        viewId: "tab-live-1",
        conversationId: "conv-browser",
        requireTransfer: true,
      })));
      expect(runtimeMocks.close).not.toHaveBeenCalled();
      first.unmount();

      // 3. Detached browser window claims transferred viewId and renders Always-on-top & Move to sidebar
      window.__MINICODE_RUNTIME__ = {
        initialNavigation: { conversationId: "conv-detached-win", detached: true, sourceWindowInstanceId: "win-src-1" } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["initialNavigation"],
      };
      useAppStore.setState({ conversationId: "conv-detached-win", workingDirectory: "C:/browser" });
      runtimeMocks.list.mockResolvedValueOnce([]);
      runtimeMocks.navigate.mockResolvedValueOnce({
        id: "tab-live-1",
        conversationId: "conv-detached-win",
        type: "updated",
        url: "https://media.example/watch",
        title: "Audio Site",
        loading: false,
        canGoBack: true,
        canGoForward: false,
      });
      render(<BrowserPanel />);
      act(() => {
        openWebInBrowser("https://media.example/watch", { conversationId: "conv-detached-win", targetId: "tab-live-1" });
      });
      await screen.findByRole("tab", { name: "Audio Site" });
      expect(runtimeMocks.navigate).toHaveBeenCalledWith("conv-detached-win", "tab-live-1", "https://media.example/watch");

      const pinBtn = document.querySelector<HTMLButtonElement>('[data-browser-always-on-top="true"]')!;
      expect(pinBtn.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(pinBtn);
      await waitFor(() => expect(setAlwaysOnTop).toHaveBeenCalledWith(true));
      expect(pinBtn.getAttribute("aria-pressed")).toBe("true");

      const restoreBtn = await waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>('[data-browser-move-to-sidebar="true"]');
        expect(button).not.toBeNull();
        return button!;
      });
      fireEvent.click(restoreBtn);
      await waitFor(() => expect(restoreDetachedTarget).toHaveBeenCalledWith({
        viewId: "tab-live-1",
        url: "https://media.example/watch",
        conversationId: "conv-detached-win",
        closeWindow: true,
        requireTransfer: true,
      }));
    } finally {
      runtimeMocks.windowControls.current = null;
      runtimeMocks.setAudioMuted.current = null;
      delete window.__MINICODE_RUNTIME__;
    }
  });
});
