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
vi.mock("../protocol/api", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/api")>(),
  fetchDraftModelSelection: vi.fn(async (workspaceRoot: string) => ({
    provider: "custom", current_model: "fixture", model: "fixture", available_models: ["fixture"],
    models_source: "configured", available_model_options: [], effective_reasoning_effort: "medium",
    model_selection_mode: "default", available_permission_modes: ["confirm"], feature_flags: {}, composer_commands: [],
    config_version: "fixture-config", config_cwd: workspaceRoot,
  })),
}));

import { useAppStore, waitComposerDraftRecovery } from "../stores";
import * as desktopRuntime from "../desktop/runtime";
import * as windowOwner from "../stores/draft-window-owner";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { CodeWorkspaceFrame } from "./CodeWorkspaceFrame";
import { flushEditorDrafts } from "../stores/editor-drafts";
import { emptyComposerDraft, flushComposerDrafts, loadComposerDrafts, resetComposerDraftStorageForTests } from "../stores/composer-drafts";

let listener: ((request: VSCodeWorkspaceFolderRequest) => void) | undefined;
const trust = vi.fn(async (path: string) => path);
const confirmFolder = vi.fn<desktopRuntime.MiniCodeDesktop["pickWorkspaceDirectory"]>();
const finish = vi.fn(async () => true);
const hide = vi.fn(async () => ({}));
const resize = vi.fn(async () => ({}));
const show = vi.fn<NonNullable<desktopRuntime.MiniCodeDesktop["vscodeWorkbench"]>["show"]>();
const request: VSCodeWorkspaceFolderRequest = { requestId: "source-navigation", windowKey: "owned-window",
  sourceWorkspaceRoot: "/workspace", workspaceRoot: "/untrusted-target", serverPid: 42,
  requestOwner: { session_id: "owned-session", conversation_id: "owned-conversation" } };
let claimedRequest: VSCodeWorkspaceFolderRequest = request;
const claim = vi.fn(async () => claimedRequest as VSCodeWorkspaceFolderRequest | null);

beforeEach(async () => {
  await waitComposerDraftRecovery();
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(async input => Response.json({
    path: new URL(input).searchParams.get("path"), trustLevel: null, trusted: false,
  })));
  listener = undefined;
  claimedRequest = request;
  claim.mockReset().mockImplementation(async () => claimedRequest);
  show.mockImplementation(async ({ workspaceRoot }) => ({ status: "ready", visible: true, reused: false, workspaceRoot, serverPid: 42 }));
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
    pickWorkspaceDirectory: confirmFolder,
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    vscodeWorkbench: { show, hide, resize, getState: async () => ({ status: "ready", visible: true, workspaceRoot: useAppStore.getState().workingDirectory, serverPid: 42 }),
      onWorkspaceFolderRequest: (callback: typeof listener) => { listener = callback; return () => { listener = undefined; }; },
      claimWorkspaceFolderRequest: claim, finishWorkspaceFolderRequest: finish, setInputSurface: async () => ({}),
    },
    windowControls: { getState: async () => ({ zoomFactor: 1 }), onStateChanged: () => () => {} },
  } as unknown as desktopRuntime.MiniCodeDesktop);
  useAppStore.setState({ ...emptyComposerDraft(), appMode: "code", workingDirectory: "/workspace", conversationId: "owned-conversation",
    isConnected: true, activeConversationDraftId: null,
    conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {}, conversationWorkbenchStates: {},
    conversations: [{ id: "owned-conversation", title: "Existing project", updatedAt: "", workspaceRoot: "/workspace" }],
    messages: [{ id: "old-message", role: "user", content: "existing history", timestamp: 1, artifacts: [] }],
    conversationMessages: {}, conversationAgentStates: {},
    pendingConversationSwitchId: null, composerDraftsReady: true, editorTabs: [], editorOpenRequests: [],
    activeEditorOpenRequestId: null, fileTreeRevealRequests: [],
    commandPaletteOpen: false, quickOpenVisible: false, shortcutsHelpOpen: false, liveArtifactsOpen: false,
    taskRunnerOpen: false, testExplorerOpen: false, pullRequestsOpen: false, permissionMode: "confirm", draft: "preserved chat draft" });
  bindWorkspaceOwnerRuntime(() => ({ session_id: "owned-session", conversation_id: useAppStore.getState().conversationId ?? "",
    workspace_root: useAppStore.getState().workingDirectory }));
  vi.mocked(sendClientCommandAwaitResult).mockReset().mockResolvedValueOnce({ command: "workspace.set", level: "error",
    message: "Workspace is not trusted", data: { error_code: "workspace_untrusted" } } as never)
    .mockResolvedValue({ command: "workspace.set", level: "success", message: "Workspace activated",
      data: { workspace_root: "/untrusted-target", conversation_id: "target-conversation" } } as never);
});
afterEach(async () => {
  cleanup(); bindWorkspaceOwnerRuntime(() => undefined);
  await flushComposerDrafts(); await resetComposerDraftStorageForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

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
  it.each(["pending", "consumed", "background"])("keeps file focus with its task when another task's request is %s", async peer => {
    const state = useAppStore.getState;
    const openFile = vi.fn(async () => ({}));
    Object.assign(desktopRuntime.desktop()!.vscodeWorkbench!, {
      openFile, resize: async () => ({ status: "ready", visible: true, workspaceRoot: "/workspace", serverPid: 42 }),
    });
    const workspaceOwner = { session_id: "owned-session", conversation_id: "owned-conversation" };
    state().openEditorFile("first/earlier.ts");
    state().openEditorFile("first/last.ts", undefined, {
      workspaceOwner: peer === "pending" ? workspaceOwner : undefined,
      preserveFocus: peer === "background" ? true : undefined,
    });
    const first = state().editorOpenRequests;
    useAppStore.setState({ conversationId: "other-conversation" });
    state().openEditorFile("second/file.ts");
    const second = state().editorOpenRequests.at(-1)!;
    if (peer !== "pending") {
      const frame = render(<CodeWorkspaceFrame />);
      await waitFor(() => expect(state().editorOpenRequests).toEqual(first));
      expect(openFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: second.path, preserveFocus: false }));
      frame.unmount();
      openFile.mockClear();
    }
    useAppStore.setState({ conversationId: "owned-conversation" });
    render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(state().editorOpenRequests).toEqual(peer === "pending" ? [second] : []));
    expect(openFile.mock.calls).toEqual([
      [expect.objectContaining({ path: "first/earlier.ts", preserveFocus: true })],
      [expect.objectContaining({ path: "first/last.ts", preserveFocus: peer === "background" })],
    ]);
  });

  it.each(["conversation", "draft", "adopted draft"])("resumes pending file and Explorer requests only for the same-root %s that issued them", async owner => {
    const state = useAppStore.getState;
    const openFile = vi.fn(async () => ({}));
    Object.assign(desktopRuntime.desktop()!.vscodeWorkbench!, {
      openFile, resize: async () => ({ status: "ready", visible: true, workspaceRoot: "/workspace", serverPid: 42 }),
    });
    const draftId = owner === "conversation" ? null : state().startConversationDraft({ workspaceRoot: "/workspace", appMode: "code" });
    state().openEditorFile("first/index.ts", undefined, { line: 7, column: 2, preview: false });
    state().requestFileTreeReveal("first");
    const { editorOpenRequests, fileTreeRevealRequests } = state();
    // The old frame can be entirely unmounted while MiniCode's sidebar
    // selects a task in the same folder. A new frame must not claim its queue.
    if (draftId) useAppStore.setState({ conversationId: null, activeConversationDraftId: "other-draft" });
    else useAppStore.setState({ conversationId: "other-conversation" });
    state().requestFileTreeReveal("second");
    const frame = render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(openFile).toHaveBeenCalledWith({ workspaceRoot: "/workspace", path: "second", revealInExplorer: true }));
    expect(openFile).toHaveBeenCalledOnce();
    expect(state().editorOpenRequests).toEqual(editorOpenRequests);
    expect(state().fileTreeRevealRequests).toEqual(fileTreeRevealRequests);
    frame.unmount();
    if (draftId && owner === "adopted draft") {
      const { adoptConversationDraftContent } = await import("../stores/conversation-drafts");
      adoptConversationDraftContent(draftId, "new-conversation");
      useAppStore.setState({ conversationId: "new-conversation", activeConversationDraftId: null });
    } else useAppStore.setState({ conversationId: draftId ? null : "owned-conversation", activeConversationDraftId: draftId });
    render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(state().fileTreeRevealRequests).toEqual([]));
    expect(state().editorOpenRequests).toEqual([]);
    expect(openFile.mock.calls).toEqual([
      [{ workspaceRoot: "/workspace", path: "second", revealInExplorer: true }],
      [expect.objectContaining({ path: "first/index.ts", line: 7, column: 2, preview: false, preserveFocus: false })],
      [{ workspaceRoot: "/workspace", path: "first", revealInExplorer: true }],
    ]);
  });

  it("keeps the r6 fractional split's DIP owner through source chrome, collapse, restore and parent zoom", async () => {
    const rect = (x: number, y: number, width: number, height: number): DOMRect => ({ x, y, width, height,
      left: x, top: y, right: x + width, bottom: y + height, toJSON() {} });
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      if (this.matches(".mc-native-vscode-split")) return rect(0, 0, 1114, 750);
      if (this.matches('.mc-native-vscode-chat')) return this.hidden ? rect(0, 0, 0, 0) : rect(835.5, 0, 278.5, 750);
      if (this.matches('[data-source-workbench="vscode"]')) {
        const chat = this.parentElement!.querySelector<HTMLElement>(".mc-native-vscode-chat")!;
        return rect(0, 0, chat.hidden ? 1114 : 835.5, 750);
      }
      return rect(0, 0, 0, 0);
    });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1114 });
    const api = desktopRuntime.desktop()!;
    let onAction: ((action: unknown) => void) | undefined;
    let onChrome: ((chrome: unknown) => void) | undefined;
    const windowListeners = new Set<(state: { zoomFactor: number; isFullScreen: boolean }) => void>();
    let zoomFactor = 1;
    Object.assign(api.vscodeWorkbench!, {
      onShellAction: (listener: typeof onAction) => { onAction = listener; return () => {}; },
      onChromeChange: (listener: typeof onChrome) => { onChrome = listener; return () => {}; },
    });
    Object.assign(api.windowControls!, {
      getState: async () => ({ zoomFactor, isFullScreen: false }),
      onStateChanged: (listener: (state: { zoomFactor: number; isFullScreen: boolean }) => void) => {
        windowListeners.add(listener); return () => { windowListeners.delete(listener); };
      },
    });
    show.mockImplementation(async ({ workspaceRoot }) => ({ status: "ready", visible: true, reused: false,
      workspaceRoot, serverPid: 42, presentationId: "r6-geometry-owner", chrome: { height: 35, titleBackground: "#fafafa",
        panelBackground: "#fff", foreground: "#222", border: "#ddd" } }));
    render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(onAction).toBeTypeOf("function"));
    const input = screen.getByRole("textbox", { name: "retained MiniCode chat" });
    const shell = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-source-chrome="integrated"]');
      expect(element).toBeTruthy();
      return element!;
    });
    expect(document.querySelector('.mc-native-vscode-split')?.getAttribute('data-native-split-layout')).toBe("true");
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ x: 0, y: 0, width: 836, height: 750,
      presentation: expect.objectContaining({ id: "r6-geometry-owner" }) })));
    const action = { kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 42, presentationId: "r6-geometry-owner" };
    act(() => onAction!(action));
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1114 })));
    expect(document.querySelector("#workbench-main-chat textarea")).toBe(input);
    act(() => onAction!(action));
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width: 836 })));
    zoomFactor = 1.25;
    act(() => { for (const listener of windowListeners) listener({ zoomFactor, isFullScreen: false }); });
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width: 1044, height: 938 })));
    const resizeBeforeChrome = resize.mock.calls.length;
    act(() => onChrome!({ workspaceRoot: "/workspace", serverPid: 42, presentationId: "r6-geometry-owner",
      chrome: { height: 28, titleBackground: "#fafafa", panelBackground: "#fff", foreground: "#222", border: "#ddd" } }));
    await waitFor(() => expect(resize.mock.calls.length).toBeGreaterThan(resizeBeforeChrome));
    expect(shell.style.getPropertyValue("--source-titlebar-height")).toBe("22.4px");
    expect(show).toHaveBeenCalledOnce();
    expect(hide).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "retained MiniCode chat" })).toBe(input);
    expect(useAppStore.getState().draft).toBe("preserved chat draft");
  });

  it.each([false, true])("Close Workspace preserves the old conversation and selects its projectless draft (saved=%s)", async saved => {
    let savedDraftId: string | null = null;
    if (saved) {
      savedDraftId = useAppStore.getState().startConversationDraft({ bindWorkspace: false, appMode: "cowork" });
      useAppStore.getState().setDraft("existing projectless input");
      useAppStore.getState().snapshotWorkbenchState();
      useAppStore.setState({ activeConversationDraftId: null, conversationId: "owned-conversation", workingDirectory: "/workspace", appMode: "code",
        draft: "preserved chat draft", messages: [{ id: "old-message", role: "user", content: "existing history", timestamp: 1, artifacts: [] }] });
    }
    claimedRequest = { ...request, kind: "empty", workspaceRoot: "", requestId: "close-owned-workspace" };
    render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(listener).toBeTypeOf("function"));
    act(() => { listener!(claimedRequest); });
    await waitFor(() => expect(finish).toHaveBeenCalledWith(claimedRequest.requestId));
    const selected = useAppStore.getState(), id = selected.activeConversationDraftId;
    expect(id).toBeTruthy();
    if (saved) expect(id).toBe(savedDraftId);
    expect(selected).toMatchObject({ conversationId: null, workingDirectory: "", appMode: "code",
      draft: saved ? "existing projectless input" : "" });
    expect(selected.conversationDrafts[id!]).toMatchObject({ workspaceRoot: "", bindWorkspace: false, appMode: "code" });
    expect(selected.conversations).toEqual([{ id: "owned-conversation", title: "Existing project", updatedAt: "", workspaceRoot: "/workspace" }]);
    expect(selected.conversationWorkbenchStates["owned-conversation"].draft).toBe("preserved chat draft");
    expect(selected.conversationMessages["owned-conversation"]).toMatchObject([{ id: "old-message", content: "existing history" }]);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled(); expect(trust).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledExactlyOnceWith(claimedRequest.requestId);
    expect(flushEditorDrafts).toHaveBeenCalled();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceRoot: "" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    await flushComposerDrafts();
    const persisted = await loadComposerDrafts();
    expect(persisted.find(record => record.owner.kind === "conversation" && record.owner.id === "owned-conversation"))
      .toMatchObject({ owner: { workspaceRoot: "/workspace" }, draft: { draft: "preserved chat draft" } });
    if (saved) expect(persisted.find(record => record.owner.kind === "draft" && record.owner.id === id))
      .toMatchObject({ owner: { workspaceRoot: "" }, draft: { draft: "existing projectless input" } });
  });

  it("Close Workspace with the original veto retains both project and projectless input", async () => {
    const id = useAppStore.getState().startConversationDraft({ bindWorkspace: false, appMode: "code" });
    useAppStore.getState().setDraft("existing projectless input");
    useAppStore.getState().snapshotWorkbenchState();
    useAppStore.setState({ activeConversationDraftId: null, conversationId: "owned-conversation", workingDirectory: "/workspace", appMode: "code", draft: "preserved chat draft" });
    claimedRequest = { ...request, kind: "empty", workspaceRoot: "", requestId: "veto-owned-workspace" };
    claim.mockResolvedValueOnce(null);
    render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(listener).toBeTypeOf("function"));
    act(() => { listener!(claimedRequest); });
    await waitFor(() => expect(finish).toHaveBeenCalledWith(claimedRequest.requestId));
    expect(useAppStore.getState()).toMatchObject({ conversationId: "owned-conversation", workingDirectory: "/workspace", draft: "preserved chat draft",
      activeConversationDraftId: null, workspaceComposerDrafts: { [id]: { draft: "existing projectless input" } } });
    expect(Object.keys(useAppStore.getState().conversationDrafts)).toEqual([id]);
    expect(show).toHaveBeenCalledOnce(); expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("routes an empty composer's first source folder through workspace.set and the existing trust retry", async () => {
    useAppStore.setState({ workingDirectory: "", conversationId: null, activeConversationDraftId: "owned-draft" });
    claimedRequest = { requestId: "first-source-folder", windowKey: "owned-window", sourceWorkspaceRoot: "",
      workspaceRoot: "/untrusted-target", serverPid: 42, draftOwner: { session_id: "owned-session", draft_id: "owned-draft" } };
    await navigateToTrustDialog(claimedRequest);
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({ type: "workspace.set", path: "/untrusted-target", permission_mode: "confirm" }, "workspace.set");
    fireEvent.click(document.querySelector<HTMLButtonElement>('.mc-folder-trust-btn[data-primary="true"]')!);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(claimedRequest.requestId));
    expect(trust).toHaveBeenCalledExactlyOnceWith("/untrusted-target", { consent: true });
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
    expect(trust).toHaveBeenCalledExactlyOnceWith("/untrusted-target", { consent: true });
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
    expect(hide).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledOnce();
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 900, height: 760 }));
    expect(useAppStore.getState().draft).toBe("preserved chat draft");
  });

  it.each(["confirm", "cancel", "different", "stale"] as const)("keeps the native selection on its claimed Code request (%s)", async decision => {
    trust.mockResolvedValueOnce("");
    let close!: (path: string | null) => void;
    confirmFolder.mockImplementationOnce(() => new Promise(resolve => { close = resolve; }));
    await navigateToTrustDialog();
    fireEvent.click(document.querySelector<HTMLButtonElement>('.mc-folder-trust-btn[data-primary="true"]')!);
    await waitFor(() => expect(confirmFolder).toHaveBeenCalledExactlyOnceWith({ requestId: request.requestId, workspaceRoot: request.workspaceRoot }));
    expect(trust).toHaveBeenCalledExactlyOnceWith(request.workspaceRoot, { consent: true });
    expect(finish).not.toHaveBeenCalled();
    if (decision === "stale") act(() => useAppStore.setState({ conversationId: "different-conversation" }));
    await act(async () => close(decision === "cancel" ? null : decision === "different" ? "" : request.workspaceRoot));
    await waitFor(() => expect(finish).toHaveBeenCalledExactlyOnceWith(request.requestId));
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(decision === "confirm" ? 2 : 1);
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith({ type: "workspace.set", path: request.workspaceRoot, permission_mode: "confirm" }, "workspace.set");
  });

  it("keeps the selected isolated-worktree path in MiniCode trust UI and the retry chain", async () => {
    const workspacePath = "/Volumes/D/MiniCode-worktrees/parity-integrate-20261209/MiniCode/output/continuation-20261213/resume-code-renderer/run-01/workspace";
    claimedRequest = { ...request, workspaceRoot: workspacePath };
    await navigateToTrustDialog(claimedRequest);

    expect(screen.getByRole("dialog").textContent).toContain(workspacePath);
    expect(sendClientCommandAwaitResult).toHaveBeenNthCalledWith(1, {
      type: "workspace.set", path: workspacePath, permission_mode: "confirm",
    }, "workspace.set");

    fireEvent.click(document.querySelector<HTMLButtonElement>('.mc-folder-trust-btn[data-primary="true"]')!);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(claimedRequest.requestId));
    expect(trust).toHaveBeenCalledExactlyOnceWith(workspacePath, { consent: true });
    expect(confirmFolder).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).toHaveBeenNthCalledWith(2, {
      type: "workspace.set", path: workspacePath, permission_mode: "confirm",
    }, "workspace.set");
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
  });

  it.each(["cancel", "restricted"] as const)("%s releases the original navigation without granting or retrying", async decision => {
    // The primary action becomes Open restricted only for an explicitly
    // untrusted folder. The secondary action always cancels.
    const restricted = decision === "restricted";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      path: "/untrusted-target", trustLevel: restricted ? "untrusted" : null, trusted: false,
    })));
    await navigateToTrustDialog();
    if (restricted) {
      await waitFor(() => expect(screen.getByTestId("folder-consent-confirm").textContent)
        .toMatch(/以受限模式打开|Open restricted/));
    }
    fireEvent.click(screen.getByTestId(restricted ? "folder-consent-confirm" : "folder-consent-cancel"));
    await waitFor(() => expect(finish).toHaveBeenCalledWith(request.requestId));
    expect(trust).not.toHaveBeenCalled();
    expect(confirmFolder).not.toHaveBeenCalled();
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
