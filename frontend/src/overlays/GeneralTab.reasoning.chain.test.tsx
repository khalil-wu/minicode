/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopPreferences, DesktopPreferencesPatch } from "../desktop/runtime";
import { DesktopLanguageProvider } from "../i18n";
import { defaultWorkbenchPreferences, dictationPreferencesOf } from "../lib/workbench-preferences";
import type { DraftModelSelection } from "../protocol/api";
import { useAppStore } from "../stores";
import { emptyComposerDraft } from "../stores/composer-drafts";
import reasoningEffortOptions from "../../../desktop/reasoning-effort-options.json";
import { pushToast } from "./ToastContainer";
import { GeneralTab } from "./GeneralTab";
import { AVAILABLE_REASONING_SETTING_ID } from "./settings-search";
import fs from "node:fs";
import path from "node:path";

vi.mock("../hooks/usePluginsFeature", () => ({
  usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }),
  setPluginsFeatureEnabled: vi.fn(),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

// General, the shared menu, preference owner and HTTP projection remain real.
// Only the desktop preference API and HTTP transport are controlled boundaries.
function bindEffortBoundary(enabled = [...reasoningEffortOptions.default], declared = ["focused", ...reasoningEffortOptions.levels].reverse()) {
  const initial: DesktopPreferences = {
    ...dictationPreferencesOf(defaultWorkbenchPreferences),
    defaultTaskDirectory: "/projects/tasks", taskDirectoryOverride: null,
    defaultPermissionMode: "confirm", showFullAccess: true, showContextWindowUsage: false,
    enabledReasoningEfforts: enabled, showBottomPanel: true,
    defaultWorkspaceFullView: false, popoutWindowShortcut: null, popoutWindowProjectlessDefault: false,
    confettiEnabled: false, autoDownloadUpdates: false, defaultTerminalLocation: "bottom",
    macMenuBarEnabled: true, preventSleepWhileRunning: false, composerPlainTextMode: false,
    primaryNumberShortcutTarget: "tabs", externalBrowserLinkShortcut: "unassigned",
    localeOverride: "zh-CN", systemLocale: "en-US", fileOpenTarget: "minicode", fileOpenTargetPerPath: {},
    terminalShell: "system", confirmBeforeClose: "keyboardOnly", turnCompletionNotifications: "never",
    permissionNotifications: false, questionNotifications: false, autoArchiveAfterDays: 0,
    localHistoryCompression: false, notificationSound: "none", urlOpenTarget: "external-browser",
    localUrlOpenTarget: "in-app-browser", showFullUrl: false, annotationScreenshotsMode: "always", dockIconPreference: "app-default", useFontSmoothing: true,
  };
  let current = initial;
  const listeners = new Set<(value: DesktopPreferences) => void>();
  const get = vi.fn(async () => current);
  const set = vi.fn(async (patch: DesktopPreferencesPatch) => {
    current = { ...current, ...patch } as DesktopPreferences;
    return current;
  });
  window.__MINICODE_RUNTIME__ = { desktop: {
    platformInfo: { isDesktop: true, platform: "linux" },
    preferences: { get, set, onChanged: (listener: (value: DesktopPreferences) => void) => {
      listeners.add(listener); return () => { listeners.delete(listener); };
    }, getTargets: async () => ({ fileOpenTargets: [{ id: "minicode", label: "MiniCode", kind: "editor" }], terminalShellTargets: [] }) },
  } } as never;
  const modelOptions = [{ model: "project-model", reasoningEffortLevels: declared, defaultReasoningEffort: "high" }];
  const capability = { model: "project-model", configured_reasoning_effort: "max", effective_reasoning_effort: "max",
    reasoning_effort_supported: true, reasoning_effort_levels: [...reasoningEffortOptions.levels] };
  const attachment = { id: "unsent-image", name: "reference.png", type: "image/png", size: 23, status: "ready" as const,
    dataUrl: "data:image/png;base64,keep-this-reference" };
  const hiddenDrafts = { hidden: { id: "hidden", workspaceRoot: "C:/hidden-project", bindWorkspace: true,
    appMode: "cowork" as const, permissionMode: "confirm" as const, permissionEdited: false,
    modelSelection: { mode: "model" as const, model: "hidden-model", effort: "ultra" }, selectionLoading: false, selectionError: null } };
  const hiddenContent = { hidden: { ...emptyComposerDraft(), draft: "Hidden unsaved draft", attachments: [attachment] } };
  useAppStore.setState({ conversationId: "thread-owner", activeConversationDraftId: null, workingDirectory: "C:/project",
    draft: "Original unsent draft $skill @file", attachments: [attachment], conversationDrafts: hiddenDrafts,
    workspaceComposerDrafts: hiddenContent, currentModel: "project-model", currentProvider: "custom", effortLevel: "max",
    availableModels: ["project-model"], availableModelOptions: modelOptions, runtimeCapabilities: { provider_capabilities: capability },
    defaultModelSelection: { provider: "custom", model: "project-default", reasoning_effort: "low", conversation_id: "thread-owner", working_directory: "C:/project" },
    sendShortcut: "enter", followUpBehavior: "queue" });
  const assertDraftsRetained = () => {
    const state = useAppStore.getState();
    expect(state).toMatchObject({ conversationId: "thread-owner", currentModel: "project-model", currentProvider: "custom", effortLevel: "max",
      draft: "Original unsent draft $skill @file", attachments: [attachment], sendShortcut: "enter", followUpBehavior: "queue",
      defaultModelSelection: { model: "project-default", reasoning_effort: "low" } });
    expect(state.availableModelOptions).toBe(modelOptions);
    expect(state.runtimeCapabilities?.provider_capabilities).toBe(capability);
    expect(state.conversationDrafts).toBe(hiddenDrafts);
    expect(state.workspaceComposerDrafts).toBe(hiddenContent);
    expect(state.conversationDrafts.hidden.modelSelection).toEqual({ mode: "model", model: "hidden-model", effort: "ultra" });
    expect(state.workspaceComposerDrafts.hidden.draft).toBe("Hidden unsaved draft");
    expect(state.workspaceComposerDrafts.hidden.attachments).toEqual([attachment]);
  };
  return { initial, get, set, assertDraftsRetained };
}

const globalSelection = (level: string, provider = "custom"): DraftModelSelection => ({
  provider, current_model: "global-model", model: "global-model", available_models: ["global-model"], models_source: "configured",
  configured_reasoning_effort: level, effective_reasoning_effort: level,
  default_model_selection: { provider, model: "global-model", reasoning_effort: level, conversation_id: "", working_directory: "" },
  available_model_options: [
    { model: "project-model", reasoning_effort_levels: ["low", "high"], default_reasoning_effort: "low" },
    { model: "global-model", reasoning_effort_levels: [...reasoningEffortOptions.levels], default_reasoning_effort: "high" },
  ], available_permission_modes: ["confirm", "bypass"], config_version: "global-v1", config_cwd: "", feature_flags: {}, composer_commands: [],
});

function bindHttp(selection = globalSelection("medium"), write: () => Promise<Response> = async () => new Response(null, { status: 204 })) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/llm/draft-selection") return Response.json(selection);
    if (url.pathname === "/api/llm/settings" && init?.method === "PUT") return write();
    throw new Error(`Unexpected HTTP fixture request: ${url.pathname}`);
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://locale-fixture.test");
    if (url.pathname.startsWith("/locales/")) {
      const bytes = fs.readFileSync(path.resolve(__dirname, "../../public", url.pathname.slice(1)));
      return Promise.resolve(new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer));
    }
    return fetch(input, init);
  });
  return fetch;
}

const renderGeneral = () => render(<DesktopLanguageProvider><GeneralTab /></DesktopLanguageProvider>);
const effortTrigger = (count: number) => screen.getByRole("button", { name: `可用推理级别，当前：已选择 ${count} 个` });

afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it("omits the effort visibility row until a real model catalog declares actual levels", async () => {
  const native = bindEffortBoundary();
  const http = bindHttp();
  useAppStore.setState({ availableModelOptions: [] });
  renderGeneral();
  await screen.findByRole("button", { name: "应用语言，当前：简体中文" });
  expect(screen.queryByRole("button", { name: /^可用推理级别，当前：/ })).toBeNull();
  expect(native.set).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

it("anchors the effort row only when a searchable non-persistent level exists", async () => {
  bindEffortBoundary();
  const [model] = useAppStore.getState().availableModelOptions;
  useAppStore.setState({ availableModelOptions: [{ ...model, reasoningEffortLevels: ["persistent"] }] });
  const view = renderGeneral();
  const persistentOnly = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 1 个" });
  const row = persistentOnly.closest(".settings-row") as HTMLElement;
  expect(row.id).toBe("");
  expect(row.hasAttribute("data-settings-search-entry")).toBe(false);
  expect(row.tabIndex).toBe(-1);

  act(() => useAppStore.setState({ availableModelOptions: [{ ...model, reasoningEffortLevels: ["low", "persistent"] }] }));
  await waitFor(() => {
    expect(row.id).toBe(AVAILABLE_REASONING_SETTING_ID);
    expect(row.getAttribute("data-settings-search-entry")).toBe(AVAILABLE_REASONING_SETTING_ID);
  });
  view.unmount();
});

it("shows the canonical declared order and count with Persistent disabled and Default as an ordinary action", async () => {
  bindEffortBoundary();
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 6 个" });
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "可用推理级别" });
  expect(menu.style.width).toBe("240px");
  expect(screen.getAllByRole("menuitemcheckbox").map(item => item.textContent)).toEqual(["无", "最低", "轻度", "中", "高", "极高", "Max", "Ultra", "持久", "focused"]);
  expect(screen.getAllByRole("menuitemcheckbox").filter(item => item.getAttribute("aria-checked") === "true")).toHaveLength(6);
  expect(screen.getByRole("menuitemcheckbox", { name: "focused" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("menuitemcheckbox", { name: "持久" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("menuitem", { name: "默认" }).hasAttribute("aria-checked")).toBe(false);
});

it("allows newly declared levels without restoring explicitly hidden levels", async () => {
  const native = bindEffortBoundary(["high"]);
  renderGeneral();
  fireEvent.click(await screen.findByRole("button", { name: "可用推理级别，当前：已选择 1 个" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "focused" }));
  await waitFor(() => expect(native.set).toHaveBeenCalledExactlyOnceWith({ enabledReasoningEfforts: ["high", "focused"] }));
  native.assertDraftsRetained();
});

it("changes one available tier without clearing undisplayed effort preferences or resetting global Ultra", async () => {
  const native = bindEffortBoundary(["low", "medium", "high", "xhigh", "ultra", "persistent", "custom-hidden"], ["low", "medium", "high", "xhigh"]);
  const http = bindHttp(globalSelection("ultra"));
  renderGeneral();
  fireEvent.click(await screen.findByRole("button", { name: "可用推理级别，当前：已选择 4 个" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "高" }));
  await waitFor(() => expect(native.set).toHaveBeenCalledExactlyOnceWith({
    enabledReasoningEfforts: ["low", "medium", "xhigh", "ultra", "persistent", "custom-hidden"],
  }));
  expect(http).not.toHaveBeenCalled();
  native.assertDraftsRetained();
});

it("changes the count only after the native preference write acknowledges the checkbox choice", async () => {
  const native = bindEffortBoundary();
  const http = bindHttp();
  const saved = deferred<DesktopPreferences>();
  native.set.mockReturnValueOnce(saved.promise);
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 6 个" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "最低" }));
  const next = [...reasoningEffortOptions.default, "minimal"];
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ enabledReasoningEfforts: next });
  expect(effortTrigger(6)).toBe(trigger);
  expect(trigger).toHaveProperty("disabled", true);
  expect(screen.queryByRole("menu", { name: "可用推理级别" })).toBeNull();
  await act(async () => saved.resolve({ ...native.initial, enabledReasoningEfforts: next }));
  expect(effortTrigger(7)).toBe(trigger);
  expect(trigger).toHaveProperty("disabled", false);
  expect(http).not.toHaveBeenCalled();
  native.assertDraftsRetained();
});

it("restores shared defaults without reading or writing any global model settings", async () => {
  const native = bindEffortBoundary(["off", "minimal", "low", "max"]);
  const http = bindHttp(globalSelection("max"));
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 4 个" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: "默认" }));
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ enabledReasoningEfforts: reasoningEffortOptions.default });
  await waitFor(() => expect(effortTrigger(6)).toBe(trigger));
  expect(screen.queryByRole("menu", { name: "可用推理级别" })).toBeNull();
  expect(http).not.toHaveBeenCalled();
  native.assertDraftsRetained();
});

it.each([
  { level: "max", label: "Max", provider: "custom" }, { level: "ultra", label: "Ultra", provider: "custom" },
  { level: "max", label: "Max", provider: "openai" }, { level: "ultra", label: "Ultra", provider: "openai" },
])("resets the raw global $level for its $provider owner before saving visibility and retains all chat scopes", async ({ level, label, provider }) => {
  const native = bindEffortBoundary([...reasoningEffortOptions.levels]);
  const pendingWrite = deferred<Response>();
  const http = bindHttp(globalSelection(level, provider), () => pendingWrite.promise);
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 9 个" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: label }));
  await waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  const readUrl = new URL(String(http.mock.calls[0][0]));
  expect(readUrl.pathname).toBe("/api/llm/draft-selection");
  expect(readUrl.search).toBe("?workspace_root=");
  expect(http.mock.calls[0][1]?.cache).toBe("no-store");
  const [writeUrl, writeInit] = http.mock.calls[1];
  expect(new URL(String(writeUrl)).pathname).toBe("/api/llm/settings");
  expect(writeInit?.method).toBe("PUT");
  expect(JSON.parse(String(writeInit?.body))).toEqual({ confirm_sensitive_change: true, [provider]: { reasoning_effort: "high" } });
  expect(native.set).not.toHaveBeenCalled();
  expect(effortTrigger(9)).toBe(trigger);
  native.assertDraftsRetained();
  await act(async () => pendingWrite.resolve(new Response(null, { status: 204 })));
  const next = reasoningEffortOptions.levels.filter(item => item !== level);
  await waitFor(() => expect(native.set).toHaveBeenCalledExactlyOnceWith({ enabledReasoningEfforts: next }));
  expect(effortTrigger(8)).toBe(trigger);
  native.assertDraftsRetained();
});

it("compares the raw configured global field instead of the effective effort or the current thread", async () => {
  const native = bindEffortBoundary([...reasoningEffortOptions.levels]);
  const http = bindHttp({ ...globalSelection("medium"), effective_reasoning_effort: "max" });
  renderGeneral();
  fireEvent.click(await screen.findByRole("button", { name: "可用推理级别，当前：已选择 9 个" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Max" }));
  await waitFor(() => expect(native.set).toHaveBeenCalledOnce());
  expect(http).toHaveBeenCalledOnce();
  expect(new URL(String(http.mock.calls[0][0])).search).toBe("?workspace_root=");
  expect(http.mock.calls[0][1]?.method).toBeUndefined();
  native.assertDraftsRetained();
});

it("retains the checkbox and count when the global settings write fails", async () => {
  const native = bindEffortBoundary([...reasoningEffortOptions.levels]);
  const http = bindHttp(globalSelection("max"), async () => Response.json({ detail: "Global config write refused" }, { status: 409 }));
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 9 个" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Max" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledExactlyOnceWith("Global config write refused", "error"));
  expect(http).toHaveBeenCalledTimes(2);
  expect(native.set).not.toHaveBeenCalled();
  expect(effortTrigger(9)).toBe(trigger);
  expect(trigger).toHaveProperty("disabled", false);
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemcheckbox", { name: "Max" }).getAttribute("aria-checked")).toBe("true");
  native.assertDraftsRetained();
});

it("surfaces the actual unsupported global provider contract before any preference or model write", async () => {
  const native = bindEffortBoundary([...reasoningEffortOptions.levels]);
  const http = bindHttp(globalSelection("ultra", "extension-owned"));
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 9 个" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Ultra" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledExactlyOnceWith("The configured provider cannot save a global reasoning effort through settings.", "error"));
  expect(http).toHaveBeenCalledOnce();
  expect(native.set).not.toHaveBeenCalled();
  expect(effortTrigger(9)).toBe(trigger);
  expect(trigger).toHaveProperty("disabled", false);
  native.assertDraftsRetained();
});

it("toasts the upstream localized saveError when persisting reasoning effort visibility fails", async () => {
  const native = bindEffortBoundary(["low", "medium", "high"]);
  native.set.mockRejectedValueOnce(new Error("raw preference ipc failure"));
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 3 个" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "轻度" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledExactlyOnceWith("无法保存推理强度偏好设置", "error"));
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ enabledReasoningEfforts: ["medium", "high"] });
  expect(effortTrigger(3)).toBe(trigger);
  expect(trigger).toHaveProperty("disabled", false);
  native.assertDraftsRetained();
});

it("SKL-06: places canonical 'none' first with localized label and matches legacy 'off' preference", async () => {
  bindEffortBoundary(["off", "low", "high"]);
  useAppStore.setState({
    availableModelOptions: [{
      model: "responses-model",
      reasoningEffortLevels: ["high", "none", "low", "medium"],
      defaultReasoningEffort: "medium",
    }],
  });
  renderGeneral();
  const trigger = await screen.findByRole("button", { name: "可用推理级别，当前：已选择 3 个" });
  fireEvent.click(trigger);
  expect(screen.getAllByRole("menuitemcheckbox").map(item => item.textContent)).toEqual(["无", "轻度", "中", "高"]);
  expect(screen.getByRole("menuitemcheckbox", { name: "无" }).getAttribute("aria-checked")).toBe("true");
});
