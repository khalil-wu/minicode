import { useAppStore } from "../stores";
import { getAppLocale } from "../i18n";
import { uniqueMessageId, updateMessagesForConversation } from "../stores/shared-helpers";
import { clearSideChatLocalPrompts, openNewSideChat, projectSideChatDirectory, releaseRemovedSideChatResources } from "./open-side-chat";
import { confirmedConversationDeleteId } from "../protocol/conversation-delete-result";
import { cleanupEvictedConversationMaps } from "../stores/chat-slice";
import { clearGitReviewSelection } from "./diff/git-review-selection";
import { clearReviewExpansion } from "./diff/review-expansion-state";
import type { CommandResultEvent, ServerEvent } from "../protocol/events";
import { isReplayedEvent } from "../protocol/events";
import * as wsOutbox from "../protocol/ws-outbox";
import { applyAuthoritativeEmptyConversationReset } from "./session-events";
import { pushToast } from "../overlays/ToastContainer";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { openAutomations } from "../lib/automations-navigation";
import { openSettings } from "../lib/settings-navigation";
import type { PanelKind, RightStackTab, WorkspaceSlice } from "../stores/types";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { discardPendingUserMessagesForConversation, handleUserMessageAdmission } from "./send-chat-message";
import { deleteConversationComposerDrafts } from "../stores/composer-drafts";
import { clearPromptHistory } from "../composer/prompt-history";
import { clearDiffCommentScope } from "../lib/diff-comment-storage";
import { cancelConversationComposerUploads } from "../composer/uploads";
import { latestProjectionCommandIds } from "../protocol/command-projection";
import { discardConversationDraftsForOwner } from "../stores/conversation-drafts";
import { releaseRetainedInputPreviews } from "../composer/retained-composer-inputs";
import { clearProjectedServiceTier, setProjectedServiceTier } from "../composer/service-tier-state";
import { clearGuardianApprovalState } from "./guardian-approval-state";
import { desktop, isDesktop } from "../desktop/runtime";
import { handoffConversationWorktree } from "../lib/handoff-worktree";
import { saveBlobFile } from "../lib/save-blob";
import { captureThreadActionOwner, executeThreadAction } from "../lib/thread-actions";

export const downloadConversationExport = async (
  filename: string,
  content: string,
  mimeType = "application/json;charset=utf-8",
): Promise<boolean> => {
  const safeFilename = (filename || "minicode-conversation.json")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .slice(0, 180);
  return saveBlobFile(new Blob([content], { type: mimeType }), safeFilename || "minicode-conversation.json");
};

const commandResultStatus = (level?: string): "completed" | "failed" => {
  const normalized = String(level || "").toLowerCase();
  return normalized === "error" || normalized === "failed" ? "failed" : "completed";
};

const toastType = (level?: string): "info" | "success" | "error" => {
  const normalized = String(level || "").toLowerCase();
  if (normalized === "error" || normalized === "failed") return "error";
  if (normalized === "warning") return "info";
  return "info";
};

// Inspect-type slash command results (/usage, /status, /help, /memory, ...) are
// transient feedback, not conversation content. Surface them as an ephemeral
// toast plus a compact activity-trace entry — never as a persistent transcript
// message. (Meaningful persistent notices — context compaction, system_notice,
// guidelines — flow through other paths and are unaffected.)
const surfaceCommandResult = (ev: CommandResultEvent) => {
  const command = String(ev.command || "command").trim() || "command";
  if (command === "subagent.status") return;
  const message = String(ev.message || "").trim();
  if (!message) return;
  const title = ev.title ? String(ev.title).trim() : `/${command.replace(/^\//, "")}`;
  const level = String(ev.level || "").toLowerCase();
  const duration = level === "error" || level === "failed" || level === "warning" ? 7000 : 5000;

  pushToast(`${title} — ${message}`, toastType(ev.level), duration);

  useAppStore.getState().appendAgentProgress({
    id: `command-result-${command}`,
    stage: "status",
    phase: "status",
    status: commandResultStatus(ev.level),
    message,
    label: title,
    summary: message,
    visibility: "compact",
  });
};

const isUserInvokedCommandResult = (command: string): boolean => {
  const normalized = String(command || "").trim();
  // Slash/plugin commands use their user-facing name (for example "usage"
  // or "agent-ui"). Dotted names are control-plane operations owned by a
  // settings panel, menu, or other caller and must never be written into the
  // conversation process area.
  return Boolean(normalized) && !normalized.includes(".");
};

const RIGHT_STACK_TABS = new Set<RightStackTab>([
  "preview",
  "browser",
  "tasks",
  "diff",
  "plan",
  "goal",
  "subagents",
  "artifacts",
  "inspector",
  "diagnostics",
]);

const DOCK_TABS = new Set<WorkspaceSlice["activeBottomTab"]>([
  "terminal",
  "git",
  "tasks",
  "timeline",
  "debug",
  "budget",
]);

const PANEL_KINDS = new Set<PanelKind>([
  "chat",
  "diff",
  "editor",
  "preview",
  "terminal",
  "plan",
  "tasks",
  "subagents",
  "artifacts",
  "inspector",
]);

const SETTINGS_TABS = new Map<string, Parameters<typeof openSettings>[0]>([
  ["general", "general"],
  ["appearance", "appearance"],
  ["notifications", "notifications"],
  ["personalization", "personalization"],
  ["pets", "pets"],
  ["pet", "pets"],
  ["shortcuts", "shortcuts"],
  ["keyboard", "shortcuts"],
  ["provider", "provider"],
  ["model", "provider"],
  ["plugins", "plugins"],
  ["skills", "skills"],
  ["connectors", "connectors"],
  ["mcp", "connectors"],
  ["browser", "browser"],
  ["computer-use", "computerUse"],
  ["computeruse", "computerUse"],
  ["scheduler", "scheduler"],
  ["automations", "scheduler"],
  ["code-review", "codeReview"],
  ["codereview", "codeReview"],
  ["code-navigation", "codeReview"],
  ["codenavigation", "codeReview"],
  ["workspacegit", "workspaceGit"],
  ["workspace-git", "workspaceGit"],
  ["git", "workspaceGit"],
  ["features", "features"],
  ["advanced", "advanced"],
  ["archived", "archived"],
]);

const splitUiAction = (action: string): [string, string] => {
  const [name, ...rest] = action.split(":");
  return [name.trim().toLowerCase(), rest.join(":").trim().toLowerCase()];
};

const titleCase = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

const openRightStack = (tab: RightStackTab) => {
  const state = useAppStore.getState();
  state.setAppMode("code");
  state.setRightStackTab(tab);
};

const openDock = (tab: WorkspaceSlice["activeBottomTab"]) => {
  useAppStore.getState().openBottomTab(tab);
};

const openPanel = (kind: PanelKind) => {
  const state = useAppStore.getState();
  const existing = state.panelSlots.find((slot) => slot.kind === kind);
  if (existing) {
    state.focusPanel(existing.id);
    return;
  }
  state.addPanel({ id: `${kind}-${Date.now()}`, kind, label: titleCase(kind) });
};

const handleUiAction = (
  data?: CommandResultEvent["data"] & { ui_action?: string; tab?: string; panel?: string; component?: string },
): boolean => {
  const rawAction = String(data?.ui_action || "").trim();
  if (!rawAction) return false;

  const state = useAppStore.getState();
  const [action, suffix] = splitUiAction(rawAction);
  const capabilities = state.runtimeCapabilities;

  if (action === "open_skills_marketplace") {
    if (!state.skillsMarketplaceOpen) state.toggleSkillsMarketplace();
    wsOutbox.sendClientCommand({ type: "skills.list" });
    wsOutbox.sendClientCommand({ type: "skills.marketplace.list" });
    return true;
  }

  if (action === "open_settings") {
    const tab = (suffix || String(data?.tab || "").trim().toLowerCase());
    openSettings(SETTINGS_TABS.get(tab));
    return true;
  }

  if (action === "open_quick_open") {
    if (!capabilityFeatureEnabled(capabilities, "global_search", true)) return true;
    if (!state.quickOpenVisible) state.toggleQuickOpen();
    return true;
  }

  if (action === "open_agent_editor") {
    if (!capabilityFeatureEnabled(capabilities, "agent_editor", true)) return true;
    if (!state.agentEditorOpen) state.toggleAgentEditor();
    return true;
  }

  if (action === "open_automations") {
    openAutomations();
    return true;
  }

  if (action === "open_live_artifacts") {
    if (!state.liveArtifactsOpen) state.toggleLiveArtifacts();
    return true;
  }

  if (action === "open_right_stack" && RIGHT_STACK_TABS.has(suffix as RightStackTab)) {
    openRightStack(suffix as RightStackTab);
    return true;
  }

  if (action === "open_right_stack" && suffix === "terminal") {
    openDock("terminal");
    return true;
  }

  if (action === "open_dock" && DOCK_TABS.has(suffix as WorkspaceSlice["activeBottomTab"])) {
    openDock(suffix as WorkspaceSlice["activeBottomTab"]);
    return true;
  }

  const panel = suffix || String(data?.panel || "").trim().toLowerCase();
  if (action === "open_panel" && PANEL_KINDS.has(panel as PanelKind)) {
    openPanel(panel as PanelKind);
    return true;
  }

  if (action === "open_side_chat") {
    const rawData = data as { conversation_id?: unknown; prompt?: unknown } | undefined;
    const requestedConversationId = typeof rawData?.conversation_id === "string" ? rawData.conversation_id.trim() : "";
    const prompt = typeof rawData?.prompt === "string" ? rawData.prompt.trim() : "";
    const targetConversation = requestedConversationId
      ? state.conversations.find((item) => item.id === requestedConversationId)
      : undefined;
    if (targetConversation) {
      const workspaceRoot = targetConversation.executionCwd
        || targetConversation.worktreePath
        || targetConversation.workspaceRoot
        || state.workingDirectory;
      openNewSideChat({
        conversationId: targetConversation.id,
        workspaceRoot,
        permissionMode: state.permissionMode,
        ...(prompt ? { initialPrompt: prompt } : {}),
      });
      return true;
    }
    const owner = captureThreadActionOwner();
    if (owner) {
      openNewSideChat({
        conversationId: requestedConversationId || owner.id,
        workspaceRoot: owner.workspaceRoot,
        permissionMode: owner.permissionMode,
        ...(prompt ? { initialPrompt: prompt } : {}),
      });
      return true;
    }
    if (requestedConversationId || prompt) {
      openNewSideChat({
        conversationId: requestedConversationId,
        workspaceRoot: state.workingDirectory,
        permissionMode: state.permissionMode,
        ...(prompt ? { initialPrompt: prompt } : {}),
      });
      return true;
    }
    state.toggleSideChat();
    return true;
  }

  if (action === "toggle_pet") {
    const petAction = String((data as { pet_action?: string } | undefined)?.pet_action || "toggle").trim().toLowerCase();
    const pets = isDesktop() ? desktop()?.pets : undefined;
    if (!pets) {
      openSettings("pets");
      return true;
    }
    void pets.getState().then((petState) => {
      const nextVisible = petAction === "show" ? true : petAction === "hide" ? false : !petState.miniOpen;
      return pets.update({ petVisible: nextVisible });
    }).catch((error) => pushToast(error instanceof Error ? error.message : String(error), "error"));
    return true;
  }

  if (action === "rename_thread") {
    const owner = captureThreadActionOwner();
    if (owner) void executeThreadAction("renameThread", owner);
    return true;
  }

  if (action === "delete_thread") {
    const owner = captureThreadActionOwner();
    if (owner) void executeThreadAction("deleteChat", owner);
    return true;
  }

  if (action === "handoff_worktree") {
    const rawData = data as { conversation_id?: unknown } | undefined;
    const targetConversationId = typeof rawData?.conversation_id === "string" ? rawData.conversation_id.trim() : "";
    if (targetConversationId) {
      const targetConversation = state.conversations.find((item) => item.id === targetConversationId);
      if (targetConversation?.archived) return true;
      const fallbackTitle = getAppLocale() === "en-US" ? "Forked chat" : "分叉对话";
      void handoffConversationWorktree(targetConversationId, targetConversation?.title || fallbackTitle, "worktree");
      return true;
    }
    const owner = captureThreadActionOwner();
    if (owner && owner.isGitRepo && !owner.archived && !owner.gitIsolated) {
      void handoffConversationWorktree(owner.id, owner.title, "worktree");
    }
    return true;
  }

  return false;
};

export const handleCommandResultEvent = (e: ServerEvent): boolean => {
  if (e.type !== "command.result") return false;

  const ev = e as CommandResultEvent & {
    data?: CommandResultEvent["data"] & {
      conversation_id?: string;
      needs_force?: boolean;
      removed?: boolean;
      error?: string;
      ui_action?: string;
      filename?: string;
      mime_type?: string;
      content?: string;
      budget?: {
        used?: number;
        total?: number;
        breakdown?: Record<string, number>;
      };
    };
  };

  handleUserMessageAdmission(ev);
  if (wsOutbox.commandResultSucceeded(ev) && ev.data && "service_tier" in ev.data) {
    const tierOwner = typeof ev.data.conversation_id === "string"
      ? ev.data.conversation_id
      : useAppStore.getState().conversationId;
    setProjectedServiceTier(tierOwner, (ev.data as { service_tier?: unknown }).service_tier);
  }
  if (
    !isReplayedEvent(ev)
    && ev.command === "personality"
    && wsOutbox.commandResultSucceeded(ev)
    && (ev.data as { notice_kind?: unknown } | undefined)?.notice_kind === "personality_changed"
  ) {
    const targetConversationId = typeof ev.data?.conversation_id === "string" && ev.data.conversation_id
      ? ev.data.conversation_id
      : useAppStore.getState().conversationId;
    const personality = String((ev.data as { personality?: unknown } | undefined)?.personality || "default").trim() || "default";
    if (targetConversationId) {
      const noticeId = uniqueMessageId("personality-changed");
      useAppStore.setState((state) => updateMessagesForConversation(state, targetConversationId, (messages) => [
        ...messages,
        {
          id: noticeId,
          role: "system",
          content: ev.message || `Switched to ${personality} personality.`,
          systemNoticeTitle: getAppLocale() === "en-US"
            ? `Switched to ${personality} personality`
            : `已切换为 ${personality} 风格`,
          artifacts: [],
          timestamp: Date.now(),
        },
      ]));
    }
  }
  if (ev.command === "clear" && wsOutbox.commandResultSucceeded(ev) && typeof ev.data?.conversation_id === "string") {
    clearDiffCommentScope(ev.data.conversation_id);
    clearGuardianApprovalState(ev.data.conversation_id);
    if (!isReplayedEvent(ev)) {
      applyAuthoritativeEmptyConversationReset(ev.data.conversation_id, { resetMessages: true });
    }
  }
  // Resolve the owning operation before doing any generic presentation. A
  // settings page waiting on this result owns its inline state/toast; surfacing
  // the same MCP/plugin/scheduler result as agent progress mixes control-plane
  // UI into the conversation and produces duplicate feedback.
  const consumedByCaller = wsOutbox.resolveClientCommandResult(ev);
  // The originating window must match the pending operation. Other windows
  // receive a committed deletion fact without the originating command ID.
  const id = confirmedConversationDeleteId(ev);
  if (id && (consumedByCaller || (!e.client_command_id && !ev.data?.client_command_id))) {
    if (useAppStore.getState().sideChats[id]) releaseRemovedSideChatResources(id);
    clearSideChatLocalPrompts(id);
    clearProjectedServiceTier(id);
    clearGuardianApprovalState(id);
    discardPendingUserMessagesForConversation(id);
    clearGitReviewSelection(id);
    clearReviewExpansion(id);
    clearDiffCommentScope(id);
    cancelConversationComposerUploads(id);
    discardConversationDraftsForOwner(id);
    for (const input of Object.values(useAppStore.getState().retainedComposerInputs)) {
      if (input.owner.kind === "conversation" && input.owner.id === id) releaseRetainedInputPreviews(input);
    }
    useAppStore.getState().clearPendingProviderProgress(id);
    useAppStore.setState(state => {
      const { [id]: _deletedStream, ...conversationStreaming } = state.conversationStreaming;
      const { [id]: _deletedDiff, ...turnDiffs } = state.turnDiffs;
      const terminalRemovalFeedbackByConversation = { ...state.terminalRemovalFeedbackByConversation };
      const terminatingTerminalSessions = Object.fromEntries(
        Object.entries(state.terminatingTerminalSessions).filter(([, entry]) => entry.conversationId !== id),
      );
      delete terminalRemovalFeedbackByConversation[id];
      return {
        ...cleanupEvictedConversationMaps(state, [id], { preserveDrafts: false }),
        ...projectSideChatDirectory(state, [], new Set([id])),
        conversations: state.conversations.filter(row => row.id !== id),
        conversationStreaming, turnDiffs,
        terminalRemovalFeedbackByConversation,
        terminatingTerminalSessions,
        retainedComposerInputs: Object.fromEntries(Object.entries(state.retainedComposerInputs)
          .filter(([, input]) => input.owner.kind !== "conversation" || input.owner.id !== id)) };
    });
    clearPromptHistory({ conversationId: id });
    void deleteConversationComposerDrafts(id).catch(error => {
      useAppStore.setState({ composerDraftStorageError: error instanceof Error ? error.message : String(error) });
      pushToast(`无法删除会话的输入恢复数据：${error instanceof Error ? error.message : String(error)}`, "error");
    });
  }

  const envelope = ev as CommandResultEvent & { conversation_id?: string; workspace_root?: string };
  const owner = typeof ev.data?.conversation_id === "string" ? ev.data.conversation_id : envelope.conversation_id;
  const workspaceRoot = typeof ev.data?.workspace_root === "string" ? ev.data.workspace_root : envelope.workspace_root;
  if (
    ev.command === "conversation.switch"
    && ev.level !== "success"
    && owner === useAppStore.getState().pendingConversationSwitchId
    && (!e.client_command_id || !latestProjectionCommandIds.get("active-conversation")
      || e.client_command_id === latestProjectionCommandIds.get("active-conversation"))
  ) {
    useAppStore.setState({ pendingConversationSwitchId: null });
    useAppStore.getState().requestGitChanges();
    if (!consumedByCaller) pushToast(ev.message, toastType(ev.level), 7000);
  }
  const targetsActiveScope = () => owner !== undefined && typeof workspaceRoot === "string"
    && owner === (useAppStore.getState().conversationId || "")
    && workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory);

  if (commandResultStatus(ev.level) === "failed") {
    const state = useAppStore.getState();
    const comparison = state.gitChanges.comparison;
    if ((ev.command === "diff.git_working_tree" || ev.command === "diff.git_staged")
      && comparison?.requestId && e.client_command_id === comparison.requestId && targetsActiveScope()
      && !state.pendingConversationSwitchId && !state.pendingConversationCreateId) {
      state.setGitChanges({ comparison: { ...comparison, loading: false, error: ev.message || "无法加载 Git 更改" } });
    }
    const requestId = ev.command === "diff.git_working_tree"
      ? state.gitChanges.workingTreeRequestId
      : ev.command === "diff.git_staged" ? state.gitChanges.stagedRequestId : undefined;
    if (requestId && e.client_command_id === requestId && targetsActiveScope()
      && !state.pendingConversationSwitchId && !state.pendingConversationCreateId) {
      state.setGitChanges({ loading: false, error: ev.message || "无法加载 Git 更改" });
      if (!consumedByCaller) pushToast(ev.message || "无法加载 Git 更改", "error", 5000);
    }
  }

  if (
    ev.command === "usage" &&
    ev.data?.budget?.used != null &&
    ev.data.budget.total != null &&
    targetsActiveScope()
  ) {
    const used = ev.data.budget.used;
    const total = ev.data.budget.total;
    const breakdown = ev.data.budget.breakdown;
    const s = useAppStore.getState();
    const currentUsage = useAppStore.getState().contextUsage;
    const buckets = breakdown
      ? Object.entries(breakdown).map(([name, tokens]) => ({ name, used: tokens, limit: 0 }))
      : [];
    s.setBudget(buckets, total > 0 ? used / total : 0);
    s.setContextUsage({
      used,
      limit: total,
      compactedAt: currentUsage?.compactedAt,
      compactSummary: currentUsage?.compactSummary,
    });
  }

  const uiAction = typeof ev.data?.ui_action === "string" ? ev.data.ui_action.trim() : "";
  const envelopeConversationId = typeof envelope.conversation_id === "string" ? envelope.conversation_id : "";
  const dataConversationId = typeof ev.data?.conversation_id === "string" ? ev.data.conversation_id.trim() : "";
  const targetsUiActionScope = targetsActiveScope()
    || (
      (uiAction === "handoff_worktree" || uiAction === "open_side_chat")
      && (
        !envelopeConversationId
        || envelopeConversationId === (useAppStore.getState().conversationId || "")
        || (Boolean(dataConversationId) && envelopeConversationId === dataConversationId)
      )
      && (!workspaceRoot || workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory))
    );
  if (targetsUiActionScope) handleUiAction(ev.data);

  if (ev.command === "send_message" && typeof ev.data?.message_id === "string") {
    const messageId = ev.data.message_id;
    const recipient = typeof ev.data.recipient === "string" ? ev.data.recipient : "";
    const deliveryStatus = commandResultStatus(ev.level) === "failed" ? "failed" : "sent";
    const state = useAppStore.getState();
    const ownedAgents = owner === state.conversationId
      ? state.subagents : owner ? state.conversationAgentStates[owner]?.subagents ?? [] : [];
    const target = ownedAgents.find((subagent) =>
      (recipient && subagent.id === recipient)
      || subagent.messages?.some((message) => message.messageId === messageId)
    );
    if (target) {
      state.updateSubagent(target.id, {
        messages: (target.messages ?? []).map((message) =>
          message.messageId === messageId ? { ...message, deliveryStatus } : message,
        ),
      }, owner || undefined);
    }
  }

  if (
    ev.command === "conversation.export" &&
    typeof ev.data?.content === "string" &&
    typeof ev.data?.filename === "string"
  ) {
    void downloadConversationExport(ev.data.filename, ev.data.content, ev.data.mime_type)
      .catch(error => pushToast(error instanceof Error ? error.message : String(error), "error", 5000));
  }

  if (!consumedByCaller && targetsActiveScope() && isUserInvokedCommandResult(ev.command)
    && (!e.client_command_type || isUserInvokedCommandResult(e.client_command_type))) {
    surfaceCommandResult(ev);
  }

  if (ev.command === "conversation.worktree.cleanup") {
    if (ev.data?.removed && ev.data.conversation_id) {
      const workspaceRoot = typeof ev.data.workspace_root === "string" ? ev.data.workspace_root : "";
      useAppStore.setState((state) => ({
        conversations: state.conversations.map((conversation) =>
          conversation.id === ev.data?.conversation_id
            ? {
                ...conversation,
                gitIsolated: false,
                worktreePath: undefined,
                executionCwd: workspaceRoot || conversation.workspaceRoot,
                gitBranch: undefined,
                ...(workspaceRoot ? { workspaceRoot } : {}),
              }
            : conversation,
        ),
      }));
      const state = useAppStore.getState();
      if (state.conversationId === ev.data.conversation_id && workspaceRoot) state.setWorkingDirectory(workspaceRoot);
    }
  }

  if (ev.command === "conversation.worktree.handoff.execute" && ev.data?.completed && ev.data.conversation_id) {
    const conversationId = String(ev.data.conversation_id);
    useAppStore.setState((state) => ({
      conversations: state.conversations.map((conversation) => conversation.id === conversationId ? {
        ...conversation,
        workspaceRoot: String(ev.data?.workspace_root || conversation.workspaceRoot || ""),
        executionCwd: String(ev.data?.execution_cwd || ev.data?.worktree_path || ev.data?.workspace_root || "") || undefined,
        worktreePath: String(ev.data?.worktree_path || "") || undefined,
        gitBranch: String(ev.data?.git_branch || "") || undefined,
        gitIsolated: Boolean(ev.data?.git_isolated),
      } : conversation),
    }));
    // conversation.switched already activated this conversation's workspace.
    // The receipt follows the same execution directory (the worktree for an
    // isolated task) instead of resetting the editor to the project checkout.
    const state = useAppStore.getState();
    const executionRoot = String(ev.data?.execution_cwd || ev.data?.worktree_path || ev.data?.workspace_root || "");
    if (state.conversationId === conversationId && executionRoot) state.setWorkingDirectory(executionRoot);
  }

  return true;
};
