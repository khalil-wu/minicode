import { openWorkspaceReviewTab } from "../desktop/workspaceTabsBridge";
import { useAppStore } from "../stores";
import { sendClientCommand, sendClientCommandAwaitResult, commandResultSucceeded } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { openSettings } from "../lib/settings-navigation";
import { openAutomations } from "../lib/automations-navigation";
import { openCodeReview } from "../lib/code-review-navigation";
import { openWorkspaceGitView } from "../shell/codeSidebarStore";
import { setThreadReadState } from "../chat/threadReadState";
import { desktop, openExternal } from "../desktop/runtime";
import { copyText } from "../lib/clipboard";
import { getActiveComposerPromptInput } from "../composer/composer-prompt-input";
import { getAppLocale } from "../i18n";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { useSpotlightStore } from "../overlays/spotlight-store";
import type { ShortcutActionId } from "../lib/keyboard-shortcuts";

const CAPTURE_APPSHOT_EVENT_NAME = "minicode:capture-appshot";

let mruCursor = 0;
let traceRecordingActive = false;

export function runExtendedShortcutAction(
  action: ShortcutActionId,
  getRecentThreadIds: () => string[],
): boolean {
  const s = useAppStore.getState();
  const isEn = getAppLocale() === "en-US";

  if (action === "temporaryChat") {
    s.startConversationDraft({ ...currentNewConversationOptions(s), temporary: true } as Parameters<typeof s.startConversationDraft>[0]);
    pushToast(isEn ? "Started temporary chat" : "已开始临时聊天", "info", 1800);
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
    const unread = s.conversations.filter(c => c.hasUnreadTurn && c.readState);
    if (unread.length === 0) {
      pushToast(isEn ? "All chats are already read." : "所有聊天均为已读状态。", "info", 1600);
      return true;
    }
    void Promise.all(unread.map(c => setThreadReadState(c.id, false, c.readState!.revision)))
      .then(() => pushToast(isEn ? `Cleared ${unread.length} unread chat(s)` : `已清除 ${unread.length} 个未读标记`, "success", 2000))
      .catch((err) => pushToast(String(err), "error"));
    return true;
  }
  if (action === "togglePriorityFilter") {
    window.dispatchEvent(new CustomEvent("sidebar:toggle-activity-view"));
    return true;
  }
  if (action === "searchChatsPrevious") {
    useSpotlightStore.getState().openSpotlight?.("chats" as never);
    if (!useSpotlightStore.getState().open) useSpotlightStore.getState().toggleSpotlight();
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
    const ids = getRecentThreadIds();
    const targetId = ids[Number(recentMatch[1]) - 1];
    if (targetId) s.requestConversationSwitch(targetId);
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
    s.reopenClosedEditorTab();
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
    void import("../chat/openSideChat").then(({ openNewSideChat, requestSideChatComposerFocus }) => {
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
  if (action === "switchToMode1") { s.setAppMode("cowork"); return true; }
  if (action === "switchToMode2") { s.setAppMode("code"); return true; }
  if (action === "switchToMode3") { s.setAppMode("chat"); return true; }
  const envMatch = action.match(/^environmentAction([1-9])$/);
  if (envMatch) {
    const slot = Number(envMatch[1]);
    window.dispatchEvent(new CustomEvent("environment:run-action-slot", { detail: { slot } }));
    pushToast(isEn ? `Triggered environment action #${slot}` : `已触发环境动作 #${slot}`, "info", 1800);
    return true;
  }
  if (action === "gitCommit") {
    if (s.appMode === "code") openWorkspaceGitView();
    else openWorkspaceReviewTab();
    window.dispatchEvent(new CustomEvent("git:open-commit"));
    return true;
  }
  if (action === "gitCreatePullRequest" || action === "gitCreateDraftPullRequest") {
    openCodeReview();
    window.dispatchEvent(new CustomEvent("git:create-pr", { detail: { draft: action === "gitCreateDraftPullRequest" } }));
    return true;
  }
  if (action === "gitCreateBranch") {
    if (s.appMode === "code") openWorkspaceGitView();
    else openWorkspaceReviewTab();
    window.dispatchEvent(new CustomEvent("git:create-branch"));
    return true;
  }
  if (action === "gitMergePullRequest") {
    openCodeReview();
    window.dispatchEvent(new CustomEvent("git:merge-pr"));
    return true;
  }
  if (action === "gitOpenPullRequest") {
    const active = s.conversations.find(c => c.id === s.conversationId);
    const prRef = active?.resourceReferences?.find(r => r.attachment_type === "pull_request");
    const url = prRef?.payload && typeof prRef.payload === "object" && typeof (prRef.payload as Record<string, unknown>).url === "string"
      ? String((prRef.payload as Record<string, unknown>).url)
      : "";
    if (url) void openExternal(url);
    else openCodeReview();
    return true;
  }
  if (action === "gitToggleBlame") {
    window.dispatchEvent(new Event("editor:toggle-git-blame"));
    return true;
  }
  if (action === "screenshotToCurrentChat" || action === "screenshotToNewChat") {
    if (action === "screenshotToNewChat") {
      s.startConversationDraft(currentNewConversationOptions(s));
    }
    window.dispatchEvent(new CustomEvent("composer:capture-region-screenshot", { detail: { target: action === "screenshotToNewChat" ? "new" : "current" } }));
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
    traceRecordingActive = !traceRecordingActive;
    window.dispatchEvent(new CustomEvent("diagnostics:trace-recording", { detail: { active: traceRecordingActive } }));
    pushToast(
      traceRecordingActive
        ? (isEn ? "Trace recording started" : "已开始诊断追踪录制")
        : (isEn ? "Trace recording stopped" : "已停止诊断追踪录制"),
      "info",
      2200,
    );
    return true;
  }
  if (action === "forceReloadSkills") {
    sendClientCommand({ type: "skills.list" });
    pushToast(isEn ? "Reloading skills…" : "正在强制重载技能列表…", "info", 1800);
    return true;
  }
  if (action === "openSkills") {
    s.setAppMode("cowork");
    window.dispatchEvent(new CustomEvent("navigation:open-plugins"));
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
  if (action === "openAvatarOverlay") {
    const api = desktop() as (ReturnType<typeof desktop> & { pets?: { toggleOverlay?: () => Promise<unknown> } }) | undefined;
    if (typeof api?.pets?.toggleOverlay === "function") {
      void api.pets.toggleOverlay();
    } else {
      window.dispatchEvent(new CustomEvent("desktop:toggle-avatar-overlay"));
    }
    return true;
  }
  return false;
}
