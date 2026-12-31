// @vitest-environment jsdom
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ArchivedTab } from "./ArchivedTab";
import { GeneralTab } from "./GeneralTab";
import { WorkspaceGitTab } from "./WorkspaceGitTab";
import { closeAutomations, getAutomationsPageState, openAutomations } from "../lib/automations-navigation";
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null, error: "", update: vi.fn() }) }));

const mocks = vi.hoisted(() => ({ command: vi.fn(), deleteConversation: vi.fn(), confirm: vi.fn(), toast: vi.fn(), detect: vi.fn(),
  getStatus: vi.fn(), onStatus: vi.fn(), getTargets: vi.fn(), status: vi.fn(), worktree: vi.fn(), diff: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(), sendClientCommandAwaitResult: mocks.command,
  sendConversationDeleteCommand: mocks.deleteConversation,
  commandResultSucceeded: (event: { level: string }) => event.level !== "error" && event.level !== "failed" }));
vi.mock("./DialogService", () => ({ showConfirm: mocks.confirm, showAlert: vi.fn() }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../desktop/runtime", () => {
  const api = { platformInfo: { isDesktop: true, platform: "linux", arch: "x64" },
    preferences: { ...sidebarWidthHost, getTargets: mocks.getTargets, get: async () => ({ defaultTaskDirectory: "", defaultPermissionMode: "auto" }) },
    updates: { getStatus: mocks.getStatus, onStatus: mocks.onStatus } };
  return { isDesktop: () => true, envDetect: mocks.detect, exportDiagnostics: vi.fn(), desktop: () => api, runtime: () => null };
});
vi.mock("../protocol/workspace", () => ({ fetchWorkspaceGitStatus: mocks.status, fetchWorkspaceGitWorktree: mocks.worktree,
  fetchWorkspaceGitDiff: mocks.diff, removeWorkspaceGitWorktree: vi.fn() }));
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const receipt = (command: string, level = "info", message = "") => ({ type: "command.result", command, level, message, data: {} });
const initial = useAppStore.getState();
beforeEach(() => {
  vi.resetAllMocks();
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  mocks.command.mockImplementation(async (command: { type: string }) => receipt(command.type));
  mocks.confirm.mockResolvedValue(true);
  mocks.deleteConversation.mockResolvedValue(true);
  mocks.detect.mockResolvedValue({ git: true, python: true, node: true });
  mocks.getStatus.mockResolvedValue({ status: "idle", sequence: 0 });
  mocks.onStatus.mockReturnValue(vi.fn());
  mocks.getTargets.mockResolvedValue({ fileOpenTargets: [], terminalShellTargets: [] });
  mocks.status.mockResolvedValue({ branch: "main", modified: ["main.ts"], staged: [], untracked: [] });
  mocks.worktree.mockResolvedValue({ current_path: "C:/A", worktrees: [] });
  mocks.diff.mockResolvedValue({ diff: "PATCH" });
  useAppStore.setState({ ...initial, activeConversationDraftId: null, conversationId: "A", workingDirectory: "C:/A", isConnected: true,
    scheduledTasks: [], scheduledTaskRuns: [], envVars: [], conversations: [], workspaceGit: null,
    editorTabs: [], settingsOpen: true, settingsTab: "general" }, true);
});
afterEach(() => cleanup());

describe("overlay transaction chains", () => {
  it.each([false, true])("blocks restore through archive delete confirmation (%s)", async (approved) => {
    const confirmed = deferred<boolean>();
    const removed = deferred<boolean>();
    mocks.confirm.mockReturnValue(confirmed.promise);
    mocks.deleteConversation.mockReturnValue(removed.promise);
    useAppStore.setState({ conversations: [{ id: "old", title: "归档", archived: true, updatedAt: "now", gitIsolated: true }] });
    render(<ArchivedTab />);
    fireEvent.click(screen.getByRole("button", { name: "删除 归档" }));
    expect((screen.getByRole("button", { name: "恢复 归档" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => confirmed.resolve(approved));
    if (approved) {
      expect((screen.getByRole("button", { name: "恢复 归档" }) as HTMLButtonElement).disabled).toBe(true);
      expect(mocks.deleteConversation).toHaveBeenCalledWith({ type: "conversation.delete", conversation_id: "old", cleanup_worktree: true, require_archived: true });
      await act(async () => removed.resolve(false));
      expect(mocks.toast).not.toHaveBeenCalled();
    } else expect(mocks.deleteConversation).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "恢复 归档" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText("归档")).toBeTruthy();
  });
  it("does not mount desktop update operations from the Source General page", async () => {
    await act(async () => { render(<GeneralTab />); });
    expect(screen.queryByRole("button", { name: "重启并安装" })).toBeNull();
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(mocks.onStatus).not.toHaveBeenCalled();
    expect(mocks.getTargets).toHaveBeenCalledTimes(1);
  });
  it("keeps Git preferences in settings without an extra workspace launcher", () => {
    const before = useAppStore.getState().activeBottomTab;
    render(<WorkspaceGitTab />);
    expect(screen.getByRole("textbox", { name: "分支前缀" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开 Git 工作区" })).toBeNull();
    expect(useAppStore.getState().activeBottomTab).toBe(before);
  });

  it("opens the independent Scheduled destination without mutating its current settings selection", () => {
    useAppStore.setState({ settingsOpen: false });
    openAutomations();
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, settingsTab: "general" });
    expect(getAutomationsPageState().open).toBe(true);
    expect("toggleAutomations" in useAppStore.getState()).toBe(false);
    closeAutomations();
  });
});
