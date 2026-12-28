/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeneralTab } from "./GeneralTab";
import { useAppStore } from "../stores";
import type { DesktopPreferences, DesktopPreferencesPatch } from "../desktop/runtime";
import { handleSessionEvent } from "../chat/session-events";

const mocks = vi.hoisted(() => ({ toast: vi.fn(), command: vi.fn(), send: vi.fn(), listeners: new Set<(data: unknown) => void>() }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../hooks/usePluginsFeature", () => ({ usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }), setPluginsFeatureEnabled: vi.fn() }));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(), sendClientCommand: mocks.send, sendClientCommandAwaitResult: mocks.command }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({
  sessionId: "general-draft", send: mocks.send, subscribe: (listener: (data: unknown) => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
}) }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), fetchDraftModelSelection: vi.fn(async (root: string) => ({
  provider: "custom", current_model: "fixture", model: "fixture", available_models: ["fixture"], models_source: "configured", config_version: "fixture", config_cwd: root, effective_reasoning_effort: "off",
  default_model_selection: { provider: "custom", model: "fixture", reasoning_effort: "off", conversation_id: "", working_directory: root },
  available_permission_modes: ["confirm", "auto", "bypass"], feature_flags: {}, composer_commands: [],
})) }));
const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as never;
const switchProjection = (command: { type: string; conversation_id: string; client_command_id?: string }, hydrating: boolean) => {
  const event = { type: "conversation.switched", conversation_id: command.conversation_id, is_hydrating: hydrating, context_pending: hydrating,
    client_command_id: command.client_command_id, client_command_type: command.type,
    conversation: { id: command.conversation_id, title: "New", workspace_root: "C:/ExistingWorkspace", messages: [] } } as never;
  handleSessionEvent(event, buffers);
  for (const listener of [...mocks.listeners]) listener(event);
};

const runtimeDefault = "C:/RuntimeDocuments/MiniCode";
const selectedFolder = "C:/Selected task data";
function bindNative(initialOverride: string | null = null) {
  let current: DesktopPreferences = {
    defaultTaskDirectory: initialOverride ?? runtimeDefault, taskDirectoryOverride: initialOverride,
    fileOpenTarget: "minicode", fileOpenTargetPerPath: {}, terminalShell: "powershell",
    defaultPermissionMode: "confirm", showFullAccess: true, showContextWindowUsage: false, showBottomPanel: true,
    defaultWorkspaceFullView: false, popoutWindowShortcut: null, popoutWindowProjectlessDefault: false, confettiEnabled: false,
    defaultTerminalLocation: "bottom", composerPlainTextMode: false, localeOverride: "zh-CN", systemLocale: "zh-CN",
    confirmBeforeClose: "keyboardOnly", turnCompletionNotifications: "onlyWhenUnfocused", permissionNotifications: true, questionNotifications: true,
    autoArchiveAfterDays: 0, localHistoryCompression: false, notificationSound: "default", urlOpenTarget: "external-browser", localUrlOpenTarget: "in-app-browser",
    showFullUrl: false, annotationScreenshotsMode: "always", dockIconPreference: "app-default", useFontSmoothing: true,
  };
  const listeners = new Set<(preferences: DesktopPreferences) => void>();
  const publish = (override: string | null) => {
    current = { ...current, defaultTaskDirectory: override ?? runtimeDefault, taskDirectoryOverride: override };
    for (const listener of listeners) listener(current);
    return current;
  };
  const get = vi.fn(async () => current);
  const set = vi.fn(async (patch: DesktopPreferencesPatch) => {
    current = { ...current, ...patch, defaultTaskDirectory: current.defaultTaskDirectory };
    return publish("defaultTaskDirectory" in patch ? patch.defaultTaskDirectory! : current.taskDirectoryOverride);
  });
  const chooseTaskDirectory = vi.fn<() => Promise<DesktopPreferences | null>>(async () => null);
  window.__MINICODE_RUNTIME__ = { desktop: {
    platformInfo: { isDesktop: true, platform: "win32", arch: "x64" },
    preferences: { get, set, chooseTaskDirectory, getStartupStatus: async () => false,
      getTargets: async () => ({ fileOpenTargets: [{ id: "minicode", label: "MiniCode", kind: "editor", icon: "apps/minicode.svg" }], terminalShellTargets: [{ id: "powershell", label: "PowerShell" }] }),
      onChanged: (listener: (preferences: DesktopPreferences) => void) => { listeners.add(listener); return () => listeners.delete(listener); } },
    updates: { getStatus: async () => ({ status: "unavailable" }), onStatus: () => () => {} },
  } } as never;
  return { get, set, chooseTaskDirectory, publish };
}
const taskRow = () => within(screen.getByText("项目外聊天文件夹").closest<HTMLElement>(".settings-row")!);
const renderGeneral = () => render(<GeneralTab />);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ font: "", measureText: (text: string) => ({ width: Array.from(text).length * 8 }) } as unknown as CanvasRenderingContext2D);
  mocks.listeners.clear(); mocks.command.mockReset(); mocks.send.mockReset();
  mocks.command.mockImplementation(async (command, expected) => {
    if (command.type === "conversation.switch") throw new Error("Switch success is a canonical notification, not command.result");
    return { type: "command.result", level: "success", command: expected, data: { conversation_id: command.conversation_id, execution_cwd: "C:/ExistingWorkspace" } };
  });
  mocks.send.mockImplementation(command => { if (command.type === "conversation.switch") { switchProjection(command, true); switchProjection(command, false); } return true; });
  useAppStore.setState({ draft: "保留未发送草稿", attachments: [{ id: "keep-image", name: "draft.png", type: "image/png", size: 12, status: "ready" }],
    workingDirectory: "C:/ExistingWorkspace", workspaceComposerDrafts: {}, conversationId: "existing-chat", conversations: [{ id: "existing-chat", title: "Existing chat", updatedAt: "2026-10-20", workspaceRoot: "C:/ExistingWorkspace" }],
    pendingConversationCreateId: null, pendingConversationSwitchId: null,
    settingsOpen: true, settingsTab: "general", appMode: "cowork", isConnected: true, isStreaming: false, permissionMode: "confirm", runtimeSession: null });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); useAppStore.setState({ isConnected: false }); delete window.__MINICODE_RUNTIME__; });

it.each(["files", "browser"] as const)("initializes only a new workspace's full view and retains it on its first %s tab", async (target) => {
  const native = bindNative();
  await native.set({ defaultWorkspaceFullView: true });
  useAppStore.setState({ conversationWorkbenchStates: {}, rightPanelOpen: false, rightPanelExpanded: false });
  await useAppStore.getState().createConversation({ bindWorkspace: false });
  const command = mocks.command.mock.calls[0][0];
  expect(useAppStore.getState().rightPanelExpanded).toBe(false);
  useAppStore.getState().initializeWorkspaceView(command.conversation_id, false);
  useAppStore.setState({ conversationId: command.conversation_id });
  useAppStore.getState().restoreWorkbenchState(command.conversation_id);
  expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightPanelExpanded: true });
  useAppStore.getState().setRightStackTab(target);
  expect(useAppStore.getState()).toMatchObject({ rightStackTab: target, rightPanelOpen: true, rightPanelExpanded: true, draft: "" });
  expect(useAppStore.getState().conversationWorkbenchStates["existing-chat"]).toBeUndefined();
});

it("applies standalone defaults only to Popout tasks and keeps an explicit chosen project", async () => {
  const native = bindNative();
  await native.set({ popoutWindowProjectlessDefault: true });
  window.__MINICODE_RUNTIME__!.initialNavigation = { conversationId: null, popout: true };
  await useAppStore.getState().createConversation({ bindWorkspace: true });
  expect(mocks.command.mock.calls[0][0]).toMatchObject({ workspace_root: undefined, projectless_base: runtimeDefault });
  await useAppStore.getState().createConversation({ workspaceRoot: "C:/ExplicitProject" });
  expect(mocks.command.mock.calls[1][0].workspace_root).toBe("C:/ExplicitProject");
});

it("keeps a new full-view task's initialized layout when adopting an unsent workspace composer", async () => {
  const native = bindNative();
  await native.set({ defaultWorkspaceFullView: true });
  useAppStore.setState({ conversationId: null, conversations: [], conversationWorkbenchStates: {},
    draft: "Adopt this unsent draft", workingDirectory: "C:/ExistingWorkspace", workspaceComposerDrafts: {} });
  const attachments = useAppStore.getState().attachments;
  let complete!: (value: unknown) => void;
  let switchCommand: { type: string; conversation_id: string; client_command_id?: string } | undefined;
  const execute = mocks.command.getMockImplementation()!;
  mocks.command.mockImplementation((command, expected) => {
    if (command.type === "conversation.create") return new Promise(resolve => { complete = resolve; });
    return execute(command, expected);
  });
  mocks.send.mockImplementation(command => { if (command.type === "conversation.switch") { switchCommand = command; switchProjection(command, true); } return true; });
  const ensure = useAppStore.getState().ensureComposerConversation();
  await waitFor(() => expect(mocks.command).toHaveBeenCalledOnce());
  const id = mocks.command.mock.calls[0][0].conversation_id;
  expect(mocks.command.mock.calls[0][0]).toMatchObject({ type: "conversation.create", activate: false, workspace_root: "C:/ExistingWorkspace", conversation_id: id });
  expect(useAppStore.getState()).toMatchObject({ conversationId: null, draft: "Adopt this unsent draft" });
  expect(useAppStore.getState().conversationWorkbenchStates[id].rightPanelExpanded).toBe(true);
  handleSessionEvent({ type: "conversation.list", active_conversation_id: null, conversations: [{ id, title: "New",
    workspace_root: "C:/ExistingWorkspace", agent_mode: "build" }] } as never, buffers);
  expect(useAppStore.getState().conversationWorkbenchStates[id]).toMatchObject({ rightPanelExpanded: true, agentMode: "build" });
  complete({ type: "command.result", level: "success", command: "conversation.create", message: "Conversation created.", data: { conversation_id: id, execution_cwd: "C:/ExistingWorkspace", created: true, activated: false } });
  await waitFor(() => expect(switchCommand).toBeDefined());
  useAppStore.getState().setDraft("New input after real owner binding");
  switchProjection(switchCommand!, false);
  expect(await ensure).toBe(id);
  expect(useAppStore.getState()).toMatchObject({ conversationId: id, rightPanelExpanded: true, draft: "New input after real owner binding" });
  expect(useAppStore.getState().attachments).toEqual(attachments);
  useAppStore.getState().setRightStackTab("files");
  expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightPanelExpanded: true });
});

it("retains the local draft after real task creation is rejected", async () => {
  bindNative();
  useAppStore.setState({ conversationId: null, conversations: [], draft: "Keep this unsent draft", workingDirectory: "C:/ExistingWorkspace" });
  mocks.command.mockResolvedValueOnce({ level: "error", command: "conversation.create", message: "Actual creation rejection", data: {} });
  const draft = useAppStore.getState().startConversationDraft({ bindWorkspace: false });
  useAppStore.getState().setDraft("Keep this unsent draft");
  expect(await useAppStore.getState().materializeConversationDraft(draft)).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ activeConversationDraftId: draft, conversationId: null, draft: "Keep this unsent draft" });
  expect(mocks.toast).toHaveBeenCalledWith("Actual creation rejection", "error", 4000);
});

it("matches Source's override-only Reset and restores the effective default for new projectless tasks", async () => {
  const native = bindNative();
  native.chooseTaskDirectory.mockImplementation(async () => native.publish(selectedFolder));
  renderGeneral();
  await screen.findByText("项目外聊天文件夹");
  expect(taskRow().queryByRole("button", { name: "重置" })).toBeNull();
  expect(taskRow().getByText(runtimeDefault).textContent).toBe(runtimeDefault);
  fireEvent.click(taskRow().getByRole("button", { name: "更改" }));
  const reset = await taskRow().findByRole("button", { name: "重置" });
  expect(taskRow().getByText(selectedFolder).textContent).toBe(selectedFolder);
  fireEvent.click(reset);
  await waitFor(() => expect(taskRow().queryByRole("button", { name: "重置" })).toBeNull());
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ defaultTaskDirectory: null });
  expect(taskRow().getByText(runtimeDefault).textContent).toBe(runtimeDefault);
  expect(useAppStore.getState()).toMatchObject({ draft: "保留未发送草稿", attachments: [{ id: "keep-image" }], workingDirectory: "C:/ExistingWorkspace", conversationId: "existing-chat" });
  await act(async () => { expect(await useAppStore.getState().createConversation({ bindWorkspace: false })).toBe(true); });
  expect(mocks.command.mock.calls[0][0]).toMatchObject({ type: "conversation.create", projectless_base: runtimeDefault, workspace_root: undefined });
});

it("keeps the original selection and draft when the pending native chooser is canceled", async () => {
  const native = bindNative(selectedFolder);
  let finish!: (value: DesktopPreferences | null) => void;
  native.chooseTaskDirectory.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  renderGeneral();
  await screen.findByText("项目外聊天文件夹");
  const change = taskRow().getByRole("button", { name: "更改" });
  fireEvent.click(change);
  expect(change).toHaveProperty("disabled", true);
  expect(change.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(change);
  expect(native.chooseTaskDirectory).toHaveBeenCalledTimes(1);
  await act(async () => finish(null));
  expect(change).toHaveProperty("disabled", false);
  expect(taskRow().getByText(selectedFolder).textContent).toBe(selectedFolder);
  expect(taskRow().getByRole("button", { name: "重置" })).toBeTruthy();
  expect(native.set).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("保留未发送草稿");
});

it.each(["重置", "更改"])("retains the displayed path and reports the actual %s error without clearing user input", async (button) => {
  const native = bindNative(selectedFolder);
  native.set.mockRejectedValueOnce(new Error("preference disk failure"));
  native.chooseTaskDirectory.mockRejectedValueOnce(new Error("native chooser failure"));
  renderGeneral();
  await screen.findByText("项目外聊天文件夹");
  fireEvent.click(taskRow().getByRole("button", { name: button }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(button === "重置" ? "preference disk failure" : "native chooser failure", "error"));
  expect(taskRow().getByText(selectedFolder).textContent).toBe(selectedFolder);
  expect(taskRow().getByRole("button", { name: "重置" })).toBeTruthy();
  expect(taskRow().getByRole("button", { name: "更改" })).toHaveProperty("disabled", false);
  expect(useAppStore.getState()).toMatchObject({ draft: "保留未发送草稿", attachments: [{ id: "keep-image" }], workingDirectory: "C:/ExistingWorkspace", conversationId: "existing-chat" });
});

it("W8VIS-06: displays Codex-aligned projectless chat folder description copy", async () => {
  bindNative();
  renderGeneral();
  await screen.findByText("项目外聊天文件夹");
  expect(taskRow().getByText("选择项目外新建聊天的文件存储位置")).toBeTruthy();
});
