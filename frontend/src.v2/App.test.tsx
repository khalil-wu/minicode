/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { closeCodeReview, getCodeReviewRoute } from "./lib/code-review-navigation";
import { closePluginEditor, getPluginEditorRoute } from "./lib/plugin-editor-navigation";

const lifecycle = vi.hoisted(() => ({ close: vi.fn(), failSettings: false, failQuickOpen: false, pendingSettings: null as Promise<void> | null }));
vi.mock("./hooks/useWebSocket", () => ({ useWebSocketConnection: () => {} }));
vi.mock("./hooks/useKeyboardShortcuts", () => ({ useKeyboardShortcuts: () => {} }));
vi.mock("./hooks/useDesktopEvents", () => ({ useDesktopEvents: () => {} }));
vi.mock("./hooks/useWorkspaceGit", () => ({ useWorkspaceGit: () => {} }));
vi.mock("./desktop/DeferredDesktopEffects", () => ({ DeferredDesktopEffects: () => null }));
vi.mock("./overlays/QuickOpen", () => ({ QuickOpen: () => {
  if (lifecycle.failQuickOpen) throw new Error("fixture quick-open error");
  return <div>Quick open page</div>;
} }));
vi.mock("./overlays/ToastContainer", () => ({ ToastContainer: () => null, pushToast: vi.fn() }));
vi.mock("./overlays/SettingsCenter", () => ({ SettingsCenter: () => {
  const [draft, setDraft] = useState("");
  if (lifecycle.failSettings) throw new Error("fixture settings error");
  if (lifecycle.pendingSettings) throw lifecycle.pendingSettings;
  return <main>Settings page<textarea aria-label="settings draft" value={draft} onChange={(event) => setDraft(event.target.value)} /></main>;
} }));
vi.mock("./overlays/ModelsAccountsPage", () => ({ ModelsAccountsPage: () => {
  const [draft, setDraft] = useState("");
  return <main aria-label="模型与账号"><textarea aria-label="model draft" value={draft} onChange={event => setDraft(event.target.value)} /></main>;
} }));
vi.mock("./overlays/AgentEditor", () => ({ AgentEditor: () => {
  const [draft, setDraft] = useState("");
  return <textarea aria-label="agent draft" value={draft} onChange={(event) => setDraft(event.target.value)} />;
} }));
vi.mock("./overlays/CommandPalette", () => ({ CommandPalette: () => <main>Command palette page</main> }));
vi.mock("./overlays/CodeReviewPage", () => ({ CodeReviewPage: () => <main>Code review route</main> }));
vi.mock("./overlays/PluginEditorPage", () => ({ PluginEditorPage: () => <main>Plugin editor route</main> }));
vi.mock("./overlays/FeedbackDiagnosticsModal", () => ({ FeedbackDiagnosticsModal: ({ onClose }: { onClose: () => void }) => <div role="dialog">Feedback modal<button type="button" onClick={onClose}>close-feedback</button></div> }));
vi.mock("./shell/WorkbenchShell", () => ({ WorkbenchShell: () => {
  const [draft, setDraft] = useState("");
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const settingsOpen = useAppStore((state) => state.settingsOpen || state.modelsOpen);
  useLayoutEffect(() => {
    // Chromium drops focus when the focused workbench subtree becomes hidden.
    if (settingsOpen && document.activeElement === draftRef.current) draftRef.current!.blur();
  }, [settingsOpen]);
  useEffect(() => () => lifecycle.close(), []);
  return <>
    <header aria-label="应用标题栏"><button type="button">原生窗口控制</button></header>
    <nav aria-label="应用导航"><button type="button">设置入口</button></nav>
    <div hidden={settingsOpen} style={{ display: settingsOpen ? "none" : "contents" }}><textarea ref={draftRef} aria-label="side-chat draft" value={draft} onChange={(event) => setDraft(event.target.value)} /></div>
  </>;
} }));

import { useAppStore } from "./stores";
import { App } from "./App";

beforeEach(() => { useAppStore.setState({ modelsOpen: false, modelsSearchTarget: null }); vi.spyOn(navigator, "language", "get").mockReturnValue("zh-CN"); });
afterEach(() => { cleanup(); lifecycle.failSettings = false; lifecycle.failQuickOpen = false; lifecycle.pendingSettings = null; vi.restoreAllMocks(); });

it("retains independent model, settings and composer drafts across main navigation", async () => {
  useAppStore.setState({ settingsOpen: false, modelsOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
    shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false, agentEditorOpen: false, projectEditTarget: null });
  render(<App />);
  const composer = screen.getByRole("textbox", { name: "side-chat draft" });
  fireEvent.change(composer, { target: { value: "authored chat" } }); composer.focus();
  act(() => useAppStore.getState().openModelsAccounts());
  const model = await screen.findByRole("textbox", { name: "model draft" });
  fireEvent.change(model, { target: { value: "unsaved model account" } });
  expect(screen.queryByRole("textbox", { name: "side-chat draft" })).toBeNull();
  expect(composer.isConnected).toBe(true);
  act(() => useAppStore.getState().toggleSettings());
  const settings = await screen.findByRole("textbox", { name: "settings draft" });
  fireEvent.change(settings, { target: { value: "authored settings" } });
  expect(model.isConnected).toBe(true);
  act(() => useAppStore.getState().openModelsAccounts());
  expect(screen.getByRole("textbox", { name: "model draft" })).toBe(model);
  expect(model).toHaveProperty("value", "unsaved model account");
  expect(settings).toHaveProperty("value", "authored settings");
  act(() => useAppStore.setState({ modelsOpen: false }));
  expect(screen.getByRole("textbox", { name: "side-chat draft" })).toBe(composer);
  expect(composer).toHaveProperty("value", "authored chat");
});

it("retires a failed quick-open route and lets the next explicit opening retry", async () => {
  useAppStore.setState({ quickOpenVisible: true, settingsOpen: false, commandPaletteOpen: false,
    shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false, projectEditTarget: null });
  lifecycle.failQuickOpen = true;
  render(<App />);
  expect(await screen.findByText("fixture quick-open error")).toBeTruthy();
  act(() => useAppStore.getState().toggleQuickOpen());
  expect(screen.queryByText("fixture quick-open error")).toBeNull();
  lifecycle.failQuickOpen = false;
  act(() => useAppStore.getState().toggleQuickOpen());
  expect(await screen.findByText("Quick open page")).toBeTruthy();
  act(() => useAppStore.getState().toggleQuickOpen());
});

it("lets a different overlay open after a previous route's rendering failure", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  useAppStore.setState({ settingsOpen: true, commandPaletteOpen: false, automationsOpen: false,
    shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false });
  lifecycle.failSettings = true;
  render(<App />);
  expect(await screen.findByText("fixture settings error")).toBeTruthy();
  await act(async () => useAppStore.getState().toggleCommandPalette());
  expect(await screen.findByText("Command palette page")).toBeTruthy();
  expect(screen.getByText("fixture settings error").closest("[hidden]")).toBeTruthy();
});

it("keeps workbench drafts and resources alive while visiting settings", async () => {
  useAppStore.setState({ settingsOpen: false, commandPaletteOpen: false, automationsOpen: false,
    shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false, agentEditorOpen: false });
  lifecycle.close.mockClear();
  render(<App />);
  const input = screen.getByRole("textbox", { name: "side-chat draft" });
  const titlebar = screen.getByRole("banner", { name: "应用标题栏" });
  const rail = screen.getByRole("navigation", { name: "应用导航" });
  fireEvent.change(input, { target: { value: "unfinished task" } });
  await act(async () => useAppStore.setState({ settingsOpen: true }));
  expect(await screen.findByText("Settings page")).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "side-chat draft" })).toBeNull();
  expect(input.isConnected).toBe(true);
  expect(lifecycle.close).not.toHaveBeenCalled();
  expect(screen.getByRole("banner", { name: "应用标题栏" })).toBe(titlebar);
  expect(screen.getByRole("navigation", { name: "应用导航" })).toBe(rail);
  expect(screen.getByRole("button", { name: "原生窗口控制" }).closest("[hidden]")).toBeNull();
  act(() => useAppStore.setState({ settingsOpen: false }));
  expect(screen.getByRole("textbox", { name: "side-chat draft" })).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("unfinished task");
});

it("limits settings loading to its workspace stage while preserving global chrome", async () => {
  let complete!: () => void;
  lifecycle.pendingSettings = new Promise<void>((resolve) => { complete = resolve; });
  useAppStore.setState({ settingsOpen: true, commandPaletteOpen: false, automationsOpen: false,
    shortcutsHelpOpen: false, skillsMarketplaceOpen: false, liveArtifactsOpen: false, agentEditorOpen: false });
  render(<App />);
  const loading = await screen.findByRole("status", { name: "正在加载设置" });
  expect(loading.getAttribute("data-scope")).toBe("settings");
  expect(screen.getAllByRole("banner", { name: "应用标题栏" })).toHaveLength(1);
  expect(screen.getAllByRole("navigation", { name: "应用导航" })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "原生窗口控制" }).closest("[hidden]")).toBeNull();
  expect(screen.queryByRole("textbox", { name: "side-chat draft" })).toBeNull();
  await act(async () => { lifecycle.pendingSettings = null; complete(); });
  await screen.findByText("Settings page");
});

it("returns to the actual focused draft after the first delayed settings visit", async () => {
  let complete!: () => void;
  lifecycle.pendingSettings = new Promise<void>((resolve) => { complete = resolve; });
  useAppStore.setState({ settingsOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
    shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false, projectEditTarget: null });
  render(<App />);
  const input = screen.getByRole("textbox", { name: "side-chat draft" });
  fireEvent.change(input, { target: { value: "unfinished first visit" } });
  input.focus();
  act(() => useAppStore.getState().toggleSettings());
  await screen.findByRole("status", { name: "正在加载设置" });
  expect(document.activeElement).toBe(document.body);
  await act(async () => { lifecycle.pendingSettings = null; complete(); });
  (await screen.findByRole("textbox", { name: "settings draft" })).focus();
  act(() => useAppStore.getState().toggleSettings());
  expect(document.activeElement).toBe(input);
  expect(input).toHaveProperty("value", "unfinished first visit");
});

it("returns focus when settings closes before its first page finishes loading", async () => {
  lifecycle.pendingSettings = new Promise<void>(() => {});
  useAppStore.setState({ settingsOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
    shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false, projectEditTarget: null });
  render(<App />);
  const input = screen.getByRole("textbox", { name: "side-chat draft" });
  input.focus();
  act(() => useAppStore.getState().toggleSettings());
  await screen.findByRole("status", { name: "正在加载设置" });
  act(() => useAppStore.getState().toggleSettings());
  expect(document.activeElement).toBe(input);
});

it("keeps explicit rail navigation focus when leaving settings", async () => {
  useAppStore.setState({ settingsOpen: false, commandPaletteOpen: false, quickOpenVisible: false,
    shortcutsHelpOpen: false, liveArtifactsOpen: false, agentEditorOpen: false, projectEditTarget: null });
  render(<App />);
  screen.getByRole("textbox", { name: "side-chat draft" }).focus();
  act(() => useAppStore.getState().toggleSettings());
  (await screen.findByRole("textbox", { name: "settings draft" })).focus();
  const destination = screen.getByRole("button", { name: "设置入口" });
  destination.focus();
  act(() => useAppStore.getState().toggleSettings());
  expect(document.activeElement).toBe(destination);
});

it("retains visited settings and Agent drafts through closing and another overlay", async () => {
  useAppStore.setState({ settingsOpen: true, commandPaletteOpen: false, shortcutsHelpOpen: false,
    liveArtifactsOpen: false, agentEditorOpen: false, runtimeCapabilities: null });
  render(<App />);
  const settings = await screen.findByRole("textbox", { name: "settings draft" });
  fireEvent.change(settings, { target: { value: "unsaved configuration" } });
  act(() => useAppStore.setState({ settingsOpen: false, agentEditorOpen: true }));
  const agent = await screen.findByRole("textbox", { name: "agent draft" });
  fireEvent.change(agent, { target: { value: "unfinished agent" } });
  expect(settings.isConnected).toBe(true);
  expect(screen.queryByRole("textbox", { name: "settings draft" })).toBeNull();
  act(() => useAppStore.setState({ agentEditorOpen: false, commandPaletteOpen: true }));
  await screen.findByText("Command palette page");
  act(() => useAppStore.setState({ commandPaletteOpen: false, settingsOpen: true }));
  expect(screen.getByRole("textbox", { name: "settings draft" })).toBe(settings);
  expect((settings as HTMLTextAreaElement).value).toBe("unsaved configuration");
  act(() => useAppStore.setState({ settingsOpen: false, agentEditorOpen: true }));
  expect(screen.getByRole("textbox", { name: "agent draft" })).toBe(agent);
  expect((agent as HTMLTextAreaElement).value).toBe("unfinished agent");
});

it("W10FW8-08: closes CodeReviewPage and PluginEditorPage when popstate navigates back to / and ignores malformed percent URLs", async () => {
  window.history.replaceState(null, "", "/code-review");
  render(<App />);
  expect(await screen.findByText("Code review route")).toBeTruthy();
  expect(getCodeReviewRoute().open).toBe(true);

  act(() => {
    window.history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(getCodeReviewRoute().open).toBe(false);
  expect(screen.queryByText("Code review route")).toBeNull();

  act(() => {
    window.history.replaceState(null, "", "/plugins/demo%40local/edit");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(await screen.findByText("Plugin editor route")).toBeTruthy();
  expect(getPluginEditorRoute()?.pluginId).toBe("demo@local");

  act(() => {
    window.history.replaceState(null, "", "/plugins/%E0%A4%A/edit");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(getPluginEditorRoute()).toBeNull();
  closeCodeReview();
  closePluginEditor();
  window.history.replaceState(null, "", "/");
});

it("W11SET-10: opens lazy FeedbackDiagnosticsModal when desktop dispatches send-feedback event", async () => {
  render(<App />);
  act(() => {
    window.dispatchEvent(new Event("send-feedback"));
  });
  expect(await screen.findByText("Feedback modal")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "close-feedback" }));
  expect(screen.queryByText("Feedback modal")).toBeNull();
});
