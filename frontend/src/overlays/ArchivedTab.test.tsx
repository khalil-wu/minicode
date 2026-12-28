/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { ArchivedTab } from "./ArchivedTab";

const { readArchive, readSearch, command, confirm, deleteCommand, sent, toast } = vi.hoisted(() => ({
  readArchive: vi.fn(), readSearch: vi.fn(), command: vi.fn(), confirm: vi.fn(), deleteCommand: vi.fn(), sent: vi.fn(), toast: vi.fn(),
}));
vi.mock("../protocol/api", () => ({ apiBase: () => "http://archive.test", authHeaders: () => ({}), errorMessageFromResponseText: (text: string) => text,
  fetchWithTimeout: (url: URL, init: RequestInit) => url.pathname === "/api/conversations/search" ? readSearch(url, init) : readArchive(url, init) }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "read-session" }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommandAwaitResult: command, sendClientCommand: sent,
  sendConversationDeleteCommand: deleteCommand, commandResultSucceeded: (result: { level: string }) => result.level !== "error" }));
vi.mock("./DialogService", () => ({ showConfirm: confirm }));
vi.mock("./ToastContainer", () => ({ pushToast: toast }));

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({ conversationId: "active", pendingConversationSwitchId: null, activeConversationDraftId: null,
    conversationDirectory: null,
    appMode: "cowork", settingsOpen: true, draft: "unsent current owner text", workingDirectory: "C:/active",
    recentWorkspaces: [], runtimeCapabilities: null, isConnected: true, conversations: [
      { id: "archive-A", title: "检查项目", archived: true, workspaceRoot: "C:/alpha", createdAt: "2026-09-01T08:00:00Z", updatedAt: "2026-10-01T08:00:00Z" },
      { id: "archive-B", title: "检查项目", archived: true, workspaceRoot: "C:/beta", createdAt: "2026-09-04T08:00:00Z", updatedAt: "2026-10-04T08:00:00Z" },
    ] });
  readSearch.mockResolvedValue({ ok: true, json: async () => ({ data: [], next_cursor: null }) });
  command.mockResolvedValue({ level: "success" });
  confirm.mockResolvedValue(false);
  deleteCommand.mockResolvedValue(true);
  sent.mockReturnValue(true);
});

afterEach(cleanup);

it("shows just the empty row after the archive directory reports no chats", async () => {
  useAppStore.setState({
    conversations: [],
    conversationDirectory: { nextCursor: null, projectCursors: {} },
    conversationInventoryInstanceId: "empty-store", conversationInventoryRevision: 1,
  });
  readArchive.mockResolvedValueOnce({ ok: true, json: async () => ({
    data: [], next_cursor: null, backwards_cursor: null, inventory_instance_id: "empty-store", inventory_revision: 1,
  }) });
  const { container } = render(<ArchivedTab />);
  const empty = await screen.findByText("暂无已归档的聊天");
  expect(JSON.parse(readArchive.mock.calls[0][1].body)).toMatchObject({ archived: true, conversation_type: "main" });
  expect(empty.parentElement?.classList.contains("settings-card")).toBe(true);
  expect(empty.textContent).toBe("暂无已归档的聊天");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "按项目筛选已归档的聊天" })).toBeNull();
  expect(container.querySelector("svg")).toBeNull();
  expect(readSearch).not.toHaveBeenCalled();
});

it("returns focus to the archive search when clearing and opens the project filter with ArrowDown", () => {
  render(<ArchivedTab />);
  const input = screen.getByLabelText("搜索已归档的聊天");
  expect(input.id).toBe("archived-tasks-search");
  expect(input.getAttribute("autocomplete")).toBe("off");
  expect(screen.queryByRole("button", { name: "清除搜索" })).toBeNull();
  fireEvent.change(input, { target: { value: "alpha" } });
  expect(screen.getAllByText("检查项目")).toHaveLength(1);
  const clear = screen.getByRole("button", { name: "清除搜索" });
  clear.focus();
  fireEvent.click(clear);
  expect(input).toHaveProperty("value", "");
  expect(document.activeElement).toBe(input);
  expect(screen.getAllByText("检查项目")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "清除搜索" })).toBeNull();
  const project = screen.getByRole("button", { name: "按项目筛选已归档的聊天" });
  expect(fireEvent.keyDown(project, { key: "ArrowDown" })).toBe(false);
  expect(project.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
  expect(project.textContent).toBe("beta");
  expect(screen.getAllByText("检查项目")).toHaveLength(1);
  expect(command).not.toHaveBeenCalled();
  expect(deleteCommand).not.toHaveBeenCalled();
});

it("loads all archived pages before confirming bulk deletion, including threads absent from the initial inventory", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ conversationDirectory: { nextCursor: null, projectCursors: {} },
    conversationInventoryInstanceId: "archive-store", conversationInventoryRevision: 1 });
  readArchive.mockImplementation(async (_url: URL, init: RequestInit) => {
    const query = JSON.parse(String(init.body));
    return { ok: true, json: async () => ({ data: query.cursor ? [
      { id: "private", title: "Never archived", archived: true, ephemeral: true, revision: 1 },
      { id: "archive-unloaded", title: "Previously unloaded", archived: true, updated_at: "2026-11-07T08:00:00Z", revision: 1 },
    ] : [{ id: "archive-A", title: "First archive", archived: true, updated_at: "2026-11-07T08:00:00Z", revision: 1 }],
    next_cursor: query.cursor ? null : "archive-next", backwards_cursor: null,
    inventory_instance_id: "archive-store", inventory_revision: 1 }) };
  });
  confirm.mockResolvedValue(true);
  render(<ArchivedTab />);
  await screen.findByText("First archive");
  fireEvent.click(screen.getByRole("button", { name: "全部删除" }));
  await waitFor(() => expect(deleteCommand).toHaveBeenCalledTimes(2));
  expect(deleteCommand.mock.calls.map(([command]) => command.conversation_id)).toEqual(["archive-A", "archive-unloaded"]);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().draft).toBe("unsent current owner text");
  await waitFor(() => expect(screen.getByRole("button", { name: "全部删除" }).hasAttribute("disabled")).toBe(false));
  vi.unstubAllGlobals();
});

it.each(["filter", "project", "project-actions"])("closes the %s portal when its page becomes inactive and keeps the chosen search and filters", kind => {
  const view = render(<ArchivedTab />);
  fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "alpha" } });
  fireEvent.click(screen.getByRole("button", { name: "筛选已归档聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "本地" }));
  fireEvent.click(screen.getByRole("button", { name: "筛选已归档聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "创建时间" }));
  if (kind !== "project-actions") {
    fireEvent.click(screen.getByRole("button", { name: "按项目筛选已归档的聊天" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "alpha" }));
  }
  const trigger = kind === "filter"
    ? screen.getByRole("button", { name: "筛选已归档聊天" })
    : kind === "project"
      ? screen.getByRole("button", { name: "按项目筛选已归档的聊天" })
      : within(screen.getByRole("region", { name: "alpha" })).getByRole("button", { name: "项目操作" });
  fireEvent.click(trigger);
  expect(screen.getByRole("menu")).toBeTruthy();
  view.rerender(<ArchivedTab active={false} />);
  expect(screen.queryByRole("menu")).toBeNull();
  view.rerender(<ArchivedTab active />);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.getByLabelText("搜索已归档的聊天")).toHaveProperty("value", "alpha");
  expect(screen.getByRole("button", { name: "筛选已归档聊天" }).textContent).toBe("本地");
  if (kind !== "project-actions") expect(screen.getByRole("button", { name: "按项目筛选已归档的聊天" }).textContent).toBe("alpha");
  fireEvent.click(screen.getByRole("button", { name: "筛选已归档聊天" }));
  expect(screen.getByRole("menuitemradio", { name: "创建时间" }).getAttribute("aria-checked")).toBe("true");
  expect(useAppStore.getState().draft).toBe("unsent current owner text");
  expect(deleteCommand).not.toHaveBeenCalled();
});

it("finds archived body-only matches and opens read-only preview without mutating the active conversation", async () => {
  const { closeArchivedConversationPreview, useArchivedPreviewStore } = await import("../chat/archived-preview-store");
  readSearch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{
    conversation: { id: "archive-A", title: "检查项目", archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-01" },
    message_id: "old-body", snippet: "buried body-only phrase",
  }], next_cursor: null }) });
  readArchive.mockResolvedValueOnce({ ok: true, json: async () => ({
    conversation_id: "archive-A",
    revision: 1,
    transcript: [{ id: "old-body", role: "user", content: "buried body-only phrase", timestamp: 1 }],
    transcript_page: { before_message_id: "", has_more: false },
  }) });
  const drafts = useAppStore.getState().conversationDrafts;
  try {
    render(<ArchivedTab />);
    fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "body-only phrase" } });
    const match = await screen.findByText("检查项目");
    expect(readSearch.mock.calls[0][0].searchParams.get("session_id")).toBe("read-session");
    expect(readSearch.mock.calls[0][0].searchParams.get("archived")).toBe("true");
    expect(readSearch.mock.calls[0][0].searchParams.get("query")).toBe("body-only phrase");
    fireEvent.click(match);
    await waitFor(() => expect(readArchive).toHaveBeenCalledTimes(1));
    expect(String(readArchive.mock.calls[0][0])).toContain("/api/conversations/archive-A/messages?session_id=read-session");
    expect(useArchivedPreviewStore.getState().conversation?.id).toBe("archive-A");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "active", workingDirectory: "C:/active", draft: "unsent current owner text" });
    expect(useAppStore.getState().conversationDrafts).toBe(drafts);
    expect(command).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
  } finally {
    closeArchivedConversationPreview();
  }
});

it("binds archived body requests to the selected project and sort without clearing the input", async () => {
  render(<ArchivedTab />);
  fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "needle" } });
  fireEvent.click(screen.getByRole("button", { name: "按项目筛选已归档的聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "alpha" }));
  fireEvent.click(screen.getByRole("button", { name: "筛选已归档聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "创建时间" }));
  await waitFor(() => expect(readSearch).toHaveBeenCalled());
  const url = readSearch.mock.calls.at(-1)![0] as URL;
  expect(url.searchParams.get("project")).toBe("C:/alpha");
  expect(url.searchParams.get("sort")).toBe("created");
  expect(screen.getByLabelText("搜索已归档的聊天")).toHaveProperty("value", "needle");
});

it("disambiguates duplicate titles by project and omits the redundant selected-project header", () => {
  render(<ArchivedTab />);
  fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "alpha" } });
  expect(screen.getAllByText("检查项目")).toHaveLength(1);
  fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "按项目筛选已归档的聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "beta" }));
  expect(screen.getAllByText("检查项目")).toHaveLength(1);
  expect(screen.queryByRole("heading", { name: "beta" })).toBeNull();
  expect(screen.getByText(/ • beta$/)).toBeTruthy();
  expect(screen.queryByLabelText("归档最后活动开始日期")).toBeNull();
});

it("leaves the active owner and draft intact when unarchiving, navigating only through View", async () => {
  const drafts = useAppStore.getState().conversationDrafts;
  render(<ArchivedTab />);
  fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "alpha" } });
  fireEvent.click(screen.getByRole("button", { name: "恢复 检查项目" }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({ type: "conversation.unarchive", conversation_id: "archive-A", archived: false }, "conversation.unarchive"));
  await waitFor(() => expect(toast).toHaveBeenCalledWith("聊天已取消归档", "success", undefined, expect.objectContaining({ id: "unarchive-thread-archive-A", label: "查看" })));
  act(() => useAppStore.setState((state) => ({ conversations: state.conversations.map((conversation) => conversation.id === "archive-A" ? { ...conversation, archived: false } : conversation) })));
  expect(screen.getByLabelText("搜索已归档的聊天")).toHaveProperty("value", "alpha");
  expect(await screen.findByText("未找到匹配的归档聊天")).toBeTruthy();
  expect(sent).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "active", draft: "unsent current owner text", settingsOpen: true });
  act(() => toast.mock.calls[0][3].onClick());
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch", conversation_id: "archive-A" }));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "active", pendingConversationSwitchId: "archive-A", draft: "unsent current owner text", settingsOpen: false });
  expect(useAppStore.getState().conversationDrafts).toBe(drafts);
});

it("keeps a rejected unarchive visible without offering navigation", async () => {
  command.mockResolvedValueOnce({ level: "error", message: "Workspace unavailable" });
  render(<ArchivedTab />);
  fireEvent.click(screen.getAllByRole("button", { name: "恢复 检查项目" })[0]);
  await waitFor(() => expect(toast).toHaveBeenCalledWith("恢复任务失败：Workspace unavailable", "error"));
  expect(screen.getAllByText("检查项目")).toHaveLength(2);
  expect(sent).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "active", draft: "unsent current owner text" });
});

it("sorts by real creation time and groups isolated worktrees under their project", () => {
  useAppStore.setState({ conversations: [
    { id: "one", title: "Created later", archived: true, workspaceRoot: "C:/alpha", worktreePath: "C:/worktrees/one", createdAt: "2026-10-10", updatedAt: "2026-10-11" },
    { id: "two", title: "Updated later", archived: true, workspaceRoot: "C:/alpha", worktreePath: "C:/worktrees/two", createdAt: "2026-10-09", updatedAt: "2026-10-12" },
    { id: "legacy", title: "Unknown creation", archived: true, workspaceRoot: "C:/alpha", updatedAt: "2026-10-13" },
  ] });
  render(<ArchivedTab />);
  expect(screen.getAllByRole("heading", { name: "alpha" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "筛选已归档聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "创建时间" }));
  const group = screen.getByRole("region", { name: "alpha" });
  const titles = within(group).getAllByText(/^(Created later|Updated later|Unknown creation)$/);
  expect(titles.map(title => title.textContent)).toEqual(["Created later", "Updated later", "Unknown creation"]);
});

it("keeps a detached chat projectless in its row and body-search request", async () => {
  useAppStore.setState({ conversations: [{ id: "none", title: "Standalone chat", archived: true, projectId: "", workspaceRoot: "C:/alpha", worktreePath: "C:/worktrees/one", updatedAt: "2026-10-23T03:38:00Z" }] });
  render(<ArchivedTab />);
  expect(screen.getByRole("heading", { name: "无项目" })).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "无项目" })).getByRole("button", { name: "项目操作" })).toBeTruthy();
  const date = screen.getByText(/^2026年10月23日，/);
  expect(date.getAttribute("datetime")).toBe("2026-10-23T03:38:00Z");
  expect(screen.getByText("Standalone chat").tagName).toBe("SPAN");
  fireEvent.click(screen.getByRole("button", { name: "按项目筛选已归档的聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "无项目" }));
  fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "detached body" } });
  await waitFor(() => expect(readSearch).toHaveBeenCalled());
  expect(readSearch.mock.calls.at(-1)![0].searchParams.get("project")).toBe("");
});

it("requires confirmation for single, project and global archive deletion", async () => {
  render(<ArchivedTab />);
  expect(document.querySelector(".settings-archived-chats")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "已归档的聊天" })).toBeNull();
  fireEvent.click(screen.getAllByRole("button", { name: "删除 检查项目" })[0]);
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "删除已归档的聊天？",
    message: "此操作将永久删除该已归档聊天及其关联的侧边聊天",
  })));
  fireEvent.click(within(screen.getByRole("region", { name: "alpha" })).getByRole("button", { name: "项目操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "删除项目中的全部聊天" }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "要删除 1 个本地聊天 吗？",
    message: "此操作将永久删除所选电脑上此项目中的 1 个已归档的本地聊天及其附带的所有侧边聊天",
  })));
  fireEvent.click(screen.getByRole("button", { name: "全部删除" }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "删除所有已归档本地聊天？",
    message: "此操作会永久删除所选电脑上所有本地已归档的聊天及其关联的所有侧边聊天。",
  })));
  expect(deleteCommand).not.toHaveBeenCalled();
});

it("deletes the full confirmed project independently of text filtering and continues past a rejected delete", async () => {
  useAppStore.setState(state => ({ conversations: [...state.conversations,
    { id: "archive-A2", title: "Other alpha chat", archived: true, workspaceRoot: "C:/alpha", updatedAt: "2026-10-03" },
    { id: "detached", title: "Detached chat", archived: true, projectId: "", workspaceRoot: "C:/alpha", updatedAt: "2026-10-03" },
  ] }));
  confirm.mockResolvedValueOnce(true);
  deleteCommand.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  render(<ArchivedTab />);
  fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "Other alpha" } });
  fireEvent.click(within(screen.getByRole("region", { name: "alpha" })).getByRole("button", { name: "项目操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "删除项目中的全部聊天" }));
  await waitFor(() => expect(deleteCommand).toHaveBeenCalledTimes(2));
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: "此操作将永久删除所选电脑上此项目中的 2 个已归档的本地聊天及其附带的所有侧边聊天" }));
  expect(deleteCommand).toHaveBeenNthCalledWith(1, { type: "conversation.delete", conversation_id: "archive-A", cleanup_worktree: false, require_archived: true });
  expect(deleteCommand).toHaveBeenNthCalledWith(2, { type: "conversation.delete", conversation_id: "archive-A2", cleanup_worktree: false, require_archived: true });
  expect(toast).toHaveBeenCalledWith("无法删除已归档聊天", "error");
  expect(useAppStore.getState().conversations).toHaveLength(4);
});

it("filters out remote and ssh archives when type is set to local and includes side-chat warning", async () => {
  useAppStore.setState({ conversations: [
    { id: "local-chat", title: "Local task", archived: true, environment: "local", workspaceRoot: "C:/alpha", updatedAt: "2026-10-05" },
    { id: "remote-chat", title: "Remote task", archived: true, environment: "remote", workspaceRoot: "C:/alpha", updatedAt: "2026-10-06" },
    { id: "ssh-chat", title: "SSH task", archived: true, environment: "ssh", workspaceRoot: "C:/alpha", updatedAt: "2026-10-07" },
  ] });
  render(<ArchivedTab />);
  expect(screen.getByRole("button", { name: "按项目筛选已归档的聊天" }).textContent).toBe("所有项目");
  expect(screen.getByText("Remote task")).toBeTruthy();
  expect(screen.getByText("SSH task")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "筛选已归档聊天" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "本地" }));
  expect(screen.getByText("Local task")).toBeTruthy();
  expect(screen.queryByText("Remote task")).toBeNull();
  expect(screen.queryByText("SSH task")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "删除 Local task" }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "删除已归档的聊天？",
    message: "此操作将永久删除该已归档聊天及其关联的侧边聊天",
  })));
});

it("loads the full archived directory when bulk-deleting a search-only project without throwing projectId errors", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  try {
    useAppStore.setState({
      conversations: [{ id: "alpha-1", title: "Alpha only", archived: true, workspaceRoot: "C:/alpha", updatedAt: "2026-11-01T08:00:00Z" }],
      conversationDirectory: { nextCursor: "dir-p2", projectCursors: {} },
      conversationInventoryInstanceId: "archive-store",
      conversationInventoryRevision: 1,
    });
    let dirCalls = 0;
    readArchive.mockImplementation(async (_url: URL, init: RequestInit) => {
      dirCalls += 1;
      const body = JSON.parse(String(init.body));
      if (!body.cursor) {
        return { ok: true, json: async () => ({
          data: [{ id: "alpha-1", title: "Alpha only", archived: true, workspace_root: "C:/alpha", updated_at: "2026-11-01T08:00:00Z", revision: 1 }],
          next_cursor: "dir-p2", backwards_cursor: null, inventory_instance_id: "archive-store", inventory_revision: 1,
        }) };
      }
      return { ok: true, json: async () => ({
        data: [
          { id: "beta-old-1", title: "Zircon archived", archived: true, workspace_root: "C:/beta", updated_at: "2026-10-10T08:00:00Z", revision: 1 },
          { id: "beta-old-2", title: "Beta second", archived: true, workspace_root: "C:/beta", updated_at: "2026-10-09T08:00:00Z", revision: 1 },
        ],
        next_cursor: null, backwards_cursor: null, inventory_instance_id: "archive-store", inventory_revision: 1,
      }) };
    });
    readSearch.mockResolvedValue({ ok: true, json: async () => ({
      data: [{
        conversation: { id: "beta-old-1", title: "Zircon archived", archived: true, workspace_root: "C:/beta", updated_at: "2026-10-10T08:00:00Z" },
        message_id: "m1", snippet: "zircon needle",
      }],
      next_cursor: null,
    }) });

    render(<ArchivedTab />);
    fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "Zircon" } });
    await screen.findByText("Zircon archived");

    // Cancel first -> full directory is enumerated for beta, confirmation shows count 2, 0 deletes sent.
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(within(screen.getByRole("region", { name: "beta" })).getByRole("button", { name: "项目操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除项目中的全部聊天" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: "要删除 2 个本地聊天 吗？",
      message: "此操作将永久删除所选电脑上此项目中的 2 个已归档的本地聊天及其附带的所有侧边聊天",
    })));
    expect(toast).not.toHaveBeenCalled();
    expect(deleteCommand).not.toHaveBeenCalled();

    // Confirm -> deletes all Beta targets across pages without touching Alpha.
    confirm.mockResolvedValueOnce(true);
    fireEvent.click(within(screen.getByRole("region", { name: "beta" })).getByRole("button", { name: "项目操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除项目中的全部聊天" }));
    await waitFor(() => expect(deleteCommand).toHaveBeenCalledTimes(2));
    expect(deleteCommand.mock.calls.map(([cmd]) => cmd.conversation_id)).toEqual(["beta-old-1", "beta-old-2"]);
    expect(dirCalls).toBeGreaterThanOrEqual(3);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("provides an inline retry action for initial and paginated archive directory failures without dropping existing chats", async () => {
  const observerCallbacks: Array<() => void> = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: IntersectionObserverCallback) {
      observerCallbacks.push(() => cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    observe() {}
    disconnect() {}
  });
  try {
    readArchive.mockReset();
    useAppStore.setState({
      conversations: [],
      conversationDirectory: { nextCursor: null, projectCursors: {} },
      conversationInventoryInstanceId: "archive-store",
      conversationInventoryRevision: 1,
    });
    let resolveRetry!: (value: unknown) => void;
    readArchive
      .mockResolvedValueOnce({ ok: false, statusText: "Service Unavailable", text: async () => "AUDIT archive page unavailable" })
      .mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve; }))
      .mockResolvedValueOnce({ ok: false, statusText: "Service Unavailable", text: async () => "page 2 unavailable" })
      .mockResolvedValueOnce({ ok: true, json: async () => ({
        data: [{ id: "dir-2", title: "Page two chat", archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-02T08:00:00Z", revision: 1 }],
        next_cursor: null, backwards_cursor: null, inventory_instance_id: "archive-store", inventory_revision: 1,
      }) });

    render(<ArchivedTab />);
    expect(await screen.findByText("AUDIT archive page unavailable")).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试" })).toBeNull());
    expect(screen.getByRole("status").textContent).toContain("正在搜索…");
    expect(readArchive).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRetry({ ok: true, json: async () => ({
        data: [{ id: "dir-1", title: "Page one chat", archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-03T08:00:00Z", revision: 1 }],
        next_cursor: "dir-cursor-2", backwards_cursor: null, inventory_instance_id: "archive-store", inventory_revision: 1,
      }) });
    });
    expect(await screen.findByText("Page one chat")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();

    // Trigger page 2 via sentinel intersection -> fails, then retry resumes from cursor dir-cursor-2.
    act(() => { observerCallbacks.at(-1)?.(); });
    expect(await screen.findByText("page 2 unavailable")).toBeTruthy();
    expect(screen.getByText("Page one chat")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("Page two chat")).toBeTruthy();
    expect(screen.getByText("Page one chat")).toBeTruthy();
    expect(JSON.parse(String(readArchive.mock.calls[3][1].body)).cursor).toBe("dir-cursor-2");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("suppresses stale bulk-delete confirmation when leaving or closing ArchivedTab during directory preparation", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  try {
    const dirResponse = { ok: true, json: async () => ({
      data: [{ id: "archive-A", title: "检查项目", archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-01T08:00:00Z", revision: 1 }],
      next_cursor: null, backwards_cursor: null, inventory_instance_id: "archive-store", inventory_revision: 1,
    }) };
    readArchive.mockReset();
    readArchive.mockResolvedValue(dirResponse);
    confirm.mockReset();
    confirm.mockResolvedValue(false);
    deleteCommand.mockReset();
    deleteCommand.mockResolvedValue(true);
    useAppStore.setState({
      conversationDirectory: { nextCursor: "more", projectCursors: {} },
      conversationInventoryInstanceId: "archive-store",
      conversationInventoryRevision: 1,
    });
    let resolveInitialDir!: (value: unknown) => void;
    let resolveDeletePrep!: (value: unknown) => void;
    readArchive
      .mockImplementationOnce(() => new Promise(resolve => { resolveInitialDir = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveDeletePrep = resolve; }));

    const view = render(<ArchivedTab active />);
    await waitFor(() => expect(resolveInitialDir).toBeTypeOf("function"));
    await act(async () => { resolveInitialDir(dirResponse); });

    fireEvent.click(screen.getByRole("button", { name: "全部删除" }));
    await waitFor(() => expect(resolveDeletePrep).toBeTypeOf("function"));

    // Leave archived tab before delayed response resolves.
    view.rerender(<ArchivedTab active={false} />);
    await act(async () => { resolveDeletePrep(dirResponse); });
    expect(confirm).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(deleteCommand).not.toHaveBeenCalled();

    // Returning later lets the user initiate a fresh bulk delete confirmation.
    view.rerender(<ArchivedTab active />);
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "全部删除" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(deleteCommand).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the pagination sentinel separate from .settings-archive-search-status:empty and loads remaining search pages", async () => {
  const observed: Element[] = [];
  const callbacks: Array<() => void> = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: IntersectionObserverCallback) {
      callbacks.push(() => cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    observe(target: Element) { observed.push(target); }
    disconnect() {}
  });
  try {
    useAppStore.setState({ conversations: [] });
    const page1 = Array.from({ length: 50 }, (_, idx) => ({
      conversation: { id: `hit-${idx}`, title: `Body Hit ${String(idx).padStart(3, "0")}`, archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-01T08:00:00Z" },
      message_id: `m-${idx}`, snippet: "body55",
    }));
    const page2 = Array.from({ length: 5 }, (_, idx) => ({
      conversation: { id: `hit-${50 + idx}`, title: `Body Hit ${String(50 + idx).padStart(3, "0")}`, archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-01T08:00:00Z" },
      message_id: `m-${50 + idx}`, snippet: "body55",
    }));
    readSearch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: page1, next_cursor: "search-cursor-50" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: page2, next_cursor: null }) });

    const { container } = render(<ArchivedTab />);
    fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "body55" } });
    await screen.findByText("Body Hit 049");

    const statusEl = container.querySelector(".settings-archive-search-status") as HTMLElement;
    const sentinel = container.querySelector(".settings-archive-sentinel") as HTMLElement;
    expect(statusEl).toBeTruthy();
    expect(statusEl.matches(":empty")).toBe(true);
    expect(sentinel).toBeTruthy();
    expect(sentinel.closest(".settings-archive-search-status")).toBeNull();
    expect(observed).toContain(sentinel);

    act(() => { callbacks.at(-1)?.(); });
    expect(await screen.findByText("Body Hit 054")).toBeTruthy();
    await waitFor(() => expect(container.querySelector(".settings-archive-sentinel")).toBeNull());
  } finally {
    vi.unstubAllGlobals();
  }
});

it("immediately removes deleted search rows without resurrecting from in-flight responses and retains rows on failure", async () => {
  let resolvePage2!: (value: unknown) => void;
  readSearch.mockReset();
  confirm.mockReset();
  confirm.mockResolvedValue(false);
  deleteCommand.mockReset();
  deleteCommand.mockResolvedValue(true);
  useAppStore.setState({ conversations: [] });
  const fillers = Array.from({ length: 48 }, (_, idx) => ({
    conversation: { id: `body-fill-${idx}`, title: `Fill row ${idx}`, archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-02T08:00:00Z" },
    message_id: `mf-${idx}`, snippet: "match",
  }));
  readSearch
    .mockResolvedValueOnce({ ok: true, json: async () => ({
      data: [
        { conversation: { id: "body-keep", title: "Keep row", archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-05T08:00:00Z" }, message_id: "m1", snippet: "match" },
        { conversation: { id: "body-049", title: "Delete row 049", archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-04T08:00:00Z" }, message_id: "m2", snippet: "match" },
        ...fillers,
      ],
      next_cursor: "page-2",
    }) })
    .mockImplementationOnce(() => new Promise(resolve => { resolvePage2 = resolve; }));

  const callbacks: Array<() => void> = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: IntersectionObserverCallback) {
      callbacks.push(() => cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    observe() {}
    disconnect() {}
  });
  try {
    render(<ArchivedTab />);
    fireEvent.change(screen.getByLabelText("搜索已归档的聊天"), { target: { value: "match" } });
    await screen.findByText("Delete row 049");

    // Failed delete keeps row visible.
    confirm.mockResolvedValueOnce(true);
    deleteCommand.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "删除 Delete row 049" }));
    await waitFor(() => expect(deleteCommand).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Delete row 049")).toBeTruthy();

    // Start page-2 search before successful delete -> row vanishes immediately, and late page-2 cannot bring it back.
    act(() => { callbacks.at(-1)?.(); });
    await waitFor(() => expect(resolvePage2).toBeTypeOf("function"));

    confirm.mockResolvedValueOnce(true);
    deleteCommand.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "删除 Delete row 049" }));
    await waitFor(() => expect(screen.queryByText("Delete row 049")).toBeNull());
    expect(screen.getByText("Keep row")).toBeTruthy();

    await act(async () => {
      resolvePage2({ ok: true, json: async () => ({
        data: [
          { conversation: { id: "body-049", title: "Delete row 049", archived: true, workspace_root: "C:/alpha", updated_at: "2026-10-04T08:00:00Z" }, message_id: "m2", snippet: "match" },
          { conversation: { id: "body-unloaded", title: "Unloaded dir hit", archived: true, workspace_root: "C:/gamma", updated_at: "2026-10-03T08:00:00Z" }, message_id: "m3", snippet: "match" },
        ],
        next_cursor: null,
      }) });
    });

    expect(await screen.findByText("Unloaded dir hit")).toBeTruthy();
    expect(screen.queryByText("Delete row 049")).toBeNull();
    expect(screen.getByText("Keep row")).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps native project grouping and batch-deletes only No Project archives with a summary toast", async () => {
  useAppStore.setState({
    conversations: [
      { id: "proj-1", title: "Alpha oldest", archived: true, workspaceRoot: "C:/alpha", updatedAt: "2026-10-01T08:00:00Z" },
      { id: "none-1", title: "Detached newest", archived: true, projectId: "", updatedAt: "2026-10-09T08:00:00Z" },
      { id: "none-2", title: "Detached middle", archived: true, projectId: "", updatedAt: "2026-10-05T08:00:00Z" },
    ],
  });
  confirm.mockResolvedValue(true);
  render(<ArchivedTab />);

  expect(screen.queryByRole("button", { name: "归档分组方式" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "筛选已归档聊天" }));
  expect(screen.queryByRole("menuitemradio", { name: "不分组" })).toBeNull();
  expect(screen.queryByRole("menuitemradio", { name: "按项目" })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(within(screen.getByRole("region", { name: "无项目" })).getAllByRole("button", { name: /预览已归档聊天/ }).map(el => el.textContent))
    .toEqual(["Detached newest", "Detached middle"]);
  expect(within(screen.getByRole("region", { name: "alpha" })).getByRole("button", { name: /预览已归档聊天/ }).textContent).toBe("Alpha oldest");

  fireEvent.click(within(screen.getByRole("region", { name: "无项目" })).getByRole("button", { name: "项目操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "删除项目中的全部聊天" }));
  await waitFor(() => expect(deleteCommand).toHaveBeenCalledTimes(2));
  expect(deleteCommand.mock.calls.map(([cmd]) => cmd.conversation_id)).toEqual(["none-1", "none-2"]);
  expect(toast).toHaveBeenCalledWith("已删除 2 条已归档的聊天", "success");
  expect(useAppStore.getState()).toMatchObject({ conversationId: "active", draft: "unsent current owner text" });
  expect(screen.getByText("Alpha oldest")).toBeTruthy();
});

it("uses upstream archivedChats untitled and bulk-delete partial failure copy in zh-CN and en-US", async () => {
  useAppStore.setState({
    conversations: [
      { id: "untitled-1", title: "", archived: true, workspaceRoot: "C:/alpha", updatedAt: "2026-10-03T08:00:00Z" },
      { id: "alpha-2", title: "Alpha two", archived: true, workspaceRoot: "C:/alpha", updatedAt: "2026-10-02T08:00:00Z" },
      { id: "alpha-3", title: "Alpha three", archived: true, workspaceRoot: "C:/alpha", updatedAt: "2026-10-01T08:00:00Z" },
    ],
  });
  confirm.mockResolvedValue(true);
  deleteCommand.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const view = render(<ArchivedTab />);
  expect(screen.getByText("无标题聊天")).toBeTruthy();
  expect(screen.getByRole("button", { name: "预览已归档聊天：无标题聊天" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "恢复 无标题聊天" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "删除 无标题聊天" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "全部删除" }));
  await waitFor(() => expect(toast).toHaveBeenCalledWith("已删除 2 个聊天，共 3 个", "error"));
  expect(deleteCommand).toHaveBeenCalledTimes(3);

  toast.mockClear();
  deleteCommand.mockReset();
  deleteCommand.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  view.rerender(<LanguageProvider locale="en-US"><ArchivedTab /></LanguageProvider>);
  expect(screen.getByText("Untitled chat")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Preview archived chat: Untitled chat" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Restore Untitled chat" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Delete Untitled chat" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
  await waitFor(() => expect(toast).toHaveBeenCalledWith("Deleted 1 of 3 chats", "error"));
  expect(deleteCommand).toHaveBeenCalledTimes(3);

  toast.mockClear();
  deleteCommand.mockReset();
  deleteCommand.mockResolvedValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
  await waitFor(() => expect(toast).toHaveBeenCalledWith("Deleted 3 archived chats", "success"));
  expect(deleteCommand).toHaveBeenCalledTimes(3);

  toast.mockClear();
  deleteCommand.mockReset();
  deleteCommand.mockResolvedValue(false);
  fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
  await waitFor(() => expect(toast).toHaveBeenCalledWith("Failed to delete archived chats", "error"));
  expect(deleteCommand).toHaveBeenCalledTimes(3);

  toast.mockClear();
  deleteCommand.mockReset();
  deleteCommand.mockResolvedValue(false);
  view.rerender(<LanguageProvider locale="zh-CN"><ArchivedTab /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "全部删除" }));
  await waitFor(() => expect(toast).toHaveBeenCalledWith("无法删除已归档聊天", "error"));
  expect(deleteCommand).toHaveBeenCalledTimes(3);
});
