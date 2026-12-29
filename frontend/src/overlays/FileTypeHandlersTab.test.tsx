/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { FileTypeHandlersTab } from "./FileTypeHandlersTab";
import { BrowserPluginLinks } from "./BrowserPluginLinks";
import * as toast from "./ToastContainer";
import { SettingsCenter } from "./SettingsCenter";
import {
  BUILT_IN_VIEWER_SELECTION,
  enqueueSerializedPreferenceWrite,
  matchDeepLinkPattern,
  matchingFileViewers,
  MCP_DEEP_LINK_SERVER_PREFIX,
  pluginLinkGroups,
  pluginLinkPreferenceKey,
  pluginViewerIdentity,
  preferredViewerStorageKey,
  resolvePreferredFileViewer,
  resolvePreferredUrlViewer,
  type PluginFileViewer,
  type PluginUrlViewerServer,
  type PluginViewerCatalog,
} from "../lib/plugin-viewer-preferences";
import {
  clearPluginViewerCatalogCache,
  savePreferredFileViewer,
} from "../lib/plugin-viewer-store";
import { openPreferredFile, openPreferredWebLink, tryOpenWithPluginFileViewer } from "../lib/open-preferred-target";
import { useMcpAppSurfaces } from "../chat/mcp-apps/app-surfaces";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { useViewerSettingsAvailability } from "../hooks/usePluginViewerCatalog";
import * as ws from "../hooks/useWebSocket";

function BrowserPluginLinksPane() {
  const { pluginLinks } = useViewerSettingsAvailability({
    active: true, hostId: "local", probeFiles: false, probeLinks: true,
  });
  return <BrowserPluginLinks groups={pluginLinks} />;
}

const ALPHA_VIEWER: PluginFileViewer = {
  hostId: "local",
  server: "sheet-alpha",
  serverTitle: "Sheet Alpha",
  tool: { name: "open_sheet", title: "Sheet Alpha" },
  resourceUri: "ui://sheet-alpha/viewer.html",
  pluginId: "plugin.sheet-alpha",
  title: "Sheet Alpha",
  extensions: ["csv", "tsv"],
};

const BETA_VIEWER: PluginFileViewer = {
  hostId: "local",
  server: "sheet-beta",
  serverTitle: "Sheet Beta",
  tool: { name: "open_table", title: "Sheet Beta" },
  resourceUri: "ui://sheet-beta/viewer.html",
  pluginId: "plugin.sheet-beta",
  title: "Sheet Beta",
  extensions: ["csv"],
};

const REMOTE_VIEWER: PluginFileViewer = {
  hostId: "ssh:box-1",
  server: "remote-csv",
  serverTitle: "Remote CSV",
  tool: { name: "open_remote", title: "Remote CSV" },
  resourceUri: "ui://remote-csv/viewer.html",
  pluginId: "plugin.remote-csv",
  title: "Remote CSV",
  extensions: ["csv", "parquet"],
};

const URL_VIEWER_A: PluginUrlViewerServer = {
  hostId: "local",
  server: "owned-app",
  serverKey: '["owned-app"]',
  serverTitle: "Owned App",
  tool: { name: "open_link", title: "Owned App" },
  resourceUri: "ui://owned-app/index.html",
  pluginId: "plugin.owned-app",
  title: "Owned App",
  patterns: ["https://owned.invalid/*"],
};

const URL_VIEWER_B: PluginUrlViewerServer = {
  hostId: "local",
  server: "owned-alt",
  serverKey: '["owned-alt"]',
  serverTitle: "Owned Alt",
  tool: { name: "open_alt", title: "Owned Alt" },
  resourceUri: "ui://owned-alt/index.html",
  pluginId: "plugin.owned-alt",
  title: "Owned Alt",
  patterns: ["https://owned.invalid/*"],
};

function createDesktopStub(options?: {
  hosts?: Array<{ id: string; displayName: string; kind: "local" | "ssh" | "wsl" }>;
  settings?: {
    listHosts?: unknown;
  };
  catalogs?: Record<
    string,
    PluginViewerCatalog | ((payload?: Record<string, unknown>) => Promise<PluginViewerCatalog>)
  >;
  initialPreferredViewers?: Record<string, string>;
  initialPreferredUrlViewers?: Record<string, string>;
  failSetOnce?: boolean;
  openPreferredPath?: ReturnType<typeof vi.fn>;
  openExternal?: ReturnType<typeof vi.fn>;
  openViewerHandler?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
}) {
  let prefs: Record<string, unknown> = {
    fileOpenTarget: "minicode",
    fileOpenTargetPerPath: {},
    urlOpenTarget: "external-browser",
    localUrlOpenTarget: "in-app-browser",
    externalBrowserLinkShortcut: "primary",
    preferredViewers: { ...(options?.initialPreferredViewers ?? {}) },
    preferredUrlViewers: { ...(options?.initialPreferredUrlViewers ?? {}) },
  };
  let failSet = Boolean(options?.failSetOnce);
  const listeners = new Set<(next: Record<string, unknown>) => void>();
  const openPreferredPath =
    options?.openPreferredPath ?? vi.fn(async (p: string) => ({ openInEditor: false, path: p }));
  const openExternal = options?.openExternal ?? vi.fn(async () => undefined);
  const settingsRequests: Array<{ hostId: string; action: string; payload: unknown }> = [];

  const stub = {
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    windowControls: {
      listFontFamilies: vi.fn(async () => []),
      listFonts: vi.fn(async () => []),
      getAppearance: vi.fn(async () => ({ supportsTranslucency: false, opaque: true, theme: "dark" })),
      onAppearanceChanged: vi.fn(() => () => {}),
      onStateChanged: vi.fn(() => () => {}),
    },
    preferences: {
      getTargets: vi.fn(async () => ({ fileOpenTargets: [], terminalShellTargets: [] })),
      getOpenSourceLicenses: vi.fn(async () => ""),
      getStartupStatus: vi.fn(async () => false),
      getDockIconPreviews: vi.fn(async () => null),
      get: vi.fn(async () => ({
        ...prefs,
        preferredViewers: { ...(prefs.preferredViewers as Record<string, string>) },
        preferredUrlViewers: { ...(prefs.preferredUrlViewers as Record<string, string>) },
      })),
      set: vi.fn(async (patch: Record<string, unknown>) => {
        if (failSet) {
          failSet = false;
          throw new Error("disk full");
        }
        prefs = { ...prefs, ...patch };
        const snapshot = {
          ...prefs,
          preferredViewers: { ...(prefs.preferredViewers as Record<string, string>) },
          preferredUrlViewers: { ...(prefs.preferredUrlViewers as Record<string, string>) },
        };
        for (const cb of listeners) cb(snapshot);
        return snapshot;
      }),
      onChanged: vi.fn((cb: (next: Record<string, unknown>) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      }),
    },
    settings: {
      listHosts: vi.fn(async () =>
        options?.hosts ?? [{ id: "local", displayName: "Local", kind: "local" as const }],
      ),
      request: vi.fn(async (hostId: string, action: string, payload?: unknown) => {
        settingsRequests.push({ hostId, action, payload });
        if (action === "read-viewer-catalog") {
          const entry = options?.catalogs?.[hostId];
          if (typeof entry === "function") return await entry((payload ?? {}) as Record<string, unknown>);
          return entry ?? { hostId, fileViewers: [], urlViewers: [] };
        }
        if (action === "open-plugin-viewer") {
          if (options?.openViewerHandler) {
            return await options.openViewerHandler((payload ?? {}) as Record<string, unknown>);
          }
          const req = (payload ?? {}) as Record<string, unknown>;
          return {
            id: `inv-${String(req.server)}-${String(req.tool)}`,
            server: String(req.server),
            tool: String(req.tool),
            resourceUri: String(req.resource_uri),
            displayMode: "inline",
            title: String(req.tool),
            readOnly: false,
          };
        }
        return {};
      }),
    },
    openPreferredPath,
    openExternal,
  };

  (window as unknown as { __MINICODE_RUNTIME__?: { desktop?: unknown } }).__MINICODE_RUNTIME__ = {
    desktop: stub,
  };
  return {
    stub,
    settingsRequests,
    openPreferredPath,
    openExternal,
    getPrefs: () => prefs,
  };
}

beforeEach(() => {
  clearPluginViewerCatalogCache();
  window.localStorage.clear();
  useMcpAppSurfaces.setState({ entries: [], fileRequests: [] });
  useSettingsHostStore.setState({
    selectedHostId: "local",
    hosts: [{ id: "local", displayName: "Local", kind: "local" }],
    error: "",
  });
  useAppStore.setState({
    conversationId: "conv-1",
    workingDirectory: "/workspace",
    settingsOpen: false,
    settingsTab: "general",
    pendingConversationSwitchId: null,
  });
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { __MINICODE_RUNTIME__?: unknown }).__MINICODE_RUNTIME__;
  vi.restoreAllMocks();
});

describe("plugin viewer preferences core logic", () => {
  it("groups only matching bound origins by host and plugin, without adding associations", () => {
    const viewer = { ...URL_VIEWER_A, patterns: ["https://owned.invalid/*", "http://other.invalid:8800/*"] };
    const standalone = { ...viewer, pluginId: null };
    expect(pluginLinkPreferenceKey(standalone)).toBe(
      'mcp-plugin-links:{"hostId":"local","serverName":"owned-app","projectConfigScope":null}',
    );
    const valid = {
      [MCP_DEEP_LINK_SERVER_PREFIX + "https://owned.invalid"]: viewer.serverKey,
      [MCP_DEEP_LINK_SERVER_PREFIX + "http://other.invalid:8800"]: viewer.serverKey,
    };
    const extra = {
      [MCP_DEEP_LINK_SERVER_PREFIX + "https://owned.invalid/path"]: viewer.serverKey,
      [MCP_DEEP_LINK_SERVER_PREFIX + "https://somewhere.invalid"]: viewer.serverKey,
      [MCP_DEEP_LINK_SERVER_PREFIX + "not a url"]: viewer.serverKey,
    };
    const catalog = { hostId: "local", fileViewers: [], urlViewers: [viewer, viewer, { ...viewer, hostId: "remote" }] };
    expect(pluginLinkGroups(catalog, extra)).toEqual([]);
    expect(pluginLinkGroups(catalog, { ...valid, ...extra })).toEqual([{
      key: 'mcp-plugin-links:["local","plugin.owned-app"]', viewer, sites: ["http://other.invalid:8800", "owned.invalid"],
    }]);
  });

  it("matches longest compound extension before shorter suffix and validates installed identity", () => {
    const gzViewer: PluginFileViewer = { ...ALPHA_VIEWER, server: "gz", extensions: ["gz"] };
    const tarGzViewer: PluginFileViewer = { ...BETA_VIEWER, server: "targz", extensions: ["tar.gz"] };
    const matched = matchingFileViewers("/tmp/archive.tar.gz", [gzViewer, tarGzViewer]);
    expect(matched.map((v) => v.server)).toEqual(["targz", "gz"]);

    const prefs = {
      [preferredViewerStorageKey("local", "tar.gz")]: pluginViewerIdentity(tarGzViewer),
      [preferredViewerStorageKey("local", "gz")]: BUILT_IN_VIEWER_SELECTION,
    };
    expect(resolvePreferredFileViewer("local", "/tmp/archive.tar.gz", matched, prefs)).toBe(
      pluginViewerIdentity(tarGzViewer),
    );
    // If the compound viewer is uninstalled, falls through to the next matching suffix (.gz -> default).
    expect(resolvePreferredFileViewer("local", "/tmp/archive.tar.gz", [gzViewer], prefs)).toBe(
      BUILT_IN_VIEWER_SELECTION,
    );
  });

  it("serializes concurrent preference writes so parallel updates merge cleanly", async () => {
    let stored: Record<string, string> = {};
    const owner = {};
    const write = (key: string, value: string, delayMs: number) =>
      enqueueSerializedPreferenceWrite(owner, async () => {
        const snapshot = { ...stored };
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        stored = { ...snapshot, [key]: value };
      });

    await Promise.all([write("a", "1", 20), write("b", "2", 5), write("c", "3", 1)]);
    expect(stored).toEqual({ a: "1", b: "2", c: "3" });
  });

  it("matches deep-link URL patterns in both url and origin modes", () => {
    expect(matchDeepLinkPattern("https://owned.invalid/*", "https://owned.invalid", "origin")).toBe(true);
    expect(matchDeepLinkPattern("https://owned.invalid/*", "https://other.invalid", "origin")).toBe(false);
    expect(matchDeepLinkPattern("https://owned.invalid/docs/*", "https://owned.invalid/docs/123", "url")).toBe(true);
    expect(matchDeepLinkPattern("https://owned.invalid/docs/*", "https://owned.invalid/home", "url")).toBe(false);

    const urlPrefs = {
      [`${MCP_DEEP_LINK_SERVER_PREFIX}https://owned.invalid`]: URL_VIEWER_A.serverKey,
    };
    expect(resolvePreferredUrlViewer("https://owned.invalid/item/1", [URL_VIEWER_A], urlPrefs)?.viewer.server).toBe(
      "owned-app",
    );
    // Uninstalled server returns null instead of silently switching to another plugin.
    expect(resolvePreferredUrlViewer("https://owned.invalid/item/1", [URL_VIEWER_B], urlPrefs)).toBeNull();
  });
});

describe("FileTypeHandlersTab UI & persistence", () => {
  it("shows the plugin glyph only in the sorted radio options, including after a failed save", async () => {
    createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [BETA_VIEWER, ALPHA_VIEWER], urlViewers: [] } },
      failSetOnce: true,
    });
    render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    const trigger = await screen.findByRole("button", { name: /^选择 .csv 文件的查看器/ });
    fireEvent.click(trigger);
    const choices = await screen.findAllByRole("menuitemradio");
    expect(choices.map(choice => choice.textContent)).toEqual(["内置", "Sheet Alpha", "Sheet Beta"]);
    expect(choices.map(choice => choice.querySelector(".mc-select-option-icon svg")?.getAttribute("width")))
      .toEqual([undefined, "16", "16"]);
    fireEvent.click(choices[1]);
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(trigger.querySelector(".mc-select-option-icon")).toBeNull();
    fireEvent.click(trigger);
    const selected = await screen.findByRole("menuitemradio", { name: "Sheet Alpha", checked: true });
    expect(selected.querySelector(".mc-select-option-icon svg")).toBeTruthy();
  });

  it("retries a failed file preference when its checked menu item is selected again", async () => {
    const { stub, getPrefs } = createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] } },
      failSetOnce: true,
    });
    render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    const trigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sheet Alpha" }));
    await screen.findByRole("alert");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sheet Alpha", checked: true }));
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(stub.preferences.set).toHaveBeenCalledTimes(2));
    expect(getPrefs().preferredViewers).toEqual({ [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER) });
  });

  it("keeps an unavailable compound extension independent from its shorter suffix in Settings", async () => {
    const csv = preferredViewerStorageKey("local", "csv");
    const compound = preferredViewerStorageKey("local", "data.csv");
    const { getPrefs } = createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] } },
      initialPreferredViewers: { [csv]: "default", [compound]: pluginViewerIdentity(BETA_VIEWER) },
    });
    render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    const trigger = await screen.findByRole("button", { name: /^选择 \.data\.csv 文件的查看器/ });
    expect(trigger.textContent).toContain("未设置");
    expect(screen.getByRole("button", { name: /^选择 \.csv 文件的查看器/ }).textContent).toContain("内置");
    // File opening still walks suffixes. The row must let us explicitly replace the missing plugin.
    expect(resolvePreferredFileViewer("local", "report.data.csv", [ALPHA_VIEWER], getPrefs().preferredViewers as Record<string, string>)).toBe("default");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(1099, 219.875, 83, 28));
    fireEvent.click(trigger);
    const builtIn = await screen.findByRole("menuitemradio", { name: "内置" });
    expect(builtIn.getAttribute("aria-checked")).toBe("false");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    const menu = screen.getByRole("menu");
    expect(menu.contains(builtIn)).toBe(true);
    expect(menu.style.margin).toBe("1px");
    expect(menu.style.maxHeight).toBe(`${window.innerHeight - trigger.getBoundingClientRect().bottom - 12}px`);
    expect(menu.style.position).toBe("static");
    expect(menu.parentElement?.style.transform).toMatch(/^translate\(/);
    fireEvent.click(builtIn);
    await waitFor(() => expect(getPrefs().preferredViewers).toEqual({ [csv]: "default", [compound]: "default" }));
  });

  it("refreshes a draft's open menu only for live MCP changes in its own scope", async () => {
    const { activeConversationDraftId, conversationId, workingDirectory } = useAppStore.getState();
    useAppStore.setState({ activeConversationDraftId: "draft", conversationId: null, workingDirectory: "" });
    let viewers = [ALPHA_VIEWER];
    const load = vi.fn(async () => ({ hostId: "local", fileViewers: viewers, urlViewers: [] }));
    const { stub } = createDesktopStub({ catalogs: { local: load },
      initialPreferredViewers: { [preferredViewerStorageKey("local", "csv")]: "default" } });
    const listeners = new Set<(data: unknown) => void>();
    vi.spyOn(ws, "subscribeWebSocketEvents").mockImplementation(listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });
    const emit = (patch: Record<string, unknown>) => act(() => {
      for (const listener of listeners) listener({ type: "command.result", command: "mcp.restart",
        level: "info", workspace_root: "", conversation_id: "", ...patch });
    });
    const panel = render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    try {
      fireEvent.click(await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ }));
      const alpha = await screen.findByRole("menuitemradio", { name: "Sheet Alpha" });
      act(() => alpha.focus());
      viewers = [];
      emit({ workspace_root: "/other" });
      emit({ conversation_id: "old" });
      emit({ replayed: true });
      emit({ command: "mcp.list" });
      emit({ level: "error" });
      expect(load).toHaveBeenCalledTimes(1);
      emit({});
      await waitFor(() => expect(alpha.isConnected).toBe(false));
      expect(document.activeElement).toBe(document.body);
      expect(screen.getByRole("menuitemradio", { name: "内置" })).toBeTruthy();
      viewers = [BETA_VIEWER];
      emit({ command: "mcp.add" });
      expect(await screen.findByRole("menuitemradio", { name: "Sheet Beta" })).toBeTruthy();
      viewers = [];
      load.mockRejectedValueOnce(new Error("registry offline"));
      emit({ command: "mcp.remove" });
      expect((await screen.findByRole("alert")).textContent).toContain("文件处理程序加载失败");
      expect(screen.queryByRole("menuitemradio", { name: "Sheet Beta" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
      expect(stub.preferences.set).not.toHaveBeenCalled();
    } finally {
      panel.unmount();
      useAppStore.setState({ activeConversationDraftId, conversationId, workingDirectory });
    }
    expect(listeners.size).toBe(0);
  });

  it("keeps the open menu usable when an MCP registry refresh removes the focused viewer", async () => {
    const previous = useAppStore.getState().runtimeCapabilities;
    let viewers = [ALPHA_VIEWER, BETA_VIEWER];
    const { stub } = createDesktopStub({
      catalogs: { local: async () => ({ hostId: "local", fileViewers: viewers, urlViewers: [] }) },
    });
    const panel = render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    try {
      const trigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
      fireEvent.keyDown(trigger, { key: "ArrowDown" });
      const alpha = await screen.findByRole("menuitemradio", { name: "Sheet Alpha" });
      act(() => alpha.focus());
      expect(document.activeElement).toBe(alpha);
      viewers = [BETA_VIEWER];
      act(() => useAppStore.setState({ runtimeCapabilities: {
        ...previous, mcp_registry_version: (previous?.mcp_registry_version ?? 0) + 1,
      } }));
      await waitFor(() => expect(alpha.isConnected).toBe(false));
      expect(document.activeElement).toBe(document.body);
      expect(screen.getByRole("menuitemradio", { name: "Sheet Beta" })).toBeTruthy();
      expect(stub.preferences.set).not.toHaveBeenCalled();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      panel.unmount();
      useAppStore.setState({ runtimeCapabilities: previous });
    }
  });

  it("keeps a failed viewer catalog on retry but clears the failure for a new workspace", async () => {
    let complete!: (value: PluginViewerCatalog) => void;
    const request = new Promise<PluginViewerCatalog>(resolve => { complete = resolve; });
    const load = vi.fn(async (_payload?: Record<string, unknown>) => request)
      .mockRejectedValueOnce(new Error("offline"));
    createDesktopStub({
      catalogs: { local: load },
      initialPreferredViewers: { [preferredViewerStorageKey("local", "csv")]: "default" },
    });
    const panel = render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    try {
      const retry = await screen.findByRole("button", { name: "重试" });
      fireEvent.click(retry);
      await waitFor(() => expect(retry.getAttribute("aria-busy")).toBe("true"));
      expect(screen.getByRole("alert").textContent).toContain("文件处理程序加载失败");
      act(() => useAppStore.setState({ workingDirectory: "/work-b" }));
      await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ workspace_root: "/work-b" })));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
      expect(screen.getByRole("status").textContent).toContain("正在加载文件处理程序");
      await act(async () => complete({ hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] }));
      expect(await screen.findByText(".tsv")).toBeTruthy();
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      panel.unmount();
      useAppStore.setState({ workingDirectory: "/workspace" });
    }
  });

  it.each(["registry failure", "workspace change"])("isolates an open viewer menu through %s and recovery", async scenario => {
    const { runtimeCapabilities, workingDirectory } = useAppStore.getState();
    const catalog = (viewer: PluginFileViewer): PluginViewerCatalog => ({ hostId: "local", fileViewers: [viewer], urlViewers: [] });
    let resolve!: (value: PluginViewerCatalog) => void;
    let reject!: (reason: Error) => void;
    const pending = new Promise<PluginViewerCatalog>((ok, fail) => { resolve = ok; reject = fail; });
    const load = vi.fn(async (_payload?: Record<string, unknown>) => catalog(BETA_VIEWER))
      .mockResolvedValueOnce(catalog(ALPHA_VIEWER))
      .mockReturnValueOnce(pending);
    const { stub } = createDesktopStub({ catalogs: { local: load } });
    const panel = render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    try {
      fireEvent.click(await screen.findByRole("button", { name: /^选择 \.tsv 文件的查看器/ }));
      const alpha = await screen.findByRole("menuitemradio", { name: "Sheet Alpha" });
      if (scenario === "registry failure") {
        act(() => useAppStore.setState({ runtimeCapabilities: {
          ...runtimeCapabilities, mcp_registry_version: (runtimeCapabilities?.mcp_registry_version ?? 0) + 1,
        } }));
        await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
        expect(alpha.isConnected).toBe(true);
        await act(async () => reject(new Error("registry offline")));
        expect((await screen.findByRole("alert")).textContent).toContain("文件处理程序加载失败");
        expect(screen.queryByText(".tsv")).toBeNull();
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "重试" }));
      } else {
        act(() => useAppStore.setState({ workingDirectory: "/work-b" }));
        await waitFor(() => expect(load).toHaveBeenCalledWith(expect.objectContaining({ workspace_root: "/work-b" })));
        expect(screen.queryByText(".tsv")).toBeNull();
        expect(screen.queryByRole("menu")).toBeNull();
        await act(async () => resolve(catalog(BETA_VIEWER)));
      }
      fireEvent.click(await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ }));
      expect(await screen.findByRole("menuitemradio", { name: "Sheet Beta" })).toBeTruthy();
      expect(screen.queryByRole("menuitemradio", { name: "Sheet Alpha" })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(stub.preferences.set).not.toHaveBeenCalled();
    } finally {
      panel.unmount();
      useAppStore.setState({ runtimeCapabilities, workingDirectory });
    }
  });

  it("does not replace a newer desktop change with the late initial preference snapshot", async () => {
    const { stub } = createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER, BETA_VIEWER], urlViewers: [] } },
      initialPreferredViewers: { [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER) },
    });
    const previous = await stub.preferences.get();
    let release!: () => void;
    stub.preferences.get.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(previous); }));
    render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    const trigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
    await act(async () => { await stub.preferences.set({ preferredViewers: {
      [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(BETA_VIEWER),
    } }); });
    expect(trigger.textContent).toContain("Sheet Beta");
    await act(async () => release());
    expect(trigger.textContent).toContain("Sheet Beta");
  });

  it("retains the failed row and its busy retry while an in-flight retry can be superseded", async () => {
    const { stub, getPrefs } = createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER, BETA_VIEWER], urlViewers: [] } },
      failSetOnce: true,
    });
    render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
    const trigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sheet Alpha" }));
    const retry = await screen.findByRole("button", { name: "重试" });
    let rejectRetry!: () => void;
    stub.preferences.set.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectRetry = () => reject(new Error("retry failed"));
    }));
    fireEvent.click(retry);
    await waitFor(() => expect(rejectRetry).toBeDefined());
    try {
      expect(screen.getByRole("alert").textContent).toContain("未能保存您的文件处理程序偏好设置");
      expect(retry.getAttribute("aria-busy")).toBe("true");
      expect(retry.hasAttribute("disabled")).toBe(true);
      expect(retry.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(document.getElementById(retry.getAttribute("aria-describedby")!)?.textContent).toBe(".csv");
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sheet Beta" }));
      expect(trigger.textContent).toContain("Sheet Beta");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      await act(async () => rejectRetry());
    }
    await waitFor(() => expect(getPrefs().preferredViewers).toEqual({
      [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(BETA_VIEWER),
    }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(trigger.textContent).toContain("Sheet Beta");
  });

  it("shows the existing failure and retry state when web localStorage rejects a viewer preference write", async () => {
    const { stub } = createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] } },
    });
    stub.platformInfo.isDesktop = false;
    const originalSetItem = Storage.prototype.setItem;
    const storageWrite = vi.spyOn(Storage.prototype, "setItem");
    let rejectFirstViewerWrite = true;
    storageWrite.mockImplementation(function (key, value) {
      if (key === "minicode:preferredViewers" && rejectFirstViewerWrite) {
        rejectFirstViewerWrite = false;
        throw new DOMException("Storage quota exceeded", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    });

    render(
      <LanguageProvider locale="zh-CN">
        <FileTypeHandlersTab active />
      </LanguageProvider>,
    );

    const csvTrigger = await screen.findByRole("button", { name: /^选择 .csv 文件的查看器/ });
    fireEvent.click(csvTrigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sheet Alpha" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("未能保存您的文件处理程序偏好设置");
    expect(csvTrigger.textContent).toContain("Sheet Alpha");
    expect(window.localStorage.getItem("minicode:preferredViewers")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByText("未能保存您的文件处理程序偏好设置")).toBeNull());
    expect(JSON.parse(window.localStorage.getItem("minicode:preferredViewers") || "{}")).toEqual({
      [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER),
    });
  });

  it("supports choosing between two overlapping plugins and Built-in, persisting across remount", async () => {
    const { getPrefs } = createDesktopStub({
      catalogs: {
        local: { hostId: "local", fileViewers: [ALPHA_VIEWER, BETA_VIEWER], urlViewers: [] },
      },
    });

    const view = render(
      <LanguageProvider locale="zh-CN">
        <FileTypeHandlersTab active />
      </LanguageProvider>,
    );

    const csvTrigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
    expect(csvTrigger.textContent).toContain("未设置");

    // Pick Sheet Alpha
    fireEvent.click(csvTrigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sheet Alpha" }));
    await waitFor(() => expect(csvTrigger.textContent).toContain("Sheet Alpha"));
    expect((getPrefs().preferredViewers as Record<string, string>)[preferredViewerStorageKey("local", "csv")]).toBe(
      pluginViewerIdentity(ALPHA_VIEWER),
    );

    // Switch to Built-in
    fireEvent.click(csvTrigger);
    expect((await screen.findByRole("menuitemradio", { name: "Sheet Alpha" })).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "内置" }));
    await waitFor(() => expect(csvTrigger.textContent).toContain("内置"));

    // Remount and verify Built-in persisted
    view.unmount();
    render(
      <LanguageProvider locale="zh-CN">
        <FileTypeHandlersTab active />
      </LanguageProvider>,
    );
    const reloadedTrigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
    expect(reloadedTrigger.textContent).toContain("内置");
  });

  it("isolates preferences per host when switching hosts", async () => {
    createDesktopStub({
      hosts: [
        { id: "local", displayName: "Local", kind: "local" },
        { id: "ssh:box-1", displayName: "Box 1", kind: "ssh" },
      ],
      catalogs: {
        local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] },
        "ssh:box-1": { hostId: "ssh:box-1", fileViewers: [REMOTE_VIEWER], urlViewers: [] },
      },
      initialPreferredViewers: {
        [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER),
        [preferredViewerStorageKey("ssh:box-1", "csv")]: pluginViewerIdentity(REMOTE_VIEWER),
      },
    });

    render(
      <LanguageProvider locale="zh-CN">
        <FileTypeHandlersTab active />
      </LanguageProvider>,
    );

    const localCsv = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
    await waitFor(() => expect(localCsv.textContent).toContain("Sheet Alpha"));

    const hostSelect = screen.getByRole("button", { name: /^选择查看器主机/ });
    fireEvent.click(hostSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Box 1" }));

    await waitFor(() => {
      const remoteCsv = screen.getByRole("button", { name: /^选择 \.csv 文件的查看器/ });
      expect(remoteCsv.textContent).toContain("Remote CSV");
    });
    expect(screen.getByText(".parquet")).toBeTruthy();
  });

  it("shows Not set / Unavailable when saved plugin is uninstalled, and handles catalog error + retry", async () => {
    let attempts = 0;
    createDesktopStub({
      catalogs: {
        local: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("catalog offline");
          return { hostId: "local", fileViewers: [BETA_VIEWER], urlViewers: [URL_VIEWER_B] };
        },
      },
      initialPreferredViewers: {
        [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER),
      },
      initialPreferredUrlViewers: {
        [`${MCP_DEEP_LINK_SERVER_PREFIX}https://owned.invalid`]: URL_VIEWER_A.serverKey,
      },
    });

    render(
      <LanguageProvider locale="zh-CN">
        <FileTypeHandlersTab active />
      </LanguageProvider>,
    );

    // Catalog error banner appears with Retry
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("文件处理程序加载失败");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(screen.queryByText("文件处理程序加载失败")).toBeNull());
    // Saved Alpha plugin is not in reloaded catalog -> shows "未设置"
    expect(screen.getByRole("button", { name: /^选择 \.csv 文件的查看器/ }).textContent).toContain("未设置");
    // Saved Owned App server is not in reloaded catalog -> shows "不可用"
    expect(
      screen.getByRole("button", { name: /^选择 https:\/\/owned\.invalid 的 URL 查看器/ }).textContent,
    ).toContain("不可用");
  });

  it("retains attempted selection on save failure and recovers on Retry", async () => {
    const { getPrefs } = createDesktopStub({
      catalogs: {
        local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] },
      },
      failSetOnce: true,
    });

    render(
      <LanguageProvider locale="zh-CN">
        <FileTypeHandlersTab active />
      </LanguageProvider>,
    );

    const csvTrigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
    fireEvent.click(csvTrigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Sheet Alpha" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("未能保存您的文件处理程序偏好设置");
    // Attempted selection stays visible while in error state
    expect(csvTrigger.textContent).toContain("Sheet Alpha");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByText("未能保存您的文件处理程序偏好设置")).toBeNull());
    expect((getPrefs().preferredViewers as Record<string, string>)[preferredViewerStorageKey("local", "csv")]).toBe(
      pluginViewerIdentity(ALPHA_VIEWER),
    );
  });

  it("supports switching and removing saved URL origin viewers", async () => {
    const { getPrefs } = createDesktopStub({
      catalogs: {
        local: { hostId: "local", fileViewers: [], urlViewers: [URL_VIEWER_A, URL_VIEWER_B] },
      },
      initialPreferredUrlViewers: {
        [`${MCP_DEEP_LINK_SERVER_PREFIX}https://owned.invalid`]: URL_VIEWER_A.serverKey,
      },
    });

    render(
      <LanguageProvider locale="zh-CN">
        <FileTypeHandlersTab active />
      </LanguageProvider>,
    );

    const urlTrigger = await screen.findByRole("button", {
      name: /^选择 https:\/\/owned\.invalid 的 URL 查看器/,
    });
    await waitFor(() => expect(urlTrigger.textContent).toContain("Owned App"));

    fireEvent.click(urlTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "Owned Alt" }));
    await waitFor(() => expect(urlTrigger.textContent).toContain("Owned Alt"));
    expect(
      (getPrefs().preferredUrlViewers as Record<string, string>)[
        `${MCP_DEEP_LINK_SERVER_PREFIX}https://owned.invalid`
      ],
    ).toBe(URL_VIEWER_B.serverKey);

    fireEvent.click(screen.getByRole("button", { name: "移除 https://owned.invalid 的 URL 查看器" }));
    await waitFor(() => expect(screen.queryByText("https://owned.invalid")).toBeNull());
    expect(getPrefs().preferredUrlViewers).toEqual({});
  });
});

describe("Open-chain consumption for plugin file and URL viewers", () => {
  it("opens with the latest queued selection and returns to the committed viewer after a rejected replacement", async () => {
    const key = preferredViewerStorageKey("local", "csv");
    const { stub, settingsRequests, getPrefs } = createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER, BETA_VIEWER], urlViewers: [] } },
    });
    const save = stub.preferences.set.getMockImplementation()!;
    let release!: () => void, reject!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    stub.preferences.set.mockImplementationOnce(async patch => { await gate; return save(patch); })
      .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = () => fail(new Error("disk full")); }));
    const open = async () => {
      await openPreferredFile("/workspace/report.DATA.CSV", "/workspace");
      const req = settingsRequests.filter(entry => entry.action === "open-plugin-viewer").at(-1);
      return (req?.payload as { server?: string } | undefined)?.server;
    };
    const first = savePreferredFileViewer("local", "csv", pluginViewerIdentity(ALPHA_VIEWER));
    const before = await open();
    const second = savePreferredFileViewer("local", "csv", pluginViewerIdentity(BETA_VIEWER));
    const replaced = await open();
    release();
    await first;
    await waitFor(() => expect(reject).toBeDefined());
    const awaitingReplacement = await open();
    reject();
    await expect(second).rejects.toThrow("disk full");
    expect([before, replaced, awaitingReplacement, await open()]).toEqual([
      ALPHA_VIEWER.server, BETA_VIEWER.server, BETA_VIEWER.server, ALPHA_VIEWER.server,
    ]);
    expect(stub.openPreferredPath).not.toHaveBeenCalled();
    expect(getPrefs().preferredViewers).toEqual({ [key]: pluginViewerIdentity(ALPHA_VIEWER) });
    expect(stub.preferences.set.mock.calls[0][0].preferredViewers).toEqual(getPrefs().preferredViewers);
  });

  it("applies a pending Built-in override to just its host and exact suffix, never to another queued write", async () => {
    const key = preferredViewerStorageKey("local", "csv");
    const remoteKey = preferredViewerStorageKey("ssh:box-1", "csv");
    const initial = { [key]: pluginViewerIdentity(ALPHA_VIEWER), [remoteKey]: pluginViewerIdentity(REMOTE_VIEWER) };
    const { stub, getPrefs } = createDesktopStub({
      initialPreferredViewers: initial,
      catalogs: {
        local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] },
        "ssh:box-1": { hostId: "ssh:box-1", fileViewers: [REMOTE_VIEWER], urlViewers: [] },
      },
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const save = stub.preferences.set.getMockImplementation()!;
    stub.preferences.set.mockImplementationOnce(async patch => { await gate; return save(patch); });
    const first = savePreferredFileViewer("local", "tsv", BUILT_IN_VIEWER_SELECTION);
    const next = savePreferredFileViewer("local", "data.csv", BUILT_IN_VIEWER_SELECTION);
    try {
      const path = "/workspace/report.data.csv";
      expect(await tryOpenWithPluginFileViewer(path, "/workspace")).toBe(false);
      expect(await tryOpenWithPluginFileViewer("/workspace/file.csv", "/workspace")).toBe(true);
      expect(await tryOpenWithPluginFileViewer(path, "/workspace", { hostId: "ssh:box-1" })).toBe(true);
      expect(await tryOpenWithPluginFileViewer(path, "/workspace", { fileViewer: pluginViewerIdentity(ALPHA_VIEWER) })).toBe(true);
      expect(getPrefs().preferredViewers).toEqual(initial);
    } finally {
      release();
      await Promise.all([first, next]);
    }
    expect(stub.preferences.set.mock.calls[0][0].preferredViewers).toEqual({
      ...initial, [preferredViewerStorageKey("local", "tsv")]: BUILT_IN_VIEWER_SELECTION,
    });
  });

  it("uses the latest choice if saving finished while the plugin catalog was still loading", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { settingsRequests } = createDesktopStub({
      initialPreferredViewers: { [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER) },
      catalogs: { local: async () => {
        await gate;
        return { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] };
      } },
    });
    const pending = tryOpenWithPluginFileViewer("/workspace/file.csv", "/workspace");
    await waitFor(() => expect(settingsRequests.some(entry => entry.action === "read-viewer-catalog")).toBe(true));
    await savePreferredFileViewer("local", "csv", BUILT_IN_VIEWER_SELECTION);
    release();
    expect(await pending).toBe(false);
    expect(settingsRequests.some(entry => entry.action === "open-plugin-viewer")).toBe(false);
  });

  it("opens saved plugin file viewer without affecting Built-in, explicit editor target, or line jump", async () => {
    const openPreferredPath = vi.fn(async (p: string) => ({ openInEditor: false, path: p }));
    const { settingsRequests } = createDesktopStub({
      catalogs: {
        local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] },
      },
      initialPreferredViewers: {
        [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER),
        [preferredViewerStorageKey("local", "tsv")]: BUILT_IN_VIEWER_SELECTION,
      },
      openPreferredPath,
    });

    // 1. Saved plugin viewer intercepts .csv file open and mounts MCP App panel.
    await openPreferredFile("/workspace/data.csv", "/workspace");
    expect(openPreferredPath).not.toHaveBeenCalled();
    const openReq = settingsRequests.find((r) => r.action === "open-plugin-viewer");
    expect(openReq).toBeTruthy();
    const openPayload = openReq!.payload as Record<string, unknown>;
    const openArgs = openPayload.arguments as { file?: { name?: string; resourceUri?: string }; path?: string };
    expect(openArgs.path).toBeUndefined();
    expect(openArgs.file?.name).toBe("data.csv");
    expect(openArgs.file?.resourceUri).toMatch(/^codex-resource:\/\/.+/);
    const hostResource = openPayload.host_resource as Record<string, unknown>;
    expect(hostResource).toEqual({
      resource_uri: openArgs.file?.resourceUri,
      path: "/workspace/data.csv",
      host_id: "local",
      extension: "csv",
    });
    expect(useMcpAppSurfaces.getState().entries.length).toBe(1);
    expect(useAppStore.getState().rightStackTab).toBe("mcp-app:inv-sheet-alpha-open_sheet");

    // 2. Built-in preference for .tsv falls through to desktop openPreferredPath.
    await openPreferredFile("/workspace/data.tsv", "/workspace");
    expect(openPreferredPath).toHaveBeenCalledWith("/workspace/data.tsv", undefined, {
      workspaceRoot: "/workspace",
    });

    // 3. Explicit targetId or line jump bypasses plugin viewer.
    openPreferredPath.mockClear();
    await openPreferredFile("/workspace/data.csv", "/workspace", 12);
    expect(openPreferredPath).toHaveBeenCalledWith("/workspace/data.csv", 12, {
      workspaceRoot: "/workspace",
    });

    openPreferredPath.mockClear();
    await openPreferredFile("/workspace/data.csv", "/workspace", undefined, undefined, {
      targetId: "vscode",
    });
    expect(openPreferredPath).toHaveBeenCalledWith("/workspace/data.csv", undefined, {
      workspaceRoot: "/workspace",
      targetId: "vscode",
    });
  });

  it("retains bindings when toggled off, routes to the browser, and reopens a plugin only after re-enabling", async () => {
    const origin = MCP_DEEP_LINK_SERVER_PREFIX + "https://owned.invalid";
    const saved = { [origin]: URL_VIEWER_A.serverKey };
    const { openExternal, settingsRequests, getPrefs } = createDesktopStub({
      initialPreferredUrlViewers: saved,
      catalogs: { local: { hostId: "local", fileViewers: [], urlViewers: [URL_VIEWER_A] } },
    });
    const first = render(<BrowserPluginLinksPane />);
    const toggle = await screen.findByRole("switch", { name: "Owned App plugin" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    first.unmount();
    expect(getPrefs().preferredUrlViewers).toEqual(saved);
    await openPreferredWebLink("https://owned.invalid/docs", "conv-1");
    expect(openExternal).toHaveBeenCalledWith("https://owned.invalid/docs");
    expect(settingsRequests.some(item => item.action === "open-plugin-viewer")).toBe(false);
    render(<BrowserPluginLinksPane />);
    const restored = await screen.findByRole("switch", { name: "Owned App plugin" });
    expect(restored.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(restored);
    await waitFor(() => expect(restored.getAttribute("aria-checked")).toBe("true"));
    await openPreferredWebLink("https://owned.invalid/docs", "conv-1");
    expect(settingsRequests.filter(item => item.action === "open-plugin-viewer")).toHaveLength(1);
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(getPrefs().preferredUrlViewers).toEqual(saved);
  });

  it("does not leak the native failure or change plugin state on write failure and allows retry", async () => {
    const { getPrefs } = createDesktopStub({
      initialPreferredUrlViewers: { [MCP_DEEP_LINK_SERVER_PREFIX + "https://owned.invalid"]: URL_VIEWER_A.serverKey },
      catalogs: { local: { hostId: "local", fileViewers: [], urlViewers: [URL_VIEWER_A] } },
      failSetOnce: true,
    });
    const notify = vi.spyOn(toast, "pushToast").mockReturnValue(null);
    render(<LanguageProvider locale="zh-CN"><BrowserPluginLinksPane /></LanguageProvider>);
    const toggle = await screen.findByRole("switch", { name: "Owned App plugin" });
    fireEvent.click(toggle);
    await waitFor(() => expect(notify).toHaveBeenCalledWith("无法保存浏览器设置。", "error"));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(getPrefs()[pluginLinkPreferenceKey(URL_VIEWER_A)]).toBeUndefined();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(getPrefs()[pluginLinkPreferenceKey(URL_VIEWER_A)]).toBe(false);
  });

  it.each(["switch", "binding", "workspace", "conversation", "pending"])("rechecks %s changes during catalog lookup before handing the URL to the plugin", async change => {
    const notify = vi.spyOn(toast, "pushToast").mockReturnValue(null);
    let finish!: (catalog: PluginViewerCatalog) => void;
    const { openExternal, settingsRequests, stub } = createDesktopStub({
      initialPreferredUrlViewers: { [MCP_DEEP_LINK_SERVER_PREFIX + "https://owned.invalid"]: URL_VIEWER_A.serverKey },
      catalogs: { local: () => new Promise(resolve => { finish = resolve; }) },
    });
    const open = openPreferredWebLink("https://owned.invalid/docs", "conv-1");
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    if (change === "switch") await stub.preferences.set({ [pluginLinkPreferenceKey(URL_VIEWER_A)]: false });
    if (change === "binding") await stub.preferences.set({ preferredUrlViewers: {} });
    if (change === "workspace") useAppStore.setState({ workingDirectory: "/work-b" });
    if (change === "conversation") useAppStore.setState({ conversationId: "conv-2" });
    if (change === "pending") useAppStore.setState({ pendingConversationSwitchId: "conv-2" });
    finish({ hostId: "local", fileViewers: [], urlViewers: [URL_VIEWER_A] });
    if (change === "switch" || change === "binding") {
      expect(await open).toBe(true);
      expect(openExternal).toHaveBeenCalledWith("https://owned.invalid/docs");
    } else {
      expect(await open).toBe(false);
      expect(openExternal).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith("会话已切换，请回到原请求后打开链接。", "error");
    }
    expect(settingsRequests.some(item => item.action === "open-plugin-viewer")).toBe(false);
  });

  it("opens saved plugin URL viewer and falls back to browser when uninstalled or explicit external target", async () => {
    const openExternal = vi.fn(async () => undefined);
    const { settingsRequests } = createDesktopStub({
      catalogs: {
        local: { hostId: "local", fileViewers: [], urlViewers: [URL_VIEWER_A] },
      },
      initialPreferredUrlViewers: {
        [`${MCP_DEEP_LINK_SERVER_PREFIX}https://owned.invalid`]: URL_VIEWER_A.serverKey,
        [`${MCP_DEEP_LINK_SERVER_PREFIX}https://gone.invalid`]: '["missing-app"]',
      },
      openExternal,
    });

    const handled = await openPreferredWebLink("https://owned.invalid/docs/1", "conv-1");
    expect(handled).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(settingsRequests.some((r) => r.action === "open-plugin-viewer")).toBe(true);

    // Explicit external-browser override bypasses plugin URL viewer.
    await openPreferredWebLink("https://owned.invalid/docs/1", "conv-1", undefined, {
      openTarget: "external-browser",
    });
    expect(openExternal).toHaveBeenCalledWith("https://owned.invalid/docs/1");

    // Uninstalled URL plugin server falls back cleanly to browser opener.
    openExternal.mockClear();
    await openPreferredWebLink("https://gone.invalid/page", "conv-1");
    expect(openExternal).toHaveBeenCalledWith("https://gone.invalid/page");
  });

  it("scopes plugin viewer catalog cache by workspaceRoot across A -> B -> A switches without Settings mounted", async () => {
    const GAMMA_VIEWER: PluginFileViewer = {
      hostId: "local",
      server: "gamma-server",
      serverTitle: "Gamma Viewer",
      tool: { name: "open_gamma", title: "Gamma Viewer" },
      resourceUri: "ui://gamma/viewer.html",
      pluginId: "owned.gamma",
      title: "Gamma Viewer",
      extensions: ["csv"],
    };
    const openPreferredPath = vi.fn(async (p: string) => ({ openInEditor: false, path: p }));
    const { settingsRequests } = createDesktopStub({
      catalogs: {
        local: async (payload) => {
          const ws = String(payload?.workspace_root || "");
          if (ws === "/work-b") {
            return { hostId: "local", fileViewers: [GAMMA_VIEWER], urlViewers: [] };
          }
          return { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] };
        },
      },
      initialPreferredViewers: {
        [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(GAMMA_VIEWER),
      },
      openPreferredPath,
    });

    // Warm catalog cache for Workspace A (simulating opening Viewers settings in A, then closing Settings).
    useAppStore.setState({ workingDirectory: "/work-a" });
    await openPreferredFile("/work-a/sample.csv", "/work-a");
    // Gamma is not in A -> falls back to built-in editor.
    expect(openPreferredPath).toHaveBeenCalledTimes(1);
    expect(settingsRequests.some((r) => r.action === "open-plugin-viewer")).toBe(false);

    // Switch to Workspace B without opening Settings or clearing cache -> must fetch B's catalog and invoke Gamma.
    openPreferredPath.mockClear();
    useAppStore.setState({ workingDirectory: "/work-b" });
    await openPreferredFile("/work-b/sample.csv", "/work-b");
    expect(openPreferredPath).not.toHaveBeenCalled();
    const openCalls = settingsRequests.filter((r) => r.action === "open-plugin-viewer");
    expect(openCalls).toHaveLength(1);
    expect((openCalls[0].payload as Record<string, unknown>).server).toBe("gamma-server");
    expect((openCalls[0].payload as Record<string, unknown>).workspace_root).toBe("/work-b");

    // Switch back to Workspace A -> still uses Workspace A's catalog (does not leak Gamma into A).
    openPreferredPath.mockClear();
    useAppStore.setState({ workingDirectory: "/work-a" });
    await openPreferredFile("/work-a/sample.csv", "/work-a");
    expect(openPreferredPath).toHaveBeenCalledTimes(1);
    expect(settingsRequests.filter((r) => r.action === "open-plugin-viewer")).toHaveLength(1);
  });

  it("does not mount an app panel or silently fall back when plugin viewer invocation fails", async () => {
    const openPreferredPath = vi.fn(async (p: string) => ({ openInEditor: false, path: p }));
    createDesktopStub({
      catalogs: {
        local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] },
      },
      initialPreferredViewers: {
        [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER),
      },
      openPreferredPath,
      openViewerHandler: async () => {
        throw new Error("Expected file:{name,resourceUri}");
      },
    });

    await openPreferredFile("/workspace/broken.csv", "/workspace");
    expect(openPreferredPath).not.toHaveBeenCalled();
    expect(useMcpAppSurfaces.getState().entries).toHaveLength(0);
  });
});

describe("SettingsCenter conditional navigation for Viewers", () => {
  it.each(["zh-CN", "en-US"] as const)("focuses the Files group from Viewers search in %s", async locale => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    try {
      createDesktopStub({
        catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] } },
        initialPreferredViewers: { [preferredViewerStorageKey("local", "csv")]: BUILT_IN_VIEWER_SELECTION },
      });
      useAppStore.setState({ settingsOpen: true, settingsTab: "general" });
      render(<LanguageProvider locale={locale}><SettingsCenter /></LanguageProvider>);
      const zh = locale === "zh-CN";
      const title = zh ? "文件" : "Files";
      await screen.findByRole("button", { name: zh ? "查看器" : "Viewers" });
      fireEvent.change(document.getElementById("settings-search")!, { target: { value: zh ? "特定扩展名" : "particular extension" } });
      fireEvent.click(await screen.findByRole("button", { name: zh ? "文件，查看器" : "Files, Viewers" }));
      const group = await screen.findByRole("group", { name: title });
      expect(group.id).toBe("file-handlers-files");
      expect(group.dataset.settingsSearchEntry).toBe(group.id);
      expect(group.tabIndex).toBe(-1);
      await waitFor(() => expect(document.activeElement).toBe(group));
      expect(group.classList.contains("settings-search-highlight")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows Viewers tab in Integrations when plugin viewer preferences exist", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    createDesktopStub({
      catalogs: {
        local: { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] },
      },
      initialPreferredViewers: {
        [preferredViewerStorageKey("local", "csv")]: pluginViewerIdentity(ALPHA_VIEWER),
      },
    });
    useAppStore.setState({ settingsOpen: true, settingsTab: "general" });

    render(
      <LanguageProvider locale="zh-CN">
        <SettingsCenter />
      </LanguageProvider>,
    );

    const navButton = await screen.findByRole("button", { name: "查看器" });
    expect(navButton.getAttribute("data-settings-panel")).toBe("fileTypeHandlers");

    // Click Viewers nav item and verify the pane renders.
    await act(async () => {
      fireEvent.click(navButton);
    });
    expect(await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ })).toBeTruthy();

    // Verify helper still works in standalone preference write path.
    await savePreferredFileViewer("local", "tsv", BUILT_IN_VIEWER_SELECTION);
    vi.unstubAllGlobals();
  });

  it("W6FE2-16, W7FE1-02 & W5FE1-14: resets isFetching on disable, refreshes viewer catalog on plugin change, guards corrupted git review selection, and forwards workspace owner", async () => {
    const { usePluginViewerCatalog } = await import("../hooks/usePluginViewerCatalog");
    const { captureExtensionSettingsOwner, publishExtensionSettingsChange } = await import("../lib/extension-settings-events");
    const { SUPPORTED_CODE_NAVIGATION_LANGUAGES, SUPPORTED_CODE_NAVIGATION_SERVERS } = await import("../protocol/code-navigation-settings");
    const { clearGitReviewSelection, useGitReviewSelection } = await import("../chat/diff/git-review-selection");
    const { writeWorkspaceFile, fetchWorkspaceGitStatus } = await import("../protocol/workspace");

    // W6FE2-16: full 12-language / 10-server code navigation contract
    expect(SUPPORTED_CODE_NAVIGATION_LANGUAGES).toEqual(
      expect.arrayContaining(["python", "typescript", "javascript", "rust", "go", "java", "kotlin", "swift", "latex", "yaml", "c", "cpp"]),
    );
    expect(SUPPORTED_CODE_NAVIGATION_SERVERS).toEqual(
      expect.arrayContaining(["pyright", "typescript-language-server", "rust-analyzer", "gopls", "jdtls", "kotlin-language-server", "sourcekit-lsp", "texlab", "yaml-language-server", "clangd"]),
    );

    // W6FE2-16: disabling usePluginViewerCatalog mid-flight resets isFetching, and extension plugin events trigger catalog refetch
    const { desktop } = await import("../desktop/runtime");
    let catalogFetches = 0;
    let resolveFirstCatalog!: (val: unknown) => void;
    createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [], urlViewers: [] } },
    });
    const activeDesktop = desktop()!;
    const origRequest = activeDesktop.settings!.request;
    activeDesktop.settings!.request = vi.fn(async (hostId, action, payload) => {
      if (action === "read-viewer-catalog") {
        catalogFetches += 1;
        if (catalogFetches === 1) {
          return new Promise((resolve) => { resolveFirstCatalog = resolve; });
        }
        return { hostId: "local", fileViewers: [ALPHA_VIEWER], urlViewers: [] };
      }
      return origRequest(hostId, action, payload);
    });

    let latestState: ReturnType<typeof usePluginViewerCatalog> | null = null;
    function Probe({ enabled }: { enabled: boolean }) {
      latestState = usePluginViewerCatalog("local", enabled);
      return <span data-testid="probe">{`${latestState.isFetching}:${latestState.catalog.fileViewers.length}`}</span>;
    }
    const probeView = render(<Probe enabled={true} />);
    expect(latestState!.isFetching).toBe(true);
    // Disable while first fetch is still pending -> isFetching must immediately reset to false
    probeView.rerender(<Probe enabled={false} />);
    expect(latestState!.isFetching).toBe(false);
    resolveFirstCatalog({ hostId: "local", fileViewers: [], urlViewers: [] });
    // Re-enable and emit plugin extension commit -> triggers live refetch
    probeView.rerender(<Probe enabled={true} />);
    await waitFor(() => expect(latestState!.catalog.fileViewers).toHaveLength(1));
    const countBeforeEvent = catalogFetches;
    act(() => publishExtensionSettingsChange("plugins", captureExtensionSettingsOwner(), {}));
    await waitFor(() => expect(catalogFetches).toBeGreaterThan(countBeforeEvent));
    probeView.unmount();

    // W7FE1-02: corrupted localStorage JSON / "null" does not crash DiffPanel, and cwd change drops commit source without commitSha
    localStorage.setItem("last-explicit-review-diff-filter", "{bad-json");
    let currentSel: ReturnType<typeof useGitReviewSelection> | null = null;
    function ReviewProbe({ owner, cwd }: { owner: string; cwd: string }) {
      currentSel = useGitReviewSelection(owner, cwd);
      return <span data-testid="review-sel">{`${currentSel[0].source}:${currentSel[0].commitSha ?? ""}`}</span>;
    }
    clearGitReviewSelection("w7fe1-owner");
    const reviewView = render(<ReviewProbe owner="w7fe1-owner" cwd="/repo-a" />);
    expect(currentSel![0].source).toBe("branch");
    act(() => currentSel![1]({ source: "commit", commitSha: "abc123" }, true));
    expect(currentSel![0]).toEqual({ source: "commit", commitSha: "abc123" });
    // Switching cwd must NOT retain dangling { source: "commit", commitSha: undefined }
    reviewView.rerender(<ReviewProbe owner="w7fe1-owner" cwd="/repo-b" />);
    expect(currentSel![0].source).toBe("branch");
    expect(currentSel![0].commitSha).toBeUndefined();
    reviewView.unmount();
    clearGitReviewSelection("w7fe1-owner");
    localStorage.removeItem("last-explicit-review-diff-filter");

    // W5FE1-14: protocol/workspace.ts write and git helpers forward explicit owner params
    const seenUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return Response.json({ path: "a.ts", content: "x", branch: "main", modified: [], staged: [], untracked: [] });
    }));
    await writeWorkspaceFile("a.ts", "x", "/repo", { conversation_id: "conv-owner-1", environment_id: "env-1" });
    await fetchWorkspaceGitStatus("/repo", "", { conversation_id: "conv-owner-1", environment_id: "env-1" });
    expect(seenUrls[0]).toContain("conversation_id=conv-owner-1");
    expect(seenUrls[0]).toContain("environment_id=env-1");
    expect(seenUrls[1]).toContain("conversation_id=conv-owner-1");
    expect(seenUrls[1]).toContain("environment_id=env-1");
    vi.unstubAllGlobals();
  });

  it("matches :where([data-theme=dark]) on .file-type-handlers-menu for single inset .5px ring at root and nested dark containers", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    createDesktopStub({
      catalogs: { local: { hostId: "local", fileViewers: [ALPHA_VIEWER, BETA_VIEWER], urlViewers: [] } },
    });
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(__dirname, "./FileTypeHandlersTab.css"), "utf8");
    document.head.append(style);
    const prevTheme = document.documentElement.getAttribute("data-theme");
    const nestedDark = document.createElement("div");
    nestedDark.setAttribute("data-theme", "dark");
    document.body.append(nestedDark);
    try {
      render(<LanguageProvider locale="zh-CN"><FileTypeHandlersTab /></LanguageProvider>);
      const trigger = await screen.findByRole("button", { name: /^选择 \.csv 文件的查看器/ });
      fireEvent.click(trigger);
      const menu = document.querySelector<HTMLElement>('.mc-select-popover.file-type-handlers-menu[data-settings-select="true"]');
      expect(menu).toBeTruthy();

      document.documentElement.setAttribute("data-theme", "light");
      expect(getComputedStyle(menu!).getPropertyValue("--settings-menu-shadow").trim()).toBe("");

      document.documentElement.setAttribute("data-theme", "dark");
      const rootDarkShadow = getComputedStyle(menu!).getPropertyValue("--settings-menu-shadow").trim();
      expect(rootDarkShadow).toMatch(/^inset 0 0 0 \.5px var\(--border-subtle\),\s*0 8px 16px -4px rgb\(0 0 0\s*\/\s*12%\)$/);
      expect(rootDarkShadow.match(/0 0 0 \.5px/g)).toHaveLength(1);

      // Nested [data-theme="dark"] inside light :root must still set the single inset ring.
      document.documentElement.setAttribute("data-theme", "light");
      const origParent = menu!.parentNode;
      const origNext = menu!.nextSibling;
      try {
        nestedDark.append(menu!);
        const nestedDarkShadow = getComputedStyle(menu!).getPropertyValue("--settings-menu-shadow").trim();
        expect(nestedDarkShadow).toMatch(/^inset 0 0 0 \.5px var\(--border-subtle\),\s*0 8px 16px -4px rgb\(0 0 0\s*\/\s*12%\)$/);
        expect(nestedDarkShadow.match(/0 0 0 \.5px/g)).toHaveLength(1);
      } finally {
        if (origParent) origParent.insertBefore(menu!, origNext);
      }
    } finally {
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      nestedDark.remove();
      style.remove();
    }
  });
});
