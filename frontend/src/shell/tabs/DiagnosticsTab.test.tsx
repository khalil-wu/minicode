/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../i18n";
import { useAppStore } from "../../stores";
import { DiagnosticsTab } from "./DiagnosticsTab";

const { diagnose } = vi.hoisted(() => ({ diagnose: vi.fn() }));
vi.mock("../../protocol/api", () => ({ apiBase: () => "http://diagnosis.test", authHeaders: () => ({}), errorMessageFromResponseText: (text: string) => text, fetchWithTimeout: diagnose }));
vi.mock("../../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../../desktop/runtime", () => ({ desktop: () => undefined, isDesktop: () => false, runtime: () => null }));
beforeEach(() => { vi.clearAllMocks(); useAppStore.setState({ isConnected: true, connectionPhase: "connected", connectionError: null, mcpServers: [], runtimeCapabilities: null, settingsOpen: false, currentModel: "model", terminalSessions: [] }); });
afterEach(cleanup);
const payload = (mcp: unknown[] = [], withSandbox = true) => ({ backend: { status: "ok" }, llm: { active_model: "model" }, mcp,
  capabilities: { tools: [], commands: [], skills: [], permission: withSandbox ? { sandbox_status: { probe_status: "ready", backend_available: true } } : undefined } });

it("shows the failed conversation connection even while HTTP diagnosis succeeds", async () => {
  useAppStore.setState({ isConnected: false, connectionPhase: "failed", connectionError: "会话连接中断" });
  diagnose.mockResolvedValue({ ok: true, json: async () => payload() });
  const { sendClientCommand } = await import("../../protocol/ws-outbox");
  render(<DiagnosticsTab />);
  expect(await screen.findByText("连接失败")).toBeTruthy();
  await waitFor(() => expect(diagnose).toHaveBeenCalled());
  expect(screen.getByText("会话连接中断")).toBeTruthy();
  expect(screen.queryByText("当前已检测组件运行正常。")).toBeNull();
  expect(sendClientCommand).not.toHaveBeenCalled();
});

it("uses live MCP lifecycle errors over stale healthy doctor entries", async () => {
  useAppStore.setState({ mcpServers: [{ name: "live", status: "connected", phase: "expired", lastError: "登录已过期" }] });
  diagnose.mockResolvedValue({ ok: true, json: async () => payload([{ name: "live", status: "connected" }]) });
  render(<DiagnosticsTab />);
  expect(await screen.findByText("1 项需要处理")).toBeTruthy();
  expect(screen.getByText("MCP · live")).toBeTruthy();
  expect(screen.getByText("登录已过期")).toBeTruthy();
});

it("reports MCP faults despite a successful backend response and links to its configuration", async () => {
  diagnose.mockResolvedValue({ ok: true, json: async () => payload([{ name: "broken", status: "error", error: "connection refused" }]) });
  render(<DiagnosticsTab />);
  expect(await screen.findByText("1 项需要处理")).toBeTruthy();
  expect(screen.getByText("MCP · broken")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "打开 MCP 设置" }));
  expect(useAppStore.getState().settingsTab).toBe("connectors");
  expect(useAppStore.getState().settingsOpen).toBe(true);
});

it("keeps missing detection data unknown and raw capability details collapsed", async () => {
  diagnose.mockResolvedValue({ ok: true, json: async () => payload([], false) });
  render(<DiagnosticsTab />);
  expect(await screen.findByText("状态未知")).toBeTruthy();
  expect(screen.getByText("展开运行能力和原始诊断").closest("details")?.open).toBe(false);
});

it("recomputes the summary when refreshing a fixed component", async () => {
  diagnose.mockResolvedValueOnce({ ok: true, json: async () => payload([{ name: "fixed", status: "error", error: "failed" }]) })
    .mockResolvedValue({ ok: true, json: async () => payload([{ name: "fixed", status: "connected" }]) });
  render(<DiagnosticsTab />);
  await screen.findByText("1 项需要处理");
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(screen.queryByText("1 项需要处理")).toBeNull());
  expect(await screen.findByText("当前已检测组件运行正常。")).toBeTruthy();
});

it("keeps the newest diagnosis when refresh responses arrive in reverse order", async () => {
  let finishOld!: (value: unknown) => void;
  diagnose.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }))
    .mockResolvedValue({ ok: true, json: async () => payload([{ name: "latest", status: "connected" }]) });
  render(<DiagnosticsTab />);
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(await screen.findByText("当前已检测组件运行正常。")).toBeTruthy();
  await act(async () => finishOld({ ok: true, json: async () => payload([{ name: "stale", status: "error", error: "old" }]) }));
  expect(screen.queryByText("MCP · stale")).toBeNull();
  expect(screen.getByText("当前已检测组件运行正常。")).toBeTruthy();
});

it("does not apply another workspace's doctor projection to the current project", async () => {
  useAppStore.setState({ workingDirectory: "C:/current-project", workspaceGit: { branch: "current-branch", currentPath: "C:/current-project", modified: [], staged: [], untracked: [] } });
  diagnose.mockResolvedValue({ ok: true, json: async () => ({ ...payload([{ name: "foreign", status: "error", error: "old" }]),
    workspace: { root: "C:/foreign-project", writable: false }, git: { branch: "foreign-branch" } }) });
  render(<DiagnosticsTab />);
  await waitFor(() => expect(diagnose).toHaveBeenCalled());
  expect(await screen.findByText("current-project")).toBeTruthy();
  expect(screen.getByText("current-branch")).toBeTruthy();
  expect(screen.queryByText("foreign-project")).toBeNull();
  expect(screen.queryByText("MCP · foreign")).toBeNull();
  expect(screen.queryByText("工作区需要处理")).toBeNull();
});

it("localizes healthy diagnostics, multi-issue controls/navigation, HTTP errors, offline state, and live en<->zh switching without extra fetches or losing expansion/draft", async () => {
  const { sendClientCommand } = await import("../../protocol/ws-outbox");
  useAppStore.setState({
    isConnected: true,
    connectionPhase: "connected",
    workingDirectory: "/work/alpha-repo",
    workspaceGit: { branch: "feat/i18n", currentPath: "/work/alpha-repo", modified: [], staged: [], untracked: [] },
    currentModel: "gpt-audit",
    draft: "KEEP_DIAGNOSTICS_LOCALE_DRAFT",
    modelsOpen: false,
    settingsOpen: false,
    settingsTab: "general",
  });

  diagnose.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      backend: { status: "ok", active_sessions: 2 },
      llm: { provider: "custom", active_model: "gpt-audit" },
      mcp: [],
      workspace: { root: "/work/alpha-repo", exists: true, writable: true },
      capabilities: {
        tools: [{ name: "read_file" }],
        commands: [{ name: "/compact" }],
        skills: [{ name: "verify" }],
        summary: { tools_total: 1, direct_tools: 1, mcp_proxy_tools: 1, skill_catalog: true, mcp_resource_bridge: true, deferred_bridge: false },
        permission: { sandbox_status: { probe_status: "ready", backend: "seatbelt", backend_available: true, filesystem_isolated: true, network_isolated: true, deny_read_isolated: false, fail_closed: false, unavailable_action: "none" } },
      },
    }),
  });

  const view = render(<LanguageProvider locale="en-US"><DiagnosticsTab /></LanguageProvider>);
  expect(await screen.findByText("All checked components are healthy.")).toBeTruthy();
  expect(screen.getByText("Run diagnostics")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  expect(screen.getAllByText("OK").length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("0 sessions")).toBeTruthy();
  expect(screen.getByText("0 servers")).toBeTruthy();
  expect(screen.getByText("Web compatibility mode")).toBeTruthy();
  expect(screen.getByText("gpt-audit")).toBeTruthy();
  expect(screen.getByText("alpha-repo")).toBeTruthy();
  expect(screen.getByText("feat/i18n")).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);

  diagnose.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      backend: { status: "ok", active_sessions: 1 },
      llm: { provider: "openai", active_model: "" },
      mcp: [{ name: "oauth-mcp", status: "connected", phase: "expired", error: "token expired" }],
      workspace: { root: "/work/alpha-repo", exists: true, writable: false },
      capabilities: {
        tools: [{ name: "shell" }],
        tool_views: [
          { name: "shell", exposure: "core", direct: true },
          { name: "defer_tool", exposure: "deferred" },
          { name: "script_tool", exposure: "code_mode_only" },
          { name: "hidden_tool", exposure: "hidden" },
        ],
        summary: { tools_total: 4, direct_tools: 1, commands: 1, skills: 1 },
        permission: {
          sandbox_status: {
            probe_status: "failed",
            backend: "seatbelt",
            backend_available: false,
            filesystem_isolated: false,
            network_isolated: false,
            deny_read_isolated: false,
            fail_closed: true,
            unavailable_action: "run_unsandboxed",
            reason: "seatbelt disabled in container",
          },
        },
      },
    }),
  });

  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("4 items need attention")).toBeTruthy();
  const region = screen.getByRole("region", { name: "Components needing attention" });
  expect(within(region).getByText("No model selected")).toBeTruthy();
  expect(within(region).getByText("Workspace needs attention")).toBeTruthy();
  expect(within(region).getByText("MCP · oauth-mcp")).toBeTruthy();
  expect(within(region).getByText("Execution isolation needs attention")).toBeTruthy();

  const summary = screen.getByText("Show runtime capabilities and raw diagnostics");
  const details = summary.closest("details")!;
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  expect(screen.getByText("Sandbox capabilities")).toBeTruthy();
  expect(screen.getByText("Agent capabilities")).toBeTruthy();
  expect(screen.getByText("Capability inventory")).toBeTruthy();
  expect(screen.getByText("Tool exposure")).toBeTruthy();
  expect(screen.getByText("Fail closed")).toBeTruthy();
  expect(screen.getByText("Run directly under permission policy (no OS isolation)")).toBeTruthy();
  expect(screen.getAllByText("seatbelt disabled in container").length).toBeGreaterThanOrEqual(1);
  expect(view.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);

  fireEvent.click(within(region).getByRole("button", { name: "Open model settings" }));
  expect(useAppStore.getState().modelsOpen).toBe(true);
  fireEvent.click(within(region).getByRole("button", { name: "Open MCP settings" }));
  expect(useAppStore.getState().settingsTab).toBe("connectors");
  fireEvent.click(within(region).getAllByRole("button", { name: "Open environment settings" })[0]);
  expect(useAppStore.getState().settingsTab).toBe("advanced");

  const diagnoseCallsBeforeLocaleSwitch = diagnose.mock.calls.length;
  view.rerender(<LanguageProvider locale="zh-CN"><DiagnosticsTab /></LanguageProvider>);
  expect(screen.getByText("运行诊断")).toBeTruthy();
  expect(screen.getByText("4 项需要处理")).toBeTruthy();
  expect(screen.getByRole("region", { name: "需要处理的组件" })).toBeTruthy();
  expect(screen.getByText("展开运行能力和原始诊断")).toBeTruthy();
  expect(details.open).toBe(true);
  expect(diagnose).toHaveBeenCalledTimes(diagnoseCallsBeforeLocaleSwitch);

  view.rerender(<LanguageProvider locale="en-US"><DiagnosticsTab /></LanguageProvider>);
  expect(screen.getByText("Run diagnostics")).toBeTruthy();
  expect(screen.getByText("4 items need attention")).toBeTruthy();
  expect(details.open).toBe(true);
  expect(diagnose).toHaveBeenCalledTimes(diagnoseCallsBeforeLocaleSwitch);

  diagnose.mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable", text: async () => "Backend Doctor Timeout Raw Error" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("Diagnostics incomplete")).toBeTruthy();
  const errorRegion = screen.getByRole("region", { name: "Components needing attention" });
  expect(within(errorRegion).getByRole("button", { name: "Open environment settings" })).toBeTruthy();
  expect(screen.getByText("Backend Doctor Timeout Raw Error")).toBeTruthy();

  const healthyDoctorPayload = {
    backend: { status: "ok", active_sessions: 2 },
    llm: { provider: "custom", active_model: "gpt-audit" },
    mcp: [],
    workspace: { root: "/work/alpha-repo", exists: true, writable: true },
    capabilities: {
      tools: [{ name: "read_file" }],
      commands: [{ name: "/compact" }],
      skills: [{ name: "verify" }],
      summary: { tools_total: 1, direct_tools: 1, mcp_proxy_tools: 1, skill_catalog: true, mcp_resource_bridge: true, deferred_bridge: false },
      permission: { sandbox_status: { probe_status: "ready", backend: "seatbelt", backend_available: true, filesystem_isolated: true, network_isolated: true, deny_read_isolated: false, fail_closed: false, unavailable_action: "none" } },
    },
  };
  diagnose.mockResolvedValueOnce({ ok: true, json: async () => healthyDoctorPayload });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("All checked components are healthy.")).toBeTruthy();

  vi.mocked(sendClientCommand).mockClear();
  diagnose.mockResolvedValueOnce({ ok: true, json: async () => healthyDoctorPayload });
  act(() => useAppStore.setState({ isConnected: false, connectionPhase: "failed", connectionError: "WebSocket lost" }));
  await waitFor(() => expect(screen.getByText("Connection failed")).toBeTruthy());
  expect(screen.getByText("WebSocket lost")).toBeTruthy();
  expect(sendClientCommand).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("KEEP_DIAGNOSTICS_LOCALE_DRAFT");
});
