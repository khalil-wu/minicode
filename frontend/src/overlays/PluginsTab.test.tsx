/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { LanguageProvider } from "../i18n";
import { pushToast } from "./ToastContainer";
import { hasActiveFocusTrap, useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { PluginMarketplaceDialog } from "./PluginMarketplaceDialog";
import { PluginsTab, PluginSettingsToolbar } from "./PluginsTab";
import { PluginEditorPage } from "./PluginEditorPage";
import {
  closePluginEditor,
  getPluginEditorRoute,
  parsePluginEditorRoute,
  PLUGIN_MAX_ARCHIVE_FILES,
  PLUGIN_MAX_FILE_BYTES,
  validatePluginContentSize,
  validatePluginRelativePath,
} from "../lib/plugin-editor-navigation";
import { useAppStore } from "../stores";
import { publishPluginDeepLink } from "../lib/settings-navigation";
import { sendClientCommand } from "../protocol/ws-outbox";
import type { DraftModelSelection } from "../protocol/api";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });

});

vi.mock("./ToastContainer", () => ({
  pushToast: vi.fn(),
}));

vi.mock("../protocol/api", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  apiBase: () => "http://test.local",
  authHeaders: (headers?: HeadersInit) => headers ?? {},
  fetchWithTimeout: (url: string, init?: RequestInit) => new URL(url).pathname === "/api/skills/settings"
    ? Promise.resolve(new Response(JSON.stringify({ skills: [], plugin_skills: [], available_skills: [], workspace_root: new URL(url).searchParams.get("workspace_root") || "" }))) : fetch(url, init),
  errorMessageFromResponseText: (text: string, fallback: string) => text || fallback,
  LONG_HTTP_TIMEOUT_MS: 60_000,
  fetchDraftModelSelection: async () => ({ current_model: "", available_models: [], models_source: "configured",
    available_permission_modes: ["confirm"], config_version: "plugin-test", config_cwd: "",
    feature_flags: {}, composer_commands: [] } satisfies DraftModelSelection),
  pluginAssetResourceUrlWithToken: (_path: string, variant: string) => `https://test.local/icon?variant=${variant}`,
}));

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(),
}));

const desktopFixture = vi.hoisted(() => ({
  isDesktop: false,
  revealPath: vi.fn(),
  pickFiles: vi.fn(async () => [] as Array<{ kind: "file" | "folder"; name: string; path: string }>),
}));

vi.mock("../desktop/runtime", () => ({
  runtime: () => undefined,
  desktop: () => (desktopFixture.isDesktop ? {
    revealPath: desktopFixture.revealPath,
    attachments: { pickFiles: desktopFixture.pickFiles },
  } : undefined),
  isDesktop: () => desktopFixture.isDesktop,
  pickDirectory: vi.fn(),
  revealPath: vi.fn(),
}));
vi.mock("../chat/messages/MarkdownRenderer", () => ({ MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p> }));

const confirmInstallModal = async () => {
  const btn = await screen.findByTestId("plugin-install-confirm");
  fireEvent.click(btn);
};

const confirmUninstallDialog = async () => {
  const dialog = await screen.findByRole("dialog");
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name: "卸载插件" }));
  });
};

describe("PluginsTab loading", () => {
  beforeEach(() => {
    useAppStore.setState({ workingDirectory: "", mcpServers: [], settingsOpen: false, skillsMarketplaceOpen: false,
      skillsMarketplaceSelectedCategoryId: null, skillsMarketplaceSelectedPluginId: null, skillsMarketplaceReturnTarget: "app" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
  });

  afterEach(() => {
    desktopFixture.isDesktop = false;
    desktopFixture.revealPath.mockReset();
    desktopFixture.pickFiles.mockReset();
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows initial load errors inline without noisy startup toasts", async () => {
    render(<PluginsTab />);

    expect(await screen.findByText("插件设置加载失败。")).toBeTruthy();
    expect(screen.getAllByText("boom").length).toBe(2);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("keeps manual retries visible with a toast", async () => {
    render(<PluginsTab />);
    await screen.findByText("插件设置加载失败。");
    vi.mocked(pushToast).mockClear();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("插件设置加载失败：boom", "error"));
  });

  it("keeps the empty catalog free of an unsupported developer/import panel", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ plugins: [], marketplaces: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }))));
    render(<PluginsTab catalog />);
    await screen.findByText("没有找到插件");

    expect(screen.queryByRole("button", { name: "填写插件路径" })).toBeNull();
    expect(screen.queryByRole("button", { name: "选择插件文件夹" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "插件文件夹或安装包路径" })).toBeNull();
    expect(screen.queryByText("插件开发", { exact: true })).toBeNull();
  });

  it("installs by canonical marketplace identity and reports runtime refresh failure", async () => {
    const response = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200 });
    const installed = { id: "review@team-a", name: "review", path: "/plugins/a", enabled: true };
    let installedPlugins = [installed];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (new URL(url).pathname.endsWith("/marketplaces")) return Promise.resolve(response({ marketplaces: [{ name: "team-b", status: "ready", source: { source: "github", repo: "org/b" }, plugins: [{ id: "review@team-b", name: "review", description: "Team B review" }] }] }));
      if (url.endsWith("/install")) {
        installedPlugins = [installed, { ...installed, id: "review@team-b", path: "/plugins/b" }];
        return Promise.resolve(response({ plugins: installedPlugins, runtime_refresh: { ok: false, warnings: ["MCP unavailable"] } }));
      }
      return Promise.resolve(response({ plugins: installedPlugins }));
    }));
    render(<PluginsTab catalog />);
    fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    const install = await screen.findByRole("button", { name: "安装插件 review@team-b" });
    await waitFor(() => expect((install as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(install);
    await confirmInstallModal();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/plugins/install", expect.objectContaining({ method: "POST", body: JSON.stringify({ plugin_name: "review", marketplace: "team-b", refresh_marketplace: false, workspace_root: "" }) })));
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("MCP unavailable"), "warning"));
    expect(pushToast).not.toHaveBeenCalledWith("已安装插件：review", "success");
    expect((screen.getByRole("button", { name: "安装插件 review@team-b" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(["install", "state"] as const)("keeps a committed %s distinct from a failed inventory refresh and retries only the read", async operation => {
    const plugin = { id: "review@team", name: "review", path: "/plugins/review", enabled: false };
    const marketplace = { name: "team", status: "ready", source: { source: "github", repo: "org/plugins" },
      plugins: [{ id: plugin.id, name: plugin.name }] };
    let committed = false;
    let failInventory = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/plugins/marketplaces") return Response.json({ marketplaces: [marketplace] });
      if (init?.method === "POST" || init?.method === "PUT") {
        committed = true;
        return Response.json({ plugins: [{ ...plugin, enabled: true }], runtime_refresh: { ok: false, errors: ["MCP unavailable"] } });
      }
      if (committed && failInventory) return new Response("inventory refresh failed", { status: 500 });
      return Response.json({ plugins: committed ? [{ ...plugin, enabled: true }] : operation === "state" ? [plugin] : [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<PluginsTab catalog={operation === "install"} />);
    if (operation === "install") fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    const action = await screen.findByRole(operation === "install" ? "button" : "switch", {
      name: operation === "install" ? `安装插件 ${plugin.id}` : `启用插件 ${plugin.id}`,
    });
    await waitFor(() => expect(action).toHaveProperty("disabled", false));
    fireEvent.click(action);
    if (operation === "install") await confirmInstallModal();
    const failurePrefix = operation === "install" ? "插件已安装，但状态刷新失败" : "插件设置已保存，但状态刷新失败";
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(`${failurePrefix}：inventory refresh failed`, "warning"));
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("MCP unavailable"), "warning");
    expect(pushToast).not.toHaveBeenCalledWith(expect.anything(), "error");
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "skills.list" }, { silent: true });
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "mcp.list" }, { silent: true });
    expect(sendClientCommand).toHaveBeenCalledWith(expect.objectContaining({ type: "runtime.capabilities.inspect" }), { silent: true });
    expect(await screen.findByText("插件设置加载失败。")).toBeTruthy();

    failInventory = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    if (operation === "install") await waitFor(() => expect(screen.getByRole("button", { name: `安装插件 ${plugin.id}` })).toHaveProperty("disabled", true));
    else await waitFor(() => expect(screen.getByRole("switch", { name: `停用插件 ${plugin.id}` }).getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByText("插件设置加载失败。")).toBeNull();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST" || init?.method === "PUT")).toHaveLength(1);
  });

  it("keeps an uncommitted install rejection as a failed mutation", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return new Response("install rejected", { status: 409 });
      return Response.json(new URL(String(input)).pathname.endsWith("/marketplaces") ? {
        marketplaces: [{ name: "team", status: "ready", source: { source: "github", repo: "org/plugins" }, plugins: [{ id: "review@team", name: "review" }] }],
      } : { plugins: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<PluginsTab catalog />);
    fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    const install = await screen.findByRole("button", { name: "安装插件 review@team" });
    await waitFor(() => expect(install).toHaveProperty("disabled", false));
    fireEvent.click(install);
    await confirmInstallModal();
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("插件安装失败：install rejected", "error"));
    expect(pushToast).not.toHaveBeenCalledWith(expect.stringContaining("插件已安装"), "warning");
    expect(sendClientCommand).not.toHaveBeenCalled();
  });

  it.each((["install", "state", "remove"] as const).flatMap(operation =>
    (["old-before", "old-after", "return-c"] as const).map(order => ({ operation, order }))))(
    "rebuilds the current global inventory for $operation with $order without repeating the write", async ({ operation, order }) => {
    const rootA = "C:/project-a", rootB = "C:/project-b", rootC = "C:/project-c";
    const pluginA = { id: "review@team", name: "review", path: "/plugins/review", enabled: operation !== "state", managed: true };
    const pluginB = { id: "build@team", name: "build", path: "/plugins/build", enabled: true };
    const pluginC = { ...pluginB, id: "notes@team", name: "notes", path: "/plugins/notes" };
    const globalAfter = operation === "remove" ? [] : [{ ...pluginA, enabled: true }];
    const bAfter = operation === "remove" ? [pluginB] : [pluginB, { ...pluginA, enabled: operation !== "install", policy_managed: operation === "install" }];
    const oldInventory = operation === "install" ? [] : [pluginA];
    const pending = () => { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; };
    const mutation = pending(), oldB = pending(), freshB = pending(), oldC = pending(), freshC = pending();
    let aReads = 0, bReads = 0, cReads = 0, writes = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Promise.resolve(Response.json({ marketplaces: [
        { name: "team", directory: "personal", status: "ready", source: { source: "github", repo: "org/plugins" }, plugins: [pluginA, pluginB, pluginC].map(p => ({ id: p.id, name: p.name })) },
      ] }));
      if (["POST", "PUT", "DELETE"].includes(init?.method || "")) { writes += 1; return mutation.promise; }
      if (url.searchParams.get("workspace_root") === rootB) { bReads += 1; return bReads === 1 ? oldB.promise : freshB.promise; }
      if (url.searchParams.get("workspace_root") === rootC) { cReads += 1; return cReads === 1 ? oldC.promise : freshC.promise; }
      aReads += 1;
      return Promise.resolve(Response.json({ plugins: oldInventory }));
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ workingDirectory: rootA });
    render(operation === "install" ? <PluginsTab catalog /> : <PluginsTab />);
    if (operation === "install") fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    const entry = await screen.findByRole("button", { name: `${operation === "install" ? "安装插件" : "查看插件详情"} ${pluginA.id}` });
    await waitFor(() => expect(entry).toHaveProperty("disabled", false));
    fireEvent.click(entry);
    if (operation === "install") {
      await confirmInstallModal();
    } else {
      fireEvent.click(await screen.findByRole("button", { name: operation === "state" ? "启用插件" : "卸载插件", exact: true }));
      if (operation === "remove") await confirmUninstallDialog();
    }
    await waitFor(() => expect(writes).toBe(1));
    if (order === "return-c") {
      act(() => useAppStore.setState({ workingDirectory: rootC }));
      await waitFor(() => expect(cReads).toBe(1));
    }
    act(() => useAppStore.setState({ workingDirectory: rootB }));
    await waitFor(() => expect(bReads).toBe(1));
    if (order === "old-before") {
      await act(async () => { oldB.resolve(Response.json({ plugins: [pluginB, ...oldInventory] })); });
      await waitFor(() => expect(screen.getByRole("button", { name: `${operation === "install" ? "安装插件" : "查看插件详情"} ${pluginB.id}` })).toBeTruthy());
    }
    await act(async () => { mutation.resolve(Response.json({ plugins: globalAfter })); });
    await waitFor(() => expect(bReads).toBe(2));
    if (order === "return-c") {
      act(() => useAppStore.setState({ workingDirectory: rootC }));
      await waitFor(() => expect(cReads).toBe(2));
      await act(async () => { freshC.resolve(Response.json({ plugins: [pluginC, ...globalAfter] })); });
      await screen.findByRole("button", { name: `${operation === "install" ? "安装插件" : "查看插件详情"} ${pluginC.id}` });
    }
    await act(async () => { freshB.resolve(Response.json({ plugins: bAfter })); });
    if (order !== "old-before") await act(async () => { oldB.resolve(Response.json({ plugins: [pluginB, ...oldInventory] })); });
    if (order === "return-c") await act(async () => { oldC.resolve(Response.json({ plugins: [pluginC, ...oldInventory] })); });
    const selected = order === "return-c" ? pluginC : pluginB;
    if (operation === "install") {
      await waitFor(() => expect(screen.getByRole("button", { name: `安装插件 ${selected.id}` }).title).toBe("已安装"));
      expect(screen.getByRole("button", { name: `安装插件 ${pluginA.id}` }).title).toBe("已安装");
      if (order === "return-c") expect(screen.getByRole("button", { name: `安装插件 ${pluginB.id}` }).title).toBe("安装插件");
    } else {
      const selectedButton = await screen.findByRole("button", { name: `查看插件详情 ${selected.id}` });
      expect(selectedButton).toBeTruthy();
      if (operation === "remove") expect(screen.queryByRole("button", { name: `查看插件详情 ${pluginA.id}` })).toBeNull();
      else expect(screen.getByRole("button", { name: `查看插件详情 ${pluginA.id}` }).closest("article")?.getAttribute("data-enabled"))
        .toBe(String(order === "return-c" || operation !== "install"));
      if (order === "return-c") expect(screen.queryByRole("button", { name: `查看插件详情 ${pluginB.id}` })).toBeNull();
    }
    expect(screen.queryByText("插件设置加载失败。")).toBeNull();
    expect(useAppStore.getState().workingDirectory).toBe(order === "return-c" ? rootC : rootB);
    expect(aReads).toBe(1);
    expect(bReads).toBe(2);
    expect(writes).toBe(1);
  });

  it("UI13-07: confirms before uninstalling, retains its committed outcome on read failure, and retries without deleting twice", async () => {
    const plugin = { id: "review@team", name: "review", path: "/plugins/review", enabled: true, managed: true };
    let removed = false, failInventory = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Response.json({ marketplaces: [] });
      if (init?.method === "DELETE") { removed = true; return Response.json({ plugins: [] }); }
      if (removed && failInventory) return new Response("inventory refresh failed", { status: 500 });
      return Response.json({ plugins: removed ? [] : [plugin] });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<PluginsTab />);
    fireEvent.click(await screen.findByRole("button", { name: `查看插件详情 ${plugin.id}` }));
    const remove = await screen.findByRole("button", { name: "卸载插件", exact: true });
    await waitFor(() => expect(remove).toHaveProperty("disabled", false));
    fireEvent.click(remove);
    await confirmUninstallDialog();
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("插件已卸载，但状态刷新失败：inventory refresh failed", "warning"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "mcp.list" }, { silent: true });
    failInventory = false;
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: `查看插件详情 ${plugin.id}` })).toBeNull());
    expect(screen.queryByText("插件设置加载失败。")).toBeNull();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("adds a marketplace with its ref and sparse paths through the source dialog", async () => {
    let registered = false;
    const marketplace = { name: "team", status: "ready", source: { source: "github", repo: "org/plugins" }, plugins: [] };
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith("/marketplaces") && init?.method === "POST") registered = true;
      return Promise.resolve(new Response(JSON.stringify({ plugins: [], marketplace, marketplaces: registered ? [marketplace] : [] }), { status: 200 }));
    }));
    render(<PluginsTab />);
    await screen.findByText("还没有本地插件");
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加插件市场", exact: true }));
    fireEvent.change(screen.getByRole("textbox", { name: "来源", exact: true }), { target: { value: " org/plugins " } });
    fireEvent.change(screen.getByRole("textbox", { name: "Git 引用" }), { target: { value: " release " } });
    fireEvent.change(screen.getByRole("textbox", { name: "稀疏路径" }), { target: { value: " .agents/plugins, plugins/review\nplugins/build " } });
    fireEvent.click(screen.getByRole("button", { name: "添加市场", exact: true }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/plugins/marketplaces", expect.objectContaining({ method: "POST", body: JSON.stringify({ source: "org/plugins", ref_name: "release", sparse_paths: [".agents/plugins", "plugins/review", "plugins/build"], workspace_root: "" }) })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(pushToast).toHaveBeenCalledWith("已添加插件市场：team", "success");
  });

  it.each([false, true])("opens the added marketplace's actual personal directory from settings (list read fails: %s)", async failReload => {
    const marketplace = { name: "new-team", directory: "personal", status: "ready", source: {},
      plugins: [{ id: "review@new-team", name: "review", interface: { displayName: "New review" } }] };
    const other = { name: "other-team", directory: "personal", status: "ready", source: {},
      plugins: [{ id: "other@other-team", name: "other" }] };
    let added = false;
    let failedRead = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") { added = true; return Response.json({ marketplace, already_added: false }); }
      if (added && failReload && !failedRead && new URL(String(input)).pathname.endsWith("/marketplaces")) {
        failedRead = true;
        return new Response("marketplace read failed", { status: 500 });
      }
      return Response.json(new URL(String(input)).pathname.endsWith("/marketplaces")
        ? { marketplaces: added ? [other, marketplace] : [other] } : { plugins: [] });
    }));
    useAppStore.setState({ settingsOpen: true });
    const settings = render(<PluginsTab managedToolbar marketplaceRequest={1} />);
    fireEvent.change(screen.getByRole("textbox", { name: "来源", exact: true }), { target: { value: "org/new-team" } });
    fireEvent.click(screen.getByRole("button", { name: "添加市场", exact: true }));
    await waitFor(() => expect(useAppStore.getState().skillsMarketplaceOpen).toBe(true));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, skillsMarketplaceTab: "plugins",
      skillsMarketplaceReturnTarget: "settings", skillsMarketplaceSelectedCategoryId: "new-team" });
    if (failReload) {
      expect(pushToast).toHaveBeenCalledWith("插件市场已添加，但目录刷新失败。", "warning");
      expect(pushToast).not.toHaveBeenCalledWith("已添加插件市场：new-team", "success");
    }
    settings.unmount();
    render(<PluginsTab catalog />);
    expect(await screen.findByRole("button", { name: "查看插件详情 review@new-team" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看插件详情 other@other-team" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "new-team" })).toBeTruthy();
  });

  it("reports a committed marketplace upgrade with a failed list read and retries only that read", async () => {
    const marketplace = { name: "team", status: "ready", source: { source: "git", url: "https://example.com/team.git" }, plugins: [] };
    let upgraded = false;
    let failRead = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") { upgraded = true; return Response.json({ marketplace }); }
      if (new URL(String(input)).pathname.endsWith("/marketplaces")) {
        return upgraded && failRead ? new Response("marketplace read failed", { status: 500 }) : Response.json({ marketplaces: [marketplace] });
      }
      return Response.json({ plugins: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<PluginsTab managedView="marketplaces" />);
    const upgrade = await screen.findByRole("button", { name: "升级插件市场 team" });
    await waitFor(() => expect(upgrade).toHaveProperty("disabled", false));
    fireEvent.click(upgrade);
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("插件市场已更新，但目录刷新失败。", "warning"));
    expect(pushToast).not.toHaveBeenCalledWith("插件目录已同步", "success");
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("marketplace read failed"));
    failRead = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: "升级插件市场 team" })).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("shows marketplace errors only for the failed request while preserving the entered form", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(init?.method === "POST"
      ? new Response("Repository not found", { status: 404 })
      : Response.json({ plugins: [], marketplaces: [] }))));
    render(<PluginsTab />);
    await screen.findByText("还没有本地插件");
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加插件市场", exact: true }));
    const source = screen.getByRole("textbox", { name: "来源", exact: true });
    fireEvent.change(source, { target: { value: "org/missing" } });
    fireEvent.click(screen.getByRole("button", { name: "添加市场", exact: true }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain("Repository not found");
    fireEvent.change(source, { target: { value: "org/correct" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(source, { target: { value: " org/missing " } });
    expect(screen.getByRole("alert").textContent).toContain("Repository not found");
  });

  it("reports the actual activation outcome when dependencies keep a plugin disabled", async () => {
    const plugin = { id: "review@team", name: "review", path: "/plugins/review", enabled: false, load_errors: ["missing dependency: parser@team"] };
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces: [] } : { plugins: [plugin], runtime_refresh: { ok: true } }), { status: 200 }))));
    render(<PluginsTab />);
    const toggle = await screen.findByRole("switch", { name: "启用插件 review@team" });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("missing dependency"), "warning"));
    expect(pushToast).not.toHaveBeenCalledWith("已启用插件：review", "success");
  });

  it("opens management from the installed list without inventing activation", async () => {
    const plugin = { id: "review@team", name: "review", path: "/plugins/review", enabled: false, dependencies: ["parser@team"], load_errors: ["dependency-unsatisfied"] };
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces: [] } : { plugins: [plugin] }), { status: 200 }))));
    render(<PluginsTab />);
    const open = await screen.findByRole("button", { name: "查看插件详情 review@team" });
    await act(async () => { fireEvent.click(open); });
    expect(screen.getByRole("region", { name: "插件详情" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "启用插件", exact: true })).toBeTruthy();
    expect(screen.getByText("插件依赖尚未满足：parser@team")).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });

  it("changes to the declared dark logo when the theme changes", async () => {
    useAppStore.setState({ resolvedTheme: "light" });
    const plugin = { id: "github-helper@team", name: "github-helper", path: "/plugins/review", enabled: true, iconVariant: "logo", iconVariants: ["logo", "logo-dark"] };
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces: [] } : { plugins: [plugin] }), { status: 200 }))));
    const { container } = render(<PluginsTab />);
    await screen.findByRole("switch", { name: "停用插件 github-helper@team" });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://test.local/icon?variant=logo");
    act(() => useAppStore.setState({ resolvedTheme: "dark" }));
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://test.local/icon?variant=logo-dark");
  });

  it("does not let an older source snapshot overwrite a completed source addition", async () => {
    let resolveOld!: (response: Response) => void;
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith("/marketplaces") && !init?.method && reads++ === 0) return new Promise<Response>((resolve) => { resolveOld = resolve; });
      const marketplace = { name: "team", directory: "personal", status: "ready", source: {}, plugins: [{ id: "actual@team", name: "actual" }] };
      return Promise.resolve(new Response(JSON.stringify({ plugins: [], marketplace, marketplaces: [marketplace] }), { status: 200 }));
    }));
    const toolbar = document.createElement("div");
    const { container } = render(<PluginsTab catalog toolbarHost={toolbar} />);
    container.appendChild(toolbar);
    expect(screen.getByRole("tab", { name: "公开", exact: true }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect((screen.getByRole("button", { name: "添加", exact: true }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加插件市场", exact: true }));
    fireEvent.change(screen.getByRole("textbox", { name: "来源", exact: true }), { target: { value: "org/repo" } });
    fireEvent.click(screen.getByRole("button", { name: "添加市场", exact: true }));
    await screen.findByRole("button", { name: "查看插件详情 actual@team" });
    await act(async () => resolveOld(new Response(JSON.stringify({ marketplaces: [] }), { status: 200 })));
    expect(screen.getByRole("button", { name: "查看插件详情 actual@team" })).toBeTruthy();
  });

  it("opens the complete catalog description before installing to the actual supported scope", async () => {
    const plugin = { id: "build@team", name: "build", description: "完整说明：用于项目构建和分析。", interface: { displayName: "构建助手", developerName: "Team" } };
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces: [{ name: "team", status: "ready", source: { repo: "org/tools" }, plugins: [plugin] }] } : { plugins: [] }), { status: 200 }))));
    render(<PluginsTab catalog />);
    fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 build@team" }));
    const detail = screen.getByRole("region", { name: "插件详情" });
    expect(detail.textContent).toContain("完整说明：用于项目构建和分析。");
    expect(within(detail).getByRole("region", { name: "信息" }).textContent).toContain("Team");
    expect(screen.getByRole("button", { name: "安装插件", exact: true })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /安装到项目/ })).toBeNull();
  });

  it("places the settings breadcrumb in the native titlebar for a Computer Use plugin and restores the detail", async () => {
    const plugin = { id: "computer-use@minicode-bundled", name: "computer-use", interface: { displayName: "Computer Use" } };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(new URL(String(input)).pathname.endsWith("/marketplaces")
      ? { marketplaces: [{ name: "minicode-bundled", status: "ready", source: {}, plugins: [plugin] }] }
      : { plugins: [] })));
    useAppStore.setState({ skillsMarketplaceOpen: true, skillsMarketplaceTab: "plugins", skillsMarketplaceSelectedPluginId: plugin.id,
      skillsMarketplaceReturnTarget: "settings", skillsMarketplaceReturnSettingsTab: "computerUse" });
    const titlebar = document.createElement("div");
    document.body.appendChild(titlebar);
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(<PluginsTab catalog toolbarHost={titlebar} />);
      });
      await screen.findByRole("region", { name: "插件详情" });
      const nav = within(titlebar).getByRole("navigation");
      expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Computer Use");
      expect(nav.querySelectorAll('[data-source-icon="chevron-right-lg-light-16"]')).toHaveLength(2);
      await act(async () => {
        fireEvent.click(within(nav).getByRole("link", { name: "设置" }));
      });
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "plugins",
        skillsMarketplaceOpen: false, settingsReturnPlugins: { pluginId: plugin.id, returnSettingsTab: "computerUse" } });
      await act(async () => {
        view.rerender(<PluginsTab catalog toolbarHost={titlebar} active={false} />);
      });
      expect(titlebar.childElementCount).toBe(0);
      await act(async () => {
        useAppStore.getState().toggleSettings();
        view.rerender(<PluginsTab catalog toolbarHost={titlebar} />);
      });
      expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBe(plugin.id);
      await act(async () => {
        fireEvent.click(within(titlebar).getByRole("button", { name: "返回插件列表" }));
      });
      expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBeNull();
      expect(titlebar.childElementCount).toBe(0);
      expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
    } finally {
      titlebar.remove();
      act(() => useAppStore.setState({ skillsMarketplaceReturnSettingsTab: null, settingsReturnPlugins: null }));
    }
  });

  it("opens an uninstalled requested plugin from its actual marketplace record", async () => {
    const plugin = { id: "computer-use@openai-bundled", name: "computer-use", description: "Actual computer control package",
      interface: { displayName: "Computer Use" }, longDescription: "Original marketplace package detail" };
    useAppStore.setState({ skillsMarketplaceSelectedPluginId: plugin.id });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(new Response(JSON.stringify(new URL(String(input)).pathname.endsWith("/marketplaces")
      ? { marketplaces: [{ name: "openai-bundled", status: "ready", source: { source: "local", path: "C:/actual-marketplace" }, plugins: [plugin] }] }
      : { plugins: [] }), { status: 200 }))));
    render(<PluginsTab catalog />);
    const detail = await screen.findByRole("region", { name: "插件详情" });
    expect(within(detail).getByText("Original marketplace package detail")).toBeTruthy();
    expect(within(detail).queryByRole("link", { name: "设置" })).toBeNull();
    expect(within(detail).getByRole("button", { name: "安装插件", exact: true })).toBeTruthy();
    expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBe(plugin.id);
    fireEvent.click(within(detail).getByRole("button", { name: "返回插件列表" }));
    expect(useAppStore.getState().skillsMarketplaceSelectedPluginId).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "POST" || init?.method === "PUT")).toBe(false);
  });

  it("consumes a queued connector search in the visible catalog and searches beyond the selected directory", async () => {
    const marketplaces = ["public", "personal", "workspace"].map(directory => ({
      name: directory, directory, status: "ready", source: {},
      plugins: [{ id: "gmail@" + directory, name: "gmail", interface: { displayName: "Gmail" } }],
    }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(new URL(url).pathname.endsWith("/marketplaces") ? { marketplaces } : { plugins: [] })));
    publishPluginDeepLink({ action: "open", search: " Gmail " });
    const hidden = render(<PluginsTab catalog active={false} />);
    const query = () => screen.getByRole("textbox", { name: "搜索插件" });
    hidden.rerender(<PluginsTab catalog active />);
    await waitFor(() => expect(query()).toHaveProperty("value", "Gmail"));
    await waitFor(() => expect(screen.getAllByRole("button", { name: /查看插件详情 gmail@/ })).toHaveLength(3));
    fireEvent.change(query(), { target: { value: "Custom search" } });
    expect(query()).toHaveProperty("value", "Custom search");
    act(() => publishPluginDeepLink({ action: "open", search: "" }));
    expect(query()).toHaveProperty("value", "");
    expect(screen.getByRole("tab", { name: "公开" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("button", { name: /查看插件详情 gmail@/ })).toHaveLength(1);
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  });

  it("groups the public directory by actual categories and keeps configured marketplaces in Personal without refetching", async () => {
    const marketplaces = [
      { name: "public-a", directory: "public", isBuiltIn: true, status: "ready", source: {}, plugins: [
        { id: "computer-use@minicode-bundled", name: "computer-use", interface: { displayName: "Computer Use", category: "Developer Tools", shortDescription: "Declared local computer tools" } },
      ] },
      { name: "public-b", directory: "public", isBuiltIn: true, status: "ready", source: {}, plugins: [
        { id: "build@public-b", name: "build", interface: { displayName: "Build", category: "Developer Tools", shortDescription: "Real build workflow" } },
        { id: "design@public-b", name: "design", interface: { displayName: "Design", category: "Creativity" } },
      ] },
      { name: "my-market", directory: "personal", status: "ready", source: {}, plugins: [{ id: "local@my-market", name: "local", interface: { displayName: "Personal local" } }] },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces } : { plugins: [] })));
    render(<PluginsTab catalog />);
    const tools = await screen.findByRole("region", { name: "Developer Tools" });
    expect(within(tools).getAllByRole("button", { name: /查看插件详情/ })).toHaveLength(2);
    expect(screen.getAllByRole("heading", { name: "Developer Tools" })).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "public-a" })).toBeNull();
    expect(screen.queryByRole("button", { name: "查看插件详情 local@my-market" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新插件" })).toHaveProperty("disabled", false));
    const reads = vi.mocked(fetch).mock.calls.length;
    fireEvent.change(screen.getByRole("textbox", { name: "搜索插件" }), { target: { value: "Real build" } });
    expect(screen.getByRole("button", { name: "查看插件详情 build@public-b" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看插件详情 computer-use@minicode-bundled" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索插件" }), { target: { value: "" } });
    const publicTab = screen.getByRole("tab", { name: "公开", exact: true }); publicTab.focus();
    fireEvent.keyDown(publicTab, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "个人", exact: true }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "查看插件详情 local@my-market" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Developer Tools" })).toBeNull();
    expect(vi.mocked(fetch).mock.calls.length).toBe(reads);
  });

  it("uses declared catalog logos and component presence without inventing unloaded component counts", async () => {
    const entry = { id: "tools@public", name: "tools", iconUrl: "https://assets.example/actual-logo.png", iconDarkUrl: "https://assets.example/actual-dark.png",
      skills: "./skills", mcpServers: "./.mcp.json", interface: { displayName: "Actual tools", category: "Developer Tools" },
      installation: { available: false, reason: "This package is unavailable on the current platform" } };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(new URL(String(input)).pathname.endsWith("/marketplaces")
      ? { marketplaces: [{ name: "public", directory: "public", status: "ready", isBuiltIn: true, source: {}, plugins: [entry] }] } : { plugins: [] })));
    useAppStore.setState({ resolvedTheme: "light" });
    const view = render(<PluginsTab catalog />);
    const install = await screen.findByRole("button", { name: "安装插件 tools@public" });
    expect(install).toHaveProperty("disabled", true);
    expect(install.title).toBe(entry.installation.reason);
    expect(view.container.querySelector("img")?.src).toBe(entry.iconUrl);
    act(() => useAppStore.setState({ resolvedTheme: "dark" }));
    expect(view.container.querySelector("img")?.src).toBe(entry.iconDarkUrl);
    fireEvent.click(screen.getByRole("button", { name: "查看插件详情 tools@public" }));
    const detail = screen.getByRole("region", { name: "插件详情" });
    expect(within(detail).getByText("MCP 服务器", { exact: true })).toBeTruthy();
    expect(within(detail).getByText("技能", { exact: true })).toBeTruthy();
    expect(within(detail).getByRole("button", { name: "安装插件", exact: true })).toHaveProperty("disabled", true);
    expect(within(detail).getByText(entry.installation.reason)).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("shows public installation progress once and waits for the real scoped inventory before marking installed", async () => {
    const plugin = { id: "review@public", name: "review", interface: { displayName: "Public Review", category: "Developer Tools" } };
    const installed = { id: plugin.id, name: plugin.name, path: "C:/plugins/review", enabled: true };
    let commit!: (value: Response) => void, finishInventory!: (value: Response) => void;
    let committed = false, writes = 0;
    useAppStore.setState({ conversationId: "keep-owner", draft: "Keep unsent message" });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith("/marketplaces")) return Promise.resolve(Response.json({ marketplaces: [
        { name: "public", directory: "public", isBuiltIn: true, status: "ready", source: {}, plugins: [plugin] },
      ] }));
      if (init?.method === "POST") { writes++; return new Promise<Response>(resolve => { commit = resolve; }); }
      if (committed) return new Promise<Response>(resolve => { finishInventory = resolve; });
      return Promise.resolve(Response.json({ plugins: [] }));
    }));
    render(<PluginsTab catalog />);
    const install = await screen.findByRole("button", { name: "安装插件 review@public" });
    await waitFor(() => expect(install).toHaveProperty("disabled", false));
    fireEvent.click(install);
    const confirmBtn = await screen.findByTestId("plugin-install-confirm");
    fireEvent.click(confirmBtn); fireEvent.click(confirmBtn);
    await waitFor(() => expect(writes).toBe(1));
    expect(install.querySelector(".settings-spin")).toBeTruthy();
    committed = true; await act(async () => commit(Response.json({ plugins: [installed] })));
    await waitFor(() => expect(finishInventory).toBeTypeOf("function"));
    expect(install.title).toBe("安装插件");
    await act(async () => finishInventory(Response.json({ plugins: [installed] })));
    await waitFor(() => expect(install.title).toBe("已安装"));
    expect(install).toHaveProperty("disabled", true);
    expect(install.querySelector(".settings-spin")).toBeNull();
    expect(install.title).toBe("已安装");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "keep-owner", draft: "Keep unsent message" });
    expect(fetch).toHaveBeenCalledWith("http://test.local/api/plugins/install", expect.objectContaining({ body: JSON.stringify({ plugin_name: "review", marketplace: "public", refresh_marketplace: false, workspace_root: "" }) }));
  });

  it("opens the existing plugin settings and keeps Add separate from filtering", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces: [] } : { plugins: [] })));
    render(<PluginsTab catalog />);
    await screen.findByText("没有找到插件");
    fireEvent.change(screen.getByRole("textbox", { name: "搜索插件" }), { target: { value: "kept query" } });
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    expect(screen.getByRole("menuitem", { name: "添加插件市场" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "搜索插件" }) as HTMLInputElement).value).toBe("kept query");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "插件设置", exact: true }));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "plugins" });
  });

  it("connects installed MCP components to their real login state and configuration", async () => {
    useAppStore.setState({ mcpServers: [{ name: "tool_server", status: "connected", tools: 1 }, { name: "plugin:tools@local:tool_server", status: "error", phase: "auth_required", lastError: "login expired", tools: 0 }] });
    const plugin = { id: "tools@local", name: "tools", displayName: "工具包", path: "C:/plugins/tools", enabled: true, mcp_server_count: 1, mcp_server_names: ["tool_server"] };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ plugins: [plugin], marketplaces: [] }), { status: 200 }))));
    render(<PluginsTab />);
    const open = await screen.findByRole("button", { name: "查看插件详情 tools@local" });
    await act(async () => { fireEvent.click(open); });
    expect(screen.getByText("需要连接或登录")).toBeTruthy();
    expect(screen.getByText(/tool_server · 需要登录/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "配置 MCP 服务" }));
    expect(useAppStore.getState().settingsTab).toBe("connectors");
  });

  it.each(["later-server", "cua_repl"])("keeps declared MCP component %s unknown until its own status is received", async (serverName) => {
    desktopFixture.isDesktop = serverName === "cua_repl";
    useAppStore.setState({ mcpServers: [
      { name: serverName, status: "connected", tools: 1 },
      { name: serverName, pluginId: "other@local", pluginServerName: serverName, source: `plugin:other@local:${serverName}`, status: "connected", tools: 1 },
    ] });
    const plugin = { id: "pending@local", name: "pending", path: "C:/plugins/pending", enabled: true, mcp_server_count: 1, mcp_server_names: [serverName] };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ plugins: [plugin], marketplaces: [] }), { status: 200 }))));
    render(<PluginsTab />);
    const open = await screen.findByRole("button", { name: "查看插件详情 pending@local" });
    await act(async () => { fireEvent.click(open); });
    expect(screen.getByText("组件状态待同步")).toBeTruthy();
    expect(screen.getByText(`${serverName} · 状态未知（待同步）`)).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "POST" || init?.method === "PUT")).toBe(false);
    act(() => useAppStore.setState({ mcpServers: [serverName === "cua_repl"
      ? { name: serverName, pluginId: plugin.id, pluginServerName: serverName, status: "connected", tools: 1 }
      : { name: `plugin:${plugin.id}:${serverName}`, status: "connected", tools: 1 }] }));
    expect(screen.queryByText("组件状态待同步")).toBeNull();
    expect(screen.getByText(`${serverName} · 已连接`)).toBeTruthy();
  });

  it("loads the current workspace and ignores a late response from the previous workspace", async () => {
    let finishOld!: (response: Response) => void;
    useAppStore.setState({ workingDirectory: "C:/A" });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Promise.resolve(new Response(JSON.stringify({ marketplaces: [] })));
      if (url.searchParams.get("workspace_root") === "C:/A") return new Promise<Response>((resolve) => { finishOld = resolve; });
      return Promise.resolve(new Response(JSON.stringify({ plugins: [{ id: "current@local", name: "current", path: "C:/plugins/current", enabled: true }] })));
    }));
    render(<PluginsTab />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("http://test.local/api/plugins?workspace_root=C%3A%2FA", expect.anything()));
    act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
    await screen.findByRole("button", { name: "查看插件详情 current@local" });
    await act(async () => finishOld(new Response(JSON.stringify({ plugins: [{ id: "old@local", name: "old", path: "C:/plugins/old", enabled: true }] }))));
    expect(screen.queryByRole("button", { name: "查看插件详情 old@local" })).toBeNull();
    expect(screen.getByRole("button", { name: "查看插件详情 current@local" })).toBeTruthy();
  });

  it("re-reads effective workspace state after saving user plugin state", async () => {
    const plugin = { id: "tools@local", name: "tools", path: "C:/plugins/tools", enabled: false };
    useAppStore.setState({ workingDirectory: "C:/project" });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Promise.resolve(new Response(JSON.stringify({ marketplaces: [] })));
      return Promise.resolve(new Response(JSON.stringify({ plugins: [{ ...plugin, enabled: init?.method === "PUT" }], runtime_refresh: { ok: true } })));
    }));
    render(<PluginsTab />);
    const toggle = await screen.findByRole("switch", { name: "启用插件 tools@local" });
    await waitFor(() => expect(toggle).toHaveProperty("disabled", false));
    fireEvent.click(toggle);
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("尚未启用"), "warning"));
    expect(toggle).toHaveProperty("checked", false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === "http://test.local/api/plugins?workspace_root=C%3A%2Fproject")).toHaveLength(2);
  });

  it("keeps the shared toolbar actions and routes each enabled menu item including Create plugin", () => {
    const marketplace = vi.fn();
    const mcp = vi.fn();
    const createPlugin = vi.fn();
    render(<PluginSettingsToolbar onAddMarketplace={marketplace} onAddMcpServer={mcp} onCreatePlugin={createPlugin} />);
    expect(screen.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
    expect(screen.getByRole("menuitem", { name: "创建插件" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("menuitem", { name: "创建插件" }));
    expect(createPlugin).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加插件市场" }));
    expect(marketplace).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加 MCP 服务器" }));
    expect(mcp).toHaveBeenCalledOnce();
  });

  it("retains marketplace fields and shows the actual add error", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(new Response(
      init?.method === "POST" ? "marketplace manifest not found" : JSON.stringify({ plugins: [], marketplaces: [] }),
      { status: init?.method === "POST" ? 400 : 200 },
    ))));
    render(<PluginsTab managedToolbar marketplaceRequest={1} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "来源", exact: true }), { target: { value: "C:/plugins/invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "添加市场", exact: true }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "marketplace manifest not found");
    expect(screen.getByRole("textbox", { name: "来源", exact: true })).toHaveProperty("value", "C:/plugins/invalid");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(pushToast).not.toHaveBeenCalledWith(expect.anything(), "success");
  });

  it("uses the shared search without rendering a second toolbar or search box", async () => {
    const plugin = { id: "review@team", name: "review", path: "/plugins/review", enabled: true };
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ plugins: [plugin], marketplaces: [] })))));
    const changed = vi.fn();
    const { rerender } = render(<PluginsTab managedToolbar search="review" onPluginsChange={changed} />);
    await screen.findByRole("button", { name: "查看插件详情 review@team" });
    expect(changed).toHaveBeenCalledWith(1);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "添加", exact: true })).toBeNull();
    rerender(<PluginsTab managedToolbar search="missing" onPluginsChange={changed} />);
    expect(screen.queryByRole("button", { name: "查看插件详情 review@team" })).toBeNull();
  });

  it.each(["old-before", "old-after"])("refreshes another mounted settings consumer after a catalog commit (%s)", async order => {
    const installed = { id: "review@team", name: "review", path: "C:/plugins/review", enabled: true };
    let commit!: (value: Response) => void, finishOld!: (value: Response) => void;
    let committed = false, reads = 0, writes = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Promise.resolve(Response.json({ marketplaces: [
        { name: "team", status: "ready", source: { source: "git", url: "https://example.test/team.git" }, plugins: [{ id: installed.id, name: installed.name }] },
      ] }));
      if (init?.method === "POST") { writes += 1; return new Promise<Response>(resolve => { commit = resolve; }); }
      reads += 1;
      if (reads === 2) return new Promise<Response>(resolve => { finishOld = resolve; });
      return Promise.resolve(Response.json({ plugins: committed ? [installed] : [] }));
    }));
    const consumers = (settings: boolean) => <>
      <section data-testid="catalog" hidden={settings}><PluginsTab catalog active={!settings} loadInventory={!settings} /></section>
      {settings && <section data-testid="settings"><PluginsTab /></section>}
    </>;
    const view = render(consumers(false));
    fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    const install = await screen.findByRole("button", { name: "安装插件 review@team" });
    await waitFor(() => expect(install).toHaveProperty("disabled", false));
    fireEvent.click(install);
    await confirmInstallModal();
    await waitFor(() => expect(writes).toBe(1));
    view.rerender(consumers(true));
    await waitFor(() => expect(reads).toBe(2));
    if (order === "old-before") await act(async () => finishOld(Response.json({ plugins: [] })));
    committed = true;
    await act(async () => commit(Response.json({ plugins: [installed] })));
    const settings = within(screen.getByTestId("settings"));
    await settings.findByRole("button", { name: "查看插件详情 review@team" });
    if (order === "old-after") await act(async () => finishOld(Response.json({ plugins: [] })));
    expect(settings.getByRole("button", { name: "查看插件详情 review@team" })).toBeTruthy();
    expect(reads).toBe(4);
    expect(writes).toBe(1);
  });

  it("uses the requesting workspace for catalog discovery and ignores a late result from the previous project", async () => {
    let finishOld!: (response: Response) => void;
    let oldSignal!: AbortSignal;
    const source = { name: "project-market", directory: "personal", isConfigured: false, canManage: false, status: "ready", source: { source: "directory", path: "C:/B" }, plugins: [
      { id: "review@project-market", name: "review", path: "C:/B/plugins/review", iconVariant: "logo", iconVariants: ["logo"],
        interface: { displayName: "Real Review", shortDescription: "Review the project", category: "Developer Tools" },
        mcp_server_names: ["reviewer"], skill_summaries: [{ name: "review", description: "Review real changes" }] },
    ] };
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/plugins/marketplaces") {
        if (url.searchParams.get("workspace_root") === "C:/A") {
          oldSignal = init!.signal!;
          return new Promise<Response>(resolve => { finishOld = resolve; });
        }
        return Promise.resolve(Response.json({ marketplaces: [source] }));
      }
      return Promise.resolve(Response.json({ plugins: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ workingDirectory: "C:/A", draft: "Keep this draft" });
    const view = render(<PluginsTab catalog />);
    await waitFor(() => expect(finishOld).toBeTypeOf("function"));
    act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
    fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 review@project-market" }));
    const detail = screen.getByRole("region", { name: "插件详情" });
    expect(within(detail).getByText("reviewer")).toBeTruthy();
    expect(within(detail).getByText("Review real changes")).toBeTruthy();
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe("https://test.local/icon?variant=logo");
    await act(async () => finishOld(Response.json({ marketplaces: [] })));
    expect(oldSignal.aborted).toBe(true);
    expect(within(screen.getByRole("region", { name: "插件详情" })).getByText("reviewer")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("Keep this draft");
    expect(fetchMock.mock.calls.some(([input]) => new URL(String(input)).searchParams.get("workspace_root") === "C:/B")).toBe(true);
  });

  it("uses the MCP ownership metadata for the canonical computer-use server", async () => {
    const plugin = { id: "computer-use@minicode-bundled", name: "computer-use", displayName: "Computer Use", path: "C:/plugins/computer-use",
      enabled: true, mcp_server_count: 1, mcp_server_names: ["cua_repl"] };
    useAppStore.setState({ mcpServers: [{ name: "cua_repl", status: "connected", pluginId: plugin.id, pluginServerName: "cua_repl" }] });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(new URL(String(input)).pathname.endsWith("/marketplaces")
      ? { marketplaces: [] } : { plugins: [plugin] })));
    render(<PluginsTab />);
    const open = await screen.findByRole("button", { name: `查看插件详情 ${plugin.id}` });
    await act(async () => { fireEvent.click(open); });
    expect(screen.getByText("cua_repl · 已连接")).toBeTruthy();
    expect(screen.queryByText(/状态未知/)).toBeNull();
    act(() => useAppStore.setState({ mcpServers: [{ name: "cua_repl", status: "error", phase: "failed", lastError: "real startup error", pluginId: plugin.id, pluginServerName: "cua_repl" }] }));
    expect(screen.getByText("组件连接出错")).toBeTruthy();
    expect(screen.getByText("cua_repl · 连接出错 · real startup error")).toBeTruthy();
    expect(screen.queryByText("需要连接或登录")).toBeNull();
  });

  it.each([false, true])("starts an uninstalled plugin's real prompt only for the original draft (workspace changed: %s)", async changed => {
    let finishInstall!: (response: Response) => void;
    const entry = { id: "review@team", name: "review", defaultPrompt: ["Review these changes"], interface: { displayName: "Real Review" } };
    const installed = { id: entry.id, name: entry.name, displayName: "Real Review", path: "C:/plugins/review", enabled: true };
    let committed = false;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Promise.resolve(Response.json({ marketplaces: [
        { name: "team", directory: "personal", status: "ready", source: {}, plugins: [entry] },
      ] }));
      if (init?.method === "POST") return new Promise<Response>(resolve => { finishInstall = resolve; });
      return Promise.resolve(Response.json({ plugins: committed ? [installed] : [] }));
    }));
    useAppStore.setState({ workingDirectory: "C:/A", conversationId: "prompt-owner", activeConversationDraftId: null,
      draft: "Keep this draft", selectedMentions: [], skillsMarketplaceOpen: true });
    render(<PluginsTab catalog />);
    fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 review@team" }));
    const prompt = screen.getByRole("button", { name: "Review these changes" });
    await waitFor(() => expect(prompt).toHaveProperty("disabled", false));
    fireEvent.click(prompt);
    await waitFor(() => expect(finishInstall).toBeTypeOf("function"));
    if (changed) act(() => useAppStore.setState({ workingDirectory: "C:/B", draft: "Keep the other draft" }));
    committed = true;
    await act(async () => finishInstall(Response.json({ plugins: [installed], runtime_refresh: { ok: true } })));
    if (changed) {
      expect(useAppStore.getState().draft).toBe("Keep the other draft");
      expect(useAppStore.getState().selectedMentions).toEqual([]);
    } else {
      await waitFor(() => expect(useAppStore.getState().draft).toBe("Keep this draft\nReview these changes"));
      expect(useAppStore.getState().selectedMentions).toMatchObject([{ kind: "plugin", configName: entry.id }]);
    }
  });

  it("hides unsupported Record a skill entries and aligns catalog grid spacing", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const cssText = readFileSync(resolve(process.cwd(), "src/overlays/PluginsTab.css"), "utf8");
    expect(cssText).toContain("gap: 8px 24px;");
    expect(cssText).toContain('[data-app-shell-compact-page-gutter="true"] .plugins-catalog');
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(new URL(String(input)).pathname.endsWith("/marketplaces") ? { marketplaces: [] } : { plugins: [] })));
    render(<PluginsTab catalog />);
    await screen.findByText("没有找到插件");
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    expect(screen.queryByRole("menuitem", { name: "录制技能" })).toBeNull();
  });

  it("hides open marketplace dialog and releases its focus trap while PluginsTab is inactive without discarding draft input", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/marketplaces")) return Response.json({ marketplaces: [] });
      return Response.json({ plugins: [] });
    }));
    const view = render(<PluginsTab active />);
    await screen.findByText("还没有本地插件");
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "添加插件市场", exact: true }));
    const dialog = await screen.findByRole("dialog", { name: "添加插件市场" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "来源", exact: true }), { target: { value: "openai/plugins" } });
    expect(hasActiveFocusTrap()).toBe(true);

    view.rerender(<PluginsTab active={false} />);
    expect(screen.queryByRole("dialog", { name: "添加插件市场" })).toBeNull();
    expect(hasActiveFocusTrap()).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });

    view.rerender(<PluginsTab active />);
    const restored = await screen.findByRole("dialog", { name: "添加插件市场" });
    expect((within(restored).getByRole("textbox", { name: "来源", exact: true }) as HTMLInputElement).value).toBe("openai/plugins");
    expect(hasActiveFocusTrap()).toBe(true);
  });

  it("opens Add a marketplace automatically in en-US when Plugin sources search target is passed directly", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/marketplaces")) return Response.json({ marketplaces: [] });
      return Response.json({ plugins: [] });
    }));
    render(<LanguageProvider locale="en-US"><PluginsTab active searchTarget="Plugin sources" /></LanguageProvider>);
    expect(await screen.findByRole("dialog", { name: "Add a marketplace" })).toBeTruthy();
  });

  it("ignores composition Escape across all PluginMarketplaceDialog fields without closing or leaking to underlying settings", async () => {
    const onUnderlyingClose = vi.fn();
    function WrappedDialog({ initialOpen = true, onAdd }: { initialOpen?: boolean; onAdd: (params: { source: string; ref_name: string | null; sparse_paths: string[] | null }) => Promise<void> }) {
      const [settingsOpen, setSettingsOpen] = useState(true);
      const [dialogOpen, setDialogOpen] = useState(initialOpen);
      const settingsRef = useFocusTrap(settingsOpen);
      useEscapeKey(() => { onUnderlyingClose(); setSettingsOpen(false); }, settingsOpen, settingsRef);
      return (
        <LanguageProvider locale="zh-CN">
          {settingsOpen && <main ref={settingsRef} tabIndex={-1} aria-label="设置底层">
            <button type="button" onClick={() => setDialogOpen(true)}>打开市场</button>
          </main>}
          {dialogOpen && <PluginMarketplaceDialog onAdd={onAdd} onClose={() => setDialogOpen(false)} />}
        </LanguageProvider>
      );
    }
    const onAdd = vi.fn(async () => { throw new Error("save failed"); });
    render(<WrappedDialog onAdd={onAdd} />);
    const values = {
      "来源": "/audit/正在输入的中文目录",
      "Git 引用": "feature/未完成中文分支",
      "稀疏路径": "plugins/草稿一\nplugins/草稿二",
    } as const;
    for (const [label, value] of Object.entries(values)) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    for (const label of Object.keys(values) as Array<keyof typeof values>) {
      const input = screen.getByLabelText(label);
      input.focus();
      for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
        fireEvent.keyDown(input, { key: "Escape", code: "Escape", ...flags });
        expect(screen.getByRole("dialog", { name: "添加插件市场" })).toBeTruthy();
        expect(onUnderlyingClose).not.toHaveBeenCalled();
        expect(screen.getByRole("main", { name: "设置底层" })).toBeTruthy();
      }
    }
    for (const [label, value] of Object.entries(values)) {
      expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(value);
    }
    fireEvent.click(screen.getByRole("button", { name: "添加市场", exact: true }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "save failed");
    expect((screen.getByLabelText("来源") as HTMLInputElement).value).toBe(values["来源"]);
    expect((screen.getByLabelText("Git 引用") as HTMLInputElement).value).toBe(values["Git 引用"]);
    expect((screen.getByLabelText("稀疏路径") as HTMLTextAreaElement).value).toBe(values["稀疏路径"]);

    fireEvent.keyDown(screen.getByLabelText("来源"), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "添加插件市场" })).toBeNull();
    expect(onUnderlyingClose).not.toHaveBeenCalled();
    expect(screen.getByRole("main", { name: "设置底层" })).toBeTruthy();
  });

  it("FE-LOCAL-PLUGIN-UNINSTALL-EXTRA-CONFIRMATION: submits local plugin DELETE directly on single click, prevents duplicate calls while pending, returns to list, allows retry on failure, and hides uninstall for policy_managed", async () => {
    const localPlugin = { id: "local-skill@team", name: "local-skill", path: "/plugins/local-skill", enabled: true, managed: true, policy_managed: false, source_kind: "directory", skill_count: 1 };
    const managedPolicyPlugin = { id: "policy@corp", name: "policy", path: "/plugins/policy", enabled: true, managed: true, policy_managed: true };
    let resolveDelete!: (res: Response) => void;
    let removed = false;
    let failFirstDelete = true;
    useAppStore.setState({ workingDirectory: "/workspace/local-plugin", draft: "KEEP_PLUGIN_DRAFT" });

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Promise.resolve(Response.json({ marketplaces: [] }));
      if (init?.method === "DELETE") {
        if (failFirstDelete) {
          failFirstDelete = false;
          return Promise.resolve(new Response("temporary uninstall error", { status: 500 }));
        }
        return new Promise<Response>((resolve) => {
          resolveDelete = (res) => { removed = true; resolve(res); };
        });
      }
      return Promise.resolve(Response.json({
        plugins: removed ? [managedPolicyPlugin] : [localPlugin, managedPolicyPlugin],
      }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PluginsTab />);
    // policy_managed hides uninstall button
    fireEvent.click(await screen.findByRole("button", { name: `查看插件详情 ${managedPolicyPlugin.id}` }));
    expect(screen.queryByRole("button", { name: "卸载插件", exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));

    // Open local plugin details and click uninstall -> confirms via dialog, fails cleanly, remains retryable
    fireEvent.click(await screen.findByRole("button", { name: `查看插件详情 ${localPlugin.id}` }));
    const uninstallBtn = await screen.findByRole("button", { name: "卸载插件", exact: true });
    fireEvent.click(uninstallBtn);
    await confirmUninstallDialog();
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("temporary uninstall error"), "error"));
    expect(uninstallBtn).toHaveProperty("disabled", false);

    // Retry once -> confirms, enters pending immediately (disabled against double click), single DELETE submitted
    fireEvent.click(uninstallBtn);
    await confirmUninstallDialog();
    await waitFor(() => expect(uninstallBtn).toHaveProperty("disabled", true));
    fireEvent.click(uninstallBtn);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(2);

    await act(async () => {
      resolveDelete(Response.json({ plugins: [managedPolicyPlugin], runtime_refresh: { ok: true } }));
    });
    await waitFor(() => expect(screen.getByRole("button", { name: `查看插件详情 ${managedPolicyPlugin.id}` })).toBeTruthy());
    expect(screen.queryByRole("button", { name: `查看插件详情 ${localPlugin.id}` })).toBeNull();
    expect(useAppStore.getState().draft).toBe("KEEP_PLUGIN_DRAFT");
  });

  it("FE-PLUGIN-CATALOG-CONTROLS-MISSING-COLD-CSS: cold catalog entry imports shared .settings-toggle and .settings-spin styles with no warm duplicate drift", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const pluginsSource = readFileSync(resolve(__dirname, "./PluginsTab.tsx"), "utf8");
    const marketplaceSource = readFileSync(resolve(__dirname, "./SkillsMarketplace.tsx"), "utf8");
    const settingsSource = readFileSync(resolve(__dirname, "./SettingsCenter.tsx"), "utf8");
    const sharedCss = readFileSync(resolve(__dirname, "../styles/shared-controls.css"), "utf8");
    const settingsCss = readFileSync(resolve(__dirname, "./SettingsCenter.css"), "utf8");

    expect(pluginsSource).toContain('import "../styles/shared-controls.css"');
    expect(marketplaceSource).toContain('import "../styles/shared-controls.css"');
    expect(settingsSource).toContain('import "../styles/shared-controls.css"');
    expect(sharedCss).toMatch(/\.settings-toggle\s*\{[^}]*width:\s*32px;[^}]*height:\s*20px;/s);
    expect(sharedCss).toMatch(/\.settings-toggle\s*>\s*span\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;/s);
    expect(sharedCss).toMatch(/\.settings-toggle\s*>\s*span\s*\{[^}]*transform:\s*translateX\(2px\)/s);
    expect(sharedCss).toMatch(/\.settings-toggle\[data-active="true"\]\s*>\s*span\s*\{[^}]*transform:\s*translateX\(14px\)/s);
    expect(sharedCss).toMatch(/\.settings-spin\s*\{[^}]*animation:\s*spin var\(--duration-spin\) linear infinite;/s);
    expect(sharedCss).toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(settingsCss).not.toMatch(/^\.settings-toggle\s*\{/m);
    expect(settingsCss).not.toMatch(/^\.settings-spin\s*\{/m);
  });

  it("FE-PLUGIN-SETTINGS-SEARCH-EMPTY-STATE: shows localized empty state when search matches zero installed plugins and restores list on clear", async () => {
    const installed = [
      { id: "alpha@local", name: "alpha", displayName: "Alpha Helper", description: "First plugin", path: "C:/plugins/alpha", enabled: true },
      { id: "beta@local", name: "beta", displayName: "Beta Helper", description: "Second plugin", path: "C:/plugins/beta", enabled: false },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(
      new URL(String(input)).pathname.endsWith("/marketplaces")
        ? { marketplaces: [] }
        : { plugins: installed },
    )));
    const view = render(<LanguageProvider locale="zh-CN"><PluginsTab active search="" /></LanguageProvider>);
    expect(await screen.findByText("Alpha Helper")).toBeTruthy();

    view.rerender(<LanguageProvider locale="zh-CN"><PluginsTab active search="zz-no-match-999" /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toBe("没有找到插件");
    expect(screen.queryByText("还没有本地插件")).toBeNull();
    expect(screen.queryByText("Alpha Helper")).toBeNull();

    view.rerender(<LanguageProvider locale="en-US"><PluginsTab active search="zz-no-match-999" /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toBe("No plugins found");

    view.rerender(<LanguageProvider locale="en-US"><PluginsTab active search="" /></LanguageProvider>);
    expect(screen.queryByText("No plugins found")).toBeNull();
    expect(screen.getByText("Alpha Helper")).toBeTruthy();
    expect(screen.getByText("Beta Helper")).toBeTruthy();
  });

  it("W8FE1-02: validates plugin file paths, size limits, and parses /plugins/:id/edit and /skills/manage/plugins/:id routes", () => {
    expect(validatePluginRelativePath("../escape.json", [], false).ok).toBe(false);
    expect(validatePluginRelativePath("/abs/path.json", [], false).ok).toBe(false);
    expect(validatePluginRelativePath("C:/bad.json", [], false).ok).toBe(false);
    expect(validatePluginRelativePath("CON", [], false).ok).toBe(false);
    expect(validatePluginRelativePath("skills/dup.md", ["skills/dup.md"], false).ok).toBe(false);
    expect(validatePluginRelativePath("skills/new-skill/SKILL.md", ["plugin.json"], false)).toMatchObject({
      ok: true,
      normalized: "skills/new-skill/SKILL.md",
    });

    expect(validatePluginContentSize("x".repeat(PLUGIN_MAX_FILE_BYTES + 1), { currentFileCount: 1, currentTotalBytes: 0 }).ok).toBe(false);
    expect(validatePluginContentSize("hello", { currentFileCount: PLUGIN_MAX_ARCHIVE_FILES, currentTotalBytes: 0, isNewFile: true }).ok).toBe(false);
    expect(validatePluginContentSize("hello", { currentFileCount: 10, currentTotalBytes: 4096 }).ok).toBe(true);

    expect(parsePluginEditorRoute("/plugins/demo%40local/edit")).toEqual({ pluginId: "demo@local", mode: "edit" });
    expect(parsePluginEditorRoute("/skills/manage/plugins/demo%40local")).toEqual({ pluginId: "demo@local", mode: "manage" });
    expect(parsePluginEditorRoute("/", "#/plugins/hash-plugin/edit")).toEqual({ pluginId: "hash-plugin", mode: "edit" });
    expect(parsePluginEditorRoute("/other/page")).toBeNull();
    // W10FW8-08: malformed percent-encoding returns null without throwing URIError
    expect(() => parsePluginEditorRoute("/plugins/%E0%A4%A/edit")).not.toThrow();
    expect(parsePluginEditorRoute("/plugins/%E0%A4%A/edit")).toBeNull();
    expect(parsePluginEditorRoute("/skills/manage/plugins/%E0%A4%A")).toBeNull();
  });

  it("W8FE1-02: opens PluginEditorPage from installed plugin detail and completes CRUD/save/validate/package/agent handoff via allowlisted /api/plugins/{id}/files/* endpoints", async () => {
    closePluginEditor();
    const installed = {
      id: "demo@local",
      name: "demo",
      displayName: "Demo Plugin",
      version: "1.0.0",
      description: "Initial description",
      path: "/Users/me/.minicode/extensions/plugins/installed/demo",
      enabled: true,
    };
    const manifestJson = JSON.stringify({
      name: "demo",
      version: "1.0.0",
      description: "Initial description",
      interface: {
        displayName: "Demo Plugin",
        shortDescription: "Short",
        category: "Developer Tools",
        capabilities: ["Interactive"],
        defaultPrompt: ["Run demo"],
      },
    }, null, 2);

    const fileWrites: Array<{ path: string; expected_etag?: string; content: string; workspace_root?: string }> = [];
    const mkdirCalls: Array<{ path: string }> = [];
    const renameCalls: Array<{ from_path: string; to_path: string }> = [];
    const deleteCalls: string[] = [];
    const workspaceApiCalls: string[] = [];
    let treeFiles = [
      { name: "plugin.json", path: "plugin.json", is_dir: false, size_bytes: manifestJson.length, depth: 0 },
      { name: "skills", path: "skills", is_dir: true, size_bytes: 0, depth: 0 },
      { name: "SKILL.md", path: "skills/SKILL.md", is_dir: false, size_bytes: 42, depth: 1 },
    ];
    const encodedId = encodeURIComponent(installed.id);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith("/api/workspace/")) {
        workspaceApiCalls.push(url.pathname);
        return new Response(JSON.stringify({ detail: "Forbidden workspace API must not be used" }), { status: 403 });
      }
      if (url.pathname === "/api/plugins/marketplaces") {
        return Response.json({ marketplaces: [] });
      }
      if (url.pathname === "/api/plugins") {
        return Response.json({ plugins: [installed] });
      }
      if (url.pathname === `/api/plugins/${encodedId}/files/tree` && (!init?.method || init.method === "GET")) {
        return Response.json({
          plugin_id: installed.id,
          root: installed.path,
          editable: true,
          files: treeFiles,
        });
      }
      if (url.pathname === `/api/plugins/${encodedId}/files/content` && (!init?.method || init.method === "GET")) {
        const reqPath = url.searchParams.get("path") || "";
        return Response.json({
          plugin_id: installed.id,
          path: reqPath,
          editable: true,
          content: reqPath === "plugin.json" ? manifestJson : "# Skill",
          etag: "sha-initial-1",
          content_hash: "sha-initial-1",
          size_bytes: manifestJson.length,
        });
      }
      if (url.pathname === `/api/plugins/${encodedId}/files/content` && init?.method === "PUT") {
        const body = JSON.parse(String(init.body || "{}")) as {
          path: string;
          expected_etag?: string;
          content: string;
          workspace_root?: string;
        };
        fileWrites.push(body);
        if (body.expected_etag === "") {
          treeFiles = [
            ...treeFiles,
            { name: body.path.split("/").pop() || body.path, path: body.path, is_dir: false, size_bytes: body.content.length, depth: 0 },
          ];
        }
        return Response.json({
          plugin_id: installed.id,
          path: body.path,
          created: body.expected_etag === "",
          etag: "sha-updated-2",
          content_hash: "sha-updated-2",
          size_bytes: body.content.length,
        });
      }
      if (url.pathname === `/api/plugins/${encodedId}/files/mkdir` && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as { path: string };
        mkdirCalls.push(body);
        treeFiles = [...treeFiles, { name: body.path, path: body.path, is_dir: true, size_bytes: 0, depth: 0 }];
        return Response.json({ plugin_id: installed.id, path: body.path, created: true });
      }
      if (url.pathname === `/api/plugins/${encodedId}/files/rename` && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as { from_path: string; to_path: string };
        renameCalls.push(body);
        treeFiles = treeFiles.map((f) => (f.path === body.from_path ? { ...f, path: body.to_path, name: body.to_path } : f));
        return Response.json({ plugin_id: installed.id, from_path: body.from_path, to_path: body.to_path });
      }
      if (url.pathname === `/api/plugins/${encodedId}/files` && init?.method === "DELETE") {
        const delPath = url.searchParams.get("path") || "";
        deleteCalls.push(delPath);
        treeFiles = treeFiles.filter((f) => f.path !== delPath);
        return Response.json({ plugin_id: installed.id, path: delPath, deleted: true });
      }
      if (url.pathname === "/api/plugins/validate" && init?.method === "POST") {
        return Response.json({
          ok: true,
          plugin: { name: "demo", version: "1.2.0", file_count: 2, total_bytes: 512, skill_count: 1, mcp_server_count: 0 },
          warnings: [],
          errors: [],
          excluded: [],
        });
      }
      if (url.pathname === "/api/plugins/package" && init?.method === "POST") {
        return Response.json({
          ok: true,
          package: { name: "demo-1.2.0.zip", path: "/tmp/demo-1.2.0.zip", file_count: 2, total_bytes: 1024 },
        });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    useAppStore.setState({ workingDirectory: "/workspace", draft: "" });

    // 1. Entry from PluginsTab installed detail opens PluginEditorRoute
    const tabView = render(<LanguageProvider locale="zh-CN"><PluginsTab active /></LanguageProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 demo@local" }));
    fireEvent.click(screen.getByTestId("plugin-detail-edit"));
    expect(getPluginEditorRoute()).toMatchObject({ pluginId: "demo@local", pluginPath: installed.path, mode: "edit" });
    tabView.unmount();

    // 2. Render PluginEditorPage for installed plugin in STATE_ROOT (editable: true!) and run manifest edit -> save -> create/mkdir/rename -> validate -> package -> Agent handoff
    render(
      <LanguageProvider locale="zh-CN">
        <PluginEditorPage target={{ pluginId: "demo@local", pluginPath: installed.path, pluginName: "Demo Plugin", mode: "edit" }} />
      </LanguageProvider>,
    );
    expect(await screen.findByTestId("plugin-manifest-form")).toBeTruthy();
    expect(screen.queryByTestId("plugin-readonly-banner")).toBeNull();

    const versionInput = screen.getByDisplayValue("1.0.0") as HTMLInputElement;
    fireEvent.change(versionInput, { target: { value: "1.2.0" } });

    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    await waitFor(() => expect(fileWrites).toHaveLength(1));
    expect(fileWrites[0].path).toBe("plugin.json");
    expect(fileWrites[0].expected_etag).toBe("sha-initial-1");
    expect(fileWrites[0].workspace_root).toBe("/workspace");
    expect(JSON.parse(fileWrites[0].content)).toMatchObject({ name: "demo", version: "1.2.0" });

    // Create folder via POST /api/plugins/{id}/files/mkdir
    fireEvent.click(screen.getByRole("button", { name: "新建文件夹" }));
    fireEvent.change(screen.getByLabelText("新文件夹相对路径"), { target: { value: "scripts" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(mkdirCalls).toEqual([{ path: "scripts", workspace_root: "/workspace" }]));

    // Create file via PUT /api/plugins/{id}/files/content with expected_etag=""
    fireEvent.click(screen.getByRole("button", { name: "新建文件" }));
    fireEvent.change(screen.getByLabelText("新文件相对路径"), { target: { value: "notes.md" } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(fileWrites).toHaveLength(2));
    expect(fileWrites[1]).toMatchObject({ path: "notes.md", expected_etag: "" });

    // Rename file via POST /api/plugins/{id}/files/rename
    fireEvent.click(await screen.findByRole("button", { name: "重命名 notes.md" }));
    fireEvent.change(screen.getByLabelText("重命名路径"), { target: { value: "README.md" } });
    fireEvent.click(screen.getByRole("button", { name: "重命名" }));
    await waitFor(() => expect(renameCalls).toEqual([{ from_path: "notes.md", to_path: "README.md", workspace_root: "/workspace" }]));

    // Never falls back to /api/workspace/*
    expect(workspaceApiCalls).toEqual([]);
    expect(deleteCalls).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: /校验插件/ }));
    expect(await screen.findByTestId("plugin-validation-report")).toBeTruthy();
    expect(screen.getByTestId("plugin-validation-report").textContent).toContain("校验通过");

    fireEvent.click(screen.getByRole("button", { name: /导出 ZIP/ }));
    expect(await screen.findByTestId("plugin-package-report")).toBeTruthy();
    expect(screen.getByTestId("plugin-package-report").textContent).toContain("/tmp/demo-1.2.0.zip");

    fireEvent.click(screen.getByRole("button", { name: /用智能体编辑/ }));
    expect(useAppStore.getState().draft).toContain(installed.path);
    expect(useAppStore.getState().draft).toContain("README.md");
    closePluginEditor();
  });

  it("W10FW8-06 + W10FW8-07 + W8FE1-02: handles 409 etag conflict with reload, editable=false bundled read-only preview, and 413/415 content errors", async () => {
    const manifestV1 = JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2);
    const manifestV2 = JSON.stringify({ name: "demo", version: "2.0.0" }, null, 2);
    const demoId = encodeURIComponent("demo@local");
    let readCount = 0;

    // Part A: 409 etag conflict on PUT /api/plugins/{id}/files/content + reload from disk
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
      if (url.pathname === `/api/plugins/${demoId}/files/tree`) {
        return Response.json({
          plugin_id: "demo@local",
          root: "/Users/me/.minicode/extensions/plugins/installed/demo",
          editable: true,
          files: [
            { name: "plugin.json", path: "plugin.json", is_dir: false, size_bytes: manifestV1.length, depth: 0 },
            { name: "icon.png", path: "icon.png", is_dir: false, size_bytes: 512, depth: 0 },
            { name: "huge.txt", path: "huge.txt", is_dir: false, size_bytes: 2 * 1024 * 1024, depth: 0 },
          ],
        });
      }
      if (url.pathname === `/api/plugins/${demoId}/files/content` && (!init?.method || init.method === "GET")) {
        const reqPath = url.searchParams.get("path") || "";
        if (reqPath === "icon.png") {
          return new Response(JSON.stringify({ detail: "Binary or non-UTF-8 plugin files cannot be edited as text." }), { status: 415 });
        }
        if (reqPath === "huge.txt") {
          return new Response(JSON.stringify({ detail: "Plugin file exceeds 1 MiB editor limit." }), { status: 413 });
        }
        if (reqPath !== "plugin.json") {
          return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 });
        }
        readCount += 1;
        return Response.json({
          plugin_id: "demo@local",
          path: "plugin.json",
          editable: true,
          content: readCount === 1 ? manifestV1 : manifestV2,
          etag: readCount === 1 ? "etag-v1" : "etag-v2",
          content_hash: readCount === 1 ? "etag-v1" : "etag-v2",
        });
      }
      if (url.pathname === `/api/plugins/${demoId}/files/content` && init?.method === "PUT") {
        return new Response(
          JSON.stringify({ detail: "Plugin file changed on disk since it was loaded (etag conflict)." }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      return Response.json({});
    }));

    const conflictView = render(
      <LanguageProvider locale="zh-CN">
        <PluginEditorPage target={{ pluginId: "demo@local", pluginPath: "/Users/me/.minicode/extensions/plugins/installed/demo", pluginName: "Demo", mode: "edit" }} />
      </LanguageProvider>,
    );
    expect(await screen.findByTestId("plugin-manifest-form")).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue("1.0.0"), { target: { value: "1.1.0" } });
    fireEvent.click(screen.getByRole("button", { name: /保存/ }));
    expect(await screen.findByTestId("plugin-save-conflict")).toBeTruthy();
    fireEvent.click(screen.getByTestId("plugin-conflict-reload"));
    expect(await screen.findByDisplayValue("2.0.0")).toBeTruthy();

    // 415 binary & 413 oversized file errors surface cleanly
    fireEvent.click(screen.getByRole("button", { name: "icon.png" }));
    expect(await screen.findByText(/二进制或非 UTF-8 文件不支持文本编辑/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "huge.txt" }));
    expect(await screen.findByText(/文件超出 1 MiB 文本编辑上限/)).toBeTruthy();
    conflictView.unmount();

    // Part B: bundled/untrusted plugin returns editable: false -> read-only banner + content still readable + write actions disabled
    const sysId = encodeURIComponent("sys@bundled");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
      if (url.pathname === `/api/plugins/${sysId}/files/tree`) {
        return Response.json({
          plugin_id: "sys@bundled",
          root: "/app/bundled/plugins/sys",
          editable: false,
          files: [{ name: "plugin.json", path: "plugin.json", is_dir: false, size_bytes: 32, depth: 0 }],
        });
      }
      if (url.pathname === `/api/plugins/${sysId}/files/content`) {
        return Response.json({
          plugin_id: "sys@bundled",
          path: "plugin.json",
          editable: false,
          content: JSON.stringify({ name: "sys", version: "1.0.0" }),
          etag: "bundled-etag",
        });
      }
      if (url.pathname === "/api/plugins/validate") {
        return Response.json({ ok: true, warnings: [], errors: [], excluded: [], plugin: { name: "sys", file_count: 1, total_bytes: 100 } });
      }
      return Response.json({});
    }));

    render(
      <LanguageProvider locale="zh-CN">
        <PluginEditorPage
          target={{
            pluginId: "sys@bundled",
            pluginPath: "/app/bundled/plugins/sys",
            pluginName: "Sys Plugin",
            mode: "edit",
          }}
        />
      </LanguageProvider>,
    );
    expect(await screen.findByTestId("plugin-readonly-banner")).toBeTruthy();
    // Bundled plugin content is still viewable in read-only mode
    expect((await screen.findByDisplayValue("sys") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "新建文件" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "新建文件夹" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /保存/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /校验插件/ }));
    expect(await screen.findByTestId("plugin-validation-report")).toBeTruthy();
  });

  it("AUDIT261204-W5CSS-02: enforces WCAG-safe semantic token pairings across AccountMenu, EditorChrome, and PluginsTab CSS", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const accountCss = readFileSync(resolve(__dirname, "../shell/AccountMenu.css"), "utf8");
    const editorCss = readFileSync(resolve(__dirname, "../panels/EditorChrome.css"), "utf8");
    const pluginsCss = readFileSync(resolve(__dirname, "./PluginsTab.css"), "utf8");

    // 1. The native profile Help flyout uses its source opaque surface token.
    const accountHelpBlock = accountCss.match(/\.context-menu-surface\.mc-native-profile-help-menu\s*\{[^}]*\}/)?.[0] ?? "";
    expect(accountHelpBlock).toContain("background: var(--codex-surface-elevated-secondary);");
    expect(accountHelpBlock).toContain("backdrop-filter: none;");
    expect(accountCss).not.toContain(".mc-account-inline-btn");

    // 2. EditorChrome Next-Edit accept button must pair --accent-primary with --text-on-accent, never --surface-base.
    const nextEditAcceptLine = editorCss.match(/\.mc-next-edit-btn-accept\s*\{[^}]*\}/)?.[0] ?? "";
    expect(nextEditAcceptLine).toContain("background: var(--accent-primary);");
    expect(nextEditAcceptLine).toContain("color: var(--text-on-accent);");
    expect(nextEditAcceptLine).not.toContain("color: var(--surface-base)");

    // 3. PluginsTab switch thumb must not use --surface-base on dark tracks, must provide disabled state, and must not reference removed --prose-font-size.
    expect(pluginsCss).not.toContain("--prose-font-size");
    const switchThumbRule = pluginsCss.match(/\.plugin-switch i\s*\{[^}]*\}/)?.[0] ?? "";
    expect(switchThumbRule).toContain("background: var(--text-primary);");
    expect(switchThumbRule).not.toContain("var(--surface-base)");
    expect(pluginsCss).toContain(".plugin-switch input:checked + span i { transform: translateX(12px); background: var(--text-on-accent); }");
    expect(pluginsCss).toContain(".plugin-switch:has(input:disabled) { cursor: not-allowed; }");
    expect(pluginsCss).toContain(".plugin-switch input:disabled + span { opacity: 0.45; cursor: not-allowed; }");
  });

  it("F-W10b-1 (W5CSS/W6CSS/W7CSS): enforces semantic tokens, portal z-dialog, focus rings, reduced-motion guards, and zero ghost tokens", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const readCss = (rel: string) => readFileSync(resolve(__dirname, rel), "utf8");

    // W5CSS-03..10
    expect(readCss("./PullRequestsModal.css")).toContain("#root .unified-search-dialog.command-palette-surface.mc-pr-dialog");
    expect(readCss("./PullRequestsModal.css")).toContain(".mc-pr-topbar .mc-icon-btn");
    expect(readCss("../panels/LiveMarkdownEditor.css")).not.toContain("--hover-bg");
    expect(readCss("../components/image-preview/image-view-dialog.css")).toContain("z-index: var(--z-dialog)");
    expect(readCss("../panels/EditorChrome.css")).toContain("z-index: var(--z-dialog)");
    expect(readCss("./PluginsTab.css")).toContain("z-index: var(--z-dialog)");
    expect(readCss("./PluginsTab.css")).not.toContain("#1878c4");
    expect(readCss("./StorageTab.css")).not.toContain("#0285ff");
    expect(readCss("./StorageTab.css")).toContain("var(--dialog-overlay)");
    expect(readCss("./SkillsMarketplace.css")).toContain(".skills-search:focus-within");
    expect(readCss("../chat/InlineAgentPrompt.css")).toContain(".inline-request-input:focus-within");
    expect(readCss("../chat/visualizations/visualizations.css")).toContain("prefers-reduced-motion: reduce");
    expect(readCss("../panels/BrowserPanel.css")).toContain("@media (hover: none), (pointer: coarse)");
    expect(readCss("../shell/tabs/SourcesTab.css")).toContain("@media (hover: none), (pointer: coarse)");

    // W6CSS-03/04/07/08/09
    expect(readCss("./FileTypeHandlersTab.css")).not.toContain("--bg-hover");
    expect(readCss("./FileTypeHandlersTab.css")).not.toContain("--text-danger");
    expect(readCss("./BrowserIntegrationTab.css")).not.toContain("--surface-subtle");
    const permissionEditor = readCss("./BrowserUsePermissions.tsx");
    expect(permissionEditor).toContain('import "../shell/SidebarRenameDialog.css"');
    expect(permissionEditor).toContain('<input className="mc-sidebar-rename-input"');
    expect(readCss("../shell/SidebarRenameDialog.css")).toMatch(/\.mc-sidebar-rename-input\[aria-invalid="true"\]\s*\{[^}]*border-color:\s*var\(--color-text-danger\)[^}]*box-shadow:/);
    expect(readCss("./ClearBrowsingDataDialog.css")).toContain(".mc-clear-data-dialog .settings-row-title");
    expect(readCss("./thread-automation-panel.css")).toContain("z-index: var(--z-dialog)");
    expect(readCss("./thread-automation-panel.css")).toContain("background: var(--dialog-overlay)");
    expect(readCss("../chat/visualizations/visualization-prompt.css")).toContain(".mc-visualization-link-form:focus-within");
    expect(readCss("./AppearanceThemeSharing.css")).not.toContain("prefers-reduced-motion: no-preference");
    expect(readCss("./AppearanceThemeSharing.css")).toContain('html[data-reduced-motion="true"] .appearance-theme-import-spinner');
    expect(readCss("../chat/components/turn-plan-progress.css")).toContain('html[data-reduced-motion="true"] .turn-plan-pill');
    expect(readCss("./ImportSettingsTab.css")).not.toContain("#339cff");
    expect(readCss("./ImportSettingsTab.css")).not.toContain("#da6a44");
    expect(readCss("./GeneralTab.css")).toContain(".settings-open-source-back:hover:not(:disabled)");

    // W7CSS-02/03/04/05/07/08
    const sharedCss = readCss("../styles/shared-controls.css");
    expect(sharedCss).toContain(".settings-inline-error");
    expect(sharedCss).toContain(".settings-text-button");
    expect(readCss("./ConnectionsTab.css")).toContain(".remote-connection-dialog .mc-icon-btn");
    expect(readCss("./RemoteDirectoryPicker.css")).toContain(".remote-directory-dialog .mc-icon-btn");
    expect(readCss("./SourcePetsTab.css")).toContain(".settings-pet-customize-dialog .mc-icon-btn");
    expect(readCss("./BedrockSetup.css")).toContain('.bedrock-setup-content p[role="alert"]');
    expect(readCss("../chat/components/AsyncUserMessage.css")).not.toContain("--prose-font-size");
    expect(readCss("./HooksTab.css")).not.toContain("--motion-duration-fast");
    expect(readCss("../chat/diff/ChangesBranchComparison.css")).not.toContain("--viewer-control-height");
    const filesTreeCss = readCss("../shell/tabs/ConversationFilesTree.css");
    expect(filesTreeCss).not.toContain("!important");
    expect(filesTreeCss).toContain(".mc-file-tree-filter:focus-within");
    expect(filesTreeCss).toContain("--diff-added-foreground");
    expect(readCss("../panels/PreviewServerManager.css")).toContain("z-index: var(--z-context-menu)");
    expect(readCss("./SkillDetailsDialog.css")).toContain("z-index: var(--z-dialog)");
    expect(readCss("./SkillDetailsDialog.css")).not.toContain("background: white");
    expect(readCss("../panels/WorkspaceSearchPanel.css")).toContain("z-index:var(--z-dialog)");
    expect(readCss("../composer/CodeReviewMenu.css")).toContain("z-index: var(--z-dropdown)");
    expect(readCss("../composer/GuardianApprovalMenu.css")).toContain("z-index: var(--z-dropdown)");
    expect(readCss("../chat/components/user-image-attachments.css")).not.toContain("prefers-reduced-motion: no-preference");
    expect(readCss("./SourceEnvironmentsTab.css")).toContain('html[data-reduced-motion="true"] .source-environment-project-loading > svg');
    expect(readCss("../desktop/mini-quick-chat.css")).toContain("@media (hover: none), (pointer: coarse)");
    expect(readCss("../chat/cells/guardian-review.css")).toContain("@media (hover: none), (pointer: coarse)");
  });

  it("UI13-07 & W11UI-27: opens PluginInstallModal with Computer Use opt-in, shows Connect Apps checklist & onboarding card, inspects App Tools config.toml key path, exports ZIP, and renders 404 Not Found state", async () => {
    const cuaCatalog = {
      id: "computer-use@team",
      name: "computer-use",
      version: "1.0.0",
      capabilities: ["computer-use"],
      mcp_server_names: ["cua_server"],
      skill_summaries: [{ name: "setup-cua", displayName: "Setup CUA", description: "Configure CUA" }],
      app_count: 1,
      interface: { displayName: "Computer Use Pro", shortDescription: "Automate desktop apps" },
    };
    const installedCua = {
      id: "computer-use@team",
      name: "computer-use",
      displayName: "Computer Use Pro",
      path: "/plugins/computer-use",
      marketplace: "team",
      enabled: true,
      managed: true,
      mcp_server_count: 1,
      mcp_server_names: ["cua_server"],
      app_count: 1,
      skill_count: 1,
    };
    let installed = false;
    let packageCalled = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) {
        return Response.json({
          marketplaces: [{ name: "team", directory: "personal", status: "ready", source: { source: "directory", path: "/local" }, plugins: [cuaCatalog] }],
        });
      }
      if (url.pathname.endsWith("/install") && init?.method === "POST") {
        installed = true;
        return Response.json({ plugins: [installedCua], runtime_refresh: { ok: true } });
      }
      if (url.pathname.endsWith("/package") && init?.method === "POST") {
        packageCalled = true;
        return Response.json({ archive_path: "/tmp/computer-use.zip" });
      }
      if (url.pathname === "/api/apps") {
        return Response.json({
          apps: [{ id: "desktop_ctrl", name: "Desktop Controller", enabled: false, callable: false, plugin_ids: ["computer-use@team"] }],
          installed_ids: ["desktop_ctrl"],
          disabled_ids: ["desktop_ctrl"],
          route_available: true,
        });
      }
      return Response.json({ plugins: installed ? [installedCua] : [] });
    }));

    render(<PluginsTab catalog />);
    fireEvent.click(screen.getByRole("tab", { name: "个人", exact: true }));
    const installBtn = await screen.findByRole("button", { name: "安装插件 computer-use@team" });
    fireEvent.click(installBtn);

    // Codex 26.1218 installs directly from the preview (no per-install Computer Use opt-in gate)
    const confirmBtn = (await screen.findByTestId("plugin-install-confirm")) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    expect(screen.queryByTestId("plugin-install-computer-use-optin")).toBeNull();
    fireEvent.click(confirmBtn);

    // Post-install Connect Apps step + Onboarding card appear
    expect(await screen.findByTestId("plugin-install-connect-apps")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(await screen.findByTestId("plugin-onboarding-card")).toBeTruthy();

    // Open detail -> MCP Settings + Export ZIP + App Tools diagnostic config.toml key path
    fireEvent.click(screen.getByRole("button", { name: "查看插件详情 computer-use@team" }));
    expect(await screen.findByTestId("plugin-detail-settings")).toBeTruthy();
    fireEvent.click(screen.getByTestId("plugin-detail-export-zip"));
    await waitFor(() => expect(packageCalled).toBe(true));

    fireEvent.click(screen.getByTestId("plugin-detail-app-tools"));
    expect(await screen.findByTestId("plugin-app-tools-dialog")).toBeTruthy();
    expect((await screen.findByTestId("plugin-app-recovery-key-desktop_ctrl")).textContent).toContain("apps.desktop_ctrl.enabled = true");
    fireEvent.click(within(screen.getByTestId("plugin-app-tools-dialog")).getAllByRole("button", { name: "关闭" })[0]);

    // 404 Not Found state for unknown requested plugin id
    act(() => useAppStore.setState({ skillsMarketplaceSelectedPluginId: "missing@unknown" }));
    expect(await screen.findByTestId("plugin-detail-not-found")).toBeTruthy();
  });

  it("W15A-HOLD-02: parses nested package.path from POST /api/plugins/package (revealing in desktop) and imports desktop .zip archives via attachments.pickFiles", async () => {
    desktopFixture.isDesktop = true;
    desktopFixture.pickFiles.mockResolvedValue([
      { kind: "file", name: "demo.zip", path: "/Users/dev/Downloads/demo.zip" },
    ]);
    const installedPlugin = {
      id: "demo@local",
      name: "demo",
      displayName: "Demo Plugin",
      path: "/plugins/demo",
      enabled: true,
      managed: true,
    };
    const importBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return Response.json({ marketplaces: [] });
      if (url.pathname.endsWith("/package") && init?.method === "POST") {
        // Exact backend/plugins/package.py:174-186 nested response shape
        return Response.json({
          ok: true,
          package: { name: "demo.zip", path: "/tmp/exports/demo.zip", file_count: 4, total_bytes: 2048 },
          validation: { ok: true, errors: [], warnings: [] },
        });
      }
      if (url.pathname.endsWith("/import") && init?.method === "POST") {
        importBodies.push(JSON.parse(String(init.body)));
        return Response.json({ plugins: [installedPlugin], runtime_refresh: { ok: true } });
      }
      return Response.json({ plugins: [installedPlugin] });
    }));

    render(<PluginsTab />);
    fireEvent.click(await screen.findByRole("button", { name: "查看插件详情 demo@local" }));
    fireEvent.click(await screen.findByTestId("plugin-detail-export-zip"));
    await waitFor(() => expect(desktopFixture.revealPath).toHaveBeenCalledWith("/tmp/exports/demo.zip"));
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("/tmp/exports/demo.zip"), "success");

    // Return to list and trigger desktop .zip import from Add menu
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "导入插件 .zip 压缩包" }));
    await waitFor(() => expect(desktopFixture.pickFiles).toHaveBeenCalledOnce());
    await waitFor(() => expect(importBodies).toContainEqual({
      source_path: "/Users/dev/Downloads/demo.zip",
      overwrite: false,
      marketplace: "local",
    }));
  });

  it("B6-W8: renders upstream 2-column animated skeleton grid while catalog marketplaces load and replaces it when loaded", async () => {
    let resolveMarketplaces!: (response: Response) => void;
    const marketplacesPromise = new Promise<Response>((resolve) => { resolveMarketplaces = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) return marketplacesPromise;
      return Response.json({ plugins: [] });
    }));

    const { container } = render(<PluginsTab catalog />);
    const skeleton = await screen.findByTestId("plugin-catalog-skeleton");
    expect(skeleton.getAttribute("role")).toBe("status");
    expect(skeleton.querySelector(".plugin-sr-only")?.textContent).toBe("正在加载插件…");
    expect(skeleton.querySelector(".plugin-catalog-skeleton-heading")).toBeTruthy();
    const rows = skeleton.querySelectorAll(".plugin-catalog-skeleton-row");
    expect(rows).toHaveLength(6);
    rows.forEach((row) => {
      expect(row.querySelector(".plugin-catalog-skeleton-icon")).toBeTruthy();
      expect(row.querySelectorAll(".plugin-catalog-skeleton-bar")).toHaveLength(2);
      expect(row.querySelector(".plugin-catalog-skeleton-action")).toBeTruthy();
    });
    expect(skeleton.querySelector(".plugin-discover-grid")).toBeTruthy();

    resolveMarketplaces(Response.json({
      marketplaces: [{
        name: "public",
        directory: "public",
        status: "ready",
        source: { source: "builtin" },
        plugins: [{ id: "alpha@public", name: "alpha", description: "Alpha plugin" }],
      }],
    }));
    await waitFor(() => expect(screen.queryByTestId("plugin-catalog-skeleton")).toBeNull());
    expect(await screen.findByText("alpha")).toBeTruthy();
    expect(container.querySelector(".plugin-discover-row")).toBeTruthy();
  });

  it("B6-W8: keeps Workspace and Teams directory tabs hidden in local mode and shows them conditionally when present", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) {
        return Response.json({
          marketplaces: [
            {
              name: "public",
              directory: "public",
              status: "ready",
              source: { source: "builtin" },
              plugins: [{ id: "pub@public", name: "pub", description: "Public plugin" }],
            },
            {
              name: "local-personal",
              directory: "personal",
              status: "ready",
              source: { source: "directory", path: "/local" },
              plugins: [{ id: "mine@local", name: "mine", description: "Personal plugin" }],
            },
          ],
        });
      }
      return Response.json({ plugins: [] });
    }));

    const localView = render(<PluginsTab catalog />);
    await screen.findByRole("tab", { name: "公开", exact: true });
    expect(screen.queryByRole("tab", { name: "工作区" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "团队" })).toBeNull();
    expect(screen.getAllByRole("tab").map((tab) => tab.getAttribute("data-directory"))).toEqual(["public", "personal"]);
    localView.unmount();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/marketplaces")) {
        return Response.json({
          marketplaces: [
            {
              name: "public",
              directory: "public",
              status: "ready",
              source: { source: "builtin" },
              plugins: [{ id: "pub@public", name: "pub", description: "Public plugin" }],
            },
            {
              name: "acme-ws",
              directory: "workspace",
              organization: { structure: "workspace", name: "Acme Workspace" },
              status: "ready",
              source: { source: "remote" },
              plugins: [
                { id: "ws-only@acme", name: "ws-only", description: "Workspace plugin" },
                { id: "team-tool@acme", name: "team-tool", description: "Shared team plugin", teams: [{ id: "eng" }] },
              ],
            },
            {
              name: "local-personal",
              directory: "personal",
              status: "ready",
              source: { source: "directory", path: "/local" },
              plugins: [{ id: "mine@local", name: "mine", description: "Personal plugin" }],
            },
          ],
        });
      }
      return Response.json({ plugins: [] });
    }));

    render(<PluginsTab catalog />);
    await waitFor(() => expect(screen.getAllByRole("tab").map((tab) => tab.getAttribute("data-directory"))).toEqual(["public", "workspace", "teams", "personal"]));

    fireEvent.click(screen.getByRole("tab", { name: "Acme Workspace", exact: true }));
    expect(await screen.findByText("ws-only")).toBeTruthy();
    expect(screen.getByText("team-tool")).toBeTruthy();
    expect(screen.queryByText("pub")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "团队", exact: true }));
    expect(await screen.findByText("team-tool")).toBeTruthy();
    expect(screen.queryByText("ws-only")).toBeNull();
  });

  it("handles empty {} and malformed marketplace/plugin payloads without throwing", async () => {
    const onMarketplacesChange = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/plugins/marketplaces") {
        return Response.json({});
      }
      return Response.json({});
    }));

    const view = render(<PluginsTab catalog onMarketplacesChange={onMarketplacesChange} />);
    await waitFor(() => expect(onMarketplacesChange).toHaveBeenCalledWith(0));
    expect(await screen.findByText("没有找到插件")).toBeTruthy();
    view.unmount();

    const onMarketplacesChangeMalformed = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/plugins/marketplaces") {
        return Response.json({
          marketplaces: [
            null,
            { name: "broken-missing", status: "ready", directory: "public" },
            { name: "broken-non-array", status: "ready", directory: "teams", plugins: {} },
            {
              name: "valid-public",
              status: "ready",
              directory: "public",
              source: { source: "remote" },
              plugins: [{ id: "ok@pub", name: "ok-plugin", description: "Healthy plugin" }],
            },
          ],
        });
      }
      return Response.json({ plugins: "not-an-array", runtime_refresh: { ok: false, warnings: "bad", errors: {} } });
    }));

    render(<PluginsTab catalog onMarketplacesChange={onMarketplacesChangeMalformed} />);
    expect(await screen.findByText("ok-plugin")).toBeTruthy();
    expect(onMarketplacesChangeMalformed).toHaveBeenCalledWith(3);
  });

  it("handles non-array marketplaces payload without throwing", async () => {
    const onMarketplacesChange = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ marketplaces: "not-an-array" })));

    render(<PluginsTab catalog onMarketplacesChange={onMarketplacesChange} />);
    await waitFor(() => expect(onMarketplacesChange).toHaveBeenCalledWith(0));
    expect(await screen.findByText("没有找到插件")).toBeTruthy();
  });

  it("strips non-object items and entries missing id or name inside source.plugins", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/plugins/marketplaces") {
        return Response.json({
          marketplaces: [
            {
              name: "public-mixed",
              status: "ready",
              directory: "public",
              source: { source: "remote" },
              plugins: [
                null,
                "not-an-object",
                123,
                [],
                { name: "missing-id", description: "Should be stripped" },
                { id: "missing-name@pub", description: "Should be stripped" },
                { id: "   ", name: "blank-id", description: "Should be stripped" },
                { id: "blank-name@pub", name: "", description: "Should be stripped" },
                { id: "ok@pub", name: "ok-plugin", description: "Healthy plugin" },
              ],
            },
            {
              name: "teams-invalid-only",
              status: "ready",
              directory: "teams",
              source: { source: "remote" },
              plugins: [null, { id: "no-name" }],
            },
          ],
        });
      }
      return Response.json({ plugins: [] });
    }));

    render(<PluginsTab catalog />);
    expect(await screen.findByText("ok-plugin")).toBeTruthy();
    expect(screen.queryByText("missing-id")).toBeNull();
    expect(screen.queryByText("blank-id")).toBeNull();
    expect(screen.queryByText("Should be stripped")).toBeNull();
    expect(screen.queryByRole("tab", { name: "团队" })).toBeNull();
  });

  it("strips non-object items and entries missing non-empty name or path from installed plugins[]", async () => {
    const onPluginsChange = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/plugins/marketplaces") {
        return Response.json({ marketplaces: [] });
      }
      return Response.json({
        plugins: [
          null,
          "not-an-object",
          99,
          [],
          { name: "missing-path", enabled: true },
          { path: "/plugins/missing-name", enabled: true },
          { name: "   ", path: "/plugins/blank-name", enabled: true },
          { name: "blank-path", path: "   ", enabled: true },
          { name: 123, path: "/plugins/num-name", enabled: true },
          { name: "num-path", path: 456, enabled: true },
          { id: "ok@local", name: "valid-installed", path: "/plugins/valid", enabled: "false" },
        ],
      });
    }));

    render(<PluginsTab onPluginsChange={onPluginsChange} />);
    await waitFor(() => expect(onPluginsChange).toHaveBeenCalledWith(1));
    expect(await screen.findByText("valid-installed")).toBeTruthy();
    expect(screen.queryByText("missing-path")).toBeNull();
    expect(screen.queryByText("blank-path")).toBeNull();
    expect(screen.getByRole("switch", { name: "启用插件 ok@local" }).getAttribute("aria-checked")).toBe("false");
  });

  it("shows 49173 stale refresh message when plugins are already loaded and wires skills.appsPage.* labels", async () => {
    let failPlugins = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/plugins/marketplaces") {
        return Response.json({ marketplaces: [] });
      }
      if (failPlugins) {
        return Response.json({ detail: "network down" }, { status: 500 });
      }
      return Response.json({
        plugins: [{ id: "ok@local", name: "valid-installed", path: "/plugins/valid", enabled: true }],
      });
    }));

    render(<LanguageProvider locale="zh-CN"><PluginsTab /></LanguageProvider>);
    await screen.findByText("valid-installed");
    const { captureExtensionSettingsOwner, publishExtensionSettingsChange } = await import("../lib/extension-settings-events");
    failPlugins = true;
    await act(async () => {
      publishExtensionSettingsChange("plugins", captureExtensionSettingsOwner(), { current: null });
    });
    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("未能刷新插件。此列表可能不是最新的。");
      expect(within(alert).getByRole("button", { name: "重试" })).toBeTruthy();
    });
    cleanup();

    failPlugins = false;
    render(<LanguageProvider locale="en-US"><PluginsTab catalog /></LanguageProvider>);
    expect(screen.getByLabelText("Search plugins")).toBeTruthy();
    expect(screen.getByRole("tablist", { name: "Plugin directory" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Public" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Personal" })).toBeTruthy();
  });
});
