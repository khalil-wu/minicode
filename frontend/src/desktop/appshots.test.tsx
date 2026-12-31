/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppshotContext, AppshotShortcut, AppshotState, MiniCodeDesktop } from "./runtime";
import { formatAppshotContext, formatComposerAppshots, useAppshotComposer, useAppshotsAvailability, useAppshotsState } from "./appshots";
import { AppshotsBridge, attachFrontmostAppshot } from "./AppshotsBridge";
import { AppshotsTab } from "../overlays/AppshotsTab";
import { translate } from "../i18n";
import { useAppStore } from "../stores";
import { emptyComposerDraft } from "../stores/composer-drafts";

const mocks = vi.hoisted(() => ({ requirements: vi.fn(), confirm: vi.fn(), selection: vi.fn(), pushToast: vi.fn() }));
vi.mock("../protocol/agent-config-settings", () => ({ readAgentConfigSettings: mocks.requirements }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), fetchDraftModelSelection: mocks.selection }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.pushToast }));

const state: AppshotState = { supported: true, quickChatEnabled: false, configuredHotkey: "DoubleCommand", isActive: true, hasAcceptedIntro: true, error: "" };
const context: AppshotContext = { processId: 101, windowNumber: 22, appName: 'Browser "&<>', bundleIdentifier: "fixture&browser",
  windowTitle: '  Title "<>&  ', axTree: 'AX <node> & "text"', imageName: 'capture&".png', imageDataUrl: "data:image/png;base64,AA==" };

function bindNative() {
  const setPreferences = vi.fn();
  const listeners = new Set<(value: AppshotState) => void>();
  const shortcuts = new Set<(value: AppshotShortcut) => void>();
  const captures = new Set<(value: unknown) => void>();
  const api = { get: vi.fn(async () => state), setHotkey: vi.fn(), acceptIntro: vi.fn(),
    publishRoute: vi.fn(async () => {}), frontmostWindow: vi.fn(async () => context), capture: vi.fn(), cancelCapture: vi.fn(async () => {}),
    onStateChanged: vi.fn((listener: (value: AppshotState) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }),
    onShortcut: vi.fn((listener: (value: AppshotShortcut) => void) => { shortcuts.add(listener); return () => { shortcuts.delete(listener); }; }),
    onCaptureEvent: vi.fn((listener: (value: unknown) => void) => { captures.add(listener); return () => { captures.delete(listener); }; }) };
  window.__MINICODE_RUNTIME__ = { desktop: { appshots: api,
    preferences: { set: setPreferences, get: async () => ({ defaultPermissionMode: "confirm", defaultTaskDirectory: "", appshotDestination: "automatic",
      appshotAlwaysSendToMini: false, appshotSoundEnabled: true }), onChanged: () => () => {} } } as unknown as MiniCodeDesktop };
  return { api, setPreferences, emit: (value: AppshotState) => listeners.forEach(listener => listener(value)), listeners,
    shortcut: (destination: "current" | "new") => shortcuts.forEach(listener => listener({ destination, target: context, threadTarget: null })) };
}

beforeEach(() => {
  mocks.requirements.mockReset(); mocks.confirm.mockReset(); mocks.pushToast.mockReset();
  mocks.selection.mockReset().mockImplementation(async (root: string) => ({ provider: "custom", current_model: "fixture", model: "fixture",
    available_models: ["fixture"], models_source: "configured", config_version: "fixture", config_cwd: root, effective_reasoning_effort: "off",
    available_permission_modes: ["confirm", "auto", "bypass"], feature_flags: {}, composer_commands: [],
    default_model_selection: { provider: "custom", model: "fixture", reasoning_effort: "off", conversation_id: "", working_directory: root } }));
  useAppStore.setState({ ...emptyComposerDraft(), conversationId: "original-owner", activeConversationDraftId: null, workingDirectory: "/original",
    appMode: "code", conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {}, conversationWorkbenchStates: {},
    conversations: [{ id: "original-owner", title: "Original", workspaceRoot: "/original" }],
    settingsOpen: false, pendingConversationSwitchId: null, draft: "Keep authored text", composerDraftsReady: true, isConnected: true });
});
afterEach(() => { cleanup(); useAppStore.setState({ isConnected: false }); delete window.__MINICODE_RUNTIME__; vi.restoreAllMocks(); });

it("keeps the live native state over a late read without fabricating state after a read failure", async () => {
  const f = bindNative(); let resolve!: (value: AppshotState) => void;
  f.api.get.mockReturnValue(new Promise(done => { resolve = done; }));
  const view = renderHook(useAppshotsState);
  const changed = { ...state, configuredHotkey: "DoubleOption" as const, error: "Actual native registration trace" };
  act(() => f.emit(changed)); await act(async () => resolve(state));
  expect(view.result.current.state).toBe(changed); expect(view.result.current.error).toBe("");
  view.unmount(); expect(f.listeners.size).toBe(0);
  const unavailable = bindNative(); unavailable.api.get.mockRejectedValue(new Error("Actual IPC state error"));
  const failed = renderHook(useAppshotsState);
  await waitFor(() => expect(failed.result.current.error).toBe("Actual IPC state error"));
  expect(failed.result.current.state).toBeNull();
});

it.each([
  { configuredHotkey: "DoubleCommand" as const, label: "⌘ + ⌘" },
  { configuredHotkey: "DoubleOption" as const, label: "⌥ + ⌥" },
  { configuredHotkey: "DoubleShift" as const, label: "⇧ + ⇧" },
  { configuredHotkey: null, label: "无" },
])("marks the real configured hotkey and reselects it without a pending native request ($label)", async ({ configuredHotkey, label }) => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  f.api.get.mockResolvedValue({ ...state, configuredHotkey });
  f.api.setHotkey.mockReturnValue(new Promise(() => {}));
  render(<AppshotsTab />);
  const trigger = await screen.findByRole("button", { name: `应用快照快捷键，当前：${label}` });
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "应用快照快捷键" });
  const selected = within(menu).getByRole("menuitem", { name: label });
  expect(selected.hasAttribute("aria-selected")).toBe(false);
  expect(selected.querySelector(".mc-select-check")?.getAttribute("data-visible")).toBe("true");
  expect(within(menu).getAllByRole("menuitem").filter(option => option.querySelector('.mc-select-check[data-visible="true"]'))).toEqual([selected]);
  fireEvent.click(selected);
  expect(f.api.setHotkey).not.toHaveBeenCalled();
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByRole("menu", { name: "应用快照快捷键" })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it.each([
  { configuredHotkey: "DoubleCommand" as const, label: "⌘ + ⌘" },
  { configuredHotkey: null, label: "无" },
])("clears a failed registration when reselecting the real current hotkey without retrying ($label)", async ({ configuredHotkey, label }) => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  const configuredState = { ...state, configuredHotkey };
  f.api.get.mockResolvedValue(configuredState);
  f.api.setHotkey.mockResolvedValue({ success: false, error: "Actual native registration rejection", state: configuredState });
  render(<AppshotsTab />);
  const trigger = await screen.findByRole("button", { name: `应用快照快捷键，当前：${label}` });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: "⌥ + ⌥" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Actual native registration rejection");
  expect(f.api.setHotkey.mock.calls).toEqual([["DoubleOption"]]);
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(trigger);
  expect(screen.getByRole("menu").style.width).toBe("120px");
  const selected = screen.getByRole("menuitem", { name: label });
  expect(selected.querySelector(".mc-select-check")?.getAttribute("data-visible")).toBe("true");
  fireEvent.click(selected);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(f.api.setHotkey.mock.calls).toEqual([["DoubleOption"]]);
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it("selects an Appshot destination on pointer release, rolls back a rejected write and supports retry", async () => {
  const f = bindNative();
  mocks.requirements.mockResolvedValue({ requirements: {} });
  f.setPreferences.mockRejectedValueOnce(new Error("native failure"))
    .mockResolvedValueOnce({ appshotDestination: "new-chat" });
  render(<AppshotsTab />);
  const trigger = await screen.findByRole("button", { name: "应用快照目标位置，当前：自动" });
  fireEvent(trigger, new MouseEvent("pointerdown", { button: 0, bubbles: true, cancelable: true }));
  const menu = screen.getByRole("menu", { name: "应用快照目标位置" });
  expect(menu.style.width).toBe("360px");
  const items = within(menu).getAllByRole("menuitem");
  expect(items.map(item => item.querySelector("small")?.textContent)).toEqual([
    "如果当前聊天最近使用过，则使用当前聊天；否则开始新聊天", "始终使用当前聊天", "始终开始新聊天",
  ]);
  expect(items[0].querySelector(".mc-select-check")?.getAttribute("data-visible")).toBe("true");
  fireEvent.pointerUp(items[2], { button: 0, pointerType: "mouse" });
  await waitFor(() => expect(mocks.pushToast).toHaveBeenCalledExactlyOnceWith("无法保存应用快照目标目标", "error"));
  expect(f.setPreferences).toHaveBeenCalledExactlyOnceWith({ appshotDestination: "new-chat" });
  expect(trigger.textContent).toBe("自动");
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: /^新聊天/ }));
  await waitFor(() => expect(trigger.textContent).toBe("新聊天"));
  expect(f.setPreferences).toHaveBeenCalledTimes(2);
  expect(mocks.pushToast).toHaveBeenCalledOnce();
  expect(useAppStore.getState().draft).toBe("Keep authored text");
});

it("formats the actual Appshot app, image name, and escaped Accessibility text only after attachment completion", () => {
  expect(formatAppshotContext(context)).toBe('<appshot app="Browser &quot;&amp;&lt;&gt;" bundle-identifier="fixture&amp;browser" window-title="Title &quot;&lt;&gt;&amp;" image="capture&amp;&quot;.png">\nAX &lt;node&gt; &amp; "text"\n</appshot>');
  const attachment = { id: "actual-capture", name: "Browser", type: "image/png", size: 1, status: "uploading" as const, appshotContext: context };
  expect(formatComposerAppshots([attachment])).toBe("");
  expect(formatComposerAppshots([{ ...attachment, status: "ready" }])).toBe(`# Applications mentioned by the user:\n${formatAppshotContext(context)}`);
});

it("reads the real administrator requirement before any frontmost-window capture or intro", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: { allow_appshots: false } });
  const allowed = renderHook(useAppshotsAvailability);
  await waitFor(() => expect(allowed.result.current.allowed).toBe(false));
  expect(await attachFrontmostAppshot(f.api as never, key => translate("zh-CN", key))).toBe(false);
  expect(f.api.frontmostWindow).not.toHaveBeenCalled(); expect(f.api.capture).not.toHaveBeenCalled(); expect(mocks.confirm).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "original-owner", workingDirectory: "/original", draft: "Keep authored text", attachments: [] });
});

it("keeps the original draft and does not capture when the real first-use intro is cancelled", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} }); mocks.confirm.mockResolvedValue(false);
  f.api.get.mockResolvedValue({ ...state, hasAcceptedIntro: false });
  expect(await attachFrontmostAppshot(f.api as never, key => translate("zh-CN", key))).toBe(false);
  expect(mocks.confirm).toHaveBeenCalledOnce(); expect(f.api.acceptIntro).not.toHaveBeenCalled(); expect(f.api.capture).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ draft: "Keep authored text", attachments: [] });
});

function CapturableComposer() { useAppshotComposer(true); return null; }
function RoutedComposer() {
  const settingsOpen = useAppStore(value => value.settingsOpen);
  return settingsOpen ? null : <CapturableComposer />;
}

it("skips document scans and route IPC on transcript changes but publishes draft and switch ownership", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  render(<><AppshotsBridge /><CapturableComposer /></>);
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ allowed: true, canAccept: true })));
  f.api.publishRoute.mockClear();
  const pages = vi.spyOn(document, "querySelector");
  const dialogs = vi.spyOn(document, "querySelectorAll");
  const text = document.createElement("div");
  document.body.append(text);
  try {
    await act(async () => {
      for (let i = 0; i < 100; i++) {
        text.textContent = String(i);
        text.className = "streaming-" + i;
        useAppStore.setState(state => ({ messages: [...state.messages] }));
      }
    });
    expect(pages.mock.calls.filter(([selector]) => selector.includes("plugin-editor-page"))).toHaveLength(0);
    expect(dialogs.mock.calls.filter(([selector]) => selector.includes("modal-backdrop"))).toHaveLength(0);
    expect(f.api.publishRoute).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ pendingConversationSwitchId: "other" }));
    expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false }));
    act(() => useAppStore.setState({ pendingConversationSwitchId: null, conversationId: null, activeConversationDraftId: "fresh", appMode: "cowork" }));
    expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: true, isNewChatRoute: true, draftId: "fresh", appMode: "cowork" }));
    act(() => useAppStore.setState({ composerDraftsReady: false }));
    expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false }));
  } finally { text.remove(); }
});

it("tracks DOM-only surfaces, hidden ancestors and dismissal without waiting for the next token", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  const view = render(<><AppshotsBridge /><CapturableComposer /></>);
  const accepts = (canAccept: boolean) => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ allowed: true, canAccept }));
  await waitFor(() => accepts(true));
  const root = document.createElement("div");
  const dialog = document.createElement("div");
  root.append(dialog);
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-modal", "true");
  try {
    document.body.append(root);
    f.shortcut("current"); // Synchronous check before the mutation callback runs.
    await waitFor(() => accepts(false));
    expect(f.api.capture).not.toHaveBeenCalled();
    for (const attr of ["hidden", "inert", "aria-hidden"]) {
      root.setAttribute(attr, "true"); await waitFor(() => accepts(true));
      root.removeAttribute(attr); await waitFor(() => accepts(false));
    }
    dialog.removeAttribute("role"); dialog.removeAttribute("aria-modal"); await waitFor(() => accepts(true));
    dialog.className = "dialog modal-backdrop"; await waitFor(() => accepts(false));
    dialog.className = "dialog"; await waitFor(() => accepts(true));
    dialog.dataset.testid = "code-review-page"; await waitFor(() => accepts(false));
    delete dialog.dataset.testid; await waitFor(() => accepts(true));
    dialog.className = "overlay-backdrop"; await waitFor(() => accepts(false));
    root.remove(); await waitFor(() => accepts(true));
    view.unmount(); f.api.publishRoute.mockClear();
    document.body.append(root); await Promise.resolve();
    expect(f.api.publishRoute).not.toHaveBeenCalled();
  } finally { root.remove(); }
});

it("routes the current-chat shortcut to its existing composer and retains the actual native failure", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  f.api.frontmostWindow.mockResolvedValue({ ...context, appName: "MiniCode already focused" });
  f.api.capture.mockRejectedValue(new Error("Actual window capture failure"));
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<><AppshotsBridge /><RoutedComposer /></>);
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenCalledWith(expect.objectContaining({ allowed: true, canAccept: true })));
  act(() => f.shortcut("current"));
  await waitFor(() => expect(useAppStore.getState().attachments[0]).toMatchObject({ status: "error", error: "Actual window capture failure" }));
  expect(f.api.capture).toHaveBeenCalledWith(expect.objectContaining({ target: context, workspaceRoot: "/original" }));
  expect(f.api.frontmostWindow).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "original-owner", activeConversationDraftId: null,
    appMode: "code", workingDirectory: "/original", draft: "Keep authored text" });
  expect(mocks.selection).not.toHaveBeenCalled();
  expect(mocks.pushToast).toHaveBeenCalledWith("Actual window capture failure", "error");
  expect(errors).toHaveBeenCalledWith("Failed to attach appshot", expect.any(Error));
});

it("opens a new Cowork composer before capture from settings while retaining the original and hidden drafts", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  f.api.capture.mockRejectedValue(new Error("Actual new-chat capture failure"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const kept = { id: "existing-image", name: "Existing.png", type: "image/png", size: 17, status: "ready" as const, artifactId: "existing-artifact" };
  const hidden = { ...emptyComposerDraft(), draft: "Hidden workspace note" };
  useAppStore.setState({ settingsOpen: true, attachments: [kept], workspaceComposerDrafts: { "hidden-before": hidden } });
  render(<><AppshotsBridge /><RoutedComposer /></>);
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenCalledWith(expect.objectContaining({ allowed: true, canAccept: false })));
  act(() => f.shortcut("new"));
  await waitFor(() => expect(f.api.capture).toHaveBeenCalledOnce());
  await waitFor(() => expect(useAppStore.getState().attachments[0]).toMatchObject({ status: "error", error: "Actual new-chat capture failure" }));
  const after = useAppStore.getState();
  expect(after).toMatchObject({ conversationId: null, settingsOpen: false, appMode: "cowork", workingDirectory: "/original", draft: "" });
  expect(after.conversationDrafts[after.activeConversationDraftId!]).toMatchObject({ appMode: "cowork", workspaceRoot: "/original" });
  expect(after.workspaceComposerDrafts["hidden-before"]).toEqual(hidden);
  expect(after.conversationWorkbenchStates["original-owner"]).toMatchObject({ draft: "Keep authored text", attachments: [kept] });
  expect(f.api.capture).toHaveBeenCalledWith(expect.objectContaining({ target: context, workspaceRoot: "/original" }));
  expect(mocks.pushToast).toHaveBeenCalledWith("Actual new-chat capture failure", "error");
});

it("keeps init diagnostics out of page bottom and hides the Mini row unless host supports Mini", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  f.api.get.mockResolvedValue({ ...state, error: "Input monitoring listener diagnostic" });
  render(<AppshotsTab />);
  await screen.findByRole("button", { name: /应用快照快捷键/ });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("Input monitoring listener diagnostic")).toBeNull();
  expect(screen.queryByRole("switch", { name: "可见时使用 Mini" })).toBeNull();
});

it("projects live QuickChat gate changes into the Mini row and Automatic destination description", async () => {
  const f = bindNative(); mocks.requirements.mockResolvedValue({ requirements: {} });
  render(<AppshotsTab />);
  const destination = await screen.findByRole("button", { name: /应用快照目标位置/ });
  expect(screen.queryByRole("switch", { name: "可见时使用 Mini" })).toBeNull();
  act(() => f.emit({ ...state, quickChatEnabled: true }));
  expect(screen.getByRole("switch", { name: "可见时使用 Mini" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(destination);
  const description = "如果最近使用过当前聊天，则继续使用；否则开始新聊天。在迷你界面中始终开始新聊天";
  expect(screen.getByText(description)).toBeTruthy();
  act(() => f.emit({ ...state, quickChatEnabled: false }));
  expect(screen.queryByRole("switch", { name: "可见时使用 Mini" })).toBeNull();
  expect(screen.queryByText(description)).toBeNull();
  expect(screen.getByText("如果当前聊天最近使用过，则使用当前聊天；否则开始新聊天")).toBeTruthy();
});

it("AUDIT261204-SETTINGS-12: dynamically renders Windows/Linux DoubleAlt & DoubleShift catalog without hardcoded macOS glyphs", async () => {
  const f = bindNative();
  mocks.requirements.mockResolvedValue({ requirements: {} });
  (window.__MINICODE_RUNTIME__!.desktop as unknown as Record<string, unknown>).platformInfo = { platform: "win32", isDesktop: true, arch: "x64" };
  f.api.get.mockResolvedValue({
    ...state,
    platform: "win32",
    supportedHotkeys: ["DoubleAlt", "DoubleShift"],
    hotkeyCatalog: [
      { id: "DoubleAlt", label: "Alt + Alt", description: "Press both Alt keys simultaneously", recommended: true },
      { id: "DoubleShift", label: "Shift + Shift", description: "Press both Shift keys simultaneously", recommended: false },
    ],
    configuredHotkey: "DoubleAlt",
  } as unknown as AppshotState);
  f.api.setHotkey.mockResolvedValue({ success: true, state });
  render(<AppshotsTab />);
  const trigger = await screen.findByRole("button", { name: "应用快照快捷键，当前：Alt + Alt" });
  expect(screen.getByText("同时按下两个 Alt 键")).toBeTruthy();
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "应用快照快捷键" });
  const optionLabels = within(menu).getAllByRole("menuitem").map(option => option.textContent);
  expect(optionLabels).toEqual(["Alt + Alt", "Shift + Shift", "无"]);
  expect(optionLabels.join(" ")).not.toMatch(/[⌘⌥⇧]/);
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Shift + Shift" }));
  await waitFor(() => expect(f.api.setHotkey).toHaveBeenCalledWith("DoubleShift"));
});

it("AUDIT261204-W7FE4-03: blocks hidden Composer from publishing canAccept=true across models/projects/skills/automations pages and handles minicode:capture-appshot", async () => {
  const { openAutomations, closeAutomations } = await import("../lib/automations-navigation");
  const f = bindNative();
  mocks.requirements.mockResolvedValue({ requirements: {} });
  f.api.capture.mockRejectedValue(new Error("Triggered via custom event"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  render(<><AppshotsBridge /><CapturableComposer /></>);
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ allowed: true, canAccept: true })));

  // Each fullscreen page that hides ChatPane via CSS must flip canAccept to false
  act(() => useAppStore.setState({ modelsOpen: true }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false })));
  act(() => useAppStore.setState({ modelsOpen: false }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: true })));

  act(() => useAppStore.setState({ projectsOpen: true }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false })));
  act(() => useAppStore.setState({ projectsOpen: false }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: true })));

  act(() => useAppStore.setState({ skillsMarketplaceOpen: true }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false })));
  act(() => useAppStore.setState({ skillsMarketplaceOpen: false }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: true })));

  act(() => openAutomations());
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false })));
  act(() => closeAutomations());
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: true })));

  // Wave 8 full-page surfaces (plugin-editor-page / code-review-page) also gate canAccept via DOM guard
  const pluginPage = document.createElement("div");
  pluginPage.setAttribute("data-testid", "plugin-editor-page");
  document.body.appendChild(pluginPage);
  act(() => useAppStore.setState({ workingDirectory: "/workspace/trigger-route-check" }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false })));
  pluginPage.remove();
  act(() => useAppStore.setState({ workingDirectory: "/workspace/trigger-route-check-2" }));
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: true })));

  act(() => openAutomations());
  await waitFor(() => expect(f.api.publishRoute).toHaveBeenLastCalledWith(expect.objectContaining({ canAccept: false })));

  // Dispatching custom minicode:capture-appshot while on automations dismisses it and routes to a fresh composer
  act(() => {
    window.dispatchEvent(new CustomEvent("minicode:capture-appshot", { detail: { target: context } }));
  });
  await waitFor(() => expect(f.api.capture).toHaveBeenCalledOnce());
  closeAutomations();
  expect(formatAppshotContext({ ...context, imageName: "" })).not.toContain('image="');
});
