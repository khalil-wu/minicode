// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { ImportSettingsTab } from "./ImportSettingsTab";
import { subscribeExtensionSettingsChanges } from "../lib/extension-settings-events";

const send = vi.hoisted(() => vi.fn());
const openTarget = vi.hoisted(() => vi.fn(async () => true as const));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), openManagedSettingsTarget: openTarget }));
const runtime = vi.hoisted(() => {
  const value = { apiBaseUrl: "http://127.0.0.1:9187", wsBaseUrl: "ws://127.0.0.1:9187", runtimeToken: "isolated-import-runtime-token" };
  vi.stubGlobal("__MINICODE_RUNTIME__", value);
  return value;
});
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: send }));
const categories = ["sessions", "projects", "instructions", "settings", "skills", "plugins", "mcp", "agents", "hooks", "commands", "memory"];
const item = (id: string, type: string, supported = true, workspace = "") => ({ id, provider_id: "claude", item_type: type, title: id,
  source_path: `C:/source/.claude/${id}`, target_path: `C:/target/${id}`, workspace_root: workspace, supported, reason: supported ? "" : "Unsupported source hook type" });
const receipt = (results: Array<ReturnType<typeof item> & { status: string; message: string }>, workspace: string, id = "import-result") => ({ results,
  history: { id, completed_at: "2026-10-22T00:00:00Z", automatic: false, workspace_root: workspace, results } });
const state = () => ({ providers: [{ id: "claude", name: "Claude Code" }, { id: "cursor", name: "Cursor" }], history: [], sync: { enabled: false, item_types: ["skills"] }, connected_provider_ids: [], item_types: categories, running_import: null, import_progress: null });
let imported = false;
let syncEnabled = false;
let selection: string[] = [];
let connected = false;
let operationWorkspace: string | undefined;
let detectedItems: ReturnType<typeof item>[];

beforeEach(() => {
  imported = false; syncEnabled = false; selection = []; connected = false;
  operationWorkspace = undefined;
  detectedItems = [item("source-skill", "skills"), item("CLAUDE.md", "instructions"), item("legacy-hook", "hooks", false), item("project", "projects", true, "C:/project"), item("project-settings", "settings", true, "C:/project"), item("source-chat", "sessions", true, "C:/project")];
  vi.clearAllMocks();
  openTarget.mockResolvedValue(true);
  vi.stubGlobal("__MINICODE_RUNTIME__", runtime);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ workingDirectory: "C:/project", recentWorkspaces: [], draft: "Keep the current chat draft", selectedMentions: [] });
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    const headers = new Headers(init?.headers);
    if (headers.get("X-MiniCode-Token") !== runtime.runtimeToken) return new Response("Unauthorized", { status: 401 });
    if (init?.body !== undefined && headers.get("Content-Type") !== "application/json") return new Response("Expected JSON", { status: 415 });
    const url = new URL(String(input));
    const response = state();
    response.sync.enabled = syncEnabled;
    response.connected_provider_ids = connected ? ["claude"] : [] as never;
    if (imported) response.history = [{ id: "import-result", completed_at: "2026-10-19T00:00:00Z", automatic: false, workspace_root: operationWorkspace,
      results: detectedItems.filter(item => selection.includes(item.id)).map(item => ({ ...item, status: "success", message: "Imported actual content" })) }] as never;
    if (url.pathname.endsWith("/detect")) return Response.json({ detection_id: "detected-plan", items: imported ? [] : detectedItems, issues: [] });
    if (url.pathname.endsWith("/sync")) { const body = JSON.parse(init!.body as string); syncEnabled = body.enabled; response.sync = body; return Response.json(response); }
    if (init?.method === "POST") { const body = JSON.parse(init.body as string); selection = body.item_ids; operationWorkspace = body.workspace_root;
      imported = true; connected = true; return Response.json(receipt(detectedItems.filter(item => selection.includes(item.id)).map(item => ({ ...item, status: "success", message: "Imported actual content" })), operationWorkspace!)); }
    return Response.json(response);
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("opens the General row's real two-step import and keeps no-data and hidden states truthful", async () => {
  const view = render(<ImportSettingsTab variant="general-row" active={false} />);
  expect(fetch).not.toHaveBeenCalled();
  view.rerender(<ImportSettingsTab variant="general-row" />);
  fireEvent.click(await screen.findByRole("button", { name: "导入", exact: true }));
  expect(screen.getByRole("dialog", { name: "从其他 AI 应用导入" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  expect(screen.getByRole("dialog", { name: "选择要导入的内容" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(selection).toEqual([]);
  expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
  await waitFor(() => expect(screen.getByRole("button", { name: "导入", exact: true })).toHaveProperty("disabled", false));
  detectedItems = [];
  view.rerender(<ImportSettingsTab variant="general-row" active={false} />);
  view.rerender(<ImportSettingsTab variant="general-row" />);
  expect(await screen.findByRole("button", { name: "未检测到数据" })).toHaveProperty("disabled", true);
});

it.each([
  ["skills", "success", 1, 0],
  ["plugins", "success", 1, 1],
  ["skills", "skipped", 0, 0],
  ["plugins", "error", 0, 0],
  ["instructions", "success", 0, 0],
])("invalidates only committed extension kinds from the actual import receipt (%s/%s)", async (kind, status, skillEvents, pluginEvents) => {
  const selected = item("selected-source", String(kind));
  detectedItems = [selected];
  useAppStore.setState({ activeConversationDraftId: null });
  const originalFetch = fetch;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(input)).pathname === "/api/settings/import" && init?.method === "POST"
      ? Promise.resolve(Response.json(receipt([{ ...selected, status: String(status), message: "Actual import outcome" }], "C:/project")))
      : originalFetch(input, init)));
  const skillsChanged = vi.fn(), pluginsChanged = vi.fn();
  const stopSkills = subscribeExtensionSettingsChanges("skills", {}, skillsChanged);
  const stopPlugins = subscribeExtensionSettingsChanges("plugins", {}, pluginsChanged);
  try {
    render(<ImportSettingsTab />);
    fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入" }));
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择要导入的内容" })).getByRole("button", { name: "导入", exact: true }));
    await screen.findByText("Actual import outcome");
    expect(skillsChanged).toHaveBeenCalledTimes(Number(skillEvents));
    expect(pluginsChanged).toHaveBeenCalledTimes(Number(pluginEvents));
    expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
  } finally { stopSkills(); stopPlugins(); }
});

it("shows actual completed result files and opens only a successful known file through the existing file action", async () => {
  imported = true; selection = ["CLAUDE.md"];
  useAppStore.setState({ settingsOpen: true });
  render(<ImportSettingsTab variant="general-row" />);
  fireEvent.click(await screen.findByRole("button", { name: "查看导入的文件" }));
  const dialog = screen.getByRole("dialog", { name: "已导入外部智能体配置" });
  const path = within(dialog).getByRole("link", { name: "C:/target/CLAUDE.md" });
  expect(within(dialog).getByText("用户配置")).toBeTruthy();
  act(() => useAppStore.setState({ workingDirectory: "C:/history-viewer" }));
  fireEvent.click(path);
  expect(openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "import-item", importId: "import-result", itemId: "CLAUDE.md", workspaceRoot: "C:/history-viewer" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, workingDirectory: "C:/history-viewer", draft: "Keep the current chat draft" });
});

it("keeps skipped and failed history visible without labelling it as an imported setup or offering nonexistent files", async () => {
  imported = true;
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const response = await fetcher(input, init);
    if (new URL(String(input)).pathname !== "/api/settings/import" || init?.method !== "GET") return response;
    const current = await response.json();
    current.history = [{ id: "failed-import", completed_at: "2026-10-22T00:00:00Z", automatic: false, results: [
      { ...item("CLAUDE.md", "instructions"), status: "skipped", message: "Destination contains local changes" },
      { ...item("failed-command.md", "commands"), status: "error", message: "Actual write error" },
    ] }];
    return Response.json(current);
  });
  render(<ImportSettingsTab variant="general-row" />);
  fireEvent.click(await screen.findByRole("button", { name: "查看导入的文件" }));
  const dialog = screen.getByRole("dialog", { name: "导入失败" });
  expect(screen.queryByText("已导入智能体配置")).toBeNull();
  expect(within(dialog).getByText("已跳过")).toBeTruthy();
  expect(within(dialog).getByText("Destination contains local changes")).toBeTruthy();
  expect(within(dialog).getByText("Actual write error")).toBeTruthy();
  expect(within(dialog).queryByRole("link")).toBeNull();
  expect(openTarget).not.toHaveBeenCalled();
});

it("detects compatible local sources and sends only selected detected identities to the real import route", async () => {
  render(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入" }));
  expect(screen.getByRole("dialog", { name: "从其他 AI 应用导入" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Claude Code" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  const dialog = screen.getByRole("dialog", { name: "选择要导入的内容" });
  expect(within(dialog).queryByRole("checkbox", { name: "技能", exact: true })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "展开工具与配置详情" }));
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "指令", exact: true }));
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "项目", exact: true }));
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "聊天会话", exact: true }));
  expect(within(dialog).getByRole("checkbox", { name: "Hook", exact: true })).toHaveProperty("disabled", true);
  fireEvent.pointerEnter(within(dialog).getByRole("button", { name: "将导入的内容 技能" }), { pointerType: "mouse" });
  await waitFor(() => expect(document.querySelector(".settings-import-tooltip")?.textContent).toContain("C:/source/.claude/source-skill → C:/target/source-skill"));
  fireEvent.click(within(dialog).getByRole("button", { name: "导入", exact: true }));
  await waitFor(() => expect(selection).toEqual(["source-skill"]));
  const completed = await screen.findByRole("dialog", { name: "已导入外部智能体配置" });
  expect(within(completed).getByText("source-skill")).toBeTruthy();
  expect(within(completed).getByLabelText("已导入")).toBeTruthy();
  fireEvent.click(within(completed).getByRole("button", { name: "确定" }));
  await screen.findByText("已导入 1");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("导出偏好")).toBeNull();
  expect(document.querySelector('input[type="file"]')).toBeNull();
  expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
  expect(send).toHaveBeenCalledWith({ type: "conversation.list" }, { silent: true });
  expect(send).toHaveBeenCalledWith({ type: "skills.list" }, { silent: true });
  const post = vi.mocked(fetch).mock.calls.find(([url, init]) => new URL(String(url)).pathname === "/api/settings/import" && init?.method === "POST")!;
  expect(JSON.parse(post[1]!.body as string)).toEqual({ detection_id: "detected-plan", item_ids: ["source-skill"], workspace_root: "C:/project" });
  expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "GET")).toBe(true);
  for (const [, init] of vi.mocked(fetch).mock.calls) expect(new Headers(init?.headers).get("X-MiniCode-Token")).toBe(runtime.runtimeToken);
});

it("projects detected provider identity below automatic sync and keeps its real import action", async () => {
  render(<ImportSettingsTab />);
  const importAction = await screen.findByRole("button", { name: "从 Claude Code 导入" });
  const syncHeading = screen.getByRole("heading", { name: "自动同步" });
  const importHeading = screen.getByRole("heading", { name: "从其他 AI 应用导入" });
  expect(syncHeading.compareDocumentPosition(importHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText("同步已暂停。你选择的内容已保存")).toBeTruthy();
  const row = importAction.closest(".settings-row")!;
  expect(row.querySelector('[data-provider="claude"] svg')?.getAttribute("width")).toBe("40");
  expect(within(row as HTMLElement).getByText("Claude Code")).toBeTruthy();
  fireEvent.click(importAction);
  expect(screen.getByRole("dialog", { name: "从其他 AI 应用导入" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(selection).toEqual([]);
  expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
});

it("keeps sync unavailable before a successful import and persists its actual consumer preferences afterwards", async () => {
  const view = render(<ImportSettingsTab />);
  await screen.findByRole("button", { name: "从 Claude Code 导入" });
  expect(screen.getByRole("switch", { name: "保持导入同步" })).toHaveProperty("disabled", true);
  connected = true;
  view.rerender(<ImportSettingsTab active={false} />);
  view.rerender(<ImportSettingsTab />);
  await waitFor(() => expect(screen.getByRole("switch", { name: "保持导入同步" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("switch", { name: "保持导入同步" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "保持导入同步" }).getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(screen.getByRole("button", { name: "自定义" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "要同步的内容" })).getByRole("checkbox", { name: "指令" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "要同步的内容" })).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const request = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/sync")).at(-1)!;
  expect(JSON.parse(request[1]!.body as string)).toEqual({ enabled: true, item_types: ["skills", "instructions"], sync_all_categories: false });
});

it("does not claim a failed scan succeeded and retries the actual detection request", async () => {
  const actualFetch = vi.mocked(fetch).getMockImplementation()!;
  let failed = false;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (!failed && String(input).endsWith("/detect")) { failed = true; return Promise.resolve(Response.json({ detail: "fixture scan error" }, { status: 500 })); }
    return actualFetch(input, init);
  });
  render(<ImportSettingsTab />);
  expect((await screen.findByRole("alert")).textContent).toContain("fixture scan error");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByRole("button", { name: "从 Claude Code 导入" });
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/detect"))).toHaveLength(2);
});

it("performs no hidden-page scan and ignores a retired workspace response", async () => {
  let resolve!: (response: Response) => void;
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => String(input).includes("/detect") && JSON.parse(init!.body as string).workspace_roots[0] === "C:/project"
    ? new Promise<Response>(done => { resolve = done; }) : fetcher(input, init));
  const view = render(<ImportSettingsTab active={false} />);
  expect(fetch).not.toHaveBeenCalled();
  view.rerender(<ImportSettingsTab />);
  await waitFor(() => expect(resolve).toBeDefined());
  act(() => useAppStore.setState({ workingDirectory: "C:/next-project" }));
  await screen.findByRole("button", { name: "从 Claude Code 导入" });
  await act(async () => resolve(Response.json({ detection_id: "retired", items: [item("old-workspace-only", "skills")], issues: [] })));
  fireEvent.click(screen.getByRole("button", { name: "从 Claude Code 导入" }));
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(screen.getByRole("button", { name: "展开工具与配置详情" }));
  expect(screen.queryByText("old-workspace-only")).toBeNull();
  expect(screen.getByRole("checkbox", { name: "技能" })).toBeTruthy();
});

it("opens provider selection from the active Import page and keeps each app connected to its own detected identities", async () => {
  const cursor = { ...item("cursor-settings", "settings"), provider_id: "cursor" };
  detectedItems.push(cursor);
  const view = render(<ImportSettingsTab active={false} />);
  expect(fetch).not.toHaveBeenCalled();
  view.rerender(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "从 Cursor 导入" }));
  fireEvent.click(screen.getByRole("switch", { name: "Claude Code" }));
  fireEvent.click(await screen.findByRole("switch", { name: "Cursor" }));
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "工具与配置", exact: true }));
  fireEvent.click(screen.getByRole("checkbox", { name: "聊天会话", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "导入", exact: true }));
  await waitFor(() => expect(selection).toEqual(["project", "project-settings"]));
  expect(selection).not.toContain(cursor.id);
  expect(useAppStore.getState().workingDirectory).toBe("C:/project");
  expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
  const completed = await screen.findByRole("dialog", { name: "已导入外部智能体配置" });
  expect(within(completed).getByText("project")).toBeTruthy();
  fireEvent.click(within(completed).getByRole("button", { name: "确定" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("cancels provider selection without importing or replacing the existing draft", async () => {
  render(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入" }));
  fireEvent.click(screen.getByRole("switch", { name: "Claude Code" }));
  expect(screen.getByRole("button", { name: "继续" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(selection).toEqual([]);
  expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
});

it("retains returned skipped and failed records in the dialog instead of reporting them as imports", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/api/settings/import" && init?.method === "POST"
    ? Promise.resolve(Response.json(receipt([{ ...item("source-skill", "skills"), status: "skipped", message: "Destination has local edits" }, { ...item("CLAUDE.md", "instructions"), status: "error", message: "Actual write failure" }], "C:/project"))) : fetcher(input, init));
  render(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入" }));
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(screen.getByRole("button", { name: "导入", exact: true }));
  const completed = await screen.findByRole("dialog", { name: "导入失败" });
  expect(within(completed).getByText("source-skill")).toBeTruthy();
  expect(within(completed).getByText("CLAUDE.md")).toBeTruthy();
  expect(within(completed).getByText("已跳过")).toBeTruthy();
  expect(completed.querySelector('.settings-import-file-status[data-status="error"]')).toBeTruthy();
  expect(screen.getByText("Destination has local edits")).toBeTruthy();
  expect(screen.getByText("Actual write failure")).toBeTruthy();
  expect(completed.querySelector('.settings-import-file-status[data-status="success"]')).toBeNull();
});

it("replaces selection with the Source progress dialog for the actual request and blocks dismissal until its receipt", async () => {
  useAppStore.setState({ settingsOpen: true });
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  let release!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/api/settings/import" && init?.method === "POST"
    ? new Promise<Response>(resolve => { release = resolve; }) : fetcher(input, init));
  render(<ImportSettingsTab variant="general-row" />);
  fireEvent.click(await screen.findByRole("button", { name: "导入", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "选择要导入的内容" })).getByRole("button", { name: "导入", exact: true }));
  const pending = screen.getByRole("dialog", { name: "正在导入外部智能体配置" });
  expect(screen.queryByRole("dialog", { name: "选择要导入的内容" })).toBeNull();
  expect(within(pending).queryByRole("button")).toBeNull();
  expect(within(pending).queryByRole("link")).toBeNull();
  expect(screen.queryByText(/在后台继续|查看导入内容/)).toBeNull();
  const paths = [...pending.querySelectorAll(".settings-import-file-path")].map(element => element.textContent);
  expect(paths).toContain("C:/target/project-settings");
  fireEvent.keyDown(pending, { key: "Escape" });
  fireEvent.click(pending.closest(".mc-project-dialog-backdrop")!);
  expect(screen.getByRole("dialog")).toBe(pending);
  expect(vi.mocked(fetch).mock.calls.filter(([url, init]) => init?.method === "POST" && new URL(String(url)).pathname === "/api/settings/import")).toHaveLength(1);
  act(() => useAppStore.setState({ workingDirectory: "C:/next-project" }));
  await act(async () => release(Response.json(receipt([{ ...item("project-settings", "settings", true, "C:/project"), status: "success", message: "Actual project settings copied" }], "C:/project", "actual-post-import-id"))));
  const completed = await screen.findByRole("dialog", { name: "已导入外部智能体配置" });
  expect(completed).toBe(pending);
  expect(within(completed).getByText("C:/project")).toBeTruthy();
  expect(within(completed).queryByText("C:/next-project")).toBeNull();
  expect(within(completed).getByRole("link").textContent).toBe("C:/target/project-settings");
  openTarget.mockRejectedValueOnce(new Error("The original editor workspace is no longer active."));
  fireEvent.click(within(completed).getByRole("link"));
  expect(openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "import-item", importId: "actual-post-import-id", itemId: "project-settings", workspaceRoot: "C:/project" });
  expect((await within(completed).findByRole("alert")).textContent).toBe("The original editor workspace is no longer active.");
  expect(useAppStore.getState().settingsOpen).toBe(true);
  fireEvent.click(within(completed).getByRole("button", { name: "确定" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "C:/next-project", draft: "Keep the current chat draft" });
});

it("opens a fast import using the actual POST history identity without waiting for a progress poll", async () => {
  useAppStore.setState({ settingsOpen: true });
  render(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入" }));
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "选择要导入的内容" })).getByRole("button", { name: "导入", exact: true }));
  const completed = await screen.findByRole("dialog", { name: "已导入外部智能体配置" });
  fireEvent.click(within(completed).getByRole("link", { name: "C:/target/CLAUDE.md" }));
  expect(openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "import-item", importId: "import-result", itemId: "CLAUDE.md", workspaceRoot: "C:/project" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, workingDirectory: "C:/project", draft: "Keep the current chat draft" });
});

it("keeps the successful import dialog and original open error until the registered opener actually succeeds", async () => {
  imported = true; selection = ["CLAUDE.md"]; operationWorkspace = "C:/project";
  useAppStore.setState({ settingsOpen: true });
  let reject!: (reason: Error) => void;
  openTarget.mockImplementationOnce(() => new Promise<true>((_resolve, fail) => { reject = fail; }));
  render(<ImportSettingsTab variant="general-row" />);
  fireEvent.click(await screen.findByRole("button", { name: "查看导入的文件" }));
  const completed = screen.getByRole("dialog", { name: "已导入外部智能体配置" });
  fireEvent.click(within(completed).getByRole("link"));
  expect(screen.getByRole("dialog")).toBe(completed);
  expect(useAppStore.getState().settingsOpen).toBe(true);
  await act(async () => reject(new Error("Registered imported file was removed from disk.")));
  expect((await within(completed).findByRole("alert")).textContent).toBe("Registered imported file was removed from disk.");
  expect(screen.getByRole("dialog")).toBe(completed);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, workingDirectory: "C:/project", draft: "Keep the current chat draft" });
  fireEvent.click(within(completed).getByRole("link"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(useAppStore.getState().settingsOpen).toBe(false);
});

it("retains a restored import snapshot's real operation workspace and identity for home-file links", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  const importedItem = item("restored-home.md", "instructions");
  let remote: Record<string, unknown> = { id: "restored-operation", detection_id: "restored-detection", workspace_root: "C:/original-operation",
    status: "running", items: [importedItem], results: [] };
  vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/api/settings/import" && init?.method === "GET"
    ? Promise.resolve(Response.json({ ...state(), import_progress: remote })) : fetcher(input, init));
  useAppStore.setState({ workingDirectory: "C:/current-viewer", settingsOpen: true });
  const view = render(<ImportSettingsTab variant="general-row" />);
  await screen.findByRole("dialog", { name: "正在导入外部智能体配置" });
  remote = { ...remote, status: "success", results: [{ ...importedItem, status: "success", message: "Actual restored import" }] };
  view.rerender(<ImportSettingsTab variant="general-row" active={false} />);
  view.rerender(<ImportSettingsTab variant="general-row" />);
  const completed = await screen.findByRole("dialog", { name: "已导入外部智能体配置" });
  openTarget.mockRejectedValueOnce(new Error("Return to the original operation workspace."));
  fireEvent.click(within(completed).getByRole("link"));
  expect(openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "import-item", importId: "restored-operation", itemId: importedItem.id, workspaceRoot: "C:/original-operation" });
  expect((await within(completed).findByRole("alert")).textContent).toBe("Return to the original operation workspace.");
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, workingDirectory: "C:/current-viewer", draft: "Keep the current chat draft" });
});

it("retains the original request failure without fabricating per-item outcomes or a success action", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname === "/api/settings/import" && init?.method === "POST"
    ? Promise.resolve(Response.json({ detail: "Original admission rejected" }, { status: 409 })) : fetcher(input, init));
  render(<ImportSettingsTab variant="general-row" />);
  fireEvent.click(await screen.findByRole("button", { name: "导入", exact: true }));
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "选择要导入的内容" })).getByRole("button", { name: "导入", exact: true }));
  const completed = await screen.findByRole("dialog", { name: "导入失败" });
  expect(within(completed).getByRole("alert").textContent).toContain("Original admission rejected");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(completed.querySelector(".settings-import-file-status")).toBeNull();
  expect(within(completed).queryByRole("button")).toBeNull();
  expect(within(completed).queryByRole("link")).toBeNull();
  fireEvent.keyDown(completed, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
});

it("restores actual running import items before detection completes and follows its own terminal snapshot", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  const actualItem = item("other-window-skill", "skills", true, "C:/original-project");
  let remote: Record<string, unknown> = { id: "original-import", detection_id: "original-detection", status: "running", items: [actualItem], results: [] };
  let releaseDetection!: (response: Response) => void;
  let holdDetection = true;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/detect") && holdDetection) return new Promise<Response>(resolve => { releaseDetection = resolve; });
    if (path === "/api/settings/import" && init?.method === "GET") return Response.json({ ...state(),
      running_import: remote.status === "running" ? { id: remote.id, item_types: ["skills"] } : null, import_progress: remote });
    return fetcher(input, init);
  });
  const view = render(<ImportSettingsTab variant="general-row" />);
  const pending = await screen.findByRole("dialog", { name: "正在导入外部智能体配置" });
  expect(within(pending).getByText("other-window-skill")).toBeTruthy();
  await act(async () => releaseDetection(Response.json({ detection_id: "current-detection", items: detectedItems, issues: [] })));
  holdDetection = false;
  remote = { ...remote, status: "error", results: [{ ...actualItem, status: "skipped", message: "Preserved actual local edits" }], setup_errors: ["Original refresh error"] };
  view.rerender(<ImportSettingsTab variant="general-row" active={false} />);
  view.rerender(<ImportSettingsTab variant="general-row" />);
  const completed = await screen.findByRole("dialog", { name: "导入失败" });
  expect(within(completed).getByText("已跳过")).toBeTruthy();
  expect(within(completed).getByRole("alert").textContent).toBe("Original refresh error");
  expect(within(completed).queryByRole("link")).toBeNull();
  fireEvent.click(completed.closest(".mc-project-dialog-backdrop")!);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it.each(["hidden", "workspace"])("retires an in-flight import progress read after the page is %s without reloading or replacing the current state", async change => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  const running = { ...state(), connected_provider_ids: ["claude"], running_import: { id: "old-operation", item_types: ["instructions"] },
    import_progress: { id: "old-operation", detection_id: "old-detection", status: "running", items: [item("old-instruction", "instructions")], results: [] } };
  let reads = 0, release!: (response: Response) => void, signal!: AbortSignal;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (new URL(String(input)).pathname === "/api/settings/import" && init?.method === "GET") {
      reads += 1;
      if (reads === 1) return Promise.resolve(Response.json(running));
      if (reads === 2) { signal = init.signal!; return new Promise(resolve => { release = resolve; }); }
      return Promise.resolve(Response.json({ ...state(), connected_provider_ids: ["claude"], sync: { enabled: true, item_types: ["instructions"] } }));
    }
    return fetcher(input, init);
  });
  const view = render(<ImportSettingsTab />);
  await screen.findByRole("dialog", { name: "正在导入外部智能体配置" });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(reads).toBe(2);
  if (change === "hidden") view.rerender(<ImportSettingsTab active={false} />);
  else {
    act(() => useAppStore.setState({ workingDirectory: "C:/next-project" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "保持导入同步" }).getAttribute("aria-checked")).toBe("true"));
  }
  expect(signal.aborted).toBe(true);
  const requests = vi.mocked(fetch).mock.calls.length;
  await act(async () => release(Response.json({ ...running, running_import: null, import_progress: {
    ...running.import_progress, status: "success", results: [],
  } })));
  expect(vi.mocked(fetch).mock.calls).toHaveLength(requests);
  if (change === "hidden") expect(screen.queryByRole("dialog")).toBeNull();
  else expect(screen.getByRole("switch", { name: "保持导入同步" }).getAttribute("aria-checked")).toBe("true");
  expect(useAppStore.getState().draft).toBe("Keep the current chat draft");
});

it("does not publish an old progress-read error after the import page is hidden", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  let reads = 0, reject!: (error: Error) => void;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (new URL(String(input)).pathname === "/api/settings/import" && init?.method === "GET") {
      reads += 1;
      if (reads === 1) return Promise.resolve(Response.json({ ...state(), running_import: { id: "retired-read", item_types: ["instructions"] } }));
      return new Promise((_resolve, fail) => { reject = fail; });
    }
    return fetcher(input, init);
  });
  const view = render(<ImportSettingsTab />);
  await screen.findByText("正在导入");
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  view.rerender(<ImportSettingsTab active={false} />);
  await act(async () => reject(new Error("retired progress read")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(reads).toBe(2);
});

it("collapses detection issues behind a localized summary, nests history by category, and renders sync errors in the sync footer", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/detect")) {
      return Response.json({
        detection_id: "detected-with-issues",
        items: detectedItems,
        issues: [{
          provider_id: "claude",
          source_path: "/Users/test/.claude/projects/alpha/empty.jsonl",
          status: "unsupported",
          message: "No supported user or assistant messages were found in this transcript.",
        }],
      });
    }
    if (path === "/api/settings/import" && init?.method === "GET") {
      return Response.json({
        ...state(),
        connected_provider_ids: ["claude"],
        sync: { enabled: false, item_types: ["skills"], last_error: "Sync daemon offline" },
        history: [{
          id: "h1",
          completed_at: "2026-10-22T00:00:00Z",
          automatic: false,
          results: [{ ...item("source-skill", "skills"), status: "success", message: "Imported skill" }],
        }],
      });
    }
    return fetcher(input, init);
  });
  render(<ImportSettingsTab />);
  const syncToggle = await screen.findByRole("switch", { name: "保持导入同步" });
  const syncCard = syncToggle.closest(".settings-card")!;
  expect(within(syncCard as HTMLElement).getByRole("alert").textContent).toBe("Sync daemon offline");
  const summary = await screen.findByText("检测到 1 项无法导入的内容");
  expect(document.body.textContent).not.toContain("/Users/test/.claude/projects/alpha/empty.jsonl");
  fireEvent.click(summary.closest("summary")!);
  expect(screen.getByText("该记录中未包含可导入的对话消息。")).toBeTruthy();
  expect(screen.getByText("alpha/empty.jsonl")).toBeTruthy();
  fireEvent.click(screen.getByText(/已导入 1/).closest("summary")!);
  const categorySummary = screen.getByText("技能 (1)").closest("summary")!;
  fireEvent.click(categorySummary);
  expect(screen.getByText("Imported skill")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "自定义" }));
  const dialog = screen.getByRole("dialog", { name: "要同步的内容" });
  fireEvent.click(within(dialog).getByRole("switch", { name: "同步全部类别" }));
  expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
  fireEvent.click(within(dialog).getByRole("switch", { name: "同步全部类别" }));
  expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
  for (const checkbox of within(dialog).getAllByRole("checkbox")) fireEvent.click(checkbox);
  expect(within(dialog).getByRole("alert").textContent).toContain("请至少选择一个类别");
  expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
});


it("shows sync-save failure inside the open dialog, clears it on edits, and retries the selected preferences", async () => {
  connected = true;
  const original = vi.mocked(fetch).getMockImplementation()!;
  let fail = true;
  vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname.endsWith("/sync") && fail
    ? Promise.resolve(Response.json({ detail: "Sync preferences are read-only" }, { status: 500 })) : original(input, init));
  render(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "自定义" }));
  const dialog = screen.getByRole("dialog", { name: "要同步的内容" });
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  expect((await within(dialog).findByRole("alert")).textContent).toBe("无法保存同步偏好设置，请重试");
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "指令" }));
  expect(within(dialog).queryByRole("alert")).toBeNull();
  fail = false;
  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const request = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/sync")).at(-1)!;
  expect(JSON.parse(request[1]!.body as string)).toEqual({ enabled: false, item_types: ["skills", "instructions"], sync_all_categories: false });
});

it("persists future-category selection independently of the current category list and preserves it while sync is paused", async () => {
  connected = true;
  render(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "自定义" }));
  fireEvent.click(screen.getByRole("switch", { name: "同步全部类别" }));
  expect(screen.getAllByRole("checkbox").every(input => (input as HTMLInputElement).checked)).toBe(true);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("switch", { name: "保持导入同步" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "保持导入同步" }).getAttribute("aria-checked")).toBe("true"));
  const requests = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/sync"));
  expect(requests.map(([, init]) => JSON.parse(init!.body as string).sync_all_categories)).toEqual([true, true]);
  fireEvent.click(screen.getByRole("button", { name: "自定义" }));
  expect(screen.getByRole("switch", { name: "同步全部类别" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("checkbox", { name: "指令" }));
  expect(screen.getByRole("switch", { name: "同步全部类别" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const request = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/sync")).at(-1)!;
  const body = JSON.parse(request[1]!.body as string);
  expect(body.sync_all_categories).toBe(false);
  expect(body.item_types).not.toContain("instructions");
  expect(body.item_types).toHaveLength(categories.length - 1);
});

it("invalidates stale detection across workspace switches and failed same-workspace refreshes without dropping an active import progress", async () => {
  const itemA = item("A-instructions", "instructions", true, "C:/workspace-a");
  const itemB = item("B-instructions", "instructions", true, "C:/workspace-b");
  let failWorkspaceB = true;
  let failWorkspaceARefresh = false;
  let finishInflightImport!: (value: Response) => void;
  const submitted: Array<Record<string, unknown>> = [];

  useAppStore.setState({ workingDirectory: "C:/workspace-a", recentWorkspaces: [] });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const response = state();
    if (url.pathname.endsWith("/detect")) {
      const body = JSON.parse(init!.body as string) as { workspace_roots: string[] };
      if (body.workspace_roots[0] === "C:/workspace-a") {
        if (failWorkspaceARefresh) return new Response("Detection refresh 503", { status: 503 });
        return Response.json({ detection_id: "PLAN-A", items: [itemA], issues: [] });
      }
      if (failWorkspaceB) return new Response("Detection 503 on B", { status: 503 });
      return Response.json({ detection_id: "PLAN-B", items: [itemB], issues: [] });
    }
    if (init?.method === "POST") {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      submitted.push(body);
      return new Promise<Response>(resolve => { finishInflightImport = resolve; });
    }
    return Response.json(response);
  }));

  render(<ImportSettingsTab />);
  await screen.findByRole("button", { name: "从 Claude Code 导入" });

  // Switch to workspace B while B detection fails: must show Retry and hide A's import action
  await act(async () => { useAppStore.setState({ workingDirectory: "C:/workspace-b" }); });
  expect(await screen.findByRole("button", { name: "重试" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "从 Claude Code 导入" })).toBeNull();
  expect(submitted).toEqual([]);

  // Retry B cleanly and switch back to A, start an in-flight import on A, then switch to failing C before resolving
  failWorkspaceB = false;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  fireEvent.click(await screen.findByRole("button", { name: "从 Claude Code 导入" }));
  fireEvent.click(screen.getByRole("button", { name: "继续" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "选择要导入的内容" })).getByRole("button", { name: "导入" }));
  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted[0]).toEqual({ detection_id: "PLAN-B", item_ids: ["B-instructions"], workspace_root: "C:/workspace-b" });
  expect(screen.getByRole("dialog", { name: "正在导入外部智能体配置" })).toBeTruthy();

  failWorkspaceARefresh = true;
  await act(async () => { useAppStore.setState({ workingDirectory: "C:/workspace-a" }); });
  // In-flight import progress dialog remains visible across workspace change, while workspace A failed detection falls back to Retry
  expect(screen.getByRole("dialog", { name: "正在导入外部智能体配置" })).toBeTruthy();
  await act(async () => finishInflightImport(Response.json(receipt([{ ...itemB, status: "success", message: "Imported B" }], "C:/workspace-b"))));
  await screen.findByRole("dialog", { name: "已导入外部智能体配置" });
  fireEvent.click(screen.getByRole("button", { name: "确定" }));
  expect(await screen.findByRole("button", { name: "重试" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "从 Claude Code 导入" })).toBeNull();

  // Recover A, then fail same-workspace refresh: must invalidate A's old plan and display Retry instead of stale provider button
  failWorkspaceARefresh = false;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByRole("button", { name: "从 Claude Code 导入" });
  failWorkspaceARefresh = true;
  fireEvent.click(screen.getByRole("button", { name: "从 Claude Code 导入" }));
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(await screen.findByRole("button", { name: "重试" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "从 Claude Code 导入" })).toBeNull();
  expect(submitted).toHaveLength(1);
});

it("consumes completed import results when opening a file unmounts SettingsCenter first and keeps failure/newer dialogs intact", async () => {
  imported = true;
  selection = ["CLAUDE.md"];
  useAppStore.setState({ settingsOpen: true });
  const view = render(<ImportSettingsTab variant="general-row" />);

  // Error leaves dialog open with alert and allows retry.
  fireEvent.click(await screen.findByRole("button", { name: "查看导入的文件" }));
  openTarget.mockRejectedValueOnce(new Error("Managed target missing"));
  fireEvent.click(screen.getByRole("link", { name: "C:/target/CLAUDE.md" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Managed target missing");
  expect(screen.getByRole("dialog", { name: "已导入外部智能体配置" })).toBeTruthy();

  // Simulates built-in editor flow: openManagedSettingsTarget closes Settings (unmounting dialog) BEFORE resolving `true`.
  let resolveOpen!: (value: true) => void;
  openTarget.mockImplementationOnce(() => {
    useAppStore.setState({ settingsOpen: false });
    view.rerender(<ImportSettingsTab variant="general-row" active={false} />);
    return new Promise<true>(resolve => { resolveOpen = resolve; });
  });
  fireEvent.click(screen.getByRole("link", { name: "C:/target/CLAUDE.md" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => { resolveOpen(true); });

  useAppStore.setState({ settingsOpen: true });
  view.rerender(<ImportSettingsTab variant="general-row" active={true} />);
  await screen.findByRole("button", { name: "查看导入的文件" });
  expect(screen.queryByRole("dialog", { name: "已导入外部智能体配置" })).toBeNull();

  // Async resolve from an older dialog must not close a newer dialog opened afterward.
  let resolveStale!: (value: true) => void;
  openTarget.mockImplementationOnce(() => new Promise<true>(resolve => { resolveStale = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "查看导入的文件" }));
  fireEvent.click(screen.getByRole("link", { name: "C:/target/CLAUDE.md" }));
  fireEvent.click(screen.getByRole("button", { name: "确定" }));
  fireEvent.click(await screen.findByRole("button", { name: "查看导入的文件" }));
  await act(async () => { resolveStale(true); });
  expect(screen.getByRole("dialog", { name: "已导入外部智能体配置" })).toBeTruthy();
  expect(useAppStore.getState().settingsOpen).toBe(true);
});

it("navigates to real targets from successful import history items and renders no actions for failed/skipped items", async () => {
  const { consumePendingIntegrationSearch } = await import("../lib/settings-navigation");
  const requestConversationSwitch = vi.fn();
  useAppStore.setState({ settingsOpen: true, settingsTab: "import", requestConversationSwitch, draft: "Keep draft" });
  const historyItems = [
    { ...item("chat-ok", "sessions", true, "C:/project"), title: "Imported Cursor Chat", status: "success", message: "Imported 3 messages", conversation_id: "conv-imported-1" },
    { ...item("chat-missing-id", "sessions", true, "C:/project"), title: "Session without ID", status: "success", message: "Missing id" },
    { ...item("chat-skip", "sessions", true, "C:/project"), title: "Edited Chat", status: "skipped", message: "Local changes preserved" },
    { ...item("skill-ok", "skills"), title: "r30-cursor", target_path: "C:/cfg/skills/r30-cursor", status: "success", message: "" },
    { ...item("mcp-ok", "mcp"), title: "docs-server", target_path: "C:/cfg/.mcp.json", status: "success", message: "Imported MCP" },
    { ...item("plugin-ok", "plugins"), title: "demo-plugin", target_path: "C:/ext/demo-plugin", status: "success", message: "Imported plugin", plugin_id: "demo-plugin@external-claude" },
    { ...item("cmd-ok", "commands"), title: "r30.md", target_path: "C:/cfg/commands/r30.md", status: "success", message: "" },
    { ...item("cmd-err", "commands"), title: "broken.md", target_path: "C:/cfg/commands/broken.md", status: "error", message: "Write failed" },
    { ...item("hook-ok", "hooks"), title: "PreToolUse", target_path: "C:/cfg/settings.json", status: "success", message: "Imported disabled" },
  ];
  const baseFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const response = await baseFetch(input, init);
    if (new URL(String(input)).pathname === "/api/settings/import" && (!init?.method || init.method === "GET")) {
      const payload = await response.json();
      payload.history = [{ id: "hist-1", completed_at: "2026-11-26T00:00:00Z", automatic: false, workspace_root: "C:/project", results: historyItems }];
      return Response.json(payload);
    }
    return response;
  });

  render(<ImportSettingsTab />);
  await screen.findByText("导入历史");
  const historyRegion = screen.getByText("导入历史").closest("section")!;
  const items = historyRegion.querySelectorAll(".settings-import-history-item");
  expect(items).toHaveLength(9);

  // Skipped, missing-id, and failed items must have zero action buttons.
  const noActionTitles = ["Session without ID", "Edited Chat", "broken.md"];
  for (const label of noActionTitles) {
    const entry = Array.from(items).find(el => el.textContent?.includes(label)) as HTMLElement;
    expect(within(entry).queryByRole("button")).toBeNull();
  }

  fireEvent.click(within(historyRegion).getByRole("button", { name: "打开 Imported Cursor Chat" }));
  expect(requestConversationSwitch).toHaveBeenCalledExactlyOnceWith("conv-imported-1");
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, draft: "Keep draft" });

  useAppStore.setState({ settingsOpen: true, settingsTab: "import" });
  fireEvent.click(within(historyRegion).getByRole("button", { name: "打开 r30-cursor" }));
  expect(useAppStore.getState().settingsTab).toBe("skills");
  expect(consumePendingIntegrationSearch()).toBe("r30-cursor");

  fireEvent.click(within(historyRegion).getByRole("button", { name: "打开 docs-server" }));
  expect(useAppStore.getState().settingsTab).toBe("connectors");
  expect(consumePendingIntegrationSearch()).toBe("docs-server");

  fireEvent.click(within(historyRegion).getByRole("button", { name: "打开 demo-plugin" }));
  expect(useAppStore.getState().settingsTab).toBe("plugins");
  expect(consumePendingIntegrationSearch()).toBe("demo-plugin@external-claude");

  fireEvent.click(within(historyRegion).getByRole("button", { name: "打开 Hook 设置" }));
  expect(useAppStore.getState().settingsTab).toBe("hooks");

  fireEvent.click(within(historyRegion).getByRole("button", { name: "打开 r30.md" }));
  await waitFor(() => expect(openTarget).toHaveBeenCalledWith({
    kind: "import-item", importId: "hist-1", itemId: "cmd-ok", workspaceRoot: "C:/project",
  }));
});

it("FE-IMPORT-SYNC-VISIBLE-CATEGORIES: scopes SyncSelectionDialog to connected categories, exposes Show all, and keeps all->off to displayed categories", async () => {
  let savedSync: { enabled: boolean; item_types: string[]; sync_all_categories: boolean } = {
    enabled: false,
    item_types: ["instructions"],
    sync_all_categories: false,
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/detect")) {
      return Response.json({
        detection_id: "PLAN-SINGLE",
        items: [item("claude-instructions", "instructions", true, "")],
        issues: [],
      });
    }
    if (url.pathname.endsWith("/sync") && init?.method === "PUT") {
      savedSync = JSON.parse(init.body as string);
      return Response.json({
        ...state(),
        connected_provider_ids: ["claude"],
        item_types: ["instructions"],
        sync: savedSync,
      });
    }
    return Response.json({
      ...state(),
      connected_provider_ids: ["claude"],
      item_types: ["instructions"],
      sync: savedSync,
    });
  }));

  render(<ImportSettingsTab />);
  fireEvent.click(await screen.findByRole("button", { name: "自定义" }));
  const dialog = screen.getByRole("dialog", { name: "要同步的内容" });

  // Default view shows only the single connected category plus Show all categories.
  expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
  expect((within(dialog).getByRole("checkbox", { name: "指令" }) as HTMLInputElement).checked).toBe(true);
  const showAll = within(dialog).getByRole("switch", { name: "显示全部类别" });
  expect(showAll.getAttribute("aria-checked")).toBe("false");

  // Expanding and collapsing Show all only changes display.
  fireEvent.click(showAll);
  expect(within(dialog).getAllByRole("checkbox")).toHaveLength(categories.length);
  fireEvent.click(showAll);
  expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);

  // Sync all ON -> OFF in default view keeps only currently visible categories (instructions), not all 11.
  const syncAll = within(dialog).getByRole("switch", { name: "同步全部类别" });
  fireEvent.click(syncAll);
  expect(syncAll.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(syncAll);
  expect(syncAll.getAttribute("aria-checked")).toBe("false");

  fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(savedSync).toEqual({
    enabled: false,
    item_types: ["instructions"],
    sync_all_categories: false,
  });

  // Unchecking the only visible category while Sync all is ON leaves empty selection and disables Save.
  fireEvent.click(screen.getByRole("button", { name: "自定义" }));
  const reopened = screen.getByRole("dialog", { name: "要同步的内容" });
  fireEvent.click(within(reopened).getByRole("switch", { name: "同步全部类别" }));
  fireEvent.click(within(reopened).getByRole("checkbox", { name: "指令" }));
  expect((within(reopened).getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(reopened).getByRole("alert").textContent).toContain("请至少选择一个类别");

  // IME-composing Escape must not close the sync dialog; normal Escape closes it.
  fireEvent.keyDown(reopened, { key: "Escape", isComposing: true, keyCode: 229 });
  expect(screen.getByRole("dialog", { name: "要同步的内容" })).toBeTruthy();
  fireEvent.keyDown(reopened, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "要同步的内容" })).toBeNull());
});

it("SETTINGS-08 & W11SET-07: detects claude_cowork, renders Needs attention with direct settings jumps, and surfaces unsupported projects", async () => {
  const seenDetectBodies: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/settings/import/detect") {
      seenDetectBodies.push(JSON.parse(String(init?.body || "{}")));
      return new Response(JSON.stringify({
        items: [
          { ...item("cowork-skill", "skills"), provider_id: "claude_cowork", title: "Cowork Skill" },
          { ...item("remote-proj", "projects", false, "/remote/repo"), provider_id: "claude_cowork", reason: "Remote project unsupported" },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      ...state(),
      providers: [
        { id: "claude", name: "Claude Code" },
        { id: "claude_cowork", name: "Claude Cowork" },
        { id: "cursor", name: "Cursor" },
      ],
      needs_attention: {
        total_count: 3,
        mcps: [{ item_id: "mcp-1", name: "Linear MCP", provider_name: "Claude Cowork", url: "https://mcp.linear.app" }],
        mcp_check_error: null,
        hooks: [{ item_id: "hook-1", title: "PreToolUse", untrusted_count: 2 }],
        plugins: [{ item_id: "plug-1", plugin_id: "demo@local", title: "Demo Plugin", reason: "Manual install required" }],
      },
      history: [{
        id: "hist-1",
        completed_at: "2026-12-05T00:00:00Z",
        automatic: false,
        workspace_root: "C:/project",
        provider_ids: ["claude_cowork"],
        provider_names: ["Claude Cowork"],
        category_attention: { mcp_auth_required_count: 1, hooks_needs_review: true },
        results: [{ ...item("cowork-skill", "skills"), provider_id: "claude_cowork", status: "imported", message: "ok" }],
      }],
    }), { status: 200 });
  }));

  render(<ImportSettingsTab active />);
  const attention = await screen.findByTestId("import-needs-attention");
  expect(attention.textContent).toContain("Linear MCP");
  expect(attention.textContent).toContain("PreToolUse");
  expect(attention.textContent).toContain("Demo Plugin");
  expect(screen.getByText(/从 Claude Cowork 导入/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "审查 Hook" }));
  expect(useAppStore.getState().settingsTab).toBe("hooks");

  expect(await screen.findByTestId("import-unsupported-projects")).toBeTruthy();
  expect(seenDetectBodies[0]).toMatchObject({ provider_ids: ["claude", "claude_cowork", "cursor"] });
});

it("B40-W1: aligns provider help, empty/no-new-items, error/retry, MCP attention retry, sync summary, and history empty states to 49173", async () => {
  let detectMode: "found" | "empty" | "error" = "found";
  let historyMode: "none" | "empty-results" | "commands" = "none";
  let syncItemTypes: string[] = ["sessions"];
  let mcpCheckError: string | null = "MCP daemon timeout";
  let detectCalls = 0;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/detect")) {
      detectCalls += 1;
      if (detectMode === "error") {
        return Response.json({ detail: "scan backend offline" }, { status: 500 });
      }
      if (detectMode === "empty") {
        return Response.json({ detection_id: "empty-plan", items: [], issues: [] });
      }
      return Response.json({
        detection_id: "found-plan",
        items: [item("claude-cmd", "commands")],
        issues: [],
      });
    }
    const history = historyMode === "none"
      ? []
      : historyMode === "empty-results"
        ? [{ id: "h-empty", completed_at: new Date(Date.now() - 120_000).toISOString(), automatic: false, workspace_root: "C:/project", results: [] }]
        : [{
            id: "h-cmd",
            completed_at: new Date(Date.now() - 120_000).toISOString(),
            automatic: false,
            workspace_root: "C:/project",
            provider_ids: ["claude"],
            provider_names: ["Claude Code"],
            results: [{ ...item("review.md", "commands"), status: "success", message: "Imported command" }],
          }];
    return Response.json({
      ...state(),
      connected_provider_ids: historyMode === "none" ? [] : ["claude"],
      sync: { enabled: true, item_types: syncItemTypes, sync_all_categories: false },
      needs_attention: { total_count: 0, mcps: [], mcp_check_error: mcpCheckError, hooks: [], plugins: [] },
      history,
    });
  }));

  const view = render(<LanguageProvider locale="en-US"><ImportSettingsTab active /></LanguageProvider>);
  expect(await screen.findByText("Review available items before importing")).toBeTruthy();
  expect(screen.getByText("Finish setting up items from a previous import")).toBeTruthy();
  expect(screen.getByText("Couldn't check imported MCP servers")).toBeTruthy();

  // Retry inside MCP check error row triggers a real reload.
  const callsBeforeMcpRetry = detectCalls;
  const attentionSection = screen.getByTestId("import-needs-attention");
  mcpCheckError = null;
  fireEvent.click(within(attentionSection).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(detectCalls).toBeGreaterThan(callsBeforeMcpRetry));
  await waitFor(() => expect(screen.queryByTestId("import-needs-attention")).toBeNull());

  // Empty state with NO history shows disabled Import button.
  detectMode = "empty";
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active={false} /></LanguageProvider>);
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active /></LanguageProvider>);
  expect(await screen.findByText("No importable setup found")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(true);

  // Empty history entry renders No results recorded and single sessions sync shows Chats only.
  historyMode = "empty-results";
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active={false} /></LanguageProvider>);
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active /></LanguageProvider>);
  expect(await screen.findByText("No new items found")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Check again" }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByText("Chats only")).toBeTruthy();
  const emptyHistorySummary = screen.getByText(/0 imported/).closest("summary")!;
  fireEvent.click(emptyHistorySummary);
  expect(screen.getByText("No results recorded")).toBeTruthy();

  // Commands history shows Converted into skills, and >3 sync categories shows selected count.
  historyMode = "commands";
  syncItemTypes = ["sessions", "skills", "instructions", "settings"];
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active={false} /></LanguageProvider>);
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active /></LanguageProvider>);
  expect(await screen.findByText("4 categories selected")).toBeTruthy();
  expect(screen.getByText(/Last imported .* ago/)).toBeTruthy();
  expect(screen.getByText("Converted into skills")).toBeTruthy();

  // Detection error renders 49173 error label/description + real error alert + working Retry.
  detectMode = "error";
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active={false} /></LanguageProvider>);
  view.rerender(<LanguageProvider locale="en-US"><ImportSettingsTab active /></LanguageProvider>);
  expect(await screen.findByText("Couldn't check for imports")).toBeTruthy();
  expect(screen.getByText("Try again to look for compatible setup, projects, and recent chats")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("scan backend offline");
  detectMode = "found";
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Review available items before importing")).toBeTruthy();

  // Reset global locale back to default zh-CN cleanly.
  view.rerender(<LanguageProvider locale="zh-CN"><ImportSettingsTab active={false} /></LanguageProvider>);
});
