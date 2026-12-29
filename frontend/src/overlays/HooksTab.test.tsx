/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HooksTab } from "./HooksTab";
import { ComposerHookReview } from "../composer/ComposerHookReview";
import { useAppStore } from "../stores";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), openTarget: vi.fn() }));
// These existing cases isolate hook read/write, trust, host and draft races.
// The actual project-registry -> roots -> HooksTab path is exercised separately.
vi.mock("../hooks/useSettingsProjectRoots", () => ({ useSettingsProjectRoots: () => ({
  roots: ["C:/project-A"], loading: false, error: "",
}) }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(),
  apiBase: () => "http://hooks.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch }));

vi.mock("../desktop/runtime", async original => ({ ...await original<typeof import("../desktop/runtime")>(), openManagedSettingsTarget: mocks.openTarget }));

const hook = { key: "user:pre_tool_use:0", event: "pre_tool_use", handler_type: "command", matcher: "*", command: "node hook.js",
  prompt: null, url: null, source_path: "C:/settings.json", source: "user", plugin_id: null, enabled: true, is_managed: false,
  current_hash: "trusted-hash", trust_status: "trusted", timeout_seconds: 30 };
const snapshot = (enabled = true) => ({ hooks: [{ ...hook, enabled }], warnings: [] });
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const deferred = () => { let resolve!: (value: Response) => void; const promise = new Promise<Response>(done => { resolve = done; }); return { promise, resolve }; };
const refresh = () => screen.getByRole("button", { name: "重新加载钩子" });
const toggle = () => screen.getByRole("switch", { name: "pre_tool_use: node hook.js" });
const openSource = async (name = "用户配置") => { fireEvent.click(await screen.findByRole("button", { name, exact: true })); return screen.findByRole("dialog", { name }); };

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.openTarget.mockReset();
  useAppStore.setState({ draft: "Keep authored draft", workingDirectory: "C:/project-A" });
});
afterEach(cleanup);

it.each([false, true])("keeps committed hook state after a prior refresh settles (read fails=%s)", async failRead => {
  const oldRead = deferred();
  let reads = 0;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT" ? response(snapshot(false))
    : ++reads === 1 ? response(snapshot()) : oldRead.promise);
  const view = render(<HooksTab />);
  await openSource();
  const details = screen.getByRole("button", { name: "钩子 1" });
  fireEvent.click(details);
  fireEvent.click(refresh());
  const signal = mocks.fetch.mock.calls[1][1].signal as AbortSignal;
  expect(refresh()).toHaveProperty("disabled", true);
  fireEvent.click(toggle());
  expect(signal.aborted).toBe(true);
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
  await act(async () => oldRead.resolve(failRead ? response({ detail: "Obsolete refresh failure" }, 503) : response(snapshot())));
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(toggle()).toHaveProperty("disabled", false);
  expect(refresh()).toHaveProperty("disabled", false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "钩子 1" })).toBe(details);
  expect(details.getAttribute("aria-expanded")).toBe("true");
  expect(useAppStore.getState().draft).toBe("Keep authored draft");
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(JSON.parse(mocks.fetch.mock.calls[2][1].body)).toEqual({ cwds: ["C:/project-A"], updates: [{ key: hook.key, enabled: false }] });
});

it.each([false, true])("retires the read started when a pending save's hidden page reopens (read fails=%s)", async failRead => {
  const write = deferred(), reopenedRead = deferred();
  let reads = 0;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT" ? write.promise
    : ++reads === 1 ? response(snapshot()) : reopenedRead.promise);
  const view = render(<HooksTab />);
  await openSource();
  fireEvent.click(toggle());
  view.rerender(<HooksTab active={false} />);
  act(() => useAppStore.setState({ workingDirectory: "C:/project-B" }));
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  view.rerender(<HooksTab active />);
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(toggle()).toHaveProperty("disabled", true);
  const signal = mocks.fetch.mock.calls[2][1].signal as AbortSignal;
  await act(async () => write.resolve(response(snapshot(false))));
  expect(signal.aborted).toBe(true);
  await act(async () => reopenedRead.resolve(failRead ? response({ detail: "Old reopened read failed" }, 503) : response(snapshot())));
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(toggle()).toHaveProperty("disabled", false);
  expect(refresh()).toHaveProperty("disabled", false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState().draft).toBe("Keep authored draft");
});

it("retains an actual write failure and permits a fresh read after cancelling overlapping refresh work", async () => {
  const oldRead = deferred();
  let reads = 0;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT" ? response({ detail: "Hook config is read-only" }, 403)
    : ++reads === 2 ? oldRead.promise : response(snapshot()));
  render(<HooksTab />);
  await openSource();
  fireEvent.click(refresh());
  fireEvent.click(toggle());
  expect((await screen.findByRole("alert")).textContent).toBe("Error: Hook config is read-only");
  await act(async () => oldRead.resolve(response({ detail: "Obsolete read error" }, 503)));
  expect(screen.getByRole("alert").textContent).toBe("Error: Hook config is read-only");
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(refresh()).toHaveProperty("disabled", false);
  fireEvent.click(refresh());
  await waitFor(() => expect(refresh()).toHaveProperty("disabled", false));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(mocks.fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
});

it.each([false, true])("settles a reopened read error with the subsequent write outcome (write fails=%s)", async failWrite => {
  const write = deferred(), reopenedRead = deferred();
  let reads = 0;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "PUT" ? write.promise
    : ++reads === 1 ? response(snapshot()) : reopenedRead.promise);
  const view = render(<HooksTab />);
  await openSource();
  fireEvent.click(toggle());
  view.rerender(<HooksTab active={false} />);
  view.rerender(<HooksTab active />);
  await act(async () => reopenedRead.resolve(response({ detail: "Refresh failed during save" }, 503)));
  expect(screen.getByRole("alert").textContent).toBe("Error: Refresh failed during save");
  expect(toggle()).toHaveProperty("disabled", true);
  await act(async () => write.resolve(failWrite ? response({ detail: "Hook config write failed" }, 403) : response(snapshot(false))));
  if (failWrite) expect(screen.getByRole("alert").textContent).toBe("Error: Hook config write failed");
  else expect(screen.queryByRole("alert")).toBeNull();
  expect(toggle().getAttribute("aria-checked")).toBe(String(failWrite));
  expect(toggle()).toHaveProperty("disabled", false);
  expect(refresh()).toHaveProperty("disabled", false);
  expect(useAppStore.getState().draft).toBe("Keep authored draft");
});

it("keeps hidden pages idle and ignores their late load while reading afresh on return", async () => {
  const oldRead = deferred();
  mocks.fetch.mockResolvedValueOnce(response(snapshot())).mockReturnValueOnce(oldRead.promise).mockResolvedValue(response(snapshot(false)));
  const view = render(<HooksTab active={false} />);
  expect(mocks.fetch).not.toHaveBeenCalled();
  view.rerender(<HooksTab active />);
  await openSource();
  fireEvent.click(refresh());
  const signal = mocks.fetch.mock.calls[1][1].signal as AbortSignal;
  view.rerender(<HooksTab active={false} />);
  expect(signal.aborted).toBe(true);
  await act(async () => oldRead.resolve(response(snapshot(false))));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<HooksTab active />);
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
});


it("groups sources, scopes trust-all to its dialog and displays untrusted hooks as off", async () => {
  const initial = { hooks: [
    { ...hook, trust_status: "untrusted" },
    { ...hook, key: "plugin-hook", source: "plugin", plugin_id: "example@bundled", trust_status: "modified" },
    { ...hook, key: "managed-hook", source: "policy", is_managed: true, enabled: false },
  ], warnings: [] };
  mocks.fetch.mockImplementation(async (_url, init) => response(init?.method === "PUT" ? { ...initial, hooks: initial.hooks.map(item => item.key === hook.key ? { ...item, trust_status: "trusted" } : item) } : initial));
  render(<HooksTab />);
  await screen.findByRole("button", { name: "用户配置", exact: true });
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByRole("button", { name: "example", exact: true })).toBeTruthy();
  const dialog = await openSource();
  expect(within(dialog).getByRole("region", { name: "PreToolUse" })).toBeTruthy();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(toggle()).toHaveProperty("disabled", true);
  fireEvent.click(within(dialog).getByRole("button", { name: "全部信任" }));
  await waitFor(() => expect(toggle()).toHaveProperty("disabled", false));
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  const write = mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(JSON.parse(write[1].body).updates).toEqual([{ key: hook.key, trusted_hash: hook.current_hash }]);
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
  await openSource("管理员");
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(toggle()).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: "全部信任" })).toBeNull();
  expect(screen.queryByRole("button", { name: "打开配置文件" })).toBeNull();
});

it("restores source focus after Escape and preserves other source disclosure isolation", async () => {
  mocks.fetch.mockResolvedValue(response({ hooks: [hook, { ...hook, key: "project-hook", source: "project", source_path: "C:/project-A/.minicode/settings.json", status_message: "Check project policy" }], warnings: [] }));
  render(<HooksTab />);
  const trigger = await screen.findByRole("button", { name: "用户配置", exact: true });
  trigger.focus();
  await openSource();
  fireEvent.click(screen.getByRole("button", { name: "钩子 1" }));
  expect(screen.getByText(hook.command)).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  await openSource("project-A");
  expect(screen.getByRole("button", { name: "1 - Check project policy" }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(hook.command)).toBeNull();
});


it("keeps per-event expansion and opens only the registered hook target", async () => {
  mocks.fetch.mockResolvedValue(response({ hooks: [hook, { ...hook, key: "second-event", event: "post_tool_use", command: "echo after", status_message: "After tools" }], warnings: [] }));
  render(<HooksTab />);
  const dialog = await openSource();
  const firstEvent = within(dialog).getByRole("region", { name: "PreToolUse" });
  const secondEvent = within(dialog).getByRole("region", { name: "PostToolUse" });
  fireEvent.click(within(firstEvent).getByRole("button", { name: "钩子 1" }));
  fireEvent.click(within(secondEvent).getByRole("button", { name: "1 - After tools" }));
  expect(within(firstEvent).getByText(hook.command)).toBeTruthy();
  expect(within(secondEvent).getByText("echo after")).toBeTruthy();
  fireEvent.click(within(firstEvent).getByRole("button", { name: "打开配置文件" }));
  expect(mocks.openTarget).toHaveBeenCalledWith({ kind: "hook", hookKey: hook.key, hostId: "local" });
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
});

it.each(["prompt", "agent"])("shows the full %s hook prompt for review before trusting it", async handlerType => {
  const prompt = "Review the proposed tool call.\nPreserve <user_input> literally and check the workspace.";
  mocks.fetch.mockResolvedValue(response({ hooks: [{ ...hook, handler_type: handlerType, command: null, prompt, trust_status: "untrusted" }], warnings: [] }));
  render(<HooksTab />);
  const dialog = await openSource();
  expect(within(dialog).queryByText(prompt, { normalizer: value => value })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "钩子 1" }));
  expect(within(dialog).getByText(prompt, { normalizer: value => value }).textContent).toBe(prompt);
  expect(within(dialog).getByRole("switch")).toHaveProperty("disabled", true);
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
});

it("shows the complete MCP input alongside its server and tool before trusting it", async () => {
  const input = { path: "C:/project-A/report.json", options: { overwrite: false, fields: ["summary", "warnings"] } };
  mocks.fetch.mockResolvedValue(response({ hooks: [{ ...hook, handler_type: "mcp_tool", command: null, server: "review-server", tool: "inspect_changes", input, trust_status: "modified" }], warnings: [] }));
  render(<HooksTab />);
  const dialog = await openSource();
  fireEvent.click(within(dialog).getByRole("button", { name: "钩子 1" }));
  expect(within(dialog).getByText("review-server")).toBeTruthy();
  expect(within(dialog).getByText("inspect_changes")).toBeTruthy();
  expect(within(dialog).getByText(JSON.stringify(input, null, 2), { normalizer: value => value }).textContent).toBe(JSON.stringify(input, null, 2));
  expect(within(dialog).getByRole("switch")).toHaveProperty("disabled", true);
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
});

it("scopes hook load warnings and errors into source rows, collapsible detail banners, and Unknown source", async () => {
  const diagnosticSnapshot = {
    hooks: [{ ...hook, trust_status: "untrusted" }],
    warnings: ["Invalid hook handler skipped"],
    errors: [{ path: "/repo/.minicode/hooks.json", message: "invalid JSON: Expecting value" }],
    entries: [
      {
        source: "user",
        hooks: [{ ...hook, trust_status: "untrusted" }],
        warnings: ["Invalid hook handler skipped"],
        errors: [],
      },
      {
        source: "project",
        cwd: "/repo",
        hooks: [],
        warnings: [],
        errors: [{ path: "/repo/.minicode/hooks.json", message: "invalid JSON: Expecting value" }],
      },
    ],
  };
  let call = 0;
  mocks.fetch.mockImplementation(async () => response(++call === 1 ? diagnosticSnapshot : { hooks: [], warnings: [], errors: [], entries: [] }));
  render(<HooksTab />);

  // Source rows show per-source issue + review badges without flat top-level warning paragraphs.
  const userRow = await screen.findByRole("button", { name: "用户配置", exact: true });
  expect(within(userRow).getByText("1 个问题 · 1 项待审核")).toBeTruthy();
  expect(document.querySelector(".settings-hooks-warning")).toBeNull();
  expect(screen.queryByText("未找到钩子")).toBeNull();

  // Diagnostic-only entry merges into "未知来源" under "其他来源".
  const unknownRow = screen.getByRole("button", { name: "未知来源", exact: true });
  expect(within(unknownRow).getByText("0 个钩子")).toBeTruthy();
  expect(within(unknownRow).getByText("1 个问题")).toBeTruthy();

  // Opening User config shows collapsed-by-default collapsible issues box that expands to show warnings.
  const userDialog = await openSource("用户配置");
  const userIssuesToggle = within(userDialog).getByRole("button", { name: "此源有 1 个钩子加载问题" });
  expect(userIssuesToggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(userDialog).queryByText("Invalid hook handler skipped")).toBeNull();
  fireEvent.click(userIssuesToggle);
  expect(userIssuesToggle.getAttribute("aria-expanded")).toBe("true");
  expect(within(userDialog).getByText("Invalid hook handler skipped")).toBeTruthy();
  fireEvent.click(within(userDialog).getByRole("button", { name: "关闭" }));

  // Switching to "未知来源" resets expansion to collapsed, omits event cards, and reveals path: message on expand.
  const unknownDialog = await openSource("未知来源");
  expect(within(unknownDialog).getByText("全部项目")).toBeTruthy();
  expect(within(unknownDialog).queryByRole("region")).toBeNull();
  const unknownIssuesToggle = within(unknownDialog).getByRole("button", { name: "此源有 1 个钩子加载问题" });
  expect(unknownIssuesToggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(unknownIssuesToggle);
  expect(within(unknownDialog).getByText("/repo/.minicode/hooks.json: invalid JSON: Expecting value")).toBeTruthy();

  // Refreshing after diagnostics are fixed closes the vanished "未知来源" dialog cleanly and shows empty state.
  fireEvent.click(refresh());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText("未找到钩子")).toBeTruthy();
  expect(screen.getByText("已配置的钩子将显示在此处")).toBeTruthy();
});

it("clears stale host snapshot on host switch, blocks cross-host late writes, and passes hostId when opening hook config", async () => {
  const { useSettingsHostStore } = await import("../hooks/useSettingsHost");
  const remoteHost = { id: "ssh:dev-box", displayName: "Dev Box", kind: "ssh" as const };
  const localHost = { id: "local", displayName: "Local", kind: "local" as const };
  const remoteHook = { ...hook, key: "remote:pre_tool_use:0", command: "python remote_hook.py", source_path: "/srv/remote/hooks.json" };
  let resolveLocalWrite!: (value: unknown) => void;
  let resolveRemoteRead!: (value: unknown) => void;
  const settingsReq = vi.fn((hostId: string, action: string) => {
    if (hostId === "local" && action === "read-hooks") return Promise.resolve(snapshot(true));
    if (hostId === "local" && action === "update-hooks") return new Promise(resolve => { resolveLocalWrite = resolve; });
    if (hostId === "ssh:dev-box" && action === "read-hooks") return new Promise(resolve => { resolveRemoteRead = resolve; });
    return Promise.resolve({ hooks: [], warnings: [] });
  });
  const prevRuntime = window.__MINICODE_RUNTIME__;
  window.__MINICODE_RUNTIME__ = {
    desktop: {
      settings: {
        listHosts: async () => [localHost, remoteHost],
        request: settingsReq,
        openTarget: mocks.openTarget,
      },
    } as never,
  };
  useSettingsHostStore.setState({ hosts: [localHost, remoteHost], selectedHostId: "local", error: "" });
  try {
    render(<HooksTab />);
    await openSource();
    // Trigger an in-flight write on local host, then switch to remote host before it settles.
    fireEvent.click(toggle());
    expect(settingsReq).toHaveBeenCalledWith("local", "update-hooks", expect.any(Object));

    act(() => useSettingsHostStore.getState().selectHost("ssh:dev-box"));
    // Old local dialog and source rows disappear immediately while remote is loading.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "用户配置", exact: true })).toBeNull();
    expect(screen.getByTestId("hooks-remote-host-banner")).toBeTruthy();

    // Settling the obsolete local write must NOT pollute the remote host view.
    await act(async () => resolveLocalWrite(snapshot(false)));
    expect(screen.queryByRole("button", { name: "用户配置", exact: true })).toBeNull();

    // Settling the remote read displays only the remote hook and passes hostId when opening config.
    await act(async () => resolveRemoteRead({ hooks: [remoteHook], warnings: [] }));
    const remoteDialog = await openSource("用户配置");
    mocks.openTarget.mockRejectedValueOnce(new Error("Remote settings paths cannot be opened by the local file manager."));
    fireEvent.click(within(remoteDialog).getByRole("button", { name: "打开配置文件" }));
    expect(mocks.openTarget).toHaveBeenCalledWith({ kind: "hook", hookKey: remoteHook.key, hostId: "ssh:dev-box" });
    expect((await within(remoteDialog).findByRole("alert")).textContent).toContain("远程主机");
  } finally {
    cleanup();
    window.__MINICODE_RUNTIME__ = prevRuntime;
    useSettingsHostStore.setState({ hosts: [localHost], selectedHostId: "local", error: "" });
  }
});

it("renders ComposerHookReview with pending count, config-layer warning, single/all allow, and settings navigation (W11UI-10)", async () => {
  const pendingHooks = [
    {
      ...hook,
      key: "project:pre_tool_use:0",
      event: "pre_tool_use",
      command: "npm run lint",
      source: "project",
      source_path: "C:/project-A/.minicode/hooks.json",
      current_hash: "hash-a",
      trust_status: "untrusted",
      enabled: true,
    },
    {
      ...hook,
      key: "project:session_start:1",
      event: "session_start",
      command: "echo hello",
      source: "project",
      source_path: "C:/project-A/.minicode/hooks.json",
      current_hash: "hash-b",
      trust_status: "modified",
      enabled: true,
    },
  ];
  mocks.fetch.mockImplementation(async (url, init) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      const approvedKeys = new Set(body.updates.map((u: { key: string }) => u.key));
      return response({
        hooks: pendingHooks.map((item) =>
          approvedKeys.has(item.key) ? { ...item, trust_status: "trusted", enabled: true } : item,
        ),
        warnings: ["Managed config layer overrides workspace hooks"],
      });
    }
    expect(String(url)).toContain("workspace_root=C%3A%2Fproject-A");
    return response({ hooks: pendingHooks, warnings: ["Managed config layer overrides workspace hooks"] });
  });

  useAppStore.setState({ isConnected: true, workingDirectory: "C:/project-A", settingsOpen: false, settingsTab: "general" });
  render(<ComposerHookReview />);
  expect((await screen.findByRole("button", { name: "审查钩子" })).getAttribute("aria-description")).toBe("审查钩子 · 2 个待批准");

  fireEvent.click(screen.getByRole("button", { name: "审查钩子" }));
  const dialog = screen.getByRole("dialog", { name: "审查钩子" });
  expect(dialog.getAttribute("data-composer-overlay")).toBe("true");
  expect(within(dialog).getByTestId("composer-hooks-override-warning").textContent).toContain("Managed config layer");
  fireEvent.click(within(dialog).getAllByRole("button", { name: "详情" })[0]);
  expect(within(dialog).getByText("npm run lint")).toBeTruthy();

  // Navigate to Settings -> Hooks
  fireEvent.click(within(dialog).getByRole("button", { name: "设置" }));
  expect(useAppStore.getState().settingsOpen).toBe(true);
  expect(useAppStore.getState().settingsTab).toBe("hooks");

  // Reopen dialog and allow all pending hooks
  fireEvent.click(screen.getByRole("button", { name: "审查钩子" }));
  fireEvent.click(screen.getByRole("button", { name: "全部允许" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "审查钩子" })).toBeNull());
  const putCall = mocks.fetch.mock.calls.find(([, init]) => init?.method === "PUT");
  expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({
    workspace_root: "C:/project-A",
    updates: [
      { key: "project:pre_tool_use:0", trusted_hash: "hash-a" },
      { key: "project:session_start:1", trusted_hash: "hash-b" },
    ],
  });
});

it("W11SET-09: surfaces trust.overridden warning when another configuration layer overrides a hook", async () => {
  const untrustedHook = {
    ...hook,
    key: "project:pre_tool_use:0",
    source: "project",
    source_path: "/repo/my-project/.minicode/hooks.json",
    trust_status: "untrusted",
  };
  mocks.fetch
    .mockResolvedValueOnce(response({ hooks: [untrustedHook], warnings: [], errors: [] }))
    .mockResolvedValueOnce(response({ hooks: [untrustedHook], warnings: [], errors: [], trust_overridden: true }));
  render(<HooksTab />);
  fireEvent.click(await screen.findByRole("button", { name: "my-project", exact: true }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "信任", exact: true }));
  expect((await within(dialog).findByTestId("hooks-trust-overridden-banner")).textContent).toContain("另一配置层覆盖");
});

it("B39-W4: renders 49173 postCompact, permissionRequest, agentHandler, and switch tooltip messages", async () => {
  mocks.fetch.mockResolvedValueOnce(response({
    hooks: [
      { ...hook, key: "pc", event: "post_compact", handler_type: "agent", command: null, prompt: "Summarize after compact", trust_status: "untrusted" },
      { ...hook, key: "pr", event: "permission_request", handler_type: "command", command: "echo approve", trust_status: "trusted", is_managed: true, source: "admin" },
    ],
    warnings: [],
    errors: [],
  }));
  render(<HooksTab />);
  const userDialog = await openSource("用户配置");
  const pcRegion = within(userDialog).getByRole("region", { name: "PostCompact" });
  expect(within(pcRegion).getByText("在压缩对话后")).toBeTruthy();
  fireEvent.click(within(pcRegion).getByRole("button", { name: "钩子 1" }));
  expect(within(pcRegion).getByText("智能体")).toBeTruthy();
  expect(within(pcRegion).getByRole("switch").getAttribute("title")).toBe("钩子在标记为可信之前保持禁用");
  expect(within(pcRegion).getByRole("button", { name: "打开配置文件" })).toBeTruthy();
  fireEvent.click(within(userDialog).getByRole("button", { name: "关闭" }));

  const adminDialog = await openSource("管理员");
  const prRegion = within(adminDialog).getByRole("region", { name: "PermissionRequest" });
  expect(within(prRegion).getByText("当请求权限时")).toBeTruthy();
  expect(within(prRegion).getByRole("switch").getAttribute("title")).toBe("受管理的钩子始终处于开启状态");
  expect(within(prRegion).queryByRole("button", { name: "打开配置文件" })).toBeNull();
});

