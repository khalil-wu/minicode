/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handlePreviewEvent } from "../chat/preview-events";
import { registerWebSocketSender, resetPendingCommandResultsForTests, resolveClientCommandResult } from "../protocol/ws-outbox";
import type { ClientCommand, CommandResultEvent, PreviewLaunchProcessInfo, ServerEvent } from "../protocol/events";
import { PreviewServerManager } from "./PreviewServerManager";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
const scope = { conversation_id: "A", workspace_root: "C:/preview" };
const config = { name: "web", command: "controlled", cwd: scope.workspace_root, port: 4181, url: "http://127.0.0.1:4181", source: ".minicode/launch.json" };
const process: PreviewLaunchProcessInfo = { ...config, ...scope, id: "owned-preview", pid: 3000, status: "starting" };
let running: PreviewLaunchProcessInfo[] = [];
let commands: ClientCommand[] = [];
const result = (command: ClientCommand, level: "success" | "error", message = "") => resolveClientCommandResult({
  type: "command.result", command: command.type, level, message,
  data: { client_command_id: command.client_command_id },
} as CommandResultEvent);
const project = (event: object) => handlePreviewEvent({ ...scope, ...event } as ServerEvent);

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  commands = []; running = [];
  useAppStore.setState({ conversationId: "A", workingDirectory: scope.workspace_root, isConnected: true,
    conversations: [], sideChats: {}, conversationWorkbenchStates: {}, conversationMessages: {},
    previewLaunchConfigs: [], previewLaunchProcesses: [], previewServers: [], previewVerification: null, previewServiceManagerRequest: null });
  registerWebSocketSender(command => {
    commands.push(command);
    if (command.type === "preview.launch.config") queueMicrotask(() => {
      project({ type: "preview.launch.config", configs: [config], running });
      result(command, "success");
    });
    return true;
  });
});
afterEach(() => { cleanup(); registerWebSocketSender(null); resetPendingCommandResultsForTests(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function openMenu() {
  render(<PreviewServerManager />);
  fireEvent.click(screen.getByRole("button", { name: "管理预览服务" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新服务" })).toHaveProperty("disabled", false));
}

it("sends stop from the same menu after started while the real start command is still waiting for HTTP", async () => {
  await openMenu();
  fireEvent.click(screen.getByRole("button", { name: "启动" }));
  const start = commands.find(command => command.type === "preview.launch.start")!;
  act(() => { running = [process]; project({ type: "preview.launch.started", ...process }); });
  const stopButton = screen.getByRole("button", { name: "停止" });
  expect(stopButton).toHaveProperty("disabled", false);
  fireEvent.click(stopButton);
  const stop = commands.find(command => command.type === "preview.launch.stop")!;
  expect(stop).toMatchObject({ ...scope, name: "web" });
  await act(async () => { result(start, "error", "Preview process stopped before HTTP completed"); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "正在停止…" })).toHaveProperty("disabled", true);
  await act(async () => { running = []; project({ type: "preview.launch.stopped", ...process }); result(stop, "success"); });
  await waitFor(() => expect(screen.getByRole("button", { name: "启动" })).toHaveProperty("disabled", false));
  expect(useAppStore.getState().previewLaunchProcesses).toEqual([]);
});

it("keeps the pending stop busy when an obsolete start result arrives, then projects cleanup failure and retries", async () => {
  await openMenu();
  fireEvent.click(screen.getByRole("button", { name: "启动" }));
  const start = commands.find(command => command.type === "preview.launch.start")!;
  act(() => { running = [process]; project({ type: "preview.launch.started", ...process }); });
  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  const stop = commands.find(command => command.type === "preview.launch.stop");
  expect(stop).toBeTruthy();
  await act(async () => { result(start, "error", "obsolete-start-error"); });
  expect(screen.queryByText("obsolete-start-error")).toBeNull();
  await act(async () => {
    running = [{ ...process, status: "unhealthy", cleanup_pending: true, cleanup_reason: "preview_cleanup_unproven" }];
    project({ type: "preview.server.unhealthy", id: process.id, cleanup_pending: true,
      cleanup_reason: "preview_cleanup_unproven", last_error: "retry stop" });
    result(stop!, "error", "stop was not proven");
  });
  expect(await screen.findByText("停止尚未完成")).toBeTruthy();
  expect(screen.getByRole("button", { name: "停止" })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: process.url })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  const stops = commands.filter(command => command.type === "preview.launch.stop");
  expect(stops).toHaveLength(2);
  await act(async () => { running = []; project({ type: "preview.launch.stopped", ...process }); result(stops[1], "success"); });
  await waitFor(() => expect(screen.getByRole("button", { name: "启动" })).toHaveProperty("disabled", false));
});

it("invalidates a ready HTTP result from the authoritative unhealthy event and preserves other owner state", async () => {
  running = [{ ...process, status: "ready" }];
  await openMenu();
  act(() => project({ type: "preview.verified", url: process.url, ok: true, status_code: 200, elapsed_ms: 1 }));
  expect(screen.getByText(/HTTP 已就绪 · 200/)).toBeTruthy();
  expect(screen.getByRole("button", { name: process.url })).toHaveProperty("disabled", false);
  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  const stop = commands.find(command => command.type === "preview.launch.stop")!;
  await act(async () => {
    project({ type: "preview.server.unhealthy", id: process.id, cleanup_pending: true,
      cleanup_reason: "preview_cleanup_unproven", last_error: "retry stop" });
    result(stop, "error", "stop was not proven");
  });
  expect(screen.getByText("停止尚未完成")).toBeTruthy();
  expect(screen.getByText("HTTP 尚未检测")).toBeTruthy();
  expect(screen.getByRole("button", { name: process.url })).toHaveProperty("disabled", true);
  expect(useAppStore.getState().previewVerification).toBeNull();
});
