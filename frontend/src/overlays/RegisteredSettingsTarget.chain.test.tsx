// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfigTab } from "./ConfigTab";
import { HooksTab } from "./HooksTab";
import { StorageTab } from "./StorageTab";
import { ImportSettingsTab } from "./ImportSettingsTab";
import { useAppStore, waitEditorDraftRecovery } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import type { WorkspaceRecentProjectPayload } from "../protocol/workspace-types";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { fsReadFileInfo, openManagedSettingsTarget, registeredSettingsEditorOwner, type ManagedSettingsOpenResult, type ManagedSettingsTarget } from "../desktop/runtime";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), listHosts: vi.fn(), settingsRequest: vi.fn(), openTarget: vi.fn<(request: ManagedSettingsTarget) => Promise<ManagedSettingsOpenResult>>() }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://registered-settings.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "registered-session" }) }));

const workspaceRoot = "C:/Current workspace";
const executionOwner = { sessionId: "registered-session", conversationId: "registered-conversation" };
const project: WorkspaceRecentProjectPayload = { path: workspaceRoot, name: "Current workspace", source_folders: [workspaceRoot],
  project_type: "project", last_opened: 1 };
const hook = { key: "catalog-owned-plugin-key", event: "stop", handler_type: "command", command: "node installed-hook.js",
  source: "plugin", source_path: "C:/Installed plugin/.minicode-plugin/plugin.json", plugin_id: "installed-plugin",
  enabled: true, is_managed: false, current_hash: "registered-hash", trust_status: "trusted", timeout_seconds: null };
const configFields = { approval_policy: "on-request", sandbox_mode: "workspace-write",
  network_access: false, web_search: "cached", model_verbosity: "medium", model_reasoning_summary: "auto" };
const config = { path: "C:/Profile/settings.json", default_scope_id: "user", ...configFields, effective: configFields, origins: {}, requirements: {}, warnings: [],
  scopes: [{ id: "user", kind: "user", path: "C:/Profile/settings.json", version: "user-v1", values: {}, readonly: false,
    workspace_root: null, disabled_reason: null,
    source: { type: "user", display: "user (C:/Profile/settings.json)" } }] };
const projectOwner = "C:/Project", projectFile = `${projectOwner}/.minicode/config.toml`;
const projectConfig = { ...config, default_scope_id: `project:${projectOwner}`, scopes: [{
  id: `project:${projectOwner}`, kind: "project", path: projectFile, workspace_root: projectOwner, disabled_reason: null,
  version: "project-v1", values: { sandbox_mode: "read-only" }, readonly: false,
  source: { type: "project", display: `project (${projectFile})` },
}, ...config.scopes] };
const usage = { path: "C:/Profile/data", total_bytes: 1024, categories: [
  { name: "chats", bytes: 1024 }, { name: "archived", bytes: 0 }, { name: "subagents", bytes: 0 },
  { name: "unclassified", bytes: 0 }, { name: "worktrees", bytes: 0 }, { name: "other", bytes: 0 },
] };
const importedFile = "C:/Profile/imported/AGENTS.md";
const importedItem = { id: "actual-imported-instructions", provider_id: "claude", item_type: "instructions", title: "AGENTS.md",
  source_path: "C:/Other AI/CLAUDE.md", target_path: importedFile, workspace_root: "", supported: true, reason: "", status: "success", message: "Imported actual instructions" };
const importState = { providers: [], history: [{ id: "actual-ledger-import", completed_at: "2026-10-22T00:00:00Z", automatic: false,
  workspace_root: workspaceRoot, results: [importedItem] }], sync: { enabled: false, item_types: ["instructions"] },
  connected_provider_ids: [], item_types: ["instructions"], running_import: null, import_progress: null };
const pages = [
  { name: "Config", render: () => <ConfigTab active />, request: { kind: "config", hostId: "local", workspaceRoot, editorWorkspaceRoot: workspaceRoot, scopeId: "user", ...executionOwner } as ManagedSettingsTarget,
    button: async () => { const button = screen.getByRole("button", { name: "打开" }); await waitFor(() => expect(button).toHaveProperty("disabled", false)); return button; } },
  { name: "Hooks", render: () => <HooksTab />, request: { kind: "hook", hostId: "local", hookKey: hook.key, editorWorkspaceRoot: workspaceRoot, ...executionOwner } as ManagedSettingsTarget,
    button: async () => {
      fireEvent.click(await screen.findByRole("button", { name: hook.plugin_id, exact: true }));
      const dialog = await screen.findByRole("dialog", { name: hook.plugin_id });
      fireEvent.click(within(dialog).getByRole("button", { name: "钩子 1", exact: true }));
      expect(within(dialog).getByText(hook.command, { selector: "pre" })).toBeDefined();
      return within(dialog).getByRole("button", { name: "打开配置文件" });
    } },
  { name: "Import", render: () => <ImportSettingsTab variant="general-row" />, request: { kind: "import-item", importId: "actual-ledger-import",
    itemId: importedItem.id, workspaceRoot, ...executionOwner } as ManagedSettingsTarget,
    button: async () => { fireEvent.click(await screen.findByRole("button", { name: "查看导入的文件" })); return screen.getByRole("link", { name: importedFile }); } },
];

beforeEach(() => {
  vi.resetAllMocks();
  mocks.openTarget.mockResolvedValue(true);
  const hosts = [{ id: "local", displayName: "Local", kind: "local" as const }];
  useSettingsHostStore.setState({ selectedHostId: "local", hosts, error: "" });
  mocks.listHosts.mockResolvedValue(hosts);
  mocks.settingsRequest.mockImplementation(async (_host: string, action: string, payload?: { workspace_root?: string | null }) => {
    if (action === "read-projects") return { projects: [project] };
    const endpoint = action === "read-hooks"
      ? "/api/settings/hooks"
      : action === "read-storage"
        ? "/api/settings/storage"
        : "/api/settings/agent-config";
    const url = new URL(endpoint, "http://registered-settings.test");
    if (payload?.workspace_root !== undefined && payload.workspace_root !== null) url.searchParams.set("workspace_root", payload.workspace_root);
    return (await mocks.fetch(url)).json();
  });
  mocks.fetch.mockImplementation(async url => Response.json(new URL(url).pathname.endsWith("/hooks") ? { hooks: [hook], warnings: [] }
    : new URL(url).pathname.endsWith("/storage") ? usage : new URL(url).pathname === "/api/settings/import" ? importState
      : new URL(url).pathname.endsWith("/detect") ? { detection_id: "no-new-imports", items: [], issues: [] } : config));
  window.__MINICODE_RUNTIME__ = { desktop: {
    platformInfo: { isDesktop: true, platform: "win32", arch: "x64" }, settings: { listHosts: mocks.listHosts, request: mocks.settingsRequest, openTarget: mocks.openTarget },
  } } as never;
  useAppStore.setState({ workingDirectory: workspaceRoot, isConnected: false, draft: "Keep unsent text",
    conversationId: executionOwner.conversationId,
    editorTabs: [], activeTabPath: null, activeEditorPath: null, editorOpenRequests: [], activeEditorOpenRequestId: null,
    attachments: [{ id: "retained-image", name: "draft.png", type: "image/png", size: 12, status: "ready" }] });
  bindWorkspaceOwnerRuntime(() => ({ session_id: executionOwner.sessionId,
    conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: useAppStore.getState().workingDirectory }));
});
afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; bindWorkspaceOwnerRuntime(() => undefined); });

it("shows the storage folder as selectable information without adding a native action", async () => {
  render(<StorageTab />);
  const folder = await screen.findByText(usage.path);
  fireEvent.click(folder);
  expect(folder.closest("button, a")).toBeNull();
  expect(mocks.openTarget).not.toHaveBeenCalled();
});

it.each(pages)("$name uses the real runtime helper with only its registered action identity", async page => {
  const before = useAppStore.getState();
  render(page.render());
  fireEvent.click(await page.button());
  await waitFor(() => expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith(page.request));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: workspaceRoot, draft: before.draft, attachments: before.attachments });
  expect(mocks.openTarget.mock.calls[0][0]).not.toHaveProperty("path");
});

it.each(pages)("$name displays the real native shell rejection", async page => {
  mocks.openTarget.mockRejectedValueOnce(new Error("Windows failed to open the registered target"));
  render(page.render());
  fireEvent.click(await page.button());
  expect((await screen.findByRole("alert")).textContent).toContain("Windows failed to open the registered target");
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith(page.request);
});

it.each(pages)("$name retains the settings service or remote-host rejection detail", async page => {
  const message = page.name === "Hooks" ? "Hook is no longer registered; reload its configuration."
    : "Remote settings paths cannot be opened by the local file manager.";
  mocks.openTarget.mockRejectedValueOnce(new Error(message));
  render(page.render());
  fireEvent.click(await page.button());
  expect((await screen.findByRole("alert")).textContent).toContain(message);
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith(page.request);
});

it("opens an ancestor project's registered config in the captured editor workspace without changing dirty buffers or drafts", async () => {
  const owner = `${projectOwner}/Feature`;
  useAppStore.setState({ workingDirectory: owner });
  useAppStore.getState().openEditorTab(projectFile);
  useAppStore.getState().markTabLoaded(projectFile, 'web_search = "cached"', null);
  useAppStore.getState().updateTabContent(projectFile, 'web_search = "live" # unsaved');
  const before = useAppStore.getState();
  mocks.fetch.mockImplementation(async () => Response.json(projectConfig));
  mocks.openTarget.mockResolvedValue({ openInEditor: true, path: projectFile, workspaceRoot: owner });
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：Project" });
  fireEvent.click(screen.getByRole("button", { name: "打开" }));
  await waitFor(() => expect(useAppStore.getState().editorOpenRequests).toHaveLength(1));
  const after = useAppStore.getState();
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "local", workspaceRoot: owner, editorWorkspaceRoot: owner, scopeId: `project:${projectOwner}`, ...executionOwner });
  expect(mocks.openTarget.mock.calls[0][0]).not.toHaveProperty("path");
  expect(mocks.openTarget.mock.calls[0][0]).not.toHaveProperty("targetId");
  expect(after.workingDirectory).toBe(owner);
  expect(after.editorOpenRequests[0]).toMatchObject({ path: projectFile, exact: true, preview: false });
  expect(after.editorTabs).toEqual(before.editorTabs);
  expect(after.editorTabs[0].content).toBe('web_search = "live" # unsaved');
  expect(after.editorTabs[0].original).toBe('web_search = "cached"');
  expect(after.editorTabs[0].content).not.toBe(after.editorTabs[0].original);
  expect(after.draft).toBe(before.draft);
  expect(after.attachments).toBe(before.attachments);
  expect(after.workspaceComposerDrafts).toBe(before.workspaceComposerDrafts);
});

it("keeps a late registered-project open result and error with the original settings workspace", async () => {
  const owner = `${projectOwner}/Feature`;
  useAppStore.setState({ workingDirectory: owner });
  let finish!: (result: ManagedSettingsOpenResult) => void;
  mocks.fetch.mockImplementation(async url => Response.json(new URL(url).searchParams.get("workspace_root") === owner ? projectConfig : config));
  mocks.openTarget.mockImplementation(() => new Promise<ManagedSettingsOpenResult>(resolve => { finish = resolve; }));
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：Project" });
  fireEvent.click(screen.getByRole("button", { name: "打开" }));
  await waitFor(() => expect(mocks.openTarget).toHaveBeenCalledTimes(1));
  act(() => useAppStore.setState({ workingDirectory: "C:/Other", draft: "Other workspace unsent text" }));
  await screen.findByRole("button", { name: "配置范围，当前：用户配置" });
  await act(async () => { await waitEditorDraftRecovery(); });
  const other = useAppStore.getState();
  await act(async () => finish({ openInEditor: true, path: projectFile, workspaceRoot: owner }));
  expect(useAppStore.getState().workingDirectory).toBe("C:/Other");
  expect(useAppStore.getState().editorOpenRequests).toBe(other.editorOpenRequests);
  expect(useAppStore.getState().editorTabs).toBe(other.editorTabs);
  expect(useAppStore.getState().draft).toBe("Other workspace unsent text");
  expect(screen.queryByRole("alert")).toBeNull();
  act(() => useAppStore.setState({ workingDirectory: owner }));
  expect((await screen.findByRole("alert")).textContent).toBe("工作区已切换，请返回原工作区后打开配置文件。");
});

it("routes registered project files through the real session editor context without creating a chat or changing ordinary files", async () => {
  const owner = `${projectOwner}/Feature`;
  useAppStore.setState({ workingDirectory: owner, conversationId: null });
  const nativeRead = vi.fn().mockResolvedValue({ content: "ordinary native file" });
  window.__MINICODE_RUNTIME__!.desktop!.fs = { readFile: nativeRead } as never;
  mocks.fetch.mockImplementation(async url => Response.json(new URL(url).pathname === "/api/workspace/file"
    ? { path: projectFile, content: "# registered config", content_hash: "actual-file-hash", session_id: executionOwner.sessionId, conversation_id: "" }
    : projectConfig));
  mocks.openTarget.mockResolvedValue({ openInEditor: true, path: projectFile, workspaceRoot: owner });
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：Project" });
  fireEvent.click(screen.getByRole("button", { name: "打开" }));
  await waitFor(() => expect(useAppStore.getState().editorOpenRequests).toHaveLength(1));
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "local", workspaceRoot: owner, editorWorkspaceRoot: owner,
    scopeId: `project:${projectOwner}`, sessionId: executionOwner.sessionId, conversationId: "" });
  expect(useAppStore.getState().conversationId).toBeNull();
  expect(registeredSettingsEditorOwner(projectFile, owner)).toEqual({ session_id: executionOwner.sessionId, conversation_id: "" });
  expect((await fsReadFileInfo(projectFile))?.content).toBe("# registered config");
  const read = new URL(mocks.fetch.mock.calls.find(([url]) => new URL(url).pathname === "/api/workspace/file")![0]);
  expect(read.searchParams.get("workspace_root")).toBe(owner);
  expect(read.searchParams.get("session_id")).toBe(executionOwner.sessionId);
  expect(read.searchParams.get("conversation_id")).toBe("");
  expect(registeredSettingsEditorOwner(`${projectOwner}/ordinary.txt`, owner)).toBeUndefined();
  expect((await fsReadFileInfo(`${projectOwner}/ordinary.txt`))?.content).toBe("ordinary native file");
  expect(nativeRead).toHaveBeenCalledExactlyOnceWith(`${projectOwner}/ordinary.txt`);
});

it("opens a home import's registered file in the current editor context and retains dirty buffers and drafts", async () => {
  useAppStore.setState({ settingsOpen: true });
  useAppStore.getState().openEditorTab("keep-unsaved.ts");
  useAppStore.getState().markTabLoaded("keep-unsaved.ts", "const disk = true;", null);
  useAppStore.getState().updateTabContent("keep-unsaved.ts", "const unsaved = true;");
  const before = useAppStore.getState();
  mocks.openTarget.mockResolvedValue({ openInEditor: true, path: importedFile, workspaceRoot: "" });
  render(<ImportSettingsTab variant="general-row" />);
  fireEvent.click(await screen.findByRole("button", { name: "查看导入的文件" }));
  fireEvent.click(screen.getByRole("link", { name: importedFile }));
  await waitFor(() => expect(useAppStore.getState().editorOpenRequests).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const after = useAppStore.getState();
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "import-item", importId: "actual-ledger-import",
    itemId: importedItem.id, workspaceRoot, ...executionOwner });
  expect(mocks.openTarget.mock.calls[0][0]).not.toHaveProperty("path");
  expect(after.workingDirectory).toBe(workspaceRoot);
  expect(after.editorOpenRequests[0]).toMatchObject({ path: importedFile, exact: true, preview: false });
  expect(registeredSettingsEditorOwner(importedFile, workspaceRoot)).toEqual({ session_id: executionOwner.sessionId, conversation_id: "" });
  expect(after.editorTabs).toEqual(before.editorTabs);
  expect(after.editorTabs[0]).toMatchObject({ content: "const unsaved = true;", original: "const disk = true;" });
  expect(after.draft).toBe(before.draft);
  expect(after.attachments).toEqual(before.attachments);
  expect(after.settingsOpen).toBe(false);
});

it("passes only the selected settings host and scope for a cross-host open while retaining source editor buffers and drafts", async () => {
  useAppStore.getState().openEditorTab("keep-source-unsaved.ts");
  useAppStore.getState().markTabLoaded("keep-source-unsaved.ts", "const disk = true;", null);
  useAppStore.getState().updateTabContent("keep-source-unsaved.ts", "const sourceDraft = true;");
  const before = useAppStore.getState();
  await openManagedSettingsTarget({ kind: "config", hostId: "ssh-lab", workspaceRoot,
    scopeId: "user", sessionId: executionOwner.sessionId, conversationId: executionOwner.conversationId,
    editorWorkspaceRoot: workspaceRoot });
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "ssh-lab", workspaceRoot: null, scopeId: "user" });
  const after = useAppStore.getState();
  expect(after.conversationId).toBe(before.conversationId);
  expect(after.workingDirectory).toBe(before.workingDirectory);
  expect(after.editorTabs).toBe(before.editorTabs);
  expect(after.editorOpenRequests).toBe(before.editorOpenRequests);
  expect(after.draft).toBe(before.draft);
  expect(after.attachments).toBe(before.attachments);
  expect(after.workspaceComposerDrafts).toBe(before.workspaceComposerDrafts);
  expect(mocks.settingsRequest).not.toHaveBeenCalled();
});

it("registers a same-host remote config with that window's own editor session and no config cwd", async () => {
  const owner = "/home/lab/editor-workspace", remoteFile = "/home/lab/.minicode/audit.config.toml";
  window.__MINICODE_RUNTIME__!.remoteHost = { id: "ssh-lab", displayName: "Lab", kind: "ssh", platform: "linux", home: "/home/lab", generation: "lab-generation" };
  const hosts = [{ id: "local", displayName: "Local", kind: "local" as const }, { id: "ssh-lab", displayName: "Lab", kind: "ssh" as const }];
  mocks.listHosts.mockResolvedValue(hosts);
  useSettingsHostStore.setState({ selectedHostId: "ssh-lab", hosts });
  useAppStore.setState({ workingDirectory: owner });
  const remoteConfig = { ...config, path: remoteFile, scopes: [{ ...config.scopes[0], path: remoteFile }] };
  mocks.fetch.mockImplementation(async () => Response.json(remoteConfig));
  mocks.openTarget.mockResolvedValue({ openInEditor: true, path: remoteFile, workspaceRoot: owner });
  const before = useAppStore.getState();
  render(<ConfigTab active />);
  await screen.findByRole("button", { name: "配置范围，当前：用户配置" });
  fireEvent.click(screen.getByRole("button", { name: "打开" }));
  await waitFor(() => expect(useAppStore.getState().editorOpenRequests).toHaveLength(1));
  expect(mocks.settingsRequest).toHaveBeenCalledWith("ssh-lab", "read-config", { workspace_root: null });
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith({ kind: "config", hostId: "ssh-lab", workspaceRoot: null,
    editorWorkspaceRoot: owner, scopeId: "user", ...executionOwner });
  expect(registeredSettingsEditorOwner(remoteFile, owner)).toEqual({ session_id: executionOwner.sessionId, conversation_id: "" });
  const after = useAppStore.getState();
  expect(after.editorOpenRequests[0]).toMatchObject({ path: remoteFile, exact: true, preview: false });
  expect(after.editorTabs).toEqual(before.editorTabs);
  expect(after.workingDirectory).toBe(owner);
  expect(after.draft).toBe(before.draft);
  expect(after.attachments).toBe(before.attachments);
});

it("opens a registered hook configuration in the internal editor when MiniCode is the preferred opener", async () => {
  useAppStore.setState({ settingsOpen: true });
  useAppStore.getState().openEditorTab("keep-hook-unsaved.ts");
  useAppStore.getState().markTabLoaded("keep-hook-unsaved.ts", "const onDisk = true;", null);
  useAppStore.getState().updateTabContent("keep-hook-unsaved.ts", "const edited = true;");
  const before = useAppStore.getState();
  mocks.openTarget.mockResolvedValue({ openInEditor: true, path: hook.source_path, workspaceRoot });
  render(<HooksTab active />);
  fireEvent.click(await screen.findByRole("button", { name: hook.plugin_id, exact: true }));
  expect(mocks.settingsRequest).toHaveBeenNthCalledWith(1, "local", "read-projects", undefined);
  expect(mocks.settingsRequest).toHaveBeenNthCalledWith(2, "local", "read-hooks", { cwds: [workspaceRoot] });
  const dialog = await screen.findByRole("dialog", { name: hook.plugin_id });
  fireEvent.click(within(dialog).getByRole("button", { name: "打开配置文件" }));
  await waitFor(() => expect(useAppStore.getState().editorOpenRequests).toHaveLength(1));
  const after = useAppStore.getState();
  expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith({
    kind: "hook", hostId: "local", hookKey: hook.key, editorWorkspaceRoot: workspaceRoot, ...executionOwner,
  });
  expect(mocks.openTarget.mock.calls[0][0]).not.toHaveProperty("path");
  expect(mocks.openTarget.mock.calls[0][0]).not.toHaveProperty("targetId");
  expect(registeredSettingsEditorOwner(hook.source_path, workspaceRoot)).toEqual({
    session_id: executionOwner.sessionId, conversation_id: "",
  });
  expect(after.editorOpenRequests[0]).toMatchObject({ path: hook.source_path, exact: true, preview: false });
  expect(after.settingsOpen).toBe(false);
  expect(after.workingDirectory).toBe(workspaceRoot);
  expect(after.editorTabs).toEqual(before.editorTabs);
  expect(after.draft).toBe(before.draft);
  expect(after.attachments).toEqual(before.attachments);
});
