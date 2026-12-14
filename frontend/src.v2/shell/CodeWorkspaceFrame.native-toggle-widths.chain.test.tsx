/* @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VSCodeWorkbenchChrome, VSCodeWorkbenchShellAction } from "../desktop/runtime";

vi.mock("./HeaderBar", () => ({ HeaderBar: () => <header /> }));
const sash = vi.hoisted(() => vi.fn((_props: { width: number; onResize: (width: number) => void }) => null));
vi.mock("./NativeVSCodeWorkbenchSash", () => ({ NativeVSCodeWorkbenchSash: sash }));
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
vi.mock("../protocol/api", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/api")>(),
  fetchDraftModelSelection: vi.fn(async (workspaceRoot: string) => ({
    provider: "custom", current_model: "fixture", model: "fixture", available_models: [],
    models_source: "configured", available_model_options: [], effective_reasoning_effort: "medium",
    model_selection_mode: "default", available_permission_modes: ["confirm"], feature_flags: {}, composer_commands: [],
    config_version: "fixture-config", config_cwd: workspaceRoot,
  })),
}));

import { useAppStore, waitComposerDraftRecovery } from "../stores";
import * as desktopRuntime from "../desktop/runtime";
import * as windowOwner from "../stores/draft-window-owner";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { CodeWorkspaceFrame } from "./CodeWorkspaceFrame";
import { flushComposerDrafts, resetComposerDraftStorageForTests } from "../stores/composer-drafts";

const workspaceRoot = "/workspace/owner-A";
const serverPid = 42;
const presentationId = "source-width-matrix";
const chrome = { height: 35, titleBackground: "#fafafa", panelBackground: "#fff", foreground: "#222", border: "#ddd" };
let stageWidth = 900;
let shellActionListener: ((action: VSCodeWorkbenchShellAction) => void) | undefined;
let chromeListener: ((update: { workspaceRoot: string; serverPid: number; presentationId: string; chrome: VSCodeWorkbenchChrome }) => void) | undefined;
let zoomListener: ((state: { zoomFactor: number; isFullScreen: boolean }) => void) | undefined;
let setWindowWidth: (width: number) => void = () => {};

const show = vi.fn(async ({ workspaceRoot: root }: { workspaceRoot: string }) => ({
  status: "ready" as const, visible: true, workspaceRoot: root, serverPid, presentationId, chrome,
}));
const hide = vi.fn(async () => ({ status: "ready" as const, visible: false, workspaceRoot, serverPid, presentationId }));
const resize = vi.fn(async () => ({ status: "ready" as const, visible: true, workspaceRoot, serverPid, presentationId }));

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { x: left, y: top, width, height, left, top, right: left + width, bottom: top + height, toJSON() {} };
}

const viewportFixtures = [
  { windowWidth: 900, stageWidth: 848, label: "900-window / 848-stage" },
  { windowWidth: 1114, stageWidth: 742, label: "1114-window / 742-stage" },
  { windowWidth: 841, stageWidth: 789, label: "841-window / 789-stage" },
  { windowWidth: 840, stageWidth: 788, label: "840-window / 788-stage" },
  { windowWidth: 1200, stageWidth: 899, label: "1200-window / 899-stage" },
] as const;

beforeEach(async () => {
  await waitComposerDraftRecovery();
  vi.clearAllMocks();
  stageWidth = 900;
  shellActionListener = undefined;
  chromeListener = undefined;
  zoomListener = undefined;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches(".mc-native-vscode-split")) return rect(0, 40, stageWidth, 760);
    if (this.matches(".mc-native-vscode-chat")) {
      const width = Number.parseFloat(this.style.width) || 0;
      return this.hidden ? rect(stageWidth, 40, 0, 760) : rect(stageWidth - width, 40, width, 760);
    }
    if (this.matches('[data-source-workbench="vscode"]')) {
      const chat = this.parentElement?.querySelector<HTMLElement>(".mc-native-vscode-chat");
      const width = chat?.hidden ? stageWidth : stageWidth - (Number.parseFloat(chat?.style.width ?? "") || 0);
      return rect(0, 40, width, 760);
    }
    return rect(0, 0, 0, 0);
  });
  const innerWidth = vi.spyOn(window, "innerWidth", "get").mockReturnValue(900);
  setWindowWidth = width => { innerWidth.mockReturnValue(width); };
  vi.spyOn(windowOwner, "draftWindowOwnerId").mockReturnValue("source-width-window");
  vi.spyOn(desktopRuntime, "runtime").mockReturnValue({ vscodeWorkbench: { available: true } } as ReturnType<typeof desktopRuntime.runtime>);
  vi.spyOn(desktopRuntime, "isDesktop").mockReturnValue(true);
  vi.spyOn(desktopRuntime, "desktop").mockReturnValue({
    platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
    vscodeWorkbench: {
      show, hide, resize,
      getState: async () => ({ status: "ready", visible: true, workspaceRoot, serverPid, presentationId, chrome }),
      onShellAction: (listener: typeof shellActionListener) => {
        shellActionListener = listener;
        return () => { if (shellActionListener === listener) shellActionListener = undefined; };
      },
      onChromeChange: (listener: typeof chromeListener) => {
        chromeListener = listener;
        return () => { if (chromeListener === listener) chromeListener = undefined; };
      },
      setShellState: async () => true,
      setInputSurface: async () => ({}),
    },
    windowControls: {
      getState: async () => ({ zoomFactor: 1, isFullScreen: false }),
      onStateChanged: (listener: typeof zoomListener) => {
        zoomListener = listener;
        return () => { if (zoomListener === listener) zoomListener = undefined; };
      },
    },
  } as unknown as desktopRuntime.MiniCodeDesktop);
  useAppStore.setState({
    appMode: "code", workingDirectory: workspaceRoot, conversationId: "owner-A", pendingConversationSwitchId: null,
    conversations: [{ id: "owner-A", title: "Owner A", updatedAt: "", executionCwd: workspaceRoot, workspaceRoot }],
    messages: [{ id: "existing-message", role: "user", content: "existing history", timestamp: 1, artifacts: [] }],
    conversationMessages: {}, conversationAgentStates: {}, conversationDrafts: {}, homeConversationDraftIds: {},
    workspaceComposerDrafts: {}, conversationWorkbenchStates: {}, activeConversationDraftId: null,
    composerDraftsReady: true, isConnected: true, editorTabs: [], editorOpenRequests: [],
    commandPaletteOpen: false, quickOpenVisible: false, shortcutsHelpOpen: false, liveArtifactsOpen: false,
    taskRunnerOpen: false, testExplorerOpen: false, pullRequestsOpen: false, settingsOpen: false,
    draft: "retain this chat draft", panelSlots: [{ id: "main-chat", kind: "chat", size: 1, focused: true }],
  });
  bindWorkspaceOwnerRuntime(() => ({ session_id: "source-width-session", conversation_id: "owner-A", workspace_root: workspaceRoot }));
});

afterEach(async () => {
  cleanup();
  bindWorkspaceOwnerRuntime(() => undefined);
  await flushComposerDrafts();
  await resetComposerDraftStorageForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("CodeWorkspaceFrame source chat toggle across the retired viewport fixtures", () => {
  it("keeps the constrained width through sidebar changes, window growth and the next drag", async () => {
    setWindowWidth(1440);
    stageWidth = 1440;
    render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(chromeListener).toBeTypeOf("function"));
    const chat = document.getElementById("workbench-main-chat")!;
    const split = chat.parentElement!;
    chat.style.minWidth = "170px";
    vi.spyOn(split, "clientWidth", "get").mockImplementation(() => stageWidth);
    const currentSash = () => sash.mock.calls.at(-1)![0];
    const publish = (sourceMinimumWidth: number) => act(() => chromeListener?.({ workspaceRoot, serverPid, presentationId,
      chrome: { ...chrome, sourceMinimumWidth } }));
    const resizeWindow = (width: number) => act(() => {
      stageWidth = width;
      setWindowWidth(width);
      window.dispatchEvent(new Event("resize"));
    });
    publish(438);
    act(() => currentSash().onResize(700));
    expect(chat.style.width).toBe("700px");
    resizeWindow(742);
    expect(currentSash().width).toBe(304);
    expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width: 438 }));
    publish(268);
    act(() => currentSash().onResize(700));
    expect(currentSash().width).toBe(474);
    resizeWindow(480);
    expect(currentSash().width).toBe(212);
    publish(438);
    expect(currentSash().width).toBe(170);
    expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width: 310 }));
    resizeWindow(1440);
    expect(currentSash().width).toBe(170);
    act(() => currentSash().onResize(currentSash().width + 18));
    expect(chat.style.width).toBe("188px");
    expect(show).toHaveBeenCalledOnce();
    expect(hide).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("retain this chat draft");
  });

  it.each(viewportFixtures)("uses explicit source actions at $label without replacing either owner", async ({ windowWidth, stageWidth: width }) => {
    setWindowWidth(windowWidth);
    stageWidth = width;

    render(<CodeWorkspaceFrame />);
    await waitFor(() => expect(shellActionListener).toBeTypeOf("function"));
    const source = document.querySelector<HTMLElement>('[data-source-workbench="vscode"]')!;
    const chat = document.getElementById("workbench-main-chat")!;
    const chatInput = screen.getByRole("textbox", { name: "retained MiniCode chat" });
    expect(source.dataset.sourceStatus).toBe("ready");
    expect(chat.hidden).toBe(false);
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", conversationId: "owner-A", workingDirectory: workspaceRoot,
      draft: "retain this chat draft" });

    const action = { kind: "toggle-chat", workspaceRoot, serverPid, presentationId } as const;
    act(() => shellActionListener?.(action));
    await waitFor(() => expect(chat.hidden).toBe(true));
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width } as Record<string, unknown>)));
    expect(source.isConnected).toBe(true);
    expect(chat.querySelector("textarea")).toBe(chatInput);
    expect(show).toHaveBeenCalledOnce();
    expect(hide).not.toHaveBeenCalled();

    act(() => shellActionListener?.(action));
    await waitFor(() => expect(chat.hidden).toBe(false));
    const chatWidth = Number.parseFloat((chat as HTMLElement).style.width);
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(expect.objectContaining({ width: Math.round(width - chatWidth) } as Record<string, unknown>)));
    expect(source).toBe(document.querySelector('[data-source-workbench="vscode"]'));
    expect(chat.querySelector("textarea")).toBe(chatInput);
    expect(show).toHaveBeenCalledOnce();
    expect(hide).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ appMode: "code", conversationId: "owner-A", workingDirectory: workspaceRoot,
      draft: "retain this chat draft" });
  });
});
