/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import * as wsOutbox from "../protocol/ws-outbox";
import { WorktreesTab } from "./WorktreesTab";
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://worktrees.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));
const preferences = { default_creation_preference: "ask", confirm_before_delete: true, worktree_root: "", default_worktree_root: "C:/worktrees", auto_cleanup_enabled: true, keep_count: 15, upstream_refresh_mode: "never" };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const snapshot = (url: URL) => response(url.pathname.endsWith("/managed") ? { worktrees: [] } : url.pathname.endsWith("/repositories") ? { repositories: [] } : preferences);
const toggle = () => screen.getByRole("switch", { name: "创建工作树前获取远程更新" });
afterEach(() => { cleanup(); mocks.fetch.mockReset(); vi.restoreAllMocks(); });

const ready = () => waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toHaveProperty("disabled", false));
const managedTree = { path: "/managed/tree", repo_root: "/projects/repo", branch: "audit", pinned: false, conversation_ids: [], can_remove: true, protection_reason: "" };

it("F94: edits the global default worktree creation preference", async () => {
  let current = { ...preferences };
  const putBodies: Array<Record<string, unknown>> = [];
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      putBodies.push(body);
      current = { ...current, ...body } as typeof current;
      return response(current);
    }
    return snapshot(url);
  });
  render(<WorktreesTab />); await ready();
  const row = document.getElementById("worktree-creation-preference");
  expect(row?.getAttribute("data-settings-search-entry")).toBe("worktree-creation-preference");
  expect(screen.getByText("MiniCode 可根据需要创建工作树，将修改与你的修改分开。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "创建工作树以进行编辑，当前：需要时询问" }));
  fireEvent.click(screen.getByRole("option", { name: "始终允许" }));
  await waitFor(() => expect(putBodies).toEqual([{ default_creation_preference: "always" }]));
  expect(screen.getByRole("button", { name: "创建工作树以进行编辑，当前：始终允许" })).toBeTruthy();
});

it("writes repository identity and resets only its override to inherit", async () => {
  const repository = { host_id: "local", root: "/one/repo", common_dir: "/one/repo/.git" };
  const other = { host_id: "local", root: "/two/repo", common_dir: "/two/repo/.git" };
  let rows = [{ repository, preference: null as string | null, cwd: "/one/repo/linked" }, { repository: other, preference: "never", cwd: null }];
  mocks.fetch.mockImplementation(async (url, init) => {
    if (url.pathname.endsWith("/repositories")) {
      if (init?.method === "PUT") { const request = JSON.parse(init.body); expect(request.repository).toEqual(repository); expect(request.cwd).toBe("/one/repo/linked"); rows = rows.map(row => row.repository.common_dir === request.repository.common_dir ? { ...row, preference: request.preference } : row); }
      return response({ repositories: rows });
    }
    return snapshot(url);
  });
  render(<WorktreesTab />); await ready();
  fireEvent.click(screen.getByRole("button", { name: "仓库规则 · 已保存 1 项" }));
  expect(screen.getByText("/one/repo")).toBeTruthy(); expect(screen.getByText("/two/repo")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^\/one\/repo 的工作树偏好，/ }));
  fireEvent.click(screen.getByRole("option", { name: "始终允许" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "将 /one/repo 重置为默认值" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "将 /one/repo 重置为默认值" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "将 /one/repo 重置为默认值" })).toBeNull());
  expect(rows.map(row => row.preference)).toEqual([null, "never"]);
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => JSON.parse(init.body).preference)).toEqual(["always", null]);
});

it.each([false, true])("only persists don't ask again and removes after confirmation (confirm=%s)", async confirm => {
  let current = { ...preferences }, trees = [managedTree];
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "PUT") { current = { ...current, ...JSON.parse(init.body) }; return response(current); }
    if (init?.method === "POST") { expect(JSON.parse(init.body)).toEqual({ path: managedTree.path }); trees = []; return response({ removed: true }); }
    if (url.pathname.endsWith("/managed")) return response({ worktrees: trees });
    return url.pathname === "/api/settings/worktrees" ? response(current) : snapshot(url);
  });
  render(<WorktreesTab />); await ready();
  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));
  const dialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
  expect(within(dialog).getByText("这将删除工作树中的文件并归档使用此工作树的聊天。删除前会保存快照，以便恢复。")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "不再询问" }));
  fireEvent.click(within(dialog).getByRole("button", { name: confirm ? "删除工作树" : "取消", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  if (confirm) {
    await waitFor(() => expect(screen.queryByText(managedTree.path)).toBeNull());
    expect(current.confirm_before_delete).toBe(false);
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT" || init?.method === "POST").map(([, init]) => init.method)).toEqual(["PUT", "POST"]);
  } else expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT" || init?.method === "POST")).toHaveLength(0);
});

it("uses the persisted deletion preference while keeping non-dirty server removal protections", async () => {
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST") return response({ removed: false, error: "Removal rejected by host" });
    if (url.pathname.endsWith("/managed")) return response({ worktrees: [managedTree] });
    return url.pathname === "/api/settings/worktrees" ? response({ ...preferences, confirm_before_delete: false }) : snapshot(url);
  });
  render(<WorktreesTab />); await ready();
  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Removal rejected by host"));
  expect(screen.queryByRole("dialog")).toBeNull(); expect(screen.getByText(managedTree.path)).toBeTruthy();
});

it("refreshes inventory and offers force-delete confirmation when a previously clean worktree becomes dirty on removal", async () => {
  let dirtyOnServer = false;
  let trees = [{ ...managedTree, has_local_changes: false }];
  const postBodies: Array<Record<string, unknown>> = [];
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      postBodies.push(body);
      if (dirtyOnServer && !body.force) return response({ removed: false, error: "Worktree has local changes" });
      trees = [];
      return response({ removed: true });
    }
    if (url.pathname.endsWith("/managed")) {
      return response({ worktrees: trees.map(item => ({ ...item, has_local_changes: dirtyOnServer })) });
    }
    return url.pathname === "/api/settings/worktrees" ? response({ ...preferences, confirm_before_delete: false }) : snapshot(url);
  });
  render(<WorktreesTab />); await ready();

  // Worktree gets uncommitted edits after initial clean inventory load.
  dirtyOnServer = true;
  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));

  // First attempt fails with local changes -> immediately prompts dirty force-delete dialog without "don't ask again".
  const dirtyDialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
  expect(within(dirtyDialog).getByText(/包含未提交的更改/)).toBeTruthy();
  expect(within(dirtyDialog).queryByRole("checkbox", { name: "不再询问" })).toBeNull();

  // Cancel once: keeps row, shows error, and refreshes inventory with has_local_changes=true.
  fireEvent.click(within(dirtyDialog).getByRole("button", { name: "取消", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("工作树有未提交的更改，无法删除。"));
  expect(screen.getByText(managedTree.path)).toBeTruthy();
  expect(postBodies).toEqual([{ path: managedTree.path }]);

  // Clicking delete again now directly opens the dirty confirmation and sends { force: true } on confirm.
  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));
  const forceDialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
  expect(within(forceDialog).getByText(/包含未提交的更改/)).toBeTruthy();
  fireEvent.click(within(forceDialog).getByRole("button", { name: "删除工作树", exact: true }));
  await waitFor(() => expect(screen.queryByText(managedTree.path)).toBeNull());
  expect(postBodies).toEqual([{ path: managedTree.path }, { path: managedTree.path, force: true }]);
});

it("owns one deletion through confirmation and releases it on cancellation", async () => {
  mocks.fetch.mockImplementation(async url => url.pathname.endsWith("/managed") ? response({ worktrees: [managedTree] }) : snapshot(url));
  render(<WorktreesTab />); await ready();
  const remove = screen.getByRole("button", { name: "删除", exact: true });
  fireEvent.click(remove); fireEvent.click(remove);
  const dialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(remove).toHaveProperty("disabled", true);
  fireEvent.click(within(dialog).getByRole("button", { name: "取消", exact: true }));
  await waitFor(() => expect(remove).toHaveProperty("disabled", false));
  fireEvent.click(remove);
  const next = await screen.findByRole("dialog", { name: "删除此工作树？" });
  fireEvent.click(within(next).getByRole("button", { name: "取消", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
});

it.each(["unmount", "deactivate"])("does not apply a late confirmation after %s", async lifecycle => {
  mocks.fetch.mockImplementation(async url => url.pathname.endsWith("/managed") ? response({ worktrees: [managedTree] }) : snapshot(url));
  const view = render(<WorktreesTab />); await ready();
  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));
  const dialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "不再询问" }));
  if (lifecycle === "unmount") view.unmount();
  else { view.rerender(<WorktreesTab active={false} />); view.rerender(<WorktreesTab active />); }
  fireEvent.click(within(dialog).getByRole("button", { name: "删除工作树", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT" || init?.method === "POST")).toHaveLength(0);
});

it("does not scan the worktree inventory again after a settled preference-only write", async () => {
  mocks.fetch.mockImplementation(async (url, init) => init?.method === "PUT"
    ? response({ ...preferences, ...JSON.parse(init.body) }) : snapshot(url));
  render(<WorktreesTab />);
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toHaveProperty("disabled", false));
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method !== "PUT")).toHaveLength(3);
});

it.each([false, true])("retires reopened reads and preserves the write outcome (failure=%s)", async failed => {
  let finishWrite!: (response: Response) => void;
  const reads: ((response: Response) => void)[] = [];
  let count = 0;
  mocks.fetch.mockImplementation(async (url, init) => init?.method === "PUT"
    ? new Promise<Response>(resolve => { finishWrite = resolve; })
    : ++count <= 3 ? snapshot(url) : new Promise<Response>(resolve => { reads.push(resolve); }));
  const view = render(<WorktreesTab />);
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toHaveProperty("disabled", false));
  fireEvent.click(toggle());
  view.rerender(<WorktreesTab active={false} />);
  view.rerender(<WorktreesTab active />);
  const signal = mocks.fetch.mock.calls[4][1].signal as AbortSignal;
  await act(async () => finishWrite(failed ? response({ detail: "Preference write denied" }, 403) : response({ ...preferences, upstream_refresh_mode: "best-effort" })));
  expect(signal.aborted).toBe(true);
  await act(async () => { reads[0](response({ detail: "Obsolete reopened read" }, 503)); reads[1](response({ worktrees: [] })); reads[2](response({ repositories: [] })); });
  expect(toggle().getAttribute("aria-checked")).toBe(String(!failed));
  if (failed) expect(screen.getByRole("alert").textContent).toBe("无法保存工作树偏好设置。");
  else expect(screen.queryByRole("alert")).toBeNull();
});

it("labels retain count cleanly, saves keep_count updates, and shows snapshot scope tooltip without toggling auto cleanup", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let current = { ...preferences };
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "PUT") { current = { ...current, ...JSON.parse(init.body) }; return response(current); }
    return url.pathname === "/api/settings/worktrees" ? response(current) : snapshot(url);
  });
  try {
    const view = render(<WorktreesTab />); await ready();
    expect(screen.getByText("创建工作树前获取远程更新")).toBeTruthy();
    expect(screen.getByText("创建工作树前，检查远程仓库是否有更新的提交")).toBeTruthy();
    expect(screen.getByText("尚无工作树")).toBeTruthy();
    expect(screen.getByText("先保存一份恢复快照")).toBeTruthy();
    expect(screen.getByText("关联到现有聊天的工作树会计入此上限，但 MiniCode 会保留它们。超过上限时，MiniCode 会移除可以安全归档的最旧工作树。")).toBeTruthy();

    const keepInput = screen.getByRole("spinbutton", { name: "保留的工作树数量" }) as HTMLInputElement;
    fireEvent.change(keepInput, { target: { value: "18" } });
    fireEvent.blur(keepInput);
    await waitFor(() => expect(current.keep_count).toBe(18));

    const autoCleanupSwitch = screen.getByRole("switch", { name: "自动删除旧工作树" });
    expect(autoCleanupSwitch.getAttribute("aria-checked")).toBe("true");
    const infoButton = screen.getByRole("button", { name: "关于恢复快照" });
    fireEvent.click(infoButton);
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toContain("将本地提交和当前的文件更改保存在原始代码仓库中，以便你恢复工作树。被忽略的文件和仅存在于暂存区的更改可能会丢失。");
    expect(autoCleanupSwitch.getAttribute("aria-checked")).toBe("true");
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT" && "auto_cleanup_enabled" in JSON.parse(String(init.body)))).toHaveLength(0);

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

    view.rerender(<LanguageProvider locale="en-US"><WorktreesTab /></LanguageProvider>);
    expect(screen.getByText("Fetch before creating worktrees")).toBeTruthy();
    expect(screen.getByText("Check the remote for newer commits before creating a worktree")).toBeTruthy();
    expect(await screen.findByText("No worktrees yet")).toBeTruthy();
    expect(screen.getByText("Saves a recovery snapshot first")).toBeTruthy();
    expect(screen.getByRole("button", { name: "About recovery snapshots" })).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "Number of worktrees to keep" })).toBeTruthy();
    expect(screen.getByText("Worktrees linked to a live chat count toward this limit, but MiniCode keeps them. Above the limit, MiniCode removes the oldest worktrees it can safely archive.")).toBeTruthy();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps worktree root input editable and uncommitted across IME Enter (isComposing and keyCode 229)", async () => {
  let current = { ...preferences };
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "PUT") { current = { ...current, ...JSON.parse(init.body) }; return response(current); }
    return snapshot(url);
  });
  render(<WorktreesTab />); await ready();
  const rootInput = screen.getByRole("textbox", { name: "工作树根目录" }) as HTMLInputElement;
  const candidate = "/audit/工作树根目录/完整中文候选未确认";
  fireEvent.change(rootInput, { target: { value: candidate } });
  rootInput.focus();

  for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
    expect(fireEvent.keyDown(rootInput, { key: "Enter", ...composition })).toBe(true);
    expect(rootInput.disabled).toBe(false);
    expect(rootInput.value).toBe(candidate);
    expect(document.activeElement).toBe(rootInput);
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(0);
  }

  expect(fireEvent.keyDown(rootInput, { key: "Enter", isComposing: false })).toBe(false);
  await waitFor(() => expect(current.worktree_root).toBe(candidate));
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
});

it("declares and updates dialog trigger accessibility attributes on the auto cleanup toggle", async () => {
  let current = { ...preferences, auto_cleanup_enabled: true };
  let failNextPut = false;
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "PUT") {
      if (failNextPut) { failNextPut = false; return response({ detail: "Auto cleanup save failed" }, 500); }
      current = { ...current, ...JSON.parse(init.body) };
      return response(current);
    }
    return url.pathname === "/api/settings/worktrees" ? response(current) : snapshot(url);
  });
  render(<WorktreesTab />); await ready();
  const toggleSwitch = () => screen.getByRole("switch", { name: "自动删除旧工作树" });
  expect(toggleSwitch().getAttribute("aria-checked")).toBe("true");
  expect(toggleSwitch().getAttribute("aria-haspopup")).toBe("dialog");
  expect(toggleSwitch().getAttribute("aria-expanded")).toBe("false");

  // 1. Cancel via button
  toggleSwitch().focus();
  fireEvent.click(toggleSwitch());
  const dialog1 = await screen.findByRole("dialog", { name: "停用工作树自动删除？" });
  expect(toggleSwitch().getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(within(dialog1).getByRole("button", { name: "保持自动删除", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(toggleSwitch().getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(toggleSwitch());

  // 2. Dismiss via Escape
  toggleSwitch().focus();
  fireEvent.click(toggleSwitch());
  const dialog2 = await screen.findByRole("dialog", { name: "停用工作树自动删除？" });
  expect(toggleSwitch().getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(dialog2, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(toggleSwitch().getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(toggleSwitch());

  // 3. Dismiss via backdrop click
  toggleSwitch().focus();
  fireEvent.click(toggleSwitch());
  const dialog3 = await screen.findByRole("dialog", { name: "停用工作树自动删除？" });
  expect(toggleSwitch().getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(dialog3.parentElement!);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(toggleSwitch().getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(toggleSwitch());
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(0);

  // 4. Confirm disable -> PUT fails: stays checked with dialog attributes and expanded=false
  failNextPut = true;
  toggleSwitch().focus();
  fireEvent.click(toggleSwitch());
  const dialog4 = await screen.findByRole("dialog", { name: "停用工作树自动删除？" });
  fireEvent.click(within(dialog4).getByRole("button", { name: "停用自动删除", exact: true }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("无法保存工作树偏好设置。"));
  expect(toggleSwitch().getAttribute("aria-checked")).toBe("true");
  expect(toggleSwitch().getAttribute("aria-haspopup")).toBe("dialog");
  expect(toggleSwitch().getAttribute("aria-expanded")).toBe("false");

  // 5. Confirm disable -> PUT succeeds: unchecked and clears dialog trigger attributes
  toggleSwitch().focus();
  fireEvent.click(toggleSwitch());
  const dialog5 = await screen.findByRole("dialog", { name: "停用工作树自动删除？" });
  fireEvent.click(within(dialog5).getByRole("button", { name: "停用自动删除", exact: true }));
  await waitFor(() => expect(toggleSwitch().getAttribute("aria-checked")).toBe("false"));
  expect(toggleSwitch().getAttribute("aria-haspopup")).toBeNull();
  expect(toggleSwitch().getAttribute("aria-expanded")).toBeNull();
  expect(current.auto_cleanup_enabled).toBe(false);

  // 6. Re-enable directly without confirmation -> restores closed dialog trigger attributes
  fireEvent.click(toggleSwitch());
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(toggleSwitch().getAttribute("aria-checked")).toBe("true"));
  expect(toggleSwitch().getAttribute("aria-haspopup")).toBe("dialog");
  expect(toggleSwitch().getAttribute("aria-expanded")).toBe("false");
});

it("FE-WORKTREE-INVENTORY-ROW-STRUCTURE & FE-WORKTREE-KNOWN-CHAT-SWITCH-BYPASSES-SERVER: renders expanded repository groups, flat rows with inline icon actions, extra chat menu, and routes chat clicks through requestConversationSwitch", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const sendMock = vi.spyOn(wsOutbox, "sendClientCommand").mockReturnValue(true);
  const toggleSettings = vi.fn();
  useAppStore.setState({
    conversationId: "conv-main",
    pendingConversationSwitchId: null,
    isConnected: true,
    settingsOpen: true,
    toggleSettings,
    conversations: [
      { id: "conv-main", title: "Main workspace chat", updatedAt: "", workspaceRoot: "/projects/alpha", executionCwd: "/projects/alpha" },
      { id: "conv-alpha-1", title: "Alpha primary chat", updatedAt: "", pinned: true, workspaceRoot: "/managed/alpha-1", executionCwd: "/managed/alpha-1" },
      { id: "conv-alpha-2", title: "Alpha secondary chat", updatedAt: "", workspaceRoot: "/managed/alpha-1", executionCwd: "/managed/alpha-1" },
    ],
  });
  const managed = [
    { path: "/managed/alpha-1", repo_root: "/projects/alpha", branch: "codex/a1", pinned: true, conversation_ids: ["conv-alpha-1", "conv-alpha-2"], can_remove: false, protection_reason: "pinned" },
    { path: "/managed/beta-1", repo_root: "/projects/beta", branch: "codex/b1", pinned: false, conversation_ids: [], can_remove: true, protection_reason: "" },
  ];
  mocks.fetch.mockImplementation(async url => url.pathname.endsWith("/managed") ? response({ worktrees: managed }) : snapshot(url));
  try {
    render(<WorktreesTab />); await ready();
    expect(document.querySelectorAll("#worktree-inventory details")).toHaveLength(0);
    const alphaHeader = screen.getByRole("button", { name: /alpha.*1 个工作树/ });
    const betaHeader = screen.getByRole("button", { name: /beta.*1 个工作树/ });
    expect(alphaHeader.getAttribute("aria-expanded")).toBe("true");
    expect(betaHeader.getAttribute("aria-expanded")).toBe("true");

    // Collapse beta group only; alpha remains visible.
    fireEvent.click(betaHeader);
    expect(betaHeader.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("/managed/beta-1")).toBeNull();
    expect(screen.getByText("/managed/alpha-1")).toBeTruthy();
    fireEvent.click(betaHeader);
    expect(screen.getByText("/managed/beta-1")).toBeTruthy();

    // Unlinked tree renders branch label and direct inline icons without expanding details.
    const betaRow = screen.getByRole("group", { name: "/managed/beta-1" });
    expect(within(betaRow).getByText("codex/b1")).toBeTruthy();
    expect(within(betaRow).getByRole("button", { name: "在此工作树中新建聊天" })).toBeTruthy();
    expect(within(betaRow).getByRole("button", { name: "删除" })).toBeTruthy();

    // Linked chats: primary button + extra chats menu, clicking emits conversation.switch without advancing conversationId before server confirmation.
    const alphaRow = screen.getByRole("group", { name: "/managed/alpha-1" });
    fireEvent.click(within(alphaRow).getByRole("button", { name: "Alpha primary chat" }));
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch", conversation_id: "conv-alpha-1" }));
    expect(useAppStore.getState().conversationId).toBe("conv-main");
    expect(useAppStore.getState().pendingConversationSwitchId).toBe("conv-alpha-1");
    expect(toggleSettings).toHaveBeenCalledTimes(1);

    // Extra chat menu entry also uses requestConversationSwitch and clears pending if offline.
    fireEvent.click(within(alphaRow).getByRole("button", { name: "另有 1 个聊天" }));
    const menu = screen.getByRole("menu", { name: "已知聊天" });
    sendMock.mockReturnValueOnce(false);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Alpha secondary chat/ }));
    expect(sendMock).toHaveBeenLastCalledWith(expect.objectContaining({ type: "conversation.switch", conversation_id: "conv-alpha-2" }));
    expect(useAppStore.getState().conversationId).toBe("conv-main");
    expect(useAppStore.getState().pendingConversationSwitchId).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("FE-WORKTREE-PINNED-PROTECTION-HINT: localizes pinned and every protection reason without exposing raw enum codes, keeps button focusable via aria-disabled, and blocks delete POST", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const protectedCases = [
    { reason: "pinned", zh: "要手动删除工作树，请先取消置顶此聊天。自动清理仍然适用。", en: "Unpin this chat to delete the worktree manually. Automatic cleanup still applies." },
    { reason: "repository_not_trusted", zh: "原仓库尚未受信任，无法删除此工作树", en: "The repository must be trusted before this worktree can be deleted" },
    { reason: "loaded_or_running_conversation", zh: "有正在打开或运行中的聊天正在使用此工作树", en: "An open or running chat is using this worktree" },
    { reason: "loaded_workspace", zh: "当前工作区正在使用此工作树", en: "The active workspace is using this worktree" },
    { reason: "live_workspace_resources", zh: "此工作树仍有活动中的终端或资源", en: "This worktree still has active terminals or workspace resources" },
    { reason: "live_agent", zh: "有正在运行的子代理正在使用此工作树", en: "A running subagent is using this worktree" },
  ];
  useAppStore.setState({
    conversations: [{ id: "conv-pin", title: "Pinned chat", updatedAt: "", pinned: true, workspaceRoot: "/wt/pinned", executionCwd: "/wt/pinned" }],
  });
  const managed = protectedCases.map((entry, idx) => ({
    path: `/wt/${entry.reason}`,
    repo_root: "/projects/repo",
    branch: `b-${idx}`,
    pinned: entry.reason === "pinned",
    conversation_ids: entry.reason === "pinned" ? ["conv-pin"] : [],
    can_remove: false,
    protection_reason: entry.reason,
  }));
  mocks.fetch.mockImplementation(async url => url.pathname.endsWith("/managed") ? response({ worktrees: managed }) : snapshot(url));
  try {
    const view = render(<WorktreesTab />); await ready();
    const pinnedRow = screen.getByRole("group", { name: "/wt/pinned" });
    const pinnedChatBtn = within(pinnedRow).getByRole("button", { name: "Pinned chat" });
    const descId = pinnedChatBtn.getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)?.textContent).toBe("要手动删除工作树，请先取消置顶此聊天。自动清理仍然适用。");

    for (const entry of protectedCases) {
      const row = screen.getByRole("group", { name: `/wt/${entry.reason}` });
      const del = within(row).getByRole("button", { name: "删除" });
      expect(del.hasAttribute("disabled")).toBe(false);
      expect(del.getAttribute("aria-disabled")).toBe("true");
      expect(del.getAttribute("title")).toBe(entry.zh);
      expect(del.getAttribute("title")).not.toBe(entry.reason);
      const origMatches = del.matches.bind(del);
      vi.spyOn(del, "matches").mockImplementation(selector => selector === ":focus-visible" || origMatches(selector));
      act(() => del.focus());
      expect(document.activeElement).toBe(del);
      const tip = await screen.findByRole("tooltip");
      expect(tip.textContent).toBe(entry.zh);
      fireEvent.blur(del, { relatedTarget: null });
      fireEvent.click(del);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);

    view.rerender(<LanguageProvider locale="en-US"><WorktreesTab /></LanguageProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toHaveProperty("disabled", false));
    for (const entry of protectedCases) {
      const row = screen.getByRole("group", { name: `/wt/${entry.reason}` });
      const del = within(row).getByRole("button", { name: "Delete" });
      expect(del.getAttribute("title")).toBe(entry.en);
    }
  } finally {
    render(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);
    vi.unstubAllGlobals();
  }
});

it("FE-WORKTREE-DELETE-DIALOG-FOCUS-LOST: restores focus on confirm cancel/Escape/backdrop/failure to opener and on delete success to next, previous, or heading", async () => {
  let current = { ...preferences };
  let trees = [
    { ...managedTree, path: "/managed/t1", branch: "b1" },
    { ...managedTree, path: "/managed/t2", branch: "b2" },
    { ...managedTree, path: "/managed/t3", branch: "b3" },
  ];
  let failRemove = false;
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      if (failRemove) return response({ removed: false, error: "Removal rejected by host" });
      const { path } = JSON.parse(String(init.body));
      trees = trees.filter(item => item.path !== path);
      return response({ removed: true });
    }
    if (url.pathname.endsWith("/managed")) return response({ worktrees: trees });
    return url.pathname === "/api/settings/worktrees" ? response(current) : snapshot(url);
  });
  render(<WorktreesTab />); await ready();

  const deleteButtonFor = (path: string) => within(screen.getByRole("group", { name: path })).getByRole("button", { name: "删除" });

  // 1. Cancel via button, Escape, and backdrop all return focus to original opener after unlocked
  for (const dismiss of ["button", "escape", "backdrop"] as const) {
    const btn = deleteButtonFor("/managed/t2");
    btn.focus();
    fireEvent.click(btn);
    const dialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
    if (dismiss === "button") fireEvent.click(within(dialog).getByRole("button", { name: "取消", exact: true }));
    else if (dismiss === "escape") fireEvent.keyDown(dialog, { key: "Escape" });
    else fireEvent.click(dialog.parentElement!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(deleteButtonFor("/managed/t2").disabled).toBe(false));
    expect(document.activeElement).toBe(deleteButtonFor("/managed/t2"));
  }

  // 2. Delete failure (local changes) preserves row and returns focus to opener
  failRemove = true;
  deleteButtonFor("/managed/t2").focus();
  fireEvent.click(deleteButtonFor("/managed/t2"));
  const dirtyDialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
  fireEvent.click(within(dirtyDialog).getByRole("button", { name: "删除工作树", exact: true }));
  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  await waitFor(() => expect(deleteButtonFor("/managed/t2").disabled).toBe(false));
  expect(document.activeElement).toBe(deleteButtonFor("/managed/t2"));
  failRemove = false;

  // 3. Delete middle row (/managed/t2) -> focuses next row (/managed/t3)
  fireEvent.click(deleteButtonFor("/managed/t2"));
  const delMiddle = await screen.findByRole("dialog", { name: "删除此工作树？" });
  fireEvent.click(within(delMiddle).getByRole("button", { name: "删除工作树", exact: true }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "/managed/t2" })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group", { name: "/managed/t3" })));

  // 4. Direct delete (confirm_before_delete=false) on last row (/managed/t3) -> focuses previous row (/managed/t1)
  current = { ...preferences, confirm_before_delete: false };
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await ready();
  fireEvent.click(deleteButtonFor("/managed/t3"));
  await waitFor(() => expect(screen.queryByRole("group", { name: "/managed/t3" })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group", { name: "/managed/t1" })));

  // 5. Direct delete on final remaining row (/managed/t1) -> focuses inventory heading
  fireEvent.click(deleteButtonFor("/managed/t1"));
  await waitFor(() => expect(screen.queryByRole("group", { name: "/managed/t1" })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-worktree-inventory-heading]")));
});

it("FE-WORKTREE-LINKED-CHAT-MENU-KEYBOARD: focuses first item on open, supports Arrow/Home/End roving focus + scrollIntoView, activates once via Enter/Space, restores trigger focus on Escape, and never steals focus late on deactivate/unmount", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoView,
  });

  const sendMock = vi.spyOn(wsOutbox, "sendClientCommand").mockReturnValue(true);
  const toggleSettings = vi.fn();
  useAppStore.setState({
    conversationId: "conv-main",
    pendingConversationSwitchId: null,
    isConnected: true,
    settingsOpen: true,
    toggleSettings,
    conversations: [
      { id: "conv-main", title: "Main chat", updatedAt: "", workspaceRoot: "/projects/alpha", executionCwd: "/projects/alpha" },
      { id: "conv-1", title: "Primary worktree chat", updatedAt: "", workspaceRoot: "/managed/multi", executionCwd: "/managed/multi" },
      { id: "conv-2", title: "Second linked chat", updatedAt: "", workspaceRoot: "/managed/multi", executionCwd: "/managed/multi" },
      { id: "conv-3", title: "Third linked chat", updatedAt: "", workspaceRoot: "/managed/multi", executionCwd: "/managed/multi" },
      { id: "conv-4", title: "Fourth linked chat", updatedAt: "", workspaceRoot: "/managed/multi", executionCwd: "/managed/multi" },
    ],
  });
  const managed = [
    { path: "/managed/multi", repo_root: "/projects/alpha", branch: "codex/multi", pinned: false, conversation_ids: ["conv-1", "conv-2", "conv-3", "conv-4"], can_remove: true, protection_reason: "" },
  ];
  mocks.fetch.mockImplementation(async url => url.pathname.endsWith("/managed") ? response({ worktrees: managed }) : snapshot(url));

  try {
    const view = render(<WorktreesTab active />); await ready();
    const row = screen.getByRole("group", { name: "/managed/multi" });
    const moreButton = () => within(row).getByRole("button", { name: "另有 3 个聊天" });

    // 1. Open via Enter/Space/ArrowDown -> focuses first menuitem immediately
    for (const openKey of ["Enter", " ", "ArrowDown"] as const) {
      moreButton().focus();
      expect(document.activeElement).toBe(moreButton());
      fireEvent.keyDown(moreButton(), { key: openKey });
      const menu = screen.getByRole("menu", { name: "已知聊天" });
      expect(moreButton().getAttribute("aria-expanded")).toBe("true");
      expect(moreButton().getAttribute("aria-controls")).toBe(menu.id);
      const items = within(menu).getAllByRole("menuitem");
      expect(items.map(el => el.textContent)).toEqual([
        "Second linked chat",
        "Third linked chat",
        "Fourth linked chat",
      ]);
      expect(document.activeElement).toBe(items[0]);

      // Close via Escape -> restores focus to original trigger button
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByRole("menu", { name: "已知聊天" })).toBeNull();
      expect(moreButton().getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(moreButton());
    }

    // 2. Roving focus with ArrowDown, End, Home, ArrowUp + scrollIntoView({ block: "nearest" })
    moreButton().focus();
    fireEvent.keyDown(moreButton(), { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "已知聊天" });
    const items = within(menu).getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);

    scrollIntoView.mockClear();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });

    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });

    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });

    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[0]);

    // Move to second item and activate once with Enter (keyDown + native synthesized click)
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    sendMock.mockClear();
    fireEvent.keyDown(items[1], { key: "Enter" });
    fireEvent.click(items[1]);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch", conversation_id: "conv-3" }));
    expect(useAppStore.getState().conversationId).toBe("conv-main");
    expect(useAppStore.getState().pendingConversationSwitchId).toBe("conv-3");
    expect(screen.queryByRole("menu", { name: "已知聊天" })).toBeNull();

    // 3. Mouse open + keyboard continuation + Space single activation
    fireEvent.click(moreButton());
    const mouseMenu = screen.getByRole("menu", { name: "已知聊天" });
    const mouseItems = within(mouseMenu).getAllByRole("menuitem");
    expect(document.activeElement).toBe(mouseItems[0]);
    fireEvent.keyDown(mouseMenu, { key: "End" });
    expect(document.activeElement).toBe(mouseItems[2]);
    sendMock.mockClear();
    fireEvent.keyDown(mouseItems[2], { key: " " });
    fireEvent.click(mouseItems[2]);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.switch", conversation_id: "conv-4" }));
    expect(screen.queryByRole("menu", { name: "已知聊天" })).toBeNull();

    // 4. Deactivating or unmounting while menu is open closes cleanly without stealing focus late
    const outsideInput = document.createElement("input");
    document.body.appendChild(outsideInput);
    fireEvent.click(moreButton());
    expect(screen.getByRole("menu", { name: "已知聊天" })).toBeTruthy();
    outsideInput.focus();
    view.rerender(<WorktreesTab active={false} />);
    await waitFor(() => expect(screen.queryByRole("menu", { name: "已知聊天" })).toBeNull());
    expect(document.activeElement).toBe(outsideInput);

    view.rerender(<WorktreesTab active />); await ready();
    const reopenedRow = screen.getByRole("group", { name: "/managed/multi" });
    const reopenedButton = within(reopenedRow).getByRole("button", { name: "另有 3 个聊天" });
    fireEvent.click(reopenedButton);
    expect(screen.getByRole("menu", { name: "已知聊天" })).toBeTruthy();
    outsideInput.focus();
    view.unmount();
    expect(screen.queryByRole("menu", { name: "已知聊天" })).toBeNull();
    expect(document.activeElement).toBe(outsideInput);
    outsideInput.remove();
  } finally {
    if (originalScrollIntoView) {
      Object.defineProperty(Element.prototype, "scrollIntoView", {
        configurable: true,
        value: originalScrollIntoView,
      });
    } else {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
    vi.unstubAllGlobals();
  }
});

it("FE-WORKTREE-PREFERENCE-SAVE-ERROR-RAW: shows localized save errors without leaking raw filesystem details and preserves keep_count draft", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  let failPut = true;
  let current = { ...preferences };
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "PUT") {
      if (failPut) return response({ detail: "[Errno 21] Is a directory: '/tmp/minicode-data/worktree-settings.json'" }, 500);
      current = { ...current, ...JSON.parse(init.body) };
      return response(current);
    }
    return url.pathname === "/api/settings/worktrees" ? response(current) : snapshot(url);
  });
  try {
    const view = render(<LanguageProvider locale="zh-CN"><WorktreesTab /></LanguageProvider>); await ready();
    const keepInput = screen.getByRole("spinbutton", { name: "保留的工作树数量" }) as HTMLInputElement;
    fireEvent.change(keepInput, { target: { value: "21" } });
    fireEvent.blur(keepInput);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("无法保存自动删除保留数量。"));
    expect(screen.getByRole("alert").textContent).not.toMatch(/Errno|worktree-settings\.json|Is a directory/i);
    expect(keepInput.value).toBe("21");
    expect(errorSpy).toHaveBeenCalled();

    view.rerender(<LanguageProvider locale="en-US"><WorktreesTab /></LanguageProvider>);
    const enKeepInput = screen.getByRole("spinbutton", { name: "Number of worktrees to keep" }) as HTMLInputElement;
    fireEvent.change(enKeepInput, { target: { value: "22" } });
    fireEvent.blur(enKeepInput);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Failed to save auto-delete limit."));
    expect(screen.getByRole("alert").textContent).not.toMatch(/Errno|worktree-settings\.json|无法保存/i);
    expect(enKeepInput.value).toBe("22");

    failPut = false;
    fireEvent.blur(enKeepInput);
    await waitFor(() => expect(current.keep_count).toBe(22));
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    errorSpy.mockRestore();
  }
});

it("SETTINGS-03: shows dirty worktree badge with uncommitted file counts and forces snapshot-before-force-delete confirmation", async () => {
  const dirtyTree = {
    ...managedTree,
    path: "/managed/dirty-tree",
    has_local_changes: true,
    changed_file_count: 3,
    staged_count: 1,
    unstaged_count: 1,
    untracked_count: 1,
  };
  let trees = [dirtyTree];
  const postBodies: Array<Record<string, unknown>> = [];
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      postBodies.push(JSON.parse(String(init.body)));
      trees = [];
      return response({ removed: true });
    }
    if (url.pathname.endsWith("/managed")) return response({ worktrees: trees });
    return url.pathname === "/api/settings/worktrees"
      ? response({ ...preferences, confirm_before_delete: false })
      : snapshot(url);
  });

  const view = render(<LanguageProvider locale="zh-CN"><WorktreesTab /></LanguageProvider>);
  await ready();

  // Visible dirty badge with count on the row
  const badge = document.querySelector('[data-worktree-dirty="true"]');
  expect(badge?.textContent).toBe("3 项未提交");
  expect(badge?.getAttribute("title")).toContain("已暂存 1");

  // Even when confirm_before_delete=false, dirty worktree must require confirmation with count breakdown & no "don't ask again"
  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));
  const dialog = await screen.findByRole("dialog", { name: "删除此工作树？" });
  expect(within(dialog).getByText(/共 3 项未提交更改/)).toBeTruthy();
  expect(within(dialog).getByText(/先保存恢复快照，再强制删除/)).toBeTruthy();
  expect(within(dialog).queryByRole("checkbox", { name: "不再询问" })).toBeNull();

  // Confirm strictly sends { path, force: true } matching backend extra="forbid" Pydantic schema
  fireEvent.click(within(dialog).getByRole("button", { name: "删除工作树", exact: true }));
  await waitFor(() => expect(screen.queryByText(dirtyTree.path)).toBeNull());
  expect(postBodies).toEqual([{ path: "/managed/dirty-tree", force: true }]);

  view.unmount();
});

it("W10CHK-03 / W10FW12B-01: loads, updates, and isolates worktrees per selected remote host via settingsRequest without stale-host leakage", async () => {
  const openConnection = vi.fn(async () => {});
  let resolveSlowLocalManaged!: (val: unknown) => void;
  const slowLocalManaged = new Promise(resolve => { resolveSlowLocalManaged = resolve; });
  const remoteTree = { ...managedTree, path: "/remote/wt/dev-tree", repo_root: "/remote/repo", branch: "feat/remote" };
  let remotePrefs = { ...preferences, worktree_root: "/remote/wt", default_worktree_root: "/remote/wt", keep_count: 9 };
  const proxyCalls: Array<[string, string, unknown]> = [];
  const settingsProxy = vi.fn(async (targetHost: string, action: string, payload?: unknown) => {
    proxyCalls.push([targetHost, action, payload]);
    if (targetHost === "local") {
      if (action === "read-worktrees-managed") return slowLocalManaged;
      if (action === "read-worktrees-repositories") return { repositories: [] };
      return preferences;
    }
    if (action === "read-worktrees") return remotePrefs;
    if (action === "read-worktrees-managed") return { worktrees: [remoteTree] };
    if (action === "read-worktrees-repositories") return { repositories: [] };
    if (action === "update-worktrees") {
      remotePrefs = { ...remotePrefs, ...(payload as Partial<typeof preferences>) };
      return remotePrefs;
    }
    if (action === "remove-worktree") return { removed: true };
    throw new Error(`Unexpected action ${action}`);
  });

  const prevRuntime = window.__MINICODE_RUNTIME__;
  const prevHosts = useSettingsHostStore.getState();
  const localHost = { id: "local", displayName: "Local", kind: "local" as const };
  const remoteHost = { id: "ssh:dev-box", displayName: "Dev Box", kind: "ssh" as const };
  window.__MINICODE_RUNTIME__ = {
    ...(prevRuntime ?? {}),
    desktop: {
      ...(prevRuntime?.desktop ?? {}),
      settings: { listHosts: async () => [localHost, remoteHost], request: settingsProxy },
      connections: { open: openConnection, onChanged: () => () => {} },
    },
  } as never;
  useSettingsHostStore.setState({ hosts: [localHost, remoteHost], selectedHostId: "local", error: "" });
  try {
    render(<LanguageProvider locale="zh-CN"><WorktreesTab /></LanguageProvider>);
    await waitFor(() => expect(proxyCalls.some(([h, a]) => h === "local" && a === "read-worktrees-managed")).toBe(true));

    // Switch to remote host while local read is still pending -> remote host loads via settingsRequest
    act(() => useSettingsHostStore.getState().selectHost("ssh:dev-box"));
    expect(await screen.findByTestId("worktrees-remote-host-banner")).toBeTruthy();
    expect(await screen.findByText("/remote/wt/dev-tree")).toBeTruthy();

    // Late local response must NOT overwrite remote host state
    await act(async () => { resolveSlowLocalManaged({ worktrees: [{ ...managedTree, path: "/stale/local/tree" }] }); });
    expect(screen.queryByText("/stale/local/tree")).toBeNull();
    expect(screen.getByText("/remote/wt/dev-tree")).toBeTruthy();

    // Remote write goes through settingsRequest("ssh:dev-box", "update-worktrees", ...)
    fireEvent.click(toggle());
    await waitFor(() => expect(remotePrefs.upstream_refresh_mode).toBe("best-effort"));
    expect(proxyCalls.some(([h, a]) => h === "ssh:dev-box" && a === "update-worktrees")).toBe(true);

    // Starting a local-window chat on a remote host worktree stays disabled, while remote window handoff works
    expect(screen.getByRole("button", { name: "在此工作树中新建聊天" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "打开 Dev Box 窗口" }));
    await waitFor(() => expect(openConnection).toHaveBeenCalledExactlyOnceWith("ssh:dev-box"));
  } finally {
    useSettingsHostStore.setState(prevHosts);
    window.__MINICODE_RUNTIME__ = prevRuntime;
  }
});

it("W10APP-13: renders keepCount totalLimitHint and granular prune-protection reason badges", async () => {
  mocks.fetch.mockImplementation(async (input: URL | string) => {
    const url = typeof input === "string" ? new URL(input) : input;
    if (url.pathname.endsWith("/managed")) {
      return response({
        worktrees: [
          { ...managedTree, path: "C:/wt/not-prunable", can_remove: false, protection_reason: "checkout-not-prunable" },
          { ...managedTree, path: "C:/wt/index-locked", can_remove: false, protection_reason: "index-locked" },
          { ...managedTree, path: "C:/wt/uncommitted", can_remove: false, protection_reason: "uncommitted-changes" },
          { ...managedTree, path: "C:/wt/snap-failed", can_remove: false, protection_reason: "snapshot-failed" },
        ],
      });
    }
    return snapshot(url);
  });
  render(<WorktreesTab active />);
  await ready();
  expect(screen.getByText("关联到现有聊天的工作树会计入此上限，但 MiniCode 会保留它们。超过上限时，MiniCode 会移除可以安全归档的最旧工作树。")).toBeTruthy();
  expect(screen.getByRole("spinbutton", { name: "保留的工作树数量" })).toHaveProperty("value", "15");
  expect(document.querySelector('[data-worktree-prune-reason="checkout-not-prunable"]')).toBeTruthy();
  expect(document.querySelector('[data-worktree-prune-reason="index-locked"]')).toBeTruthy();
  expect(document.querySelector('[data-worktree-prune-reason="uncommitted-changes"]')).toBeTruthy();
  expect(document.querySelector('[data-worktree-prune-reason="snapshot-failed"]')).toBeTruthy();
});
