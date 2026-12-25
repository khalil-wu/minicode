/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";
import { useAppStore } from "../../stores";
import type { WorkspaceFileOwner } from "../../stores/types";
import { ToastContainer } from "../../overlays/ToastContainer";
import { clearPluginViewerCatalogCache, fetchPluginViewerCatalog } from "../../lib/plugin-viewer-store";
import { pluginViewerIdentity, preferredViewerStorageKey, type PluginFileViewer, type PluginViewerCatalog } from "../../lib/plugin-viewer-preferences";
import { closeMcpAppPanel, McpAppPanelSlot, useMcpAppSurfaces } from "../mcp-apps/app-surfaces";
import { McpFileViewerApproval } from "../mcp-apps/McpFileViewerStatus";
import { MarkdownRenderer } from "./MarkdownRenderer";

const VIEWER: PluginFileViewer = {
  hostId: "local", server: "file-viewer", serverTitle: "File Viewer",
  tool: { name: "open_file" }, resourceUri: "ui://file-viewer/index.html",
  pluginId: "plugin.file-viewer", title: "File Viewer", extensions: ["csv", "html"],
};
const CATALOG: PluginViewerCatalog = { hostId: "local", fileViewers: [VIEWER], urlViewers: [] };
const RECEIPT: McpAppReceipt = {
  id: "1234567890abcdef1234567890abcdef", server: VIEWER.server, tool: VIEWER.tool.name,
  resourceUri: VIEWER.resourceUri, displayMode: "inline", title: VIEWER.title, readOnly: false,
};
const OWNER: WorkspaceFileOwner = {
  scopeId: "conversation:active", conversationId: "active",
  executionCwd: "/workspace/run", browserRoot: "/workspace/browser",
};
const originalState = useAppStore.getState();
const originalRuntime = window.__MINICODE_RUNTIME__;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

function installDesktop(selection = pluginViewerIdentity(VIEWER)) {
  const preferences = {
    preferredViewers: Object.fromEntries(["csv", "html"].map(extension => [preferredViewerStorageKey("local", extension), selection])),
    preferredUrlViewers: {},
  };
  const readCatalog = vi.fn(async (): Promise<PluginViewerCatalog> => CATALOG);
  const openViewer = vi.fn(async (): Promise<McpAppReceipt> => RECEIPT);
  const bridge = {
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    preferences: {
      get: vi.fn(async () => preferences),
      set: vi.fn(async (value: Partial<typeof preferences>) => { Object.assign(preferences, value); }),
      getTargets: vi.fn(async () => ({ fileOpenTargets: [], terminalShellTargets: [] })),
    },
    settings: {
      request: vi.fn(async (_hostId: string, action: string, _payload?: unknown) => {
        if (action === "read-viewer-catalog") return readCatalog();
        if (action === "open-plugin-viewer") return openViewer();
        throw new Error(`Unexpected settings action: ${action}`);
      }),
    },
    embeddedBrowser: {
      getSettings: vi.fn(async () => ({ browserEnabled: true })),
      fileUrl: vi.fn(async (path: string) => `file://${path}`),
    },
    openPreferredPath: vi.fn(async (path: string) => ({ openInEditor: false, path })),
  };
  window.__MINICODE_RUNTIME__ = { desktop: bridge } as unknown as typeof window.__MINICODE_RUNTIME__;
  return { bridge, readCatalog, openViewer, preferences };
}

function fileChip(path = "report.csv", owner = OWNER) {
  render(<MarkdownRenderer content={`[文件](${path})`} workspaceRoot={owner.executionCwd}
    conversationId={owner.conversationId || undefined} fileOwner={owner} openFileLinksInSidePanel />);
  return screen.getByRole("button", { name: "文件", exact: true });
}

beforeEach(() => {
  clearPluginViewerCatalogCache();
  useMcpAppSurfaces.setState({ entries: [], fileRequests: [] });
  window.localStorage.clear();
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
  useAppStore.setState({
    conversationId: "active", activeConversationDraftId: null, pendingConversationSwitchId: null,
    workingDirectory: OWNER.executionCwd, conversations: [], conversationWorkbenchStates: {},
    workspaceFileTabs: [], pendingWorkspaceFileTabId: null, rightStackTab: null, draft: "保留草稿",
  });
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  clearPluginViewerCatalogCache();
  useMcpAppSurfaces.setState({ entries: [], fileRequests: [] });
  useAppStore.setState(originalState, true);
  window.__MINICODE_RUNTIME__ = originalRuntime;
  vi.restoreAllMocks();
});

describe("SIDEBAR-VIEWER-01: real Markdown file click to viewer request and panel", () => {
  it.each(["允许一次", "始终允许", "内置", "关闭"])("requires approval for an unsupported file before %s", async action => {
    const { bridge, openViewer, preferences, readCatalog } = installDesktop();
    const key = preferredViewerStorageKey("local", "mctest");
    preferences.preferredViewers = action === "始终允许" ? { [key]: "removed-plugin" } : {};
    readCatalog.mockResolvedValue({ ...CATALOG, fileViewers: [{ ...VIEWER, extensions: ["mctest"] }] });
    fireEvent.click(fileChip("report.mctest"));
    await waitFor(() => expect(useMcpAppSurfaces.getState().fileRequests).toHaveLength(1));
    const [request] = useMcpAppSurfaces.getState().fileRequests;
    const panel = render(<McpAppPanelSlot id={request.id} />);
    expect(panel.container.querySelector("svg[aria-hidden]")?.getAttribute("viewBox")).toBe("0 0 32 32");
    expect(screen.getByText("是否允许 File Viewer 打开 .mctest 文件？")).toBeTruthy();
    expect(screen.getByText("/workspace/run/report.mctest").closest(".mc-tip")).toBeNull();
    expect(openViewer).not.toHaveBeenCalled();
    if (action === "关闭") act(() => closeMcpAppPanel(request.id));
    else fireEvent.click(screen.getByRole("button", { name: action === "内置" ? /MiniCode/ : action }));
    await waitFor(() => expect(useMcpAppSurfaces.getState().fileRequests).toHaveLength(0));
    expect(openViewer).toHaveBeenCalledTimes(action === "始终允许" || action === "允许一次" ? 1 : 0);
    if (action === "始终允许" || action === "内置") {
      await waitFor(() => expect(preferences.preferredViewers[key]).toBe(action === "内置" ? "default" : pluginViewerIdentity(VIEWER)));
    } else expect(bridge.preferences.set).not.toHaveBeenCalled();
    expect(useAppStore.getState().workspaceFileTabs).toHaveLength(action === "内置" ? 1 : 0);
  });

  it("updates the approval icon on theme changes and falls back after each image error", () => {
    const choose = vi.fn();
    const icon = {
      logoUrl: "https://example.test/light.png", logoDarkUrl: "data:image/png;base64,QQ==",
      serverIcon: { logoUrl: "https://example.test/server.png", logoDarkUrl: "https://example.test/server-dark.png" },
    };
    useAppStore.setState({ resolvedTheme: "light" });
    const panel = render(<McpFileViewerApproval plugin="Sheet" extension="mctest" path="report.mctest" icon={icon} choose={choose} />);
    const image = () => panel.container.querySelector("img")!;
    expect(image().src).toBe(icon.logoUrl);
    act(() => useAppStore.setState({ resolvedTheme: "dark" }));
    expect(image().src).toBe(icon.logoDarkUrl);
    fireEvent.error(image());
    expect(image().src).toBe(icon.serverIcon.logoDarkUrl);
    fireEvent.error(image());
    expect(image()).toBeNull();
    expect(panel.container.querySelector("svg[aria-hidden]")?.getAttribute("viewBox")).toBe("0 0 32 32");
    act(() => useAppStore.setState({ resolvedTheme: "light" }));
    expect(image().src).toBe(icon.logoUrl);
    expect(choose).not.toHaveBeenCalled();
  });

  it("reveals the full path on hover only when the approval path is truncated", async () => {
    const { readCatalog, openViewer } = installDesktop();
    readCatalog.mockResolvedValue({ ...CATALOG, fileViewers: [{ ...VIEWER, extensions: ["mctest"] }] });
    fireEvent.click(fileChip("report.mctest"));
    await waitFor(() => expect(useMcpAppSurfaces.getState().fileRequests).toHaveLength(1));
    const [request] = useMcpAppSurfaces.getState().fileRequests;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(124);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      measureText: (value: string) => ({ width: value.length * 10 }),
    } as CanvasRenderingContext2D);
    const panel = render(<McpAppPanelSlot id={request.id} />);
    const path = screen.getByText("/work…test");
    expect(path.hasAttribute("title")).toBe(false);
    fireEvent.pointerMove(path, { pointerType: "mouse" });
    expect((await screen.findByRole("tooltip")).textContent).toBe("/workspace/run/report.mctest");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(panel.container.contains(path)).toBe(true);
    expect(openViewer).not.toHaveBeenCalled();
  });

  it("re-prompts after a failed preference write and ignores a stale approval", async () => {
    const { bridge, openViewer, preferences, readCatalog } = installDesktop();
    preferences.preferredViewers = {};
    readCatalog.mockResolvedValue({ ...CATALOG, fileViewers: [{ ...VIEWER, extensions: ["mctest"] }] });
    bridge.preferences.set.mockRejectedValueOnce(new Error("write failed"));
    render(<ToastContainer />);
    const chip = fileChip("report.mctest");
    fireEvent.click(chip);
    const approval = () => useMcpAppSurfaces.getState().fileRequests[0]?.approval;
    await waitFor(() => expect(approval()).toBeDefined());
    const first = approval()!;
    act(() => first.choose("always"));
    await screen.findByText("未能保存您的文件处理程序偏好设置");
    expect(preferences.preferredViewers).toEqual({});
    fireEvent.click(chip);
    await waitFor(() => expect(approval()).toBeDefined());
    act(() => {
      first.choose("always");
      useAppStore.setState({ pendingConversationSwitchId: "next" });
      approval()!.choose("always");
    });
    expect(openViewer).toHaveBeenCalledTimes(1);
    expect(bridge.preferences.set).toHaveBeenCalledTimes(1);
    expect(approval()).toBeUndefined();
  });

  it.each(["plugin", "default"])("resolves a projectless transcript against its execution directory before opening %s", async selection => {
    const { bridge, openViewer } = installDesktop(selection === "plugin" ? pluginViewerIdentity(VIEWER) : selection);
    const cwd = "/tasks/2026-12-25/report";
    useAppStore.setState({ workingDirectory: cwd, conversations: [
      { id: "active", title: "Report", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "/tasks" },
    ] });
    render(<MarkdownRenderer content="[报告](report.csv)" workspaceRoot={cwd} conversationId="active" openFileLinksInSidePanel />);
    fireEvent.click(screen.getByRole("button", { name: "报告" }));
    if (selection === "plugin") {
      await waitFor(() => expect(openViewer).toHaveBeenCalledTimes(1));
      expect(bridge.settings.request).toHaveBeenCalledWith("local", "open-plugin-viewer", expect.objectContaining({
        conversation_id: "active", workspace_root: cwd, host_resource: expect.objectContaining({ path: cwd + "/report.csv" }),
      }));
    } else {
      await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({
        owner: { executionCwd: cwd, browserRoot: "/tasks" }, path: "2026-12-25/report/report.csv",
      }));
      expect(openViewer).not.toHaveBeenCalled();
    }
    expect(bridge.openPreferredPath).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("保留草稿");
  });

  it.each(["report.csv", "page.html"])("routes saved %s preference before built-in preview or HTML browser", async path => {
    const { bridge } = installDesktop();
    const historical = { ...OWNER, scopeId: "conversation:historical", conversationId: "historical" };
    fireEvent.click(fileChip(path, historical));

    await waitFor(() => expect(useMcpAppSurfaces.getState().entries).toHaveLength(1));
    expect(bridge.preferences.get).toHaveBeenCalled();
    expect(bridge.settings.request).toHaveBeenCalledWith("local", "read-viewer-catalog", { workspace_root: OWNER.executionCwd });
    const request = bridge.settings.request.mock.calls.find(call => call[1] === "open-plugin-viewer");
    expect(request).toBeDefined();
    const payload = request![2] as { arguments: { file: { name: string; resourceUri: string } } };
    expect(payload.arguments.file).toEqual({ name: path, resourceUri: expect.stringMatching(/^codex-resource:\/\//) });
    expect(request).toEqual(["local", "open-plugin-viewer", {
      conversation_id: "historical", server: VIEWER.server, tool: VIEWER.tool.name, resource_uri: VIEWER.resourceUri,
      arguments: payload.arguments, workspace_root: OWNER.executionCwd,
      host_resource: { resource_uri: payload.arguments.file.resourceUri, path: `${OWNER.executionCwd}/${path}`,
        host_id: "local", extension: path.split(".").at(-1) },
    }]);
    expect(useMcpAppSurfaces.getState().entries[0]).toMatchObject({ app: RECEIPT, conversationId: "historical", scopeId: "active", panelOpen: true });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "active", draft: "保留草稿", rightStackTab: `mcp-app:${RECEIPT.id}`, workspaceFileTabs: [] });
    expect(bridge.openPreferredPath).not.toHaveBeenCalled();
    expect(bridge.embeddedBrowser.getSettings).not.toHaveBeenCalled();
    expect(bridge.embeddedBrowser.fileUrl).not.toHaveBeenCalled();
  });

  it("honors a saved HTML viewer before opening a Code workspace resource", async () => {
    const { bridge, openViewer } = installDesktop();
    window.__MINICODE_RUNTIME__!.vscodeWorkbench = { available: true };
    Object.assign(bridge, { vscodeWorkbench: { openFile: vi.fn() } });
    useAppStore.setState({ appMode: "code", editorOpenRequests: [] });
    fireEvent.click(fileChip("page.html", { ...OWNER, browserRoot: OWNER.executionCwd }));
    await waitFor(() => expect(useMcpAppSurfaces.getState().entries).toHaveLength(1));
    expect(openViewer).toHaveBeenCalledTimes(1);
    expect(bridge.embeddedBrowser.fileUrl).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ editorOpenRequests: [], workspaceFileTabs: [], draft: "保留草稿" });
  });

  it.each(["Enter", " "])("activates the same production file route with %j", async key => {
    const { openViewer } = installDesktop();
    const chip = fileChip();
    fireEvent.keyDown(chip, { key });
    if (key === " ") fireEvent.keyUp(chip, { key });
    await waitFor(() => expect(useMcpAppSurfaces.getState().entries).toHaveLength(1));
    expect(openViewer).toHaveBeenCalledTimes(1);
  });

  it.each(["default", "removed-viewer"])("keeps the built-in file path for %s saved selection", async selection => {
    const { bridge, openViewer } = installDesktop(selection);
    fireEvent.click(fileChip());
    await waitFor(() => expect(useAppStore.getState().workspaceFileTabs).toHaveLength(1));
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: OWNER, path: `${OWNER.executionCwd}/report.csv`, isPreview: true });
    expect(openViewer).not.toHaveBeenCalled();
    expect(bridge.openPreferredPath).not.toHaveBeenCalled();
  });

  it("retains the HTML browser after the built-in preference", async () => {
    const { bridge, openViewer } = installDesktop("default");
    fireEvent.click(fileChip("page.html"));
    await waitFor(() => expect(useAppStore.getState().rightStackTab).toBe("browser"));
    expect(bridge.embeddedBrowser.getSettings).toHaveBeenCalledWith({ url: "" });
    expect(bridge.embeddedBrowser.fileUrl).toHaveBeenCalledWith(`${OWNER.executionCwd}/page.html`);
    expect(openViewer).not.toHaveBeenCalled();
    expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
  });

  it.each(["page.html:13", "page.html:13:4"])("keeps %s on the actual built-in location route", path => {
    const { bridge } = installDesktop();
    fireEvent.click(fileChip(path));
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: OWNER, line: 13 });
    expect(bridge.preferences.get).not.toHaveBeenCalled();
    expect(bridge.settings.request).not.toHaveBeenCalled();
    expect(bridge.embeddedBrowser.getSettings).not.toHaveBeenCalled();
  });

  it("retains modified HTML clicks and explicit Preview file as built-in requests", () => {
    const { bridge } = installDesktop();
    const chip = fileChip("page.html");
    fireEvent.click(chip, { metaKey: true });
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: OWNER, isPreview: false });
    fireEvent.contextMenu(chip, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "预览文件", exact: true }));
    expect(bridge.preferences.get).not.toHaveBeenCalled();
    expect(bridge.settings.request).not.toHaveBeenCalled();
    expect(bridge.embeddedBrowser.getSettings).not.toHaveBeenCalled();
  });

  it.each(["report.csv", "page.html"])("keeps executor-owned %s on its exact existing owner", path => {
    const { bridge } = installDesktop();
    const owner = { ...OWNER, environmentId: "executor-source" };
    fireEvent.click(fileChip(path, owner));
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner });
    expect(bridge.preferences.get).not.toHaveBeenCalled();
    expect(bridge.settings.request).not.toHaveBeenCalled();
    expect(bridge.embeddedBrowser.fileUrl).not.toHaveBeenCalled();
  });

  it("respects a different window selecting the built-in viewer while the catalog loads", async () => {
    const { preferences, readCatalog, openViewer } = installDesktop();
    const catalog = deferred<PluginViewerCatalog>();
    readCatalog.mockReturnValueOnce(catalog.promise);
    fireEvent.click(fileChip());
    await waitFor(() => expect(readCatalog).toHaveBeenCalledTimes(1));
    preferences.preferredViewers[preferredViewerStorageKey("local", "csv")] = "default";
    await act(async () => { catalog.resolve(CATALOG); await catalog.promise; });
    expect(openViewer).not.toHaveBeenCalled();
    await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: OWNER }));
  });

  it("discards an obsolete catalog response after the registry changes", async () => {
    const { readCatalog, openViewer } = installDesktop();
    const pending = deferred<PluginViewerCatalog>();
    readCatalog.mockReturnValueOnce(pending.promise);
    fireEvent.click(fileChip());
    await waitFor(() => expect(readCatalog).toHaveBeenCalledTimes(1));
    useAppStore.setState({ runtimeCapabilities: { mcp_registry_version: 2 } });
    pending.resolve(CATALOG);
    await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: OWNER }));
    expect(openViewer).not.toHaveBeenCalled();
  });

  it("ignores a cached viewer uninstalled while the settings page was closed", async () => {
    const { readCatalog, openViewer } = installDesktop();
    useAppStore.setState({ runtimeCapabilities: { mcp_registry_version: 1 } });
    await fetchPluginViewerCatalog("local", OWNER.executionCwd);
    readCatalog.mockResolvedValue({ ...CATALOG, fileViewers: [] });
    useAppStore.setState({ runtimeCapabilities: { mcp_registry_version: 2 } });
    fireEvent.click(fileChip());
    await waitFor(() => expect(readCatalog).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: OWNER }));
    expect(openViewer).not.toHaveBeenCalled();
  });

  it("retains the built-in owner when the saved plugin has been uninstalled", async () => {
    const { bridge, readCatalog, openViewer } = installDesktop();
    readCatalog.mockResolvedValue({ ...CATALOG, fileViewers: [] });
    fireEvent.click(fileChip());
    await waitFor(() => expect(useAppStore.getState().workspaceFileTabs).toHaveLength(1));
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: OWNER });
    expect(openViewer).not.toHaveBeenCalled();
    expect(bridge.openPreferredPath).not.toHaveBeenCalled();
  });

  it("surfaces a selected viewer failure without silently opening another target", async () => {
    const { bridge, openViewer } = installDesktop();
    openViewer.mockRejectedValue(new Error("Selected viewer is unavailable"));
    render(<ToastContainer />);
    fireEvent.click(fileChip());
    expect(await screen.findByText("Selected viewer is unavailable")).toBeTruthy();
    expect(useMcpAppSurfaces.getState().entries).toEqual([]);
    expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
    expect(bridge.openPreferredPath).not.toHaveBeenCalled();
    expect(bridge.embeddedBrowser.fileUrl).not.toHaveBeenCalled();
  });

  it.each([
    new Error('Error invoking remote method "minicode:settings:request": Error: {"code":"resource_forbidden"}'),
    Object.assign(new Error("Host resource path points to a protected location"), { code: "resource_forbidden" }),
  ])("keeps a denied file in a non-executable tab and retries through the host", async rejection => {
    const { bridge, openViewer } = installDesktop();
    const lease = deferred<McpAppReceipt>();
    openViewer.mockRejectedValueOnce(rejection).mockRejectedValueOnce(rejection).mockReturnValueOnce(lease.promise);
    render(<ToastContainer />);
    const chip = fileChip();
    fireEvent.click(chip);
    await waitFor(() => expect(useMcpAppSurfaces.getState().fileRequests[0]?.loading).toBe(false));
    const request = useMcpAppSurfaces.getState().fileRequests[0];
    render(<McpAppPanelSlot id={request.id} />);
    expect(screen.getByRole("alert").textContent).toBe("未能显示 File Viewer");
    expect(document.body.textContent).not.toMatch(/resource_forbidden|settings:request|protected location/);
    expect(useAppStore.getState().rightStackTab).toBe('mcp-app:' + request.id);
    expect(useMcpAppSurfaces.getState().entries).toEqual([]);
    expect(document.querySelector("webview,iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("alert");
    expect(openViewer).toHaveBeenCalledTimes(2);
    expect(useMcpAppSurfaces.getState().entries).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
    await act(async () => { request.retry(); fireEvent.click(chip); });
    expect(openViewer).toHaveBeenCalledTimes(3);
    const hosts = bridge.settings.request.mock.calls.filter(call => call[1] === "open-plugin-viewer")
      .map(call => (call[2] as { host_resource: { path: string; resource_uri: string } }).host_resource);
    expect(new Set(hosts.map(host => host.resource_uri)).size).toBe(3);
    for (const host of hosts) expect(host.path).toBe(OWNER.executionCwd + "/report.csv");
    await act(async () => { lease.resolve(RECEIPT); await lease.promise; });
    expect(useMcpAppSurfaces.getState().fileRequests).toEqual([]);
    expect(useMcpAppSurfaces.getState().entries.map(entry => entry.app)).toEqual([RECEIPT]);
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: 'mcp-app:' + RECEIPT.id, draft: "保留草稿", workspaceFileTabs: [] });
    expect(bridge.openPreferredPath).not.toHaveBeenCalled();
    expect(bridge.embeddedBrowser.fileUrl).not.toHaveBeenCalled();
  });

  it.each(["close", "switch", "host", "background"])("honors %s while a file retry is outstanding", async action => {
    const { openViewer } = installDesktop();
    const lease = deferred<McpAppReceipt>();
    openViewer.mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:settings:request'"))
      .mockReturnValueOnce(lease.promise);
    useAppStore.setState({ rightStackTab: "tasks", rightPanelOpen: true });
    fireEvent.click(fileChip());
    await waitFor(() => expect(useMcpAppSurfaces.getState().fileRequests[0]?.loading).toBe(false));
    const request = useMcpAppSurfaces.getState().fileRequests[0];
    render(<McpAppPanelSlot id={request.id} />);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    act(() => {
      if (action === "close") closeMcpAppPanel(request.id);
      if (action === "switch") useAppStore.setState({ activeConversationDraftId: "new-draft" });
      if (action === "host") window.__MINICODE_RUNTIME__ = { ...window.__MINICODE_RUNTIME__,
        remoteHost: { id: "ssh:next", kind: "ssh", displayName: "Next host" },
      } as unknown as typeof window.__MINICODE_RUNTIME__;
      if (action === "background" || action === "close") useAppStore.getState().setRightStackTab("tasks");
    });
    await act(async () => { lease.resolve(RECEIPT); await lease.promise; });
    expect(useMcpAppSurfaces.getState().fileRequests).toEqual([]);
    expect(useMcpAppSurfaces.getState().entries).toHaveLength(action === "background" ? 1 : 0);
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "tasks", draft: "保留草稿", workspaceFileTabs: [] });
    act(() => request.retry());
    expect(openViewer).toHaveBeenCalledTimes(2);
  });

  for (const phase of ["preferences", "catalog", "receipt"] as const) {
    it.each([
      { conversationId: "next" },
      { activeConversationDraftId: "next-draft" },
      { workingDirectory: "/next-workspace" },
      { pendingConversationSwitchId: "next" },
    ])(`discards a late ${phase} after the boundary changes: %j`, async boundary => {
      const { bridge, preferences, readCatalog, openViewer } = installDesktop();
      const prefsLease = deferred<typeof preferences>();
      const catalogLease = deferred<PluginViewerCatalog>();
      const receiptLease = deferred<McpAppReceipt>();
      if (phase === "preferences") bridge.preferences.get.mockReturnValue(prefsLease.promise);
      if (phase === "catalog") readCatalog.mockReturnValue(catalogLease.promise);
      if (phase === "receipt") openViewer.mockReturnValue(receiptLease.promise);
      fireEvent.click(fileChip());
      await waitFor(() => expect(phase === "preferences" ? bridge.preferences.get : phase === "catalog" ? readCatalog : openViewer).toHaveBeenCalled());
      useAppStore.setState({ ...boundary, draft: "下一个任务的草稿" });
      await act(async () => {
        if (phase === "preferences") { prefsLease.resolve(preferences); await prefsLease.promise; }
        if (phase === "catalog") { catalogLease.resolve(CATALOG); await catalogLease.promise; }
        if (phase === "receipt") { receiptLease.resolve(RECEIPT); await receiptLease.promise; }
      });
      if (phase !== "receipt") expect(openViewer).not.toHaveBeenCalled();
      expect(useMcpAppSurfaces.getState().entries).toEqual([]);
      expect(useAppStore.getState()).toMatchObject({ ...boundary, draft: "下一个任务的草稿", workspaceFileTabs: [], rightStackTab: null });
      expect(bridge.openPreferredPath).not.toHaveBeenCalled();
      expect(bridge.embeddedBrowser.getSettings).not.toHaveBeenCalled();
    });
  }

  it("discards a pending viewer receipt after the settings host changes", async () => {
    const { bridge, openViewer } = installDesktop();
    const lease = deferred<McpAppReceipt>();
    openViewer.mockReturnValue(lease.promise);
    fireEvent.click(fileChip());
    await waitFor(() => expect(openViewer).toHaveBeenCalled());
    window.__MINICODE_RUNTIME__ = { ...window.__MINICODE_RUNTIME__,
      remoteHost: { id: "ssh:next", kind: "ssh", displayName: "Next host" },
    } as unknown as typeof window.__MINICODE_RUNTIME__;
    await act(async () => { lease.resolve(RECEIPT); await lease.promise; });
    expect(useMcpAppSurfaces.getState().entries).toEqual([]);
    expect(useAppStore.getState()).toMatchObject({ workspaceFileTabs: [], rightStackTab: null, draft: "保留草稿" });
    expect(bridge.openPreferredPath).not.toHaveBeenCalled();
  });

  it("does not start a viewer request during a pending conversation switch", async () => {
    const { bridge } = installDesktop();
    useAppStore.setState({ pendingConversationSwitchId: "next" });
    const chip = fileChip();
    await act(async () => { fireEvent.click(chip); });
    expect(bridge.preferences.get).not.toHaveBeenCalled();
    expect(bridge.settings.request).not.toHaveBeenCalled();
    expect(useMcpAppSurfaces.getState().entries).toEqual([]);
    expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
  });
});
