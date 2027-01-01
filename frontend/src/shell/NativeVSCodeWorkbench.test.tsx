/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorOpenRequest, EditorTab, FileTreeRevealRequest } from "../stores/types";
import type { SourceDraftMigrationReceipt } from "../stores/editor-drafts";
import type { VSCodeWorkspaceFolderRequest, VSCodeWorkbenchChromeUpdate, VSCodeWorkbenchShellAction, VSCodeWorkbenchState } from "../desktop/runtime";
import { createHash, webcrypto } from "node:crypto";

const fixture = vi.hoisted(() => ({
  pushToast: vi.fn(),
  available: true,
  zoom: 1,
  sessionId: "owned-session",
  state: { appMode: "code", isConnected: true, activeConversationDraftId: null as string | null, composerDraftsReady: true, conversationId: "owned-conversation" as string | null, pendingConversationSwitchId: null as string | null, workingDirectory: "/workspace", editorOpenRequests: [] as EditorOpenRequest[],
    fileTreeRevealRequests: [] as FileTreeRevealRequest[], consumeFileTreeRevealRequest: vi.fn(),
    activeEditorOpenRequestId: null as string | null, consumeEditorOpenRequest: vi.fn(),
    editorTabs: [{ id: "dirty", path: "draft.ts", content: "unsaved source" }], activeTabPath: "draft.ts", activeEditorPath: "draft.ts" },
  show: vi.fn(), hide: vi.fn(), resize: vi.fn(), openFile: vi.fn(), getState: vi.fn(), persist: vi.fn(), flush: vi.fn(), openFolder: vi.fn(),
  folderRequestListener: null as null | ((request: VSCodeWorkspaceFolderRequest) => void),
  shellActionListener: null as null | ((action: VSCodeWorkbenchShellAction) => void),
  chromeListener: null as null | ((update: VSCodeWorkbenchChromeUpdate) => void),
  claimFolderRequest: vi.fn(), finishFolderRequest: vi.fn(), activateFolder: vi.fn(), activateEmpty: vi.fn(),
  reserve: vi.fn(), readReceipts: vi.fn(), updateReceipt: vi.fn(), restore: vi.fn(), updateScope: vi.fn(), ack: vi.fn(),
  drafts: new Map<string, EditorTab>(), receipts: {} as Record<string, SourceDraftMigrationReceipt>,
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: fixture.pushToast }));
vi.mock("../desktop/runtime", () => ({
  runtime: () => ({ vscodeWorkbench: { available: fixture.available } }),
  desktop: () => ({ vscodeWorkbench: { show: fixture.show, hide: fixture.hide, resize: fixture.resize, openFile: fixture.openFile, getState: fixture.getState,
    onWorkspaceFolderRequest: (callback: (request: VSCodeWorkspaceFolderRequest) => void) => { fixture.folderRequestListener = callback; return () => { fixture.folderRequestListener = null; }; },
    onShellAction: (callback: (action: VSCodeWorkbenchShellAction) => void) => { fixture.shellActionListener = callback; return () => { fixture.shellActionListener = null; }; },
    onChromeChange: (callback: (update: VSCodeWorkbenchChromeUpdate) => void) => { fixture.chromeListener = callback; return () => { fixture.chromeListener = null; }; },
    claimWorkspaceFolderRequest: fixture.claimFolderRequest, finishWorkspaceFolderRequest: fixture.finishFolderRequest,
    restoreLegacyDraft: fixture.restore, updateMigrationScope: fixture.updateScope, ackMigrationEvents: fixture.ack },
    windowControls: { getState: async () => ({ zoomFactor: fixture.zoom }), onStateChanged: () => () => {} } }),
  subscribeRuntimeUpdates: () => () => {},
}));
vi.mock("../stores", () => ({ useAppStore: Object.assign((selector: (state: typeof fixture.state) => unknown) => selector(fixture.state), { getState: () => fixture.state }) }));
vi.mock("../protocol/workspace-owner", () => ({
  workspaceRequestOwner: () => fixture.sessionId && fixture.state.conversationId ? { session_id: fixture.sessionId, conversation_id: fixture.state.conversationId } : undefined,
  workspaceSessionId: () => fixture.sessionId, workspaceViewRoot: () => fixture.state.workingDirectory,
}));
vi.mock("../stores/shared-helpers", () => ({ persistEditorTabs: fixture.persist, editorWorkspaceKey: (root: string) => root, restoreWorkspaceEditorDrafts: async () => [] }));
vi.mock("../stores/editor-drafts", () => ({ flushEditorDrafts: fixture.flush, resetEditorDraftStorageForTests: async () => {},
  cachedEditorDrafts: () => fixture.drafts, readEditorDraftMigrationReceipts: fixture.readReceipts,
  reserveEditorDraftMigration: fixture.reserve, updateEditorDraftMigrationReceipt: fixture.updateReceipt }));
vi.mock("../stores/draft-window-owner", () => ({ draftWindowOwnerId: () => "owned-window" }));
vi.mock("../workspace/open-workspace-folder", () => ({ openWorkspaceFolder: fixture.openFolder,
  activateWorkspaceFolder: fixture.activateFolder, activateEmptyWorkspace: fixture.activateEmpty }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (text: string) => text, locale: "en-US" }) }));

import { NativeVSCodeWorkbench } from "./NativeVSCodeWorkbench";

function captureStatePoll() {
  let callback!: () => void;
  vi.spyOn(globalThis, "setInterval").mockImplementation((handler, delay) => {
    if (delay === 2000) callback = handler as () => void;
    return 1 as unknown as ReturnType<typeof setInterval>;
  });
  return async () => { expect(callback).toBeTypeOf("function"); await act(async () => { callback(); }); };
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.available = true; fixture.zoom = 1;
  fixture.sessionId = "owned-session"; fixture.state.isConnected = true; fixture.state.activeConversationDraftId = null;
  fixture.folderRequestListener = null;
  fixture.shellActionListener = null;
  fixture.chromeListener = null;
  fixture.claimFolderRequest.mockImplementation(async (requestId: string) => ({ requestId, serverPid: 42, windowKey: "owned-window",
    sourceWorkspaceRoot: "/workspace", workspaceRoot: "/target", requestOwner: { session_id: "owned-session", conversation_id: fixture.state.conversationId } }));
  fixture.finishFolderRequest.mockResolvedValue(true); fixture.activateFolder.mockResolvedValue("/target");
  fixture.activateEmpty.mockReturnValue("selected-projectless-draft");
  fixture.drafts.clear(); fixture.receipts = {};
  fixture.state.appMode = "code"; fixture.state.workingDirectory = "/workspace"; fixture.state.conversationId = "owned-conversation";
  fixture.state.pendingConversationSwitchId = null; fixture.state.composerDraftsReady = true;
  fixture.state.editorTabs = [{ id: "dirty", path: "draft.ts", content: "unsaved source" }];
  fixture.state.editorOpenRequests = []; fixture.state.activeEditorOpenRequestId = null;
  fixture.state.fileTreeRevealRequests = [];
  fixture.state.consumeFileTreeRevealRequest.mockImplementation((id: string) => {
    fixture.state.fileTreeRevealRequests = fixture.state.fileTreeRevealRequests.filter(request => request.id !== id);
  });
  fixture.state.consumeEditorOpenRequest.mockImplementation((id: string) => { fixture.state.editorOpenRequests = fixture.state.editorOpenRequests.filter(request => request.id !== id); });
  fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, reused: true });
  fixture.hide.mockResolvedValue(undefined);
  fixture.resize.mockReset().mockImplementation(async bounds => ({ workspaceRoot: fixture.state.workingDirectory, status: "ready",
    visible: bounds.width > 0 && bounds.height > 0, serverPid: 42, reused: true }));
  fixture.getState.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 });
  fixture.flush.mockResolvedValue(undefined);
  fixture.readReceipts.mockImplementation(async () => fixture.receipts);
  fixture.reserve.mockImplementation(async (workspace: string, path: string, json: string, attemptId: string, fingerprint: string, ownerId: string) => {
    const receipt: SourceDraftMigrationReceipt = { version: 1, workspace, path, attemptId, fingerprint, ownerId, state: "reserved", originalSnapshot: JSON.parse(json) };
    fixture.receipts[path] = receipt; return { newlyReserved: true, receipt };
  });
  fixture.updateReceipt.mockResolvedValue(true); fixture.ack.mockResolvedValue(true);
  fixture.restore.mockResolvedValue({ status: "applied-backed-up", legacyRetained: true });
  fixture.updateScope.mockImplementation(async payload => ({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42,
    migrationScope: { version: 1, windowKey: "owned-window", workspaceRoot: "/workspace", epoch: 2,
      requestOwner: payload.migration.requestOwner, candidates: payload.migration.candidates.map((candidate: { path: string }) => ({ ...candidate, path: "/workspace/" + candidate.path })) } }));
  fixture.openFile.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("crypto", webcrypto);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 40, width: 1440, height: 860, top: 40, left: 0, right: 1440, bottom: 900, toJSON() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const legacyDraft = (): EditorTab => ({ id: "legacy-body", path: "notes.txt", content: "unsaved legacy text\n", original: "disk baseline\n",
  encoding: "utf8", diskEncoding: "utf8", diskContent: "disk baseline\n", loading: false, pinned: true, preview: false,
  lastActivated: 42, language: "plaintext", sizeBytes: 14, contentHash: "old-decoded-baseline", byteHash: "old-raw-baseline" });

function admitFixtureScope() {
  fixture.show.mockImplementation(async payload => ({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, reused: true,
    ...(payload.migration ? { migrationScope: { version: 1, windowKey: "owned-window", workspaceRoot: "/workspace", epoch: 1,
      requestOwner: payload.migration.requestOwner, candidates: payload.migration.candidates.map((candidate: { path: string }) => ({ ...candidate, path: "/workspace/" + candidate.path })) } } : {}) }));
}

describe("original draft owner to source command transport", () => {
  it("shows only the current owned occlusion image and restores the same source after dismissal", async () => {
    let release!: (state: VSCodeWorkbenchState) => void;
    const captured = new Promise<VSCodeWorkbenchState>(resolve => { release = resolve; });
    fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "source-presentation" });
    fixture.resize.mockImplementation(async bounds => bounds.occlusion ? captured : ({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.shellActionListener).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await waitFor(() => expect(fixture.resize.mock.calls.at(-1)?.[0].occlusion).toBeTruthy());
    const request = fixture.resize.mock.calls.at(-1)![0].occlusion;
    await act(async () => release({ workspaceRoot: "/workspace", status: "ready", visible: false, serverPid: 42, reused: true,
      occlusionSnapshot: { ...request, dataUrl: "data:image/png;base64,c291cmNl" } }));
    expect(view.container.querySelector<HTMLImageElement>(".mc-native-vscode-occluded-snapshot")?.src).toBe("data:image/png;base64,c291cmNl");
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(view.container.querySelector(".mc-native-vscode-occluded-snapshot")).toBeNull());
    expect(fixture.show).toHaveBeenCalledOnce();
    expect(fixture.hide).not.toHaveBeenCalled();
  });

  it("retains titlebar clicks during show until the presenting source is confirmed", async () => {
    const onShellAction = vi.fn();
    const action = { kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 42, presentationId: "live-source" } as const;
    fixture.show.mockImplementationOnce(async () => {
      fixture.shellActionListener?.({ ...action, presentationId: "stale" });
      fixture.shellActionListener?.({ ...action, serverPid: 99 });
      fixture.shellActionListener?.(action);
      expect(onShellAction).not.toHaveBeenCalled();
      return { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "live-source" };
    });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onShellAction={onShellAction} />);
    await waitFor(() => expect(onShellAction).toHaveBeenCalledExactlyOnceWith(action));
    expect(fixture.getState).not.toHaveBeenCalled();
  });

  it("drops pending titlebar clicks when the workbench is hidden before show returns", async () => {
    const onShellAction = vi.fn();
    const action = { kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 42, presentationId: "cancelled" } as const;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    fixture.show.mockImplementationOnce(async () => {
      fixture.shellActionListener?.(action);
      await pending;
      return { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "cancelled" };
    });
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onShellAction={onShellAction} />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledOnce());
    expect(fixture.shellActionListener).toBeTypeOf("function");
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible={false} onShellAction={onShellAction} />);
    expect(fixture.shellActionListener).toBeNull();
    await act(async () => release());
    expect(onShellAction).not.toHaveBeenCalled();
  });

  it("delivers live source shell actions before the health poll and rejects another owner", async () => {
    const onShellAction = vi.fn();
    fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: 42, presentationId: "live-source" });
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onShellAction={onShellAction} />);
    await waitFor(() => expect(fixture.shellActionListener).toBeTypeOf("function"));
    expect(fixture.getState).not.toHaveBeenCalled();
    const send = fixture.shellActionListener!;
    act(() => {
      send({ kind: "toggle-chat", workspaceRoot: "/other", serverPid: 42, presentationId: "live-source" });
      send({ kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 99, presentationId: "live-source" });
      send({ kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 42, presentationId: "previous-source" });
      send({ kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 42, presentationId: "live-source" });
    });
    expect(onShellAction).toHaveBeenCalledExactlyOnceWith({ kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 42, presentationId: "live-source" });
    fixture.state.conversationId = "successor-conversation";
    act(() => send({ kind: "mode", mode: "cowork", workspaceRoot: "/workspace", serverPid: 42, presentationId: "live-source" }));
    expect(onShellAction).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(fixture.shellActionListener).toBeNull();
  });

  it("receives the current source theme immediately while occluded and rejects stale identity", async () => {
    const onChromeChange = vi.fn();
    fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: 42, presentationId: "live-source" });
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={onChromeChange} />);
    await waitFor(() => expect(fixture.chromeListener).toBeTypeOf("function"));
    const send = fixture.chromeListener!;
    const update: VSCodeWorkbenchChromeUpdate = { workspaceRoot: "/workspace", serverPid: 42,
      presentationId: "live-source", chrome: { height: 35, theme: { type: "dark", colors: { "--vscode-foreground": "#eee" } } } };
    onChromeChange.mockClear();
    act(() => {
      send({ ...update, workspaceRoot: "/other" });
      send({ ...update, serverPid: 99 });
      send({ ...update, presentationId: "expired-source" });
      send(update);
    });
    expect(onChromeChange).toHaveBeenCalledExactlyOnceWith(update.chrome);
    expect(fixture.getState).not.toHaveBeenCalled();
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={onChromeChange} occluded />);
    act(() => fixture.chromeListener!(update));
    expect(onChromeChange).toHaveBeenCalledTimes(2);
    expect(fixture.hide).not.toHaveBeenCalled();
    view.unmount();
    expect(fixture.chromeListener).toBeNull();
    act(() => send(update));
    expect(onChromeChange).toHaveBeenCalledTimes(2);
  });

  it.each(["workspace", "conversation", "session", "draft", "mode", "composer", "pending"] as const)(
    "a source theme event checks the live task before the next React render: %s", async change => {
      const onChromeChange = vi.fn();
      fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true,
        serverPid: 42, presentationId: "live-source" });
      render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={onChromeChange} />);
      await waitFor(() => expect(fixture.chromeListener).toBeTypeOf("function"));
      onChromeChange.mockClear();
      if (change === "workspace") fixture.state.workingDirectory = "/other";
      if (change === "conversation") fixture.state.conversationId = "other-conversation";
      if (change === "session") fixture.sessionId = "other-session";
      if (change === "draft") fixture.state.activeConversationDraftId = "other-draft";
      if (change === "mode") fixture.state.appMode = "cowork";
      if (change === "composer") fixture.state.composerDraftsReady = false;
      if (change === "pending") fixture.state.pendingConversationSwitchId = "other-conversation";
      act(() => fixture.chromeListener!({ workspaceRoot: "/workspace", serverPid: 42,
        presentationId: "live-source", chrome: { height: 35 } }));
      expect(onChromeChange).not.toHaveBeenCalled();
    });

  it("an older fallback state cannot repaint a newer live source theme", async () => {
    const poll = captureStatePoll(), onChromeChange = vi.fn();
    const identity = { workspaceRoot: "/workspace", serverPid: 42, presentationId: "live-source" };
    fixture.show.mockResolvedValue({ ...identity, status: "ready", visible: true });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={onChromeChange} />);
    await waitFor(() => expect(fixture.chromeListener).toBeTypeOf("function"));
    let finishRead!: (state: VSCodeWorkbenchState) => void;
    fixture.getState.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    await poll();
    const chrome = { height: 35, theme: { type: "dark", colors: {} } } as const;
    onChromeChange.mockClear();
    act(() => fixture.chromeListener!({ ...identity, chrome }));
    await act(async () => finishRead({ ...identity, status: "ready", visible: true,
      chrome: { height: 35, theme: { type: "light", colors: {} } } }));
    expect(onChromeChange).toHaveBeenCalledExactlyOnceWith(chrome);
  });

  it("boots an occluded source with the same original first-delivery receipt and restores its geometry without a new session", async () => {
    const tab = legacyDraft(); fixture.drafts.set(tab.path, tab); admitFixtureScope();
    const admittedShow = fixture.show.getMockImplementation()!;
    fixture.show.mockImplementation(async payload => ({ ...await admittedShow(payload), visible: payload.bounds.width > 0 && payload.bounds.height > 0 }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await waitFor(() => expect(fixture.restore).toHaveBeenCalledOnce());
    expect(fixture.show.mock.calls[0][0].bounds).toEqual({ x: 0, y: 40, width: 0, height: 0,
      startupBounds: { x: 0, y: 40, width: 1440, height: 860 } });
    expect(fixture.restore.mock.calls[0][0].snapshotJson).toBe(JSON.stringify(tab));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.resize).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 1440, height: 860 }));
    expect(fixture.show).toHaveBeenCalledOnce(); expect(fixture.hide).not.toHaveBeenCalled();
    expect(fixture.restore).toHaveBeenCalledOnce();
  });

  it("retains the first-delivery permission if occlusion appears while an incremental original draft reservation commits", async () => {
    fixture.state.editorTabs = [];
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    const reserve = fixture.reserve.getMockImplementation()!;
    let commit!: () => void;
    fixture.reserve.mockImplementationOnce(async (...args) => {
      const result = await reserve(...args);
      await new Promise<void>(resolve => { commit = resolve; });
      return result;
    });
    const tab = legacyDraft(); fixture.drafts.set(tab.path, tab); fixture.state.editorTabs = [tab];
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(commit).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await act(async () => commit());
    await waitFor(() => expect(fixture.restore).toHaveBeenCalledOnce());
    expect(fixture.restore.mock.calls[0][0].snapshotJson).toBe(JSON.stringify(tab));
    expect(fixture.show).toHaveBeenCalledOnce(); expect(fixture.hide).not.toHaveBeenCalled();
  });

  it("commits the full immutable original snapshot before source show and sends its body only through the original command bridge", async () => {
    const tab = legacyDraft(); fixture.drafts.set(tab.path, tab); admitFixtureScope();
    let commit!: () => void;
    const reserving = fixture.reserve.getMockImplementation()!;
    fixture.reserve.mockImplementation(async (...args) => { await new Promise<void>(resolve => { commit = resolve; }); return reserving(...args); });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.reserve).toHaveBeenCalledOnce());
    expect(fixture.show).not.toHaveBeenCalled(); expect(fixture.restore).not.toHaveBeenCalled();
    await act(async () => commit());
    await waitFor(() => expect(fixture.restore).toHaveBeenCalledOnce());
    const snapshotJson = JSON.stringify(tab), fingerprint = createHash("sha256").update(snapshotJson).digest("hex");
    expect(fixture.reserve.mock.calls[0].slice(0, 3)).toEqual(["/workspace", "notes.txt", snapshotJson]);
    expect(fixture.restore.mock.calls[0][0]).toMatchObject({ workspaceRoot: "/workspace", path: "/workspace/notes.txt", epoch: 1,
      snapshotJson, fingerprint, ownerId: "owned-window", requestOwner: { session_id: "owned-session", conversation_id: "owned-conversation" } });
    const admission = fixture.show.mock.calls[0][0].migration;
    expect(JSON.stringify(admission)).not.toContain(tab.content);
    expect(JSON.stringify(admission)).not.toContain(tab.original);
    expect(admission.candidates[0].allowFirstApply).toBe(true);
    expect(fixture.drafts.get(tab.path)).toEqual(tab);
  });

  it("protects an existing receipt even after the ordinary legacy draft row disappeared and never replays its old body", async () => {
    const tab = legacyDraft(), snapshotJson = JSON.stringify(tab);
    fixture.receipts[tab.path] = { version: 1, ownerId: "owned-window", workspace: "/workspace", path: tab.path, state: "owned",
      attemptId: "persisted-attempt", fingerprint: createHash("sha256").update(snapshotJson).digest("hex"), originalSnapshot: tab };
    admitFixtureScope(); render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(fixture.reserve).not.toHaveBeenCalled(); expect(fixture.restore).not.toHaveBeenCalled();
    expect(fixture.show.mock.calls[0][0].migration.candidates).toEqual([expect.objectContaining({ legacyPath: tab.path, receiptState: "owned", allowFirstApply: false })]);
    expect(fixture.receipts[tab.path].originalSnapshot).toEqual(tab);
  });

  it("retains a late owner receipt without granting its original body to the new task", async () => {
    const tab = legacyDraft(); fixture.drafts.set(tab.path, tab); admitFixtureScope();
    let commit!: () => void;
    const reserving = fixture.reserve.getMockImplementation()!;
    fixture.reserve.mockImplementation(async (...args) => { await new Promise<void>(resolve => { commit = resolve; }); return reserving(...args); });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.reserve).toHaveBeenCalledOnce());
    fixture.state.conversationId = "new-task";
    await act(async () => commit());
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.restore).not.toHaveBeenCalled();
    expect(fixture.receipts[tab.path].state).toBe("reserved");
    expect(fixture.receipts[tab.path].originalSnapshot).toEqual(tab);
  });

  it.each(["body", "metadata", "closed", "visible-tab"] as const)("revokes the unused original source scope when the full legacy snapshot changes during startup: %s", async kind => {
    const tab = legacyDraft(); fixture.drafts.set(tab.path, tab); admitFixtureScope();
    const show = fixture.show.getMockImplementation()!;
    fixture.show.mockImplementation(async payload => {
      const result = await show(payload);
      if (kind === "closed") fixture.drafts.delete(tab.path);
      else if (kind === "visible-tab") fixture.state.editorTabs = [{ ...tab, content: "newer visible body" }];
      else fixture.drafts.set(tab.path, { ...tab, ...(kind === "body" ? { content: "newer cached body" } : { lastActivated: 99 }) });
      return result;
    });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.updateScope).toHaveBeenCalledOnce());
    expect(fixture.restore).not.toHaveBeenCalled();
    expect(fixture.flush).toHaveBeenCalledTimes(2);
    expect(fixture.updateScope.mock.calls[0][0].migration.candidates).toEqual([expect.objectContaining({ path: tab.path, allowFirstApply: false })]);
    expect(fixture.receipts[tab.path]).toMatchObject({ state: "reserved", originalSnapshot: tab });
  });

  it("does not start an unprotected source while the original task switch is pending", async () => {
    fixture.state.pendingConversationSwitchId = "next-task";
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await act(async () => {});
    expect(fixture.show).not.toHaveBeenCalled(); expect(fixture.restore).not.toHaveBeenCalled();
  });

  it("retains a committed reservation when the original task switch starts before source admission", async () => {
    const tab = legacyDraft(); fixture.drafts.set(tab.path, tab); admitFixtureScope();
    const reserving = fixture.reserve.getMockImplementation()!;
    fixture.reserve.mockImplementation(async (...args) => {
      const result = await reserving(...args); fixture.state.pendingConversationSwitchId = "next-task"; return result;
    });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.reserve).toHaveBeenCalledOnce());
    expect(fixture.show).not.toHaveBeenCalled(); expect(fixture.restore).not.toHaveBeenCalled();
    expect(fixture.receipts[tab.path]).toMatchObject({ state: "reserved", originalSnapshot: tab });
  });

  it("acknowledges the actual source event only after the original owner receipt transaction resolves", async () => {
    const tab = legacyDraft(); fixture.drafts.set(tab.path, tab); admitFixtureScope();
    fixture.getState.mockImplementation(async () => ({ status: "ready", visible: true, serverPid: 42,
      migrationEvents: [{ id: "source-owned-event", windowKey: "owned-window", workspaceRoot: "/workspace", epoch: 1,
        path: "/workspace/notes.txt", legacyPath: "notes.txt", attemptId: fixture.receipts[tab.path].attemptId,
        fingerprint: fixture.receipts[tab.path].fingerprint, state: "owned", producer: "original-bulk-text-edit" }] }));
    let commit!: () => void;
    fixture.updateReceipt.mockImplementation(() => new Promise<boolean>(resolve => { commit = () => resolve(true); }));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.updateReceipt).toHaveBeenCalledOnce());
    expect(fixture.ack).not.toHaveBeenCalled();
    await act(async () => commit());
    await waitFor(() => expect(fixture.ack).toHaveBeenCalledOnce());
    expect(fixture.ack.mock.calls[0][0][0]).toMatchObject({ id: "source-owned-event", state: "owned", producer: "original-bulk-text-edit" });
    expect(fixture.receipts[tab.path].originalSnapshot).toEqual(tab);
  });
});

describe("complete source workbench presentation", () => {
  it("uses the same source's live visibility when an occluded show reply arrives after the dialog closes", async () => {
    let finishShow!: (state: unknown) => void;
    fixture.show.mockImplementationOnce(() => new Promise(resolve => { finishShow = resolve; }));
    fixture.resize.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 });
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await waitFor(() => expect(finishShow).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.resize).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 1440, height: 860 }));
    await act(async () => finishShow({ workspaceRoot: "/workspace", status: "ready", visible: false, serverPid: 42 }));
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    expect(fixture.getState).not.toHaveBeenCalled();
    expect(view.container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("awaits the main geometry acknowledgement even when its restoring rAF has not run", async () => {
    let finishShow!: (state: unknown) => void, finishResize!: (state: unknown) => void;
    vi.stubGlobal("requestAnimationFrame", () => 1);
    fixture.show.mockImplementationOnce(() => new Promise(resolve => { finishShow = resolve; }));
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { finishResize = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await waitFor(() => expect(finishShow).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(fixture.resize).not.toHaveBeenCalled();
    await act(async () => finishShow({ workspaceRoot: "/workspace", status: "ready", visible: false, serverPid: 42 }));
    await waitFor(() => expect(finishResize).toBeTypeOf("function"));
    expect(view.container.firstElementChild?.getAttribute("data-source-status")).toBe("starting");
    expect(fixture.folderRequestListener).toBeNull();
    await act(async () => finishResize({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 }));
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    expect(view.container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(fixture.resize).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 40, width: 1440, height: 860 });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  const folderRequest = (requestId: string, serverPid = 42): VSCodeWorkspaceFolderRequest => ({ requestId, serverPid,
    windowKey: "owned-window", sourceWorkspaceRoot: "/workspace", workspaceRoot: "/target",
    requestOwner: { session_id: "owned-session", conversation_id: "owned-conversation" } });

  const draftFolderRequest = (requestId: string): VSCodeWorkspaceFolderRequest => ({ requestId, serverPid: 42,
    windowKey: "owned-window", sourceWorkspaceRoot: "", workspaceRoot: "/target",
    draftOwner: { session_id: "owned-session", draft_id: "owned-draft" } });

  const emptyRequest = (requestId: string): VSCodeWorkspaceFolderRequest => ({ requestId, serverPid: 42,
    kind: "empty", windowKey: "owned-window", sourceWorkspaceRoot: "/workspace", workspaceRoot: "",
    requestOwner: { session_id: "owned-session", conversation_id: "owned-conversation" } });

  it("flushes the old writer before the original empty claim and selects only the current empty owner", async () => {
    const request = emptyRequest("close-workspace"); fixture.claimFolderRequest.mockResolvedValueOnce(request);
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    let flushed!: () => void;
    fixture.flush.mockImplementationOnce(() => new Promise<void>(resolve => { flushed = resolve; }));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(flushed).toBeTypeOf("function"));
    expect(fixture.claimFolderRequest).not.toHaveBeenCalled(); expect(fixture.activateEmpty).not.toHaveBeenCalled();
    await act(async () => flushed());
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.claimFolderRequest).toHaveBeenCalledExactlyOnceWith(request.requestId);
    expect(fixture.activateEmpty).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    expect(fixture.activateEmpty.mock.calls[0][0]()).toBe(true);
    expect(fixture.activateFolder).not.toHaveBeenCalled();
    expect(fixture.state.workingDirectory).toBe("/workspace");
  });

  it("retains the old owner when the original empty claim vetoes and releases its navigation", async () => {
    const request = emptyRequest("veto-close"); fixture.claimFolderRequest.mockResolvedValueOnce(null);
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.activateEmpty).not.toHaveBeenCalled(); expect(fixture.activateFolder).not.toHaveBeenCalled();
    expect(fixture.state.workingDirectory).toBe("/workspace"); expect(fixture.state.conversationId).toBe("owned-conversation");
  });

  it("does not claim an empty owner after its task changes during writer flush", async () => {
    const request = emptyRequest("cancel-before-veto");
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    let flushed!: () => void;
    fixture.flush.mockImplementationOnce(() => new Promise<void>(resolve => { flushed = resolve; }));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(flushed).toBeTypeOf("function"));
    fixture.state.conversationId = "later-conversation";
    await act(async () => flushed());
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.claimFolderRequest).not.toHaveBeenCalled(); expect(fixture.activateEmpty).not.toHaveBeenCalled();
  });

  it("keeps the old owner and finishes an empty request when preserving its writer fails", async () => {
    const request = emptyRequest("failed-empty-flush");
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    fixture.flush.mockRejectedValueOnce(new Error("Keep the original writer"));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.claimFolderRequest).not.toHaveBeenCalled(); expect(fixture.activateEmpty).not.toHaveBeenCalled();
    expect(fixture.state.workingDirectory).toBe("/workspace"); expect(fixture.state.conversationId).toBe("owned-conversation");
  });

  it("cannot select an empty draft from a late claim or an undiscriminated empty folder path", async () => {
    let resolveClaim!: (request: VSCodeWorkspaceFolderRequest) => void;
    fixture.claimFolderRequest.mockImplementationOnce(() => new Promise(resolve => { resolveClaim = resolve; }));
    const request = emptyRequest("late-empty"), view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(resolveClaim).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible={false} />);
    await act(async () => resolveClaim(request));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.activateEmpty).not.toHaveBeenCalled();
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    const invalid = { ...folderRequest("empty-folder"), workspaceRoot: "" };
    fixture.claimFolderRequest.mockResolvedValueOnce(invalid);
    act(() => fixture.folderRequestListener!(invalid));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(invalid.requestId));
    expect(fixture.activateFolder).not.toHaveBeenCalled(); expect(fixture.activateEmpty).not.toHaveBeenCalled();
  });

  function prepareEmptyDraft() {
    fixture.state.workingDirectory = ""; fixture.state.conversationId = null; fixture.state.activeConversationDraftId = "owned-draft";
    fixture.show.mockResolvedValue({ workspaceRoot: "", status: "ready", visible: true, serverPid: 42 });
    fixture.getState.mockResolvedValue({ workspaceRoot: "", status: "ready", visible: true, serverPid: 42 });
  }

  it("refreshes the restored empty workbench after the same draft connects and can open its first folder", async () => {
    prepareEmptyDraft();
    fixture.state.isConnected = false;
    const view = render(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    expect(fixture.show).toHaveBeenCalledOnce();
    act(() => fixture.folderRequestListener!(draftFolderRequest("offline")));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith("offline"));
    expect(fixture.claimFolderRequest).not.toHaveBeenCalled();

    fixture.state.isConnected = true;
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledTimes(2));
    expect(fixture.show).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceRoot: "" }));
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    const request = draftFolderRequest("restored");
    fixture.claimFolderRequest.mockResolvedValueOnce(request);
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith("restored"));
    expect(fixture.activateFolder).toHaveBeenCalledExactlyOnceWith("/target", "code", undefined, false, expect.any(Function), { requestId: request.requestId });
    expect(fixture.activateFolder.mock.calls[0][4]()).toBe(true);
  });

  it("rejects a pending empty-window claim across a disconnect and reconnect with unchanged draft and session IDs", async () => {
    prepareEmptyDraft();
    let resolveClaim!: (request: VSCodeWorkspaceFolderRequest) => void;
    fixture.claimFolderRequest.mockImplementationOnce(() => new Promise(resolve => { resolveClaim = resolve; }));
    const request = draftFolderRequest("prior-connection");
    const view = render(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(resolveClaim).toBeTypeOf("function"));
    for (const connected of [false, true]) {
      fixture.state.isConnected = connected;
      view.rerender(<NativeVSCodeWorkbench workspaceRoot="" />);
      await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    }
    await act(async () => resolveClaim(request));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.activateFolder).not.toHaveBeenCalled();
  });

  it("keeps a folder workbench presented when the conversation reconnects with the same owner", async () => {
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    for (const connected of [false, true]) {
      fixture.state.isConnected = connected;
      view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    }
    expect(fixture.show).toHaveBeenCalledOnce();
    expect(fixture.hide).not.toHaveBeenCalled();
  });

  it("admits the first source folder through the current composer draft and existing workspace activation", async () => {
    prepareEmptyDraft();
    const request = draftFolderRequest("first-folder"); fixture.claimFolderRequest.mockResolvedValueOnce(request);
    render(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(fixture.activateFolder).toHaveBeenCalledWith("/target", "code", undefined, false, expect.any(Function), { requestId: request.requestId }));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.state.conversationId).toBeNull();
    expect(fixture.state.activeConversationDraftId).toBe("owned-draft");
    expect(fixture.activateFolder.mock.calls[0][4]()).toBe(true);
  });

  it.each(["draft", "session", "pending", "window", "pid", "disconnected", "root", "conversation", "mode"])(
    "rejects a first-folder request after its %s identity changes", async invalid => {
      prepareEmptyDraft();
      const request = draftFolderRequest(`stale-${invalid}`);
      render(<NativeVSCodeWorkbench workspaceRoot="" />);
      await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
      if (invalid === "draft") fixture.state.activeConversationDraftId = "next-draft";
      if (invalid === "session") fixture.sessionId = "next-session";
      if (invalid === "pending") fixture.state.pendingConversationSwitchId = "next-conversation";
      if (invalid === "window") request.windowKey = "foreign-window";
      if (invalid === "pid") request.serverPid = 41;
      if (invalid === "disconnected") fixture.state.isConnected = false;
      if (invalid === "root") fixture.state.workingDirectory = "/next";
      if (invalid === "conversation") fixture.state.conversationId = "materialized-task";
      if (invalid === "mode") fixture.state.appMode = "cowork";
      act(() => fixture.folderRequestListener!(request));
      await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
      expect(fixture.claimFolderRequest).not.toHaveBeenCalled();
      expect(fixture.activateFolder).not.toHaveBeenCalled();
    },
  );

  it("refreshes an empty source scope when the selected composer draft changes and cancels the previous claim", async () => {
    prepareEmptyDraft();
    let resolveClaim!: (request: VSCodeWorkspaceFolderRequest) => void;
    fixture.claimFolderRequest.mockImplementationOnce(() => new Promise(resolve => { resolveClaim = resolve; }));
    const request = draftFolderRequest("old-draft-claim"), view = render(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    act(() => fixture.folderRequestListener!(request));
    await waitFor(() => expect(resolveClaim).toBeTypeOf("function"));
    fixture.state.activeConversationDraftId = "next-draft";
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledTimes(2));
    await act(async () => resolveClaim(request));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith(request.requestId));
    expect(fixture.activateFolder).not.toHaveBeenCalled();
  });

  it("finishes stale-PID or foreign-owner navigation requests without activating them", async () => {
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    fixture.folderRequestListener!(folderRequest("stale-pid", 41));
    fixture.folderRequestListener!({ ...folderRequest("foreign-owner"), windowKey: "other-window" });
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledTimes(2));
    expect(fixture.finishFolderRequest).toHaveBeenNthCalledWith(1, "stale-pid");
    expect(fixture.finishFolderRequest).toHaveBeenNthCalledWith(2, "foreign-owner");
    expect(fixture.claimFolderRequest).not.toHaveBeenCalled();
    expect(fixture.activateFolder).not.toHaveBeenCalled();
  });

  it("cancels an admitted folder request when its source view becomes hidden during claim", async () => {
    let resolveClaim!: (request: VSCodeWorkspaceFolderRequest) => void;
    fixture.claimFolderRequest.mockImplementationOnce(() => new Promise(resolve => { resolveClaim = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    fixture.folderRequestListener!(folderRequest("owner-cancelled"));
    await waitFor(() => expect(fixture.claimFolderRequest).toHaveBeenCalledWith("owner-cancelled"));
    const startupFlushCount = fixture.flush.mock.calls.length;
    fixture.folderRequestListener!(folderRequest("duplicate-navigation"));
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith("duplicate-navigation"));
    expect(fixture.claimFolderRequest).toHaveBeenCalledOnce();
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible={false} />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeNull());
    await act(async () => { resolveClaim(folderRequest("owner-cancelled")); });
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith("owner-cancelled"));
    expect(fixture.flush).toHaveBeenCalledTimes(startupFlushCount);
    expect(fixture.activateFolder).not.toHaveBeenCalled();
  });

  it("releases the request slot even when finishing a cancelled navigation fails", async () => {
    let resolveClaim!: (request: VSCodeWorkspaceFolderRequest) => void;
    fixture.claimFolderRequest.mockImplementationOnce(() => new Promise(resolve => { resolveClaim = resolve; }));
    fixture.finishFolderRequest.mockRejectedValueOnce(new Error("navigation already closed"));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    fixture.folderRequestListener!(folderRequest("cancelled-finish-fails"));
    await waitFor(() => expect(fixture.claimFolderRequest).toHaveBeenCalledWith("cancelled-finish-fails"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible={false} />);
    await act(async () => { resolveClaim(folderRequest("cancelled-finish-fails")); });
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith("cancelled-finish-fails"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    fixture.folderRequestListener!(folderRequest("next-navigation"));
    await waitFor(() => expect(fixture.activateFolder).toHaveBeenCalledOnce());
    expect(fixture.claimFolderRequest).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(fixture.finishFolderRequest).toHaveBeenCalledWith("next-navigation"));
  });

  it("the existing state poll restores the same visible workspace after its normal close and original profile restart", async () => {
    const poll = captureStatePoll();
    fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "original-presentation" });
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    const { container } = view;
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "closed", visible: false, serverPid: 42 });
    await poll(); expect(screen.getByRole("alert").textContent).toContain("stopped");
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "starting", visible: false, serverPid: 43 });
    await poll(); expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("starting");
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 43, presentationId: "restored-presentation" });
    await poll(); expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(container.firstElementChild?.getAttribute("data-server-pid")).toBe("43");
    expect(screen.queryByRole("alert")).toBeNull();expect(fixture.show).toHaveBeenCalledOnce();
    expect(fixture.resize.mock.calls.at(-1)?.[0]).toMatchObject({ width: 1440, height: 860,
      presentation: { id: "restored-presentation" } });
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await waitFor(() => expect(fixture.resize.mock.calls.at(-1)?.[0].occlusion).toMatchObject({
      presentationId: "restored-presentation", serverPid: 43,
    }));
  });

  it("discards the previous capture when the same source process acquires a replacement presentation", async () => {
    const poll = captureStatePoll();
    fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "before-veto" });
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(view.container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    let oldCapture!: (state: VSCodeWorkbenchState) => void, freshCapture!: (state: VSCodeWorkbenchState) => void;
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { oldCapture = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { freshCapture = resolve; }));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await waitFor(() => expect(oldCapture).toBeTypeOf("function"));
    const oldRequest = fixture.resize.mock.calls.at(-1)![0].occlusion;
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: false,
      serverPid: 42, presentationId: "after-veto" });
    await poll();
    await waitFor(() => expect(freshCapture).toBeTypeOf("function"));
    const freshRequest = fixture.resize.mock.calls.at(-1)![0].occlusion;
    expect(freshRequest).toMatchObject({ presentationId: "after-veto", serverPid: 42 });
    await act(async () => oldCapture({ workspaceRoot: "/workspace", status: "ready", visible: false, serverPid: 42,
      occlusionSnapshot: { ...oldRequest, dataUrl: "data:image/png;base64,b2xk" } }));
    expect(view.container.querySelector(".mc-native-vscode-occluded-snapshot")).toBeNull();
    await act(async () => freshCapture({ workspaceRoot: "/workspace", status: "ready", visible: false, serverPid: 42,
      occlusionSnapshot: { ...freshRequest, dataUrl: "data:image/png;base64,bmV3" } }));
    expect(view.container.querySelector<HTMLImageElement>(".mc-native-vscode-occluded-snapshot")?.src).toBe("data:image/png;base64,bmV3");
    expect(fixture.show).toHaveBeenCalledOnce();
  });

  it("rejects queued shell actions from a replaced presentation in the same process and workspace", async () => {
    const poll = captureStatePoll(), onShellAction = vi.fn();
    fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: 42, presentationId: "before-shell-recovery" });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onShellAction={onShellAction} />);
    await waitFor(() => expect(fixture.shellActionListener).toBeTypeOf("function"));
    const send = fixture.shellActionListener!;
    const oldAction = { kind: "toggle-chat", workspaceRoot: "/workspace", serverPid: 42,
      presentationId: "before-shell-recovery" } as const;
    const freshAction = { ...oldAction, presentationId: "after-shell-recovery" };
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: 42, presentationId: "after-shell-recovery", shellActions: [oldAction, freshAction] });
    await poll();
    expect(onShellAction).toHaveBeenCalledExactlyOnceWith(freshAction);
    act(() => { send(oldAction); send(freshAction); });
    expect(onShellAction).toHaveBeenCalledTimes(2);
    expect(onShellAction).toHaveBeenLastCalledWith(freshAction);
    expect(fixture.show).toHaveBeenCalledOnce();
  });

  it.each(["workspace", "conversation", "session", "draft", "mode", "composer", "pending", "unmounted"] as const)(
    "a late state read cannot adopt another presentation after its owner changes: %s", async change => {
      const poll = captureStatePoll(), chromeChange = vi.fn();
      fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true,
        serverPid: 42, presentationId: "owned-presentation" });
      const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={chromeChange} />);
      await waitFor(() => expect(view.container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
      let finishRead!: (state: VSCodeWorkbenchState) => void;
      fixture.getState.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
      await poll();
      if (change === "workspace") fixture.state.workingDirectory = "/other";
      if (change === "conversation") fixture.state.conversationId = "other-conversation";
      if (change === "session") fixture.sessionId = "other-session";
      if (change === "draft") fixture.state.activeConversationDraftId = "other-draft";
      if (change === "mode") fixture.state.appMode = "cowork";
      if (change === "composer") fixture.state.composerDraftsReady = false;
      if (change === "pending") fixture.state.pendingConversationSwitchId = "other-conversation";
      if (change === "unmounted") view.unmount();
      const resizeCalls = fixture.resize.mock.calls.length, chromeCalls = chromeChange.mock.calls.length;
      // Store changes intentionally precede the next React render. The old
      // in-flight response must check the live owner rather than its closure.
      await act(async () => finishRead({ workspaceRoot: "/workspace", status: "ready", visible: true,
        serverPid: 43, presentationId: "foreign-presentation" }));
      expect(fixture.resize.mock.calls.length).toBe(resizeCalls);
      expect(chromeChange.mock.calls.length).toBe(chromeCalls);
      if (change !== "unmounted") expect(view.container.firstElementChild?.getAttribute("data-server-pid")).toBe("42");
    });

  it("an interrupted original state read recovers only after the original source owner changes, while a stable ready source error remains visible", async () => {
    const poll = captureStatePoll();
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    fixture.getState.mockRejectedValueOnce(new Error("Original state read unavailable"));
    await poll();expect(screen.getByRole("alert").textContent).toContain("Original state read unavailable");
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 });
    await poll();expect(screen.getByRole("alert").textContent).toContain("Original state read unavailable");
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 43 });
    await poll();expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(fixture.show).toHaveBeenCalledOnce();expect(fixture.ack).not.toHaveBeenCalled();
  });

  it.each(["receipt", "ack"] as const)("a %s failure stays failed across empty ready observations until the actual original event commits and acknowledges", async failure => {
    const tab = legacyDraft(), snapshotJson = JSON.stringify(tab), poll = captureStatePoll();
    fixture.receipts[tab.path] = { version: 1, ownerId: "owned-window", workspace: "/workspace", path: tab.path, state: "owned",
      attemptId: "persisted-attempt", fingerprint: createHash("sha256").update(snapshotJson).digest("hex"), originalSnapshot: tab };
    admitFixtureScope();
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "closed", visible: false, serverPid: 42 });
    await poll();
    const event = { id: "source-owned-event", windowKey: "owned-window", workspaceRoot: "/workspace", epoch: 1,
      path: "/workspace/notes.txt", legacyPath: "notes.txt", attemptId: "persisted-attempt", fingerprint: fixture.receipts[tab.path].fingerprint, state: "owned", producer: "original-bulk-text-edit" };
    const ready = { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 43 };
    fixture.getState.mockResolvedValue(ready);
    if (failure === "receipt") fixture.updateReceipt.mockRejectedValueOnce(new Error("Original receipt transaction failed"));
    else fixture.ack.mockRejectedValueOnce(new Error("Original source acknowledgement failed"));
    fixture.getState.mockResolvedValueOnce({ ...ready, migrationEvents: [event] });
    await poll();expect(screen.getByRole("alert").textContent).toContain(failure === "receipt" ? "receipt transaction failed" : "source acknowledgement failed");
    fixture.getState.mockResolvedValueOnce(ready);
    await poll();expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("failed");
    const otherTab = { ...tab, path: "other.txt" }, otherJson = JSON.stringify(otherTab);
    fixture.receipts[otherTab.path] = { ...fixture.receipts[tab.path], path: otherTab.path, originalSnapshot: otherTab,
      attemptId: "other-attempt", fingerprint: createHash("sha256").update(otherJson).digest("hex") };
    const otherEvent = { ...event, id: "other-owned-event", path: "/workspace/other.txt", legacyPath: "other.txt",
      attemptId: "other-attempt", fingerprint: fixture.receipts[otherTab.path].fingerprint };
    fixture.getState.mockResolvedValueOnce({ ...ready, migrationEvents: [otherEvent] });
    await poll();expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("failed");
    expect(fixture.ack).toHaveBeenCalledWith([otherEvent]);
    for (const patch of [{ id: "same-candidate-new-event" }, { epoch: 2 }, { producer: "different-original-producer" }]) {
      const differentIdentity = { ...event, ...patch };
      fixture.getState.mockResolvedValueOnce({ ...ready, migrationEvents: [differentIdentity] });
      await poll();expect(fixture.ack).toHaveBeenCalledWith([differentIdentity]);
      expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("failed");
    }
    fixture.getState.mockResolvedValueOnce({ ...ready, migrationEvents: [event] });
    await poll();expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(fixture.receipts[tab.path].originalSnapshot).toEqual(tab);expect(fixture.restore).not.toHaveBeenCalled();
  });

  it("a stable read error on an already observed successor cannot recover through that same source PID", async () => {
    const poll = captureStatePoll();
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    const successor = { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 43 };
    fixture.getState.mockResolvedValue(successor);
    await poll();expect(container.firstElementChild?.getAttribute("data-server-pid")).toBe("43");
    fixture.getState.mockRejectedValueOnce(new Error("Stable successor read failure"));
    await poll();await poll();
    expect(screen.getByRole("alert").textContent).toContain("Stable successor read failure");
    expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("failed");
  });

  it("a blocked receipt commit keeps source polling serial and refreshes the actual source owner after acknowledging", async () => {
    const tab = legacyDraft(), poll = captureStatePoll();
    fixture.receipts[tab.path] = { version: 1, ownerId: "owned-window", workspace: "/workspace", path: tab.path, state: "owned",
      attemptId: "persisted-attempt", fingerprint: createHash("sha256").update(JSON.stringify(tab)).digest("hex"), originalSnapshot: tab };
    admitFixtureScope();
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    const event = { id: "observed-before-close", windowKey: "owned-window", workspaceRoot: "/workspace", epoch: 1,
      path: "/workspace/notes.txt", legacyPath: "notes.txt", attemptId: "persisted-attempt", fingerprint: fixture.receipts[tab.path].fingerprint,
      state: "owned", producer: "original-bulk-text-edit" };
    let release!: () => void;
    fixture.updateReceipt.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true); }));
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, migrationEvents: [event] });
    fixture.getState.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 43 });
    const before = fixture.getState.mock.calls.length;
    await poll();await poll();expect(fixture.getState.mock.calls.length).toBe(before + 1);
    expect(fixture.ack).not.toHaveBeenCalled();
    await act(async () => release());
    expect(fixture.ack).toHaveBeenCalledWith([event]);
    expect(fixture.getState.mock.calls.length).toBe(before + 2);
    expect(container.firstElementChild?.getAttribute("data-server-pid")).toBe("43");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("waits for the restored native geometry acknowledgement before opening a file queued behind a dialog", async () => {
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    expect(fixture.resize).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 0, height: 0 });
    const request: EditorOpenRequest = { id: "behind-dialog", path: "src/queued.ts" };
    fixture.state.editorOpenRequests = [request]; fixture.state.activeEditorOpenRequestId = request.id;
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    expect(fixture.openFile).not.toHaveBeenCalled();
    vi.stubGlobal("requestAnimationFrame", () => 1);
    let finishResize!: (state: unknown) => void;
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { finishResize = resolve; }));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(fixture.openFile).not.toHaveBeenCalled();
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    await waitFor(() => expect(finishResize).toBeTypeOf("function"));
    expect(fixture.resize).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 1440, height: 860 });
    await act(async () => finishResize({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 }));
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledWith(request.id));
    expect(fixture.openFile).toHaveBeenCalledExactlyOnceWith({ workspaceRoot: "/workspace", path: "src/queued.ts", preserveFocus: false });
    expect(fixture.show).toHaveBeenCalledOnce(); expect(fixture.hide).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("preserves newer chat input across a pending resize and an already queued Explorer reveal", async () => {
    const ready = { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "source" };
    fixture.show.mockResolvedValue(ready);
    const chatInputEpoch = { current: 1 };
    const frame = () => <NativeVSCodeWorkbench workspaceRoot="/workspace" chatInputEpoch={chatInputEpoch} />;
    const view = render(frame());
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    let finish!: (state: unknown) => void;
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(ready);
    fixture.state.editorOpenRequests = [{ id: "open", path: "file.txt", preserveFocus: false }];
    fixture.state.activeEditorOpenRequestId = "open";
    fixture.state.fileTreeRevealRequests = [{ id: "folder", path: "src", kind: "folder", workspaceRoot: "/workspace" }];
    view.rerender(frame());
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(fixture.openFile).not.toHaveBeenCalled();
    chatInputEpoch.current++;
    await act(async () => finish(ready));
    await waitFor(() => expect(fixture.state.fileTreeRevealRequests).toEqual([]));
    expect(fixture.openFile.mock.calls.map(([intent]) => intent)).toEqual([
      expect.objectContaining({ path: "file.txt", preserveFocus: true }),
      { workspaceRoot: "/workspace", path: "src", revealInExplorer: true, preserveFocus: true },
    ]);
    fixture.state.editorOpenRequests = [{ id: "new", path: "next.txt" }];
    fixture.state.activeEditorOpenRequestId = "new";
    view.rerender(frame());
    await waitFor(() => expect(fixture.openFile).toHaveBeenLastCalledWith(expect.objectContaining({ path: "next.txt", preserveFocus: false })));
  });

  it("keeps newer chat focus when a hidden source reopens with multiple files and an Explorer request", async () => {
    const ready = { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "first" };
    const restored = { ...ready, presentationId: "second" };
    fixture.show.mockResolvedValueOnce(ready).mockResolvedValue(restored);
    const chatInputEpoch = { current: 0 };
    const frame = (visible = true) => <NativeVSCodeWorkbench workspaceRoot="/workspace" visible={visible} chatInputEpoch={chatInputEpoch} />;
    const view = render(frame());
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    let finish!: (state: unknown) => void;
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(restored);
    fixture.state.editorOpenRequests = ["more.txt", "extra.txt"].map(path => ({ id: path, path, preview: false, preserveFocus: false }));
    fixture.state.activeEditorOpenRequestId = "extra.txt";
    fixture.state.fileTreeRevealRequests = [{ id: "reveal", path: "draft.txt", kind: "file", workspaceRoot: "/workspace" }];
    view.rerender(frame());
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    chatInputEpoch.current++;
    view.rerender(frame(false));
    view.rerender(frame());
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    expect(fixture.openFile).not.toHaveBeenCalled();
    await act(async () => finish(ready));
    await waitFor(() => expect(fixture.state.fileTreeRevealRequests).toEqual([]));
    expect(fixture.state.editorOpenRequests).toEqual([]);
    expect(fixture.openFile.mock.calls.map(([intent]) => intent)).toEqual([
      expect.objectContaining({ path: "more.txt", preserveFocus: true }),
      expect.objectContaining({ path: "extra.txt", preserveFocus: true }),
      { workspaceRoot: "/workspace", path: "draft.txt", revealInExplorer: true, preserveFocus: true },
    ]);
    expect(fixture.resize).toHaveBeenLastCalledWith(expect.objectContaining({
      presentation: expect.objectContaining({ id: "second", waitForSourcePage: true }),
    }));
  });

  it("requests original startup only for the file queue and serializes a reveal behind the selected file", async () => {
    const ready = { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "retained-source" };
    fixture.show.mockResolvedValue(ready);
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    fireEvent(window, new Event("resize"));
    expect(fixture.resize.mock.calls.at(-1)?.[0].presentation.waitForSourcePage).toBeUndefined();
    let finish!: (state: unknown) => void;
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(ready);
    fixture.state.editorOpenRequests = [{ id: "open", path: "list/readme.txt", line: 1, column: 2 }];
    fixture.state.activeEditorOpenRequestId = "open";
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    fixture.state.fileTreeRevealRequests = [{ id: "folder", path: "list", kind: "folder", workspaceRoot: "/workspace" }];
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(fixture.resize.mock.calls.at(-1)?.[0].presentation).toMatchObject({ id: ready.presentationId, waitForSourcePage: true });
    expect(fixture.openFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => finish(ready));
    await waitFor(() => expect(fixture.state.fileTreeRevealRequests).toEqual([]));
    expect(fixture.resize.mock.calls.at(-1)?.[0].presentation.waitForSourcePage).toBe(true);
    expect(fixture.openFile.mock.calls.map(([intent]) => intent)).toEqual([
      expect.objectContaining({ path: "list/readme.txt", line: 1, column: 2, preserveFocus: false }),
      { workspaceRoot: "/workspace", path: "list", revealInExplorer: true },
    ]);
    expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledExactlyOnceWith("open");
    expect(fixture.state.consumeFileTreeRevealRequest).toHaveBeenCalledExactlyOnceWith("folder");
    expect(fixture.show).toHaveBeenCalledOnce();
  });

  it.each(["occluded", "hidden", "unmounted", "task-switch", "composer-recovery", "mode-switch"] as const)("retains a queued file when its owner becomes %s while native geometry is awaiting acknowledgement", async change => {
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    const request: EditorOpenRequest = { id: "interrupted-geometry", path: "src/queued.ts" };
    fixture.state.editorOpenRequests = [request];
    vi.stubGlobal("requestAnimationFrame", () => 1);
    let finishResize!: (state: unknown) => void;
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { finishResize = resolve; }));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(finishResize).toBeTypeOf("function"));
    if (change === "unmounted") view.unmount();
    else if (change === "mode-switch") fixture.state.appMode = "cowork";
    else {
      if (change === "task-switch") { fixture.state.conversationId = "next-task"; fixture.state.pendingConversationSwitchId = "next-task"; }
      if (change === "composer-recovery") fixture.state.composerDraftsReady = false;
      view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible={change !== "hidden"} occluded={change === "occluded"} />);
    }
    await act(async () => finishResize({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 }));
    expect(fixture.openFile).not.toHaveBeenCalled();
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.state.editorOpenRequests).toEqual([request]);
  });

  it.each([["process", 43], ["presentation", 42]] as const)("requires a fresh native geometry acknowledgement after the original source %s changes during a queued file attempt", async (_kind, successorPid) => {
    const poll = captureStatePoll();
    fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: 42, presentationId: "before-file-recovery" });
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    const request: EditorOpenRequest = { id: "source-restarted", path: "src/queued.ts" };
    fixture.state.editorOpenRequests = [request];
    vi.stubGlobal("requestAnimationFrame", () => 1);
    let oldResize!: (state: unknown) => void, freshResize!: (state: unknown) => void;
    fixture.resize.mockImplementationOnce(() => new Promise(resolve => { oldResize = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { freshResize = resolve; }));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(oldResize).toBeTypeOf("function"));
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: successorPid, presentationId: "after-file-recovery" });
    await poll();
    expect(view.container.firstElementChild?.getAttribute("data-server-pid")).toBe(String(successorPid));
    await act(async () => oldResize({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: 42, presentationId: "before-file-recovery" }));
    await waitFor(() => expect(freshResize).toBeTypeOf("function"));
    expect(fixture.openFile).not.toHaveBeenCalled(); expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.resize.mock.calls.at(-1)?.[0].presentation.id).toBe("after-file-recovery");
    await act(async () => freshResize({ workspaceRoot: "/workspace", status: "ready", visible: true,
      serverPid: successorPid, presentationId: "after-file-recovery" }));
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledWith(request.id));
    expect(fixture.openFile).toHaveBeenCalledOnce(); expect(fixture.show).toHaveBeenCalledOnce();
  });

  it.each([
    ["hidden", { visible: false }], ["starting", { status: "starting" }], ["closed", { status: "closed" }],
    ["failed", { status: "failed" }], ["another workspace", { workspaceRoot: "/other" }], ["another source PID", { serverPid: 43 }],
  ] as const)("retains the original file request when the native geometry acknowledgement belongs to %s", async (_name, patch) => {
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    const request: EditorOpenRequest = { id: "rejected-geometry", path: "src/queued.ts" };
    fixture.state.editorOpenRequests = [request];
    fixture.resize.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, ...patch });
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("no longer belongs to the visible workspace"));
    expect(fixture.openFile).not.toHaveBeenCalled(); expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.state.editorOpenRequests).toEqual([request]);
  });

  it("retains the queued file and the geometry error when the main resize consumer rejects", async () => {
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.folderRequestListener).toBeTypeOf("function"));
    const request: EditorOpenRequest = { id: "resize-rejected", path: "src/queued.ts" };
    fixture.state.editorOpenRequests = [request]; fixture.resize.mockRejectedValueOnce(new Error("Original geometry owner rejected"));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Original geometry owner rejected"));
    expect(fixture.openFile).not.toHaveBeenCalled(); expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.state.editorOpenRequests).toEqual([request]);
    expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
  });

  it.each(["click", "Escape"])("cancels only the failed open via %s and restores the same dirty workbench", async action => {
    const chromeChange = vi.fn(), chrome = { title: "draft.ts", height: 35 };
    const ready = { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "live", chrome };
    fixture.show.mockResolvedValue(ready);
    fixture.resize.mockImplementation(async bounds => ({ ...ready, visible: bounds.width > 0 && bounds.height > 0 }));
    const request: EditorOpenRequest = { id: "missing", path: "src/deleted.ts" };
    fixture.state.editorOpenRequests = [request];
    fixture.openFile.mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:vscodeWorkbench:openFile': Error: ENOENT: missing"));
    const originalTabs = fixture.state.editorTabs;
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={chromeChange} />);
    const cancel = await screen.findByRole("button", { name: "取消" });
    expect(screen.getByRole("alert").textContent).toContain("文件不存在或已移动");
    expect(fixture.resize.mock.calls.at(-1)?.[0]).toMatchObject({ width: 0, height: 0 });
    expect(chromeChange).toHaveBeenLastCalledWith(null);
    if (action === "Escape") {
      const retry = screen.getByRole("button", { name: "重试" });
      retry.focus();
      fireEvent.keyDown(retry, { key: "Escape", isComposing: true });
      expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
      fireEvent.keyDown(retry, { key: "Escape" });
    } else fireEvent.click(cancel);
    await waitFor(() => expect(chromeChange).toHaveBeenLastCalledWith(chrome));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledExactlyOnceWith(request.id);
    expect(fixture.resize.mock.calls.at(-1)?.[0]).toMatchObject({ width: 1440, height: 860, presentation: { id: "live" } });
    expect(fixture.show).toHaveBeenCalledOnce();
    expect(fixture.hide).not.toHaveBeenCalled();
    expect(fixture.openFile).toHaveBeenCalledOnce();
    expect(fixture.state.editorTabs).toBe(originalTabs);
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("advances to the next owned file on Cancel without consuming another task's request", async () => {
    const foreign: EditorOpenRequest = { id: "different-session", path: "private.ts",
      workspaceOwner: { session_id: "foreign-session", conversation_id: "owned-conversation" } };
    const missing: EditorOpenRequest = { id: "missing", path: "removed.ts" };
    const next: EditorOpenRequest = { id: "next", path: "next.ts", line: 7, column: 4, preview: false };
    fixture.state.editorOpenRequests = [foreign, missing, next];
    fixture.state.activeEditorOpenRequestId = next.id;
    fixture.openFile.mockRejectedValueOnce(new Error("Missing file"));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    const cancel = await screen.findByRole("button", { name: "取消" });
    fixture.sessionId = "different";
    fireEvent.click(cancel);
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    fixture.sessionId = "owned-session";
    fireEvent.click(cancel);
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest.mock.calls).toEqual([[missing.id], [next.id]]));
    expect(fixture.state.editorOpenRequests).toEqual([foreign]);
    expect(fixture.openFile.mock.calls.map(call => call[0].path)).toEqual(["removed.ts", "next.ts"]);
    expect(fixture.openFile.mock.calls[1][0]).toMatchObject({ line: 7, column: 4, preview: false, preserveFocus: false });
    expect(fixture.hide).not.toHaveBeenCalled();
  });

  it("yields the native region to Retry after a file error until the retained open succeeds", async () => {
    const poll = captureStatePoll(), chromeChange = vi.fn();
    const request: EditorOpenRequest = { id: "retry-visible", path: "moved.ts", line: 7 };
    const chrome = { title: "moved.ts", height: 35 };
    const ready = { workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, presentationId: "owner", chrome };
    fixture.show.mockResolvedValue(ready);
    fixture.state.editorOpenRequests = [request];
    fixture.openFile.mockRejectedValueOnce(new Error("Missing file"));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={chromeChange} />);
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.getByRole("alert").textContent).toContain("Missing file");
    const expectCovered = () => {
      const last = fixture.resize.mock.calls.at(-1)?.[0];
      expect(last).toMatchObject({ width: 0, height: 0, presentation: { id: "owner" } });
      expect(last.occlusion).toBeUndefined();
      expect(chromeChange).toHaveBeenLastCalledWith(null);
    };
    expectCovered();
    fixture.getState.mockResolvedValueOnce({ ...ready, visible: false });
    await poll(); fireEvent(window, new Event("resize"));
    expectCovered();
    expect(fixture.state.editorOpenRequests).toEqual([request]);
    expect(fixture.hide).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(retry); });
    expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledExactlyOnceWith(request.id);
    expect(fixture.openFile).toHaveBeenCalledTimes(2);
    expect(fixture.openFile.mock.calls[1]).toEqual(fixture.openFile.mock.calls[0]);
    expect(fixture.resize.mock.calls.at(-1)?.[0]).toMatchObject({ width: 1440, height: 860 });
    expect(chromeChange).toHaveBeenLastCalledWith(chrome);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["Error: ENOENT: no such file or directory, lstat '/Users/demo/private.txt'", "文件不存在或已移动"],
    ["TypeError: Code file is outside the trusted workspace.", "请求尝试访问当前工作区之外的路径，已被阻止。请切换到正确的工作区，或使用工作区内的路径。"],
    ["Error: EACCES: permission denied, stat '/Users/demo/ENOENT.txt'", "无法读取工作区文件，请重试。"],
    ["Error: The Code workbench file owner is no longer active.", "无法读取工作区文件，请重试。"],
  ])("keeps the file selection for Retry without exposing openFile IPC details for %s", async (detail, message) => {
    const request: EditorOpenRequest = { id: "retry-selection", path: "list/restored.txt", line: 1, column: 2, preview: false };
    fixture.state.editorOpenRequests = [request];
    fixture.openFile.mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:vscodeWorkbench:openFile': " + detail));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    const alert = await screen.findByRole("alert");
    expect(alert.querySelector("p")?.textContent).toBe(message);
    expect(fixture.state.editorOpenRequests).toEqual([request]);
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试" })); });
    expect(fixture.openFile).toHaveBeenCalledTimes(2);
    expect(fixture.openFile.mock.calls[1]).toEqual(fixture.openFile.mock.calls[0]);
    expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledExactlyOnceWith(request.id);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("restores native bounds when a replacement workbench recovers while the error is visible", async () => {
    const poll = captureStatePoll(), chromeChange = vi.fn();
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" onChromeChange={chromeChange} />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    fixture.getState.mockRejectedValueOnce(new Error("Original state read unavailable"));
    await poll();
    expect(fixture.resize.mock.calls.at(-1)?.[0]).toMatchObject({ width: 0, height: 0 });
    const chrome = { title: "restored", height: 35 };
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: false,
      serverPid: 43, presentationId: "reopened", chrome });
    await poll();
    expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(fixture.resize.mock.calls.at(-1)?.[0]).toMatchObject({ width: 1440, height: 860, presentation: { id: "reopened" } });
    expect(chromeChange).toHaveBeenLastCalledWith(chrome);
    expect(fixture.show).toHaveBeenCalledOnce();
  });

  it("a rejected file intent remains failed through an unrelated ready source observation", async () => {
    const poll = captureStatePoll();
    const request: EditorOpenRequest = { id: "failed", path: "missing.ts" };
    fixture.state.editorOpenRequests = [request];
    fixture.openFile.mockRejectedValue(new Error("Original file owner rejected"));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Original file owner rejected"));
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 43 });
    await poll();expect(screen.getByRole("alert").textContent).toContain("Original file owner rejected");
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();expect(fixture.state.editorOpenRequests).toEqual([request]);
  });

  it("a later source read failure and replacement do not overwrite or clear the retained rejected file intent", async () => {
    const poll = captureStatePoll();
    const request: EditorOpenRequest = { id: "failed", path: "missing.ts" };
    fixture.state.editorOpenRequests = [request];
    fixture.openFile.mockRejectedValue(new Error("Original missing file rejected"));
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Original missing file rejected"));
    fixture.getState.mockRejectedValueOnce(new Error("Later source read failure"));
    await poll();
    fixture.getState.mockResolvedValueOnce({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 43 });
    await poll();
    expect(screen.getByRole("alert").textContent).toContain("Original missing file rejected");
    expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("failed");
    expect(fixture.state.editorOpenRequests).toEqual([request]);expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
  });
  it("consumes the existing file-intent queue only after the original source consumer succeeds", async () => {
    const request: EditorOpenRequest = { id: "open-owned", path: "src/a.ts", line: 3, column: 2, endLine: 4, endColumn: 7, preview: false,
      workspaceOwner: { session_id: "owned-session", conversation_id: "owned-conversation" } };
    fixture.state.editorOpenRequests = [request]; fixture.state.activeEditorOpenRequestId = request.id;
    let release!: () => void;
    fixture.openFile.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.openFile).toHaveBeenCalledWith({ workspaceRoot: "/workspace", path: "src/a.ts", line: 3, column: 2,
      endLine: 4, endColumn: 7, preview: false, preserveFocus: false }));
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    await act(async () => release());
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledWith(request.id));
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("reveals the queued folder only after the visible source owns it and acknowledges the original command", async () => {
    const request: FileTreeRevealRequest = { id: "folder", path: "/workspace/src", kind: "folder", workspaceRoot: "/workspace" };
    fixture.state.fileTreeRevealRequests = [request];
    let release!: () => void;
    fixture.openFile.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" occluded />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledOnce());
    expect(fixture.openFile).not.toHaveBeenCalled();
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.openFile).toHaveBeenCalledExactlyOnceWith({
      workspaceRoot: "/workspace", path: "/workspace/src", revealInExplorer: true,
    }));
    expect(fixture.state.consumeFileTreeRevealRequest).not.toHaveBeenCalled();
    fixture.state.editorOpenRequests = [{ id: "file", path: "src/main.ts" }];
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(fixture.openFile).toHaveBeenCalledOnce();
    await act(async () => release());
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledWith("file"));
    expect(fixture.state.consumeFileTreeRevealRequest).toHaveBeenCalledExactlyOnceWith("folder");
    expect(fixture.openFile.mock.calls.map(([intent]) => intent.path)).toEqual(["/workspace/src", "src/main.ts"]);
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("discards stale workspace reveals and does not replay them under a different source", async () => {
    fixture.state.fileTreeRevealRequests = [
      { id: "old", path: "foreign.ts", kind: "folder", workspaceRoot: "/other" },
      { id: "git", path: "src/modified.ts", kind: "folder", workspaceRoot: "/workspace" },
    ];
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.state.fileTreeRevealRequests).toEqual([]));
    expect(fixture.openFile).toHaveBeenCalledExactlyOnceWith({ workspaceRoot: "/workspace", path: "src/modified.ts", revealInExplorer: true });
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
  });

  it("reports a missing reveal without preventing another row from being selected", async () => {
    fixture.state.fileTreeRevealRequests = [
      { id: "deleted", path: "deleted", kind: "folder", workspaceRoot: "/workspace" },
      { id: "present", path: "src/current.ts", kind: "folder", workspaceRoot: "/workspace" },
    ];
    fixture.openFile.mockRejectedValueOnce(new Error("File no longer exists"));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.state.fileTreeRevealRequests).toEqual([]));
    expect(fixture.pushToast).toHaveBeenCalledExactlyOnceWith("File no longer exists", "error");
    expect(view.container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(fixture.openFile.mock.calls.map(([intent]) => intent.path)).toEqual(["deleted", "src/current.ts"]);
  });

  it("localizes rejected Explorer links and still reveals the next folder without hiding dirty editors", async () => {
    const prefix = "Error invoking remote method 'minicode:vscodeWorkbench:openFile': ";
    fixture.state.fileTreeRevealRequests = ["missing", "outside", "unknown", "present"].map(path => ({
      id: path, path, kind: "folder", workspaceRoot: "/workspace",
    }));
    fixture.openFile.mockRejectedValueOnce(new Error(prefix + "Error: ENOTDIR: not a directory, stat '/Users/demo/file/sub'"))
      .mockRejectedValueOnce(new Error(prefix + "Error: Cannot reveal a path outside the Code workspace."))
      .mockRejectedValueOnce("Error: " + prefix + "Error: " + prefix + "TypeError: /Users/demo/private.txt");
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.state.fileTreeRevealRequests).toEqual([]));
    expect(fixture.pushToast.mock.calls).toEqual([
      ["文件不存在或已移动", "error"],
      ["请求尝试访问当前工作区之外的路径，已被阻止。请切换到正确的工作区，或使用工作区内的路径。", "error"],
      ["无法读取工作区文件，请重试。", "error"],
    ]);
    expect(fixture.openFile.mock.calls.map(([intent]) => intent.path)).toEqual(["missing", "outside", "unknown", "present"]);
    expect(view.container.firstElementChild?.getAttribute("data-source-status")).toBe("ready");
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("retains foreign and late file intents instead of consuming them under a new source owner", async () => {
    const foreign: EditorOpenRequest = { id: "foreign", path: "a.ts", workspaceOwner: { session_id: "foreign-session", conversation_id: "owned-conversation" } };
    const request: EditorOpenRequest = { id: "owned", path: "b.ts" };
    fixture.state.editorOpenRequests = [foreign, request]; fixture.state.activeEditorOpenRequestId = request.id;
    let release!: () => void;
    fixture.openFile.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.openFile).toHaveBeenCalledOnce());
    expect(fixture.openFile.mock.calls[0][0].path).toBe("b.ts");
    fixture.state.workingDirectory = "/other"; fixture.state.conversationId = "other-conversation";
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/other" />);
    await act(async () => release());
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.state.editorOpenRequests).toEqual([foreign, request]);
    expect(fixture.openFile).toHaveBeenCalledOnce();
  });

  it("appending a file intent does not replay the in-flight original source command", async () => {
    const first: EditorOpenRequest = { id: "first", path: "first.ts" }, second: EditorOpenRequest = { id: "second", path: "second.ts" };
    fixture.state.editorOpenRequests = [first]; fixture.state.activeEditorOpenRequestId = first.id;
    let release!: () => void;
    fixture.openFile.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.openFile).toHaveBeenCalledOnce());
    fixture.state.editorOpenRequests = [first, second]; fixture.state.activeEditorOpenRequestId = second.id;
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(fixture.openFile).toHaveBeenCalledOnce();
    await act(async () => release());
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledWith(second.id));
    expect(fixture.openFile.mock.calls.map(call => call[0].path)).toEqual(["first.ts", "second.ts"]);
    expect(fixture.state.consumeEditorOpenRequest.mock.calls.map(call => call[0])).toEqual(["first", "second"]);
  });

  it("retains a rejected original file request for explicit retry", async () => {
    const request: EditorOpenRequest = { id: "failed", path: "missing.ts" };
    fixture.state.editorOpenRequests = [request];
    fixture.openFile.mockRejectedValue(new Error("Original file owner rejected"));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Original file owner rejected"));
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.state.editorOpenRequests).toEqual([request]);
  });

  it("hides the retained source while composer recovery is unknown and admits it only after the same recovery is ready", async () => {
    fixture.state.composerDraftsReady = false;
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await act(async () => {});
    expect(fixture.hide).toHaveBeenCalled();
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(fixture.flush).not.toHaveBeenCalled();
    expect(fixture.reserve).not.toHaveBeenCalled();
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
    fixture.state.composerDraftsReady = true;
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledOnce());
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("shows the original empty-window Welcome without requiring or granting a folder", async () => {
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "", bounds: { x: 0, y: 40, width: 1440, height: 860 } });
    expect(fixture.flush).toHaveBeenCalled();
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(fixture.openFolder).not.toHaveBeenCalled();
    expect(container.querySelector(".mc-native-vscode-status button")).toBeNull();
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("preserves existing unsaved tabs before showing the original native view", async () => {
    let release!: () => void;
    fixture.flush.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.persist).toHaveBeenCalledWith(fixture.state.editorTabs, "/workspace", fixture.state));
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
    await act(async () => { release(); });
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "/workspace", bounds: { x: 0, y: 40, width: 1440, height: 860 } });
    expect(container.querySelector(".monaco-editor,.file-tree-code-pane,.mc-code-command-center")).toBeNull();
  });

  it("hides for renderer menus and reuses the source session when the menu closes", async () => {
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledTimes(1));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible={false} />);
    await waitFor(() => expect(fixture.hide).toHaveBeenCalled());
    expect(fixture.show).toHaveBeenCalledTimes(1);
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledTimes(2));
    view.unmount();
    expect(fixture.hide).toHaveBeenCalledTimes(4);
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("does not show a source view after its mounting owner leaves during draft preservation", async () => {
    let release!: () => void;
    fixture.flush.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.flush).toHaveBeenCalled());
    view.unmount();
    await act(async () => { release(); });
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.hide).toHaveBeenCalledOnce();
  });

  it("reports a missing prepared source instead of creating a replacement editor", async () => {
    fixture.available = false;
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(screen.getByRole("status").textContent).toContain("not available");
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(container.querySelector("textarea,.monaco-editor")).toBeNull();
  });

  it("stops source startup if the original recovery store fails", async () => {
    fixture.flush.mockRejectedValue(new Error("IndexedDB failure"));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("preserve the current editor drafts"));
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("converts renderer zoom to native DIP without multiplying by devicePixelRatio", async () => {
    fixture.zoom = 1.25;
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalled());
    const bounds = { x: 0, y: 50, width: 1800, height: 1075 };
    expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "/workspace", bounds });
    fireEvent(window, new Event("resize"));
    expect(fixture.resize).toHaveBeenLastCalledWith(bounds);
  });

  it.each([
    [1, { x: 0.6, y: 40.6, width: 835.6, height: 749.6 }],
    [1.25, { x: 0.4, y: 32.4, width: 668.4, height: 599.6 }],
  ])("rounds shared endpoints at zoom %s instead of independently rounding a fractional origin and width", async (zoom, rect) => {
    fixture.zoom = zoom;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ ...rect, left: rect.x, top: rect.y,
      right: rect.x + rect.width, bottom: rect.y + rect.height, toJSON() {} });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalled());
    const bounds = { x: 1, y: 41, width: 835, height: 749 };
    expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "/workspace", bounds });
    fireEvent(window, new Event("resize"));
    expect(fixture.resize).toHaveBeenLastCalledWith(bounds);
  });

  it("uses the frame's shared DIP geometry for show and later resize without replacing the source session or drafts", async () => {
    fixture.zoom = 1.25;
    const first = { x: 17, y: 24, width: 836, height: 750 };
    const next = { x: 17, y: 24, width: 792, height: 750 };
    const layoutBounds = vi.fn(() => first), nextLayoutBounds = vi.fn(() => next);
    const drafts = fixture.state.editorTabs;
    const { rerender } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" layoutBounds={layoutBounds} />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "/workspace", bounds: first }));
    expect(layoutBounds).toHaveBeenCalledWith(1.25);
    rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" layoutBounds={nextLayoutBounds} />);
    await waitFor(() => expect(fixture.resize).toHaveBeenLastCalledWith(next));
    expect(nextLayoutBounds).toHaveBeenCalledWith(1.25);
    expect(fixture.show).toHaveBeenCalledTimes(1);
    expect(fixture.hide).not.toHaveBeenCalled();
    expect(fixture.state.editorTabs).toBe(drafts);
    expect(drafts[0].content).toBe("unsaved source");
  });

  it("keeps the unavailable/starting status visible even when occluded so the pane never goes blank white", () => {
    fixture.available = false;
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible occluded />);
    const status = container.querySelector(".mc-native-vscode-status");
    expect(status).not.toBeNull();
    expect(status?.textContent).toContain("VS Code");
    expect(status?.querySelector("button")).not.toBeNull();
  });
});
