/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { FooterRow, loadComposerAddMenu, loadModelPickerMenu } from "./FooterRow";
import { clearBackgroundHandoffTask, setBackgroundHandoffTask } from "../lib/thread-handoff-state";

beforeAll(async () => {
  await Promise.all([loadModelPickerMenu(), loadComposerAddMenu()]);
});
import { ComposerTextarea } from "./ComposerTextarea";
import { uploadComposerFiles } from "./uploads";
import { showChoice, showConfirm } from "../overlays/DialogService";
import { handleSessionEvent } from "../chat/session-events";
import { handleRuntimeEvent } from "../chat/runtime-events";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { LanguageProvider } from "../i18n";
import { CodeSourceThemeContext } from "../shell/code-source-theme";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { pushToast } from "../overlays/ToastContainer";
import { getDraftExtendedOptions, setDraftExtendedOptions } from "../stores/conversation-drafts";
import type { ModelServiceTier } from "../protocol/capabilities";
import {
  applyServiceTierSetting,
  getServiceTier,
  normalizeServiceTier,
  resetServiceTierStateForTests,
  setProjectedServiceTier,
  resolveModelServiceTiers,
  selectedServiceTier,
  serviceTierOptions,
} from "./service-tier-state";

const reasoningPreference = vi.hoisted(() => ({ enabled: ["low", "medium", "high", "xhigh", "max", "ultra"] as string[] | null }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({
  preferences: reasoningPreference.enabled === null ? null : { enabledReasoningEfforts: reasoningPreference.enabled, showFullAccess: true, showContextWindowUsage: false }, error: "", update: vi.fn(),
}) }));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

const wsFixture = vi.hoisted(() => ({ sessionId: undefined as string | undefined }));

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ send: vi.fn(), ...(wsFixture.sessionId ? { sessionId: wsFixture.sessionId } : {}) }),
}));

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
  commandResultSucceeded: (result: { level?: string }) => !["error", "failed"].includes(result.level ?? ""),
  sendClientCommandAwaitResult: vi.fn(async (_command, expectedCommand) => ({
    type: "command.result",
    command: expectedCommand,
    level: "success",
    message: "",
    data: {},
  })),
}));

vi.mock("./uploads", () => ({
  uploadComposerFiles: vi.fn(),
}));

vi.mock("../overlays/DialogService", () => ({
  showConfirm: vi.fn(),
  showChoice: vi.fn(),
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: vi.fn(),
}));

function reasoningControl() {
  return screen.getByRole("menuitem", { name: "推理强度" });
}

function reasoningThumb() {
  return document.querySelector<HTMLElement>(".composer-effort-thumb-input")!;
}

function prepareSliderPointer() {
  const thumb = reasoningThumb();
  const root = thumb.closest<HTMLElement>(".composer-effort-root")!;
  for (const element of [root, thumb]) {
    const captured = new Set<number>();
    Object.defineProperties(element, {
      setPointerCapture: { configurable: true, value: vi.fn((id: number) => captured.add(id)) },
      hasPointerCapture: { configurable: true, value: vi.fn((id: number) => captured.has(id)) },
      releasePointerCapture: { configurable: true, value: vi.fn((id: number) => captured.delete(id)) },
    });
  }
  return { root, thumb, bounds: root.getBoundingClientRect() };
}

function chooseEffortIndex(index: number) {
  const { root, thumb, bounds } = prepareSliderPointer();
  const clientX = bounds.left + bounds.width * index / Number(thumb.getAttribute("aria-valuemax"));
  fireEvent.pointerDown(root, { pointerId: 1, button: 0, buttons: 1, clientX, clientY: bounds.top + bounds.height / 2 });
  fireEvent.pointerUp(root, { pointerId: 1, button: 0, buttons: 0, clientX });
}

function provideServiceTierCatalog(tiers: ModelServiceTier[]) {
  useAppStore.setState({ activeConversationDraftId: null, composerDraftsReady: true, currentModel: "gpt-5",
    availableModels: ["gpt-5"], availableModelOptions: [{ model: "gpt-5", reasoningEffortLevels: [], defaultReasoningEffort: "off", serviceTiers: tiers }],
    runtimeCapabilities: { provider_capabilities: { model: "gpt-5", reasoning_effort: false, reasoning_effort_levels: [] } } });
}

const antigravity = {
  id: "agy-google", provider: "antigravity", name: "Antigravity", binary_path: "agy",
  enabled: true, can_run: true, state: "ready", runtime: { available: true },
  auth: { status: "signed_in", label: "Google" },
  models: [
    { id: "n1", name: "Gemini Neon (High)" }, { id: "n2", name: "Gemini Neon (XHigh)" },
    { id: "n3", name: "Gemini Neon (Medium)" }, { id: "n4", name: "Gemini Neon (Low)" },
    { id: "c1", name: "Gemini Carbon (Medium)" }, { id: "c2", name: "Gemini Carbon (High)" },
    { id: "c3", name: "Gemini Carbon (Low)" },
    { id: "h1", name: "Gemini Helium (High)" }, { id: "h2", name: "Gemini Helium (XHigh)" },
  ],
};

describe("FooterRow permission picker", () => {
  it.each(["conversation.switched", "session.restored", "session.synced", "conversation.list", "task.update", "runtime.capabilities"])(
    "restores a cached task's model, provider and effort through %s without a model-update event", (source) => {
      const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as Parameters<typeof handleSessionEvent>[1];
      const task = (id: string) => ({ id, title: id, updated_at: "2026-10-08T00:00:00Z", workspace_root: `C:/${id}`, transcript: [] });
      const low = task("task-low"), high = task("task-high");
      const selection = (effort: "low" | "high") => ({
        provider: effort === "low" ? "custom" : "openai", model: effort === "low" ? "gpt-6.1-sol" : "gpt-6-luna",
        provider_id: `${effort}-provider`, base_url: `https://${effort}.invalid/v1`, wire_api: "responses",
        configured_reasoning_effort: effort, effective_reasoning_effort: effort,
        reasoning_effort_supported: true, reasoning_effort_levels: ["low", "high"],
      });
      const snapshot = (effort: "low" | "high") => ({
        active_conversation_id: `task-${effort}`, workspace_root: `C:/task-${effort}`,
        selected_model: selection(effort).model, capabilities: { provider_capabilities: selection(effort) },
      });
      const receive = (raw: unknown) => {
        const frame = normalizeInboundServerEvent(raw);
        expect(frame).toBe(raw);
        expect(frame).not.toBeNull();
        act(() => { if (!handleSessionEvent(frame!, buffers)) expect(handleRuntimeEvent(frame!)).toBe(true); });
      };
      useAppStore.setState({
        pendingConversationSwitchId: null, pendingConversationCreateId: null, conversationInventoryInstanceId: null,
        conversationInventoryRevision: 0, conversations: [], conversationMessages: {}, conversationStreaming: {},
        availableModels: ["gpt-6.1-sol", "gpt-6-luna"], modelsSource: "live", messages: [], isStreaming: false,
      });
      render(<FooterRow sendState="idle" onSend={() => {}} />);
      receive({ type: "conversation.switched", conversation_id: low.id, conversation: low, session: snapshot("low") });
      expect(screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，轻度" })).toBeTruthy();
      receive({ type: "conversation.switched", conversation_id: high.id, conversation: high, session: snapshot("high") });
      expect(screen.getByRole("button", { name: "模型与推理强度：6 Luna，高" })).toBeTruthy();
      if (source !== "conversation.switched") receive({ type: "conversation.switched", conversation_id: low.id, conversation: low });
      if (source === "conversation.switched") receive({ type: source, conversation_id: low.id, conversation: low, session: snapshot("low") });
      else if (source === "runtime.capabilities") receive({ type: source, conversation_id: low.id, workspace_root: low.workspace_root, capabilities: snapshot("low").capabilities });
      else if (source === "task.update") receive({ type: source, conversation_id: low.id, partial: true,
        session: { active_conversation_id: low.id, workspace_root: low.workspace_root, selected_model: selection("low").model, provider_capabilities: selection("low") } });
      else if (source === "conversation.list") receive({ type: source, inventory_instance_id: "footer-epoch", inventory_revision: 1,
        conversations: [low, high], active_conversation_id: low.id, active_conversation: low, session: snapshot("low") });
      else receive({ type: source, active_conversation_id: low.id, active_conversation: low, conversation: low, session: snapshot("low") });
      expect(useAppStore.getState()).toMatchObject({ currentModel: "gpt-6.1-sol", currentProvider: "custom", currentProviderId: "low-provider",
        currentProviderBaseUrl: "https://low.invalid/v1", currentWireApi: "responses", effortLevel: "low" });
      expect(screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，轻度" })).toBeTruthy();
      receive({ type: "task.update", conversation_id: high.id, session: snapshot("high") });
      receive({ type: "runtime.capabilities", conversation_id: low.id, workspace_root: "C:/other", capabilities: snapshot("high").capabilities });
      expect(screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，轻度" })).toBeTruthy();
    },
  );
  it("retains PR query errors without adding account connection controls to the composer", () => {
    useAppStore.setState({ workingDirectory: "C:/project", prStatusIssue: { message: "gh auth login", code: "auth_required" },
      prMonitor: { prNumber: 7, prUrl: "https://example.invalid/pr/7", ciStatus: "passed", autoFix: false, autoMerge: false, lastCheckedAt: 1 } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(screen.getByText("PR #7")).toBeTruthy();
    expect(screen.queryByText(/GitHub 尚未连接/)).toBeNull();
    expect(screen.queryByRole("button", { name: "连接 GitHub" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(useAppStore.getState().prStatusIssue).toEqual({ message: "gh auth login", code: "auth_required" });
    expect((screen.getByRole("button", { name: "自动合并" }) as HTMLButtonElement).disabled).toBe(true);
    expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "git.pr_status" }));
  });
  it("retains missing GitHub runtime details in PR state without adding a composer notice", () => {
    const issue = { message: "未找到 GitHub CLI，安装 gh 后重试。", code: "gh_unavailable" };
    useAppStore.setState({ prStatusIssue: issue });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(screen.queryByText("GitHub 连接组件未就绪。")).toBeNull();
    expect(screen.queryByText(/安装 gh/)).toBeNull();
    expect(screen.queryByRole("button", { name: "查看连接设置" })).toBeNull();
    expect(useAppStore.getState().prStatusIssue).toEqual(issue);
  });
  it("scopes remote auto-merge to the PR and branch shown when the user enabled it", async () => {
    useAppStore.setState({ workingDirectory: "C:/project", workspaceGit: { branch: "feature-a", isWorktree: false },
      prMonitor: { prNumber: 7, prUrl: "https://github.com/org/repo/pull/7", ciStatus: "passed", autoFix: false, autoMerge: false, lastCheckedAt: 1 } });
    vi.mocked(showConfirm).mockImplementationOnce(async () => {
      useAppStore.setState({ workspaceGit: { branch: "feature-b", isWorktree: false } });
      return true;
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "自动合并" }));
    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({ type: "git.pr_automation.set", conversation_id: "conv-footer", workspace_root: "C:/project", auto_merge: true, expected_pr_number: 7, expected_branch: "feature-a" }));
  });
  it("keeps local auto-fix settings independent from remote auto-merge identity fields", async () => {
    useAppStore.setState({ workingDirectory: "C:/project", prMonitor: { prNumber: 7, prUrl: "https://github.com/org/repo/pull/7", ciStatus: "passed", autoFix: false, autoMerge: false, lastCheckedAt: 1 } });
    vi.mocked(showConfirm).mockResolvedValueOnce(true);
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "自动修复" }));
    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({ type: "git.pr_automation.set", conversation_id: "conv-footer", workspace_root: "C:/project", auto_fix: true }));
  });
  beforeEach(() => {
    resetServiceTierStateForTests();
    vi.stubGlobal("PointerEvent", class extends MouseEvent {
      pointerId: number;
      pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 0;
        this.pointerType = init.pointerType ?? "mouse";
      }
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("composer-effort-root") ? 230 : this.classList.contains("composer-model-select") ? 128 : 254;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("composer-model-view-panel") ? this.querySelector(".composer-model-options") ? 220 : 96 : 28;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("composer-model-select")) return new DOMRect(850, 700, 128, 28);
      if (this.classList.contains("composer-effort-root")) return new DOMRect(736, 658, 230, 28);
      return new DOMRect(0, 0, 254, 96);
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    reasoningPreference.enabled = ["low", "medium", "high", "xhigh", "max", "ultra"];
    useAppStore.setState({
      permissionMode: "auto",
      agentMode: "build",
      currentModel: "gpt-5",
      defaultModelSelection: null,
      modelSelectionMode: null,
      availableModelOptions: [],
      availableModelLabels: {},
      modelsSource: "live",
      reducedMotion: true,
      currentProvider: "openai",
      currentProviderId: "openai_official",
      currentProviderBaseUrl: "https://api.openai.com/v1",
      currentWireApi: "responses",
      conversationId: "conv-footer",
      isConnected: true,
      pendingConversationSwitchId: null,
      pendingConversationCreateId: null,
      conversationHydration: {},
      appMode: "cowork",
      availableModels: ["gpt-5"],
      effortLevel: "high",
      prMonitor: null,
      prStatusIssue: null,
      settingsOpen: false, modelsOpen: false,
      settingsTab: "general",
      workspaceGit: null,
      contextUsage: null,
      budgetBuckets: [],
      totalBudgetPercent: 0,
      lastUsage: null,
      isStreaming: false,
      runtimeSession: null,
      runtimeCapabilities: { permission: { available_modes: ["confirm", "auto", "plan", "bypass"] } },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("opens the add menu before choosing files and uploads selected files", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ plugins: [] }), {status:200})));
    render(<FooterRow sendState="idle" onSend={() => {}} />);

    const attach = screen.getByRole("button", { name: "添加文件等内容" });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(input, "click").mockImplementation(() => {});

    fireEvent.click(attach);
    expect(clickSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
    expect(clickSpy).toHaveBeenCalledTimes(1);

    const files = [
      new File(["hello"], "note.txt", { type: "text/plain" }),
      new File(["{}"], "data.json", { type: "application/json" }),
    ];
    fireEvent.change(input, { target: { files } });

    expect(uploadComposerFiles).toHaveBeenCalledWith(files);
  });

  it.each(["chat", "workspace", "switch", "create", "away-and-back"])("retires the file picker when its %s scope changes before selection", (change) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ plugins: [] }), { status: 200 })));
    useAppStore.setState({ workingDirectory: "C:/picker-original", draft: "Keep this draft", attachments: [] });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    vi.spyOn(input, "click").mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
    act(() => {
      if (change === "workspace") useAppStore.setState({ workingDirectory: "C:/picker-new" });
      else if (change === "switch") useAppStore.setState({ pendingConversationSwitchId: "new-chat" });
      else if (change === "create") useAppStore.setState({ pendingConversationCreateId: "new-request" });
      else {
        useAppStore.setState({ conversationId: "new-chat" });
        if (change === "away-and-back") useAppStore.setState({ conversationId: "conv-footer" });
      }
    });
    fireEvent.change(input, { target: { files: [new File(["original"], "old-selection.txt")] } });
    expect(uploadComposerFiles).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ draft: "Keep this draft", attachments: [] });
    if (change === "away-and-back") {
      fireEvent.click(screen.getByRole("button", { name: "添加文件等内容" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "文件和文件夹" }));
      const next = [new File(["new"], "new-selection.txt")];
      fireEvent.change(input, { target: { files: next } });
      expect(uploadComposerFiles).toHaveBeenCalledExactlyOnceWith(next);
    }
  });

  it("exposes one responsive layout region per existing control group", () => {
    const { container } = render(<FooterRow sendState="idle" onSend={() => {}} />);

    expect(container.querySelectorAll(".composer-footer-primary")).toHaveLength(1);
    expect(container.querySelectorAll(".composer-model-picker")).toHaveLength(1);
    expect(container.querySelectorAll(".composer-send-btn")).toHaveLength(1);
    expect(container.querySelector(".composer-footer")?.getAttribute("data-compact")).toBe("false");
  });

  it("offers model configuration when no model has been configured", () => {
    useAppStore.setState({ currentModel: "", availableModels: [], settingsOpen: false });
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "选择模型" }));
    expect(screen.getByText("尚未配置模型")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "配置模型…" }));
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, modelsOpen: true });
    expect(useAppStore.getState().pageNavigation.activeRoot).toBe("models");
  });

  it("shows the Codex handoff disabled reason while a handoff is running", () => {
    setBackgroundHandoffTask({
      conversationId: "conv-footer",
      taskName: "Task A",
      target: "worktree",
      status: "running",
      steps: [],
      updatedAt: 1,
    });
    try {
      render(<FooterRow sendState="disabled" onSend={() => {}} />);
      const send = screen.getByRole("button", { name: "发送" });
      expect(send.getAttribute("title")).toBe("聊天交接期间消息发送功能被禁用");
      expect(send.getAttribute("aria-disabled")).toBe("true");
    } finally {
      clearBackgroundHandoffTask("conv-footer");
    }
  });

  it("keeps stop and queue as separate accessible controls", () => {
    const onStop = vi.fn();
    const onSend = vi.fn();
    render(<FooterRow sendState="queue" onSend={onSend} onStop={onStop} compact />);

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    fireEvent.click(screen.getByRole("button", { name: "排队" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("shows the actual context glyph in compact code mode", () => {
    useAppStore.setState({ contextUsage: { used: 1_000, limit: 10_000 } });

    render(<FooterRow sendState="idle" onSend={() => {}} compact />);

    expect(screen.getByRole("img", { name: "上下文占用：10%" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看会话用量详情" })).toBeNull();
  });

  it("does not use a task budget as context usage or expose a manual inspect button", () => {
    useAppStore.setState({ totalBudgetPercent: 0 });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(screen.queryByRole("meter")).toBeNull();
    act(() => useAppStore.getState().setBudget([], 0.75));
    expect(screen.queryByRole("img", { name: /^上下文占用：/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "查看会话用量详情" })).toBeNull();
    act(() => useAppStore.setState({ contextUsage: { used: 0, limit: 128_000 } }));
    expect(screen.getByRole("img", { name: "上下文占用：0%" })).toBeTruthy();
    expect(sendClientCommand).toHaveBeenCalledWith({ type: "session.usage.inspect", conversation_id: "conv-footer", source: "usage_ring_auto", silent: true });
  });

  it("refreshes context usage automatically when the app mode changes", async () => {
    render(<FooterRow sendState="idle" onSend={() => {}} />);

    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({
      type: "session.usage.inspect",
      conversation_id: "conv-footer",
      source: "usage_ring_auto",
      silent: true,
    }));

    vi.mocked(sendClientCommand).mockClear();
    useAppStore.getState().setAppMode("code");

    await waitFor(() => expect(sendClientCommand).toHaveBeenCalledWith({
      type: "session.usage.inspect",
      conversation_id: "conv-footer",
      source: "usage_ring_auto",
      silent: true,
    }));
  });

  it("inspects a restored owner once its full context is hydrated, without borrowing a previous limit or refreshing again on sync", () => {
    const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as Parameters<typeof handleSessionEvent>[1];
    const conversation = { id: "usage-restored", title: "Restored usage", revision: 1, transcript: [{ id: "restored-user", role: "user", content: "Restore" }],
      context_snapshot: { context_ledger: { schema_version: 1, estimated_tokens: 21133, actual_tokens: 19791, compaction_count: 0,
        entries: [{ category: "history", label: "History", estimated_tokens: 21133, item_count: 2, source_count: 1 }] } } };
    const usageRequests = () => vi.mocked(sendClientCommand).mock.calls.filter(([command]) => command.type === "session.usage.inspect");
    useAppStore.setState({ conversationId: "previous-owner", isConnected: false, conversationMessages: {}, conversationStreaming: {},
      conversations: [{ id: "previous-owner", title: "Previous", updatedAt: "2026-10-09" }],
      contextUsage: { used: 3000, limit: 40000 }, messages: [], conversationHistoryPages: {} });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(usageRequests()).toHaveLength(0);
    act(() => {
      useAppStore.setState({ isConnected: true });
      handleSessionEvent({ type: "conversation.switched", conversation_id: conversation.id, conversation, is_hydrating: true, context_pending: true } as never, buffers);
    });
    expect(usageRequests()).toHaveLength(0);
    expect(useAppStore.getState().contextUsage).toMatchObject({ used: 19791, limit: 0 });
    expect(screen.queryByRole("img", { name: /^上下文占用：/ })).toBeNull();
    act(() => { handleSessionEvent({ type: "conversation.switched", conversation_id: conversation.id, conversation, is_hydrating: false } as never, buffers); });
    expect(usageRequests()).toHaveLength(1);
    expect(usageRequests()[0][0]).toEqual({ type: "session.usage.inspect", conversation_id: conversation.id, source: "usage_ring_auto", silent: true });
    act(() => { handleRuntimeEvent({ type: "context_usage", conversation_id: conversation.id, used: 19791, limit: 720000,
      ledger: conversation.context_snapshot.context_ledger } as never); });
    expect(screen.getByRole("img", { name: "上下文占用：3%" })).toBeTruthy();
    expect(useAppStore.getState().contextUsage).toMatchObject({ used: 19791, limit: 720000 });
    act(() => { handleSessionEvent({ type: "session.synced", active_conversation_id: conversation.id, active_conversation: conversation,
      session: { active_conversation_id: conversation.id }, synced: true } as never, buffers); });
    expect(usageRequests()).toHaveLength(1);
  });

  it("shows the three native approval choices with separate review policies", () => {
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent.click(screen.getByTitle("更改权限"));

    expect(document.querySelector(".mc-dropdown-menu.composer-picker-menu")).toBeTruthy();
    expect(screen.getAllByRole("option").map(option => option.getAttribute("aria-label"))).toEqual(["请求批准", "帮我批准", "完全访问权限"]);
    expect(screen.getByText("完全访问权限")).toBeTruthy();
    expect(screen.queryByText("Ask before file and network actions")).toBeNull();
    expect(screen.queryByText("Auto read, search, and edit workspace files")).toBeNull();
    expect(screen.queryByText("Use files, network, edits, and commands without prompts")).toBeNull();
    expect(screen.queryByText("规划")).toBeNull();
    expect(screen.getByRole("option", { name: "完全访问权限" }).querySelector("svg[data-source-icon^='shield-exclamationmark']")).toBeTruthy();
    expect(screen.getByText("编辑外部文件和使用互联网时始终询问")).toBeTruthy();
    expect(screen.queryByText("Accept")).toBeNull();
    expect(screen.queryByText("Auto-accept file edits, ask for commands")).toBeNull();
  });

  it("changes an existing read-only permission to the explicitly selected approval policy without changing agent Plan", async () => {
    useAppStore.setState({ permissionMode: "plan", agentMode: "build" });
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent.click(screen.getByTitle("更改权限"));
    fireEvent.click(screen.getByRole("option", { name: "请求批准" }));

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "conversation.permission_mode.set",
      mode: "confirm",
      source: "frontend.ui",
      conversation_id: "conv-footer",
    }, "conversation.permission_mode.set"));
    expect(useAppStore.getState().agentMode).toBe("build");
  });

  it("asks for confirmation before switching to bypass", async () => {
    let accept!: (value: Awaited<ReturnType<typeof sendClientCommandAwaitResult>>) => void;
    vi.mocked(sendClientCommandAwaitResult).mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
    const confirmSpy = vi.mocked(showConfirm);
    confirmSpy.mockClear();
    confirmSpy.mockResolvedValue(true);
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent.click(screen.getByTitle("更改权限"));
    fireEvent.click(screen.getByText("完全访问权限"));

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "conversation.permission_mode.set",
      mode: "bypass",
      source: "frontend.ui",
      conversation_id: "conv-footer",
    }, "conversation.permission_mode.set"));
    expect(useAppStore.getState().permissionMode).toBe("auto");
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({ danger: true }));
    await act(async () => accept({ type: "command.result", command: "conversation.permission_mode.set", level: "info", message: "",
      data: { conversation_id: "conv-footer", mode: "bypass" } }));
    expect(useAppStore.getState().permissionMode).toBe("bypass");
    expect(screen.getByTitle("更改权限")).toBeTruthy();
  });

  it("keeps the current mode when the bypass confirmation is cancelled", async () => {
    const confirmSpy = vi.mocked(showConfirm);
    confirmSpy.mockClear();
    confirmSpy.mockResolvedValue(false);
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent.click(screen.getByTitle("更改权限"));
    fireEvent.click(screen.getByText("完全访问权限"));

    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalled();
    });
    expect(useAppStore.getState().permissionMode).toBe("auto");
  });

  it("opens the permission menu from the global shortcut event", () => {
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent(document, new CustomEvent("open-permission-menu"));

    expect(screen.getByRole("option", { name: "请求批准" })).toBeTruthy();
    expect(screen.getByText("完全访问权限")).toBeTruthy();
  });

  it("does not render the legacy agent mode picker", () => {
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    expect(screen.queryByTitle("Implement and verify changes")).toBeNull();
    expect(screen.queryByText("Review")).toBeNull();
  });

  it("opens the model menu from the global shortcut event", () => {
    useAppStore.setState({
      currentModel: "deepseek-v4-flash",
      currentProvider: "custom",
      currentProviderId: "deepseek",
      currentProviderBaseUrl: "https://api.deepseek.com/v1",
      availableModels: ["deepseek-v4-flash", "gpt-5"],
      modelsSource: "live",
    });
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent(document, new CustomEvent("open-model-menu"));

    expect(screen.getByRole("menuitemradio", { name: "5" })).toBeTruthy();
    expect(screen.queryByText("配置模型…")).toBeNull();
  });

  it("does not show stale fallback models for unknown custom gateways in the model menu", () => {
    useAppStore.setState({
      currentModel: "mimo-v2.5-pro",
      currentProvider: "custom",
      currentProviderId: "custom_openai",
      currentProviderBaseUrl: "https://api.bbe.to/v1",
      currentWireApi: "chat",
      availableModels: ["gpt-5.5", "gpt-5.4", "mimo-v2.5-pro"],
      modelsSource: "",
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent(document, new CustomEvent("open-model-menu"));

    expect(screen.getByRole("menuitemradio", { name: "mimo-v2.5-pro", exact: true })).toBeTruthy();
    expect(screen.getByRole("group", { name: "选择模型" }).querySelectorAll('[role="menuitemradio"]')).toHaveLength(1);
    expect(screen.queryByText("gpt-5.5")).toBeNull();
    expect(screen.queryByText("gpt-5.4")).toBeNull();
    expect(screen.queryByText("配置模型…")).toBeNull();
  });

  it("waits for the model result through the shared websocket outbox", async () => {
    useAppStore.setState({
      currentModel: "deepseek-v4-flash",
      currentProvider: "custom",
      currentProviderId: "deepseek",
      currentProviderBaseUrl: "https://api.deepseek.com/v1",
      availableModels: ["deepseek-v4-flash", "gpt-5"],
      modelsSource: "live",
    });
    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent(document, new CustomEvent("open-model-menu"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "5" }));

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "llm.model.set",
      conversation_id: "conv-footer",
      model: "gpt-5",
      selection_mode: "model",
    }, "model.set"));
  });

  it.each(["model", "default"] as const)("reselects the current %s option without rewriting configuration or the composer draft", async (mode) => {
    const attachments = [{ id: "retained-image", name: "retained.png", type: "image/png", size: 123, status: "ready" as const }];
    useAppStore.setState({
      workingDirectory: "C:/model-selection", modelSelectionMode: mode,
      defaultModelSelection: { provider: "openai", model: "gpt-5", reasoningEffort: "high", conversationId: "conv-footer", workingDirectory: "C:/model-selection" },
      availableModels: ["gpt-5"], availableModelLabels: {}, modelsSource: "live",
      availableModelOptions: [{ model: "gpt-5", reasoningEffortLevels: ["low", "high"], defaultReasoningEffort: "high" }],
      runtimeCapabilities: { provider_capabilities: { model: "gpt-5", reasoning_effort_supported: true, reasoning_effort_levels: ["low", "high"] } },
      draft: "菜单键盘保留内容", attachments,
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理强度：5，高" }));
    const menu = screen.getByRole("menu", { name: "模型与推理强度" });
    await waitFor(() => expect(document.activeElement).toBe(reasoningControl()));
    fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
    const selected = screen.getByRole("menuitemradio", { name: mode === "default" ? "默认" : "5", exact: true });
    await waitFor(() => expect(document.activeElement).toBe(selected));
    fireEvent.click(selected);
    await waitFor(() => expect(document.activeElement).toBe(reasoningControl()));
    expect(screen.getByRole("menu", { name: "模型与推理强度" })).toBe(menu);
    expect(selected.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ currentModel: "gpt-5", modelSelectionMode: mode, effortLevel: "high", draft: "菜单键盘保留内容" });
    expect(useAppStore.getState().attachments).toBe(attachments);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(showChoice).not.toHaveBeenCalled();
    expect(showConfirm).not.toHaveBeenCalled();
  });

  it("persists an explicit selection when its model matches the current Default model", async () => {
    const attachments = [{ id: "retained-file", name: "notes.txt", type: "text/plain", size: 23, status: "ready" as const }];
    useAppStore.setState({
      workingDirectory: "C:/model-selection", modelSelectionMode: "default",
      defaultModelSelection: { provider: "openai", model: "gpt-5", reasoningEffort: "high", conversationId: "conv-footer", workingDirectory: "C:/model-selection" },
      availableModels: ["gpt-5"], availableModelLabels: {}, modelsSource: "live",
      availableModelOptions: [{ model: "gpt-5", reasoningEffortLevels: ["low", "high"], defaultReasoningEffort: "high" }],
      runtimeCapabilities: { provider_capabilities: { model: "gpt-5", reasoning_effort_supported: true, reasoning_effort_levels: ["low", "high"] } },
      draft: "Keep the model-mode draft", attachments,
    });
    const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as Parameters<typeof handleSessionEvent>[1];
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(async () => {
      handleSessionEvent({ type: "llm.model.updated", conversation_id: "conv-footer", current_model: "gpt-5", effective_reasoning_effort: "high", model_selection_mode: "model" }, buffers);
      return { type: "command.result", command: "model.set", level: "success", message: "", data: {} };
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理强度：5，高" }));
    const menu = screen.getByRole("menu", { name: "模型与推理强度" });
    await waitFor(() => expect(document.activeElement).toBe(reasoningControl()));
    fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "默认", exact: true })));
    const selected = screen.getByRole("menuitemradio", { name: "5", exact: true });
    fireEvent.click(selected);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith({
      type: "llm.model.set", model: "gpt-5", selection_mode: "model", conversation_id: "conv-footer",
    }, "model.set"));
    expect(useAppStore.getState()).toMatchObject({ currentModel: "gpt-5", modelSelectionMode: "model", draft: "Keep the model-mode draft" });
    expect(useAppStore.getState().attachments).toBe(attachments);
    await waitFor(() => expect(document.activeElement).toBe(reasoningControl()));
    expect(screen.getByRole("menu", { name: "模型与推理强度" })).toBe(menu);
    expect(selected.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
  });

  it("routes empty-model configuration from ordinary settings to models and accounts", async () => {
    useAppStore.setState({
      currentModel: "",
      availableModels: [],
      settingsOpen: true,
      settingsTab: "general",
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    fireEvent(document, new CustomEvent("open-model-menu"));
    fireEvent.click(screen.getByText("配置模型…"));

    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, modelsOpen: true });
    await waitFor(() => expect(useAppStore.getState().pageNavigation.activeRoot).toBe("models"));
  });

  it("uses the shared compact menu surface for the model picker", () => {
    useAppStore.setState({ availableModels: ["gpt-5", "gpt-5-mini"] });
    render(<FooterRow sendState="idle" onSend={() => {}} />);

    fireEvent.click(screen.getByTitle("gpt-5"));

    expect(document.querySelector(".mc-dropdown-menu.composer-picker-menu")).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "5 Mini" })).toBeTruthy();
  });

  it("keeps runtime sandbox metadata out of the permission control", () => {
    useAppStore.setState({
      runtimeSession: {
        permission_profile: "auto",
        workspace_scope: "computer",
        sandbox_status: { os: "app_layer", network: "approval_required" },
      },
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    expect(screen.getByTitle("更改权限")).toBeTruthy();
    expect(screen.queryByText("Auto · Guarded · Net asks")).toBeNull();
    expect(screen.queryByText("app_layer")).toBeNull();
    expect(screen.queryByText(/Files:|Network:|Sandbox/)).toBeNull();
  });

  it("keeps permission mode and menu state while omitting an undeclared effort", () => {
    useAppStore.setState({
      permissionMode: "plan",
      effortLevel: "max",
      runtimeCapabilities: {
        permission: { available_modes: ["confirm", "auto", "plan", "bypass"] },
        provider_capabilities: {
          reasoning_effort: true,
          reasoning_effort_levels: ["low", "medium", "high", "xhigh"],
        },
      },
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);
    const permission = screen.getByRole("button", { name: "更改权限" });
    const permissionLabel = permission.querySelector(".composer-control-label")!;

    for (const mode of ["plan", "confirm", "auto"] as const) {
      act(() => useAppStore.setState({ permissionMode: mode }));
      expect(screen.getByRole("button", { name: "更改权限" })).toBe(permission);
      expect(permissionLabel.textContent).toBe(mode === "auto" ? "帮我批准" : "请求批准");
      expect(permission.getAttribute("data-warning")).toBeNull();
    }
    expect(permission.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(permission);
    expect(permission.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("listbox", { name: "更改权限" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "请求批准" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("option", { name: "帮我批准" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("option", { name: "完全访问权限" }).getAttribute("aria-selected")).toBe("false");
    fireEvent.click(permission);

    act(() => useAppStore.setState({ permissionMode: "bypass" }));
    expect(screen.getByRole("button", { name: "更改权限" })).toBe(permission);
    expect(permissionLabel.textContent).toBe("完全访问");
    expect(permission.getAttribute("data-warning")).toBe("true");
    fireEvent.click(permission);
    expect(permission.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("option", { name: "请求批准" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("option", { name: "完全访问权限" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(permission);
    act(() => useAppStore.setState({ permissionMode: "plan" }));
    expect(permission.getAttribute("data-warning")).toBeNull();

    // `max` is not among the provider's declared levels. Keep the retained
    // value out of the trigger instead of presenting an unsupported control.
    const trigger = screen.getByTitle("gpt-5");
    expect(trigger.querySelector(".composer-model-trigger-effort")).toBeNull();
    expect(screen.queryByText("Max（不支持）")).toBeNull();
  });

  it("does not show fake thinking controls for unsupported chat models", () => {
    useAppStore.setState({
      currentProvider: "custom",
      currentModel: "deepseek-v4-flash",
      availableModels: ["deepseek-v4-flash"],
      runtimeCapabilities: {
        provider_capabilities: {
          reasoning_effort: false,
          reasoning_effort_levels: [],
        },
      },
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    expect(screen.queryByTitle(/推理强度：/)).toBeNull();
  });

  it.each([{ levels: [] }, { levels: ["off"] }, { levels: ["high"] }])("keeps a model with fixed levels $levels on the model picker", ({ levels }) => {
    useAppStore.setState({ currentProvider: "custom", currentModel: "fixed-model", availableModels: ["fixed-model"],
      effortLevel: levels[0] || "medium", availableModelOptions: [{ model: "fixed-model", reasoningEffortLevels: levels, defaultReasoningEffort: levels[0] || "off" }],
      runtimeCapabilities: { provider_capabilities: { model: "fixed-model", reasoning_effort_supported: true,
        reasoning_effort_levels: ["low", "medium", "high"] } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = screen.getByTitle("fixed-model");
    expect(trigger.querySelector(".composer-model-trigger-effort")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("group", { name: "选择模型" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "推理强度" })).toBeNull();
  });

  it.each(["ultra", "focused"])("selects the sole visible %s level from a hidden current effort without invalid geometry", async (level) => {
    reasoningPreference.enabled = [level];
    useAppStore.setState({ effortLevel: "high", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["high", level],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(document.querySelector<HTMLButtonElement>(".composer-model-select")!);
    expect(reasoningControl()).toBeTruthy();
    expect(reasoningThumb().getAttribute("aria-valuenow")).toBeNull();
    expect(reasoningThumb().getAttribute("aria-valuemax")).toBe("0");
    expect(document.querySelectorAll(".composer-effort-dot")).toHaveLength(1);
    expect(document.querySelector(".composer-effort-root")?.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(useAppStore.getState().effortLevel).toBe("high");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.keyDown(reasoningThumb(), { key: "End" });
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ reasoning_effort: level }), "effort"));
    expect(reasoningThumb().getAttribute("aria-valuenow")).toBe("0");
    expect(document.querySelector(".composer-effort-root")?.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(reasoningPreference.enabled).toEqual([level]);
  });

  it("hides reasoning effort until the runtime confirms model support", () => {
    useAppStore.setState({
      currentProvider: "custom",
      currentModel: "gpt-5.5",
      currentProviderBaseUrl: "https://api.bbe.to/v1",
      currentWireApi: "chat",
      availableModels: ["gpt-5.5"],
      effortLevel: "medium",
      runtimeCapabilities: {
        provider_capabilities: {
          reasoning_effort: false,
          reasoning_effort_levels: [],
        },
      },
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    expect(screen.queryByTitle(/推理强度：/)).toBeNull();
  });

  it("uses only the real reasoning ladder, including provider-defined levels", async () => {
    reasoningPreference.enabled = ["low", "focused", "ultra"];
    useAppStore.setState({ effortLevel: "focused", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "focused", "ultra"],
    } } });
    render(<FooterRow sendState="disabled" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    const thumb = reasoningThumb();
    expect(thumb.getAttribute("aria-valuemax")).toBe("2");
    expect(document.querySelectorAll(".composer-effort-dot")).toHaveLength(3);
    for (const [index, level, label] of [[0, "low", "轻度"], [1, "focused", "focused"], [2, "ultra", "Ultra"]] as const) {
      chooseEffortIndex(index);
      expect(thumb.getAttribute("aria-valuetext")).toBe(label);
      await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ reasoning_effort: level }), "effort"));
    }
    expect(screen.queryByRole("button", { name: "恢复中等推理强度" })).toBeNull();
  });

  it("selects the model-declared xhigh effort from the Composer", async () => {
    useAppStore.setState({
      effortLevel: "medium",
      runtimeCapabilities: {
        provider_capabilities: {
          reasoning_effort: true,
          reasoning_effort_levels: ["low", "medium", "high", "xhigh"],
        },
      },
    });

    render(<FooterRow sendState="idle" onSend={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    chooseEffortIndex(3);
    fireEvent.pointerUp(reasoningThumb());

    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "llm.config.set",
      conversation_id: "conv-footer",
      provider: "openai",
      reasoning_effort: "xhigh",
      source: "frontend.footer",
    }, "effort"));
  });

  it("keeps every declared level selectable and the slider mounted when leaving ultra", () => {
    useAppStore.setState({
      effortLevel: "ultra",
      runtimeCapabilities: {
        provider_capabilities: {
          reasoning_effort: true,
          reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
        },
      },
    });

    render(<FooterRow sendState="idle" onSend={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    const slider = reasoningThumb();
    expect(slider.getAttribute("aria-valuetext")).toBe("Ultra");
    expect(slider.getAttribute("aria-valuemax")).toBe("5");
    chooseEffortIndex(4);
    fireEvent.pointerUp(slider);
    expect(reasoningThumb()).toBe(slider);
    expect(slider.getAttribute("aria-valuetext")).toBe("Max");
    chooseEffortIndex(5);
    fireEvent.pointerUp(slider);
    expect(slider.getAttribute("aria-valuetext")).toBe("Ultra");
  });

  it("keeps the Ultra value while the tooltip names the effort choice", () => {
    useAppStore.setState({ currentModel: "gpt-6.1-sol", effortLevel: "ultra", runtimeCapabilities: { provider_capabilities: {
      model: "gpt-6.1-sol", reasoning_effort_supported: true,
      reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
      reasoning_effort_wire_map: { ultra: "xhigh" }, wire_reasoning_effort: "xhigh",
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const control = screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，Ultra" });
    expect(control.title).toBe("选择推理强度");
    fireEvent.click(control);
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("Ultra");
    expect(reasoningThumb().getAttribute("aria-valuemax")).toBe("5");
  });

  it("keeps hidden saved effort reachable without substituting another slider position", () => {
    const capability = { model: "gpt-6.1-sol", reasoning_effort_supported: true, reasoning_effort_levels: ["low", "focused", "high", "max", "ultra"] };
    reasoningPreference.enabled = ["low", "medium", "high", "xhigh"];
    useAppStore.setState({ currentModel: "gpt-6.1-sol", effortLevel: "max", draft: "Keep the current input", runtimeCapabilities: { provider_capabilities: capability } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，Max" });
    fireEvent.click(trigger);
    expect(reasoningControl()).toBeTruthy();
    expect(reasoningThumb().getAttribute("aria-valuenow")).toBeNull();
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("Max");
    expect(document.querySelectorAll('.composer-effort-dot[data-selected="true"]')).toHaveLength(0);
    expect((document.querySelector('.composer-effort-thumb-rail') as HTMLElement).style.visibility).toBe("hidden");
    expect(trigger.querySelector(".composer-model-trigger-effort")?.textContent).toBe("Max");
    expect(useAppStore.getState()).toMatchObject({ currentModel: "gpt-6.1-sol", effortLevel: "max", draft: "Keep the current input" });
    expect(useAppStore.getState().runtimeCapabilities?.provider_capabilities).toBe(capability);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it.each([
    { levels: ["low", "medium", "focused"], visible: ["focused"], current: "medium" },
    { levels: ["low", "focused"], visible: ["focused"], current: "focused" },
  ])("keeps a single visible provider-defined level safe and explicitly selectable: $current", async ({ levels, visible, current }) => {
    reasoningPreference.enabled = visible;
    useAppStore.setState({ effortLevel: current, runtimeCapabilities: { provider_capabilities: {
      reasoning_effort_supported: true, reasoning_effort_levels: levels,
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(document.querySelector<HTMLButtonElement>(".composer-model-select")!);
    const control = reasoningControl();
    const thumb = reasoningThumb();
    expect(thumb.getAttribute("aria-valuemax")).toBe("0");
    expect(thumb.getAttribute("aria-valuenow")).toBe(current === "focused" ? "0" : null);
    expect(document.querySelector(".composer-effort-root")?.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(useAppStore.getState().effortLevel).toBe(current);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.keyDown(control, { key: "ArrowRight" });
    if (current !== "focused") await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
      expect.objectContaining({ reasoning_effort: "focused" }), "effort"));
    else expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(thumb.getAttribute("aria-valuenow")).toBe("0");
    expect(thumb.getAttribute("aria-valuetext")).toBe("focused");
    expect(document.querySelector(".composer-effort-root")?.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(reasoningPreference.enabled).toEqual(visible);
  });

  it("updates the open model control when effort preferences change without sending a model configuration", () => {
    useAppStore.setState({ currentModel: "gpt-6.1-sol", effortLevel: "high", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort_supported: true, reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    } } });
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，高" }));
    expect(reasoningThumb().getAttribute("aria-valuemax")).toBe("5");
    reasoningPreference.enabled = ["low", "medium", "high", "xhigh"];
    view.rerender(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(reasoningThumb().getAttribute("aria-valuemax")).toBe("3");
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("高");
    expect(useAppStore.getState().effortLevel).toBe("high");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("always offers local Persistent on declared models and only changes modes on an explicit selection", async () => {
    reasoningPreference.enabled = ["medium"];
    const model = "gpt-6.1-sol";
    useAppStore.setState({ currentProvider: "custom", currentModel: model, effortLevel: "medium",
      availableModelOptions: [{ model, reasoningEffortLevels: ["low", "medium", "persistent"], defaultReasoningEffort: "medium" }],
      runtimeCapabilities: { provider_capabilities: { model, reasoning_effort_supported: true } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，中" }));
    const thumb = reasoningThumb();
    expect(thumb.getAttribute("aria-valuemax")).toBe("1");
    expect(thumb.getAttribute("aria-valuetext")).toBe("中");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    chooseEffortIndex(1);
    expect(thumb.getAttribute("aria-valuetext")).toBe("Persistent");
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith({
      type: "llm.config.set", provider: "custom", conversation_id: "conv-footer",
      reasoning_effort: "persistent", source: "frontend.footer",
    }, "effort"));
    expect(reasoningPreference.enabled).toEqual(["medium"]);
  });

  it("filters Off, Minimal and ordinary levels through the same real visibility preference", async () => {
    const capability = { model: "gpt-6.1-sol", reasoning_effort_supported: true,
      reasoning_effort_levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "focused"] };
    reasoningPreference.enabled = ["off", "minimal", "high"];
    useAppStore.setState({ currentModel: "gpt-6.1-sol", effortLevel: "minimal", draft: "Keep all-level input",
      runtimeCapabilities: { provider_capabilities: capability } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，最低" }));
    const thumb = reasoningThumb();
    expect(thumb.getAttribute("aria-valuemax")).toBe("2");
    expect(document.querySelectorAll(".composer-effort-dot")).toHaveLength(3);
    for (const [index, level, label] of [[0, "off", "无"], [1, "minimal", "最低"]] as const) {
      chooseEffortIndex(index);
      expect(thumb.getAttribute("aria-valuetext")).toBe(label);
      await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ reasoning_effort: level }), "effort"));
    }
    expect(useAppStore.getState()).toMatchObject({ currentModel: "gpt-6.1-sol", effortLevel: "minimal", draft: "Keep all-level input" });
    expect(useAppStore.getState().runtimeCapabilities?.provider_capabilities).toBe(capability);
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
  });

  it("keeps declared efforts available when no native visibility preference has been produced", () => {
    reasoningPreference.enabled = null;
    useAppStore.setState({ currentModel: "gpt-6.1-sol", effortLevel: "high", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort_supported: true, reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，高" }));
    expect(reasoningThumb().getAttribute("aria-valuemax")).toBe("5");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it.each(["low", "medium", "high", "xhigh", "max", "ultra"] as const)("sends the selected GPT-6.1 Sol reasoning level to its task: %s", async (level) => {
    const levels = ["low", "medium", "high", "xhigh", "max", "ultra"];
    useAppStore.setState({ currentProvider: "custom", currentModel: "gpt-6.1-sol", effortLevel: level === "low" ? "medium" : "low", runtimeCapabilities: {
      provider_capabilities: { model: "gpt-6.1-sol", reasoning_effort_supported: true, reasoning_effort_levels: levels },
    } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /^模型与推理强度：/ }));
    const slider = reasoningThumb();
    expect(slider.getAttribute("aria-valuemax")).toBe("5");
    chooseEffortIndex(levels.indexOf(level));
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "llm.config.set", provider: "custom", conversation_id: "conv-footer",
      reasoning_effort: level, source: "frontend.footer",
    }, "effort"));
  });

  // Regression: narrowing the ladder to low/medium/high plus one extreme level
  // hid a configured `minimal`, and the pill then substituted 中 with the
  // checkmark on medium — a value the user never chose, and `minimal` could not
  // be reselected.
  it("shows and keeps a declared minimal reasoning level selectable", () => {
    reasoningPreference.enabled = ["minimal", "low", "medium", "high"];
    useAppStore.setState({
      effortLevel: "minimal",
      runtimeCapabilities: {
        provider_capabilities: {
          reasoning_effort: true,
          reasoning_effort_levels: ["minimal", "low", "medium", "high"],
        },
      },
    });

    render(<FooterRow sendState="idle" onSend={() => {}} />);

    const pill = screen.getByRole("button", { name: /模型与推理强度：/ });
    expect(screen.getByRole("button", { name: "模型与推理强度：5，最低" })).toBeTruthy();
    expect(screen.queryByText("中（不支持）")).toBeNull();

    fireEvent.click(pill);
    const slider = reasoningThumb();
    expect(slider.getAttribute("aria-valuetext")).toBe("最低");
    chooseEffortIndex(2);
    fireEvent.pointerUp(slider);
    expect(reasoningThumb()).toBe(slider);
    chooseEffortIndex(0);
    fireEvent.pointerUp(slider);
    expect(slider.getAttribute("aria-valuetext")).toBe("最低");
  });

  it("shows model reasoning effort in the minimal empty-conversation Composer", () => {
    useAppStore.setState({
      effortLevel: "medium",
      runtimeCapabilities: {
        provider_capabilities: {
          reasoning_effort: true,
          reasoning_effort_levels: ["low", "medium", "high", "xhigh"],
        },
      },
    });

    render(<FooterRow minimal sendState="idle" onSend={() => {}} />);

    expect(screen.getByRole("button", { name: /模型与推理强度：/ })).toBeTruthy();
  });

  it("saves each real track step once without another mutation on pointer-up", async () => {
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high", "xhigh"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const modelControl = screen.getByRole("group", { name: "模型与推理强度" });
    expect(modelControl.querySelectorAll("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：.*，中/ }));
    const { root, thumb, bounds } = prepareSliderPointer();
    fireEvent.pointerDown(root, { pointerId: 1, button: 0, buttons: 1, clientX: bounds.left + bounds.width * 2 / 3 });
    expect(thumb.getAttribute("aria-valuetext")).toBe("高");
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1));
    fireEvent.pointerMove(root, { pointerId: 1, buttons: 1, clientX: bounds.right });
    expect(thumb.getAttribute("aria-valuetext")).toBe("极高");
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2));
    fireEvent.pointerUp(root, { pointerId: 1, buttons: 0, clientX: bounds.right });
    await act(async () => {});
    expect(sendClientCommandAwaitResult).toHaveBeenNthCalledWith(1, expect.objectContaining({ reasoning_effort: "high" }), "effort");
    expect(sendClientCommandAwaitResult).toHaveBeenNthCalledWith(2, expect.objectContaining({ reasoning_effort: "xhigh" }), "effort");
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
    expect(root.hasPointerCapture(1)).toBe(false);
  });

  it.each([1, 2])("uses source track insets for clicks at %sx rectangle scale", async (scale) => {
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：.*，中/ }));
    const { root, thumb } = prepareSliderPointer();
    Object.defineProperty(root, "offsetWidth", { configurable: true, value: 226 });
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(736, 658, 226 * scale, 28 * scale));
    const bounds = root.getBoundingClientRect();
    // The original en helper measures between the 13px endpoint centers.
    for (const [offset, index, effort] of [[60, 0, "low"], [166, 2, "high"]] as const) {
      const clientX = bounds.left + offset * scale;
      fireEvent.pointerDown(root, { pointerId: 11, button: 0, buttons: 1, clientX });
      expect(thumb.getAttribute("aria-valuenow")).toBe(String(index));
      await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ reasoning_effort: effort }), "effort"));
      fireEvent.pointerUp(root, { pointerId: 11, buttons: 0, clientX });
    }
    await act(async () => {});
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
    expect(root.hasPointerCapture(11)).toBe(false);
  });

  it.each([1, 2])("uses source track insets while dragging outside the thumb at %sx rectangle scale", async (scale) => {
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：.*，中/ }));
    const { root, thumb } = prepareSliderPointer();
    Object.defineProperty(root, "offsetWidth", { configurable: true, value: 226 });
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(736, 658, 226 * scale, 28 * scale));
    const bounds = root.getBoundingClientRect();
    fireEvent.pointerDown(root, { pointerId: 12, button: 0, buttons: 1, clientX: bounds.left + 13 * scale });
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reasoning_effort: "low" }), "effort"));
    fireEvent.pointerMove(root, { pointerId: 12, buttons: 1, clientX: bounds.left + 166 * scale });
    expect(thumb.getAttribute("aria-valuenow")).toBe("2");
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ reasoning_effort: "high" }), "effort"));
    fireEvent.pointerUp(root, { pointerId: 12, buttons: 0 });
    await act(async () => {});
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
    expect(root.hasPointerCapture(12)).toBe(false);
  });

  it("shows the selected model and effort together on the single trigger", () => {
    useAppStore.setState({ currentModel: "gpt-6.1-sol", effortLevel: "ultra",
      runtimeCapabilities: { provider_capabilities: { model: "gpt-6.1-sol", reasoning_effort: true,
        reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"] } },
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = screen.getByRole("button", { name: "模型与推理强度：6.1 Sol，Ultra" });
    expect(trigger.querySelector(".composer-model-trigger-label")?.textContent).toBe("6.1 Sol");
    expect(trigger.querySelector(".composer-model-trigger-effort")?.textContent).toBe("Ultra");
    expect(screen.queryByText("选择强度")).toBeNull();
    act(() => useAppStore.setState({ effortLevel: "medium" }));
    expect(trigger.querySelector(".composer-model-trigger-effort")?.textContent).toBe("中");
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "模型与推理强度" })).toBeTruthy();
  });

  it.each([
    { model: "gpt-5.5", label: "5.5", levels: ["low", "medium", "high"], effort: "high", enabled: ["low", "medium", "high"] },
    { model: "filtered-many", label: "filtered-many", levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"], effort: "high", enabled: ["low", "high"] },
    { model: "filtered-single", label: "filtered-single", levels: ["minimal", "high", "max", "ultra"], effort: "high", enabled: ["low", "high"] },
    { model: "catalog-fixed", label: "catalog-fixed", levels: [], effort: "off", enabled: ["low", "medium", "high"] },
  ])("selects $model from the combined menu and follows its acknowledged effort ladder", async ({ model, label, levels, effort, enabled }) => {
    reasoningPreference.enabled = enabled;
    const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as Parameters<typeof handleSessionEvent>[1];
    useAppStore.setState({
      availableModels: ["gpt-5", model],
      availableModelOptions: [
        { model: "gpt-5", reasoningEffortLevels: ["low", "medium", "high"], defaultReasoningEffort: "high" },
        { model, reasoningEffortLevels: levels, defaultReasoningEffort: effort },
      ],
      runtimeCapabilities: { provider_capabilities: {
        reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
      } },
    });
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(async () => {
      handleSessionEvent({ type: "llm.model.updated", conversation_id: "conv-footer", current_model: model,
        effective_reasoning_effort: effort, model_selection_mode: "model", provider: "openai", models_source: "live",
        available_models: ["gpt-5", model], available_model_options: [
          { model: "gpt-5", reasoning_effort_levels: ["low", "medium", "high"], default_reasoning_effort: "high" },
          { model, reasoning_effort_levels: levels, default_reasoning_effort: effort },
        ],
      }, buffers);
      return { type: "command.result", command: "model.set", level: "success", message: "", data: {} };
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(screen.queryByRole("button", { name: "高", exact: true })).toBeNull();
    const trigger = screen.getByRole("button", { name: "模型与推理强度：5，高" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "模型与推理强度" });
    expect(menu.contains(reasoningControl())).toBe(true);
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
    expect(screen.queryByRole("button", { name: "高", exact: true })).toBeNull();
    expect(document.querySelector('.composer-effort-value')?.tagName).toBe("SPAN");
    expect(screen.queryByRole("listbox", { name: "推理档位" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(reasoningControl()));
    fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
    const modelList = screen.getByRole("group", { name: "选择模型" });
    expect(menu.contains(modelList)).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "推理强度" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "5", exact: true })));
    fireEvent.click(screen.getByRole("menuitemradio", { name: label, exact: true }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({ type: "llm.model.set", model, selection_mode: "model", conversation_id: "conv-footer" }, "model.set"));
    expect(useAppStore.getState()).toMatchObject({ currentModel: model, effortLevel: effort, modelSelectionMode: "model" });
    if (levels.filter(level => enabled.includes(level)).length > 1) {
      expect(reasoningThumb().getAttribute("aria-valuemax")).toBe(String(levels.filter(level => enabled.includes(level)).length - 1));
      expect(screen.getByRole("menu", { name: "模型与推理强度" })).toBe(menu);
      expect(document.querySelector(".composer-model-options")).toBe(modelList);
      expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
      expect(modelList.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe(label);
      await waitFor(() => expect(reasoningControl()).toBe(document.activeElement));
    } else {
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: label, exact: true })));
      expect(screen.getByRole("menu", { name: "模型与推理强度" })).toBe(menu);
      expect(screen.queryByRole("menuitem", { name: "推理强度" })).toBeNull();
      expect(trigger.querySelector(".composer-model-trigger-effort")).toBeNull();
    }
  });

  it("opens the effort page, keeps the model page inert, and restores trigger focus on Escape", async () => {
    useAppStore.setState({ availableModels: ["gpt-5", "gpt-5.5"], runtimeCapabilities: {
      provider_capabilities: { reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"] },
    } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = screen.getByRole("button", { name: "模型与推理强度：5，高" });
    expect(screen.getByRole("group", { name: "模型与推理强度" }).querySelectorAll("button")).toHaveLength(1);
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "模型与推理强度" });
    const control = reasoningControl();
    expect(menu.querySelector('.composer-model-view-track[data-active="false"]')?.hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(trigger.querySelector(".composer-model-open-label")?.textContent).toBe("选择推理强度");
    expect(reasoningThumb().getAttribute("aria-hidden")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(control));
    fireEvent.keyDown(control, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("menu", { name: "模型与推理强度" })).toBeNull();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it.each([true, false])("focuses the visible page after placement and preserves navigation across geometry updates: %s", async reasoningSupported => {
    const nativeFocus = HTMLElement.prototype.focus;
    const hiddenFocusRequests: HTMLElement[] = [];
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (this.closest<HTMLElement>(".composer-model-menu")?.style.visibility === "hidden") {
        hiddenFocusRequests.push(this);
        return;
      }
      nativeFocus.call(this, options);
    });
    useAppStore.setState({ availableModels: ["gpt-5", "gpt-5.5"], runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: reasoningSupported, reasoning_effort_levels: reasoningSupported ? ["low", "medium", "high"] : [],
    } } });
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = view.container.querySelector<HTMLButtonElement>(".composer-model-select")!;
    fireEvent.click(trigger);
    const target = reasoningSupported ? reasoningControl() : screen.getByRole("menuitemradio", { name: "5", exact: true });
    await waitFor(() => expect(document.activeElement).toBe(target));
    expect(hiddenFocusRequests).toHaveLength(0);
    const next = reasoningSupported ? screen.getByRole("menuitem", { name: "选择模型" })
      : screen.getByRole("menuitemradio", { name: "5.5", exact: true });
    act(() => next.focus());
    const menu = screen.getByRole("menu", { name: "模型与推理强度" });
    expect(menu.getAttribute("data-side")).toBe("top");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(850, 100, 128, 28));
    fireEvent.resize(window);
    expect(menu.getAttribute("data-side")).toBe("bottom");
    expect(document.activeElement).toBe(next);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("wraps model-menu arrows and Tab while Home and End reach the list endpoints", async () => {
    useAppStore.setState({ availableModels: ["gpt-5", "gpt-5.5"],
      runtimeCapabilities: { provider_capabilities: { reasoning_effort: false, reasoning_effort_levels: [] } } });
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = view.container.querySelector<HTMLButtonElement>(".composer-model-select")!;
    fireEvent.click(trigger);
    const first = screen.getByRole("menuitemradio", { name: "5", exact: true });
    const last = screen.getByRole("menuitemradio", { name: "5.5", exact: true });
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(document.activeElement).toBe(last);
    for (const event of [{ key: "ArrowDown" }, { key: "Tab" }]) {
      expect(fireEvent.keyDown(last, event)).toBe(false);
      expect(document.activeElement).toBe(first);
      expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(last);
      expect(screen.getByRole("group", { name: "选择模型" })).toBeTruthy();
    }
    fireEvent.keyDown(last, { key: "Home" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("reveals the selected model in a long list while leaving IME navigation to composition", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    useAppStore.setState({ currentModel: "model-59", availableModels: Array.from({ length: 60 }, (_, index) => `model-${index}`),
      runtimeCapabilities: { provider_capabilities: { reasoning_effort: false, reasoning_effort_levels: [] } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByTitle("model-59"));
    const selected = screen.getByRole("menuitemradio", { name: "model-59", exact: true });
    await waitFor(() => expect(document.activeElement).toBe(selected));
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    expect(scroll.mock.contexts.at(-1)).toBe(selected);
    fireEvent.keyDown(selected, { key: "Home", isComposing: true });
    fireEvent.keyDown(selected, { key: "Escape", keyCode: 229 });
    expect(document.activeElement).toBe(selected);
    expect(screen.getByRole("group", { name: "选择模型" })).toBeTruthy();
    fireEvent.keyDown(selected, { key: "Home" });
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "model-0", exact: true }));
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("leaves IME Enter, Escape and effort navigation to composition", async () => {
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    const control = reasoningControl();
    await waitFor(() => expect(document.activeElement).toBe(control));
    for (const event of [{ key: "ArrowRight", isComposing: true }, { key: "ArrowLeft", keyCode: 229 },
      { key: "Enter", isComposing: true }, { key: "Escape", keyCode: 229 }]) fireEvent.keyDown(control, event);
    expect(reasoningControl()).toBe(control);
    expect(document.activeElement).toBe(control);
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("中");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("cycles only the active effort page and preserves the composer draft, attachments and selection on confirmation", async () => {
    const draft = "保留菜单确认前的输入";
    const attachments = [{ id: "menu-image", name: "menu.png", type: "image/png", size: 123, status: "ready" as const }];
    const submit = vi.fn();
    useAppStore.setState({ composerDraftsReady: true, draft, attachments, effortLevel: "medium",
      runtimeCapabilities: { provider_capabilities: { reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"] } } });
    render(<><ComposerTextarea value={draft} onChange={vi.fn()} onSubmit={submit} /><FooterRow sendState="idle" onSend={submit} /></>);
    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    composer.setSelectionRange(3, 7);
    fireEvent.select(composer);
    const trigger = screen.getByRole("button", { name: /模型与推理强度/ });
    fireEvent.click(trigger);
    const control = reasoningControl();
    const modelToggle = screen.getByRole("menuitem", { name: "选择模型" });
    await waitFor(() => expect(document.activeElement).toBe(control));
    fireEvent.keyDown(control, { key: "Tab" });
    expect(document.activeElement).toBe(modelToggle);
    fireEvent.keyDown(modelToggle, { key: "Tab" });
    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(control, { key: "ArrowUp" });
    expect(document.activeElement).toBe(modelToggle);
    fireEvent.keyDown(modelToggle, { key: "ArrowDown" });
    expect(document.activeElement).toBe(control);
    expect(fireEvent.keyDown(control, { key: "ArrowRight" })).toBe(false);
    expect(document.activeElement).toBe(control);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reasoning_effort: "high" }), "effort"));
    fireEvent.keyDown(control, { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("menu", { name: "模型与推理强度" })).toBeNull();
    expect(screen.getByRole("textbox")).toBe(composer);
    expect(composer.value).toBe(draft);
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([3, 7]);
    expect(useAppStore.getState().draft).toBe(draft);
    expect(useAppStore.getState().attachments).toBe(attachments);
    expect(submit).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1);
  });

  it("closes stale controls during conversation switches and contains menu Escape before the global interrupt handler", async () => {
    useAppStore.setState({ runtimeCapabilities: { provider_capabilities: { reasoning_effort: true, reasoning_effort_levels: ["low", "high"] } } });
    const interrupt = vi.fn();
    window.addEventListener("keydown", interrupt);
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度/ }));
    fireEvent.keyDown(reasoningThumb(), { key: "Escape" });
    expect(interrupt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度/ }));
    act(() => useAppStore.setState({ pendingConversationSwitchId: "other-owner" }));
    expect(screen.queryByRole("menu", { name: "模型与推理强度" })).toBeNull();
    expect(screen.getByRole("button", { name: /模型与推理强度/ })).toHaveProperty("disabled", true);
    window.removeEventListener("keydown", interrupt);
    view.unmount();
    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
  });

  it("closes the model list when keyboard focus moves to another composer control", async () => {
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByTitle("gpt-5"));
    const option = screen.getByRole("menuitemradio", { name: "5", exact: true });
    await waitFor(() => expect(document.activeElement).toBe(option));
    const next = screen.getByRole("button", { name: "添加文件等内容" });
    act(() => next.focus());
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
    expect(document.activeElement).toBe(next);
  });

  it("keeps continuous thumb movement and saves only crossed steps, including cancellation", async () => {
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high", "xhigh"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：.*，中/ }));
    const { root, thumb, bounds } = prepareSliderPointer();
    const start = bounds.left + 13 + (bounds.width - 26) / 3;
    const visual = root.querySelector<HTMLElement>(".composer-effort-thumb")!;
    const initialLeft = visual.style.left;
    fireEvent.pointerDown(thumb, { pointerId: 7, button: 0, buttons: 1, clientX: start, clientY: bounds.top + 14 });
    fireEvent.pointerMove(thumb, { pointerId: 7, buttons: 1, clientX: start + 24, clientY: bounds.top + 14 });
    await waitFor(() => expect(visual.style.left).not.toBe(initialLeft));
    expect(root.getAttribute("data-dragging")).toBe("true");
    expect(thumb.getAttribute("aria-valuetext")).toBe("中");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.pointerMove(thumb, { pointerId: 7, buttons: 1, clientX: start + 40, clientY: bounds.top + 14 });
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reasoning_effort: "high" }), "effort"));
    fireEvent.pointerCancel(thumb, { pointerId: 7 });
    expect(thumb.getAttribute("aria-valuetext")).toBe("高");
    expect(root.getAttribute("data-dragging")).toBe("false");
    expect(thumb.hasPointerCapture(7)).toBe(false);
    fireEvent.keyDown(reasoningControl(), { key: "ArrowLeft" });
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2));
    fireEvent.blur(reasoningControl());
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
  });

  it("accumulates real wheel deltas and resets on direction, pause, or a blocked endpoint", async () => {
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    const control = reasoningControl();
    const wheel = (deltaY: number, timeStamp: number, extra: WheelEventInit = {}) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, ...extra });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      fireEvent(control, event);
      return event;
    };
    expect(wheel(-14, 100).defaultPrevented).toBe(true);
    wheel(15, 110);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    wheel(15, 120);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reasoning_effort: "low" }), "effort"));
    wheel(100, 130);
    wheel(-14, 140);
    wheel(-16, 310);
    await act(async () => {});
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1);
    wheel(-14, 320);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ reasoning_effort: "medium" }), "effort");
    expect(wheel(-60, 330, { ctrlKey: true }).defaultPrevented).toBe(false);
    await act(async () => {});
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2);
  });

  it("uses the dominant wheel axis, one non-pixel step, and the actual WebKit direction", async () => {
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    const control = reasoningControl();
    fireEvent.wheel(control, { deltaX: 1, deltaY: -0.2, deltaMode: WheelEvent.DOM_DELTA_LINE });
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reasoning_effort: "high" }), "effort"));
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 30, deltaY: -5 });
    Object.defineProperty(event, "webkitDirectionInvertedFromDevice", { value: true });
    fireEvent(control, event);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ reasoning_effort: "medium" }), "effort");
  });

  it("retains the model page on quick reopening and resets after the native close delay", () => {
    vi.useFakeTimers();
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = screen.getByRole("button", { name: /模型与推理强度：/ });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
    expect(screen.getByRole("group", { name: "选择模型" })).toBeTruthy();
    fireEvent.mouseDown(document.body);
    act(() => vi.advanceTimersByTime(349));
    fireEvent.click(trigger);
    expect(screen.getByRole("group", { name: "选择模型" })).toBeTruthy();
    fireEvent.mouseDown(document.body);
    act(() => vi.advanceTimersByTime(350));
    fireEvent.click(trigger);
    expect(reasoningControl()).toBeTruthy();
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("keeps a named Max level ordinary until a real Ultra selection activates maximum effects", () => {
    useAppStore.setState({ effortLevel: "max", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["high", "max", "ultra"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("Max");
    expect(document.querySelector(".composer-effort-max-fill")).toBeNull();
    act(() => useAppStore.setState({ effortLevel: "ultra" }));
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("Ultra");
    expect(document.querySelector(".composer-effort-max-fill")).toBeTruthy();
    expect(document.querySelector(".composer-effort-track-particles")).toBeNull();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("hides the retained effort when the current model does not declare it", () => {
    useAppStore.setState({ effortLevel: "max", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = screen.getByTitle("gpt-5");
    fireEvent.click(trigger);
    expect(screen.queryByRole("menuitem", { name: "推理强度" })).toBeNull();
    expect(screen.getByRole("group", { name: "选择模型" })).toBeTruthy();
    expect(screen.queryByText("Max（不支持）")).toBeNull();
  });

  it("keeps the picker and latest selection stable while earlier effort replies arrive", async () => {
    const replies: Array<(result: any) => void> = [];
    vi.mocked(sendClientCommandAwaitResult)
      .mockImplementationOnce(() => new Promise(resolve => replies.push(resolve)))
      .mockImplementationOnce(() => new Promise(resolve => replies.push(resolve)));
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：.*，中/ }));
    const slider = reasoningThumb();
    chooseEffortIndex(0);
    fireEvent.pointerUp(slider);
    expect(screen.getByRole("button", { name: /模型与推理强度：.*，轻度/ })).toBeTruthy();
    chooseEffortIndex(2);
    fireEvent.pointerUp(slider);
    expect(screen.getByRole("button", { name: /模型与推理强度：.*，高/ })).toBeTruthy();
    await waitFor(() => expect(replies).toHaveLength(2));
    await act(async () => {
      useAppStore.setState({ effortLevel: "low" });
      replies[0]({ type: "command.result", command: "effort", level: "success" });
    });
    expect(reasoningThumb()).toBe(slider);
    expect(slider.getAttribute("aria-valuetext")).toBe("高");
    await act(async () => {
      replies[1]({ type: "command.result", command: "effort", level: "success" });
      useAppStore.setState({ effortLevel: "high" });
    });
    expect(reasoningThumb()).toBe(slider);
    expect(slider.getAttribute("aria-valuetext")).toBe("高");
  });

  it("returns to the acknowledged effort when a selection is refused", async () => {
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({ type: "command.result", command: "effort", level: "error", message: "refused" });
    useAppStore.setState({ effortLevel: "medium", runtimeCapabilities: { provider_capabilities: {
      reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"],
    } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：.*，中/ }));
    chooseEffortIndex(2);
    fireEvent.pointerUp(reasoningThumb());
    await waitFor(() => expect(screen.getByRole("button", { name: /模型与推理强度：.*，中/ })).toBeTruthy());
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("中");
  });

  it("does not display an unknown usage placeholder in the footer", () => {
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(screen.queryByRole("button", { name: "查看会话用量详情" })).toBeNull();
  });

  it("does not offer Default when no real project default selection is available", () => {
    useAppStore.setState({ effortLevel: "high", runtimeCapabilities: { provider_capabilities: { reasoning_effort: true, reasoning_effort_levels: ["low", "medium", "high"] } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：.*，高/ }));
    expect(screen.queryByRole("menuitemradio", { name: "默认", exact: true })).toBeNull();
    expect(reasoningThumb()).toBeTruthy();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("shows the exact selected model name", () => {
    useAppStore.setState({
      currentModel: "deepseek-v4-flash",
      availableModels: ["deepseek-v4-flash"],
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    expect(screen.getByText("deepseek-v4-flash")).toBeTruthy();
    expect(screen.queryByText("deepseek-v4")).toBeNull();
  });

  it("uses a clear model selection prompt when no model is configured", () => {
    useAppStore.setState({
      currentModel: "",
      availableModels: [],
    });

    render(<FooterRow sendState="disabled" onSend={() => {}} />);

    expect(screen.getByTitle("选择模型").textContent).toContain("选择模型");
    expect(screen.queryByText("No model")).toBeNull();
  });

  it("uses the same accessible stop label for the active streaming action", () => {
    const onStop = vi.fn();
    render(<FooterRow sendState="stop" onSend={onStop} />);

    const stop = screen.getByRole("button", { name: "停止" });
    expect(stop.getAttribute("title")).toBe("停止 (Esc)");
    fireEvent.click(stop);

    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("button", { name: "停止" })).toHaveLength(1);
  });

  it("shows Codex loading label and aria-busy until runtime permission modes arrive", () => {
    useAppStore.setState({ permissionMode: "confirm", runtimeCapabilities: null });
    render(<FooterRow sendState="idle" onSend={() => {}} />);

    const trigger = screen.getByRole("button", { name: "更改权限" }) as HTMLButtonElement;
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(trigger.disabled).toBe(true);
    expect(trigger.textContent).toContain("权限");

    act(() => useAppStore.setState({ runtimeCapabilities: { permission: { available_modes: ["confirm", "auto", "bypass"] } } as never }));
    expect(trigger.getAttribute("aria-busy")).toBeNull();
    expect(trigger.disabled).toBe(false);
    expect(trigger.textContent).toContain("请求批准");
  });

  it("localizes disabled-by-config and disabled-by-requirements reasons from the runtime payload", () => {
    useAppStore.setState({
      permissionMode: "confirm",
      runtimeCapabilities: { permission: { available_modes: ["confirm", "auto"],
        disabled_reasons: { bypass: "disabled-by-config", plan: "disabled-by-requirements" } } } as never,
    });
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByTitle("更改权限"));
    const bypass = screen.getByRole("option", { name: "完全访问权限" }) as HTMLButtonElement;
    expect(bypass.disabled).toBe(true);
    expect(bypass.textContent).toContain("已在 config.toml 中禁用");

    view.rerender(<LanguageProvider locale="en-US"><FooterRow sendState="idle" onSend={() => {}} /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Change permissions" }));
    expect(screen.getByRole("option", { name: "Full access" }).textContent).toContain("Disabled in config.toml");

    view.rerender(<FooterRow sendState="idle" onSend={() => {}} />);
    act(() => useAppStore.setState({ runtimeCapabilities: { permission: { available_modes: ["confirm", "auto"],
      disabled_reasons: { bypass: "disabled-by-requirements" } } } as never }));
    fireEvent.click(screen.getByTitle("更改权限"));
    expect(screen.getByRole("option", { name: "完全访问权限" }).textContent).toContain("已被 requirements.toml 禁用");
  });

  it.each([
    ["queue", "queue", "排队", "Queue"],
    ["steer", "queue", "引导", "Steer"],
    ["queue", "idle", "发送", "Send"],
    ["queue", "stop", "停止", "Stop"],
    ["queue", "offline-queue", "连接恢复后发送", "Send when reconnected"],
  ] as const)("labels the submit button for %s follow-ups in %s state in both locales", (behavior, sendState, zhLabel, enLabel) => {
    try {
      useAppStore.setState({ followUpBehavior: behavior });
      const props = { sendState, onSend: vi.fn(), onStop: sendState === "queue" ? vi.fn() : undefined };
      const view = render(<FooterRow {...props} />);
      const zhButton = screen.getByRole("button", { name: zhLabel });
      expect(zhButton.getAttribute("title")).toBe(sendState === "stop" ? `${zhLabel} (Esc)` : zhLabel);
      view.rerender(<LanguageProvider locale="en-US"><FooterRow {...props} /></LanguageProvider>);
      const enButton = screen.getByRole("button", { name: enLabel });
      expect(enButton.getAttribute("title")).toBe(sendState === "stop" ? `${enLabel} (Esc)` : enLabel);
    } finally {
      cleanup();
      useAppStore.setState({ followUpBehavior: "queue" });
    }
  });

  it.each(["confirm", "auto", "plan"] as const)("disables permission choices unavailable under the %s managed requirement", (allowedMode) => {
    useAppStore.setState({ permissionMode: allowedMode, runtimeCapabilities: { permission: { available_modes: [allowedMode] } } });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByTitle("更改权限"));
    for (const [mode, label] of [["confirm", "请求批准"], ["auto", "帮我批准"], ["bypass", "完全访问权限"]]) {
      const option = screen.getByRole("option", { name: label }) as HTMLButtonElement;
      expect(option.disabled).toBe(mode !== allowedMode);
      if (option.disabled) fireEvent.click(option);
    }
    expect(screen.getAllByText("已被 requirements.toml 禁用").length).toBeGreaterThan(0);
    expect(showConfirm).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(useAppStore.getState().permissionMode).toBe(allowedMode);
  });

  it("confirms Full access again when selecting the current Full access option", async () => {
    useAppStore.setState({ permissionMode: "bypass" });
    vi.mocked(showConfirm).mockResolvedValueOnce(false);
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByTitle("更改权限"));
    fireEvent.click(screen.getByRole("option", { name: "完全访问权限" }));
    await waitFor(() => expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: "要开启完全访问吗？", danger: true })));
    const details = vi.mocked(showConfirm).mock.calls[0][0].message;
    render(<>{details}</>);
    expect(screen.getByText("读取、创建、修改、上传或删除此计算机上任意位置的文件")).toBeTruthy();
    expect(screen.getByText("运行命令、安装软件和更改系统设置")).toBeTruthy();
    expect(screen.getByText("访问网站、发送数据并使用已启用的插件")).toBeTruthy();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it.each(["settings", "models_json", "configured", "extension"])("restores the authoritative %s project model and effort pair and keeps its catalog", async (modelsSource) => {
    const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as Parameters<typeof handleSessionEvent>[1];
    const receive = (model: string, effort: string, mode: "default" | "model") => handleSessionEvent({
      type: "llm.model.updated", conversation_id: "conv-footer", current_model: model, effective_reasoning_effort: effort,
      model_selection_mode: mode, default_model_selection: { provider: "custom", model: "model-a", reasoning_effort: "low", conversation_id: "conv-footer", working_directory: useAppStore.getState().workingDirectory },
      available_model_options: [{ model: "model-a", reasoning_effort_levels: ["low", "high"], default_reasoning_effort: "low" }],
      available_models: ["model-a", "model-b"], provider: "custom", models_source: modelsSource,
    }, buffers);
    act(() => receive("model-b", "high", "model"));
    useAppStore.setState({ runtimeCapabilities: { permission: { available_modes: ["confirm", "bypass"] },
      provider_capabilities: { reasoning_effort_supported: true, reasoning_effort_levels: ["low", "high"] } }, draft: "unsaved draft" });
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(async () => {
      receive("model-a", "low", "default");
      return { type: "command.result", command: "model.set", level: "success", message: "", data: {} };
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "默认", exact: true }));
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({ type: "llm.model.set", selection_mode: "default", conversation_id: "conv-footer" }, "model.set"));
    await waitFor(() => expect(useAppStore.getState()).toMatchObject({ currentModel: "model-a", effortLevel: "low", modelSelectionMode: "default", draft: "unsaved draft" }));
    expect(screen.queryByRole("group", { name: "选择模型" })).toBeNull();
    const modelList = document.querySelector(".composer-model-options")!;
    expect(modelList.querySelector('[role="menuitemradio"][aria-checked="true"]')?.getAttribute("aria-label")).toBe("默认");
    expect(modelList.textContent).toContain("model-b");
    expect(useAppStore.getState()).toMatchObject({ availableModels: ["model-a", "model-b"], modelsSource });
    await waitFor(() => expect(document.activeElement).toBe(reasoningControl()));
    expect(screen.getByText("推荐模型集")).toBeTruthy();
  });

  it.each([true, false, null] as const)("uses the real Ultra and Full access choice %s", async (choice) => {
    useAppStore.setState({ permissionMode: "bypass", effortLevel: "high", runtimeCapabilities: {
      permission: { available_modes: ["plan", "bypass"] }, provider_capabilities: {
        reasoning_effort_supported: true, reasoning_effort_levels: ["high", "ultra"],
      },
    } });
    vi.mocked(showChoice).mockResolvedValueOnce(choice);
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    const slider = reasoningThumb();
    chooseEffortIndex(1);
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(showChoice).toHaveBeenCalledWith(expect.objectContaining({
      title: "要在完整访问权限下使用 Ultra 吗？",
      message: "开启 Ultra 和完整访问权限后，Codex 可以在进行深度推理的同时运行命令、访问互联网，以及编辑你电脑上任意位置的文件，而无需征求你的同意。请切换到限制更严格的权限模式，或使用完整访问权限。",
      confirmLabel: "使用完整访问权限",
      cancelLabel: "继续",
      cancelDisabled: false,
    })));
    await act(async () => {});
    if (choice === null) expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    else {
      expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ type: "llm.config.set", reasoning_effort: "ultra", conversation_id: "conv-footer" }), "effort");
      if (choice === false) {
        expect(sendClientCommandAwaitResult).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: "conversation.permission_mode.set", mode: "plan" }), "conversation.permission_mode.set");
        expect(useAppStore.getState().permissionMode).toBe("plan");
      } else expect(useAppStore.getState().permissionMode).toBe("bypass");
    }
  });

  it("does not apply an Ultra choice to a conversation selected during the permission acknowledgement", async () => {
    useAppStore.setState({ permissionMode: "bypass", effortLevel: "high", runtimeCapabilities: { permission: { available_modes: ["confirm", "bypass"] },
      provider_capabilities: { reasoning_effort_supported: true, reasoning_effort_levels: ["high", "ultra"] } } });
    vi.mocked(showChoice).mockResolvedValueOnce(false);
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(async () => {
      useAppStore.setState({ conversationId: "other-task", effortLevel: "low" });
      return { type: "command.result", command: "conversation.permission_mode.set", level: "success", message: "", data: {} };
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
    const slider = reasoningThumb();
    chooseEffortIndex(1);
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(useAppStore.getState().effortLevel).toBe("low");
  });

  it("groups official agent models by connection with OK and Active badges", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/official-agents")) {
        return new Response(JSON.stringify({
          providers: [
            { id: "codex", name: "Codex", login_mode: "browser" },
            { id: "antigravity", name: "Antigravity", login_mode: "browser" },
          ],
          connections: [
            {
              id: "conn-codex", provider: "codex", name: "Codex", binary_path: "codex",
              enabled: true, can_run: true, state: "ready", runtime: { available: true },
              auth: { status: "signed_in" }, models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
            },
            {
              id: "conn-agy", provider: "antigravity", name: "Antigravity", binary_path: "agy",
              enabled: true, can_run: true, state: "ready", runtime: { available: true },
              auth: { status: "signed_in" }, models: [{ id: "gemini-3-pro", name: "Gemini 3 Pro" }],
            },
          ],
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }));
    useAppStore.setState({
      isConnected: true,
      conversationId: null,
      activeConversationDraftId: "draft-grouped",
      composerDraftsReady: true,
      conversationDrafts: {
        "draft-grouped": {
          id: "draft-grouped", workspaceRoot: "", bindWorkspace: false, appMode: "cowork", permissionMode: "confirm",
          permissionEdited: false, modelSelection: { mode: "default" }, selectionLoading: false, selectionError: null,
          officialAccount: { connectionId: "conn-codex", provider: "codex", label: "Codex", model: "gpt-5.4" },
        },
      },
      currentModel: "custom-model",
      availableModels: ["custom-model"],
      availableModelLabels: { "custom-model": "Custom Model" },
    });
    try {
      render(<FooterRow sendState="idle" onSend={() => {}} />);
      const trigger = screen.getByRole("button", { name: "5.4" });
      expect(trigger.querySelector('[data-official-account-brand="codex"]')).toBeTruthy();
      fireEvent.click(trigger);
      await waitFor(() => expect(screen.getByText("Antigravity")).toBeTruthy());
      expect(screen.getByText("当前生效")).toBeTruthy();
      expect(screen.getAllByText("OK").length).toBeGreaterThanOrEqual(2);
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Gemini 3 Pro/ }));
      expect(useAppStore.getState().conversationDrafts["draft-grouped"].officialAccount).toMatchObject({
        connectionId: "conn-agy",
        provider: "antigravity",
        model: "gemini-3-pro",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["none", "separate", "same-model"] as const)(
    "keeps a restored ACP draft out of the API catalog and preserves %s configured API models", async configured => {
      const connection = {
        id: "local-glm", provider: "glm", name: "Local account A", enabled: true, can_run: false, state: "unverified",
        verify_on_use: true, runtime: { available: true }, auth: { status: "unknown" }, models: [{ id: "model-A", name: "Local model A" }],
      };
      vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => String(url).includes("/api/official-agents")
        ? Response.json({ providers: [], connections: [connection] }) : new Response("{}", { status: 404 })));
      const apiModels = configured === "none" ? [] : [configured === "same-model" ? "model-A" : "gateway"];
      const apiModel = apiModels[0] ?? "";
      useAppStore.setState({
        conversationId: null, composerDraftsReady: true, activeConversationDraftId: "restored-acp",
        currentModel: "model-A", currentProvider: "glm", currentProviderId: "", availableModels: apiModels, modelsSource: "configured",
        conversationDrafts: {
          "restored-acp": {
            id: "restored-acp", workspaceRoot: "", bindWorkspace: false, appMode: "cowork", permissionMode: "confirm",
            permissionEdited: false, modelSelection: { mode: "default" }, selectionLoading: false, selectionError: null,
            officialAccount: { connectionId: connection.id, provider: connection.provider, label: connection.name, model: "model-A" },
            ...(apiModel ? { modelProjection: {
              current_model: apiModel, model: apiModel, provider: "custom", available_models: apiModels, models_source: "configured",
              available_permission_modes: ["confirm"], config_version: "1", config_cwd: "", feature_flags: {}, composer_commands: [],
            } } : {}),
          },
        },
      });
      render(<FooterRow sendState="idle" onSend={() => {}} />);
      fireEvent.click(await screen.findByRole("button", { name: "Local model A" }));
      const selected = screen.getByRole("menuitemradio", { name: "Local model A" });
      expect(selected.getAttribute("aria-checked")).toBe("true");
      expect(screen.getByText("尚未验证").closest(".composer-model-group-status")?.getAttribute("data-tone")).toBe("warning");
      if (!apiModel) expect(screen.queryByText("API 服务模型")).toBeNull();
      else expect(screen.getByRole("menuitemradio", { name: apiModel }).getAttribute("aria-checked")).toBe("false");
      if (apiModel !== "model-A") expect(screen.queryByRole("menuitemradio", { name: "model-A" })).toBeNull();
    },
  );

  it("restores a Gemini draft, changes tiers without losing slider focus or leaking a raw ID into API models", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("/api/official-agents")
      ? Response.json({ providers: [], connections: [antigravity] }) : new Response("{}", { status: 404 })));
    const account = { connectionId: antigravity.id, provider: antigravity.provider, label: antigravity.name, model: "n2" };
    useAppStore.setState({
      conversationId: null, composerDraftsReady: true, activeConversationDraftId: "gemini",
      currentModel: "n2", currentProvider: antigravity.provider, availableModels: ["gateway"], modelsSource: "configured",
      conversationDrafts: {
        gemini: {
          id: "gemini", workspaceRoot: "", bindWorkspace: false, appMode: "cowork", permissionMode: "confirm",
          permissionEdited: false, modelSelection: { mode: "default" }, selectionLoading: false, selectionError: null,
          officialAccount: account,
          modelProjection: {
            current_model: "gateway", model: "gateway", provider: "custom", available_models: ["gateway"], models_source: "configured",
            available_permission_modes: ["confirm"], config_version: "1", config_cwd: "", feature_flags: {}, composer_commands: [],
          },
        },
      },
    });
    const mounted = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "模型与推理强度：Gemini Neon，极高" }));
    const control = reasoningControl();
    const selected = () => useAppStore.getState().conversationDrafts.gemini.officialAccount;
    act(() => control.focus());
    fireEvent.keyDown(control, { key: "ArrowLeft" });
    expect(selected()).toEqual({ ...account, model: "n1" });
    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(control, { key: "ArrowRight" });
    expect(selected()).toEqual(account);
    fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
    expect(screen.getAllByRole("menuitemradio", { name: /Gemini/ }).map(row => row.textContent)).toEqual([
      "Gemini Neon", "Gemini Carbon", "Gemini Helium",
    ]);
    expect(screen.getByRole("menuitemradio", { name: "Gemini Neon" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "gateway" })).toBeTruthy();
    expect(screen.queryByRole("menuitemradio", { name: "n2" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Gemini Carbon" }));
    expect(selected()).toEqual({ ...account, model: "c1" });
    expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("中");
    chooseEffortIndex(2);
    expect(selected()).toEqual({ ...account, model: "c2" });
    mounted.unmount();
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(await screen.findByRole("button", { name: "模型与推理强度：Gemini Carbon，高" })).toBeTruthy();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("persists Gemini tiers as IDs, rolls back rejection and reads the saved binding on remount", async () => {
    const { resetOfficialSelectionCacheForTests } = await import("../hooks/useOfficialAgentSelection");
    wsFixture.sessionId = "gemini-session";
    const writes: unknown[] = [];
    let model = "n3";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/official-agents/conversations/gemini-conv")) {
        if (init?.method === "PATCH" || init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          writes.push({ method: init.method, body });
          if (writes.length === 1) return Response.json({ detail: "Tier unavailable" }, { status: 409 });
          model = body.model;
        }
        return Response.json({
          binding: { connection_id: antigravity.id, provider: antigravity.provider, label: antigravity.name, model },
          models: antigravity.models, connection: antigravity, unavailable_reason: null,
        });
      }
      return url.includes("/api/official-agents")
        ? Response.json({ providers: [], connections: [antigravity] }) : new Response("{}", { status: 404 });
    }));
    try {
      useAppStore.setState({ isStreaming: false, conversationId: "gemini-conv", activeConversationDraftId: null, composerDraftsReady: true });
      const mounted = render(<FooterRow sendState="idle" onSend={() => {}} />);
      const trigger = await screen.findByRole("button", { name: "模型与推理强度：Gemini Neon，中" });
      fireEvent.click(trigger);
      chooseEffortIndex(3);
      const patch = { method: "PATCH", body: { model: "n2", reasoning_effort: null } };
      await waitFor(() => expect(writes).toEqual([patch]));
      await waitFor(() => expect(trigger.getAttribute("aria-label")).toBe("模型与推理强度：Gemini Neon，中"));
      chooseEffortIndex(3);
      await waitFor(() => expect(writes).toEqual([patch, patch]));
      await waitFor(() => expect(reasoningControl().hasAttribute("aria-disabled")).toBe(false));
      expect(trigger.getAttribute("aria-label")).toBe("模型与推理强度：Gemini Neon，极高");
      fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Gemini Helium" }));
      await waitFor(() => expect(trigger.getAttribute("aria-label")).toBe("模型与推理强度：Gemini Helium，极高"));
      expect(writes[2]).toEqual({ method: "PUT", body: { connection_id: antigravity.id, model: "h2", reasoning_effort: null } });
      act(() => useAppStore.setState({ isStreaming: true }));
      expect(reasoningThumb().getAttribute("aria-disabled")).toBe("true");
      fireEvent.keyDown(reasoningControl(), { key: "ArrowLeft" });
      expect(writes).toHaveLength(3);
      mounted.unmount();
      resetOfficialSelectionCacheForTests();
      useAppStore.setState({ isStreaming: false });
      render(<FooterRow sendState="idle" onSend={() => {}} />);
      expect(await screen.findByRole("button", { name: "模型与推理强度：Gemini Helium，极高" })).toBeTruthy();
    } finally {
      wsFixture.sessionId = undefined;
      resetOfficialSelectionCacheForTests();
    }
  });

  it("preserves only the current hidden tier and keeps matching model IDs isolated by connection", async () => {
    const connections = ["primary", "other"].map(id => ({ ...antigravity, id }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ connections, providers: [] })));
    const account = { connectionId: "primary", provider: antigravity.provider, label: antigravity.name, model: "n1" };
    reasoningPreference.enabled = ["low", "medium"];
    useAppStore.setState({
      conversationId: null, composerDraftsReady: true, activeConversationDraftId: "tiers",
      currentModel: account.model, currentProvider: account.provider, availableModels: [],
      conversationDrafts: { tiers: {
        id: "tiers", workspaceRoot: "", bindWorkspace: false, appMode: "cowork", permissionMode: "confirm",
        permissionEdited: false, modelSelection: { mode: "default" }, selectionLoading: false, selectionError: null,
        officialAccount: account,
      } },
    });
    const mounted = render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = await screen.findByRole("button", { name: "模型与推理强度：Gemini Neon，高" });
    fireEvent.click(trigger);
    expect(reasoningThumb().getAttribute("aria-valuenow")).toBe("2");
    const openList = () => fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
    const rows = () => screen.getAllByRole("menuitemradio", { name: /Gemini/ });
    const ids = () => rows().map(row => row.querySelector("[title]")?.getAttribute("title"));
    openList();
    expect(ids()).toEqual(["n1", "c1", "n3", "c1"]);
    expect(rows().filter(item => item.getAttribute("aria-checked") === "true")).toEqual([rows()[0]]);
    fireEvent.click(rows()[0]);
    expect(useAppStore.getState().conversationDrafts.tiers.officialAccount).toBe(account);
    expect(document.activeElement).toBe(reasoningControl());
    fireEvent.keyDown(reasoningControl(), { key: "ArrowLeft" });
    expect(useAppStore.getState().conversationDrafts.tiers.officialAccount?.model).toBe("n3");
    expect(reasoningThumb().getAttribute("aria-valuemax")).toBe("1");
    expect(document.activeElement).toBe(reasoningControl());
    fireEvent.keyDown(reasoningControl(), { key: "ArrowLeft" });
    openList();
    expect(ids()).toEqual(["n4", "c3", "n3", "c1"]);
    reasoningPreference.enabled = [];
    mounted.rerender(<FooterRow sendState="idle" onSend={() => {}} />);
    expect(ids()).toEqual(["n4"]);
    fireEvent.click(rows()[0]);
    expect(document.activeElement).toBe(rows()[0]);
    expect(trigger.getAttribute("aria-label")).toBe("模型与推理强度：Gemini Neon，轻度");
    expect(useAppStore.getState().conversationDrafts.tiers.officialAccount?.model).toBe("n4");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("removes an open tier slider when refreshed discovery adds an ambiguous base model", async () => {
    let models = antigravity.models;
    const connection = { ...antigravity, id: "refresh" };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ connections: [{ ...connection, models }], providers: [] })));
    const account = { connectionId: connection.id, provider: connection.provider, label: connection.name, model: "n4" };
    useAppStore.setState({
      conversationId: null, activeConversationDraftId: "refresh", composerDraftsReady: true,
      currentModel: "n4", currentProvider: antigravity.provider, availableModels: [],
      conversationDrafts: { refresh: {
        id: "refresh", workspaceRoot: "", bindWorkspace: false, appMode: "cowork", permissionMode: "confirm",
        permissionEdited: false, modelSelection: { mode: "default" }, selectionLoading: false, selectionError: null,
        officialAccount: account,
      } },
    });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "模型与推理强度：Gemini Neon，轻度" }));
    const oldControl = reasoningControl();
    const refresh = () => act(() => { window.dispatchEvent(new Event("official-agents:connections-changed")); });
    models = [...models, { id: "base", name: "Gemini Neon" }];
    refresh();
    const current = await screen.findByRole("menuitemradio", { name: "Gemini Neon (Low)" });
    expect(document.activeElement).toBe(current);
    expect(current.getAttribute("aria-checked")).toBe("true");
    expect(screen.getAllByRole("menuitemradio", { name: /Gemini Neon/ })).toHaveLength(5);
    expect(screen.queryByRole("menuitemradio", { name: "n4" })).toBeNull();
    expect(oldControl.isConnected).toBe(false);
    fireEvent.keyDown(oldControl, { key: "ArrowRight" });
    expect(useAppStore.getState().conversationDrafts.refresh.officialAccount).toBe(account);
    models = antigravity.models;
    refresh();
    await waitFor(() => expect(document.activeElement).toBe(reasoningControl()));
    expect(reasoningThumb().getAttribute("aria-valuenow")).toBe("0");
    expect(useAppStore.getState().conversationDrafts.refresh.officialAccount).toBe(account);
  });

  it("uses shared overlay classes for permission menu, marks selection with checkmark only, and supports arrow/escape keys", async () => {
    useAppStore.setState({ permissionMode: "confirm" });
    render(<FooterRow sendState="idle" onSend={() => {}} />);
    const trigger = screen.getByRole("button", { name: "更改权限" });
    fireEvent.click(trigger);

    const menu = document.querySelector<HTMLElement>(".mc-dropdown-menu.composer-picker-menu.composer-permission-menu")!;
    expect(menu).toBeTruthy();
    expect(trigger.parentElement?.contains(menu)).toBe(true);
    expect(menu.style.background).toBe("");
    expect(menu.style.border).toBe("");
    expect(menu.style.padding).toBe("");

    const askOption = screen.getByRole("option", { name: "请求批准" });
    const autoOption = screen.getByRole("option", { name: "帮我批准" });
    const fullOption = screen.getByRole("option", { name: "完全访问权限" });
    expect(askOption.style.background).toBe("");
    expect(fullOption.style.background).toBe("");
    expect(fullOption.getAttribute("data-warning")).toBe("true");
    expect((askOption.querySelector(":scope > svg") as SVGElement).style.visibility).toBe("visible");
    expect((fullOption.querySelector(":scope > svg") as SVGElement).style.visibility).toBe("hidden");

    await waitFor(() => expect(document.activeElement).toBe(askOption));
    fireEvent.keyDown(askOption, { key: "ArrowDown" });
    expect(document.activeElement).toBe(autoOption);
    fireEvent.keyDown(autoOption, { key: "ArrowDown" });
    expect(document.activeElement).toBe(fullOption);
    fireEvent.keyDown(fullOption, { key: "ArrowUp" });
    expect(document.activeElement).toBe(autoOption);
    fireEvent.keyDown(autoOption, { key: "ArrowUp" });
    expect(document.activeElement).toBe(askOption);

    fireEvent.pointerLeave(askOption);
    expect(document.activeElement).toBe(menu);
    expect(screen.getByRole("listbox", { name: "更改权限" })).toBeTruthy();

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "更改权限" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("keeps Code permission choices reachable across a narrow sash and restores focus on Escape", async () => {
    useAppStore.setState({ permissionMode: "confirm" });
    const viewport = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 1440, height: 900 });
    vi.stubGlobal("visualViewport", viewport);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(240);
    const pane = (visible: boolean, colorScheme: string) => <PanelVisibilityContext.Provider value={visible}>
      <CodeSourceThemeContext.Provider value={{ colorScheme }}>
        <div data-source-code-chat="true"><FooterRow sendState="idle" onSend={() => {}} /></div>
      </CodeSourceThemeContext.Provider>
    </PanelVisibilityContext.Provider>;
    const view = render(pane(true, "dark"));
    const trigger = screen.getByRole("button", { name: "更改权限" });
    const bounds = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(1340, 820, 28, 28));
    fireEvent.click(trigger);
    const menu = screen.getByRole("listbox", { name: "更改权限" });
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe("fixed");
    expect([menu.style.left, menu.style.top, menu.style.width]).toEqual(["1114px", "575px", "320px"]);
    expect(menu.style.colorScheme).toBe("dark");
    const ask = screen.getByRole("option", { name: "请求批准" });
    const auto = screen.getByRole("option", { name: "帮我批准" });
    await waitFor(() => expect(document.activeElement).toBe(ask));
    fireEvent.mouseDown(menu.querySelector(".composer-permission-heading")!);
    fireEvent.keyDown(ask, { key: "ArrowDown" });
    expect(document.activeElement).toBe(auto);
    expect(useAppStore.getState().permissionMode).toBe("confirm");
    bounds.mockReturnValue(new DOMRect(52, 35, 28, 28));
    Object.assign(viewport, { width: 300, height: 265, offsetLeft: 20, offsetTop: 10 });
    act(() => { viewport.dispatchEvent(new Event("resize")); });
    expect([menu.style.left, menu.style.top, menu.style.width, menu.style.maxHeight]).toEqual(["30px", "68px", "284px", "201px"]);
    view.rerender(pane(true, "light"));
    expect(screen.getByRole("listbox")).toBe(menu);
    expect(menu.style.colorScheme).toBe("light");
    expect(document.activeElement).toBe(auto);
    fireEvent.keyDown(auto, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(trigger);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "请求批准" })));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(trigger);
    view.rerender(pane(false, "light"));
    expect(screen.queryByRole("listbox")).toBeNull();
    view.rerender(pane(true, "light"));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(useAppStore.getState().permissionMode).toBe("confirm");
  });

  it("retains catalog ids, isolates fallback tiers and guards concurrent tier writes", async () => {
    resetServiceTierStateForTests();
    try {
      expect(normalizeServiceTier("priority")).toBe("priority");
      expect(normalizeServiceTier("FAST")).toBe("FAST");
      expect(normalizeServiceTier("flex")).toBe("flex");
      expect(normalizeServiceTier("default")).toBe("");

      // Fallback tier for unsaved/new draft must not leak into an existing conversation.
      setProjectedServiceTier(null, "fast");
      expect(getServiceTier(null)).toBe("fast");
      expect(getServiceTier("conv-existing")).toBe("");

      // Concurrent out-of-order responses must not overwrite a newer selection.
      let resolveFirst!: (value: unknown) => void;
      let resolveSecond!: (value: unknown) => void;
      vi.mocked(sendClientCommandAwaitResult)
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }) as never)
        .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }) as never);

      const first = applyServiceTierSetting("fast", "conv-race");
      const second = applyServiceTierSetting("flex", "conv-race");
      expect(getServiceTier("conv-race")).toBe("flex");

      resolveSecond({
        type: "command.result",
        command: "turn.settings.update",
        level: "success",
        message: "",
        data: { status: "applied", service_tier: "flex" },
      });
      await second;
      expect(getServiceTier("conv-race")).toBe("flex");

      resolveFirst({
        type: "command.result",
        command: "turn.settings.update",
        level: "success",
        message: "",
        data: { status: "applied", service_tier: "priority" },
      });
      await first;
      expect(getServiceTier("conv-race")).toBe("flex");

      // A real Fast catalog uses the simple header checkbox and preserves priority on the wire.
      useAppStore.setState({
        conversationId: "conv-speed-ui",
        currentProvider: "openai",
        currentProviderId: "openai",
        currentModel: "gpt-5.4",
        availableModels: ["gpt-5.4"],
        availableModelOptions: [{ model: "gpt-5.4", reasoningEffortLevels: [], defaultReasoningEffort: "off",
          serviceTiers: [{ id: "priority", name: "Fast" }] }],
      });
      setProjectedServiceTier("conv-speed-ui", "priority");
      expect(getServiceTier("conv-speed-ui")).toBe("priority");
      render(<FooterRow sendState="idle" onSend={() => {}} />);
      const activeChip = screen.getByRole("button", { name: /关闭 快速 速度档位/ });
      expect(activeChip.getAttribute("data-service-tier")).toBe("priority");
      fireEvent.click(screen.getByRole("button", { name: "5.4" }));
      expect(screen.getByRole("menuitemcheckbox", { name: "启用标准模式" }).getAttribute("aria-checked")).toBe("true");
      expect(screen.queryByRole("radiogroup", { name: "速度档位" })).toBeNull();
    } finally {
      resetServiceTierStateForTests();
    }
  });

  it("restores the project default from the header and omits invented recent configurations", async () => {
    const storageKey = "minicode:recent-model-configs:v1";
    const previous = localStorage.getItem(storageKey);
    try {
      localStorage.setItem(storageKey, JSON.stringify([{ model: "model-a", effort: "low" }]));
      useAppStore.setState({ currentModel: "model-b", modelSelectionMode: "model", effortLevel: "high",
        availableModels: ["model-a", "model-b"], availableModelOptions: [],
        defaultModelSelection: { provider: "openai", model: "model-a", reasoningEffort: "low",
          conversationId: "conv-footer", workingDirectory: useAppStore.getState().workingDirectory },
        runtimeCapabilities: { provider_capabilities: { reasoning_effort: true, reasoning_effort_levels: ["low", "high"] } } });
      render(<FooterRow sendState="idle" onSend={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: /模型与推理强度：/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: "恢复默认" }));
      await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
        { type: "llm.model.set", selection_mode: "default", conversation_id: "conv-footer" }, "model.set"));
      expect(sendClientCommandAwaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: "llm.config.set" }), "effort");
      fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
      expect(screen.queryByTestId("composer-recent-model-configs")).toBeNull();
      expect(screen.getByRole("menuitemradio", { name: "model-a", exact: true })).toBeTruthy();
      expect(screen.getByRole("menuitemradio", { name: "model-b", exact: true })).toBeTruthy();
    } finally {
      if (previous === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, previous);
    }
  });

  it("uses Standard without inventing a Fast, Flex or Ultrafast option when the selected model has no catalog", () => {
    provideServiceTierCatalog([]);
    setProjectedServiceTier("conv-footer", "priority");
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(view.container.querySelector(".composer-model-select")!);
    expect(view.container.querySelector("[data-speed-control]")).toBeNull();
    expect(screen.queryByTestId("composer-service-tier-chip")).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "速度档位" })).toBeNull();
    fireEvent(window, new Event("composer:toggle-fast-mode"));
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(serviceTierOptions([], "en-US")).toEqual([{ value: null, label: "Standard", description: "Default speed", iconKind: null }]);
    expect(resolveModelServiceTiers("other", [], { model: "gpt-5", service_tiers: [{ id: "priority" }] })).toEqual([]);
    expect(resolveModelServiceTiers("gpt-5", [{ model: "gpt-5", serviceTiers: [] }], { model: "gpt-5", service_tiers: [{ id: "priority" }] })).toEqual([]);
  });

  it("opens the real simple header catalog, renders source labels and descriptions, and selects through portalled mouse/focus events", async () => {
    provideServiceTierCatalog([{ id: "priority", name: "Catalog Fast" }, { id: "ultrafast", description: "" },
      { id: "EnterpriseCapacity", name: "Tenant speed", description: "Tenant description" }, { id: "unnamed" }]);
    setProjectedServiceTier("conv-footer", "EnterpriseCapacity");
    const view = render(<LanguageProvider locale="en-US"><FooterRow sendState="idle" onSend={() => {}} /></LanguageProvider>);
    const trigger = view.container.querySelector<HTMLButtonElement>(".composer-model-select")!;
    fireEvent.click(trigger);
    const speed = screen.getByRole("menuitem", { name: "Speed Tenant speed" });
    fireEvent.keyDown(speed, { key: "ArrowRight" });
    const menu = screen.getByRole("menu", { name: "Speed", exact: true });
    expect(menu.style.width).toBe("233px");
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
    expect(items.map(item => item.querySelector(".mc-menu-content")?.textContent)).toEqual([
      "StandardDefault speed", "Fast1.5x speed, more usage", "UltrafastThe fastest available responses for latency-sensitive work",
      "Tenant speedTenant description", "StandardDefault speed",
    ]);
    expect(items.map(item => Boolean(item.querySelector("svg")))).toEqual([false, false, false, true, false]);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "Speed", exact: true })).toBeNull();
    expect(document.activeElement).toBe(speed);
    fireEvent.click(speed);
    const fast = screen.getByRole("menuitem", { name: /^Fast1\.5/ });
    fireEvent.mouseDown(fast); fast.focus(); fireEvent.click(fast);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({ type: "llm.config.set", conversation_id: "conv-footer", service_tier: "priority" }, "llm.config.set"));
    expect(view.container.querySelector(".composer-model-menu")).toBeTruthy();
    expect(screen.queryByRole("menu", { name: "Speed", exact: true })).toBeNull();
    expect(getServiceTier("conv-footer")).toBe("priority");
    fireEvent.click(screen.getByRole("menuitem", { name: "Speed Fast" }));
    const custom = screen.getByRole("menuitem", { name: /^Tenant speedTenant description/ });
    fireEvent.mouseDown(custom); custom.focus(); fireEvent.click(custom);
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith({ type: "llm.config.set", conversation_id: "conv-footer", service_tier: "EnterpriseCapacity" }, "llm.config.set"));
    expect(getServiceTier("conv-footer")).toBe("EnterpriseCapacity");
    fireEvent.click(screen.getByRole("menuitem", { name: "Speed Tenant speed" }));
    fireEvent.keyDown(screen.getAllByRole("menuitem", { name: /^StandardDefault/ })[0], { key: "Escape" });
    expect(view.container.querySelector(".composer-model-menu")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("disables the real Fast toggle while pending and restores Standard after a rejected write", async () => {
    provideServiceTierCatalog([{ id: "priority", name: "Fast" }]);
    let finish!: (result: unknown) => void;
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as never);
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(view.container.querySelector(".composer-model-select")!);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "启用快速模式" }));
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({ type: "llm.config.set", conversation_id: "conv-footer", service_tier: "priority" }, "llm.config.set");
    expect((screen.getByRole("menuitemcheckbox", { name: "启用标准模式" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent(window, new Event("composer:toggle-fast-mode"));
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
    await act(async () => { finish({ level: "error", message: "Catalog rejected" }); });
    expect(getServiceTier("conv-footer")).toBe("");
    expect((screen.getByRole("menuitemcheckbox", { name: "启用快速模式" }) as HTMLButtonElement).disabled).toBe(false);
    expect(pushToast).toHaveBeenCalledWith("Catalog rejected", "error");
  });

  it("rejects a retired catalog gesture through A-to-B-to-A and rechecks catalog ids at selection", async () => {
    provideServiceTierCatalog([{ id: "EnterpriseCapacity", name: "Tenant" }]);
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    const open = () => {
      fireEvent.click(view.container.querySelector(".composer-model-select")!);
      fireEvent.click(screen.getByRole("menuitem", { name: "速度 标准" }));
      return screen.getByRole("menuitem", { name: /^Tenant默认速度/ });
    };
    const retired = open();
    retired.addEventListener("click", () => {
      useAppStore.setState({ conversationId: "other" }); useAppStore.setState({ conversationId: "conv-footer" });
    }, { once: true });
    fireEvent.mouseDown(retired); fireEvent.click(retired);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu", { name: "速度" })).toBeNull();
    const staleCatalog = open();
    staleCatalog.addEventListener("click", () => provideServiceTierCatalog([]), { once: true });
    fireEvent.click(staleCatalog);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(getServiceTier("conv-footer")).toBe("");
  });

  it("keeps a draft catalog selection local across draft switches without creating a conversation or changing the global tier", async () => {
    provideServiceTierCatalog([{ id: "EnterpriseCapacity", name: "Tenant" }]);
    const context = (id: string) => ({ id, workspaceRoot: "C:/speed", bindWorkspace: true, appMode: "cowork" as const,
      permissionMode: "confirm" as const, modelSelection: { mode: "model" as const, model: "gpt-5" } });
    useAppStore.setState({ conversationId: null, activeConversationDraftId: "speed-draft-a", workingDirectory: "C:/speed",
      conversationDrafts: { "speed-draft-a": context("speed-draft-a"), "speed-draft-b": context("speed-draft-b") } });
    setProjectedServiceTier(null, "priority");
    setDraftExtendedOptions("speed-draft-b", { serviceTier: "" });
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(view.container.querySelector(".composer-model-select")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "速度 标准" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Tenant默认速度/ }));
    await act(async () => {});
    expect(getDraftExtendedOptions("speed-draft-a")?.serviceTier).toBe("EnterpriseCapacity");
    expect(getServiceTier(null)).toBe("priority");
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ activeConversationDraftId: "speed-draft-b" }));
    expect(screen.queryByTestId("composer-service-tier-chip")).toBeNull();
    act(() => useAppStore.setState({ activeConversationDraftId: "speed-draft-a" }));
    expect(screen.getByTestId("composer-service-tier-chip").textContent).toBe("Tenant");
    expect(selectedServiceTier([{ id: "priority", name: "Fast" }], "fast")?.id).toBe("priority");
    expect(selectedServiceTier([{ id: "FAST" }], "FAST")?.id).toBe("FAST");
  });

  it("projects the real catalog through llm.model.updated while ignoring a different conversation", () => {
    useAppStore.setState({ activeConversationDraftId: null });
    const catalog = [{ id: "EnterpriseCapacity", name: "Tenant", description: "Real catalog" }];
    const buffers = { textStreamBuffer: { destroy: vi.fn() }, thinkingStreamBuffer: { destroy: vi.fn() } } as Parameters<typeof handleSessionEvent>[1];
    const event = { type: "llm.model.updated" as const, conversation_id: "conv-footer", model: "gpt-5", service_tier: "EnterpriseCapacity",
      available_model_options: [{ model: "gpt-5", reasoning_effort_levels: [], default_reasoning_effort: "off", service_tiers: catalog, default_service_tier: "EnterpriseCapacity" }] };
    expect(handleSessionEvent(event, buffers)).toBe(true);
    expect(useAppStore.getState().availableModelOptions[0]).toMatchObject({ serviceTiers: catalog, defaultServiceTier: "EnterpriseCapacity" });
    expect(getServiceTier("conv-footer")).toBe("EnterpriseCapacity");
    expect(handleSessionEvent({ ...event, conversation_id: "other", available_model_options: [], service_tier: null }, buffers)).toBe(true);
    expect(useAppStore.getState().availableModelOptions[0]?.serviceTiers).toEqual(catalog);
    expect(getServiceTier("conv-footer")).toBe("EnterpriseCapacity");
  });

  it("keeps a pending speed result on its original conversation when navigation moves to another owner", async () => {
    provideServiceTierCatalog([{ id: "priority", name: "Fast" }]);
    let finish!: (result: unknown) => void;
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as never);
    const view = render(<FooterRow sendState="idle" onSend={() => {}} />);
    fireEvent.click(view.container.querySelector(".composer-model-select")!);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "启用快速模式" }));
    act(() => useAppStore.setState({ conversationId: "other" }));
    expect(screen.queryByTestId("composer-service-tier-chip")).toBeNull();
    await act(async () => { finish({ level: "success", data: { service_tier: "priority" } }); });
    expect(getServiceTier("conv-footer")).toBe("priority");
    expect(getServiceTier("other")).toBe("");
    expect(screen.queryByTestId("composer-service-tier-chip")).toBeNull();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("applies the configured context window override in the shared usage ring", async () => {
    const { UsageRing } = await import("../shell/UsageRing");
    useAppStore.getState().setWorkbenchPreferences({
      showCustomPermissions: false,
      agentContextWindowOverride: null,
      agentAutoCompactLimitOverride: null,
    });
    try {
      // UsageRing consumes agentContextWindowOverride (50000 / 100000 -> 50% instead of 50000 / 200000 -> 25%)
      act(() => useAppStore.getState().setWorkbenchPreferences({
        agentContextWindowOverride: 100_000,
        agentAutoCompactLimitOverride: 40_000,
      }));
      const ringView = render(<UsageRing contextUsage={{ used: 50_000, limit: 200_000 }} />);
      const indicator = ringView.getByRole("img", { name: /上下文占用：50%/ });
      expect(indicator).toBeTruthy();
      ringView.unmount();
    } finally {
      useAppStore.getState().setWorkbenchPreferences({
        showCustomPermissions: false,
        agentContextWindowOverride: null,
        agentAutoCompactLimitOverride: null,
      });
      useAppStore.setState({ settingsOpen: false });
    }
  });

  it("AUDIT261205-FE-028: rolls back official account reasoning effort on PATCH failure, allows immediate retry, and disables/blocks changes while streaming", async () => {
    const { resetOfficialSelectionCacheForTests } = await import("../hooks/useOfficialAgentSelection");
    resetOfficialSelectionCacheForTests();
    wsFixture.sessionId = "footer-official-sess-1";
    let authoritativeEffort = "low";
    let patchCalls = 0;
    let rejectNextPatch = true;

    const makeSnapshot = () => ({
      binding: {
        connection_id: "conn-codex",
        provider: "codex",
        label: "Codex",
        model: "gpt-5.4",
        reasoning_effort: authoritativeEffort,
      },
      models: [
        { id: "gpt-5.4", name: "GPT-5.4", reasoning_efforts: ["low", "medium", "high"], default_reasoning_effort: "medium" },
      ],
      connection: { id: "conn-codex", name: "Codex", enabled: true, can_run: true, state: "ready" },
      unavailable_reason: null,
    });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/official-agents/conversations/conv-official-fe028")) {
        if (method === "PATCH") {
          patchCalls += 1;
          const body = JSON.parse(String(init?.body || "{}")) as { reasoning_effort?: string };
          if (rejectNextPatch) {
            rejectNextPatch = false;
            return new Response(JSON.stringify({ detail: "Official agent update rejected" }), { status: 409 });
          }
          authoritativeEffort = body.reasoning_effort ?? authoritativeEffort;
          return new Response(JSON.stringify(makeSnapshot()), { status: 200 });
        }
        return new Response(JSON.stringify(makeSnapshot()), { status: 200 });
      }
      if (url.includes("/api/official-agents")) {
        return new Response(JSON.stringify({
          providers: [{ id: "codex", name: "Codex", login_mode: "browser" }],
          connections: [{
            id: "conn-codex", provider: "codex", name: "Codex", binary_path: "codex",
            enabled: true, can_run: true, state: "ready", runtime: { available: true },
            auth: { status: "signed_in" },
            models: [{ id: "gpt-5.4", name: "GPT-5.4", reasoning_efforts: ["low", "medium", "high"], default_reasoning_effort: "medium" }],
          }],
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }));

    try {
      useAppStore.setState({
        isConnected: true,
        isStreaming: false,
        conversationId: "conv-official-fe028",
        activeConversationDraftId: null,
        pendingConversationSwitchId: null,
        composerDraftsReady: true,
      });

      render(<FooterRow sendState="idle" onSend={() => {}} />);

      // Wait for official selection binding (5.4 + 轻度) to hydrate
      const trigger = await screen.findByRole("button", { name: /模型与推理强度：5\.4，轻度/ });
      fireEvent.click(trigger);

      // 1) Move slider to index 2 ("high"), PATCH returns 409 -> UI immediately rolls back to "low" (0)!
      const slider = reasoningThumb();
      expect(slider.getAttribute("aria-valuenow")).toBe("0");
      chooseEffortIndex(2);
      fireEvent.pointerUp(slider);

      await waitFor(() => expect(patchCalls).toBe(1));
      await waitFor(() => expect(screen.getByRole("button", { name: /模型与推理强度：5\.4，轻度/ })).toBeTruthy());
      expect(screen.queryByRole("button", { name: /模型与推理强度：5\.4，高/ })).toBeNull();
      expect(reasoningThumb().getAttribute("aria-valuenow")).toBe("0");

      // 2) Retrying index 2 ("high") is NOT skipped as duplicate, fires 2nd PATCH and commits "高"
      chooseEffortIndex(2);
      fireEvent.pointerUp(reasoningThumb());
      await waitFor(() => expect(patchCalls).toBe(2));
      await waitFor(() => expect(screen.getByRole("button", { name: /模型与推理强度：5\.4，高/ })).toBeTruthy());
      expect(reasoningThumb().getAttribute("aria-valuenow")).toBe("2");

      // 3) While streaming: effort control is disabled and step shortcut does NOT fake a new effort or PATCH
      act(() => useAppStore.setState({ isStreaming: true }));
      expect(reasoningThumb().getAttribute("aria-disabled")).toBe("true");
      expect(document.querySelector(".composer-effort-control")?.getAttribute("data-disabled")).toBe("true");

      act(() => {
        window.dispatchEvent(new CustomEvent("composer:step-reasoning-effort", { detail: { direction: -1, wrap: false } }));
      });
      await act(async () => {});
      expect(patchCalls).toBe(2);
      expect(screen.getByRole("button", { name: /模型与推理强度：5\.4，高/ })).toBeTruthy();
    } finally {
      wsFixture.sessionId = undefined;
      resetOfficialSelectionCacheForTests();
      vi.unstubAllGlobals();
    }
  });

  it("uses singular Reset to default label in en-US matching webview.asar composer.modelPicker.resetToDefault", () => {
    useAppStore.setState({
      currentModel: "model-b", modelSelectionMode: "model", effortLevel: "high",
      availableModels: ["model-a", "model-b"], availableModelOptions: [],
      defaultModelSelection: {
        provider: "openai", model: "model-a", reasoningEffort: "low",
        conversationId: "conv-footer", workingDirectory: useAppStore.getState().workingDirectory,
      },
      runtimeCapabilities: { provider_capabilities: { reasoning_effort: true, reasoning_effort_levels: ["low", "high"] } },
    });
    render(<LanguageProvider locale="en-US"><FooterRow sendState="idle" onSend={() => {}} /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: /Model and reasoning effort:/ }));
    const reset = screen.getByRole("menuitem", { name: "Reset to default" });
    expect(reset.getAttribute("title")).toBe("Reset to default");
    expect(screen.queryByRole("menuitem", { name: "Reset to defaults" })).toBeNull();
  });

  it("cycles Tab from the effort slider thumb inside ModelPickerMenu matching webview.asar 970205", () => {
    useAppStore.setState({
      currentModel: "model-b", modelSelectionMode: "model", effortLevel: "high",
      availableModels: ["model-a", "model-b"], availableModelOptions: [],
      defaultModelSelection: {
        provider: "openai", model: "model-a", reasoningEffort: "low",
        conversationId: "conv-footer", workingDirectory: useAppStore.getState().workingDirectory,
      },
      runtimeCapabilities: { provider_capabilities: { reasoning_effort: true, reasoning_effort_levels: ["low", "high"] } },
    });
    render(<LanguageProvider locale="en-US"><FooterRow sendState="idle" onSend={() => {}} /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: /Model and reasoning effort:/ }));
    const thumb = document.querySelector<HTMLElement>('[role="slider"]')!;
    thumb.focus();
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    thumb.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(thumb);
    expect(screen.getByRole("menu", { name: "Model and reasoning effort" }).contains(document.activeElement)).toBe(true);
  });

  it("shows upstream guardianApproval.disabledDescription when Approve for me is disallowed", () => {
    useAppStore.setState({
      permissionMode: "confirm",
      runtimeCapabilities: { permission: { available_modes: ["confirm", "bypass"] } },
    });
    render(<LanguageProvider locale="en-US"><FooterRow sendState="idle" onSend={() => {}} /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Change permissions" }));
    const autoOption = screen.getByRole("option", { name: "Approve for me" }) as HTMLButtonElement;
    expect(autoOption.disabled).toBe(true);
    expect(autoOption.textContent).toContain("Requires default sandboxed permissions in this workspace");
  });

  it("orders Antigravity 1.6.4 canonical model efforts canonically, hides raw English effort subtitles, and opens slider with default effort", async () => {
    const { resetOfficialSelectionCacheForTests } = await import("../hooks/useOfficialAgentSelection");
    resetOfficialSelectionCacheForTests();
    wsFixture.sessionId = "footer-ag-164-sess";
    let boundModel = "gemini-4-neon";
    let boundEffort: string | null = "high";
    const agModels = [
      {
        id: "gemini-4-neon",
        name: "Gemini Neon",
        reasoning_efforts: ["high", "low", "xhigh", "medium"],
        default_reasoning_effort: "high",
      },
      {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        reasoning_efforts: ["high", "low", "medium"],
        default_reasoning_effort: "medium",
      },
    ];
    const makeSnapshot = () => ({
      binding: {
        connection_id: "conn-ag",
        provider: "antigravity",
        label: "Antigravity",
        model: boundModel,
        ...(boundEffort ? { reasoning_effort: boundEffort } : {}),
      },
      models: agModels,
      connection: { id: "conn-ag", name: "Antigravity", enabled: true, can_run: true, state: "ready" },
      unavailable_reason: null,
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/official-agents/conversations/conv-ag-164")) {
        if (method === "PATCH" || method === "PUT") {
          const body = JSON.parse(String(init?.body || "{}")) as { model?: string; reasoning_effort?: string | null };
          if (body.model !== undefined) boundModel = body.model;
          if ("reasoning_effort" in body) boundEffort = body.reasoning_effort ?? null;
          return new Response(JSON.stringify(makeSnapshot()), { status: 200 });
        }
        return new Response(JSON.stringify(makeSnapshot()), { status: 200 });
      }
      if (url.includes("/api/official-agents")) {
        return new Response(JSON.stringify({
          providers: [{ id: "antigravity", name: "Antigravity", login_mode: "browser" }],
          connections: [{
            id: "conn-ag", provider: "antigravity", name: "Antigravity", binary_path: "agy",
            enabled: true, can_run: true, state: "ready", runtime: { available: true },
            auth: { status: "signed_in" },
            models: agModels,
          }],
        }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }));
    try {
      useAppStore.setState({
        isConnected: true,
        isStreaming: false,
        conversationId: "conv-ag-164",
        activeConversationDraftId: null,
        pendingConversationSwitchId: null,
        composerDraftsReady: true,
      });
      render(<FooterRow sendState="idle" onSend={() => {}} />);
      const trigger = await screen.findByRole("button", { name: /模型与推理强度：Gemini Neon，高/ });
      fireEvent.click(trigger);
      // Canonical order: low(0), medium(1), high(2), xhigh(3)
      const slider = reasoningThumb();
      expect(slider.getAttribute("aria-valuemin")).toBe("0");
      expect(slider.getAttribute("aria-valuemax")).toBe("3");
      expect(slider.getAttribute("aria-valuenow")).toBe("2");
      expect(slider.getAttribute("aria-valuetext")).toBe("高");
      // Open model list: no raw English "high · low · xhigh · medium" subtitle
      fireEvent.click(screen.getByRole("menuitem", { name: "选择模型" }));
      const opusOption = await screen.findByRole("menuitemradio", { name: /Claude Opus 5\.5/ });
      expect(document.body.textContent).not.toContain("high · low");
      expect(document.body.textContent).not.toContain("low · medium · high");
      // Switch to Claude Opus 5.5 -> selects its default_reasoning_effort ("medium") and returns to slider
      fireEvent.click(opusOption);
      await waitFor(() => expect(screen.getByRole("button", { name: /模型与推理强度：Claude Opus 5\.5，中/ })).toBeTruthy());
      expect(reasoningThumb().getAttribute("aria-valuenow")).toBe("1");
      expect(reasoningThumb().getAttribute("aria-valuetext")).toBe("中");
      expect(document.querySelector(".composer-model-views")?.getAttribute("data-view")).toBe("simple");
    } finally {
      wsFixture.sessionId = undefined;
      resetOfficialSelectionCacheForTests();
      vi.unstubAllGlobals();
    }
  });
});
