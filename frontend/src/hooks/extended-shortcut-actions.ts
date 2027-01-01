import { openWorkspaceReviewTab, toggleWorkspaceTabsLayout } from "../desktop/workspace-tabs-bridge";
import { useAppStore } from "../stores";
import { startExtendedConversationDraft } from "../stores/conversation-drafts";
import { sendClientCommand, sendClientCommandAwaitResult, commandResultSucceeded } from "../protocol/ws-outbox";
import { activeLocalEnvironment } from "../protocol/local-environments";
import { pushToast } from "../overlays/ToastContainer";
import { openSettings } from "../lib/settings-navigation";
import { openAutomations } from "../lib/automations-navigation";
import { requestPullRequestCreate, requestPullRequestSelection } from "../lib/changes-panel";
import { openWorkspaceGitView } from "../shell/code-sidebar-store";
import { selectWorkbenchAppMode } from "../shell/workbench-mode-switch";
import { canUpdateThreadReadState, setThreadReadState } from "../chat/thread-read-state";
import { hasNativeLocalThreadReadState } from "../desktop/native-thread-read-state";
import { createElement, type ChangeEvent } from "react";
import { showConfirm } from "../overlays/DialogService";
import { desktop, openExternal } from "../desktop/runtime";
import { copyText } from "../lib/clipboard";
import { captureThreadActionOwner } from "../lib/thread-actions";
import { appendOutputLog } from "../lib/output-channels";
import { getActiveComposerPromptInput } from "../composer/composer-prompt-input";
import { formatSourceMessage, getAppLocale } from "../i18n";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { useSpotlightStore } from "../overlays/spotlight-store";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import type { ShortcutActionId } from "../lib/keyboard-shortcuts";
import type { ConversationMeta } from "../stores/types";

const CAPTURE_APPSHOT_EVENT_NAME = "minicode:capture-appshot";
const MAX_TRACE_EVENTS = 500;

interface TraceRecord {
  at: string;
  kind: string;
  detail?: Record<string, unknown>;
}

interface ActiveTraceSession {
  startedAt: string;
  startedMs: number;
  events: TraceRecord[];
  cleanup: () => void;
}

let mruCursor = 0;
let activeTraceSession: ActiveTraceSession | null = null;

// Codex 925098.u7Oa: combine the sidebar thread keys with the pins before
// sorting. Visiting a thread only affects the separate history commands.
function recentlyUpdatedThreadIds(conversations: readonly ConversationMeta[]) {
  const threads = new Map<string, { updatedAt: number; pinned: boolean }>();
  for (const thread of conversations) {
    if (thread.archived || thread.attachedToThreadId || threads.has(thread.id)) continue;
    const updatedAt = Date.parse(thread.updatedAt);
    threads.set(thread.id, { updatedAt: Number.isFinite(updatedAt) ? updatedAt : -Infinity, pinned: !!thread.pinned });
  }
  return [...threads].sort(([, a], [, b]) => b.updatedAt - a.updatedAt || Number(a.pinned) - Number(b.pinned))
    .map(([id]) => id);
}

function appendTraceRecord(session: ActiveTraceSession, kind: string, detail?: Record<string, unknown>): void {
  if (session.events.length >= MAX_TRACE_EVENTS) {
    session.events.shift();
  }
  session.events.push({ at: new Date().toISOString(), kind, ...(detail ? { detail } : {}) });
}

function startFrontendTraceRecording(): ActiveTraceSession {
  const startedMs = Date.now();
  const session: ActiveTraceSession = {
    startedAt: new Date(startedMs).toISOString(),
    startedMs,
    events: [],
    cleanup: () => {},
  };
  const initial = useAppStore.getState();
  appendTraceRecord(session, "trace.start", {
    conversationId: initial.conversationId,
    workingDirectory: initial.workingDirectory,
    appMode: initial.appMode,
    isConnected: initial.isConnected,
  });
  const unsubStore = useAppStore.subscribe((next, prev) => {
    if (next.conversationId !== prev.conversationId) {
      appendTraceRecord(session, "conversation.change", { from: prev.conversationId, to: next.conversationId });
    }
    if (next.isConnected !== prev.isConnected) {
      appendTraceRecord(session, "connection.change", { isConnected: next.isConnected });
    }
    if (next.isStreaming !== prev.isStreaming) {
      appendTraceRecord(session, "streaming.change", { isStreaming: next.isStreaming, conversationId: next.conversationId });
    }
    if (next.pendingApproval?.requestId !== prev.pendingApproval?.requestId) {
      appendTraceRecord(session, "approval.change", { requestId: next.pendingApproval?.requestId ?? null, tool: next.pendingApproval?.toolName ?? null });
    }
  });
  const onError = (event: ErrorEvent) => {
    appendTraceRecord(session, "window.error", { message: event.message, filename: event.filename, lineno: event.lineno });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    appendTraceRecord(session, "window.unhandledrejection", { reason: String(event.reason) });
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  session.cleanup = () => {
    unsubStore();
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
  appendOutputLog("Runtime", "info", `[trace] Recording started (${session.startedAt})`);
  return session;
}

function stopAndExportFrontendTrace(session: ActiveTraceSession, isEn: boolean): void {
  session.cleanup();
  const stoppedMs = Date.now();
  const stoppedAt = new Date(stoppedMs).toISOString();
  const state = useAppStore.getState();
  appendTraceRecord(session, "trace.stop", {
    durationMs: stoppedMs - session.startedMs,
    eventCount: session.events.length,
  });
  const payload = JSON.stringify({
    startedAt: session.startedAt,
    stoppedAt,
    durationMs: stoppedMs - session.startedMs,
    conversationId: state.conversationId,
    workingDirectory: state.workingDirectory,
    events: session.events,
  }, null, 2);
  appendOutputLog("Runtime", "info", `[trace] Recording stopped (${session.events.length} events, ${stoppedMs - session.startedMs}ms)`);
  if (!state.rightPanelOpen) state.toggleRightPanel();
  state.setRightStackTab("diagnostics");
  const diagnosticsApi = desktop()?.diagnostics;
  if (diagnosticsApi && typeof diagnosticsApi.export === "function") {
    void diagnosticsApi.export({
      extraAttachments: [{ name: `frontend-trace-${stoppedMs}.json`, data: payload }],
    }).then((result) => {
      pushToast(
        result?.archivePath
          ? (isEn ? `Trace exported (${session.events.length} events)` : `诊断追踪已导出（共 ${session.events.length} 条事件）`)
          : (isEn ? `Trace saved (${session.events.length} events)` : `诊断追踪已保存（共 ${session.events.length} 条事件）`),
        "success",
        2600,
      );
    }).catch((err) => {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    });
    return;
  }
  try {
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `minicode-trace-${stoppedMs}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // Non-DOM or jsdom without URL.createObjectURL: Diagnostics output log already captured the trace summary.
  }
  pushToast(
    isEn ? `Trace stopped (${session.events.length} events recorded)` : `诊断追踪已停止（共记录 ${session.events.length} 条事件）`,
    "success",
    2400,
  );
}

export function isTraceRecordingActive(): boolean {
  return activeTraceSession !== null;
}

export function runExtendedShortcutAction(
  action: ShortcutActionId,
  getRecentThreadIds: () => string[],
): boolean {
  const s = useAppStore.getState();
  const isEn = getAppLocale() === "en-US";

  if (action === "temporaryChat") {
    startExtendedConversationDraft({
      ...currentNewConversationOptions(s),
      ephemeral: true,
      memoryMode: "disabled",
      useMemories: false,
    });
    return true;
  }
  if (action === "forkThread") {
    const id = s.conversationId;
    if (!id) return true;
    void sendClientCommandAwaitResult(
      { type: "context.fork", conversation_id: id, create_branch: true, activate: true },
      "context.fork",
    )
      .then((res) => {
        if (!commandResultSucceeded(res)) {
          pushToast(res.message || (isEn ? "Failed to branch chat." : "分支聊天失败。"), "error");
          return;
        }
        const nextId = typeof res.data?.branch_conversation_id === "string"
          ? res.data.branch_conversation_id
          : typeof res.data?.conversation_id === "string"
            ? res.data.conversation_id
            : "";
        if (nextId && nextId !== id) s.requestConversationSwitch(nextId);
        pushToast(isEn ? "Branched chat" : "已创建分支聊天", "success");
      })
      .catch((err) => pushToast(String(err), "error"));
    return true;
  }
  if (action === "nextThreadNeedingAttention") {
    const promptIds = new Set<string>();
    for (const p of [s.pendingApproval, ...s.approvalQueue, s.pendingAskUser, ...s.askUserQueue, s.pendingDiffReview, ...s.diffReviewQueue]) {
      if (p?.conversationId) promptIds.add(p.conversationId);
    }
    const candidates = s.conversations.filter(c => !c.archived && (promptIds.has(c.id) || c.hasUnreadTurn || c.sessionStatus === "waiting"));
    if (candidates.length === 0) {
      pushToast(isEn ? "No chats need attention right now." : "当前没有待关注的聊天。", "info", 1800);
      return true;
    }
    const curIdx = candidates.findIndex(c => c.id === s.conversationId);
    const next = candidates[(curIdx + 1) % candidates.length];
    if (next) s.requestConversationSwitch(next.id);
    return true;
  }
  if (action === "clearAllUnreads") {
    void (async () => {
      const api = hasNativeLocalThreadReadState() ? desktop()?.threadReadState : undefined;
      const preference = await api?.readClearConfirmation();
      if (api && preference?.status !== "ready") throw new Error("Thread read state unavailable");
      const generation = preference?.status === "ready" ? preference.generation : undefined;
      let skipConfirmation = false;
      if (preference?.status !== "ready" || !preference.skipConfirmation) {
        if (!await showConfirm({
          title: isEn ? "Clear all unreads?" : "清除所有未读标记？",
          message: isEn ? "This will mark all chats and scheduled task updates as read" : "这将把所有聊天和定时任务更新标为已读",
          preview: api ? createElement("label", { style: { display: "flex", alignItems: "center", gap: 8 } },
            createElement("input", { type: "checkbox", onChange: (event: ChangeEvent<HTMLInputElement>) => { skipConfirmation = event.target.checked; } }),
            isEn ? "Don’t ask me again" : "不再询问") : undefined,
          confirmLabel: isEn ? "Clear all" : "全部清除", cancelLabel: isEn ? "Cancel" : "取消",
        })) return;
        if (skipConfirmation && (await api?.setClearConfirmation(true, generation))?.status !== "ready") throw new Error("Thread read state unavailable");
      }
      if (api) {
        const snapshot = await api.read(generation);
        if (snapshot.status !== "ready" || (await api.markRead(snapshot.unreadThreadIds, generation)).status !== "ok") throw new Error("Thread read state unavailable");
      } else {
        const unread = useAppStore.getState().conversations.filter(c => c.hasUnreadTurn && canUpdateThreadReadState(c));
        const results = await Promise.all(unread.map(c => setThreadReadState(c.id, false, c.readState?.revision)));
        const failure = results.find(result => !commandResultSucceeded(result));
        if (failure) throw new Error(failure.message || "Thread read state unavailable");
      }
    })().catch(err => pushToast(String(err), "error"));
    return true;
  }
  if (action === "togglePriorityFilter") {
    window.dispatchEvent(new CustomEvent("sidebar:toggle-activity-view", { cancelable: true }));
    return true;
  }
  if (action === "searchChatsPrevious") {
    // Codex 509236 ["searchChatsPrevious", e => c(e, "previous")] dispatches
    // chat-search-command-menu with direction=previous, which always selects
    // the Chats scope and starts from the last chat result.
    useSpotlightStore.getState().openSpotlight({ scope: "chats", direction: "previous" });
    return true;
  }
  if (action === "previousRecentThread" || action === "nextRecentThread") {
    const ids = getRecentThreadIds();
    if (ids.length < 2) return true;
    mruCursor = action === "previousRecentThread"
      ? (mruCursor + 1) % ids.length
      : (mruCursor - 1 + ids.length) % ids.length;
    s.requestConversationSwitch(ids[mruCursor]);
    return true;
  }
  const recentMatch = action.match(/^recentThread([1-6])$/);
  if (recentMatch) {
    const ids = recentlyUpdatedThreadIds(s.conversations);
    const targetId = ids[Number(recentMatch[1]) - 1];
    if (targetId) s.requestConversationSwitch(targetId);
    return true;
  }
  if (action === "copyConversationMarkdown") {
    const owner = captureThreadActionOwner();
    if (!owner) return true;
    void import("../chat/conversation-markdown")
      .then(({ loadConversationMarkdown }) => loadConversationMarkdown(owner))
      .then((markdown) => {
        if (markdown !== null) void copyText(markdown, isEn ? "Copy as Markdown" : "复制为 Markdown");
      })
      .catch((error) => pushToast(error instanceof Error ? error.message : String(error), "error"));
    return true;
  }
  if (action === "composer.queue" || action === "composer.steer") {
    window.dispatchEvent(new CustomEvent(action === "composer.queue" ? "composer:submit-queue" : "composer:submit-steer"));
    return true;
  }
  if (action === "copyConversationPath") {
    const active = s.conversations.find(c => c.id === s.conversationId);
    if (!active) return true;
    const root = active.executionCwd || active.worktreePath || active.workspaceRoot || "";
    const value = root ? `${root.replace(/[\\/]+$/, "")}/${active.id}` : active.id;
    void copyText(value, isEn ? "Conversation path" : "对话路径", isEn ? "Copied conversation path" : "已复制对话路径");
    return true;
  }
  if (action === "toggleWorkspaceTabs") {
    toggleWorkspaceTabsLayout();
    return true;
  }
  if (action === "stepWorkspaceLayout") {
    if (!s.rightPanelOpen) {
      s.toggleRightPanel();
      s.setRightPanelExpanded(false);
    } else if (!s.rightPanelExpanded) {
      s.setRightPanelExpanded(true);
    } else {
      s.setRightPanelExpanded(false);
      s.toggleRightPanel();
    }
    return true;
  }
  if (action === "showWorkspaceTabView") {
    if (!s.rightPanelOpen) s.toggleRightPanel();
    s.setRightPanelExpanded(!s.rightPanelExpanded);
    return true;
  }
  if (action === "closeOtherTabs") {
    window.dispatchEvent(new Event("workspace:close-other-tabs"));
    return true;
  }
  if (action === "reopenClosedTab") {
    if (window.dispatchEvent(new Event("workspace:reopen-closed-tab", { cancelable: true }))) s.reopenClosedEditorTab();
    return true;
  }
  if (action === "editorNavigateBack") {
    window.dispatchEvent(new Event("editor:navigate-back"));
    return true;
  }
  if (action === "editorNavigateForward") {
    window.dispatchEvent(new Event("editor:navigate-forward"));
    return true;
  }
  if (action === "focusMainChat") {
    if (s.rightPanelExpanded) s.setRightPanelExpanded(false);
    const composer = getActiveComposerPromptInput();
    if (composer?.isPrimaryComposer) composer.input.focus();
    else document.querySelector<HTMLElement>("[data-composer-input]")?.focus();
    return true;
  }
  if (action === "focusSideChat") {
    if (!s.rightPanelOpen) s.toggleRightPanel();
    void import("../chat/open-side-chat").then(({ openNewSideChat, requestSideChatComposerFocus }) => {
      if (s.rightStackTab !== "sidechat") {
        if (Object.keys(s.sideChats).length === 0) {
          openNewSideChat({
            conversationId: s.conversationId || "",
            workspaceRoot: s.workingDirectory,
            permissionMode: s.permissionMode,
          });
        } else {
          s.setRightStackTab("sidechat");
        }
      }
      requestSideChatComposerFocus();
    });
    return true;
  }
  if (action === "switchToMode1") { selectWorkbenchAppMode("cowork"); return true; }
  if (action === "switchToMode2") { selectWorkbenchAppMode("code"); return true; }
  if (action === "switchToMode3") { selectWorkbenchAppMode("chat"); return true; }
  const envMatch = action.match(/^environmentAction([1-9])$/);
  if (envMatch) {
    const slot = Number(envMatch[1]);
    const root = (s.workingDirectory || "").trim();
    if (!root) {
      pushToast(
        isEn ? `Open a workspace folder before running environment action #${slot}.` : `请先打开工作区目录再执行环境动作 #${slot}。`,
        "warning",
        2400,
      );
      return true;
    }
    const controller = new AbortController();
    void activeLocalEnvironment(root, controller.signal)
      .then((data) => {
        const target = data.actions?.[slot - 1];
        if (!target || !target.command?.trim()) {
          pushToast(
            isEn ? `Environment action #${slot} is not configured.` : `环境动作 #${slot} 未配置。`,
            "warning",
            2400,
          );
          return;
        }
        const latest = useAppStore.getState();
        const sent = sendClientCommand({
          type: "terminal.exec",
          command: target.command,
          cwd: root,
          workspace_root: root,
          ...(latest.conversationId ? { conversation_id: latest.conversationId } : {}),
          local_environment_action: { config_path: data.config_path, revision: data.revision, index: target.index },
        });
        if (sent) {
          latest.openTerminal();
          pushToast(
            isEn ? `Running environment action: ${target.name}` : `正在执行环境动作：${target.name}`,
            "info",
            1800,
          );
        }
      })
      .catch((err) => {
        pushToast(
          err instanceof Error ? err.message : (isEn ? `Failed to load environment action #${slot}.` : `读取环境动作 #${slot} 失败。`),
          "error",
        );
      });
    return true;
  }
  if (action === "gitCommit") {
    if (s.appMode === "code") openWorkspaceGitView();
    else {
      openWorkspaceReviewTab();
      s.setRightStackTab("diff");
    }
    window.dispatchEvent(new CustomEvent("git:open-commit"));
    return true;
  }
  if (action === "gitCreatePullRequest" || action === "gitCreateDraftPullRequest") {
    const draft = action === "gitCreateDraftPullRequest";
    requestPullRequestCreate(draft);
    s.setPullRequestsOpen(true);
    return true;
  }
  if (action === "gitCreateBranch") {
    if (!s.workingDirectory) {
      pushToast(isEn ? "Open a Git repository before creating a branch." : "请先打开 Git 仓库再创建分支。", "warning", 2200);
      return true;
    }
    if (s.appMode === "code") openWorkspaceGitView();
    window.dispatchEvent(new CustomEvent("git:create-branch", { cancelable: true }));
    return true;
  }
  if (action === "gitMergePullRequest") {
    const active = s.conversations.find(c => c.id === s.conversationId);
    const prRef = active?.resourceReferences?.find(r => r.attachment_type === "pull_request");
    const payload = prRef?.payload && typeof prRef.payload === "object" ? (prRef.payload as Record<string, unknown>) : null;
    const prTarget = typeof payload?.number === "number" || typeof payload?.number === "string"
      ? String(payload.number)
      : typeof payload?.url === "string"
        ? payload.url
        : "";
    if (prTarget) requestPullRequestSelection(prTarget);
    s.setPullRequestsOpen(true);
    return true;
  }
  if (action === "gitOpenPullRequest") {
    const active = s.conversations.find(c => c.id === s.conversationId);
    const prRef = active?.resourceReferences?.find(r => r.attachment_type === "pull_request");
    const url = prRef?.payload && typeof prRef.payload === "object" && typeof (prRef.payload as Record<string, unknown>).url === "string"
      ? String((prRef.payload as Record<string, unknown>).url)
      : "";
    if (url) void openExternal(url);
    else s.setPullRequestsOpen(true);
    return true;
  }
  if (action === "gitToggleBlame") {
    const next = !s.workbenchPreferences.gitBlameInline;
    s.setWorkbenchPreferences({ gitBlameInline: next });
    pushToast(
      next
        ? (isEn ? "Inline Git Blame enabled" : "已开启行内 Git Blame")
        : (isEn ? "Inline Git Blame disabled" : "已关闭行内 Git Blame"),
      "info",
      1600,
    );
    return true;
  }
  if (action === "screenshotToCurrentChat" || action === "screenshotToNewChat") {
    // 49173 eVo.capture / JxAa.j: the native selector owns the interaction.
    // Only the selected image event may create a draft or add an attachment.
    const host = desktop();
    if (!host?.regionScreenshot?.triggerSelection || host.platformInfo?.platform !== "darwin") {
      pushToast(isEn ? "Screen capture is available in MiniCode Desktop on macOS." : "区域截屏功能仅可在 macOS 版 MiniCode 桌面端使用。", "info");
      return true;
    }
    const destination = action === "screenshotToNewChat" ? "new" : "current";
    const failed = () => pushToast(formatSourceMessage(getAppLocale(), { id: "composer.screenshotSelection.error" }), "error");
    void host.regionScreenshot.triggerSelection({ destination }).then(result => {
      if (!result?.cancelled && (!result?.ok || result.hasImage === false)) failed();
    }, failed);
    return true;
  }
  if (action === "browserToggleAnnotationMode") {
    window.dispatchEvent(new Event("browser:toggle-annotation-mode"));
    return true;
  }
  if (action === "browserBookmarkPage") {
    window.dispatchEvent(new Event("browser:bookmark-page"));
    return true;
  }
  if (action === "composerSubmitInBackground") {
    window.dispatchEvent(new CustomEvent("composer:submit-in-background"));
    return true;
  }
  if (action === "composerCaptureAppshot") {
    window.dispatchEvent(new CustomEvent(CAPTURE_APPSHOT_EVENT_NAME));
    return true;
  }
  if (action === "composerAddPhotos") {
    window.dispatchEvent(new CustomEvent("composer:add-photos"));
    return true;
  }
  if (action === "composerAddFiles") {
    window.dispatchEvent(new CustomEvent("composer:add-files"));
    return true;
  }
  if (action === "composerToggleDictation") {
    window.dispatchEvent(new CustomEvent("composer:toggle-dictation"));
    return true;
  }
  if (action === "composerStartVoiceMode") {
    window.dispatchEvent(new CustomEvent("composer:start-voice-mode"));
    return true;
  }
  if (action === "toggleTraceRecording") {
    if (activeTraceSession) {
      const current = activeTraceSession;
      activeTraceSession = null;
      stopAndExportFrontendTrace(current, isEn);
    } else {
      activeTraceSession = startFrontendTraceRecording();
      pushToast(
        isEn ? "Trace recording started (press again to stop & export)" : "已开始诊断追踪录制（再次触发将停止并导出）",
        "info",
        2200,
      );
    }
    return true;
  }
  if (action === "toggleDebugModal") {
    useStandaloneRouteStore.getState().toggleDebugModal();
    return true;
  }
  if (action === "toggleChatFocus") {
    const activeEl = document.activeElement as HTMLElement | null;
    const inSideChat = Boolean(activeEl?.closest(".side-chat-panel, [data-side-chat='true'], .mc-side-chat"));
    const sideComposer = document.querySelector<HTMLElement>(
      ".side-chat-panel textarea, .side-chat-panel [contenteditable='true'], [data-side-chat='true'] textarea, [data-side-chat='true'] [contenteditable='true']",
    );
    const mainComposer = document.querySelector<HTMLElement>(
      ".chat-pane textarea, .chat-pane [contenteditable='true'], [data-testid='composer-input']",
    );
    if (inSideChat) {
      if (mainComposer) mainComposer.focus();
      window.dispatchEvent(new Event("composer:focus"));
      return true;
    }
    if (sideComposer) {
      sideComposer.focus();
      return true;
    }
    if (s.sideChatOpen) {
      window.requestAnimationFrame(() => {
        const delayedSide = document.querySelector<HTMLElement>(
          ".side-chat-panel textarea, .side-chat-panel [contenteditable='true'], [data-side-chat='true'] textarea, [data-side-chat='true'] [contenteditable='true']",
        );
        delayedSide?.focus();
      });
      return true;
    }
    if (mainComposer) mainComposer.focus();
    window.dispatchEvent(new Event("composer:focus"));
    return true;
  }
  if (action === "forceReloadSkills") {
    sendClientCommand({ type: "skills.list" });
    pushToast(isEn ? "Reloading skills…" : "正在强制重载技能列表…", "info", 1800);
    return true;
  }
  if (action === "openSkills") {
    if (s.skillsMarketplaceOpen) {
      useAppStore.setState({ skillsMarketplaceTab: "skills" });
    } else {
      s.toggleSkillsMarketplace("app", "skills");
    }
    return true;
  }
  if (action === "manageTasks") {
    openAutomations();
    return true;
  }
  if (action === "mcpSettings") {
    openSettings("connectors");
    return true;
  }
  if (action === "personalitySettings") {
    openSettings("personalization");
    return true;
  }
  if (action === "importExternalAgent") {
    openSettings("import");
    return true;
  }
  if (action === "openAvatarOverlay" || action === "hideMiniOverlay" || action === "wakeMiniOverlay" || action === "tuckAwayMiniOverlay") {
    const quickChatApi = desktop()?.quickChat;
    const petsApi = desktop()?.pets;
    const reportError = (err: unknown) => pushToast(err instanceof Error ? err.message : String(err), "error");
    const hide = action === "hideMiniOverlay" || action === "tuckAwayMiniOverlay";
    if (hide && quickChatApi?.hide) {
      void quickChatApi.hide().catch(reportError);
      return true;
    }
    if (action === "wakeMiniOverlay" && quickChatApi?.wake) {
      void quickChatApi.wake().catch(reportError);
      return true;
    }
    if (quickChatApi && typeof quickChatApi.toggle === "function") {
      // Codex 49173 openAvatarOverlay/showMiniOverlay owns Alt+Space; MiniCode's
      // Mini overlay window is the appshot Quick Chat panel, so keep them unified.
      void (async () => {
        // Older preloads expose only toggle and a visibility snapshot.
        if (hide || action === "wakeMiniOverlay") {
          const state = typeof quickChatApi.getHotkeyState === "function"
            ? await quickChatApi.getHotkeyState().catch(() => null) : null;
          const visible = state && typeof state.visible === "boolean" ? state.visible : null;
          if (hide && visible === false) return;
          if (action === "wakeMiniOverlay" && visible === true) return;
        }
        await quickChatApi.toggle!();
      })().catch(reportError);
      return true;
    }
    if (!petsApi || typeof petsApi.toggleMini !== "function") {
      if (action === "openAvatarOverlay") openSettings("pets");
      return true;
    }
    if (action === "openAvatarOverlay") {
      void petsApi.toggleMini().catch(reportError);
      return true;
    }
    void (async () => {
      const state = typeof petsApi.getState === "function" ? await petsApi.getState().catch(() => null) : null;
      if (!state || typeof state.miniOpen !== "boolean") return;
      if (hide && state.miniOpen) await petsApi.toggleMini();
      else if (action === "wakeMiniOverlay" && !state.miniOpen) await petsApi.toggleMini();
    })().catch(reportError);
    return true;
  }
  return false;
}
