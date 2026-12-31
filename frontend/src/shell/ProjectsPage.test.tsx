// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ pick: vi.fn(), drop: vi.fn(), clearSources: vi.fn(), confirmSources: vi.fn(), pickRemote: vi.fn(), trustRemote: vi.fn(), fetch: vi.fn(), activate: vi.fn(), createChat: vi.fn(), send: vi.fn(), sendRecent: vi.fn() }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), apiBase: () => "http://projects.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), isDesktop: () => true, pickProjectSourceFolders: mocks.pick,
  droppedProjectSourceFolders: mocks.drop, clearProjectSourceFolders: mocks.clearSources, pickDirectory: mocks.pickRemote, trustWorkspace: mocks.trustRemote }));
vi.mock("../workspace/project-actions", async load => ({ ...await load<typeof import("../workspace/project-actions")>(), confirmProjectSourceFolders: mocks.confirmSources }));
vi.mock("../workspace/open-workspace-folder", () => ({ activateWorkspaceFolder: mocks.activate }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(), sendClientCommand: mocks.sendRecent, sendClientCommandAwaitResult: mocks.send }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { ProjectsPage } from "./ProjectsPage";
import { ConversationsTab } from "./ConversationsTab";
import { ProjectDialogHost } from "../overlays/ProjectDialog";

let projects: Array<{ path: string; name: string; project_type: string; last_opened: number; source_folders: string[]; pinned: boolean; named: boolean; appearance?: unknown }>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  projects = [];
  mocks.confirmSources.mockResolvedValue(true);
  mocks.createChat.mockResolvedValue(true); mocks.activate.mockResolvedValue("C:/A");
  mocks.fetch.mockImplementation(async (_url, init) => {
    const values = JSON.parse(init.body);
    if (init.method === "POST") projects.push({ path: values.source_folders[0], project_type: "project", last_opened: 1, pinned: true, named: true, ...values });
    else projects = projects.map(project => project.path === values.path ? { ...project, ...values } : project);
    return new Response(JSON.stringify({ projects, project: projects.find(project => project.path === (values.path || values.source_folders[0])) }), { status: 200 });
  });
  useAppStore.setState({ appMode: "cowork", settingsOpen: false, modelsOpen: false, skillsMarketplaceOpen: false, activeConversationDraftId: null,
    pendingConversationCreateId: null, workspaceComposerDrafts: {}, editorTabs: [], activeTabPath: null, activeEditorPath: null,
    projectsOpen: true, projectEditTarget: null, recentWorkspaces: [], recentWorkspacesStatus: "idle", recentWorkspacesError: null, conversations: [], conversationId: null, workingDirectory: "C:/original", draft: "keep unsaved", attachments: [],
    isConnected: false, connectionPhase: "connecting", connectionError: null, isStreaming: false, pendingConversationSwitchId: null, createConversation: mocks.createChat, messages: [], fileTreeVersion: 0 });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("opens the Source Create modal before choosing folders and creates a named multi-folder project", async () => {
  useAppStore.setState({ editorTabs: [
    { id: "editing", path: "draft.ts", content: "unsaved editor", original: "disk", loading: false },
  ], activeTabPath: "draft.ts", activeEditorPath: "draft.ts" });
  mocks.pick.mockResolvedValueOnce(["C:/A", "C:/B", "C:/A"]);
  render(<><ProjectsPage /><ProjectDialogHost /></>);
  fireEvent.click(screen.getByRole("button", { name: "创建" }));
  const dialog = screen.getByRole("dialog", { name: "创建项目" });
  expect(mocks.pick).not.toHaveBeenCalled();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "项目名称" }), { target: { value: "Research folders" } });
  expect(within(dialog).getByPlaceholderText("哥本哈根之旅")).toBeTruthy();
  expect(within(dialog).queryByRole("tab")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "取消" })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
  await within(dialog).findByText("B");
  expect(within(dialog).getAllByText("A")).toHaveLength(1);
  expect(within(dialog).getByText("此电脑")).toBeTruthy();
  expect(mocks.confirmSources).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "创建项目", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建项目" })).toBeNull());
  expect(mocks.confirmSources).toHaveBeenCalledWith(["C:/A", "C:/B"]);
  expect(mocks.clearSources).toHaveBeenCalledTimes(1);
  expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({ name: "Research folders", source_folders: ["C:/A", "C:/B"], appearance: null });
  expect(useAppStore.getState().recentWorkspaces).toMatchObject([{ name: "Research folders", sourceFolders: ["C:/A", "C:/B"] }]);
  expect(mocks.createChat).not.toHaveBeenCalled();
  expect(mocks.activate).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "C:/A", conversationId: null, projectsOpen: true });
  act(() => useAppStore.getState().setWorkingDirectory("C:/original"));
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "C:/original", draft: "keep unsaved",
    activeTabPath: "draft.ts", activeEditorPath: "draft.ts", editorTabs: [{ path: "draft.ts", content: "unsaved editor", original: "disk" }] });
});

it("keeps the draft and returns focus after declining consent, then retries with the selected order and a blank name", async () => {
  useAppStore.setState({ projectsOpen: false, projectEditTarget: "create" });
  mocks.pick.mockResolvedValueOnce([]).mockResolvedValueOnce(["C:/One", "C:/Two"]);
  mocks.confirmSources.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("Folder unavailable"));
  render(<ProjectDialogHost />);
  const dialog = screen.getByRole("dialog", { name: "创建项目" });
  const add = within(dialog).getByRole("button", { name: "添加" });
  await act(async () => { fireEvent.click(add); });
  expect(within(dialog).queryByText("主要")).toBeNull();
  fireEvent.click(add);
  fireEvent.click(await within(dialog).findByRole("button", { name: "将 Two 设为主要" }));
  expect(within(dialog).getByRole("textbox", { name: "项目名称" })).toHaveProperty("value", "");
  const create = within(dialog).getByRole("button", { name: "创建项目" });
  fireEvent.click(create);
  await waitFor(() => expect(document.activeElement).toBe(create));
  expect(mocks.confirmSources).toHaveBeenCalledWith(["C:/Two", "C:/One"]);
  expect(mocks.fetch).not.toHaveBeenCalled();
  fireEvent.click(create);
  expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Folder unavailable");
  expect(mocks.fetch).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "移除 One" }));
  expect(within(dialog).queryByText("主要")).toBeNull();
  fireEvent.click(create);
  await waitFor(() => expect(useAppStore.getState().projectEditTarget).toBeNull());
  expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({ name: "", source_folders: ["C:/Two"], appearance: null });
});

it("only accepts dropped directories resolved by the desktop and locks the modal while granting consent", async () => {
  useAppStore.setState({ projectsOpen: false, projectEditTarget: "create" });
  const folder = new File([], "Dropped");
  const plain = new File(["hello"], "file.txt");
  mocks.drop.mockResolvedValueOnce(["/repo/Dropped"]);
  let resolveConsent!: (decision: boolean) => void;
  mocks.confirmSources.mockReturnValueOnce(new Promise<boolean>(resolve => { resolveConsent = resolve; }));
  render(<ProjectDialogHost />);
  const dialog = screen.getByRole("dialog", { name: "创建项目" });
  fireEvent.drop(within(dialog).getByRole("button", { name: "添加" }), { dataTransfer: {
    files: [folder, plain], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }, { webkitGetAsEntry: () => ({ isDirectory: false }) }],
  } });
  await within(dialog).findByText("Dropped");
  expect(mocks.drop).toHaveBeenCalledWith([folder]);
  const submit = within(dialog).getByRole("button", { name: "创建项目" });
  fireEvent.click(submit);
  expect(submit).toHaveProperty("disabled", true);
  expect(within(dialog).queryByRole("button", { name: "关闭对话框" })).toBeNull();
  fireEvent.keyDown(dialog, { key: "Escape" });
  fireEvent.click(dialog.parentElement!);
  fireEvent.submit(dialog);
  expect(mocks.confirmSources).toHaveBeenCalledTimes(1);
  expect(mocks.fetch).not.toHaveBeenCalled();
  await act(async () => resolveConsent(true));
  await waitFor(() => expect(useAppStore.getState().projectEditTarget).toBeNull());
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState()).toMatchObject({ workingDirectory: "/repo/Dropped", conversationId: null });
  expect(mocks.createChat).not.toHaveBeenCalled();
});

it("leaves the edit form beneath the remove prompt on cancel or failure and closes it only on success", async () => {
  useAppStore.setState({ projectEditTarget: "C:/Codes", recentWorkspaces: [
    { path: "C:/Codes", name: "Codes", projectType: "project", lastOpened: 10, sourceFolders: ["C:/Codes"] },
  ] });
  render(<ProjectDialogHost />);
  const dialog = screen.getByRole("dialog", { name: "编辑项目" });
  const remove = within(dialog).getByRole("button", { name: "移除本地项目" });
  fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "unsaved name" } });
  fireEvent.click(remove);
  const first = await screen.findByRole("dialog", { name: "移除 Codes？" });
  fireEvent.click(within(first).getByRole("button", { name: "取消" }));
  await waitFor(() => expect(remove).toHaveProperty("disabled", false));
  expect(within(dialog).getByRole("textbox")).toHaveProperty("value", "unsaved name");
  expect(mocks.send).not.toHaveBeenCalled();
  mocks.send.mockResolvedValueOnce({ level: "error", message: "Offline" }).mockResolvedValueOnce({ level: "success" });
  fireEvent.click(remove);
  const prompt = await screen.findByRole("dialog", { name: "移除 Codes？" });
  fireEvent.click(within(prompt).getByRole("button", { name: "移除项目" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("dialog", { name: "编辑项目" })).toBe(dialog);
  fireEvent.click(await within(prompt).findByRole("button", { name: "移除项目" }));
  await waitFor(() => expect(useAppStore.getState().projectEditTarget).toBeNull());
  expect(mocks.send).toHaveBeenLastCalledWith({ type: "workspace.recent.remove", path: "C:/Codes" }, "workspace.recent.remove");
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("edits a remote project name without changing the host or authorizing local roots", async () => {
  const previous = window.__MINICODE_RUNTIME__;
  window.__MINICODE_RUNTIME__ = { remoteHost: { id: "ssh:prod", displayName: "Prod SSH", home: "/home/dev", kind: "ssh", generation: "1", platform: "linux" } };
  try {
    projects = [{ path: "/repo", name: "My remote", project_type: "project", last_opened: 1, source_folders: ["/repo"], pinned: true, named: true }];
    useAppStore.setState({ projectEditTarget: "/repo", recentWorkspaces: [
      { path: "/repo", name: "My remote", projectType: "project", lastOpened: 1, sourceFolders: ["/repo"] },
    ] });
    render(<ProjectDialogHost />);
    const dialog = screen.getByRole("dialog", { name: "编辑远程项目" });
    for (const name of ["Prod SSH", "/repo"]) expect(within(dialog).getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
    expect(within(dialog).queryByRole("button", { name: "移除本地项目" })).toBeNull();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Renamed" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(useAppStore.getState().projectEditTarget).toBeNull());
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({ path: "/repo", name: "Renamed", appearance: null });
    expect(mocks.confirmSources).not.toHaveBeenCalled();
    expect(mocks.clearSources).not.toHaveBeenCalled();
  } finally {
    window.__MINICODE_RUNTIME__ = previous;
  }
});

it("opens project creation over the current chat when sidebar navigation closes the catalog", () => {
  useAppStore.setState({ projectsOpen: false, projectEditTarget: null, conversationId: "current-chat", draft: "keep unsaved",
    editorTabs: [{ id: "editing", path: "draft.ts", content: "unsaved editor", original: "disk", loading: false }] });
  render(<><ConversationsTab conversationId="current-chat" onNavigate={() => useAppStore.setState({ projectsOpen: false })} onSetConfirmDialog={vi.fn()} /><ProjectDialogHost /></>);
  fireEvent.click(screen.getByRole("button", { name: "添加新项目" }));
  const dialog = screen.getByRole("dialog", { name: "创建项目" });
  expect(useAppStore.getState()).toMatchObject({ projectsOpen: false, projectEditTarget: "create", conversationId: "current-chat", workingDirectory: "C:/original", draft: "keep unsaved" });
  expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved editor");
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭对话框" }));
  expect(useAppStore.getState().projectEditTarget).toBeNull();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("keep unsaved");
});

it.each([
  { scenario: "a live chat", state: { conversationId: "current-chat" } },
  { scenario: "settings", state: { settingsOpen: true } },
  { scenario: "Code", state: { appMode: "code" as const } },
])("leaves $scenario and its unsaved work intact after creating a project", async ({ state }) => {
  useAppStore.setState({ projectsOpen: false, projectEditTarget: "create",
    editorTabs: [{ id: "editing", path: "draft.ts", content: "unsaved editor", original: "disk", loading: false }],
    ...state });
  mocks.pick.mockResolvedValueOnce(["C:/New"]);
  render(<ProjectDialogHost />);
  const dialog = screen.getByRole("dialog", { name: "创建项目" });
  fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
  await within(dialog).findByText("New");
  fireEvent.click(within(dialog).getByRole("button", { name: "创建项目" }));
  await waitFor(() => expect(useAppStore.getState().projectEditTarget).toBeNull());
  expect(useAppStore.getState()).toMatchObject({ ...state, workingDirectory: "C:/original", draft: "keep unsaved",
    editorTabs: [{ content: "unsaved editor" }], recentWorkspaces: [{ path: "C:/New" }] });
  expect(mocks.createChat).not.toHaveBeenCalled();
  expect(mocks.activate).not.toHaveBeenCalled();
});

it("persists project pin and marker changes and the sidebar consumes the named metadata", async () => {
  projects = [{ path: "C:/A", name: "My named project", project_type: "project", last_opened: 1, source_folders: ["C:/A", "C:/B"], pinned: true, named: true }];
  useAppStore.setState({ recentWorkspaces: [{ path: "C:/A", name: "My named project", projectType: "project", lastOpened: 1, sourceFolders: ["C:/A", "C:/B"], pinned: true, named: true }] });
  const page = render(<><ProjectsPage /><ProjectDialogHost /></>);
  fireEvent.click(screen.getByRole("button", { name: "更改 My named project 的标记" }));
  fireEvent.click(screen.getByRole("button", { name: "book", exact: true }));
  await waitFor(() => expect(useAppStore.getState().recentWorkspaces[0].appearance).toEqual({ color: "black", marker: { kind: "icon", icon: "book" } }));
  page.unmount();
  const sidebar = render(<ConversationsTab conversationId="" onSetConfirmDialog={vi.fn()} />);
  expect(within(screen.getByRole("region", { name: "置顶", exact: true })).getByRole("button", { name: "My named project", exact: true })).toBeTruthy();
  expect(sidebar.container.querySelector('svg[data-source-icon="book-light-16"], .lucide-book')).toBeTruthy();
  sidebar.unmount(); render(<><ProjectsPage /><ProjectDialogHost /></>);
  fireEvent.click(screen.getByRole("button", { name: "取消置顶项目" }));
  await waitFor(() => expect(useAppStore.getState().recentWorkspaces[0].pinned).toBe(false));
  cleanup(); render(<ConversationsTab conversationId="" onSetConfirmDialog={vi.fn()} />);
  expect(screen.queryByRole("region", { name: "置顶", exact: true })).toBeNull();
  const ordinary = screen.getByRole("region", { name: "项目", exact: true });
  expect(within(ordinary).getByRole("button", { name: "My named project", exact: true })).toBeTruthy();
  expect(ordinary.querySelector('svg[data-source-icon="book-light-16"], .lucide-book')).toBeTruthy();
  expect(screen.getAllByRole("region", { name: "工作区 My named project" })).toHaveLength(1);
});

it("keeps the modal and entered folders when persistence is rejected", async () => {
  useAppStore.setState({ projectEditTarget: "create" });
  mocks.pick.mockResolvedValue(["C:/A"]);
  mocks.fetch.mockResolvedValueOnce(new Response("Source folder is not trusted", { status: 403 }));
  render(<><ProjectsPage /><ProjectDialogHost /></>);
  const dialog = await screen.findByRole("dialog", { name: "创建项目" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "项目名称" }), { target: { value: "Unfinished project" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
  await within(dialog).findByText("A");
  fireEvent.click(within(dialog).getByRole("button", { name: "创建项目", exact: true }));
  await within(dialog).findByRole("alert");
  expect(within(dialog).getByRole("textbox", { name: "项目名称" })).toHaveProperty("value", "Unfinished project");
  expect(within(dialog).getByText("A")).toBeTruthy();
  expect(useAppStore.getState().recentWorkspaces).toEqual([]);
});

it("selects a real emoji from the Source catalogue and saves it as the project marker", async () => {
  projects = [{ path: "C:/A", name: "Emoji project", project_type: "project", last_opened: 1, source_folders: ["C:/A"], pinned: true, named: true }];
  useAppStore.setState({ recentWorkspaces: [{ path: "C:/A", name: "Emoji project", projectType: "project", lastOpened: 1, sourceFolders: ["C:/A"], named: true }] });
  render(<><ProjectsPage /><ProjectDialogHost /></>);
  fireEvent.click(screen.getByRole("button", { name: "更改 Emoji project 的标记" }));
  const marker = screen.getByRole("dialog", { name: "项目标记" });
  fireEvent.click(within(marker).getByRole("button", { name: "表情符号" }));
  fireEvent.change(within(marker).getByRole("textbox", { name: "搜索标记" }), { target: { value: "grinning face" } });
  fireEvent.click(await within(marker).findByRole("button", { name: "face grin grinning face", exact: true }));
  await waitFor(() => expect(useAppStore.getState().recentWorkspaces[0].appearance).toEqual({ color: "black", marker: { kind: "emoji", emoji: "😀" } }));
  expect(useAppStore.getState().draft).toBe("keep unsaved");
});

it("toggles ascending/descending sort direction on repeated column clicks while preserving search and expanded rows", () => {
  const projectNames = () => Array.from(document.querySelectorAll(".mc-project-name")).map(el => el.textContent);
  useAppStore.setState({
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    recentWorkspaces: [
      { path: "C:/alpha", name: "Alpha", projectType: "project", lastOpened: 10, sourceFolders: ["C:/alpha"], pinned: true, named: true },
      { path: "C:/beta", name: "Beta", projectType: "project", lastOpened: 20, sourceFolders: ["C:/beta"], pinned: true, named: true },
    ],
    conversations: [
      { id: "chat-alpha-1", title: "Alpha task", workspaceRoot: "C:/alpha", projectId: "C:/alpha", updatedAt: "2026-11-25T00:00:00Z" },
    ],
  });

  render(<ProjectsPage />);
  const nameHeader = screen.getByRole("button", { name: "名称", exact: true });
  const updatedHeader = screen.getByRole("button", { name: "已更新", exact: true });

  expect(projectNames()).toEqual(["Beta", "Alpha"]);
  expect(updatedHeader.getAttribute("aria-pressed")).toBe("true");
  expect(updatedHeader.getAttribute("data-sort-direction")).toBe("descending");
  expect(updatedHeader.querySelector(".mc-projects-sort-icon.is-descending")).toBeTruthy();

  // Keep search filter and manual expansion across sort toggles.
  const search = screen.getByRole("textbox", { name: "搜索项目" }) as HTMLInputElement;
  fireEvent.change(search, { target: { value: "c:/" } });
  fireEvent.click(screen.getAllByRole("button", { name: "展开/折叠项目" })[1]);
  expect(screen.getByRole("button", { name: "Alpha task" })).toBeTruthy();

  fireEvent.click(updatedHeader);
  expect(projectNames()).toEqual(["Alpha", "Beta"]);
  expect(updatedHeader.getAttribute("data-sort-direction")).toBe("ascending");
  expect(updatedHeader.querySelector(".mc-projects-sort-icon.is-descending")).toBeNull();
  expect(screen.getByRole("button", { name: "Alpha task" })).toBeTruthy();
  expect(search.value).toBe("c:/");

  fireEvent.click(updatedHeader);
  expect(projectNames()).toEqual(["Beta", "Alpha"]);
  expect(updatedHeader.getAttribute("data-sort-direction")).toBe("descending");

  nameHeader.focus();
  fireEvent.click(nameHeader);
  expect(projectNames()).toEqual(["Alpha", "Beta"]);
  expect(nameHeader.getAttribute("aria-pressed")).toBe("true");
  expect(nameHeader.getAttribute("data-sort-direction")).toBe("ascending");
  expect(nameHeader.querySelector(".mc-projects-sort-icon")).toBeTruthy();
  expect(updatedHeader.querySelector(".mc-projects-sort-icon")).toBeNull();

  fireEvent.click(nameHeader);
  expect(projectNames()).toEqual(["Beta", "Alpha"]);
  expect(nameHeader.getAttribute("data-sort-direction")).toBe("descending");
  expect(nameHeader.querySelector(".mc-projects-sort-icon.is-descending")).toBeTruthy();

  fireEvent.click(nameHeader);
  expect(projectNames()).toEqual(["Alpha", "Beta"]);
  expect(nameHeader.getAttribute("data-sort-direction")).toBe("ascending");
});

it("shows localized empty, no-match, and no-chats states without mislabeling loading or error as empty", () => {
  useAppStore.setState({ isConnected: false, connectionPhase: "connecting", recentWorkspacesStatus: "idle", recentWorkspaces: [] });
  const view = render(<ProjectsPage />);
  expect(screen.getByRole("status").textContent).toBe("正在加载项目…");
  expect(screen.queryByText("暂无项目")).toBeNull();

  act(() => useAppStore.setState({ recentWorkspacesStatus: "error", recentWorkspacesError: "连接项目服务超时" }));
  expect(screen.getByRole("alert").textContent).toContain("连接项目服务超时");
  expect(screen.queryByText("暂无项目")).toBeNull();
  mocks.sendRecent.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(mocks.sendRecent).toHaveBeenCalledWith({ type: "workspace.recent" }, { silent: true });

  act(() => useAppStore.setState({ isConnected: true, connectionPhase: "connected", recentWorkspacesStatus: "loaded", recentWorkspaces: [] }));
  expect(screen.getByRole("status").textContent).toContain("创建项目以整理聊天");
  expect(screen.queryByRole("button", { name: "选择项目" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "搜索项目" })).toBeNull();
  expect(screen.queryByRole("button", { name: "名称" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
  const create = screen.getByRole("dialog", { name: "创建项目" });
  expect(within(create).getByRole("textbox", { name: "项目名称" })).toBeTruthy();
  fireEvent.keyDown(create, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();

  act(() => useAppStore.setState({
    recentWorkspaces: [{ path: "C:/alpha", name: "Alpha", projectType: "project", lastOpened: 10, sourceFolders: ["C:/alpha"], pinned: true, named: true }],
  }));
  const search = screen.getByRole("textbox", { name: "搜索项目" });
  fireEvent.change(search, { target: { value: "UNMATCHED AUDIT STRING" } });
  expect(screen.getByRole("status").textContent).toBe("没有匹配的项目或聊天");

  fireEvent.change(search, { target: { value: "" } });
  const toggle = screen.getByRole("button", { name: "展开/折叠项目" });
  fireEvent.click(toggle);
  const regionId = toggle.getAttribute("aria-controls");
  expect(regionId).toBeTruthy();
  const region = document.getElementById(regionId!);
  expect(region?.textContent).toContain("暂无聊天");

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("暂无聊天")).toBeTruthy();
});

it("matches loaded chat titles in search, auto-expands matching chats only, and excludes archived/side chats", () => {
  useAppStore.setState({
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    recentWorkspaces: [
      { path: "C:/alpha", name: "Alpha", projectType: "project", lastOpened: 10, sourceFolders: ["C:/alpha", "C:/alpha-extra"], pinned: true, named: true },
      { path: "C:/beta", name: "Beta", projectType: "project", lastOpened: 20, sourceFolders: ["C:/beta"], pinned: true, named: true },
    ],
    conversations: [
      { id: "chat-zircon", title: "Zircon investigation", workspaceRoot: "C:/alpha", projectId: "C:/alpha", updatedAt: "2026-11-25T00:00:00Z" },
      { id: "chat-other", title: "Unrelated note", workspaceRoot: "C:/alpha", projectId: "C:/alpha", updatedAt: "2026-11-25T00:00:00Z" },
      { id: "chat-archived", title: "Zircon archived", workspaceRoot: "C:/beta", projectId: "C:/beta", archived: true, updatedAt: "2026-11-25T00:00:00Z" },
      { id: "private", title: "Zircon temporary", workspaceRoot: "C:/beta", ephemeral: true, updatedAt: "today" },
      { id: "chat-side", title: "Zircon side thread", workspaceRoot: "C:/beta", projectId: "C:/beta", attachedToThreadId: "parent-1", updatedAt: "2026-11-25T00:00:00Z" },
    ],
  });

  render(<ProjectsPage />);
  const search = screen.getByRole("textbox", { name: "搜索项目" });

  // Case-insensitive search by chat title retains owning project and auto-expands matching chat only.
  fireEvent.change(search, { target: { value: "zircon" } });
  expect(screen.getByText("Alpha", { selector: ".mc-project-name", exact: true })).toBeTruthy();
  expect(screen.queryByText("Beta", { selector: ".mc-project-name" })).toBeNull();
  expect(screen.getByRole("button", { name: "Zircon investigation" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Unrelated note" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Zircon archived" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Zircon side thread" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Zircon temporary" })).toBeNull();

  // Secondary source folder path still matches project without forcing expansion.
  fireEvent.change(search, { target: { value: "alpha-extra" } });
  expect(screen.getByText("Alpha", { selector: ".mc-project-name", exact: true })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Zircon investigation" })).toBeNull();

  // Clearing search restores full project list and unexpanded manual state.
  fireEvent.change(search, { target: { value: "" } });
  expect(screen.getByText("Alpha", { selector: ".mc-project-name", exact: true })).toBeTruthy();
  expect(screen.getByText("Beta", { selector: ".mc-project-name", exact: true })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Zircon investigation" })).toBeNull();
});

it("identifies the primary folder, lets keyboard/pointer users promote another source to primary, and uses it for new chats", async () => {
  projects = [
    { path: "C:/A", name: "Multi project", project_type: "project", last_opened: 10, source_folders: ["C:/A"], pinned: true, named: true },
  ];
  useAppStore.setState({
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    recentWorkspaces: [{ path: "C:/A", name: "Multi project", projectType: "project", lastOpened: 10, sourceFolders: ["C:/A"], pinned: true, named: true }],
    conversations: [{ id: "legacy-chat", title: "Existing Alpha chat", workspaceRoot: "C:/A", projectId: "C:/A", updatedAt: "2026-11-25T00:00:00Z" }],
  });

  render(<><ProjectsPage /><ProjectDialogHost /></>);

  // Single-source project hides multi-source primary controls.
  fireEvent.click(screen.getByRole("button", { name: "项目操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑项目" }));
  let dialog = await screen.findByRole("dialog", { name: "编辑项目" });
  expect(within(dialog).queryByText("主要")).toBeNull();
  expect(within(dialog).queryByRole("button", { name: /设为主要/ })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

  // Switch to two source folders and verify cancel preserves persisted order.
  projects[0].source_folders = ["C:/A", "C:/B"];
  act(() => {
    useAppStore.setState({
      recentWorkspaces: [{ path: "C:/A", name: "Multi project", projectType: "project", lastOpened: 10, sourceFolders: ["C:/A", "C:/B"], pinned: true, named: true }],
    });
  });

  fireEvent.click(screen.getByRole("button", { name: "项目操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑项目" }));
  dialog = await screen.findByRole("dialog", { name: "编辑项目" });
  expect(within(dialog).getByText("主要")).toBeTruthy();
  fireEvent.pointerEnter(within(dialog).getByText("主要"), { pointerType: "mouse" });
  expect(await screen.findByText(/AGENTS\.md、config\.toml 和技能文件/)).toBeTruthy();

  const makeBPrimary = within(dialog).getByRole("button", { name: "将 B 设为主要" });
  makeBPrimary.focus();
  expect(document.activeElement).toBe(makeBPrimary);
  fireEvent.click(makeBPrimary);
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(useAppStore.getState().recentWorkspaces[0].sourceFolders).toEqual(["C:/A", "C:/B"]);

  // Reopen, promote C:/B to primary, and save.
  fireEvent.click(screen.getByRole("button", { name: "项目操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "编辑项目" }));
  dialog = await screen.findByRole("dialog", { name: "编辑项目" });
  fireEvent.click(within(dialog).getByRole("button", { name: "将 B 设为主要" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "保存", exact: true }));

  await waitFor(() => expect(screen.queryByRole("dialog", { name: "编辑项目" })).toBeNull());
  expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({
    path: "C:/A",
    name: "Multi project",
    source_folders: ["C:/B", "C:/A"],
    appearance: null,
  });
  expect(mocks.confirmSources).not.toHaveBeenCalled();
  expect(useAppStore.getState().recentWorkspaces[0].sourceFolders).toEqual(["C:/B", "C:/A"]);

  // Existing chats stay grouped under the project, and a new chat binds C:/B as cwd.
  fireEvent.click(screen.getByRole("button", { name: "展开/折叠项目" }));
  expect(screen.getByRole("button", { name: "Existing Alpha chat" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "在项目中开始新聊天" }));
  expect(useAppStore.getState().workingDirectory).toBe("C:/B");
});

it.each([
  {
    locale: "zh-CN" as const,
    createBtn: "创建",
    createTitle: "创建项目",
    editTitle: "编辑项目",
    nameLabel: "项目名称",
    addFolderLabel: "添加文件夹",
    addLabel: "添加",
    actionsLabel: "项目操作",
    editMenuLabel: "编辑项目",
    markerBtnPrefix: "更改 ",
    markerDialogLabel: "项目标记",
    markerSearchLabel: "搜索标记",
    submitEditLabel: "保存",
    cancelLabel: "取消",
  },
  {
    locale: "en-US" as const,
    createBtn: "Create",
    createTitle: "Create project",
    editTitle: "Project settings",
    nameLabel: "Project name",
    addFolderLabel: "Add folder",
    addLabel: "Add",
    actionsLabel: "Project actions",
    editMenuLabel: "Project settings",
    markerBtnPrefix: "Change marker for ",
    markerDialogLabel: "Project marker",
    markerSearchLabel: "Search symbols",
    submitEditLabel: "Save",
    cancelLabel: "Cancel",
  },
])("keeps ProjectDialog drafts intact on IME composing Escape in $locale create/edit modes, closes nested popovers first, and preserves draft on save failure", async ({
  locale,
  createBtn,
  createTitle,
  editTitle,
  nameLabel,
  addFolderLabel,
  addLabel,
  actionsLabel,
  editMenuLabel,
  markerBtnPrefix,
  markerDialogLabel,
  markerSearchLabel,
  submitEditLabel,
  cancelLabel,
}) => {
  projects = [
    { path: "C:/Base", name: "Base project", project_type: "project", last_opened: 10, source_folders: ["C:/Base"], pinned: true, named: true },
  ];
  useAppStore.setState({
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    recentWorkspaces: [{ path: "C:/Base", name: "Base project", projectType: "project", lastOpened: 10, sourceFolders: ["C:/Base"], pinned: true, named: true }],
  });
  mocks.pick.mockResolvedValue(["C:/Added"]);

  render(<LanguageProvider locale={locale}><ProjectsPage /><ProjectDialogHost /></LanguageProvider>);

  // 1. Create mode: composing Escape must not close or drop name/folders.
  const triggerCreate = screen.getByRole("button", { name: createBtn });
  triggerCreate.focus();
  fireEvent.click(triggerCreate);

  const createDialog = screen.getByRole("dialog", { name: createTitle });
  const createNameInput = within(createDialog).getByRole("textbox", { name: nameLabel }) as HTMLInputElement;
  fireEvent.change(createNameInput, { target: { value: "项目草稿中" } });
  fireEvent.click(within(createDialog).getByRole("button", { name: addLabel }));
  await within(createDialog).findByText("Added");

  createNameInput.focus();
  for (const imeKey of [{ key: "Escape", isComposing: true }, { key: "Escape", keyCode: 229 }]) {
    fireEvent.keyDown(createNameInput, imeKey);
    expect(screen.getByRole("dialog", { name: createTitle })).toBe(createDialog);
    expect(createNameInput.value).toBe("项目草稿中");
    expect(within(createDialog).getByText("Added")).toBeTruthy();
    expect(document.activeElement).toBe(createNameInput);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("keep unsaved");
  }

  // A selected folder locks the device, and the marker picker owns Escape.
  expect(within(createDialog).queryByTestId("project-folder-more-options")).toBeNull();
  const markerBtn = within(createDialog).getByRole("button", { name: new RegExp(`^${markerBtnPrefix}`) });
  fireEvent.click(markerBtn);
  const markerDialog = screen.getByRole("dialog", { name: markerDialogLabel });
  const markerSearch = within(markerDialog).getByRole("textbox", { name: markerSearchLabel });
  fireEvent.keyDown(markerSearch, { key: "Escape", keyCode: 229 });
  expect(screen.getByRole("dialog", { name: markerDialogLabel })).toBe(markerDialog);
  fireEvent.keyDown(markerSearch, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: markerDialogLabel })).toBeNull();
  expect(screen.getByRole("dialog", { name: createTitle })).toBe(createDialog);
  expect(createNameInput.value).toBe("项目草稿中");

  // Plain Escape now closes create dialog and restores trigger focus without saving.
  createNameInput.focus();
  fireEvent.keyDown(createNameInput, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: createTitle })).toBeNull();
  expect(document.activeElement).toBe(triggerCreate);
  expect(mocks.fetch).not.toHaveBeenCalled();

  // Host store target flow (used from sidebar): composing Escape keeps projectEditTarget="create".
  act(() => useAppStore.setState({ projectEditTarget: "create" }));
  const hostDialog = screen.getByRole("dialog", { name: createTitle });
  const hostNameInput = within(hostDialog).getByRole("textbox", { name: nameLabel }) as HTMLInputElement;
  fireEvent.change(hostNameInput, { target: { value: "侧栏草稿" } });
  fireEvent.keyDown(hostNameInput, { key: "Escape", keyCode: 229 });
  expect(useAppStore.getState().projectEditTarget).toBe("create");
  expect(hostNameInput.value).toBe("侧栏草稿");
  fireEvent.keyDown(hostNameInput, { key: "Escape" });
  expect(useAppStore.getState().projectEditTarget).toBeNull();

  // 2. Edit mode: composing Escape preserves edited name & added folder; failure retains draft; explicit save submits.
  fireEvent.click(screen.getByRole("button", { name: actionsLabel }));
  fireEvent.click(screen.getByRole("menuitem", { name: editMenuLabel }));
  const editDialog = await screen.findByRole("dialog", { name: editTitle });
  const editNameInput = within(editDialog).getByRole("textbox", { name: nameLabel }) as HTMLInputElement;
  fireEvent.change(editNameInput, { target: { value: "编辑中项目" } });
  fireEvent.click(within(editDialog).getByRole("button", { name: addFolderLabel }));
  await within(editDialog).findByText("Added");

  editNameInput.focus();
  for (const imeKey of [{ key: "Escape", isComposing: true }, { key: "Escape", keyCode: 229 }]) {
    fireEvent.keyDown(editNameInput, imeKey);
    expect(screen.getByRole("dialog", { name: editTitle })).toBe(editDialog);
    expect(editNameInput.value).toBe("编辑中项目");
    expect(within(editDialog).getByText("Added")).toBeTruthy();
    expect(mocks.fetch).not.toHaveBeenCalled();
  }

  mocks.fetch.mockRejectedValueOnce(new Error("Save failed offline"));
  fireEvent.click(within(editDialog).getByRole("button", { name: submitEditLabel, exact: true }));
  expect(await within(editDialog).findByRole("alert")).toHaveProperty("textContent", "Save failed offline");
  expect(editNameInput.value).toBe("编辑中项目");
  expect(within(editDialog).getByText("Added")).toBeTruthy();

  fireEvent.click(within(editDialog).getByRole("button", { name: submitEditLabel, exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: editTitle })).toBeNull());
  expect(mocks.confirmSources).toHaveBeenLastCalledWith(["C:/Added"]);
  expect(JSON.parse(mocks.fetch.mock.calls[1][1].body)).toEqual({
    path: "C:/Base",
    name: "编辑中项目",
    source_folders: ["C:/Base", "C:/Added"],
    appearance: null,
  });
  expect(useAppStore.getState().draft).toBe("keep unsaved");
  void cancelLabel;
});

it("FE-WORKTREE-KNOWN-CHAT-SWITCH-BYPASSES-SERVER: clicking a recent chat on ProjectsPage sends conversation.switch via requestConversationSwitch without bypassing server authority", () => {
  projects = [{ path: "C:/RepoA", name: "Repo A", project_type: "project", last_opened: 10, source_folders: ["C:/RepoA"], pinned: true, named: true }];
  useAppStore.setState({
    projectsOpen: true,
    conversationId: "conv-current",
    pendingConversationSwitchId: null,
    isConnected: true,
    conversations: [
      { id: "conv-current", title: "Current chat", updatedAt: "", workspaceRoot: "C:/RepoA", executionCwd: "C:/RepoA" },
      { id: "conv-recent", title: "Recent project chat", updatedAt: "2026-11-28T10:00:00Z", workspaceRoot: "C:/RepoA", executionCwd: "C:/RepoA" },
    ],
    recentWorkspaces: [
      { path: "C:/RepoA", name: "Repo A", projectType: "project", lastOpened: 10, sourceFolders: ["C:/RepoA"], pinned: true, named: true },
    ],
  });
  mocks.sendRecent.mockReturnValue(true);
  render(<ProjectsPage />);
  fireEvent.click(screen.getByRole("button", { name: "展开/折叠项目" }));
  fireEvent.click(screen.getByRole("button", { name: "Recent project chat" }));
  expect(mocks.sendRecent).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.switch",
    conversation_id: "conv-recent",
  }));
  expect(useAppStore.getState().conversationId).toBe("conv-current");
  expect(useAppStore.getState().pendingConversationSwitchId).toBe("conv-recent");
});

it("FE-PROJECTS-PAGE-SHRINKS-NAMES-TO-ZERO: stretches ProjectsPage to fill horizontal workbench-stage, protects project names in narrow containers, and opens projects & recent chats inside the stage host", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(__dirname, "./ProjectsPage.css"), "utf8");
  expect(css).toMatch(/\.mc-projects-page\s*\{[^}]*flex:\s*1\s+1\s+0%/);
  expect(css).toMatch(/\.mc-projects-page\s*\{[^}]*width:\s*100%/);
  expect(css).toMatch(/\.mc-projects-page\s*\{[^}]*min-width:\s*0/);
  expect(css).toMatch(/\.mc-projects-page\s*\{[^}]*container-type:\s*inline-size/);
  expect(css).toMatch(/\.mc-project-name\s*\{[^}]*flex:\s*1\s+1\s+0%/);
  expect(css).toMatch(/\.mc-project-name\s*\{[^}]*min-width:\s*0/);
  expect(css).toMatch(/\.mc-project-icon\s*\{[^}]*flex:\s*none/);
  expect(css).toMatch(/@container\s*\(max-width:\s*620px\)/);
  expect(css).toMatch(/@media\s*\(max-width:\s*760px\)/);

  useAppStore.setState({
    projectsOpen: true,
    conversationId: "conv-active",
    pendingConversationSwitchId: null,
    isConnected: true,
    draft: "keep unsaved",
    conversations: [
      { id: "conv-active", title: "Active chat", updatedAt: "", workspaceRoot: "/work/main", executionCwd: "/work/main" },
      { id: "conv-target-chat", title: "Target recent chat", updatedAt: "2026-11-28T11:00:00Z", workspaceRoot: "/work/target", executionCwd: "/work/target" },
    ],
    recentWorkspaces: [
      { path: "/work/main", name: "main", projectType: "project", lastOpened: 20, sourceFolders: ["/work/main"], pinned: true, named: true },
      { path: "/work/target", name: "target", projectType: "project", lastOpened: 10, sourceFolders: ["/work/target"], pinned: false, named: true },
    ],
  });
  mocks.activate.mockResolvedValue("/work/target");
  mocks.sendRecent.mockReturnValue(true);

  render(
    <div className="workbench-stage" style={{ position: "relative", flex: 1, minWidth: 0, minHeight: 0, display: "flex", overflow: "hidden" }}>
      <ProjectsPage />
    </div>,
  );

  const mainName = screen.getByText("main", { selector: ".mc-project-name", exact: true });
  const targetName = screen.getByText("target", { selector: ".mc-project-name", exact: true });
  expect(mainName.classList.contains("mc-project-name")).toBe(true);
  expect(targetName.classList.contains("mc-project-name")).toBe(true);

  const targetRow = targetName.closest(".mc-project-row") as HTMLElement;
  fireEvent.click(within(targetRow).getByRole("button", { name: "展开/折叠项目" }));
  fireEvent.click(within(targetRow).getByRole("button", { name: "Target recent chat" }));
  expect(mocks.sendRecent).toHaveBeenCalledWith(expect.objectContaining({
    type: "conversation.switch",
    conversation_id: "conv-target-chat",
  }));
  expect(useAppStore.getState().conversationId).toBe("conv-active");
  expect(useAppStore.getState().pendingConversationSwitchId).toBe("conv-target-chat");
  expect(useAppStore.getState().draft).toBe("keep unsaved");
  expect(useAppStore.getState().projectsOpen).toBe(false);

  act(() => useAppStore.setState({ projectsOpen: true }));
  const targetHeading = targetName.closest(".mc-project-heading") as HTMLElement;
  // Codex 285293 tM: clicking the project name toggles row expansion instead of opening the workspace.
  expect(targetHeading.getAttribute("data-expanded")).toBe("true");
  fireEvent.click(targetName);
  expect(targetHeading.getAttribute("data-expanded")).toBeNull();
  fireEvent.click(targetName);
  expect(targetHeading.getAttribute("data-expanded")).toBe("true");
  expect(mocks.activate).not.toHaveBeenCalled();
  // Double-clicking the row starts a new chat in that project and closes the page.
  fireEvent.doubleClick(targetName);
  await waitFor(() => expect(useAppStore.getState().projectsOpen).toBe(false));
  expect(useAppStore.getState().workingDirectory).toBe("/work/target");
  expect(useAppStore.getState().draft).toBe("");
});

it("FE-PROJECTS-CREATE-BUTTON-MISSING-COLD-CSS: loads shared .settings-action-button CSS cleanly on cold start without SettingsCenter", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const mainSource = readFileSync(resolve(__dirname, "../main.tsx"), "utf8");
  const pageSource = readFileSync(resolve(__dirname, "./ProjectsPage.tsx"), "utf8");
  const sharedCss = readFileSync(resolve(__dirname, "../styles/shared-controls.css"), "utf8");
  const settingsCss = readFileSync(resolve(__dirname, "../overlays/SettingsCenter.css"), "utf8");

  expect(mainSource).toContain('import "./styles/shared-controls.css"');
  expect(pageSource).toContain('import "../styles/shared-controls.css"');
  expect(sharedCss).toMatch(/\.settings-action-button\s*\{[^}]*display:\s*inline-flex;[^}]*height:\s*28px;[^}]*gap:\s*4px;[^}]*white-space:\s*nowrap;/s);
  expect(sharedCss).toMatch(/\.settings-action-button\s*>\s*svg\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;/s);
  expect(settingsCss).not.toMatch(/^\.settings-action-button\s*\{/m);

  render(<ProjectsPage />);
  const createBtn = screen.getByRole("button", { name: "创建" });
  expect(createBtn.className).toContain("settings-action-button");
});

it("FE-PROJECTS-HEADER-SCROLLS-AWAY: keeps title, search, create action, and column headers inside a sticky header above scrolling rows without losing scroll or draft state", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(__dirname, "./ProjectsPage.css"), "utf8");
  expect(css).toMatch(/\.mc-projects-header\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*2;[^}]*background:\s*var\(--surface-base\);/s);
  expect(css).toMatch(/\.mc-projects-toolbar\s*\{[^}]*flex-wrap:\s*wrap;/s);
  expect(css).toMatch(/@container\s*\(max-width:\s*620px\)[\s\S]*?\.mc-projects-header\s*\{\s*padding-top:\s*24px;\s*\}/);

  const manyWorkspaces = Array.from({ length: 35 }, (_, idx) => ({
    path: `/work/proj-${String(idx + 1).padStart(2, "0")}`,
    name: idx === 28 ? "target-sticky-project" : `Project ${String(idx + 1).padStart(2, "0")}`,
    projectType: "project" as const,
    lastOpened: 100 - idx,
    sourceFolders: [`/work/proj-${String(idx + 1).padStart(2, "0")}`],
    pinned: idx === 0,
    named: true,
  }));

  useAppStore.setState({
    projectsOpen: true,
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    draft: "keep sticky draft",
    recentWorkspaces: manyWorkspaces,
    conversations: [
      { id: "conv-sticky-1", title: "Sticky project chat", updatedAt: "2026-11-28T12:00:00Z", workspaceRoot: "/work/proj-29", executionCwd: "/work/proj-29" },
    ],
  });

  render(<ProjectsPage />);
  const page = document.querySelector("main.mc-projects-page") as HTMLElement;
  const stickyHeader = page.querySelector("header.mc-projects-header[data-sticky='true']") as HTMLElement;
  const listEl = page.querySelector(".mc-projects-list") as HTMLElement;
  expect(stickyHeader).toBeTruthy();
  expect(listEl).toBeTruthy();
  expect(stickyHeader.nextElementSibling).toBe(listEl);

  const heading = within(stickyHeader).getByRole("heading", { name: "项目" });
  const searchInput = within(stickyHeader).getByRole("textbox", { name: "搜索项目" }) as HTMLInputElement;
  const createBtn = within(stickyHeader).getByRole("button", { name: "创建" });
  const sortNameBtn = within(stickyHeader).getByRole("button", { name: "名称" });
  expect(heading.id).toBe("projects-title");
  expect(createBtn.className).toContain("settings-action-button");

  // Simulate scrolling the long list without resetting user scrollTop.
  page.scrollTop = 900;
  fireEvent.scroll(page);
  expect(page.scrollTop).toBe(900);

  // Header controls remain directly inside the sticky header and filter/sort/expand cleanly.
  fireEvent.change(searchInput, { target: { value: "target-sticky-project" } });
  expect(document.querySelectorAll(".mc-project-row")).toHaveLength(1);
  const targetRow = screen.getByText("target-sticky-project", { selector: ".mc-project-name", exact: true }).closest(".mc-project-row") as HTMLElement;
  fireEvent.click(within(targetRow).getByRole("button", { name: "展开/折叠项目" }));
  expect(within(targetRow).getByRole("button", { name: "Sticky project chat" })).toBeTruthy();

  fireEvent.change(searchInput, { target: { value: "" } });
  expect(document.querySelectorAll(".mc-project-row")).toHaveLength(35);
  fireEvent.click(sortNameBtn);
  expect(sortNameBtn.getAttribute("aria-pressed")).toBe("true");
  expect(useAppStore.getState().draft).toBe("keep sticky draft");
});

it("uses the device menu to open a connected host and allows blank local projects without a second creation mode", async () => {
  const prevRuntime = window.__MINICODE_RUNTIME__;
  const openConn = vi.fn().mockResolvedValue(undefined);
  window.__MINICODE_RUNTIME__ = {
    desktop: {
      platformInfo: { isDesktop: true },
      connections: {
        list: vi.fn().mockResolvedValue([
          { id: "ssh:prod", displayName: "Prod SSH", kind: "ssh", target: "dev@prod", status: "connected" },
        ]),
        connect: vi.fn().mockResolvedValue(undefined),
        open: openConn,
        onChanged: vi.fn(() => () => {}),
      },
    } as never,
  };
  try {
    mocks.fetch.mockImplementationOnce(async (_url, init) => {
      const body = JSON.parse(String(init.body));
      expect(body).toEqual({ name: "Blank Starter", source_folders: [], appearance: null });
      return new Response(
        JSON.stringify({
          projects: [{ path: "/managed/projects/uuid/workspace", name: "Blank Starter", project_type: "project", last_opened: 2, source_folders: [], pinned: true, named: true }],
          project: { path: "/managed/projects/uuid/workspace", name: "Blank Starter", project_type: "project", last_opened: 2, source_folders: [], pinned: true, named: true },
        }),
        { status: 200 },
      );
    });
    render(<><ProjectsPage /><ProjectDialogHost /></>);
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    const dialog = screen.getByRole("dialog", { name: "创建项目" });

    fireEvent.click(within(dialog).getByRole("button", { name: /在.*此电脑.*上添加文件夹/ }));
    expect(screen.getByRole("menuitemradio", { name: "此电脑" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitem", { name: "添加远程主机" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Prod SSH" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建项目" })).toBeNull());
    expect(openConn).toHaveBeenCalledWith("ssh:prod");
    expect(mocks.fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    const local = screen.getByRole("dialog", { name: "创建项目" });
    expect(within(local).queryByRole("tablist")).toBeNull();
    expect(within(local).queryByText(/初始化 Git 仓库/)).toBeNull();
    fireEvent.change(within(local).getByRole("textbox", { name: "项目名称" }), { target: { value: "Blank Starter" } });
    fireEvent.click(within(local).getByRole("button", { name: "创建项目", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建项目" })).toBeNull());
    expect(useAppStore.getState().recentWorkspaces).toMatchObject([{ name: "Blank Starter" }]);
    expect(useAppStore.getState().workingDirectory).toBe("/managed/projects/uuid/workspace");
    expect(mocks.confirmSources).not.toHaveBeenCalled();
  } finally {
    window.__MINICODE_RUNTIME__ = prevRuntime;
  }
});

it("AUDIT261204-W7CSS-08: ProjectMarker color swatches follow resolvedTheme dark/light palette", async () => {
  const { ProjectMarker } = await import("../components/ProjectMarker");
  const { PROJECT_COLORS } = await import("../lib/project-appearance");

  act(() => useAppStore.setState({ resolvedTheme: "dark" }));
  const { unmount } = render(<ProjectMarker name="Demo" appearance={null} onChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "更改 Demo 的标记" }));
  const darkBlue = screen.getByRole("button", { name: "blue" });
  expect((darkBlue as HTMLElement).style.background).not.toBe("");
  const probeDark = document.createElement("div");
  probeDark.style.background = PROJECT_COLORS.blue[1];
  expect((darkBlue as HTMLElement).style.background).toBe(probeDark.style.background);
  unmount();

  act(() => useAppStore.setState({ resolvedTheme: "light" }));
  render(<ProjectMarker name="Demo" appearance={null} onChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "更改 Demo 的标记" }));
  const lightBlue = screen.getByRole("button", { name: "blue" });
  const probeLight = document.createElement("div");
  probeLight.style.background = PROJECT_COLORS.blue[0];
  expect((lightBlue as HTMLElement).style.background).toBe(probeLight.style.background);
  expect(probeLight.style.background).not.toBe(probeDark.style.background);
});

it("FE8-09: resets pageNavigation.activeRoot to home on closing ProjectsPage without polluting projects root history", async () => {
  const { visitNavigationRoot } = await import("../lib/page-navigation");
  useAppStore.setState({
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    recentWorkspaces: [
      { path: "C:/alpha", name: "Alpha", projectType: "project", lastOpened: 10, sourceFolders: ["C:/alpha"], pinned: true, named: true },
    ],
    conversations: [
      { id: "chat-alpha-nav", title: "Alpha nav chat", workspaceRoot: "C:/alpha", projectId: "C:/alpha", updatedAt: "2026-11-25T00:00:00Z" },
    ],
    pageNavigation: { activeRoot: "home", roots: {}, pending: null },
  });

  act(() => visitNavigationRoot("projects"));
  expect(useAppStore.getState().projectsOpen).toBe(true);
  expect(useAppStore.getState().pageNavigation.activeRoot).toBe("projects");

  render(<ProjectsPage />);
  fireEvent.click(screen.getByRole("button", { name: "展开/折叠项目" }));
  fireEvent.click(screen.getByRole("button", { name: "Alpha nav chat" }));

  const afterClick = useAppStore.getState();
  expect(afterClick.projectsOpen).toBe(false);
  expect(afterClick.pageNavigation.activeRoot).toBe("home");
  expect(afterClick.pageNavigation.roots.projects).toEqual({ entries: [{ kind: "projects" }], index: 0 });

  // Re-visiting projects root still opens ProjectsPage instead of jumping back to a polluted chat entry.
  act(() => {
    useAppStore.setState({ pendingConversationSwitchId: null });
    visitNavigationRoot("projects");
  });
  expect(useAppStore.getState().projectsOpen).toBe(true);
  expect(useAppStore.getState().pageNavigation.activeRoot).toBe("projects");
});

it("toggles a project row from the row/name click, ignores inner buttons, and starts a new chat on double-click", () => {
  useAppStore.setState({
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    recentWorkspaces: [
      { path: "C:/alpha", name: "Alpha", projectType: "project", lastOpened: 10, sourceFolders: ["C:/alpha"], pinned: true, named: true },
    ],
    conversations: [],
  });
  render(<ProjectsPage />);
  const name = screen.getByText("Alpha", { selector: ".mc-project-name", exact: true });
  const heading = name.closest(".mc-project-heading") as HTMLElement;
  expect(heading.getAttribute("data-expanded")).toBeNull();

  // Row click (non-interactive target) toggles expansion; inner action buttons do not.
  fireEvent.click(name, { detail: 1 });
  expect(heading.getAttribute("data-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "取消置顶项目" }), { detail: 1 });
  expect(heading.getAttribute("data-expanded")).toBe("true");
  fireEvent.click(name, { detail: 1 });
  expect(heading.getAttribute("data-expanded")).toBeNull();

  // Clicking the name no longer navigates away from the Projects page.
  expect(mocks.activate).not.toHaveBeenCalled();
  expect(useAppStore.getState().projectsOpen).toBe(true);

  // Double-clicking the row starts a new chat in the project.
  fireEvent.doubleClick(name, { detail: 2 });
  expect(useAppStore.getState().projectsOpen).toBe(false);
  expect(useAppStore.getState().workingDirectory).toBe("C:/alpha");
});

it("search-forced expansion hides the row chevron and ignores row clicks, matching Codex tD", () => {
  useAppStore.setState({
    isConnected: true,
    recentWorkspacesStatus: "loaded",
    recentWorkspaces: [
      { path: "C:/alpha", name: "Alpha", projectType: "project", lastOpened: 10, sourceFolders: ["C:/alpha"], pinned: true, named: true },
    ],
    conversations: [
      { id: "chat-zircon", title: "Zircon investigation", workspaceRoot: "C:/alpha", projectId: "C:/alpha", updatedAt: "2026-11-25T00:00:00Z" },
    ],
  });
  render(<ProjectsPage />);
  const search = screen.getByRole("textbox", { name: "搜索项目" });
  fireEvent.change(search, { target: { value: "zircon" } });
  expect(screen.getByRole("button", { name: "Zircon investigation" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "展开/折叠项目" })).toBeNull();
  const name = screen.getByText("Alpha", { selector: ".mc-project-name", exact: true });
  fireEvent.click(name, { detail: 1 });
  expect(screen.getByRole("button", { name: "Zircon investigation" })).toBeTruthy();
});
