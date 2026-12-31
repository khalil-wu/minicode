/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } from "../composer/queued-message-undo";
import { registerWebSocketSender, resetPendingCommandResultsForTests } from "../protocol/ws-outbox";
import { handleCommandResultEvent } from "./command-result-events";
import * as dialogService from "../overlays/DialogService";
import { ChatContextCard, resetSummaryAutoCollapseStateForTests } from "./ChatContextCard";
import { collectConversationResourceProvenance } from "./conversation-sources";
import * as attachmentPreview from "./open-attachment-preview";
import { hydrateMessages } from "./transcript-hydration";
import * as desktopRuntime from "../desktop/runtime";
import type { EmbeddedBrowserState } from "../desktop/runtime";
import * as protocolApi from "../protocol/api";
import * as conversationResources from "../protocol/conversation-resources";
import * as toastContainer from "../overlays/ToastContainer";
import { readFileWorkspacePreview } from "../protocol/file-workspace";
import { ActivityTab } from "../shell/tabs/ActivityTab";

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ sessionId: "session-context-image" }),
}));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

describe("ChatContextCard", () => {
  it("does not present native guest navigation commands as newly discovered browser pages", async () => {
    let publish!: (event: EmbeddedBrowserState) => void;
    vi.spyOn(desktopRuntime, "isDesktop").mockReturnValue(true);
    vi.spyOn(desktopRuntime, "embeddedBrowserList").mockResolvedValue([]);
    vi.spyOn(desktopRuntime, "onEmbeddedBrowserEvent").mockImplementation(listener => { publish = listener; return () => {}; });
    render(<ChatContextCard />);
    await waitFor(() => expect(desktopRuntime.embeddedBrowserList).toHaveBeenCalledWith("conv-active"));
    const command: EmbeddedBrowserState = { id: "command-native", conversationId: "conv-active", type: "numbered-shortcut", title: "Command is not a browser page", url: "https://source.example/", loading: false, canGoBack: false, canGoForward: false,
      numberedShortcut: { target: "tabs", index: 1 } };
    act(() => publish(command));
    act(() => publish({ ...command, type: "bookmark-page" }));
    act(() => publish({ ...command, type: "toggle-annotation-mode" }));
    act(() => publish({ ...command, type: "external-link-request", requestedUrl: "https://destination.example/" }));
    expect(screen.queryByText("Command is not a browser page")).toBeNull();
  });

  it("rejects browser-list results from the previous context-card owner", async () => {
    let finishOld!: (targets: EmbeddedBrowserState[]) => void;
    const old = new Promise<EmbeddedBrowserState[]>((resolve) => { finishOld = resolve; });
    const target: EmbeddedBrowserState = { id: "native-new", conversationId: "conv-new", type: "updated", url: "https://new.example/", title: "New owner page", loading: false, canGoBack: false, canGoForward: false };
    vi.spyOn(desktopRuntime, "isDesktop").mockReturnValue(true);
    vi.spyOn(desktopRuntime, "embeddedBrowserList").mockImplementation((owner) => owner === "conv-active" ? old : Promise.resolve([target]));
    vi.spyOn(desktopRuntime, "onEmbeddedBrowserEvent").mockReturnValue(vi.fn());
    const activate = vi.spyOn(desktopRuntime, "embeddedBrowserActivate").mockResolvedValue(null);
    render(<ChatContextCard />);
    act(() => useAppStore.setState({ conversationId: "conv-new" }));
    await screen.findByText("New owner page");
    await act(async () => finishOld([{ ...target, id: "native-old", conversationId: "conv-active", title: "Old owner page" }]));
    expect(screen.queryByText("Old owner page")).toBeNull();
    fireEvent.click(screen.getByText("New owner page"));
    expect(activate).toHaveBeenCalledWith("conv-new", "native-new");
  });
  beforeEach(() => {
    resetSummaryAutoCollapseStateForTests();
    localStorage.removeItem("minicode.thread-summary-panel-section-expanded-outputs");
    localStorage.removeItem("minicode.thread-summary-panel-section-expanded-sources");
    localStorage.removeItem("minicode.thread-summary-panel-section-expanded-background-subagents");
    localStorage.removeItem("minicode.thread-summary-panel-section-expanded-background-tasks");
    useAppStore.setState({
      conversations: [{ id: "conv-active", title: "Active", updatedAt: "", executionCwd: "C:\\Desktop\\MiniCode", workspaceRoot: "C:\\Desktop\\MiniCode" }],
      conversationHistoryPages: {}, conversationInventoryInstanceId: null, conversationInventoryRevision: 0,
      sideChats: {}, activeSideChatId: null, sideChatOpen: false,
      conversationStreaming: {}, pendingConversationSwitchId: null, pendingConversationCreateId: null,
      appMode: "cowork",
      contextCardCollapsed: false,
      contextCardPinned: false,
      compactPanel: null,
      defaultTerminalLocation: "bottom",
      conversationId: "conv-active",
      messages: [{
        id: "user-1",
        role: "user",
        content: "[Layout guide](https://docs.example.com/layout)",
        timestamp: 1,
        artifacts: [],
        attachmentRefs: [{
          id: "source-image",
          name: "layout-reference.png",
          kind: "image",
          mediaType: "image/png",
          sizeBytes: 128,
        }],
        citations: [{
          source: "https://docs.example.com/layout",
          url: "https://docs.example.com/layout",
          title: "Layout guide",
          range: [0, 0],
        }],
      }],
      workingDirectory: "C:\\Desktop\\MiniCode",
      workspaceGit: { branch: "codex/ui-polish", isWorktree: false, currentPath: "C:\\Desktop\\MiniCode" },
      gitChanges: {
        workingTree: [{ path: "src/app.ts", additions: 2, deletions: 1 }],
        staged: [],
        untracked: ["src/new.ts"],
        loading: false,
      },
      subagents: [{
        id: "subagent-layout",
        role: "reviewer",
        status: "running",
        objective: "Audit layout",
      }],
      focusedSubagentId: null,
      focusedBackgroundCommand: null,
      backgroundTasks: [{ id: "bg-1", command: "npm test", status: "running", timestamp: 1, conversationId: "conv-active" }],
      terminalSessions: [],
      rightStackTab: "tasks",
      rightPanelOpen: false,
      isConnected: false,
      turnDiffs: {},
    });
  });

  afterEach(() => {
    cleanup();
    resetQueuedMessageHistoryForTests();
    registerWebSocketSender(null);
    resetPendingCommandResultsForTests();
    vi.useRealTimers(); vi.restoreAllMocks();
  });

  it("removes a closed browser target from the summary while retaining targets owned by this conversation", async () => {
    let onBrowserEvent!: (event: EmbeddedBrowserState) => void;
    const first: EmbeddedBrowserState = { id: "page-one", conversationId: "conv-active", type: "updated", url: "https://one.example/", title: "First preview", loading: false, canGoBack: false, canGoForward: false };
    const second = { ...first, id: "page-two", url: "https://two.example/", title: "Second preview" };
    vi.spyOn(desktopRuntime, "isDesktop").mockReturnValue(true);
    vi.spyOn(desktopRuntime, "embeddedBrowserList").mockResolvedValue([first, second]);
    vi.spyOn(desktopRuntime, "onEmbeddedBrowserEvent").mockImplementation((callback) => { onBrowserEvent = callback; return vi.fn(); });
    render(<ChatContextCard />);
    await screen.findByText("First preview");
    act(() => onBrowserEvent({ ...first, conversationId: "conv-other", type: "closed", url: "" }));
    expect(screen.getByText("First preview")).toBeTruthy();
    act(() => onBrowserEvent({ ...first, type: "closed", url: "" }));
    await waitFor(() => expect(screen.queryByText("First preview")).toBeNull());
    expect(screen.getByText("Second preview")).toBeTruthy();
  });

  it("summarizes failed, stopped, waiting and completed agents truthfully", () => {
    useAppStore.setState({ subagents: [
      { id: "running", role: "explore", status: "running", objective: "检查代码" },
      { id: "failed", role: "explore", status: "error", objective: "检查样式" },
      { id: "stopped", role: "explore", status: "cancelled", terminationInitiator: "user" },
      { id: "waiting", role: "explore", status: "blocked", blockedBy: ["build"] },
      { id: "done", role: "explore", status: "done" },
    ] });
    render(<ChatContextCard />);
    expect(screen.getByRole("button", { name: "1 失败 · 1 已停止 · 1 运行中 · 1 等待中 · 1 已完成" })).toBeTruthy();
    expect(screen.queryByText("4 个运行中")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 检查样式" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("failed");
    expect(useAppStore.getState().rightStackTab).toBe("subagents");
  });

  it("keeps assistant text deltas out of the summary and responds to admitted resources", () => {
    useAppStore.setState(state => ({ messages: [...state.messages, {
      id: "assistant-stream", role: "assistant", content: "Working", timestamp: 2, isStreaming: true,
    }] }));
    const onRender = vi.fn();
    render(<Profiler id="context" onRender={onRender}><ChatContextCard /></Profiler>);
    onRender.mockClear();
    act(() => useAppStore.setState(state => ({ messages: state.messages.map(message => message.role === "assistant"
      ? { ...message, content: message.content + " next" } : message) })));
    expect(onRender).not.toHaveBeenCalled();
    act(() => useAppStore.setState(state => ({ messages: [...state.messages, {
      id: "user-new-source", role: "user", timestamp: 3, content: "[New source](https://example.com/new)",
    }] })));
    expect(screen.getByText("New source")).toBeTruthy();
    expect(onRender).toHaveBeenCalled();
  });

  it("renders a focused context summary without a default workspace header", () => {
    const { container } = render(<ChatContextCard />);

    expect(screen.getByRole("dialog", { name: "工作区上下文摘要" })).toBeTruthy();
    expect(container.querySelector(".mc-chat-context-card-header")).toBeNull();
    expect(screen.queryByText("附件")).toBeNull();
    expect(screen.getByRole("region", { name: "来源摘要" })).toBeTruthy();
    expect(screen.getByText("layout-reference.png")).toBeTruthy();
    expect(screen.getByText("Layout guide")).toBeTruthy();
    expect(screen.getByText("后台任务")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看工作区：MiniCode" })).toBeNull();
    expect(screen.queryByRole("button", { name: "摘要操作" })).toBeNull();
    expect(container.querySelector('.brand-icon-remote')).toBeNull();
    expect(screen.getByRole('button', { name: '打开来源：Layout guide' }).querySelector('svg')).toBeTruthy();
  });

  it("does not create summary content from the workspace path alone", () => {
    useAppStore.setState({ conversationId: null, workspaceGit: null, messages: [], subagents: [], backgroundTasks: [], workingDirectory: "/Volumes/D/MiniCode" });
    const { container } = render(<ChatContextCard />);
    expect(useAppStore.getState().workingDirectory).toBe("/Volumes/D/MiniCode");
    expect(container.firstChild).toBeNull();
  });

  it("closes the summary without leaving a second toolbar glyph in Cowork", () => {
    render(<ChatContextCard />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(useAppStore.getState().contextCardCollapsed).toBe(true);
    expect(screen.queryByRole("dialog", { name: "工作区上下文摘要" })).toBeNull();
    expect(screen.queryByRole("button", { name: "展开上下文卡片" })).toBeNull();
    act(() => useAppStore.getState().setContextCardCollapsed(false));
    expect(screen.getByText("layout-reference.png")).toBeTruthy();
    expect(screen.getByText("Layout guide")).toBeTruthy();
  });

  it("makes the exiting card inert and restores the same surface on a rapid reopen", async () => {
    useAppStore.setState({ reducedMotion: false });
    const { container } = render(<ChatContextCard />);
    const card = screen.getByRole("dialog", { name: "工作区上下文摘要" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(card.getAttribute("aria-hidden")).toBe("true");
    expect(card.hasAttribute("inert")).toBe(true);
    expect(card.dataset.state).toBe("hidden");
    act(() => useAppStore.getState().setContextCardCollapsed(false));
    expect(screen.getByRole("dialog", { name: "工作区上下文摘要" })).toBe(card);
    expect(card.hasAttribute("inert")).toBe(false);
    expect(card.dataset.state).toBe("visible");
    expect(container.querySelectorAll(".mc-chat-context-card")).toHaveLength(1);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(container.querySelector(".mc-chat-context-card")).toBeNull(), { timeout: 2000 });
  });

  it("removes the summary with reduced motion without changing its saved pin choice or draft", async () => {
    useAppStore.setState({ reducedMotion: true, contextCardPinned: true, draft: "Keep the summary draft" });
    const { container } = render(<ChatContextCard displayMode="gutter" />);
    act(() => useAppStore.getState().setContextCardCollapsed(true));
    await waitFor(() => expect(container.querySelector(".mc-chat-context-card")).toBeNull());
    expect(useAppStore.getState()).toMatchObject({ contextCardPinned: true, draft: "Keep the summary draft" });
  });

  it("leaves the chat summary closed without an overlapping floating glyph", () => {
    useAppStore.setState({ appMode: "chat", contextCardCollapsed: true });
    render(<ChatContextCard />);
    expect(screen.queryByRole("button", { name: "展开上下文卡片" })).toBeNull();
    act(() => useAppStore.getState().setContextCardCollapsed(false));
    expect(useAppStore.getState().contextCardCollapsed).toBe(false);
    expect(screen.getByRole("dialog", { name: "工作区上下文摘要" }).getAttribute("data-collapsed")).toBe("false");
    expect(screen.getByText("来源").closest(".mc-chat-context-card-body")?.hidden).toBe(false);
  });

  it("does not turn a citation-only document into an admitted source", () => {
    const messages = [{ id: "assistant-document", role: "assistant" as const, content: "Document-cited answer", timestamp: 1,
      citations: [{ source: "anthropic:document:abc123", title: "Architecture notes", label: "Pages 2–3",
        locationType: "page_location", providerNative: true, range: [2, 3] as [number, number] }] }];
    useAppStore.setState({ messages, subagents: [], backgroundTasks: [], terminalSessions: [] });
    const original = JSON.stringify(messages);
    render(<ChatContextCard />);
    expect(screen.queryByRole("region", { name: "来源摘要" })).toBeNull();
    expect(screen.queryByText("Architecture notes")).toBeNull();
    expect(JSON.stringify(useAppStore.getState().messages)).toBe(original);
  });

  it("opens a genuine generated image in its owner preview", () => {
    const preview = vi.spyOn(attachmentPreview, "openArtifactPreview").mockResolvedValue(undefined);
    useAppStore.setState({ messages: [{ id: "assistant-image", role: "assistant", content: "图像已经生成好了。", timestamp: 1,
      artifacts: [{ artifactId: "generated-image-1", kind: "image", summary: "生成的猫咪图片", mediaType: "image/png",
        url: "data:image/png;base64,iVBORw0KGgo=", source: "image_generation" }] }], subagents: [], backgroundTasks: [] });
    const { container } = render(<ChatContextCard />);
    expect(screen.getByText("生成的图像")).toBeTruthy();
    expect(container.querySelector('.mc-chat-context-source img')?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    fireEvent.click(screen.getByRole("button", { name: "查看生成文件：生成的猫咪图片" }));
    expect(preview).toHaveBeenCalledWith({ artifactId: "generated-image-1", name: "生成的猫咪图片", mediaType: "image/png",
      kind: "image", conversationId: "conv-active", summary: "生成的猫咪图片" });
  });

  it("restores a cold-history generated image thumbnail from its signed artifact resource", () => {
    useAppStore.setState({
      isConnected: true,
      messages: [{
        id: "assistant-history-image",
        role: "assistant",
        content: "历史图片",
        timestamp: 1,
        artifacts: [{
          artifactId: "generated-history-image",
          source: "image_generation",
          kind: "image",
          summary: "历史猫咪图片",
          mediaType: "image/png",
        }],
      }],
      subagents: [],
      backgroundTasks: [],
    });

    const { container } = render(<ChatContextCard />);
    const src = container.querySelector('.mc-chat-context-source img')?.getAttribute("src") || "";

    expect(src).toContain("/api/artifacts/raw");
    expect(src).toContain("artifact_id=generated-history-image");
    expect(src).toContain("session_id=session-context-image");
    expect(src).toContain("conversation_id=conv-active");
  });

  it("restores an uploaded image thumbnail from its signed attachment resource", () => {
    useAppStore.setState({
      isConnected: true,
      messages: [{
        id: "user-history-upload",
        role: "user",
        content: "参考这张图片",
        timestamp: 1,
        attachmentRefs: [{
          id: "uploaded-history-image",
          artifactId: "uploaded-history-image",
          name: "参考图.png",
          kind: "image",
          mediaType: "image/png",
          sizeBytes: 128,
          inputSource: "upload",
        }],
      }],
      subagents: [],
      backgroundTasks: [],
    });

    const { container } = render(<ChatContextCard />);
    const src = container.querySelector('.mc-chat-context-source img')?.getAttribute("src") || "";

    expect(src).toContain("/api/attachments/raw");
    expect(src).toContain("artifact_id=uploaded-history-image");
    expect(src).toContain("session_id=session-context-image");
    expect(src).toContain("conversation_id=conv-active");
  });

  it("keeps an ordinary browser screenshot in its tool record", () => {
    useAppStore.setState({
      isConnected: true,
      messages: [{
        id: "assistant-legacy-browser-shot",
        role: "assistant",
        content: "已截取页面。",
        timestamp: 1,
        artifacts: [],
        toolCalls: [{
          id: "browser-shot-call",
          name: "browser_control",
          args: { action: "screenshot" },
          status: "success",
          resultKind: "browser",
          activityKind: "browser",
          artifactId: "legacy-browser-shot",
          artifactMediaType: "image/png",
          summary: "Browser screenshot",
          startedAt: 1,
          finishedAt: 2,
        }],
      } as never],
      subagents: [],
      backgroundTasks: [],
    });

    render(<ChatContextCard />);
    expect(screen.queryByRole("region", { name: "输出内容摘要" })).toBeNull();
    expect(useAppStore.getState().messages[0].toolCalls?.[0].artifactId).toBe("legacy-browser-shot");
  });

  it("keeps an unclassified sparse artifact out of outputs", () => {
    useAppStore.setState({
      isConnected: true,
      messages: [{
        id: "assistant-sparse-browser-shot",
        role: "assistant",
        content: "截图完成。",
        timestamp: 1,
        artifacts: [{
          artifactId: "sparse-browser-shot",
          kind: "image",
          summary: "生成图片",
        }],
        blocks: [{
          type: "tool_call",
          record: {
            id: "sparse-browser-call",
            name: "browser_control",
            args: { action: "screenshot" },
            status: "success",
            resultKind: "browser",
            activityKind: "browser",
            artifactId: "sparse-browser-shot",
            artifactMediaType: "image/webp",
            summary: "页面截图",
            startedAt: 1,
            finishedAt: 2,
          },
        }],
      }],
      subagents: [],
      backgroundTasks: [],
    });

    render(<ChatContextCard />);
    expect(screen.queryByRole("region", { name: "输出内容摘要" })).toBeNull();
    expect(useAppStore.getState().messages[0].artifacts?.[0].artifactId).toBe("sparse-browser-shot");
  });

  it("keeps uploaded attachments and generated artifacts in separate identity domains", () => {
    const groups = collectConversationResourceProvenance([
      { id: "user-shared-id", role: "user", content: "输入", timestamp: 1,
        attachmentRefs: [{ id: "upload-reference", artifactId: "shared-resource-id", name: "输入参考图.png", kind: "image", mediaType: "image/png" }] },
      { id: "assistant-shared-id", role: "assistant", content: "输出", timestamp: 2,
        artifacts: [{ artifactId: "shared-resource-id", kind: "image", summary: "生成结果图", mediaType: "image/png", source: "image_generation" }] },
    ], { conversationId: "conv-owner" });
    expect(groups.sources).toHaveLength(1);
    expect(groups.outputs).toHaveLength(1);
    expect(groups.sources[0]).toMatchObject({ id: "attachment:conv-owner:shared-resource-id", label: "输入参考图.png", source: "attachment" });
    expect(groups.outputs[0]).toMatchObject({ id: "artifact:conv-owner:shared-resource-id", label: "生成结果图", source: "artifact" });
  });

  it("keeps persisted orchestration outputs in the original records without adding normal context sources", () => {
    const firstAt = 1790857935157;
    const secondAt = 1790857961877;
    const messages = hydrateMessages([{
      id: "assistant-audit",
      role: "assistant",
      content: "检查已完成。",
      timestamp: firstAt,
      artifacts: [{ artifactId: "output-first", kind: "file", summary: "Script completed" }],
      tool_calls: [
        { id: "script-first", name: "tool_exec", args: {}, status: "success", artifact_id: "output-first", display_summary: "Script completed", result_kind: "generic", started_at: firstAt },
        { id: "script-second", name: "tool_exec", args: {}, status: "success", artifact_id: "output-second", display_summary: "Script completed", result_kind: "generic", started_at: secondAt },
      ],
    }]);
    useAppStore.setState({ messages, subagents: [], backgroundTasks: [] });
    const original = JSON.stringify(messages);
    const groups = collectConversationResourceProvenance(messages, { conversationId: "conv-active" });
    expect(groups).toEqual({ sources: [], outputs: [] });

    render(<ChatContextCard />);
    expect(screen.queryByRole("region", { name: "来源摘要" })).toBeNull();
    expect(screen.queryByText("生成文件")).toBeNull();
    expect(screen.queryByText("Script completed")).toBeNull();
    expect(screen.queryByRole("button", { name: /^查看执行结果：代码执行输出/ })).toBeNull();
    expect(JSON.stringify(messages)).toBe(original);
  });

  it("keeps the actual output path without adding the call's transport artifact as a context source", () => {
    const messages = hydrateMessages([{
      id: "assistant-deliverables",
      role: "assistant",
      content: "报告已生成。", completed_at: 2, terminal_status: "completed",
      blocks: [{ type: "tool_call", record: {
        id: "report-call", name: "tool_exec", args: {}, status: "success",
        artifactId: "report-log", artifactKind: "text", displaySummary: "Script completed", startedAt: 1,
        outputFiles: [{ path: "reports/audit.md", name: "Script completed", size: 120, purpose: "output" }],
      } }],
      reply_attachments: [{ path: "reports/audit.md", purpose: "output" }],
    }]);
    useAppStore.setState({ messages, subagents: [], backgroundTasks: [] });
    const { outputs } = collectConversationResourceProvenance(messages, { conversationId: "conv-active", workspaceRoot: "C:\\Desktop\\MiniCode" });
    expect(outputs).toHaveLength(1);
    expect(outputs.find((item) => item.source === "workspace")).toMatchObject({
      label: "audit.md", path: "reports/audit.md", conversationId: "conv-active",
    });
    render(<ChatContextCard />);
    expect(screen.getByRole("button", { name: "查看生成文件：audit.md" }).getAttribute("title")).toBe("reports/audit.md");
    expect(screen.getByRole("region", { name: "输出内容摘要" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "来源摘要" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^查看执行结果：代码执行输出/ })).toBeNull();
  });

  it.each(["absolute", "cwd-relative"] as const)("opens a projectless Recents %s file in the declared browser namespace", async pathKind => {
    const cwd = "C:/tasks/2026-10-25/markdown-alignment-check-md", base = "C:/tasks";
    const path = pathKind === "absolute" ? `${cwd}/outputs/alignment-check.md` : "outputs/alignment-check.md";
    const messages = hydrateMessages([{ id: "generated-projectless", role: "assistant", content: "已生成文件。", timestamp: 1, completed_at: 2, terminal_status: "completed",
      reply_attachments: [{ path, purpose: "output" }], blocks: [{ type: "tool_call", record: { id: "report", name: "tool_exec", args: {}, status: "success",
        outputFiles: [{ path, name: "alignment-check.md", size: 43, purpose: "output" }], startedAt: 1 } }] }]);
    useAppStore.setState({ conversationId: "projectless", workingDirectory: cwd, conversations: [{ id: "projectless", title: "Task", updatedAt: "",
      workspaceRoot: "", executionCwd: cwd, projectlessBrowserRoot: base }], workspaceFileTabs: [], pendingConversationSwitchId: null,
      messages, subagents: [], backgroundTasks: [], terminalSessions: [], draft: "keep this draft" });
    const dirty = useAppStore.getState().editorTabs;
    const fetch = vi.spyOn(protocolApi, "fetchWithTimeout").mockResolvedValue(Response.json({ content: "# 对齐验收\n右侧栏最近产物验收" }));
    render(<ChatContextCard />);
    fireEvent.click(screen.getByRole("button", { name: "查看生成文件：alignment-check.md" }));
    const tab = useAppStore.getState().workspaceFileTabs[0];
    expect(tab.owner).toEqual({ scopeId: "conversation:projectless", conversationId: "projectless", executionCwd: cwd, browserRoot: base });
    expect(tab.path).toBe("2026-10-25/markdown-alignment-check-md/outputs/alignment-check.md");
    await readFileWorkspacePreview(tab.owner, tab.path);
    const url = new URL(String(fetch.mock.calls.at(-1)![0]));
    expect(url.pathname).toBe("/api/workspace/browser-preview");
    expect(url.searchParams.get("execution_cwd")).toBe(cwd);
    expect(url.searchParams.get("path")).toBe(tab.path);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "projectless", workingDirectory: cwd,
      rightStackTab: `file:${tab.id}`, draft: "keep this draft" });
    expect(useAppStore.getState().editorTabs).toBe(dirty);
  });

  it("preserves an image generation receipt while its execution record is sparse", () => {
    const { outputs } = collectConversationResourceProvenance([{
      id: "assistant-exec-image", role: "assistant", content: "图片已生成。", timestamp: 1,
      artifacts: [{ artifactId: "exec-image", kind: "image", summary: "生成图片", mediaType: "image/png", source: "image_generation" }],
      blocks: [{ type: "tool_call", record: { id: "exec-image-call", name: "tool_exec", args: {}, status: "success",
        artifactId: "exec-image", displaySummary: "Script completed", startedAt: 1 } }],
    }], { conversationId: "conv-active" });
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ kind: "image", label: "生成图片", artifactId: "exec-image", mediaType: "image/png" });
  });

  it("opens a selected agent in the right sidebar", () => {
    render(<ChatContextCard />);

    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Audit layout" }));

    expect(useAppStore.getState()).toMatchObject({
      focusedSubagentId: "subagent-layout",
      rightStackTab: "subagents",
      rightPanelOpen: true,
    });
  });

  it("keeps an attachment without a target informative and opens the actual web source", () => {
    render(<ChatContextCard />);

    expect(screen.getByText("layout-reference.png").closest("button")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "tasks", rightPanelOpen: false });

    fireEvent.click(screen.getByRole("button", { name: "打开来源：Layout guide" }));
    expect(useAppStore.getState()).toMatchObject({
      rightStackTab: "browser",
      rightPanelOpen: true,
      livePreviewUrl: null,
    });

  });

  it("identifies the provided URL currentColor artwork without retinting an admitted attachment or changing its web target", () => {
    const { container } = render(<ChatContextCard />);
    const source = screen.getByRole("button", { name: "打开来源：Layout guide" });
    const leading = source.querySelector(".mc-conversation-resource-leading")!;
    expect(leading.getAttribute("data-provided-url")).toBe("true");
    expect(leading.querySelector("svg")?.getAttribute("width")).toBe("18");
    expect(leading.querySelector("path")?.getAttribute("fill")).toBe("currentColor");
    const attachment = screen.getByText("layout-reference.png").closest(".mc-chat-context-source")!;
    expect(attachment.querySelector(".mc-conversation-resource-leading")?.hasAttribute("data-provided-url")).toBe(false);
    expect(container.querySelectorAll('[data-provided-url="true"]')).toHaveLength(1);
    fireEvent.click(source);
    expect(useAppStore.getState()).toMatchObject({ rightStackTab: "browser", rightPanelOpen: true, livePreviewUrl: null });
  });

  it("does not render an empty context card without a conversation and shows environment + empty sources for plain-text chats", () => {
    useAppStore.setState({ conversationId: null, workspaceGit: null, messages: [], subagents: [], backgroundTasks: [], terminalSessions: [], workingDirectory: "" });
    const { container, rerender } = render(<ChatContextCard />);
    expect(container.firstChild).toBeNull();

    act(() => {
      useAppStore.setState({ conversationId: "conv-active", workspaceGit: null, workingDirectory: "", contextCardCollapsed: false });
    });
    rerender(<ChatContextCard />);
    expect(screen.getByRole("dialog", { name: "工作区上下文摘要" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "环境信息" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "附加文件或连接应用" })).toBeTruthy();

    act(() => {
      useAppStore.getState().setContextCardCollapsed(true);
    });
    expect(screen.queryByRole("dialog", { name: "工作区上下文摘要" })).toBeNull();
  });

  it("does not classify user-opened terminals as agent background tasks", () => {
    useAppStore.setState({
      workingDirectory: "",
      messages: [],
      subagents: [],
      backgroundTasks: [],
      terminalSessions: [{ id: "term-user", conversationId: "conv-active", shell: "pwsh", cwd: "C:\\Desktop\\MiniCode", status: "running" }],
    });
    render(<ChatContextCard />);

    expect(screen.queryByRole("region", { name: "后台任务摘要" })).toBeNull();
    expect(screen.queryByText("后台任务")).toBeNull();
  });

  it("scopes agent background tasks to the active conversation", () => {
    useAppStore.setState({
      workingDirectory: "",
      messages: [],
      subagents: [],
      conversationId: "conv-active",
      backgroundTasks: [{
        id: "bg-other",
        command: "npm run dev",
        status: "running",
        timestamp: 1,
        conversationId: "conv-other",
      }],
      terminalSessions: [],
    });
    render(<ChatContextCard />);

    expect(screen.queryByRole("region", { name: "后台任务摘要" })).toBeNull();
    expect(screen.queryByText("后台任务")).toBeNull();
  });

  it("prioritizes a stalled background command over ordinary running counts", () => {
    useAppStore.setState({
      messages: [],
      subagents: [],
      backgroundTasks: [
        { id: "bg-running", command: "npm test", status: "running", timestamp: 1, conversationId: "conv-active" },
        { id: "bg-stalled", command: "npm create vite", status: "stalled", timestamp: 2, conversationId: "conv-active" },
      ],
      terminalSessions: [],
    });

    render(<ChatContextCard />);

    expect(screen.getByText("1 个等待输入")).toBeTruthy();
  });

  it("reopens and dismisses the summary beside another right pane without changing that pane", () => {
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "subagents" });
    render(<ChatContextCard />);
    expect(screen.queryByRole("dialog", { name: "工作区上下文摘要" })).toBeNull();
    act(() => useAppStore.getState().toggleContextCard(700));
    expect(screen.getByRole("dialog", { name: "工作区上下文摘要" })).toBeTruthy();
    expect(screen.getByText("layout-reference.png")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "摘要操作" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(useAppStore.getState()).toMatchObject({ contextCardCollapsed: true, rightPanelOpen: true, rightStackTab: "subagents" });
  });

  it("retains the pinned choice while resizing between inline and popover with another pane open", () => {
    act(() => useAppStore.getState().setContextCardPinned(true));
    useAppStore.setState({ rightPanelOpen: true, rightStackTab: "files" });
    const view = render(<ChatContextCard displayMode="shift" />);
    expect(screen.queryByRole("complementary", { name: "工作区上下文摘要" })).toBeNull();
    act(() => useAppStore.getState().toggleContextCard(1200));
    expect(screen.getByRole("complementary", { name: "工作区上下文摘要" }).getAttribute("data-surface")).toBe("inline");
    view.rerender(<ChatContextCard displayMode="overlay" />);
    expect(screen.getByRole("dialog", { name: "工作区上下文摘要" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ contextCardPinned: true, rightPanelOpen: true, rightStackTab: "files" });
    view.rerender(<ChatContextCard displayMode="shift" />);
    expect(screen.queryByRole("complementary", { name: "工作区上下文摘要" })).toBeNull();
    act(() => useAppStore.getState().toggleContextCard(1200));
    expect(screen.getByRole("complementary", { name: "工作区上下文摘要" })).toBeTruthy();
    expect(localStorage.getItem("minicode.summary-pinned")).toBe("1");
  });

  it("does not reopen a closed summary when a details pane opens or closes", () => {
    useAppStore.setState({ contextCardCollapsed: true });
    const { container } = render(<ChatContextCard />);
    act(() => useAppStore.setState({ rightPanelOpen: true }));
    expect(container.firstChild).toBeNull();
    act(() => useAppStore.setState({ rightPanelOpen: false }));
    expect(container.firstChild).toBeNull();
  });

  it("keeps summary content and its chosen visibility across Code and Cowork modes", () => {
    const { container } = render(<ChatContextCard />);
    act(() => useAppStore.setState({ appMode: "code" }));
    expect(screen.getByText("layout-reference.png")).toBeTruthy();
    act(() => useAppStore.getState().setContextCardCollapsed(true));
    act(() => useAppStore.setState({ appMode: "cowork" }));
    expect(container.querySelector('.mc-chat-context-card[data-state="visible"]')).toBeNull();
    act(() => useAppStore.getState().setContextCardCollapsed(false));
    expect(screen.getByText("layout-reference.png")).toBeTruthy();
    expect(screen.getByText("Layout guide")).toBeTruthy();
  });

  it("renders only active scoped background command rows, opens direct command details, hides terminal history from summary while retaining ActivityTab history, and unmounts the section when all active terminals finish", async () => {
    const fetchSpy = vi.spyOn(conversationResources, "fetchBackgroundCommand").mockResolvedValue({
      command_id: "bg-2",
      command: "npm run dev",
      description: "本地开发服务",
      cwd: "/project",
      status: "stalled",
      exit_code: null,
      started_at: 10,
      completed_at: null,
      conversation_id: "conv-active",
      cleanup_pending: false,
      cleanup_reason: "",
      cleanup_error: {},
      managed: true,
      output: "listening",
      next_cursor: 9,
      has_more: false,
    });
    const deferredStops = new Map<string, { resolve: (value: conversationResources.BackgroundCommandDetail) => void; reject: (reason?: unknown) => void }>();
    const stopSpy = vi.spyOn(conversationResources, "stopBackgroundCommand").mockImplementation(
      (_conversationId, commandId) =>
        new Promise((resolve, reject) => {
          deferredStops.set(commandId, { resolve, reject });
        }),
    );
    const toastSpy = vi.spyOn(toastContainer, "pushToast");

    useAppStore.setState({
      isConnected: true,
      focusedBackgroundCommand: null,
      conversations: [{ id: "conv-active", title: "Active", createdAt: "", updatedAt: "", archived: false }],
      backgroundTasks: [
        { id: "bg-1", command: "npm test", status: "running", timestamp: 1, conversationId: "conv-active" },
        { id: "bg-2", command: "npm run dev", description: "本地开发服务", status: "stalled", timestamp: 2, conversationId: "conv-active" },
        { id: "bg-done", command: "npm run lint", status: "completed", timestamp: 3, conversationId: "conv-active" },
        { id: "bg-cancelled", command: "npm run cancelled-job", status: "cancelled", timestamp: 4, conversationId: "conv-active" },
        { id: "bg-failed", command: "npm run failed-job", status: "failed", timestamp: 5, conversationId: "conv-active" },
        { id: "bg-other", command: "python -m http.server", status: "running", timestamp: 6, conversationId: "conv-other" },
      ],
    });

    const summaryView = render(<ChatContextCard />);
    expect(summaryView.container.querySelectorAll(".mc-chat-context-task-row")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "查看后台任务：npm test" })).toBeTruthy();
    const stalledRow = screen.getByRole("button", { name: "查看后台任务：本地开发服务" });
    expect(stalledRow.textContent).toContain("等待输入");
    expect(screen.queryByRole("button", { name: /npm run lint/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /cancelled-job/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /failed-job/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /python -m http\.server/ })).toBeNull();

    fireEvent.click(stalledRow);
    expect(useAppStore.getState().rightStackTab).toBe("tasks");
    expect(useAppStore.getState().focusedBackgroundCommand).toEqual({
      conversationId: "conv-active",
      commandId: "bg-2",
    });

    const activityView = render(<ActivityTab />);
    await screen.findByLabelText("后台进程详情");
    expect(fetchSpy).toHaveBeenCalledWith("conv-active", "bg-2", 0, expect.any(AbortSignal));

    fireEvent.click(screen.getByRole("button", { name: "返回上下文" }));
    expect(useAppStore.getState().focusedBackgroundCommand).toBeNull();
    expect(screen.queryByLabelText("后台进程详情")).toBeNull();
    activityView.unmount();

    expect(useAppStore.getState().contextCardCollapsed).toBe(true);
    act(() => useAppStore.getState().setContextCardCollapsed(false));

    const stopAllBtn = screen.getByRole("button", { name: "停止全部后台终端" }) as HTMLButtonElement;
    stopAllBtn.focus();
    expect(document.activeElement).toBe(stopAllBtn);

    fireEvent.click(stopAllBtn);
    expect(stopAllBtn.disabled).toBe(true);
    expect(stopAllBtn.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(stopAllBtn);

    expect(stopSpy).toHaveBeenCalledTimes(2);
    expect(stopSpy).toHaveBeenCalledWith("conv-active", "bg-1");
    expect(stopSpy).toHaveBeenCalledWith("conv-active", "bg-2");

    await act(async () => {
      deferredStops.get("bg-1")!.resolve({
        command_id: "bg-1",
        command: "npm test",
        description: "",
        cwd: "/project",
        status: "cancelled",
        exit_code: -1,
        started_at: 1,
        completed_at: 2,
        conversation_id: "conv-active",
        cleanup_pending: false,
        cleanup_reason: "",
        cleanup_error: {},
        managed: true,
        output: "",
        next_cursor: 0,
        has_more: false,
      });
      deferredStops.get("bg-2")!.reject(new Error("SIGTERM failed"));
      await Promise.resolve();
    });

    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith("停止后台终端失败：SIGTERM failed", "error", 3500));
    await waitFor(() => expect(stopAllBtn.disabled).toBe(false));
    expect(stopAllBtn.getAttribute("aria-busy")).toBe("false");
    expect(screen.queryByRole("button", { name: "查看后台任务：npm test" })).toBeNull();
    expect(screen.getByRole("button", { name: "查看后台任务：本地开发服务" }).textContent).toContain("等待输入");
    expect(useAppStore.getState().backgroundTasks.find((t) => t.id === "bg-1")?.status).toBe("cancelled");
    expect(useAppStore.getState().backgroundTasks.find((t) => t.id === "bg-other")?.status).toBe("running");

    // cleanupPending: true keeps the terminal visible in summary until cleanup completes.
    fireEvent.click(stopAllBtn);
    expect(stopSpy).toHaveBeenCalledTimes(3);
    await act(async () => {
      deferredStops.get("bg-2")!.resolve({
        command_id: "bg-2",
        command: "npm run dev",
        description: "本地开发服务",
        cwd: "/project",
        status: "cancelled",
        exit_code: null,
        started_at: 2,
        completed_at: null,
        conversation_id: "conv-active",
        cleanup_pending: true,
        cleanup_reason: "waiting for child",
        cleanup_error: {},
        managed: true,
        output: "",
        next_cursor: 0,
        has_more: false,
      });
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "查看后台任务：本地开发服务" }).textContent).toContain("清理未完成");
    expect(screen.getByRole("region", { name: "后台任务摘要" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "停止全部后台终端" }));
    expect(stopSpy).toHaveBeenCalledTimes(4);
    expect(stopSpy).toHaveBeenLastCalledWith("conv-active", "bg-2");

    await act(async () => {
      deferredStops.get("bg-2")!.resolve({
        command_id: "bg-2",
        command: "npm run dev",
        description: "本地开发服务",
        cwd: "/project",
        status: "cancelled",
        exit_code: -1,
        started_at: 2,
        completed_at: 3,
        conversation_id: "conv-active",
        cleanup_pending: false,
        cleanup_reason: "",
        cleanup_error: {},
        managed: true,
        output: "",
        next_cursor: 0,
        has_more: false,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.queryByRole("region", { name: "后台任务摘要" })).toBeNull());
    expect(screen.queryByRole("button", { name: "停止全部后台终端" })).toBeNull();
    // Historical rows and foreign owner tasks remain intact in store and accessible from ActivityTab.
    expect(useAppStore.getState().backgroundTasks).toHaveLength(6);
    expect(useAppStore.getState().backgroundTasks.map((t) => [t.id, t.status])).toEqual(expect.arrayContaining([
      ["bg-1", "cancelled"],
      ["bg-2", "cancelled"],
      ["bg-done", "completed"],
      ["bg-cancelled", "cancelled"],
      ["bg-failed", "failed"],
      ["bg-other", "running"],
    ]));
    const retainedActivityView = render(<ActivityTab />);
    const runsToggle = retainedActivityView.container.querySelector('section[aria-label="运行项"] button.activity-sidebar-section-header');
    if (runsToggle && runsToggle.getAttribute("aria-expanded") === "false") {
      fireEvent.click(runsToggle);
    }
    fireEvent.click(screen.getByText("npm run dev"));
    await screen.findByLabelText("后台进程详情");
    expect(fetchSpy).toHaveBeenCalledWith("conv-active", "bg-2", 0, expect.any(AbortSignal));
    retainedActivityView.unmount();
  });

  it("FE-SUMMARY-SECTION-HEADINGS-NAVIGATE-INSTEAD-OF-COLLAPSE: toggles subagent and background task section disclosure without navigating to right panel while preserving item navigation", () => {
    useAppStore.setState({
      reducedMotion: true,
      rightPanelOpen: false,
      rightStackTab: "files",
      focusedSubagentId: null,
      focusedBackgroundCommand: null,
      draft: "keep-summary-draft",
    });

    const view = render(<ChatContextCard />);

    const subagentsSection = screen.getByRole("region", { name: "子智能体摘要" });
    const tasksSection = screen.getByRole("region", { name: "后台任务摘要" });
    const sourcesSection = screen.getByRole("region", { name: "来源摘要" });

    const subagentsHeading = subagentsSection.querySelector("button.mc-chat-context-section-title") as HTMLButtonElement;
    const tasksHeading = tasksSection.querySelector("button.mc-chat-context-section-title") as HTMLButtonElement;

    expect(subagentsHeading.getAttribute("aria-expanded")).toBe("true");
    expect(tasksHeading.getAttribute("aria-expanded")).toBe("true");
    expect(subagentsSection.getAttribute("data-expanded")).toBe("true");
    expect(tasksSection.getAttribute("data-expanded")).toBe("true");
    expect(subagentsHeading.querySelector(".mc-chat-context-source-disclosure")?.getAttribute("data-expanded")).toBe("true");
    expect(tasksHeading.querySelector(".mc-chat-context-source-disclosure")?.getAttribute("data-expanded")).toBe("true");

    // 1. Toggle subagents section collapsed -> hides body, shows collapsed count, does NOT open right panel
    fireEvent.click(subagentsHeading);
    expect(subagentsHeading.getAttribute("aria-expanded")).toBe("false");
    expect(subagentsSection.getAttribute("data-expanded")).toBe("false");
    expect(subagentsHeading.querySelector(".mc-chat-context-source-disclosure")?.getAttribute("data-expanded")).toBe("false");
    expect(subagentsHeading.querySelector(".mc-chat-context-section-count")?.textContent).toBe("·1");
    expect(screen.queryByRole("button", { name: "打开子智能体 Audit layout" })).toBeNull();
    expect(localStorage.getItem("minicode.thread-summary-panel-section-expanded-background-subagents")).toBe("false");
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "conv-active",
      draft: "keep-summary-draft",
      rightPanelOpen: false,
      rightStackTab: "files",
      focusedSubagentId: null,
    });
    // Sibling background tasks and sources sections remain expanded
    expect(screen.getByRole("button", { name: "查看后台任务：npm test" })).toBeTruthy();
    expect(sourcesSection.getAttribute("data-expanded")).toBe("true");

    // 2. Toggle background tasks section collapsed -> hides command rows, keeps header stop-all button scoped & disabled, no navigation
    fireEvent.click(tasksHeading);
    expect(tasksHeading.getAttribute("aria-expanded")).toBe("false");
    expect(tasksSection.getAttribute("data-expanded")).toBe("false");
    expect(tasksHeading.querySelector(".mc-chat-context-source-disclosure")?.getAttribute("data-expanded")).toBe("false");
    expect(tasksHeading.querySelector(".mc-chat-context-section-count")?.textContent).toBe("·1");
    expect(screen.queryByRole("button", { name: "查看后台任务：npm test" })).toBeNull();
    expect((screen.getByRole("button", { name: "停止全部后台终端" }) as HTMLButtonElement).disabled).toBe(true);
    expect(localStorage.getItem("minicode.thread-summary-panel-section-expanded-background-tasks")).toBe("false");
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "conv-active",
      draft: "keep-summary-draft",
      rightPanelOpen: false,
      rightStackTab: "files",
      focusedBackgroundCommand: null,
    });

    // 3. Remount restores persisted collapsed state for both sections
    view.unmount();
    render(<ChatContextCard />);
    expect(screen.getByRole("region", { name: "子智能体摘要" }).querySelector("button.mc-chat-context-section-title")?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("region", { name: "后台任务摘要" }).querySelector("button.mc-chat-context-section-title")?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "打开子智能体 Audit layout" })).toBeNull();
    expect(screen.queryByRole("button", { name: "查看后台任务：npm test" })).toBeNull();

    // 4. Re-expand both sections and verify specific item navigation remains exact
    fireEvent.click(screen.getByRole("region", { name: "子智能体摘要" }).querySelector("button.mc-chat-context-section-title") as HTMLButtonElement);
    fireEvent.click(screen.getByRole("region", { name: "后台任务摘要" }).querySelector("button.mc-chat-context-section-title") as HTMLButtonElement);
    expect(localStorage.getItem("minicode.thread-summary-panel-section-expanded-background-subagents")).toBe("true");
    expect(localStorage.getItem("minicode.thread-summary-panel-section-expanded-background-tasks")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Audit layout" }));
    expect(useAppStore.getState()).toMatchObject({
      focusedSubagentId: "subagent-layout",
      rightStackTab: "subagents",
      rightPanelOpen: true,
    });

    // Opening a right panel tab closes the unpinned popover card; reopen it to click the command row
    act(() => useAppStore.getState().setContextCardCollapsed(false));
    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：npm test" }));
    expect(useAppStore.getState()).toMatchObject({
      focusedBackgroundCommand: { conversationId: "conv-active", commandId: "bg-1" },
      rightStackTab: "tasks",
      rightPanelOpen: true,
    });
  });

  it("FE-SUMMARY-LEGACY-SUBAGENTS-AUTO-COLLAPSE-MISSING: auto-collapses named legacy v1 subagents 30s after all finish done while respecting manual cancel, reactivation, owner switch, unmount, and non-eligible controls", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));

    const legacyAgent = {
      id: "owned-auto-agent",
      role: "reviewer",
      status: "running" as const,
      displayName: "Owned legacy agent",
      sourceSpawnVersion: "v1" as const,
      background: true,
    };
    const baseState = {
      conversationId: "owned-auto-owner",
      conversations: [
        { id: "owned-auto-owner", title: "Owner A", updatedAt: "", workspaceRoot: "/owned-auto", executionCwd: "/owned-auto" },
        { id: "other-auto-owner", title: "Owner B", updatedAt: "", workspaceRoot: "/owned-auto", executionCwd: "/owned-auto" },
      ],
      conversationHistoryPages: {},
      workingDirectory: "/owned-auto",
      draft: "UNSENT_AUTO_COLLAPSE",
      contextCardCollapsed: false,
      contextCardPinned: false,
      reducedMotion: true,
      appMode: "cowork" as const,
      compactPanel: null,
      messages: [],
      workspaceGit: null,
      turnDiffs: {},
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
      subagents: [legacyAgent],
      backgroundTasks: [],
      rightPanelOpen: false,
      rightStackTab: "files" as const,
      focusedSubagentId: null,
      focusedBackgroundCommand: null,
      isConnected: false,
    };
    useAppStore.setState(baseState);

    const view = render(<ChatContextCard displayMode="overlay" />);
    const subagentsSection = () => screen.getByRole("region", { name: "子智能体摘要" });
    const subagentsHeader = () => subagentsSection().querySelector("button.mc-chat-context-section-title") as HTMLButtonElement;

    // 1. Transitions running -> done: remains open at 29999ms, collapses at 30001ms without mutating storage/owner/draft
    act(() => {
      useAppStore.setState({ subagents: [{ ...legacyAgent, status: "done", completedAt: Date.now() }] });
    });
    act(() => { vi.advanceTimersByTime(29999); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");
    expect(subagentsSection().querySelector(".mc-chat-context-section-content")).not.toBeNull();

    act(() => { vi.advanceTimersByTime(2); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("false");
    expect(subagentsSection().querySelector(".mc-chat-context-section-content")).toBeNull();
    expect(subagentsHeader().querySelector(".mc-chat-context-section-count")?.textContent).toBe("·1");
    expect(localStorage.getItem("minicode.thread-summary-panel-section-expanded-background-subagents")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "owned-auto-owner",
      draft: "UNSENT_AUTO_COLLAPSE",
      contextCardCollapsed: false,
      rightPanelOpen: false,
    });

    // 2. Reactivating a running v1 subagent resets collapsed auto-state -> expands immediately and schedules fresh 30s when done again
    act(() => {
      useAppStore.setState({ subagents: [{ ...legacyAgent, status: "running" }] });
    });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");
    expect(subagentsSection().querySelector(".mc-chat-context-section-content")).not.toBeNull();

    act(() => {
      useAppStore.setState({ subagents: [{ ...legacyAgent, status: "done", completedAt: Date.now() }] });
    });
    // Manual click inside section before 30s cancels auto-collapse permanently for that cycle
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Owned legacy agent" }));
    act(() => { useAppStore.getState().setContextCardCollapsed(false); });
    act(() => { vi.advanceTimersByTime(35_000); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");
    expect(subagentsSection().querySelector(".mc-chat-context-section-content")).not.toBeNull();

    // 3. Re-mount preserves owner's "canceled" state; another owner still auto-collapses and clicking heading once expands and persists "true"
    view.unmount();
    const view2 = render(<ChatContextCard displayMode="overlay" />);
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");
    expect(subagentsSection().querySelector(".mc-chat-context-section-content")).not.toBeNull();

    // 4. Switching to owner B starts pending and clears previous owner's timer; auto-collapsing B preserves A's "canceled" across roundtrip
    act(() => {
      useAppStore.setState({
        conversationId: "other-auto-owner",
        subagents: [{ ...legacyAgent, id: "other-agent", status: "done", completedAt: Date.now() }],
      });
    });
    act(() => { vi.advanceTimersByTime(29_999); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");
    act(() => { vi.advanceTimersByTime(2); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("false");

    // Clicking heading once on collapsed owner B expands in a single click and persists "true"
    fireEvent.click(subagentsHeader());
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");
    expect(localStorage.getItem("minicode.thread-summary-panel-section-expanded-background-subagents")).toBe("true");
    act(() => { vi.advanceTimersByTime(35_000); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");

    // Returning to owner A still keeps A's canceled state without auto-collapsing again
    act(() => {
      useAppStore.setState({
        conversationId: "owned-auto-owner",
        subagents: [{ ...legacyAgent, status: "done", completedAt: Date.now() }],
      });
    });
    act(() => { vi.advanceTimersByTime(35_000); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");

    view2.unmount();
    expect(vi.getTimerCount()).toBe(0);

    // 5. Negative controls: v1+error, v2+agentPath+done, and backgroundTasks must NOT auto-collapse after >30s
    for (const control of [
      { name: "v1-error", subagents: [{ ...legacyAgent, status: "error" as const }], backgroundTasks: [] },
      { name: "v2-inline-done", subagents: [{ ...legacyAgent, sourceSpawnVersion: "v2" as const, agentPath: "/root/owned_auto", status: "done" as const }], backgroundTasks: [] },
      { name: "bg-tasks", subagents: [], backgroundTasks: [{ id: "bg-only", command: "npm test", status: "running" as const, timestamp: 1, conversationId: "owned-auto-owner" }] },
    ]) {
      localStorage.clear();
      useAppStore.setState({
        ...baseState,
        subagents: control.subagents,
        backgroundTasks: control.backgroundTasks,
      });
      const ctrlView = render(<ChatContextCard displayMode="overlay" />);
      act(() => { vi.advanceTimersByTime(35_000); });
      const regionName = control.name === "bg-tasks" ? "后台任务摘要" : "子智能体摘要";
      const ctrlSection = screen.getByRole("region", { name: regionName });
      expect(ctrlSection.querySelector("button.mc-chat-context-section-title")?.getAttribute("aria-expanded")).toBe("true");
      expect(ctrlSection.querySelector(".mc-chat-context-section-content")).not.toBeNull();
      ctrlView.unmount();
    }
  });

  it("FE-SUMMARY-AUTOCOLLAPSE-CANCEL-LOST-ON-OWNER-ROUNDTRIP: retains canceled auto-collapse across A->B->A roundtrips and enforces 20-owner LRU eviction", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));

    const makeDoneAgent = (id: string) => ({
      id,
      role: "reviewer",
      status: "done" as const,
      displayName: `Agent ${id}`,
      sourceSpawnVersion: "v1" as const,
      background: true,
      completedAt: Date.now(),
    });
    const setOwner = (ownerId: string) => {
      act(() => {
        useAppStore.setState({
          conversationId: ownerId,
          conversations: [{ id: ownerId, title: ownerId, updatedAt: "", workspaceRoot: "/lru", executionCwd: "/lru" }],
          conversationHistoryPages: {},
          workingDirectory: "/lru",
          contextCardCollapsed: false,
          contextCardPinned: false,
          reducedMotion: true,
          appMode: "cowork",
          compactPanel: null,
          messages: [],
          workspaceGit: null,
          turnDiffs: {},
          gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
          subagents: [makeDoneAgent(`agent-${ownerId}`)],
          backgroundTasks: [],
          rightPanelOpen: false,
          isConnected: false,
        });
      });
    };

    setOwner("conv-lru-0");
    render(<ChatContextCard displayMode="overlay" />);
    const subagentsHeader = () => screen.getByRole("region", { name: "子智能体摘要" })
      .querySelector("button.mc-chat-context-section-title") as HTMLButtonElement;

    // Cancel conv-lru-0 before 30s
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Agent agent-conv-lru-0" }));
    act(() => { useAppStore.getState().setContextCardCollapsed(false); });

    // Visit conv-lru-1..19 (total 20 owners) — conv-lru-0 remains inside capacity 20
    for (let i = 1; i < 20; i += 1) {
      setOwner(`conv-lru-${i}`);
      act(() => { vi.advanceTimersByTime(30_001); });
    }
    setOwner("conv-lru-0");
    act(() => { vi.advanceTimersByTime(30_001); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");

    // Seed conv-lru-evict-seed then visit 20 newer owners (conv-lru-100..119) to evict it from the 20-owner LRU
    setOwner("conv-lru-evict-seed");
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Agent agent-conv-lru-evict-seed" }));
    act(() => { useAppStore.getState().setContextCardCollapsed(false); });
    for (let i = 100; i < 120; i += 1) {
      setOwner(`conv-lru-${i}`);
      fireEvent.click(screen.getByRole("button", { name: `打开子智能体 Agent agent-conv-lru-${i}` }));
      act(() => { useAppStore.getState().setContextCardCollapsed(false); });
    }
    setOwner("conv-lru-100");
    act(() => { vi.advanceTimersByTime(30_001); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("true");

    setOwner("conv-lru-evict-seed");
    act(() => { vi.advanceTimersByTime(30_001); });
    expect(subagentsHeader().getAttribute("aria-expanded")).toBe("false");
  });

  it("FE-BACKGROUND-DETAIL-STOP-STALE-COMMAND: keeps command B clean and stoppable while A stop is in flight or settles late", async () => {
    vi.spyOn(desktopRuntime, "isDesktop").mockReturnValue(false);
    const makeDetail = (id: string, command: string, output: string, status: conversationResources.BackgroundCommandDetail["status"] = "running") => ({
      command_id: id,
      command,
      description: "",
      cwd: "/project",
      status,
      exit_code: status === "cancelled" ? -1 : null,
      started_at: 10,
      completed_at: status === "cancelled" ? 12 : null,
      conversation_id: "conv-active",
      cleanup_pending: false,
      cleanup_reason: "",
      cleanup_error: {},
      managed: true,
      output,
      next_cursor: output.length,
      has_more: false,
    });

    const readSpy = vi.spyOn(conversationResources, "fetchBackgroundCommand").mockImplementation(async (_convId, commandId) => {
      if (commandId === "bg-a") return makeDetail("bg-a", "sleep 60 && echo A", "LOG-A");
      return makeDetail("bg-b", "sleep 60 && echo B", "LOG-B");
    });

    const deferredStops = new Map<string, Array<{ resolve: (v: conversationResources.BackgroundCommandDetail) => void; reject: (err: unknown) => void }>>();
    const stopSpy = vi.spyOn(conversationResources, "stopBackgroundCommand").mockImplementation((_convId, commandId) => (
      new Promise((resolve, reject) => {
        const list = deferredStops.get(commandId) ?? [];
        list.push({ resolve, reject });
        deferredStops.set(commandId, list);
      })
    ));

    useAppStore.setState({
      conversationId: "conv-active",
      isConnected: true,
      rightPanelOpen: true,
      compactPanel: "right",
      rightStackTab: "tasks",
      focusedBackgroundCommand: null,
      draft: "KEEP-OWNED-DRAFT",
      conversations: [{ id: "conv-active", title: "Active", createdAt: "", updatedAt: "", archived: false }],
      backgroundTasks: [
        { id: "bg-a", command: "cmd A", status: "running", timestamp: 1, conversationId: "conv-active" },
        { id: "bg-b", command: "cmd B", status: "running", timestamp: 2, conversationId: "conv-active" },
      ],
    });
    useAppStore.getState().setContextCardCollapsed(false);

    render(<><ChatContextCard displayMode="overlay" /><ActivityTab /></>);

    // 1. Click A from summary -> wait for B fetch? no, A fetch -> click Stop A (kept pending)
    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：cmd A" }));
    await waitFor(() => expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-A"));
    fireEvent.click(screen.getByRole("button", { name: "停止进程" }));
    expect(stopSpy).toHaveBeenCalledExactlyOnceWith("conv-active", "bg-a");
    expect((screen.getByRole("button", { name: "正在停止…" }) as HTMLButtonElement).disabled).toBe(true);

    // 2. Click B directly from summary -> B is active, enabled ("停止进程"), no B stop call yet
    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：cmd B" }));
    await waitFor(() => expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-B"));
    const stopB = screen.getByRole("button", { name: "停止进程" }) as HTMLButtonElement;
    expect(stopB.disabled).toBe(false);
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // 3. Late failure of A does NOT leak error into B; B output & stoppability stay intact
    await act(async () => {
      deferredStops.get("bg-a")!.shift()!.reject(new Error("A_STOP_FAILED_OWNED"));
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-B");
    expect((screen.getByRole("button", { name: "停止进程" }) as HTMLButtonElement).disabled).toBe(false);

    // 4. Re-open A, start stop again (kept pending), switch to B, settle A as succeeded:
    //    B must NOT clear to loading state or trigger a cursor=0 refetch
    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：cmd A" }));
    await waitFor(() => expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-A"));
    fireEvent.click(screen.getByRole("button", { name: "停止进程" }));
    expect(stopSpy).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：cmd B" }));
    await waitFor(() => expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-B"));
    const readCountBeforeLateASuccess = readSpy.mock.calls.filter(([, id]) => id === "bg-b").length;

    await act(async () => {
      deferredStops.get("bg-a")!.shift()!.resolve(makeDetail("bg-a", "sleep 60 && echo A", "LOG-A", "cancelled"));
      await Promise.resolve();
    });
    expect(screen.queryByText("正在读取后台进程…")).toBeNull();
    expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-B");
    expect(readSpy.mock.calls.filter(([, id]) => id === "bg-b")).toHaveLength(readCountBeforeLateASuccess);
    expect((screen.getByRole("button", { name: "停止进程" }) as HTMLButtonElement).disabled).toBe(false);

    // 5. Fast A -> B -> A while A stop is still in flight retains stopping state and does not duplicate POST
    readSpy.mockImplementation(async (_convId, commandId) => (
      commandId === "bg-a" ? makeDetail("bg-a", "sleep 60 && echo A", "LOG-A") : makeDetail("bg-b", "sleep 60 && echo B", "LOG-B")
    ));
    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：cmd A" }));
    await waitFor(() => expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-A"));
    fireEvent.click(screen.getByRole("button", { name: "停止进程" }));
    expect(stopSpy).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：cmd B" }));
    await waitFor(() => expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-B"));
    fireEvent.click(screen.getByRole("button", { name: "查看后台任务：cmd A" }));
    await waitFor(() => expect(screen.getByLabelText("后台进程日志").textContent).toBe("LOG-A"));
    expect((screen.getByRole("button", { name: "正在停止…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(stopSpy).toHaveBeenCalledTimes(3);

    readSpy.mockResolvedValueOnce(makeDetail("bg-a", "sleep 60 && echo A", "LOG-A", "cancelled"));
    await act(async () => {
      deferredStops.get("bg-a")!.shift()!.resolve(makeDetail("bg-a", "sleep 60 && echo A", "LOG-A", "cancelled"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getAllByText("已停止").length).toBeGreaterThan(0));
    expect(useAppStore.getState().draft).toBe("KEEP-OWNED-DRAFT");
  });

  it("W10UX-05: lists owned side chats with unread dot and reopens selected side chat on click", async () => {
    const { markSideChatUnread, useSideChatMetaStore } = await import("./open-side-chat");
    useSideChatMetaStore.setState({ unreadIds: {}, expiredReasons: {} });
    useAppStore.setState({
      conversationId: "conv-active",
      rightPanelOpen: false,
      rightStackTab: "tasks",
      activeSideChatId: null,
      sideChats: {
        "side-owned-1": {
          id: "side-owned-1", ephemeral: false, revision: 4,
          workspaceRoot: "C:\\Desktop\\MiniCode",
          permissionMode: "confirm",
          parentConversationId: "conv-active",
          messages: [{ id: "su1", role: "user", content: "Inspect diff race condition", timestamp: 1, artifacts: [] }],
          isStreaming: false,
          draft: "",
          attachments: [],
          contextRefs: [],
        },
        "side-other-parent": {
          id: "side-other-parent",
          workspaceRoot: "C:\\Desktop\\MiniCode",
          permissionMode: "confirm",
          parentConversationId: "conv-other",
          messages: [{ id: "su2", role: "user", content: "Foreign side chat", timestamp: 1, artifacts: [] }],
          isStreaming: false,
          draft: "",
          attachments: [],
          contextRefs: [],
        },
      },
    });
    markSideChatUnread("side-owned-1");

    const { container } = render(<ChatContextCard />);
    const section = screen.getByTestId("context-card-side-chats");
    expect(section).toBeTruthy();
    expect(section.textContent).toContain("Inspect diff race condition");
    expect(section.textContent).not.toContain("Foreign side chat");
    expect(container.querySelector('[data-side-chat-unread="true"]')).toBeTruthy();

    // FE8-02: cancelling the saved-row action must keep the chat available.
    const sender = vi.fn(() => true);
    registerWebSocketSender(sender);
    const confirmSpy = vi.spyOn(dialogService, "showConfirm").mockResolvedValueOnce(false);
    try {
      fireEvent.click(screen.getByRole("button", { name: "归档聊天" }));
      await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
      expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({ variant: "thread-archive", title: "归档对话？" }));
      expect(sender).not.toHaveBeenCalled();
      expect(useAppStore.getState().sideChats["side-owned-1"]).toBeTruthy();
    } finally {
      confirmSpy.mockRestore();
    }

    fireEvent.click(screen.getByRole("button", { name: "打开侧边聊天：Inspect diff race condition" }));
    expect(useAppStore.getState().activeSideChatId).toBe("side-owned-1");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(useAppStore.getState().rightStackTab).toBe("sidechat");
    expect(useSideChatMetaStore.getState().unreadIds["side-owned-1"]).toBeUndefined();
  });

  it("retries failed discovery, pages the current parent's saved side chats and keeps the ordinary sidebar cursor", async () => {
    const queries: Record<string, unknown>[] = [];
    const page = (data: unknown[], next_cursor: string | null = null) => Response.json({ data, next_cursor,
      backwards_cursor: null, inventory_instance_id: "original-store", inventory_revision: 5 });
    vi.spyOn(protocolApi, "fetchWithTimeout").mockImplementation(async (url, options) => {
      if (!String(url).includes("/api/conversations/list")) return Response.json({});
      const query = JSON.parse(String(options?.body));
      queries.push(query);
      if (queries.length === 1) throw new Error("offline");
      if (query.attached_to_thread_id) return query.cursor ? page([{ id: "peer", title: "Unrelated", attached_to_thread_id: "other" }])
        : page([{ id: "attached", title: "Attached history", attached_to_thread_id: "conv-active", revision: 3 },
          { id: "removed", title: "Archived side", attached_to_thread_id: "conv-active", archived: true }], "next");
      return page([{ id: "legacy", title: "Legacy history", conversation_type: "side_chat", parent_conversation_id: "conv-active", revision: 4 }]);
    });
    useAppStore.setState({ isConnected: true, conversationInventoryInstanceId: "original-store", conversationInventoryRevision: 5,
      conversationDirectory: { nextCursor: "keep-sidebar", projectCursors: {} }, draft: "Keep parent" });
    render(<ChatContextCard />);
    fireEvent.click(await screen.findByRole("button", { name: "重试加载侧边聊天" }));
    await screen.findByText("Attached history");
    expect(screen.getByText("Legacy history")).toBeTruthy();
    expect(screen.queryByText("Unrelated")).toBeNull();
    expect(screen.queryByText("Archived side")).toBeNull();
    expect(queries.slice(1)).toEqual([
      { conversation_type: null, attached_to_thread_id: "conv-active", cursor: null, archived: false, limit: 100, use_state_db_only: true },
      { conversation_type: null, attached_to_thread_id: "conv-active", cursor: "next", archived: false, limit: 100, use_state_db_only: true },
      { conversation_type: "side_chat", parent_thread_id: "conv-active", cursor: null, archived: false, limit: 100, use_state_db_only: true },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "打开侧边聊天：Attached history" }));
    expect(useAppStore.getState()).toMatchObject({ activeSideChatId: "attached", draft: "Keep parent", conversationId: "conv-active",
      conversationDirectory: { nextCursor: "keep-sidebar" }, sideChats: { attached: { parentConversationId: "conv-active", revision: 3 } } });
  });

  it("discards late discovery after switching the parent chat", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    let signal: AbortSignal | null | undefined;
    vi.spyOn(protocolApi, "fetchWithTimeout").mockImplementation(async (url, options) => {
      if (!String(url).includes("/api/conversations/list")) return Response.json({});
      signal = options?.signal;
      return pending;
    });
    useAppStore.setState({ isConnected: true, conversationInventoryInstanceId: "original-store" });
    render(<ChatContextCard />);
    await waitFor(() => expect(signal).toBeDefined());
    act(() => useAppStore.setState({ conversationId: "other" }));
    expect(signal?.aborted).toBe(true);
    await act(async () => finish(Response.json({ data: [{ id: "late", title: "Other history", attached_to_thread_id: "conv-active" }],
      next_cursor: null, inventory_instance_id: "original-store", inventory_revision: 5 })));
    expect(useAppStore.getState().conversations.find(row => row.id === "late")).toBeUndefined();
    expect(screen.queryByText("重试加载侧边聊天")).toBeNull();
  });

  const savedSide = {
    id: "side-saved", parentConversationId: "conv-active", workspaceRoot: "C:\\Desktop\\MiniCode",
    messages: [{ id: "s1", role: "user" as const, content: "Saved history", timestamp: 1 }],
    draft: "Keep side draft", isStreaming: false, ephemeral: false, revision: 4,
  };

  it("keeps local and ephemeral composers accessible without an archive action", () => {
    useAppStore.setState({ sideChats: {
      local: { ...savedSide, id: "local", revision: undefined, ephemeral: undefined },
      temp: { ...savedSide, id: "temp", ephemeral: true },
    } });
    render(<ChatContextCard />);
    expect(screen.getAllByRole("button", { name: "打开侧边聊天：Saved history" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "归档聊天" })).toBeNull();
  });

  it.each(["side-only", "directory-only", "both", "attached"])("archives a saved %s side chat, undoes and redoes without navigating the parent", async mode => {
    const id = savedSide.id;
    const confirm = vi.spyOn(dialogService, "showConfirm").mockResolvedValue(true);
    const commands: string[] = [];
    let revision = 4;
    registerWebSocketSender(command => {
      if (command.type !== "conversation.archive" && command.type !== "conversation.unarchive") throw new Error(command.type);
      expect(command.conversation_id).toBe(id);
      expect(command).not.toHaveProperty("archive_navigation");
      expect(command).not.toHaveProperty("restore_pin");
      commands.push(command.type);
      queueMicrotask(() => handleCommandResultEvent({ type: "command.result", command: command.type,
        client_command_id: command.client_command_id, level: revision === 4 ? "warning" : "success", message: "",
        data: { conversation_id: id, archived: command.type === "conversation.archive", revision: ++revision } }));
      return true;
    });
    useAppStore.setState(state => ({ draft: "Keep parent draft", activeSideChatId: mode === "directory-only" ? null : id,
      sideChatOpen: mode !== "directory-only",
      sideChats: mode === "directory-only" ? {} : {
        [id]: { ...savedSide, isStreaming: true },
        sibling: { ...savedSide, id: "sibling", draft: "", messages: [] },
      },
      conversations: mode === "side-only" ? state.conversations : [...state.conversations, {
        id, title: "Saved history", updatedAt: "", revision, parentConversationId: "conv-active",
        ...(mode === "attached" ? { conversationType: "main" as const, attachedToThreadId: "conv-active" } : { conversationType: "side_chat" as const }),
      }],
    }));
    render(<ChatContextCard />);
    const archiveButton = screen.getByRole("button", { name: "归档聊天" });
    expect(archiveButton.querySelector('svg[data-source-icon="archive-light-16"]')?.getAttribute("width")).toBe("16");
    await act(async () => { fireEvent.click(archiveButton); });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ variant: "thread-archive",
      title: mode === "directory-only" ? "归档对话？" : "停止并归档此聊天？" }));
    expect(commands).toEqual(["conversation.archive"]);
    expect(screen.queryByText("Saved history")).toBeNull();
    const archived = useAppStore.getState();
    if (mode !== "directory-only") {
      expect(archived.activeSideChatId).toBe("sibling");
      expect(archived.sideChats[id]).toMatchObject({ tabClosed: true, archived: true, revision: 5, draft: "Keep side draft" });
    }
    if (mode !== "side-only") expect(archived.conversations.find(row => row.id === id)).toMatchObject({ archived: true, revision: 5 });
    const history = async (direction: "undo" | "redo") => act(async () => {
      expect(dispatchQueuedMessageHistory(direction)).toBe(true);
      await waitForQueuedMessageHistory();
    });
    await history("undo");
    expect(screen.getByText("Saved history")).toBeTruthy();
    if (mode !== "directory-only") {
      expect(useAppStore.getState().activeSideChatId).toBe("sibling");
      expect(useAppStore.getState().sideChats[id]).toMatchObject({ archived: false, tabClosed: true, revision: 6 });
    }
    await history("redo");
    expect(commands).toEqual(["conversation.archive", "conversation.unarchive", "conversation.archive"]);
    expect(screen.queryByText("Saved history")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ draft: "Keep parent draft", conversationId: "conv-active", pendingConversationSwitchId: null });
  });

  it.each(["failure", "unconfirmed", "stale", "host-change"])("keeps a saved tab and skips history after a %s archive receipt", async mode => {
    vi.spyOn(dialogService, "showConfirm").mockResolvedValue(true);
    const toast = vi.spyOn(toastContainer, "pushToast");
    const id = savedSide.id;
    useAppStore.setState({ sideChats: { [id]: savedSide }, activeSideChatId: id, sideChatOpen: true });
    registerWebSocketSender(command => {
      if (mode === "host-change") window.__MINICODE_RUNTIME__ = { windowInstanceId: "new-window" } as typeof window.__MINICODE_RUNTIME__;
      queueMicrotask(() => handleCommandResultEvent({ type: "command.result", command: command.type,
        client_command_id: command.client_command_id, level: mode === "failure" ? "error" : "success", message: "archive failed",
        data: { conversation_id: id, archived: mode !== "unconfirmed", revision: mode === "stale" ? 3 : 5 } }));
      return true;
    });
    const previousRuntime = window.__MINICODE_RUNTIME__;
    try {
      render(<ChatContextCard />);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "归档聊天" })); });
      expect(toast).toHaveBeenCalledWith(expect.any(String), "error");
      expect(useAppStore.getState().sideChats[id]).toEqual(savedSide);
      expect(useAppStore.getState().activeSideChatId).toBe(id);
      expect(dispatchQueuedMessageHistory("undo")).toBe(false);
    } finally {
      window.__MINICODE_RUNTIME__ = previousRuntime;
    }
  });

  it("W10UX-10: manages linked Pull Requests in ChatContextCard (attach, hide merged, detach with Undo)", async () => {
    const prLinks = await import("../lib/conversation-pr-links");
    const workspacePrs = await import("../protocol/workspace-prs");
    prLinks.resetConversationPrLinksForTests();
    const fetchPrsSpy = vi.spyOn(workspacePrs, "fetchWorkspacePullRequests").mockResolvedValue({
      available: true,
      eligible: true,
      authenticated: true,
      message: "",
      items: [
        { number: 108, title: "Merged cleanup", state: "MERGED", url: "https://github.com/org/repo/pull/108", headRefName: "cleanup", baseRefName: "main" },
      ],
    });
    try {
      prLinks.attachConversationPr("conv-active", {
        number: 108,
        title: "Merged cleanup",
        state: "MERGED",
        url: "https://github.com/org/repo/pull/108",
      });
      render(<ChatContextCard />);

      const prSection = screen.getByTestId("context-card-pull-requests");
      expect(prSection.textContent).toContain("#108 Merged cleanup");

      // Attach existing PR manually via input
      fireEvent.click(screen.getByRole("button", { name: "关联已有拉取请求" }));
      fireEvent.change(screen.getByRole("textbox", { name: "拉取请求编号或链接" }), {
        target: { value: "https://github.com/org/repo/pull/42" },
      });
      fireEvent.click(screen.getByRole("button", { name: "关联" }));
      expect(prSection.textContent).toContain("#42 PR #42");

      // Toggle Hide merged PRs
      fireEvent.click(screen.getByRole("button", { name: "隐藏已合并" }));
      expect(prSection.textContent).not.toContain("#108 Merged cleanup");
      expect(prSection.textContent).toContain("#42 PR #42");

      // Detach PR #42 and restore via Undo
      fireEvent.click(screen.getByRole("button", { name: "移除关联 PR #42" }));
      expect(prSection.textContent).not.toContain("#42 PR #42");
      const undoBar = screen.getByTestId("context-card-pr-undo");
      expect(undoBar.textContent).toContain("#42");
      fireEvent.click(screen.getByRole("button", { name: "撤销" }));
      expect(prSection.textContent).toContain("#42 PR #42");
    } finally {
      fetchPrsSpy.mockRestore();
      prLinks.resetConversationPrLinksForTests();
    }
  });

});
