/* @vitest-environment jsdom */
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { __resetOpenWebInBrowserForTests, createManualBrowserTabId, openWebInBrowser, isPreviewableHttpUrl, isBackgroundBrowserPage,
  projectBrowserRequestEvent, subscribeBrowserRequests, transferDraftBrowserRequests } from "./open-web-in-browser";
import { readBrowserWorkbench, writeBrowserWorkbench } from "../stores/browser-workbench";
import type { EmbeddedBrowserState } from "../desktop/runtime";

const native = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn() }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), isDesktop: () => true,
  embeddedBrowserNavigate: native.navigate, embeddedBrowserClose: native.close }));

const page = (conversationId: string, id: string, url = "https://example.test/"): EmbeddedBrowserState => ({
  conversationId, id, url, type: "updated", title: "Actual native page", loading: false, canGoBack: false, canGoForward: false,
});
const deferred = () => {
  let resolve!: (value: EmbeddedBrowserState) => void;
  const promise = new Promise<EmbeddedBrowserState>(done => { resolve = done; });
  return { promise, resolve };
};

beforeEach(() => {
  __resetOpenWebInBrowserForTests();
  native.navigate.mockReset().mockImplementation(async (owner: string, id: string, url: string) => page(owner, id, url));
  native.close.mockReset().mockResolvedValue(true);
  useAppStore.setState({ conversationId: "owner", pendingConversationSwitchId: null, draft: "Keep authored draft",
    rightPanelOpen: false, rightStackTab: "tasks", rightStackTabLocked: false });
});
afterEach(() => {
  __resetOpenWebInBrowserForTests();
  for (const key of Object.keys(localStorage)) if (key.startsWith("minicode.browserWorkbench:")) localStorage.removeItem(key);
  document.querySelectorAll("[data-browser-focus-fixture]").forEach(element => element.remove());
});

describe("actual browser request input owner", () => {
  it("never queues a credential-bearing model link", () => {
    const requests: unknown[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request));
    expect(isPreviewableHttpUrl("https://user:password@example.test")).toBe(false);
    expect(openWebInBrowser("https://user:password@example.test")).toBe(false);
    expect(requests).toEqual([]);
    unsubscribe();
  });

  it("retains distinct conversation owners when opening the same URL", () => {
    const requests: Array<{ conversationId: string }> = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request));
    expect(openWebInBrowser("https://example.test")).toBe(true);
    useAppStore.setState({ conversationId: "second" });
    expect(openWebInBrowser("https://example.test")).toBe(true);
    expect(requests.map((request) => request.conversationId)).toEqual(["owner", "second"]);
    unsubscribe();
  });

  it("creates a background page without a mounted panel and preserves empty selection through early native events", async () => {
    const loading = deferred();
    native.navigate.mockReturnValueOnce(loading.promise);
    const requests: Array<{ phase: string; target: EmbeddedBrowserState }> = [];
    subscribeBrowserRequests(request => { if (request.kind === "background") requests.push({ phase: request.phase, target: { ...request.target } }); });
    const focus = document.createElement("input");
    focus.dataset.browserFocusFixture = "true";
    document.body.appendChild(focus);
    focus.focus();
    expect(openWebInBrowser("https://example.test/", { conversationId: "owner", disposition: "new-background-tab" })).toBe(true);
    const target = requests[0].target;
    expect(isBackgroundBrowserPage(target)).toBe(true);
    expect(readBrowserWorkbench("owner")?.activeId).toBe("");
    await vi.waitFor(() => expect(native.navigate).toHaveBeenCalledExactlyOnceWith("owner", target.id, "https://example.test/"));
    projectBrowserRequestEvent({ ...page("owner", target.id), type: "loading", loading: true });
    expect(readBrowserWorkbench("owner")?.activeId).toBe("");
    loading.resolve(page("owner", target.id));
    await vi.waitFor(() => expect(requests.at(-1)?.phase).toBe("ready"));
    expect(readBrowserWorkbench("owner")?.tabs).toHaveLength(1);
    expect(readBrowserWorkbench("owner")?.activeId).toBe("");
    expect(document.activeElement).toBe(focus);
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightStackTab: "tasks", draft: "Keep authored draft" });
    projectBrowserRequestEvent({ ...page("owner", target.id), type: "closed" });
    expect(isBackgroundBrowserPage(target)).toBe(false);
    const replay: unknown[] = [];
    subscribeBrowserRequests(request => replay.push(request));
    expect(replay).toEqual([]);
  });

  it("preserves the original blank tab, unsent address and layout instead of reusing it for a background link", async () => {
    writeBrowserWorkbench("owner", { activeId: "original-blank", tabs: [
      { id: "original-blank", title: "Blank", url: "", draftUrl: "unfinished address" },
    ], layout: { rightPanelOpen: false, rightPanelExpanded: false, rightStackTab: "tasks", rightStackTabLocked: true } });
    let target!: EmbeddedBrowserState;
    subscribeBrowserRequests(request => { if (request.kind === "background") target = request.target; });
    openWebInBrowser("https://example.test/", { disposition: "new-background-tab" });
    await vi.waitFor(() => expect(native.navigate).toHaveBeenCalledTimes(1));
    projectBrowserRequestEvent({ ...page("owner", target.id), type: "loading", loading: true });
    expect(readBrowserWorkbench("owner")).toMatchObject({ activeId: "original-blank",
      tabs: [{ id: "original-blank", url: "", draftUrl: "unfinished address" }, { id: target.id }],
      layout: { rightPanelOpen: false, rightStackTab: "tasks", rightStackTabLocked: true } });
    expect(target.id).not.toBe("original-blank");
  });

  it("keeps repeated middle links as distinct native pages and repeated Shift-middle requests as distinct foreground tabs", async () => {
    const backgroundIds: string[] = [], foregroundIds: string[] = [];
    subscribeBrowserRequests(request => {
      if (request.kind === "background" && request.phase === "pending") backgroundIds.push(request.target.id);
      if (request.kind === "open" && request.targetId) foregroundIds.push(request.targetId);
    });
    openWebInBrowser("https://example.test/", { disposition: "new-background-tab" });
    openWebInBrowser("https://example.test/", { disposition: "new-background-tab" });
    await vi.waitFor(() => expect(native.navigate).toHaveBeenCalledTimes(2));
    openWebInBrowser("https://example.test/", { disposition: "new-tab" });
    openWebInBrowser("https://example.test/", { disposition: "new-tab" });
    expect(new Set([...backgroundIds, ...foregroundIds]).size).toBe(4);
    expect(backgroundIds).toHaveLength(2);
    expect(foregroundIds).toHaveLength(2);
    expect(native.navigate).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().rightStackTab).toBe("browser");
  });

  it.each([false, true])("rejects a captured owner after switch pending=%s without queuing or navigating", pending => {
    useAppStore.setState({ conversationId: pending ? "owner" : "other", pendingConversationSwitchId: pending ? "other" : null });
    const requests: unknown[] = [];
    subscribeBrowserRequests(request => requests.push(request));
    expect(openWebInBrowser("https://example.test/", { conversationId: "owner", disposition: "new-background-tab" })).toBe(false);
    expect(requests).toEqual([]);
    expect(native.navigate).not.toHaveBeenCalled();
  });

  it.each(["new-tab", "new-background-tab"] as const)("rejects a disposition-only %s request while its conversation switch is pending", disposition => {
    useAppStore.setState({ pendingConversationSwitchId: "other" });
    const requests: unknown[] = [];
    const unsubscribe = subscribeBrowserRequests(request => requests.push(request));
    expect(openWebInBrowser("https://example.test/", { disposition })).toBe(false);
    expect(requests).toEqual([]);
    expect(native.navigate).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightStackTab: "tasks", draft: "Keep authored draft" });
    unsubscribe();
  });

  it("retires failed background navigation, its own native page, queued request and owner marker", async () => {
    native.navigate.mockRejectedValueOnce(new Error("Native navigation rejected"));
    let target!: EmbeddedBrowserState;
    subscribeBrowserRequests(request => { if (request.kind === "background") target = request.target; });
    openWebInBrowser("https://example.test/", { disposition: "new-background-tab" });
    await vi.waitFor(() => expect(native.close).toHaveBeenCalledExactlyOnceWith("owner", target.id));
    await vi.waitFor(() => expect(isBackgroundBrowserPage(target)).toBe(false));
    expect(readBrowserWorkbench("owner")).toMatchObject({ activeId: "", tabs: [] });
    const replay: unknown[] = [];
    subscribeBrowserRequests(request => replay.push(request));
    expect(replay).toEqual([]);
    expect(useAppStore.getState().rightStackTab).toBe("tasks");
  });

  it("does not resurrect a closed background target when its navigation response arrives late", async () => {
    const loading = deferred();
    native.navigate.mockReturnValueOnce(loading.promise);
    const phases: string[] = [];
    let target!: EmbeddedBrowserState;
    subscribeBrowserRequests(request => { if (request.kind === "background") { target = request.target; phases.push(request.phase); } });
    openWebInBrowser("https://example.test/", { disposition: "new-background-tab" });
    await vi.waitFor(() => expect(native.navigate).toHaveBeenCalledTimes(1));
    projectBrowserRequestEvent({ ...page("owner", target.id), type: "closed" });
    loading.resolve(page("owner", target.id));
    await Promise.resolve();
    await Promise.resolve();
    expect(phases).toEqual(["pending"]);
    expect(isBackgroundBrowserPage(target)).toBe(false);
    expect(readBrowserWorkbench("owner")).toMatchObject({ activeId: "", tabs: [] });
  });

  it("migrates the same background id and pending completion to its adopted owner, then cleans it on close", async () => {
    const loading = deferred();
    native.navigate.mockReturnValueOnce(loading.promise);
    let target!: EmbeddedBrowserState;
    subscribeBrowserRequests(request => { if (request.kind === "background") target = request.target; });
    openWebInBrowser("https://example.test/", { disposition: "new-background-tab" });
    await vi.waitFor(() => expect(native.navigate).toHaveBeenCalledTimes(1));
    const id = target.id;
    transferDraftBrowserRequests("owner", "adopted-owner");
    expect(isBackgroundBrowserPage({ id, conversationId: "owner" })).toBe(false);
    expect(isBackgroundBrowserPage({ id, conversationId: "adopted-owner" })).toBe(true);
    loading.resolve(page("adopted-owner", id));
    await vi.waitFor(() => expect(target.conversationId).toBe("adopted-owner"));
    const replay: Array<{ conversationId: string }> = [];
    subscribeBrowserRequests(request => replay.push(request));
    expect(replay).toEqual([expect.objectContaining({ conversationId: "adopted-owner" })]);
    projectBrowserRequestEvent({ ...page("adopted-owner", id), type: "closed" });
    expect(isBackgroundBrowserPage({ id, conversationId: "adopted-owner" })).toBe(false);
    const afterClose: unknown[] = [];
    subscribeBrowserRequests(request => afterClose.push(request));
    expect(afterClose).toEqual([]);
  });

  it("D-BROWSER-MODIFIER-TAB-ID-REJECTED: generates foreground/background tab IDs accepted by real desktop assertViewId", async () => {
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

    expect(desktopManager.ID_PATTERN.test(createManualBrowserTabId())).toBe(true);
    expect(() => desktopManager.assertViewId(`manual:${crypto.randomUUID()}`)).toThrow("Invalid embedded browser tab id.");

    const backgroundIds: string[] = [];
    const foregroundIds: string[] = [];
    const unsubscribe = subscribeBrowserRequests(request => {
      if (request.kind === "background" && request.phase === "pending") backgroundIds.push(request.target.id);
      if (request.kind === "open" && request.targetId) foregroundIds.push(request.targetId);
    });
    try {
      expect(openWebInBrowser("https://example.test/page-b", { disposition: "new-background-tab" })).toBe(true);
      await vi.waitFor(() => expect(native.navigate).toHaveBeenCalledTimes(1));
      expect(openWebInBrowser("https://example.test/page-b", { disposition: "new-tab" })).toBe(true);
      expect(backgroundIds).toHaveLength(1);
      expect(foregroundIds).toHaveLength(1);
      for (const id of [...backgroundIds, ...foregroundIds]) {
        expect(desktopManager.ID_PATTERN.test(id)).toBe(true);
        expect(desktopManager.assertViewId(id)).toBe(id);
      }
      expect(native.navigate).toHaveBeenCalledWith("owner", backgroundIds[0], "https://example.test/page-b");
    } finally {
      unsubscribe();
    }
  });
});
