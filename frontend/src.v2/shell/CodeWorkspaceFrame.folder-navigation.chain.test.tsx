/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VSCodeWorkspaceFolderRequest } from "../desktop/runtime";

vi.mock("./HeaderBar", () => ({ HeaderBar: () => <header /> }));
vi.mock("./NativeVSCodeWorkbenchSash", () => ({ NativeVSCodeWorkbenchSash: () => null }));
vi.mock("../chat/ChatPane", () => ({ ChatPane: () => <textarea aria-label="retained MiniCode chat" /> }));
vi.mock("../stores/editor-drafts", async importOriginal => ({
  ...await importOriginal<typeof import("../stores/editor-drafts")>(),
  flushEditorDrafts: vi.fn(async () => {}),
  cachedEditorDrafts: () => new Map(),
  readEditorDraftMigrationReceipts: async () => ({}),
}));
vi.mock("../stores/shared-helpers", async importOriginal => ({
  ...await importOriginal<typeof import("../stores/shared-helpers")>(),
  restoreWorkspaceEditorDrafts: async () => [],
}));
vi.mock("../protocol/ws-outbox", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: vi.fn(),
}));

import { useAppStore } from "../stores";
import * as desktopRuntime from "../desktop/runtime";
import * as windowOwner from "../stores/draft-window-owner";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { CodeWorkspaceFrame } from "./CodeWorkspaceFrame";

let listener: ((request: VSCodeWorkspaceFolderRequest) => void) | undefined;
const trust = vi.fn(async (path: string) => path);
const finish = vi.fn(async () => true);
const hide = vi.fn(async () => ({}));
const resize = vi.fn(async () => ({}));
const show = vi.fn(async () => ({ status: "ready", visible: true, workspaceRoot: "/workspace", serverPid: 42 }));
const request: VSCodeWorkspaceFolderRequest = { requestId: "source-navigation", windowKey: "owned-window",
  sourceWorkspaceRoot: "/workspace", workspaceRoot: "/untrusted-target", serverPid: 42,
  requestOwner: { session_id: "owned-session", conversation_id: "owned-conversation" } };
let claimedRequest: VSCodeWorkspaceFolderRequest = request;

beforeEach(() => {
  vi.clearAllMocks();
  listener = undefined;
  claimedRequest = request;
  show.mockImplementation(async ({ workspaceRoot }: { workspaceRoot: string }) => ({ status: "ready", visible: true, workspaceRoot, serverPid: 42 }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 40, width: 900, height: 760, left: 0, top: 40, right: 900, bottom: 800, toJSON() {},
  });
  vi.spyOn(windowOwner, "draftWindowOwnerId").mockReturnValue("owned-window");
  vi.spyOn(desktopRuntime, "runtime").mockReturnValue({ vscodeWorkbench: { available: true } } as ReturnType<typeof desktopRuntime.runtime>);
  vi.spyOn(desktopRuntime, "isDesktop").mockReturnValue(true);
  vi.spyOn(desktopRuntime, "desktop").mockReturnValue({
    trustWorkspace: trust,
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    vscodeWorkbench: { show, hide, resize, getState: async () => ({ status: "ready", visible: true, workspaceRoot: useAppStore.getState().workingDirectory, serverPid: 42 }),
      onWorkspaceFolderRequest: (callback: typeof listener) => { listener = callback; return () => { listener = undefined; }; },
      claimWorkspaceFolderRequest: async () => claimedRequest, finishWorkspaceFolderRequest: finish, setInputSurface: async () => ({}),
    },
    windowControls: { getState: async () => ({ zoomFactor: 1 }), onStateChanged: () => () => {} },
  } as unknown as desktopRuntime.MiniCodeDesktop);
  useAppStore.setState({ appMode: "code", workingDirectory: "/workspace", conversationId: "owned-conversation",
    isConnected: true, activeConversationDraftId: null,
    pendingConversationSwitchId: null, composerDraftsReady: true, editorTabs: [], editorOpenRequests: [],
    commandPaletteOpen: false, quickOpenVisible: false, shortcutsHelpOpen: false, liveArtifactsOpen: false,
    taskRunnerOpen: false, testExplorerOpen: false, pullRequestsOpen: false, permissionMode: "confirm", draft: "preserved chat draft" });
  bindWorkspaceOwnerRuntime(() => ({ session_id: "owned-session", conversation_id: useAppStore.getState().conversationId ?? "",
    workspace_root: useAppStore.getState().workingDirectory }));
  vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({ command: "workspace.set", level: "error",
    message: "Workspace is not trusted", data: { error_code: "workspace_untrusted" } } as never)
    .mockResolvedValue({ command: "workspace.set", level: "success", message: "Workspace activated",
      data: { workspace_root: "/untrusted-target", conversation_id: "target-conversation" } } as never);
});
afterEach(() => { cleanup(); bindWorkspaceOwnerRuntime(() => undefined); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function navigateToTrustDialog(navigation = request) {
  render(<CodeWorkspaceFrame />);
  await waitFor(() => expect(listener).toBeTypeOf("function"));
  act(() => { listener!(navigation); });
  await screen.findByRole("dialog");
  await act(async () => {});
  await waitFor(() => expect(resize).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 0, height: 0 }));
  expect(document.querySelector('[data-source-workbench="vscode"]')?.getAttribute("data-source-status")).toBe("ready");
}

describe("source workbench navigation through the production Frame and trust dialog", () => {
  it("routes an empty composer's first source folder through workspace.set and the existing trust retry", async () => {
    useAppStore.setState({ workingDirectory: "", conversationId: null, activeConversationDraftId: "owned-draft" });
    claimedRequest = { requestId: "first-source-folder", windowKey: "owned-window", sourceWorkspaceRoot: "",
      workspaceRoot: "/untrusted-target", serverPid: 42, draftOwner: { session_id: "owned-session", draft_id: "owned-draft" } };
    await navigateToTrustDialog(claimedRequest);
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({ type: "workspace.set", path: "/untrusted-target", permission_mode: "confirm" }, "workspace.set");
    fireEvent.click(document.querySelector<HTMLButtonElement>('.mc-folder-trust-btn[data-primary="true"]')!);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(claimedRequest.requestId));
    expect(trust).toHaveBeenCalledExactlyOnceWith("/untrusted-target");
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().draft).toBe("preserved chat draft");
    expect(useAppStore.getState().conversationId).toBeNull();
  });

  it("does not grant or retry an empty-source folder after its composer draft changes during trust", async () => {
    useAppStore.setState({ workingDirectory: "", conversationId: null, activeConversationDraftId: "owned-draft" });
    claimedRequest = { requestId: "cancelled-first-folder", windowKey: "owned-window", sourceWorkspaceRoot: "",
      workspaceRoot: "/untrusted-target", serverPid: 42, draftOwner: { session_id: "owned-session", draft_id: "owned-draft" } };
    await navigateToTrustDialog(claimedRequest);
    act(() => useAppStore.setState({ activeConversationDraftId: "next-draft" }));
    fireEvent.click(document.querySelector<HTMLButtonElement>('.mc-folder-trust-btn[data-primary="true"]')!);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(claimedRequest.requestId));
    expect(trust).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
    expect(useAppStore.getState().workingDirectory).toBe("");
    expect(useAppStore.getState().draft).toBe("preserved chat draft");
  });

  it("keeps the admitted navigation alive while its own trust dialog occludes the source, then grants and retries once", async () => {
    await navigateToTrustDialog();
    fireEvent.click(document.querySelector<HTMLButtonElement>('.mc-folder-trust-btn[data-primary="true"]')!);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(request.requestId));
    expect(trust).toHaveBeenCalledExactlyOnceWith("/untrusted-target");
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
    expect(hide).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledOnce();
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 900, height: 760 }));
    expect(useAppStore.getState().draft).toBe("preserved chat draft");
  });

  it.each(["cancel", "restricted"] as const)("%s releases the original navigation without granting or retrying", async decision => {
    await navigateToTrustDialog();
    const buttons = document.querySelectorAll<HTMLButtonElement>(".mc-folder-trust-btn");
    fireEvent.click(buttons[decision === "cancel" ? 0 : 1]);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(request.requestId));
    expect(trust).not.toHaveBeenCalled();
    expect(vi.mocked(sendClientCommandAwaitResult).mock.calls.filter(([command]) => command.type === "workspace.set")).toHaveLength(1);
    if (decision === "restricted") expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith({
      type: "conversation.permission_mode.set", mode: "plan", source: "frontend.ui", conversation_id: "owned-conversation",
    }, "conversation.permission_mode.set");
    else expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
    expect(show).toHaveBeenCalledOnce();
    expect(useAppStore.getState().workingDirectory).toBe("/workspace");
    expect(useAppStore.getState().permissionMode).toBe(decision === "restricted" ? "plan" : "confirm");
  });

  it("still revokes the request when its conversation changes while the trust dialog is open", async () => {
    await navigateToTrustDialog();
    act(() => useAppStore.setState({ conversationId: "different-conversation" }));
    fireEvent.click(document.querySelector<HTMLButtonElement>('.mc-folder-trust-btn[data-primary="true"]')!);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(request.requestId));
    expect(trust).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
  });
});
