/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { GitPanel } from "./GitPanel";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { handleCommandResultEvent } from "../chat/command-result-events";
import { handleDiffEvent } from "../chat/diff-events";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { notifyClientCommandReceived, registerWebSocketSender, resetPendingCommandResultsForTests } from "../protocol/ws-outbox";
import type { ClientCommand } from "../protocol/events";

const mocks = vi.hoisted(() => ({ status: vi.fn(), worktree: vi.fn(), confirm: vi.fn(), toast: vi.fn() }));
vi.mock("../protocol/workspace", () => ({
  fetchWorkspaceGitStatus: mocks.status, fetchWorkspaceGitWorktree: mocks.worktree,
  fetchWorkspaceGitDiff: vi.fn(), removeWorkspaceGitWorktree: vi.fn(),
}));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm, showAlert: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("./GitDelivery", () => ({ GitDelivery: () => null }));

const root = "/workspace/a";
const actions = ["stage", "unstage", "revert"].flatMap(action => ["file", "hunk", "all"].map(target => `diff.git_${action}_${target}`));
let sent: ClientCommand[];
let sessionId: string;
let staged: boolean;
let sender: (command: ClientCommand) => boolean;
let sequence: number;
const mutations = () => sent.filter(command => actions.includes(command.type));
const snapshot = (workspaceRoot: string, environmentId = "env-a") => ({ conversationId: "chat-a", workspaceRoot,
  source: "unstaged" as const, generation: "generation-a", hideWhitespace: false, environmentId, cwdUri: workspaceRoot });
const wireAction = (type: string, overrides: Record<string, unknown> = {}) => ({ type, conversation_id: "", workspace_root: root,
  execution_cwd: root, path: "tracked.txt", ok: true, status: "success", source: "unstaged", snapshot_generation: "actual-generation",
  client_command_id: "git-command", request_id: "git-command", seq: ++sequence, event_id: `git:${sequence}`, ...overrides });
const receive = (payload: Record<string, unknown>) => {
  const event = normalizeInboundServerEvent(payload);
  expect(event, `invalid ${payload.type} frame interrupts the following command.result`).not.toBeNull();
  if (!event) return;
  if (event.type === "command.result") handleCommandResultEvent(event);
  else handleDiffEvent(event);
};
const result = (command: ClientCommand, level = "success", workspaceRoot = String((command as unknown as Record<string, unknown>).workspace_root || root)) => ({
  type: "command.result", command: command.type, level, message: level === "success" ? "" : "actual Git failure",
  conversation_id: "", workspace_root: workspaceRoot, client_command_id: command.client_command_id,
  seq: ++sequence, event_id: `git:${sequence}`, data: { ok: level === "success", conversation_id: "",
    workspace_root: workspaceRoot, execution_cwd: workspaceRoot, client_command_id: command.client_command_id },
});

beforeEach(() => {
  vi.resetAllMocks();
  resetPendingCommandResultsForTests();
  sent = []; sessionId = "session-a"; staged = false; sequence = 100;
  sender = command => { sent.push(command); return true; };
  registerWebSocketSender(sender);
  bindWorkspaceOwnerRuntime(() => ({ session_id: sessionId, conversation_id: useAppStore.getState().conversationId || "",
    workspace_root: useAppStore.getState().workingDirectory }));
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  mocks.status.mockImplementation(async () => ({ is_git_repo: true, branch: "main",
    modified: staged ? [] : ["tracked.txt"], staged: staged ? ["tracked.txt"] : [], untracked: [] }));
  mocks.worktree.mockImplementation(async (directory: string) => ({ current_path: directory, worktrees: [] }));
  mocks.confirm.mockResolvedValue(true);
  useAppStore.setState({ workingDirectory: root, conversationId: "", isConnected: true,
    pendingConversationSwitchId: null, pendingConversationCreateId: null,
    conversations: [], workspaceGit: null, activeBottomTab: "git",
    gitChanges: { ...useAppStore.getState().gitChanges, workspaceRoot: root, workingTreeSnapshot: undefined, stagedSnapshot: undefined } });
});

afterEach(() => { cleanup(); resetPendingCommandResultsForTests(); registerWebSocketSender(null); vi.restoreAllMocks(); });

describe("workspace Git mutation frames", () => {
  it.each(actions)("accepts only an explicit standalone workspace owner for %s", type => {
    expect(normalizeInboundServerEvent(wireAction(type))).not.toBeNull();
    expect(normalizeInboundServerEvent(wireAction(type, { conversation_id: "chat-a" }))).not.toBeNull();
    expect(normalizeInboundServerEvent(wireAction(type, { ok: false, status: "partial-success" }))).not.toBeNull();
    const invalid = [undefined, null, " ", 42];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const conversation_id of invalid) expect(normalizeInboundServerEvent(wireAction(type, { conversation_id }))).toBeNull();
    for (const workspace_root of [undefined, null, "", " ", "/bad\0root", "/".repeat(32_769)]) {
      expect(normalizeInboundServerEvent(wireAction(type, { workspace_root, execution_cwd: workspace_root }))).toBeNull();
    }
    expect(normalizeInboundServerEvent(wireAction(type, { execution_cwd: "/workspace/b" }))).toBeNull();
    const missing = wireAction(type); delete (missing as Record<string, unknown>).conversation_id;
    expect(normalizeInboundServerEvent(missing)).toBeNull();
  });

  it.each(["diff.git_working_tree", "diff.git_staged", "agent_message.delta", "item.completed"])("keeps the conversation boundary for %s", type => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(normalizeInboundServerEvent(wireAction(type))).toBeNull();
  });
});

it("keeps the row busy through ACK and action, then refreshes on the real parsed command result", async () => {
  render(<GitPanel />);
  const stage = await screen.findByRole("button", { name: "暂存更改 tracked.txt" });
  fireEvent.click(stage);
  await waitFor(() => expect(mutations()).toHaveLength(1));
  const command = mutations()[0];
  expect(command).toMatchObject({ type: "diff.git_stage_file", workspace_root: root, snapshot_generation: "standalone" });
  const reads = mocks.status.mock.calls.length;
  act(() => notifyClientCommandReceived(command.client_command_id!));
  expect((stage as HTMLButtonElement).disabled).toBe(true);
  act(() => receive(wireAction(command.type, { client_command_id: command.client_command_id, request_id: command.client_command_id })));
  expect((stage as HTMLButtonElement).disabled).toBe(true);
  expect(mocks.status).toHaveBeenCalledTimes(reads);
  staged = true;
  await act(async () => receive(result(command)));
  expect(await screen.findByRole("button", { name: "取消暂存更改 tracked.txt" })).toBeTruthy();
  expect(mocks.status.mock.calls.length).toBeGreaterThan(reads);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("ends the caller busy state and shows the actual command failure", async () => {
  render(<GitPanel />);
  const stage = await screen.findByRole("button", { name: "暂存更改 tracked.txt" });
  fireEvent.click(stage);
  await waitFor(() => expect(mutations()).toHaveLength(1));
  await act(async () => receive(result(mutations()[0], "error")));
  expect((stage as HTMLButtonElement).disabled).toBe(false);
  expect(mocks.toast).toHaveBeenCalledWith("actual Git failure", "error", 5000);
});

it("does not refresh from a matching command ID with a foreign workspace result", async () => {
  render(<GitPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "暂存更改 tracked.txt" }));
  await waitFor(() => expect(mutations()).toHaveLength(1));
  const reads = mocks.status.mock.calls.length;
  const version = useAppStore.getState().gitOverviewInvalidation.version;
  await act(async () => receive(result(mutations()[0], "success", "/workspace/b")));
  expect(mocks.status).toHaveBeenCalledTimes(reads);
  expect(useAppStore.getState().gitOverviewInvalidation.version).toBe(version);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("retires a result after the registered session sender changes", async () => {
  render(<GitPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "暂存更改 tracked.txt" }));
  await waitFor(() => expect(mutations()).toHaveLength(1));
  registerWebSocketSender(command => { sent.push(command); return true; });
  const reads = mocks.status.mock.calls.length;
  await act(async () => receive(result(mutations()[0], "error")));
  expect(mocks.status).toHaveBeenCalledTimes(reads);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it.each(["workspace", "chat", "session", "environment"])("retires a late success and error after the %s owner changes", async transition => {
  useAppStore.setState({ conversationId: "chat-a", conversations: [{ id: "chat-a", title: "A", workspaceRoot: root, environment: "local", updatedAt: "2026-12-07" }] });
  render(<GitPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "暂存更改 tracked.txt" }));
  await waitFor(() => expect(mutations()).toHaveLength(1));
  const command = mutations()[0];
  act(() => {
    if (transition === "workspace") useAppStore.setState({ workingDirectory: "/workspace/b" });
    if (transition === "chat") useAppStore.setState({ conversationId: "chat-b" });
    if (transition === "session") sessionId = "session-b";
    if (transition === "environment") useAppStore.setState({ conversations: [{ id: "chat-a", title: "A", workspaceRoot: root, environment: "remote", updatedAt: "2026-12-07" }] });
  });
  await waitFor(() => expect(screen.getByRole("button", { name: "暂存更改 tracked.txt" })).toBeTruthy());
  const reads = mocks.status.mock.calls.length;
  const invalidation = useAppStore.getState().gitOverviewInvalidation.version;
  await act(async () => receive(result(command)));
  await act(async () => receive(result(command, "error")));
  expect(mocks.status).toHaveBeenCalledTimes(reads);
  expect(useAppStore.getState().gitOverviewInvalidation.version).toBe(invalidation);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("retires A → B → A confirmations before dispatch", async () => {
  let confirm!: (value: boolean) => void;
  mocks.confirm.mockReturnValue(new Promise<boolean>(resolve => { confirm = resolve; }));
  render(<GitPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "放弃更改 tracked.txt" }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
  act(() => { useAppStore.setState({ conversationId: "chat-b" }); useAppStore.setState({ conversationId: "" }); });
  await act(async () => confirm(true));
  expect(mutations()).toHaveLength(0);
  expect(mocks.toast).not.toHaveBeenCalled();
  expect((screen.getByRole("button", { name: "暂存更改 tracked.txt" }) as HTMLButtonElement).disabled).toBe(false);
});

it("an old result cannot clear a new action's busy row after A → B → A", async () => {
  render(<GitPanel />);
  const stage = await screen.findByRole("button", { name: "暂存更改 tracked.txt" });
  fireEvent.click(stage);
  await waitFor(() => expect(mutations()).toHaveLength(1));
  act(() => { useAppStore.setState({ conversationId: "chat-b" }); useAppStore.setState({ conversationId: "" }); });
  fireEvent.click(stage);
  await waitFor(() => expect(mutations()).toHaveLength(2));
  await act(async () => receive(result(mutations()[0])));
  expect((stage as HTMLButtonElement).disabled).toBe(true);
  await act(async () => receive(result(mutations()[1])));
  expect((screen.getByRole("button", { name: "暂存更改 tracked.txt" }) as HTMLButtonElement).disabled).toBe(false);
});

it("retires remote snapshot waiting when the captured chat selection changes", async () => {
  const remote = "file:///executor/project";
  useAppStore.setState({ workingDirectory: remote, conversationId: "chat-a",
    conversations: [{ id: "chat-a", title: "A", workspaceRoot: remote, environment: "remote", updatedAt: "2026-12-07" }] });
  render(<GitPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "暂存更改 tracked.txt" }));
  await waitFor(() => expect(sent.some(command => command.type === "diff.git_working_tree")).toBe(true));
  await act(async () => {
    useAppStore.setState({ conversationId: "chat-b" });
    useAppStore.setState({ conversationId: "chat-a", gitChanges: { ...useAppStore.getState().gitChanges, workingTreeSnapshot: snapshot(remote) } });
  });
  expect(mutations()).toHaveLength(0);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("retires a remote command result when its executor identity changes", async () => {
  const remote = "file:///executor/project";
  useAppStore.setState({ workingDirectory: remote, conversationId: "chat-a",
    conversations: [{ id: "chat-a", title: "A", workspaceRoot: remote, environment: "remote", updatedAt: "2026-12-07" }],
    gitChanges: { ...useAppStore.getState().gitChanges, workingTreeSnapshot: snapshot(remote) } });
  render(<GitPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "暂存更改 tracked.txt" }));
  await waitFor(() => expect(mutations()).toHaveLength(1));
  expect(mutations()[0]).toMatchObject({ conversation_id: "chat-a", environment_id: "env-a", cwd_uri: remote, snapshot_generation: "generation-a" });
  act(() => useAppStore.setState({ gitChanges: { ...useAppStore.getState().gitChanges, workingTreeSnapshot: snapshot(remote, "env-b") } }));
  const reads = mocks.status.mock.calls.length;
  await act(async () => receive(result(mutations()[0], "error", remote)));
  expect(mocks.status).toHaveBeenCalledTimes(reads);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it.each(["env-a", "env-b"])("refreshes remote results only for the captured executor: %s", async environmentId => {
  const remote = "file:///executor/project";
  useAppStore.setState({ workingDirectory: remote, conversationId: "chat-a",
    conversations: [{ id: "chat-a", title: "A", workspaceRoot: remote, environment: "remote", updatedAt: "2026-12-07" }],
    gitChanges: { ...useAppStore.getState().gitChanges, workingTreeSnapshot: snapshot(remote) } });
  render(<GitPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "暂存更改 tracked.txt" }));
  await waitFor(() => expect(mutations()).toHaveLength(1));
  const command = mutations()[0];
  const reply = result(command, "success", remote);
  const reads = mocks.status.mock.calls.length;
  await act(async () => receive({ ...reply, conversation_id: "chat-a", data: { ...reply.data,
    conversation_id: "chat-a", environment_id: environmentId, cwd_uri: remote } }));
  if (environmentId === "env-a") await waitFor(() => expect(mocks.status.mock.calls.length).toBeGreaterThan(reads));
  else expect(mocks.status).toHaveBeenCalledTimes(reads);
  expect(mocks.toast).not.toHaveBeenCalled();
});
