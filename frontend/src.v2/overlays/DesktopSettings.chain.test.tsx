// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), command: vi.fn(), confirm: vi.fn(), open: vi.fn(), openLink: vi.fn() }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://settings.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: vi.fn(() => true), sendClientCommandAwaitResult: mocks.command }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "session-test" }) }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), isDesktop: () => false, openPath: mocks.open }));
vi.mock("./DialogService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./DialogService")>();
  return { ...actual, showConfirm: mocks.confirm };
});
vi.mock("../lib/open-preferred-target", () => ({ openPreferredWebLink: mocks.openLink }));
import { useAppStore } from "../stores";
import { HooksTab } from "./HooksTab";
import { ConfigTab } from "./ConfigTab";
import { StorageTab } from "./StorageTab";
import { ToastContainer } from "./ToastContainer";
import { WorktreesTab } from "./WorktreesTab";
import { SidebarLeft } from "../shell/SidebarLeft";

const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const configFields = { approval_policy: "on-request", sandbox_mode: "workspace-write", network_access: false, web_search: "cached", model_verbosity: "medium", model_reasoning_summary: "auto" };
const config = { path: "C:/settings.json", default_scope_id: "user", ...configFields, effective: configFields, origins: {}, requirements: {}, warnings: [],
  scopes: [{ id: "user", kind: "user", path: "C:/settings.json", version: "user-v1", values: {}, readonly: false,
    workspace_root: null, disabled_reason: null,
    source: { type: "user", display: "user (C:/settings.json)" } }] };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockReset().mockImplementation(async () => response({ sections: [] }));
  mocks.confirm.mockResolvedValue(true);
  useAppStore.setState({ settingsOpen: false, settingsTab: "general", workingDirectory: "", recentWorkspaces: [], conversations: [], isConnected: true, projectsOpen: false, projectEditTarget: null, appMode: "cowork", skillsMarketplaceOpen: false, shortcutsHelpOpen: false });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("trusts the displayed hook hash and reloads the returned effective state", async () => {
  const hook = { key: "config:pre_tool_use:0", event: "pre_tool_use", handler_type: "command", command: "node hook.js", source: "user", source_path: "C:/settings.json", enabled: true, is_managed: false, current_hash: "changed-hash", trust_status: "modified", timeout_seconds: 30 };
  mocks.fetch.mockImplementation(async (_url, init) => response({ hooks: [{ ...hook, ...(init?.method === "PUT" ? { trust_status: "trusted" } : {}) }], warnings: [] }));
  render(<HooksTab />);
  fireEvent.click(await screen.findByRole("button", { name: "用户配置", exact: true }));
  const trust = await screen.findByRole("button", { name: "全部信任" });
  expect(screen.getByRole("switch")).toHaveProperty("disabled", true);
  fireEvent.click(trust);
  await waitFor(() => expect(screen.getByRole("switch")).toHaveProperty("disabled", false));
  const request = mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(JSON.parse(request[1].body)).toEqual({ workspace_root: "", updates: [{ key: hook.key, trusted_hash: "changed-hash" }] });
});

it("saves sandbox selection to the real configuration endpoint", async () => {
  mocks.fetch.mockImplementation(async (_url, init) => {
    const patch = init?.method === "PUT" ? JSON.parse(init.body) : {};
    return response({ ...config, ...patch, effective: { ...configFields, ...patch } });
  });
  render(<ConfigTab active />);
  fireEvent.click(await screen.findByRole("button", { name: /^沙箱设置，当前：/ }));
  fireEvent.click(screen.getByRole("option", { name: /^只读/ }));
  await waitFor(() => expect(screen.queryByRole("switch", { name: "允许网络访问" })).toBeNull());
  const request = mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(new URL(request[0]).pathname).toBe("/api/settings/agent-config");
  expect(JSON.parse(request[1].body)).toEqual({ workspace_root: null, scope_id: "user", expected_version: "user-v1", sandbox_mode: "read-only" });
});

it("does not replace another workspace's Config page with an earlier save response", async () => {
  let finish!: (response: Response) => void;
  mocks.fetch.mockImplementation(async (url, init) => init?.method === "PUT" ? new Promise<Response>(resolve => { finish = resolve; }) : response({ ...config,
    effective: { ...configFields, network_access: new URL(url).searchParams.get("workspace_root") === "C:/B" } }));
  useAppStore.setState({ workingDirectory: "C:/A" });
  render(<ConfigTab active />);
  fireEvent.click(await screen.findByRole("switch", { name: "允许网络访问" }));
  act(() => useAppStore.setState({ workingDirectory: "C:/B" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "允许网络访问" }).getAttribute("aria-checked")).toBe("true"));
  await act(async () => finish(response({ ...config, network_access: false })));
  expect(screen.getByRole("switch", { name: "允许网络访问" }).getAttribute("aria-checked")).toBe("true");
});

it("uses Source worktree confirmation before persisting automatic deletion changes", async () => {
  let prefs = { worktree_root: "", default_worktree_root: "C:/home/worktrees", auto_cleanup_enabled: true, keep_count: 15, upstream_refresh_mode: "never" };
  mocks.fetch.mockImplementation(async (url, init) => {
    if (new URL(url).pathname.endsWith("/managed")) return response({ worktrees: [] });
    if (new URL(url).pathname.endsWith("/repositories")) return response({ repositories: [] });
    if (init?.method === "PUT") prefs = { ...prefs, ...JSON.parse(init.body) };
    return response(prefs);
  });
  mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(<WorktreesTab />);
  fireEvent.click(await screen.findByRole("switch", { name: "自动删除旧工作树" }));
  await act(async () => {});
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(0);
  fireEvent.click(screen.getByRole("switch", { name: "自动删除旧工作树" }));
  await waitFor(() => expect(screen.getByRole("spinbutton", { name: "保留的工作树数量" })).toHaveProperty("disabled", true));
  expect(JSON.parse(mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT")![1].body)).toEqual({ auto_cleanup_enabled: false });
});

it.each([false, true])("keeps all Worktrees refresh reads pending and retains an unsaved draft (first read fails=%s)", async firstFails => {
  const prefs = { worktree_root: "C:/original-worktrees", default_worktree_root: "C:/home/worktrees", auto_cleanup_enabled: true, keep_count: 15, upstream_refresh_mode: "never" };
  const reads: { path: string; finish: (value: Response) => void }[] = [];
  mocks.fetch.mockImplementation(url => new Promise<Response>(finish => { reads.push({ path: new URL(url).pathname, finish }); }));
  render(<WorktreesTab />);
  const refresh = screen.getByRole("button", { name: "刷新" });
  expect(refresh).toHaveProperty("disabled", true);
  expect(reads.map(read => read.path)).toEqual(["/api/settings/worktrees", "/api/settings/worktrees/managed", "/api/settings/worktrees/repositories"]);
  await act(async () => {
    reads[0].finish(response(prefs));
    reads[1].finish(response({ worktrees: [] }));
    reads[2].finish(response({ repositories: [] }));
  });
  await waitFor(() => expect(refresh).toHaveProperty("disabled", false));
  const root = screen.getByRole("textbox", { name: "工作树根目录" });
  expect(root).toHaveProperty("value", prefs.worktree_root);
  fireEvent.change(root, { target: { value: "C:/unsaved-root-draft" } });
  fireEvent.click(refresh);
  expect(refresh).toHaveProperty("disabled", true);
  expect(refresh.getAttribute("aria-busy")).toBe("true");
  expect(reads.slice(3).map(read => read.path)).toEqual(["/api/settings/worktrees", "/api/settings/worktrees/managed", "/api/settings/worktrees/repositories"]);
  await act(async () => { reads[3].finish(firstFails
    ? new Response(JSON.stringify({ detail: "Actual prefs read failed" }), { status: 500 })
    : response({ ...prefs, worktree_root: "C:/refreshed-server-root" })); });
  if (firstFails) expect(screen.getByRole("alert").textContent).toContain("Actual prefs read failed");
  expect(refresh).toHaveProperty("disabled", true);
  expect(refresh.getAttribute("aria-busy")).toBe("true");
  expect(root).toHaveProperty("value", "C:/unsaved-root-draft");
  await act(async () => {
    reads[4].finish(response({ worktrees: [{ path: "C:/managed/tree", repo_root: "C:/repo", branch: "feature", pinned: false, conversation_ids: [], can_remove: true, protection_reason: "" }] }));
  });
  expect(refresh).toHaveProperty("disabled", true);
  await act(async () => reads[5].finish(response({ repositories: [] })));
  await waitFor(() => expect(refresh).toHaveProperty("disabled", false));
  expect(refresh.getAttribute("aria-busy")).toBe("false");
  expect(root).toHaveProperty("value", "C:/unsaved-root-draft");
  if (firstFails) expect(screen.getByRole("alert").textContent).toContain("Actual prefs read failed");
  else {
    expect(screen.getByRole("button", { name: /^repo\s*1 个工作树$/ }).getAttribute("aria-expanded")).toBe("true");
    const tree = screen.getByRole("group", { name: "C:/managed/tree" });
    expect(within(tree).getByText("feature")).toBeTruthy();
    expect(within(tree).getByText("C:/managed/tree").getAttribute("title")).toBe("C:/managed/tree");
  }
});

it("rechecks Storage snapshots through the authoritative delete command and reports skips separately", async () => {
  const chats = ["deleted", "changed", "failed"].map((id, index) => ({ id, title: id, updated_at: "2026-01-01", archived: true, subagent_count: index, snapshot: { revision: index } }));
  mocks.fetch.mockImplementation(async url => response(new URL(url).pathname.endsWith("/review") ? { cutoff: "2026-07-01", days: 90, archived_only: true, chats, inventory: chats } : { path: "C:/data", total_bytes: 1024, categories: [
    { name: "chats", bytes: 0 }, { name: "archived", bytes: 0 }, { name: "subagents", bytes: 1024 },
    { name: "unclassified", bytes: 0 }, { name: "worktrees", bytes: 0 }, { name: "other", bytes: 0 },
  ] }));
  mocks.command.mockImplementation(async command => ({ level: command.conversation_id === "failed" ? "error" : command.conversation_id === "changed" ? "warning" : "success", data: { deleted: command.conversation_id === "deleted", reason: command.conversation_id === "changed" ? "storage_review_changed" : undefined } }));
  render(<><StorageTab /><ToastContainer /></>);
  await waitFor(() => expect((screen.getByRole("button", { name: "查看" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "查看" }));
  const dialog = await screen.findByRole("dialog", { name: "查看旧聊天" });
  await within(dialog).findByText("已选聊天：3 · 子智能体：3");
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await screen.findByText("已删除：1。已变化并跳过：1。未完成：1。");
  expect(mocks.command.mock.calls.map(([command]) => command.storage_review)).toEqual(chats.map(chat => chat.snapshot));
  expect(mocks.command.mock.calls.every(([command]) => command.client_resource_cleanup === false)).toBe(true);
});

it("opens project creation from the actual sidebar and omits removed global launchers", () => {
  render(<SidebarLeft embedded />);
  expect(screen.queryByRole("button", { name: "Git 与工作树" })).toBeNull();
  expect(screen.queryByRole("button", { name: "探索" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "添加项目" }));
  expect(useAppStore.getState()).toMatchObject({ projectEditTarget: "create", appMode: "cowork" });
});

it("opens the Source Help submenu and routes shortcuts and the documented guide", () => {
  render(<SidebarLeft embedded />);
  fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "帮助" }));
  const helpMenu = screen.getByRole("menu", { name: "帮助" });
  const helpLabels = within(helpMenu).getAllByRole("menuitem").map((item) => item.textContent);
  expect(helpLabels[0]).toBe("新功能");
  expect(screen.getAllByRole("menu")).toHaveLength(2);
  expect(helpLabels.at(-2)).toContain("键盘快捷键");
  expect(helpLabels.at(-1)).toBe("用户指南");
  expect(screen.queryByTestId("whats-new-timeline")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "键盘快捷键" }));
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "打开个人资料菜单" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "帮助" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "用户指南" }));
  expect(mocks.openLink).toHaveBeenCalledExactlyOnceWith("https://learn.chatgpt.com/docs/quickstart", undefined,
    { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  expect(screen.queryByTestId("quickstart-guide-dialog")).toBeNull();
});

it("W8FE1-03/06/07/08/09/15 & W11SET-12: renders Chronicle carousel/consent/timeline/clear, Debug DOM isolation, GlobalDictation, Standalone Diff/Plan, Handoff, BrowserExtension & MCP settings pages", async () => {
  const { ChronicleSettingsTab } = await import("./ChronicleSettingsTab");
  const { DebugModal } = await import("./DebugSettingsTab");
  const { GlobalDictationPage } = await import("../dictation/GlobalDictationPage");
  const { StandaloneDiffPage, StandalonePlanSummaryPage } = await import("./StandaloneDiffPlanPages");
  const { BrowserHandoffPage } = await import("./BrowserHandoffPage");
  const { BrowserExtensionSettingsTab } = await import("./BrowserExtensionSettingsTab");
  const { McpExtensionSettingsPage } = await import("./McpExtensionSettingsPage");
  const { McpAppGlobalViewPage } = await import("./McpAppGlobalViewPage");

  // 1. W8FE1-15 + W11SET-12 Chronicle: 4-example carousel -> dual consent -> active timeline & Ask about history
  const chronicleView = render(<ChronicleSettingsTab active />);
  expect(screen.getByTestId("chronicle-disabled-view")).toBeTruthy();
  expect(screen.getByTestId("chronicle-example-counter").textContent).toContain("1 / 4");
  fireEvent.click(screen.getByTestId("chronicle-example-next"));
  expect(screen.getByTestId("chronicle-example-counter").textContent).toContain("2 / 4");
  fireEvent.click(screen.getByTestId("chronicle-enable-trigger"));
  expect(screen.getByTestId("chronicle-consent-wizard")).toBeTruthy();
  fireEvent.click(screen.getByTestId("chronicle-consent-confirm"));
  expect(screen.getByTestId("chronicle-enabled-controls")).toBeTruthy();
  expect(screen.getByTestId("chronicle-clear-10m")).toBeTruthy();
  expect(screen.getByTestId("chronicle-clear-1h")).toBeTruthy();
  expect(screen.getByTestId("chronicle-clear-1d")).toBeTruthy();
  expect(screen.getByTestId("chronicle-clear-all")).toBeTruthy();
  fireEvent.click(screen.getByTestId("chronicle-ask-history"));
  expect(useAppStore.getState().draft).toContain("Chronicle");
  chronicleView.unmount();

  // 2. W8FE1-08 Debug Settings + DebugModal (DebugModal embeds DebugSettingsTab)
  const debugView = render(<DebugModal onClose={vi.fn()} />);
  expect(screen.getByTestId("debug-settings-tab")).toBeTruthy();
  fireEvent.click(screen.getByTestId("debug-chrome-pages-toggle"));
  expect(useAppStore.getState().workbenchPreferences.debugChromePages).toBe(true);
  fireEvent.click(screen.getByTestId("debug-gpu-disableBackdropBlur"));
  expect(useAppStore.getState().workbenchPreferences.debugGpuTearing.disableBackdropBlur).toBe(true);
  expect(screen.getByTestId("debug-modal")).toBeTruthy();
  debugView.unmount();

  // 3. W8FE1-03 GlobalDictationPage
  const dictationView = render(<GlobalDictationPage onClose={vi.fn()} />);
  expect(screen.getByTestId("global-dictation-page")).toBeTruthy();
  expect(screen.getByTestId("global-dictation-waveform")).toBeTruthy();
  dictationView.unmount();

  // 4. W8FE1-07 Standalone Diff / PlanSummary & BrowserHandoffPage
  const routesView = render(<><StandaloneDiffPage conversationId="c1" /><StandalonePlanSummaryPage conversationId="c1" /><BrowserHandoffPage url="https://example.com" onClose={vi.fn()} /></>);
  expect(screen.getByTestId("standalone-diff-page")).toBeTruthy();
  expect(screen.getByTestId("standalone-plan-summary-page")).toBeTruthy();
  expect(screen.getByTestId("browser-handoff-page")).toBeTruthy();
  routesView.unmount();

  // 5. W8FE1-09 BrowserExtensionSettingsTab & W8FE1-06 MCP Extension/Global pages
  mocks.fetch.mockResolvedValueOnce(response({ mcp_servers: {} }));
  const extView = render(<><BrowserExtensionSettingsTab active /><McpExtensionSettingsPage server="demo-srv" toolName="demo-tool" /><McpAppGlobalViewPage server="demo-srv" toolName="demo-tool" onClose={vi.fn()} /></>);
  expect(screen.getByTestId("browser-extension-settings-tab")).toBeTruthy();
  expect(screen.getByTestId("extension-perm-full-cdp")).toBeTruthy();
  expect(screen.getByTestId("mcp-extension-settings-page")).toBeTruthy();
  expect(screen.getByTestId("mcp-app-global-view")).toBeTruthy();
  extView.unmount();
});
