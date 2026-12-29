/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { GitPanel } from "./GitPanel";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { handleCommandResultEvent } from "../chat/command-result-events";
import { handleDiffEvent } from "../chat/diff-events";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { notifyClientCommandReceived, registerWebSocketSender, resetPendingCommandResultsForTests } from "../protocol/ws-outbox";
import type { ClientCommand } from "../protocol/events";
const mocks = vi.hoisted(() => ({ status: vi.fn(), worktree: vi.fn(), confirm: vi.fn(), toast: vi.fn(), reveal: vi.fn() }));
vi.mock("../protocol/workspace", () => ({ fetchWorkspaceGitStatus: mocks.status, fetchWorkspaceGitWorktree: mocks.worktree, fetchWorkspaceGitDiff: vi.fn(), removeWorkspaceGitWorktree: vi.fn() }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm, showAlert: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../desktop/runtime", async original => ({ ...await original<typeof import("../desktop/runtime")>(), isDesktop: () => true,
  revealPath: mocks.reveal }));
vi.mock("./GitDelivery", () => ({ GitDelivery: () => null }));
const root = "/workspace/source-menu";
const nativeRevealLabel = process.platform === "darwin"
  ? "在访达中显示"
  : process.platform === "win32"
    ? "在文件资源管理器中显示"
    : "打开包含的文件夹";
let sent: ClientCommand[], sequence: number, staged: boolean, sessionId: string;
const mutations = () => sent.filter(command => /^diff\.git_(?:stage|unstage|revert)_(?:file|all)$/.test(command.type));
function receive(payload: Record<string, unknown>) {
  const event = normalizeInboundServerEvent({ ...payload, seq: ++sequence, event_id: `scm:${sequence}` }); expect(event).not.toBeNull();
  if (event?.type === "command.result") handleCommandResultEvent(event); else if (event) handleDiffEvent(event);
}
function result(command: ClientCommand, level = "success", workspaceRoot = root) {
  receive({ type: "command.result", command: command.type, level, message: level === "error" ? "real git failure" : "", client_command_id: command.client_command_id,
    conversation_id: "", workspace_root: workspaceRoot, data: { ok: level === "success", conversation_id: "", workspace_root: workspaceRoot, execution_cwd: workspaceRoot } });
}
async function row(path = "src/tracked.ts ", section = "已修改") {
  return (await screen.findByRole("button", { name: `${section} ${path.trimEnd()}` })).closest<HTMLElement>(".mc-git-file-row")!;
}
async function openMenu(path = "src/tracked.ts ", section = "已修改") { fireEvent.contextMenu(await row(path, section), { clientX: 12, clientY: 34 }); return screen.getByRole("menu"); }
function group() { return document.querySelector<HTMLElement>('.mc-git-section[data-git-section="changes"] .mc-git-section-header')!; }
beforeEach(() => {
  vi.resetAllMocks(); resetPendingCommandResultsForTests(); sent = []; sequence = 500; staged = false; sessionId = "source-session";
  registerWebSocketSender(command => { sent.push(command); return true; });
  bindWorkspaceOwnerRuntime(() => ({ session_id: sessionId, conversation_id: useAppStore.getState().conversationId || "", workspace_root: useAppStore.getState().workingDirectory }));
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  mocks.status.mockImplementation(async () => ({ is_git_repo: true, branch: "main", modified: staged ? [] : ["src/tracked.ts "], staged: staged ? ["src/tracked.ts ", "new.txt"] : [], untracked: staged ? [] : ["new.txt"] }));
  mocks.worktree.mockResolvedValue({ current_path: root, worktrees: [] }); mocks.confirm.mockResolvedValue(true);
  useAppStore.setState({ workingDirectory: root, appMode: "code", conversationId: "", isConnected: true, conversations: [], pendingConversationSwitchId: null,
    pendingConversationCreateId: null, workspaceGit: null, activeBottomTab: "git", editorTabs: [], activeEditorPath: null, activeTabPath: null, gitReviewRequest: null,
    gitChanges: { ...useAppStore.getState().gitChanges, workspaceRoot: root, workingTreeSnapshot: undefined, stagedSnapshot: undefined } });
});
afterEach(() => { cleanup(); resetPendingCommandResultsForTests(); registerWebSocketSender(null); vi.restoreAllMocks(); });
describe("Source Control menu consumers", () => {
  it("opens via right-click and Shift+F10, returns focus on Escape and retains original group separators", async () => {
    render(<GitPanel />); const menu = await openMenu();
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual(["打开更改", "打开文件", "放弃更改", "暂存更改", nativeRevealLabel, "在资源管理器视图中显示"]);
    expect(within(menu).getAllByRole("separator")).toHaveLength(2); fireEvent.keyDown(document, { key: "Escape" });
    const main = (await row()).querySelector<HTMLButtonElement>(".mc-git-file-main")!; expect(document.activeElement).toBe(main);
    fireEvent.keyDown(main, { key: "F10", shiftKey: true }); expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" }); expect(document.activeElement).toBe(main);
  });
  it("opens the current file while preserving an existing dirty editor and avoiding Git comparison dispatch", async () => {
    useAppStore.getState().openEditorFile("unsaved.ts", "unsaved.ts", { exact: true });
    useAppStore.getState().openEditorTab("unsaved.ts", { preview: false });
    useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(tab => ({ ...tab, content: "UNSAVED DRAFT", dirty: true })) }));
    const draft = useAppStore.getState().editorTabs[0], comparison = vi.fn(); window.addEventListener("editor:open-git-diff", comparison);
    try { render(<GitPanel />); fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "打开文件" }));
      expect(useAppStore.getState().editorTabs.find(tab => tab.path === draft.path)).toEqual(draft); expect(useAppStore.getState().activeEditorPath).toBe("src/tracked.ts ");
      expect(comparison).not.toHaveBeenCalled(); expect(mutations()).toHaveLength(0);
    } finally { window.removeEventListener("editor:open-git-diff", comparison); }
  });
  it("routes Open Changes into the existing captured central SCM request", async () => {
    render(<GitPanel />); fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "打开更改" }));
    expect((window as Window & { __minicodePendingGitDiff?: unknown }).__minicodePendingGitDiff).toMatchObject({ path: "src/tracked.ts ", section: "working", workspaceRoot: root });
  });
  it("routes the source group View Changes button to one repository/group MultiDiff input", async () => {
    render(<GitPanel />); await row();
    fireEvent.click(screen.getByRole("button", { name: "打开更改" }));
    const state = useAppStore.getState(), tab = state.editorTabs[0];
    expect(tab.scmMultiDiffInput).toMatchObject({ resourceGroupId: "workingTree", label: "Git: 更改", captured: { workspaceRoot: root } });
    expect(new URL(tab.path).protocol).toBe("scm-multi-diff-source:");
    expect(JSON.parse(decodeURIComponent(new URL(tab.path).search.slice(1)))).toEqual({ repositoryUri: `file://${root}`, groupId: "workingTree" });
    expect(state.activeEditorPath).toBe(tab.path); expect(state.activeTabPath).toBe(tab.path);
    fireEvent.click(screen.getByRole("button", { name: "打开更改" }));
    expect(useAppStore.getState().editorTabs).toHaveLength(1); expect(useAppStore.getState().editorTabs[0]).toBe(tab);
    expect(useAppStore.getState().gitReviewRequest).toBeNull();
    expect(mutations()).toHaveLength(0);
  });
  it("keeps group View Changes absent from the cowork surface without a native source editor consumer", async () => {
    useAppStore.setState({ appMode: "cowork" }); render(<GitPanel />); await row();
    expect(screen.queryByRole("button", { name: "打开更改" })).toBeNull();
    expect(useAppStore.getState().gitReviewRequest).toBeNull();
  });
  it("opens the index group through its source button while retaining a dirty file input", async () => {
    staged = true;
    useAppStore.getState().openEditorFile("unsaved.ts", "unsaved.ts", { exact: true });
    useAppStore.getState().openEditorTab("unsaved.ts", { preview: false });
    useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(tab => ({ ...tab, content: "UNSAVED DRAFT", original: "BASELINE", loading: false })) }));
    const draft = useAppStore.getState().editorTabs[0]; render(<GitPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "打开暂存更改" }));
    const state = useAppStore.getState(); expect(state.editorTabs.find(tab => tab.id === draft.id)).toEqual(draft);
    expect(state.editorTabs.find(tab => tab.scmMultiDiffInput)?.scmMultiDiffInput).toMatchObject({ resourceGroupId: "index", label: "Git: 暂存的更改" });
    expect(mutations()).toHaveLength(0);
  });
  it("reveals the exact path through OS and Explorer consumers", async () => {
    render(<GitPanel />); fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: nativeRevealLabel }));
    expect(mocks.reveal).toHaveBeenCalledWith(`${root}/src/tracked.ts `);
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "在资源管理器视图中显示" }));
    expect(useAppStore.getState().editorExplorerOpen).toBe(true); expect(useAppStore.getState().fileTreeRevealRequests.at(-1)?.path).toBe(`${root}/src/tracked.ts `);
  });
  it("does not expose untracked/all destructive actions before their native Trash/subset consumer exists", async () => {
    render(<GitPanel />); const menu = await openMenu("new.txt", "未跟踪");
    expect(within(menu).queryByRole("menuitem", { name: "放弃更改" })).toBeNull(); expect(within(menu).queryByRole("menuitem", { name: "添加到 .gitignore" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" }); fireEvent.contextMenu(group());
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map(item => item.textContent)).toEqual(["暂存所有更改"]); expect(mutations()).toHaveLength(0);
  });
  it("stages the mixed group through ACK/action/parsed result, then unstages through the source header", async () => {
    render(<GitPanel />); await row(); fireEvent.contextMenu(group()); fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "暂存所有更改" }));
    await waitFor(() => expect(mutations()).toHaveLength(1)); const command = mutations()[0], reads = mocks.status.mock.calls.length;
    expect(command).toMatchObject({ type: "diff.git_stage_all", source: "unstaged", snapshot_generation: "standalone", workspace_root: root }); expect(command).not.toHaveProperty("path");
    act(() => notifyClientCommandReceived(command.client_command_id!)); expect((screen.getByRole("button", { name: "暂存所有更改" }) as HTMLButtonElement).disabled).toBe(true);
    act(() => receive({ type: command.type, ok: true, status: "success", conversation_id: "", workspace_root: root, execution_cwd: root,
      client_command_id: command.client_command_id, request_id: command.client_command_id, source: "unstaged", snapshot_generation: "actual-generation" }));
    expect(mocks.status).toHaveBeenCalledTimes(reads); staged = true; await act(async () => result(command));
    fireEvent.click(await screen.findByRole("button", { name: "取消暂存所有更改" })); await waitFor(() => expect(mutations()).toHaveLength(2));
    expect(mutations()[1]).toMatchObject({ type: "diff.git_unstage_all", source: "staged", snapshot_generation: "standalone" });
    await act(async () => result(mutations()[1])); expect(mocks.toast).not.toHaveBeenCalled();
  });
  it.each(["workspace", "session", "chat-return"])("retires a group result after the %s owner changes", async transition => {
    useAppStore.setState({ conversationId: "chat-a", conversations: [{ id: "chat-a", title: "A", workspaceRoot: root, updatedAt: "2026-12-08" }] });
    render(<GitPanel />); await row(); fireEvent.click(screen.getByRole("button", { name: "暂存所有更改" })); await waitFor(() => expect(mutations()).toHaveLength(1));
    const command = mutations()[0]; act(() => { if (transition === "workspace") useAppStore.setState({ workingDirectory: "/workspace/other" });
      if (transition === "session") sessionId = "other-session"; if (transition === "chat-return") { useAppStore.setState({ conversationId: "chat-b" }); useAppStore.setState({ conversationId: "chat-a" }); } });
    const reads = mocks.status.mock.calls.length, version = useAppStore.getState().gitOverviewInvalidation.version;
    await act(async () => result(command, "error")); expect(mocks.status).toHaveBeenCalledTimes(reads); expect(useAppStore.getState().gitOverviewInvalidation.version).toBe(version); expect(mocks.toast).not.toHaveBeenCalled();
  });
});
