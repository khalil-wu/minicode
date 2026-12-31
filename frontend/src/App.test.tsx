/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { closeCodeReview, getCodeReviewRoute } from "./lib/code-review-navigation";
import { closePluginEditor, getPluginEditorRoute } from "./lib/plugin-editor-navigation";
import { consumePendingSettingsDeepLink } from "./lib/settings-navigation";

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
import { useStandaloneRouteStore } from "./lib/standalone-routes";
import { clearDiffCommentScope, clearSubmittedDiffComments, removeDiffComment, restoreSubmittedDiffComments,
  saveDiffComment, setDiffCommentDraft } from "./lib/diff-comment-storage";
import { diffCommentKey, type DiffComment } from "./lib/diff-comments";
import type { MiniCodeDesktop } from "./desktop/runtime";

beforeEach(() => { useAppStore.setState({ modelsOpen: false, modelsSearchTarget: null }); vi.spyOn(navigator, "language", "get").mockReturnValue("zh-CN"); });
afterEach(() => { cleanup(); lifecycle.failSettings = false; lifecycle.failQuickOpen = false; lifecycle.pendingSettings = null; vi.restoreAllMocks(); });

const gitReview: DiffComment = { type: "comment", localGitReviewDraft: true,
  position: { path: "private-file", line: 1, side: "right" }, content: [{ content_type: "text", text: "private feedback" }] };

it("reports only saved local Git feedback for this window, including failed submissions after switching threads", () => {
  const original = window.__MINICODE_RUNTIME__;
  const { conversationId } = useAppStore.getState();
  const send = vi.fn().mockResolvedValue({});
  const a = "first-review", b = "second-review", other = "other-window";
  try {
    window.__MINICODE_RUNTIME__ = { windowOwnerId: "primary", desktop: { appHost: { setUnsentReviewComments: send } } as MiniCodeDesktop };
    useAppStore.setState({ conversationId: a });
    saveDiffComment(a, gitReview);
    const view = render(<App />);
    expect(send.mock.calls).toEqual([[{ count: 1, conversationId: a }]]);
    act(() => {
      setDiffCommentDraft(a, { ownerId: "reader", key: "key", position: gitReview.position, text: "private draft" });
      saveDiffComment(a, { ...gitReview, position: { ...gitReview.position, line: 2 }, localGitReviewDraft: undefined });
      saveDiffComment(other, gitReview);
      useAppStore.setState({ conversationId: b });
    });
    expect(send).toHaveBeenCalledTimes(1);
    act(() => saveDiffComment(b, gitReview));
    expect(send).toHaveBeenLastCalledWith({ count: 2, conversationId: "" });
    act(() => clearSubmittedDiffComments(a, [gitReview]));
    expect(send).toHaveBeenLastCalledWith({ count: 1, conversationId: b });
    act(() => restoreSubmittedDiffComments(a, [gitReview]));
    expect(send).toHaveBeenLastCalledWith({ count: 2, conversationId: "" });
    act(() => removeDiffComment(b, diffCommentKey(gitReview)));
    expect(send).toHaveBeenLastCalledWith({ count: 1, conversationId: a });
    const key = "minicode.diff_comments." + a;
    localStorage.removeItem(key);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(send).toHaveBeenLastCalledWith({ count: 0, conversationId: "" });
    view.unmount();
    saveDiffComment(a, gitReview);
    expect(send).toHaveBeenCalledTimes(6);
  } finally {
    cleanup();
    window.__MINICODE_RUNTIME__ = original;
    useAppStore.setState({ conversationId });
    [a, b, other].forEach(clearDiffCommentScope);
  }
});

it("invalidates a close approval when a saved local review changes without a count change", () => {
  const original = window.__MINICODE_RUNTIME__;
  const { conversationId } = useAppStore.getState();
  const id = "edited-review";
  const send = vi.fn().mockResolvedValue({});
  const key = "minicode.diff_comments." + id;
  try {
    window.__MINICODE_RUNTIME__ = { desktop: { appHost: { setUnsentReviewComments: send } } as MiniCodeDesktop };
    useAppStore.setState({ conversationId: id });
    saveDiffComment(id, gitReview);
    render(<App />);
    const edited: DiffComment = { ...gitReview, content: [{ content_type: "text", text: "edited" }] };
    act(() => saveDiffComment(id, edited, gitReview));
    expect(send).toHaveBeenCalledTimes(2);
    act(() => saveDiffComment(id, edited, edited));
    expect(send).toHaveBeenCalledTimes(2);
    act(() => {
      useAppStore.setState({ conversationId: "another-thread" });
      localStorage.setItem(key, JSON.stringify([gitReview]));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    expect(send.mock.calls).toEqual(Array(3).fill([{ count: 1, conversationId: id }]));
  } finally {
    cleanup();
    window.__MINICODE_RUNTIME__ = original;
    useAppStore.setState({ conversationId });
    clearDiffCommentScope(id);
  }
});

it("retries a failed desktop update and ignores a stale rejection after a newer count", async () => {
  const original = window.__MINICODE_RUNTIME__;
  const { conversationId } = useAppStore.getState();
  const id = "review-retry";
  const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
  vi.useFakeTimers();
  try {
    window.__MINICODE_RUNTIME__ = { desktop: { appHost: { setUnsentReviewComments: send } } as MiniCodeDesktop };
    useAppStore.setState({ conversationId: id });
    render(<App />);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(send.mock.calls).toEqual([[{ count: 0, conversationId: "" }], [{ count: 0, conversationId: "" }]]);
    send.mockRejectedValueOnce(new Error("stale"));
    act(() => { saveDiffComment(id, gitReview); clearDiffCommentScope(id); });
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(send).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenLastCalledWith({ count: 0, conversationId: "" });
  } finally {
    cleanup();
    vi.useRealTimers();
    window.__MINICODE_RUNTIME__ = original;
    useAppStore.setState({ conversationId });
    clearDiffCommentScope(id);
  }
});

it.each(["/settings/computer-use/chrome", "/#/settings/computer-use/google-chrome", "/settings/computer-use/brave"])("canonical browser route %s forwards the decoded family without a second path prefix", async (route) => {
  consumePendingSettingsDeepLink();
  useAppStore.setState({ settingsOpen: false, modelsOpen: false });
  window.history.replaceState(null, "", route);
  try {
    render(<App />);
    await screen.findByText("Settings page");
    expect(consumePendingSettingsDeepLink()).toMatchObject({ section: "computerUse", subpath: route.split("/").at(-1) });
    expect(useAppStore.getState().settingsTab).toBe("computerUse");
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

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
  expect(getCodeReviewRoute().open).toBe(true);

  act(() => {
    window.history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(getCodeReviewRoute().open).toBe(false);
  expect(screen.queryByRole("main")).toBeNull();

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

it("W11SET-10 + W10FW9A-02: renders lazy FeedbackDiagnosticsModal via navigation state without registering duplicate send-feedback listener in App", async () => {
  const { closeFeedbackDiagnosticsModal, openFeedbackDiagnosticsModal } = await import("./lib/feedback-diagnostics-navigation");
  closeFeedbackDiagnosticsModal();
  render(<App />);
  // App.tsx itself does NOT register a duplicate send-feedback listener (useDesktopEvents is mocked here)
  act(() => {
    window.dispatchEvent(new Event("send-feedback"));
  });
  expect(screen.queryByText("Feedback modal")).toBeNull();

  act(() => {
    openFeedbackDiagnosticsModal({ category: "performance" });
  });
  expect(await screen.findByText("Feedback modal")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "close-feedback" }));
  expect(screen.queryByText("Feedback modal")).toBeNull();
});

it("W11DESK-10 + W10FW9A-07: deduplicates focus-tab/focus-tab-N, aligns 1..9 overview order with focusTab, uses honest PR/gitChanges/automations", async () => {
  const { closeWorkspaceTabsOverview, listFocusableWorkspaceTabs } = await import("./desktop/workspace-tabs-bridge");
  const { closeAutomations, getAutomationsPageState } = await import("./lib/automations-navigation");
  closeWorkspaceTabsOverview();
  closeAutomations();
  useAppStore.setState({
    appMode: "cowork",
    rightPanelOpen: false,
    rightStackTab: "tasks",
    workingDirectory: "/repo/demo",
    conversationId: "conv-wt-1",
    conversations: [
      { id: "conv-wt-1", title: "Active Sprint", workspaceRoot: "/repo/demo", updatedAt: Date.now() } as never,
    ],
    editorTabs: [
      { id: "ed-1", path: "/repo/demo/src/app.ts", content: "const a = 1;\nconst b = 2;", original: "const a = 1;", loading: false },
    ],
    activeTabPath: "/repo/demo/src/app.ts",
    gitChanges: {
      workingTree: [{ path: "src/app.ts", status: "M" } as never, { path: "src/extra.ts", status: "M" } as never],
      staged: [],
      untracked: ["src/new.ts"],
      loading: false,
    },
    messages: [
      {
        id: "m-1",
        role: "assistant",
        content: "done",
        artifacts: [],
        timestamp: Date.now(),
        blocks: [
          { type: "tool_call", record: { id: "t1", name: "read_file", args: {}, status: "success" } as never },
          { type: "tool_call", record: { id: "t2", name: "grep_search", args: {}, status: "success" } as never },
        ],
      },
    ],
  });

  render(<App />);

  // open-review-tab works in cowork mode (non-codeOnly)
  act(() => {
    window.dispatchEvent(new Event("open-review-tab"));
  });
  expect(useAppStore.getState().rightStackTab).toBe("diff");
  expect(useAppStore.getState().rightPanelOpen).toBe(true);

  // toggle-workspace-tabs is the Codex layout command: split view hides/shows tabs.
  act(() => {
    window.dispatchEvent(new Event("toggle-workspace-tabs"));
  });
  expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: false, rightPanelExpanded: false });
  act(() => {
    window.dispatchEvent(new Event("toggle-workspace-tabs"));
  });
  expect(useAppStore.getState()).toMatchObject({ rightPanelOpen: true, rightPanelExpanded: false });

  // The MiniCode-local overview command/event opens the lazy WorkspaceTabsOverview with all 6 card kinds.
  act(() => {
    window.dispatchEvent(new Event("toggle-workspace-tabs-overview"));
  });
  const overview = await screen.findByTestId("workspace-tabs-overview");
  for (const kind of ["file", "review", "pullRequest", "conversation", "localSources", "automation"]) {
    expect(overview.querySelector(`[data-tab-thumbnail-kind="${kind}"]`)).toBeTruthy();
  }
  // Card order & 1..9 badges match listFocusableWorkspaceTabs 100%
  const renderedCards = Array.from(overview.querySelectorAll<HTMLElement>("[data-tab-thumbnail-kind]"));
  const descriptors = listFocusableWorkspaceTabs();
  expect(renderedCards.map((el) => el.getAttribute("data-tab-thumbnail-kind"))).toEqual(descriptors.map((d) => d.kind));

  // Unsaved dot, gitChanges review count (3 files), honest PR pending state (not approved when no PR)
  expect(overview.querySelector('[data-testid="tab-thumbnail-unsaved"]')).toBeTruthy();
  expect(overview.querySelector('[data-tab-thumbnail-kind="review"]')?.textContent).toContain("3");
  expect(overview.querySelector('[data-pr-review="pending"]')).toBeTruthy();
  expect(overview.querySelector('[data-pr-review="approved"]')).toBeNull();
  expect(overview.querySelector('[data-testid="local-sources-metrics"]')).toBeTruthy();

  // F154: card copy/labels use Codex tabThumbnail.* messages and only real activity rows.
  const reviewCard = overview.querySelector('[data-tab-thumbnail-kind="review"]');
  expect(reviewCard?.textContent).toContain("变更");
  expect(reviewCard?.textContent).toContain("未提交的更改");
  expect(reviewCard?.textContent).toContain("3 个已更改的文件");
  const fileCard = overview.querySelector('[data-tab-thumbnail-kind="file"]');
  expect(fileCard?.querySelector('[data-file-metadata="true"]')?.textContent).toMatch(/·\s*2 行/);
  expect(fileCard?.textContent).toContain("未保存的更改");
  const sourcesCard = overview.querySelector('[data-tab-thumbnail-kind="localSources"]');
  expect(sourcesCard?.textContent).toContain("来源");
  expect(sourcesCard?.textContent).toContain("2 个来源");
  expect(sourcesCard?.querySelector('[data-local-source-activity="read"]')).toBeTruthy();
  expect(sourcesCard?.querySelector('[data-local-source-activity="searched"]')).toBeTruthy();
  expect(sourcesCard?.querySelector('[data-local-source-activity="updated"]')).toBeNull();
  expect(sourcesCard?.querySelector('[data-local-source-activity="webPages"]')).toBeNull();
  // Conversation card has no status and no zero-agent chip when idle.
  expect(overview.querySelector('[data-tab-thumbnail-kind="conversation"] [data-subagents-loaded]')).toBeNull();
  expect(overview.querySelector('[data-tab-thumbnail-kind="conversation"] [data-conversation-status]')).toBeNull();
  const automationCard = overview.querySelector('[data-tab-thumbnail-kind="automation"]');
  expect(automationCard?.textContent).toContain("计划");
  expect(automationCard?.textContent).toContain("运行于");
  expect(automationCard?.textContent).toContain("模型");
  expect(automationCard?.textContent).toContain("推理");

  // F154: 0 changed files renders Codex's "No changes"; waiting/subagent chips use Codex copy and counts.
  act(() => useAppStore.setState({
    gitChanges: undefined,
    pendingApproval: { requestId: "approval-1", conversationId: "conv-wt-1", turnId: "turn-1", messageId: "msg-1", toolName: "run_command", args: {} } as never,
    subagents: [{ id: "sub-1", agentPath: "/root/sub", status: "running" }] as never,
  }));
  expect(overview.querySelector('[data-tab-thumbnail-kind="review"]')?.textContent).toContain("无更改");
  const conversationCard = overview.querySelector('[data-tab-thumbnail-kind="conversation"]');
  expect(conversationCard?.querySelector('[data-conversation-status="needsInput"]')?.textContent).toBe("等待批准");
  expect(conversationCard?.querySelector('[data-subagents-loaded="1"]')?.textContent).toBe("已加载 1 个智能体");
  act(() => useAppStore.setState({ pendingApproval: null, subagents: [] }));

  // Clicking Automation card opens Automations page (not Settings -> Hooks)
  fireEvent.click(overview.querySelector('[data-tab-thumbnail-kind="automation"]')!);
  expect(getAutomationsPageState().open).toBe(true);
  closeAutomations();

  // Simultaneous desktop focus-tab + focus-tab-1 is deduplicated to a single select-numbered-tab dispatch
  const numberedSpy = vi.fn();
  window.addEventListener("select-numbered-tab", numberedSpy);
  try {
    act(() => {
      window.dispatchEvent(new CustomEvent("focus-tab", { detail: { index: 1 } }));
      window.dispatchEvent(new Event("focus-tab-1"));
    });
    expect(numberedSpy).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener("select-numbered-tab", numberedSpy);
  }
  closeWorkspaceTabsOverview();
});

it("W10APP-01: attaches desktop appTools renderer relay, validates args, guards unknown tools and re-entrancy", async () => {
  const { closeArtifactEditor, getArtifactEditorRoute } = await import("./lib/artifact-editor-navigation");
  const { dispatchAppToolRelayRequest } = await import("./desktop/app-tools-relay");
  closeArtifactEditor();

  const requestSwitch = vi.fn();
  const originalSwitch = useAppStore.getState().requestConversationSwitch;
  useAppStore.setState({
    conversationId: "conv-a",
    conversations: [
      { id: "conv-a", title: "Thread A", workspaceRoot: "/repo", updatedAt: 100 } as never,
      { id: "conv-b", title: "Thread B", workspaceRoot: "/repo", pinned: true, updatedAt: 200 } as never,
    ],
    workingDirectory: "/repo",
    requestConversationSwitch: requestSwitch,
  });

  let onRequestCb: ((req: { requestId: string; tool: string; args: Record<string, unknown> }) => void) | null = null;
  const responses: Array<{ requestId: string; ok: boolean; result?: unknown; error?: { code?: string; message: string } }> = [];
  const prevRuntime = window.__MINICODE_RUNTIME__;
  window.__MINICODE_RUNTIME__ = {
    ...(prevRuntime ?? {}),
    desktop: {
      ...(prevRuntime?.desktop ?? {}),
      appTools: {
        getStatus: vi.fn(async () => ({ running: true, toolCount: 16, relaySupported: true, pendingRelays: 0 })),
        onRequest: (cb: typeof onRequestCb) => { onRequestCb = cb; return () => { onRequestCb = null; }; },
        respond: vi.fn(async (payload: typeof responses[number]) => { responses.push(payload); return true; }),
      },
    } as never,
  };

  try {
    render(<App />);
    expect(onRequestCb).toBeTruthy();

    await act(async () => {
      onRequestCb!({ requestId: "req-1", tool: "list_threads", args: {} });
      onRequestCb!({ requestId: "req-2", tool: "switch_thread", args: { threadId: "conv-b" } });
      onRequestCb!({ requestId: "req-3", tool: "open_artifact_editor", args: { artifactType: "spreadsheet", title: "Budget" } });
      onRequestCb!({ requestId: "req-4", tool: "switch_thread", args: {} });
      onRequestCb!({ requestId: "req-5", tool: "nonexistent_tool", args: {} });
      await new Promise((r) => setTimeout(r, 10));
    });

    const byId = new Map(responses.map((r) => [r.requestId, r]));
    expect(byId.get("req-1")?.ok).toBe(true);
    expect((byId.get("req-1")?.result as { count: number }).count).toBe(2);
    expect(byId.get("req-2")?.ok).toBe(true);
    expect(requestSwitch).toHaveBeenCalledWith("conv-b");
    expect(byId.get("req-3")?.ok).toBe(true);
    expect(getArtifactEditorRoute()).toMatchObject({ open: true, artifactType: "spreadsheet", title: "Budget" });
    expect(byId.get("req-4")).toMatchObject({ ok: false, error: { code: "ERR_INVALID_ARGS" } });
    expect(byId.get("req-5")).toMatchObject({ ok: false, error: { code: "ERR_UNSUPPORTED_TOOL" } });

    // Re-entrancy guard rejects duplicate in-flight requestId
    let releaseFirst!: () => void;
    const firstBarrier = new Promise<boolean>((resolve) => { releaseFirst = () => resolve(true); });
    const reentrantResponses: Array<{ requestId: string; ok: boolean; error?: { code?: string } }> = [];
    const p1 = dispatchAppToolRelayRequest(
      { requestId: "dup-1", tool: "get_workspace_state", args: {} },
      () => firstBarrier,
    );
    await dispatchAppToolRelayRequest(
      { requestId: "dup-1", tool: "get_workspace_state", args: {} },
      (payload) => { reentrantResponses.push(payload); return true; },
    );
    releaseFirst();
    await p1;
    expect(reentrantResponses[0]).toMatchObject({ requestId: "dup-1", ok: false, error: { code: "ERR_REENTRANT_RELAY" } });
  } finally {
    closeArtifactEditor();
    useAppStore.setState({ requestConversationSwitch: originalSwitch });
    window.__MINICODE_RUNTIME__ = prevRuntime;
  }
});

it("keeps a projectless local home mounted when roots arrive or account onboarding is requested", () => {
  const previous = useAppStore.getState();
  const routes = useStandaloneRouteStore.getState();
  useAppStore.setState({ recentWorkspacesStatus: "idle", recentWorkspaces: [], conversations: [],
    workingDirectory: "", settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false,
    projectEditTarget: null, modelsOpen: false });
  const view = render(<App />);
  try {
    const composer = screen.getByRole("textbox", { name: "side-chat draft" });
    fireEvent.change(composer, { target: { value: "keep this draft" } });
    act(() => useAppStore.setState({ recentWorkspacesStatus: "loaded" }));
    expect(useStandaloneRouteStore.getState().activeRoute).toBeNull();
    for (const step of ["welcome", "first-run"] as const) {
      act(() => routes.openOnboarding(step));
      expect(useStandaloneRouteStore.getState().activeRoute).toBeNull();
      expect(screen.getByDisplayValue("keep this draft")).toBe(composer);
    }
    act(() => routes.openOnboarding("select-workspace"));
    expect(useStandaloneRouteStore.getState().activeRoute).toEqual({ kind: "onboarding", step: "select-workspace" });
    expect(screen.queryByRole("textbox", { name: "side-chat draft" })).toBeNull();
  } finally {
    view.unmount();
    routes.setActiveRoute(routes.activeRoute);
    useAppStore.setState(previous);
  }
});

it.each(["/select-workspace", "/#/select-workspace", "/select-workspace?next=https%3A%2F%2Fexample.invalid"])(
  "keeps the local workbench and draft when the URL alone requests %s", path => {
    const previous = useAppStore.getState();
    const routes = useStandaloneRouteStore.getState();
    useAppStore.setState({ recentWorkspacesStatus: "loaded", recentWorkspaces: [{ name: "Selected", path: "/project" }],
      workingDirectory: "/project", settingsOpen: false, projectsOpen: false, skillsMarketplaceOpen: false, modelsOpen: false });
    const view = render(<App />);
    try {
      const composer = screen.getByRole("textbox", { name: "side-chat draft" });
      fireEvent.change(composer, { target: { value: "still editing" } });
      act(() => {
        window.history.replaceState({ retained: true }, "", path);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(useStandaloneRouteStore.getState().activeRoute).toBeNull();
      expect(screen.getByDisplayValue("still editing")).toBe(composer);
      expect(window.location.pathname + window.location.search + window.location.hash).toBe("/");
      expect(window.history.state).toEqual({ retained: true });
    } finally {
      view.unmount();
      window.history.replaceState(null, "", "/");
      routes.setActiveRoute(routes.activeRoute);
      useAppStore.setState(previous);
    }
  },
);
