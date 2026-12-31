import { useI18n, type Translate } from "../i18n";
import { browserOwnerId } from "../stores/browser-workbench";
import { useBrowserAnnotationSubmission } from "../chat/browser-annotation-submission";
import { releaseLinkedBrowserComment } from "../chat/browser-comment-link";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ComponentType } from "react";
import { useCachedOfficialAgentSelection } from "../hooks/useOfficialAgentSelection";
import { desktop, type EmbeddedBrowserState, type RemoteDesktopConnection } from "../desktop/runtime";
import { apiBase, authHeaders } from "../protocol/api";
import { buildApprovalResponseCommand } from "../protocol/prompt-responses";
import { continueHomeAfterBackgroundSubmit, getDraftExtendedOptions, readSelectedLocalEnvironment } from "../stores/conversation-drafts";
import {
  clearConsumedIncludeUncommitted,
  getDraftMemoryOverride,
  migrateDraftMemoryToConversation,
  PENDING_DRAFT_SLOT_ID,
  readSelectedIncludeUncommitted,
  recordMaterializedConversationMemoryState,
  syncPendingOptionsIntoDraft,
} from "./composer-draft-options-state";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import type {
  ComposerBrowserAccessPrompt,
  ComposerLegacyWslBannerState,
  ComposerRemoteReconnectNotice,
  ComposerSlashCardKind,
  ComposerToolSuggestionCard,
  ComposerWindowsSandboxNotice,
} from "./ComposerExtendedModals";
import { useAppStore } from "../stores";
import { pendingPlanImplementation, PlanImplementationPrompt } from "../chat/PlanImplementationPrompt";
import { promptDraftKey } from "../stores/prompt-drafts";
import { deriveSendState } from "../lib/send-state";
import { sendChatMessage } from "../chat/send-chat-message";
import { normalizeSourceImageMetadata } from "../components/image-preview/image-preview-source-metadata";
import type { LocalUserMessageFormat } from "../chat/local-user-message-formats";
import { captureSteerTurnId } from "../lib/steer-command";
import type { AppStore, ChatMessage, ComposerQuote, FollowUpBehavior, MessageAttachmentRef } from "../stores/types";
import { ContextChipRegion } from "./ActionChipRegion";
import { AttachmentStrip } from "./AttachmentStrip";
import { ComposerTip } from "./ComposerTip";
import { ComposerTextarea } from "./ComposerTextarea";
import { appendComposerTokenAnchor, composerTokenAtSelection, type ComposerSelection } from "./input-selection";
import { FooterRow } from "./FooterRow";
import { ProjectScopePicker } from "./ProjectScopePicker";
import { QueuedMessageList } from "./QueuedMessageList";
import { dismissFullAccessWarningForSession, dismissFullAccessWarningForThirtyDays, isFullAccessWarningSuppressed } from "./full-access-warning";
import { cancelQueuedMessageEdit, installQueuedEditRecovery } from "./queued-message-edit";
import { recordAppUndo } from "./queued-message-undo";
import { focusComposerSurface } from "./focus-composer-surface";
import { cancelRetainedInputEdit, completeRetainedInputEdit, discardRetainedComposerInput, installRetainedInputEditRecovery, retainFailedComposerInput, retainPendingComposerInput } from "./retained-composer-inputs";
import {
  appendPromptHistory,
  clearPromptHistory,
  readPromptHistory,
  readPromptHistoryEntries,
  type PromptHistoryEntry,
} from "./prompt-history";
import { uploadComposerFiles, captureComposerOwner, findComposerAttachment, acceptAttachmentConversationOwner, deleteDraftUploadedAttachment, type CapturedComposerOwner } from "./uploads";
import {
  detectComposerDragKind,
  parseDraggedThreadPayload,
  parseDraggedWorkspaceFilePayload,
  type ComposerDragKind,
} from "./pasted-text";
import { PersistentTurnProgress, usePersistentTurn } from "./PersistentTurn";
import { TurnPlanProgress } from "../chat/components/TurnPlanProgress";
import { MessageQuote } from "../chat/components/MessageQuote";
import { SelectionQuoteStrip } from "../chat/SelectedTextOverlay";
import { ThreadReferencePicker, ThreadReferenceStrip } from "./ThreadReferencePicker";
import {
  addThreadReference,
  formatThreadReferencesPromptBlock,
  getThreadReferences,
  parseThreadDeepLinks,
  removeSubmittedThreadReferences,
  restoreThreadReferences,
  subscribeThreadReferences,
  transferThreadReferences,
  validateThreadReferencesAvailability,
  type ThreadReference,
} from "../lib/thread-references";
import { currentSettingsHost } from "../protocol/settings-host";
import {
  clearSelectionQuotes,
  formatSelectionQuotesForBackend,
  getSelectionQuotes,
  restoreSelectionQuotes,
  selectSelectionQuotes,
  selectionQuoteOwnerKey,
  summarizeSelectionQuotesForDisplay,
  transferSelectionQuotes,
  useSelectionQuoteStore,
} from "../chat/selection-quote-store";
import { commandResultSucceeded, LONG_COMMAND_RESULT_TIMEOUT_MS, sendClientCommand, sendClientCommandAwaitResult, sendPromptResponseCommand } from "../protocol/ws-outbox";
import { toBackendPermissionMode } from "../protocol/permissions";
import { fetchWorkspaceGitWorktree, switchWorkspaceGitWorktree } from "../protocol/workspace";
import * as workspaceFolder from "../workspace/open-workspace-folder";
import { handoffConversationWorktree } from "../lib/handoff-worktree";
import { useBackgroundHandoffTask } from "../lib/thread-handoff-state";
import { pushToast } from "../overlays/ToastContainer";
import { getWebSocket } from "../hooks/useWebSocket";
import { buildContextNativeAttachments, buildContextPayload } from "./context-payload";
import {
  executeRuntimeSlashCommand,
  getActiveRuntimeSlashCommand,
  parseComposerShellCommand,
  parseRuntimeSlashInput,
  resolveRuntimeSlashMenuSelection,
  syncRuntimeSlashPanelForDraft,
} from "../lib/runtime-commands";
import { buildInterruptCommand, hasInterruptFence } from "../lib/interrupt-command";
import { dictationController } from "./dictation-controller";
import { isImageComposerAttachment, modelSupportsImageInputs } from "./image-input-support";
import { workspaceFilePathsEqual, workspaceRootsEqual } from "../lib/workspace-path";
import { hasBlockingComposerPrompt, hasLocalPendingPromptForConversation } from "../lib/pending-prompts";
import { uniqueMessageId, updateMessagesForConversation } from "../stores/shared-helpers";
import { activeComposerOwnerKey, composerDraftOf, composerWorkspaceKey, isComposerConversationDeleted, isEphemeralConversation } from "../stores/composer-drafts";
import type { CommandResultEvent } from "../protocol/events";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import type { CodeReviewOwner } from "./CodeReviewMenu";
import { createCodeReview } from "../protocol/code-review";
import type { CodeReviewOptions } from "../protocol/code-review-types";
import { publishCodeReview } from "../chat/code-review";
import { recentGuardianDenials } from "../chat/guardian-approval-state";
import { cloneDiffComments, formatDiffCommentsPrompt, type DiffComment } from "../lib/diff-comments";
import { clearSubmittedDiffComments, getDiffCommentScope, readComposerDiffCommentState, removeDiffComment, restoreSubmittedDiffComments,
  subscribeDiffComments } from "../lib/diff-comment-storage";
import { diffCommentKey } from "../lib/diff-comments";
import { DiffCommentAttachments } from "./DiffCommentAttachments";
import { claimSubmittedDraft } from "./submitted-draft-claim";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import { emptyComposerDraft } from "../stores/composer-drafts";
import { GoalBar } from "./GoalBar";
import { enterComposerGoalMode, isGoalConsumableAttachment, isGoalSelectionReference, submitComposerGoal } from "./goal-state";
import { hasRichComposerContent, inlineComposerReferences, type RichComposerDocument } from "./rich-composer-document";
import { composerReferenceMarkdown, composerSkillReference, conversationIdFromReference, type ComposerReferenceInsertion, type InlineComposerReference } from "./composer-references";
import { formatComposerAppshots, useAppshotComposer } from "../desktop/appshots";
import type { ComposerContextSuggestion, ComposerInputHandle, RichComposerInputHandle } from "./RichComposerEditor";
import { getLostWorktreeState, restoreTrackedWorktree } from "../chat/WorktreeRestoreBanner";

let initialCatalogRequested = false;
let remoteGhostPredictSupported: boolean | null = null;

type MenuOverlayProps = ComponentProps<typeof import("./MenuOverlay").MenuOverlay>;
type MenuOverlayComponent = ComponentType<MenuOverlayProps>;
let menuOverlaySurface: MenuOverlayComponent | undefined;
let menuOverlayPromise: Promise<MenuOverlayComponent> | undefined;

export function loadComposerMenuOverlay(): Promise<MenuOverlayComponent> {
  return menuOverlayPromise ??= import("./MenuOverlay").then((module) => {
    menuOverlaySurface = module.MenuOverlay;
    return menuOverlaySurface;
  }, (error) => { menuOverlayPromise = undefined; throw error; });
}

function LazyMenuOverlay(props: MenuOverlayProps) {
  const [Surface, setSurface] = useState<MenuOverlayComponent | undefined>(() => menuOverlaySurface);
  useEffect(() => {
    if (Surface) return;
    let active = true;
    void loadComposerMenuOverlay().then((loaded) => { if (active) setSurface(() => loaded); });
    return () => { active = false; };
  }, [Surface]);
  return Surface ? <Surface {...props} /> : null;
}

type PromptHistoryOverlayProps = ComponentProps<typeof import("./PromptHistoryOverlay").PromptHistoryOverlay>;
type PromptHistoryOverlayComponent = ComponentType<PromptHistoryOverlayProps>;
let promptHistorySurface: PromptHistoryOverlayComponent | undefined;
let promptHistoryPromise: Promise<PromptHistoryOverlayComponent> | undefined;

export function loadPromptHistoryOverlay(): Promise<PromptHistoryOverlayComponent> {
  return promptHistoryPromise ??= import("./PromptHistoryOverlay").then((module) => {
    promptHistorySurface = module.PromptHistoryOverlay;
    return promptHistorySurface;
  }, (error) => { promptHistoryPromise = undefined; throw error; });
}

function LazyPromptHistoryOverlay(props: PromptHistoryOverlayProps) {
  const [Surface, setSurface] = useState<PromptHistoryOverlayComponent | undefined>(() => promptHistorySurface);
  useEffect(() => {
    if (Surface) return;
    let active = true;
    void loadPromptHistoryOverlay().then((loaded) => { if (active) setSurface(() => loaded); });
    return () => { active = false; };
  }, [Surface]);
  return Surface ? <Surface {...props} /> : null;
}

const GuardianApprovalMenu = lazy(() => import("./GuardianApprovalMenu").then(module => ({ default: module.GuardianApprovalMenu })));
const CodeReviewMenu = lazy(() => import("./CodeReviewMenu").then(module => ({ default: module.CodeReviewMenu })));
const InlineAgentPrompt = lazy(() => import("../chat/InlineAgentPrompt").then(module => ({ default: module.InlineAgentPrompt })));
const ComposerSlashInlineCard = lazy(() => import("./ComposerExtendedModals").then(module => ({ default: module.ComposerSlashInlineCard })));
const ComposerSketchModal = lazy(() => import("./ComposerExtendedModals").then(module => ({ default: module.ComposerSketchModal })));
const ManagedWorktreeGuideModal = lazy(() => import("./ComposerExtendedModals").then(module => ({ default: module.ManagedWorktreeGuideModal })));
const RemoteHostErrorModal = lazy(() => import("./ComposerExtendedModals").then(module => ({ default: module.RemoteHostErrorModal })));
const ComposerStatusBanners = lazy(() => import("./ComposerExtendedModals").then(module => ({ default: module.ComposerStatusBanners })));

const BROWSER_TOOL_RE = /(?:browser|navigate|web_fetch|fetch_url|open_url|playwright|cdp)/i;
const BROWSER_BLOCKED_ERR_RE = /(?:blocked|policy|not allowed|permission|disallowed|ERR_BLOCKED_BY_CLIENT|origin)/i;
const MISSING_TOOL_ERR_RE = /(?:tool\s+not\s+found|unknown\s+tool|not\s+connected|mcp\s+server|plugin\s+not\s+installed|connector\s+not\s+configured|未连接|未安装|未配置)/i;

function parseHttpOrigin(raw: unknown): { origin: string; host: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { origin: parsed.origin, host: parsed.host };
  } catch {
    return null;
  }
}

const AUDIO_RECORDING_MAX_BYTES = Math.floor(37.5 * 1024 * 1024);
const audioOwnerIsCurrent = (owner: CapturedComposerOwner, allowMaterialization = false) => {
  const state = useAppStore.getState();
  if (!workspaceRootsEqual(state.workingDirectory, owner.workspaceRoot)) return false;
  const materializedConversationId = owner.draftId ? state.conversationDrafts[owner.draftId]?.conversationId : undefined;
  const conversationId = owner.conversationId || (allowMaterialization ? materializedConversationId : "");
  const sameDraft = state.activeConversationDraftId === owner.draftId;
  if (state.pendingConversationSwitchId && !(allowMaterialization && owner.draftId && sameDraft
    && state.pendingConversationSwitchId === materializedConversationId)) return false;
  return ((state.conversationId || "") === owner.conversationId && sameDraft)
    || Boolean(allowMaterialization && conversationId && state.conversationId === conversationId
      && (!state.activeConversationDraftId || sameDraft));
};
type AudioUpload = { owner: CapturedComposerOwner; ids: string[]; cancel: () => void };
const WORKTREE_TIP_DISMISSED_KEY = "minicode:worktree-tip-dismissed:v1";
const LEGACY_WSL_PATH_RE = /^(?:\\\\|\/\/)wsl(?:\$|\.localhost)[\\/]/i;
const selectedContextReferences = (state: Pick<AppStore, "richDraft" | "selectedMentions" | "selectedSkills" | "attachments">) => [
  ...(state.richDraft
    ? [...inlineComposerReferences(state.richDraft), ...state.selectedMentions.filter(reference => reference.kind === "browser_annotation")]
    : [...state.selectedMentions, ...state.selectedSkills]),
  ...state.attachments.flatMap(attachment => attachment.contextRef ? [attachment.contextRef] : []),
];

// Agent prompts and template slash commands share the context pipeline:
// resolves the target conversation, uploads @mention/skill context attachments,
// and guards against conversation switches mid-upload. Returns null when the
// send must abort (a toast has already been shown).
const buildOutgoingContext = async (requestedConversationId: string, tr: Translate, stateAtSend = useAppStore.getState(),
  submittedComments?: readonly DiffComment[], onFailure?: (reason: string) => void, queryText?: string) => {
  const targetConversationId = String(
    requestedConversationId || stateAtSend.conversationId || "",
  ).trim();
  const contextRefs = selectedContextReferences(stateAtSend);
  const comments = cloneDiffComments(submittedComments ?? readComposerDiffCommentState(getDiffCommentScope(
    targetConversationId || stateAtSend.activeConversationDraftId, stateAtSend.workingDirectory)).comments);
  const skillInvocations = stateAtSend.richDraft ? "" : buildSkillInvocationLine(stateAtSend.selectedSkills);
  // Named chat links are already in the message. Keep their metadata for history
  // without repeating the same link in a separate URL context block.
  const promptRefs = stateAtSend.richDraft && queryText ? contextRefs.filter(ref =>
    ref.kind !== "url" || !conversationIdFromReference(ref.path) || !queryText.includes(composerReferenceMarkdown(ref))) : contextRefs;
  const hasCodebaseRef = promptRefs.some((ref) => ref.kind === "workbench" && ref.source === "codebase");
  const contextPayload = hasCodebaseRef
    ? await buildContextPayload(promptRefs, { query: queryText, workspaceRoot: stateAtSend.workingDirectory })
    : await buildContextPayload(promptRefs);
  let nativeContext: Awaited<ReturnType<typeof buildContextNativeAttachments>> = {
    attachments: [] as Record<string, unknown>[],
    attachmentRefs: [] as MessageAttachmentRef[],
    notes: "",
    conversationId: targetConversationId || undefined,
  };
  try {
    nativeContext = await buildContextNativeAttachments(
      contextRefs,
      getWebSocket()?.sessionId,
      targetConversationId,
      stateAtSend.workingDirectory,
    );
  } catch (error) {
    onFailure?.(error instanceof Error ? error.message : String(error));
    console.warn("Failed to build native context attachments:", error);
    pushToast(
      error instanceof Error ? error.message : tr("上下文附件上传失败，请重试。"),
      "error",
      4500,
    );
    return null;
  }
  const currentState = useAppStore.getState();
  if (
    !targetConversationId
    && (currentState.conversationId !== stateAtSend.conversationId
      || !workspaceRootsEqual(currentState.workingDirectory, stateAtSend.workingDirectory))
  ) {
    pushToast(tr("会话或工作区已切换，本次发送已取消；请回到原输入后重试。"), "warning", 4500);
    return null;
  }
  if (nativeContext.notes) {
    pushToast(tr("部分上下文附件无法读取，已在消息中标明。"), "warning", 4200);
  }
  const resolvedConversationId = String(
    nativeContext.conversationId || targetConversationId,
  ).trim();
  if (
    targetConversationId
    && resolvedConversationId
    && resolvedConversationId !== targetConversationId
  ) {
    pushToast(tr("附件所属会话已变化，请切回原会话后重试。"), "error", 4500);
    return null;
  }
  if (
    !targetConversationId
    && resolvedConversationId
    && !await acceptAttachmentConversationOwner(resolvedConversationId)
  ) {
    pushToast(tr("附件已绑定到另一个会话，请切回该会话后发送。"), "warning", 4500);
    return null;
  }
  const prefix = [skillInvocations, contextPayload, nativeContext.notes, formatComposerAppshots(stateAtSend.attachments)].filter(Boolean).join("\n\n");
  return {
    stateAtSend,
    contextRefs: [...contextRefs, ...comments.map(comment => ({ kind: "diff_comment" as const,
      name: comment.position.path, path: comment.position.path, comment }))],
    comments,
    prefix,
    attachments: nativeContext.attachments,
    attachmentRefs: nativeContext.attachmentRefs,
    conversationId: resolvedConversationId || targetConversationId || undefined,
  };
};

// MiniCode's strip lives outside the editor document. Keep the drop as one
// history entry and limit undo/redo to reference objects owned by this drop.
function recordThreadDrop(owner: string, conversationId: string | null, added: ThreadReference[]) {
  const current = getThreadReferences(owner);
  let references = added.filter(ref => current.includes(ref));
  if (!references.length) return;
  let undone = false;
  const stop = subscribeThreadReferences(() => {
    if (undone) return;
    const live = getThreadReferences(owner);
    references = references.filter(ref => live.includes(ref));
    if (!references.length) history.invalidate();
  });
  const history = recordAppUndo({
    ownerId: owner, expiresAfterMs: 60_000, switchToOwnerOnRestore: false, undoToast: null,
    onFinalize: stop,
    undo: async () => {
      undone = true;
      removeSubmittedThreadReferences(owner, references);
    },
    redo: async () => {
      undone = false;
      // A pending send can still hold the previous objects in its receipt.
      references = references.map(ref => ({ ...ref }));
      if (!restoreThreadReferences(owner, references, conversationId)) history.invalidate();
    },
  });
}

export const Composer = ({ minimal = false }: { minimal?: boolean } = {}) => {
  useEffect(installQueuedEditRecovery, []);
  useEffect(installRetainedInputEditRecovery, []);
  const { t: tr, locale, formatMessage } = useI18n();
  const persistentTurn = usePersistentTurn(minimal);
  const draft = useAppStore((s) => s.draft);
  const richDraft = useAppStore(s => s.richDraft);
  const setDraft = useAppStore((s) => s.setDraft);
  const quotedMessage = useAppStore((s) => s.quotedMessage);
  const clearQuotedMessage = useAppStore((s) => s.clearQuotedMessage);
  const isStreaming = useAppStore((s) => s.isStreaming);
  const permissionMode = useAppStore((s) => s.permissionMode);
  const [fullAccessWarningSuppressed, setFullAccessWarningSuppressed] = useState(() => isFullAccessWarningSuppressed());
  const emptyConversation = useAppStore((s) => s.messages.length === 0);
  const dictationPhase = useSyncExternalStore(dictationController.subscribe, () => dictationController.getSnapshot().phase);
  const dictationActive = dictationPhase === "recording" || dictationPhase === "transcribing";
  const isConnected = useAppStore((s) => s.isConnected);
  const slashPanelOpen = useAppStore((s) => s.slashPanelOpen);
  const mentionPanelOpen = useAppStore((s) => s.mentionPanelOpen);
  const openSlashPanel = useAppStore((s) => s.openSlashPanel);
  const closeSlashPanel = useAppStore((s) => s.closeSlashPanel);
  const openMentionPanel = useAppStore((s) => s.openMentionPanel);
  const closeMentionPanel = useAppStore((s) => s.closeMentionPanel);
  const clearAttachments = useAppStore((s) => s.clearAttachments);
  const addSelectedMention = useAppStore((s) => s.addSelectedMention);
  const clearSelectedMentions = useAppStore((s) => s.clearSelectedMentions);
  const clearSelectedSkills = useAppStore((s) => s.clearSelectedSkills);
  const removeSelectedSkill = useAppStore((s) => s.removeSelectedSkill);
  const setMentionResults = useAppStore((s) => s.setMentionResults);
  const selectedSkills = useAppStore((s) => s.selectedSkills);
  const selectedMentions = useAppStore((s) => s.selectedMentions);
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const hasPendingPrompt = useAppStore((s) => hasLocalPendingPromptForConversation([
    s.pendingApproval, ...s.approvalQueue, s.pendingAskUser, ...s.askUserQueue,
    s.pendingDiffReview, ...s.diffReviewQueue,
  ], s.conversationId));
  const hasPendingApproval = useAppStore(hasBlockingComposerPrompt);
  const skillCatalog = useAppStore((s) => s.availableSkills);
  const activeGoal = useAppStore((s) => capabilityFeatureEnabled(s.runtimeCapabilities, "goals") ? s.activeGoal : null);
  const goalMode = useAppStore((s) => s.goalMode && capabilityFeatureEnabled(s.runtimeCapabilities, "goals"));
  const currentModel = useAppStore((s) => s.currentModel);
  const conversationId = useAppStore(state => state.conversationId);
  const activeDraftId = useAppStore(state => state.activeConversationDraftId);
  const draftOfficialAccount = useAppStore(state => state.activeConversationDraftId ? state.conversationDrafts[state.activeConversationDraftId]?.officialAccount : undefined);
  const cachedOfficialSelection = useCachedOfficialAgentSelection(conversationId);
  const subagents = useAppStore((s) => s.subagents);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const latestSettledAssistantMessage = useAppStore((s) => {
    if (s.isStreaming || s.messages.length === 0) return null;
    const last = s.messages[s.messages.length - 1];
    return last?.role === "assistant" ? last : null;
  });
  const pendingApproval = useAppStore((s) => s.pendingApproval);
  const runtimeSession = useAppStore((s) => s.runtimeSession);
  const workspaceGit = useAppStore((s) => s.workspaceGit);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const selectionQuoteOwner = selectionQuoteOwnerKey(conversationId, activeDraftId);
  const selectionQuotes = useSelectionQuoteStore(selectSelectionQuotes(selectionQuoteOwner));
  const threadRefOwnerKey = conversationId || activeDraftId || "draft:default";
  const temporaryChat = useAppStore(isEphemeralConversation);
  const [threadPickerOpen, setThreadPickerOpen] = useState(false);
  const [activeSlashCard, setActiveSlashCard] = useState<ComposerSlashCardKind | null>(null);
  const [sketch, setSketch] = useState<{ owner: CapturedComposerOwner; id: number } | null>(null);
  const sketchOwnerRef = useRef<CapturedComposerOwner | null>(null);
  const sketchIdRef = useRef(0);
  const closeSketch = useCallback(() => {
    sketchOwnerRef.current = null;
    setSketch(null);
  }, []);
  const openSketch = useCallback(() => {
    if (minimal || useAppStore.getState().pendingConversationSwitchId) return;
    const owner = captureComposerOwner();
    sketchOwnerRef.current = owner;
    setSketch({ owner, id: ++sketchIdRef.current });
  }, [minimal]);
  useEffect(() => {
    const unsubscribe = useAppStore.subscribe(() => {
      const owner = sketchOwnerRef.current;
      if (owner && !audioOwnerIsCurrent(owner, true)) closeSketch();
    });
    return () => { unsubscribe(); sketchOwnerRef.current = null; };
  }, [closeSketch]);
  const [worktreeGuideOpen, setWorktreeGuideOpen] = useState(false);
  const [worktreeTipDismissed, setWorktreeTipDismissed] = useState(() => {
    try { return typeof localStorage !== "undefined" && localStorage.getItem(WORKTREE_TIP_DISMISSED_KEY) === "1"; } catch { return false; }
  });
  const [subagentsExpanded, setSubagentsExpanded] = useState(false);
  const [missingWorkingDirRoot, setMissingWorkingDirRoot] = useState<string | null>(null);
  const [ghostPrediction, setGhostPrediction] = useState("");
  const [ghostDismissedForDraft, setGhostDismissedForDraft] = useState("");
  const showMessagePredictions = useAppStore((s) => s.workbenchPreferences.showMessagePredictions);
  const [slowStartNotice, setSlowStartNotice] = useState(false);
  const [browserEventAccessPrompt, setBrowserEventAccessPrompt] = useState<ComposerBrowserAccessPrompt | null>(null);
  const [dismissedBrowserPromptKeys, setDismissedBrowserPromptKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedToolSuggestionIds, setDismissedToolSuggestionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [remoteConnections, setRemoteConnections] = useState<RemoteDesktopConnection[]>([]);
  const [remoteConnectionsLoaded, setRemoteConnectionsLoaded] = useState(false);
  const [remoteCountdown, setRemoteCountdown] = useState(0);
  const [remoteReconnectError, setRemoteReconnectError] = useState<string | null>(null);
  const [remoteErrorModalOpen, setRemoteErrorModalOpen] = useState(false);
  const [sandboxRetrying, setSandboxRetrying] = useState(false);
  const [sandboxSetupError, setSandboxSetupError] = useState<string | null>(null);
  const [sandboxDismissed, setSandboxDismissed] = useState(false);
  const [envDetectedPlatformWin, setEnvDetectedPlatformWin] = useState(
    () => desktop()?.platformInfo?.platform === "win32",
  );
  const [dismissedWslPath, setDismissedWslPath] = useState<string | null>(null);
  const [audioRecordingState, setAudioRecordingState] = useState<{ active: boolean; elapsedSec: number }>({ active: false, elapsedSec: 0 });
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const executionTargetBusyRef = useRef(false);
  useEffect(() => {
    const onOpenPicker = () => setThreadPickerOpen(true);
    window.addEventListener("composer:open-thread-reference-picker", onOpenPicker);
    return () => window.removeEventListener("composer:open-thread-reference-picker", onOpenPicker);
  }, []);
  useEffect(() => {
    if (minimal) return;
    const isEn = locale === "en-US";
    const onSwitchExecutionTarget = (event: Event) => {
      const target = (event as CustomEvent<{ target?: "local" | "worktree" }>).detail?.target;
      if (target !== "local" && target !== "worktree") return;
      if (executionTargetBusyRef.current) return;
      void (async () => {
        executionTargetBusyRef.current = true;
        try {
          const state = useAppStore.getState();
          const workspaceRoot = (state.workingDirectory || "").trim();
          if (!workspaceRoot) {
            pushToast(
              isEn ? "Select a project folder before switching execution target." : "请先选择项目目录，再切换执行目标。",
              "warning",
            );
            window.dispatchEvent(new CustomEvent("composer:open-project-picker"));
            return;
          }
          const conv = state.conversationId
            ? state.conversations.find((item) => item.id === state.conversationId)
            : undefined;
          if (conv?.archived) {
            pushToast(
              isEn ? "Unarchive this chat before switching its execution target." : "请先取消归档当前会话，再切换执行目标。",
              "warning",
            );
            return;
          }
          const hasGitRepo = Boolean(
            state.gitChanges?.isGitRepo
            || state.workspaceGit?.branch
            || state.workspaceGit?.isWorktree
            || conv?.gitBranch
            || conv?.worktreePath
            || conv?.gitIsolated,
          );
          if (conv) {
            if (target === "worktree" && !hasGitRepo) {
              pushToast(
                isEn ? "Current folder is not a Git repository; worktree isolation is unavailable." : "当前目录不是 Git 仓库，无法切换到隔离 Worktree。",
                "warning",
              );
              return;
            }
            const convIsWorktree = Boolean(conv.gitIsolated || conv.worktreePath);
            if ((target === "worktree") === convIsWorktree) {
              pushToast(
                target === "worktree"
                  ? (isEn ? "This chat is already running in an isolated worktree." : "当前会话已在隔离 Worktree 中运行。")
                  : (isEn ? "This chat is already running in the local workspace." : "当前会话已在本地工作区中运行。"),
                "info",
              );
              return;
            }
            await handoffConversationWorktree(conv.id, conv.title || tr("新聊天"), target);
            return;
          }
          if (target === "worktree") {
            if (!hasGitRepo) {
              pushToast(
                isEn ? "Current folder is not a Git repository; worktree isolation is unavailable." : "当前目录不是 Git 仓库，无法创建隔离 Worktree。",
                "warning",
              );
              return;
            }
            if (state.workspaceGit?.isWorktree) {
              pushToast(
                isEn ? "Already in an isolated Git worktree." : "当前已位于隔离 Git Worktree 中。",
                "info",
              );
              return;
            }
            const activeDraftExt = getDraftExtendedOptions(state.activeConversationDraftId) ?? getDraftExtendedOptions(PENDING_DRAFT_SLOT_ID);
            const activeDraftOverride = getDraftMemoryOverride(state.activeConversationDraftId);
            const selectedEnv = activeDraftExt?.environmentName || readSelectedLocalEnvironment(workspaceRoot);
            const includeUncommitted = readSelectedIncludeUncommitted(workspaceRoot, state.activeConversationDraftId);
            const effectiveMemoryMode = activeDraftExt?.ephemeral
              ? "disabled"
              : activeDraftExt?.memoryMode
                ?? (typeof activeDraftOverride?.generateMemories === "boolean"
                  ? (activeDraftOverride.generateMemories ? "enabled" : "disabled")
                  : undefined);
            const effectiveUseMemories = activeDraftExt?.ephemeral
              ? false
              : typeof activeDraftExt?.useMemories === "boolean"
                ? activeDraftExt.useMemories
                : activeDraftOverride?.useMemories;
            const created = await sendClientCommandAwaitResult(
              {
                type: "conversation.create",
                conversation_type: "main",
                ...(activeDraftExt?.ephemeral ? { ephemeral: true } : {}),
                git_isolated: true,
                workspace_root: workspaceRoot,
                permission_mode: toBackendPermissionMode(state.permissionMode),
                ...(state.workspaceGit?.branch ? { base_branch: state.workspaceGit.branch } : {}),
                ...(selectedEnv ? { environment_name: selectedEnv } : {}),
                ...(includeUncommitted ? { include_uncommitted: true } : {}),
                ...(effectiveMemoryMode ? { memory_mode: effectiveMemoryMode } : {}),
                ...(typeof effectiveUseMemories === "boolean" ? { use_memories: effectiveUseMemories } : {}),
              },
              "conversation.create",
              { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS, silent: true },
            );
            if (!commandResultSucceeded(created)) {
              pushToast(
                created.message || (isEn ? "Worktree setup failed" : "创建隔离 Worktree 失败"),
                "error",
              );
              return;
            }
            const createdConvId = typeof created.data?.conversation_id === "string" ? created.data.conversation_id : "";
            if (!activeDraftExt?.ephemeral && createdConvId && (effectiveMemoryMode || typeof effectiveUseMemories === "boolean")) {
              recordMaterializedConversationMemoryState(createdConvId, {
                memoryMode: effectiveMemoryMode,
                useMemories: effectiveUseMemories,
              });
            }
            clearConsumedIncludeUncommitted(workspaceRoot);
            pushToast(isEn ? "Isolated worktree ready" : "已切换到新隔离 Worktree", "success");
            return;
          }
          if (!state.workspaceGit?.isWorktree) {
            pushToast(
              isEn ? "Already in the local workspace." : "当前已位于本地工作区。",
              "info",
            );
            return;
          }
          const mainPath = state.workspaceGit.mainRepoPath
            || (await fetchWorkspaceGitWorktree(workspaceRoot).catch(() => null))?.main_repo_path;
          if (!mainPath || workspaceRootsEqual(mainPath, workspaceRoot)) {
            pushToast(
              isEn ? "Already in the local workspace." : "当前已位于本地工作区。",
              "info",
            );
            return;
          }
          const switched = await switchWorkspaceGitWorktree(workspaceRoot, mainPath);
          if (!switched || switched.success === false) {
            pushToast(
              switched?.error || (isEn ? "Unable to switch back to local checkout" : "无法切换回本地工作区"),
              "error",
            );
            return;
          }
          await workspaceFolder.activateWorkspaceFolder(mainPath, state.appMode === "code" ? "code" : "cowork");
          pushToast(isEn ? "Switched back to local workspace" : "已切换回本地工作区", "success");
        } catch (reason) {
          pushToast(reason instanceof Error ? reason.message : String(reason), "error");
        } finally {
          executionTargetBusyRef.current = false;
        }
      })();
    };
    window.addEventListener("composer:switch-execution-target", onSwitchExecutionTarget);
    return () => window.removeEventListener("composer:switch-execution-target", onSwitchExecutionTarget);
  }, [locale, minimal, tr]);
  useEffect(() => {
    setThreadPickerOpen(false);
  }, [conversationId, activeDraftId]);

  const handlePasteThreadDeepLinks = useCallback((pastedText: string): boolean => {
    const links = parseThreadDeepLinks(pastedText);
    // RichComposerEditor handles named chat links. A rejected link or a pasted
    // paragraph must stay editable without also attaching a referenced chat.
    if (!links.length || links.some(link => link.raw.startsWith("codex://threads/") || link.raw.startsWith("minicode://conversation?"))) return false;
    if (links.reduce((acc, link) => acc.replace(link.raw, ""), pastedText).trim()) return false;
    const state = useAppStore.getState();
    const liveOwnerKey = state.conversationId || state.activeConversationDraftId || threadRefOwnerKey;
    const defaultHost = currentSettingsHost().id || "local";
    let addedCount = 0;
    for (const link of links) {
      const hostId = link.hostId || defaultHost;
      const conv = hostId === defaultHost ? state.conversations.find((item) => item.id === link.threadId) : undefined;
      const added = addThreadReference(
        liveOwnerKey,
        {
          threadId: link.threadId,
          hostId,
          title: conv?.title || link.threadId,
          workspaceRoot: conv?.workspaceRoot || undefined,
          pinned: Boolean(conv?.pinned),
          source: "paste",
        },
        state.conversationId,
      );
      if (added) addedCount += 1;
    }
    if (addedCount > 0) {
      pushToast(
        locale === "en-US"
          ? `Referenced ${addedCount} chat${addedCount > 1 ? "s" : ""}`
          : `已引用 ${addedCount} 个对话`,
        "info",
        1800,
      );
    }
    return true;
  }, [locale, threadRefOwnerKey]);
  const planMessages = useAppStore(state => state.agentMode === "plan" && !state.isStreaming ? state.messages : null);
  const agentMode = useAppStore(state => state.agentMode);
  const promptDrafts = useAppStore(state => state.promptDrafts);
  const planImplementation = useMemo(() => {
    if (!conversationId || pendingConversationSwitchId || !planMessages) return null;
    const plan = pendingPlanImplementation(planMessages, agentMode, isStreaming);
    return plan && !promptDrafts[promptDraftKey({ conversationId, requestId: `implement-plan:${plan.turnId || plan.messageId}` })]?.planImplementationSettled ? plan : null;
  }, [conversationId, pendingConversationSwitchId, planMessages, agentMode, isStreaming, promptDrafts]);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  useAppshotComposer(!hasPendingApproval && !planImplementation && !pendingConversationSwitchId);
  const editorOwner = useRef({ conversationId, draftId: activeDraftId, workingDirectory, document: richDraft,
    key: conversationId || activeDraftId || composerWorkspaceKey(workingDirectory) });
  let editorKey = editorOwner.current.key;
  if (editorOwner.current.conversationId !== conversationId || editorOwner.current.draftId !== activeDraftId || editorOwner.current.workingDirectory !== workingDirectory) {
    const boundDraft = editorOwner.current.draftId && conversationId
      && useAppStore.getState().conversationDrafts[editorOwner.current.draftId]?.conversationId === conversationId;
    const adopted = !editorOwner.current.conversationId && conversationId && (boundDraft
      || (editorOwner.current.workingDirectory === workingDirectory && richDraft && richDraft === editorOwner.current.document));
    if (!adopted) editorKey = conversationId || activeDraftId || composerWorkspaceKey(workingDirectory);
  }
  editorOwner.current = { conversationId, draftId: activeDraftId, workingDirectory, document: richDraft, key: editorKey };
  const commentScope = getDiffCommentScope(conversationId || activeDraftId, workingDirectory);
  const commentState = useSyncExternalStore(subscribeDiffComments, () => readComposerDiffCommentState(commentScope));
  const backgroundHandoff = useBackgroundHandoffTask(conversationId);
  const handoffRunning = backgroundHandoff?.status === "running";

  const containerRef = useRef<HTMLDivElement>(null);
  const editorKeyRef = useRef(editorKey);
  editorKeyRef.current = editorKey;
  const historyScope = useMemo(
    () => ({ conversationId, workspaceRoot: workingDirectory }),
    [conversationId, workingDirectory],
  );
  const inputSelectionRef = useRef<ComposerSelection>({ start: draft.length, end: draft.length });
  const inputHandleRef = useRef<ComposerInputHandle | null>(null);
  const contextSuggestionOwner = `${editorKey}:${workingDirectory}`;
  const contextSuggestionOwnerRef = useRef(contextSuggestionOwner);
  contextSuggestionOwnerRef.current = contextSuggestionOwner;
  const contextSuggestionRef = useRef<{ owner: string; state: ComposerContextSuggestion } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [contextSuggestionState, setContextSuggestionState] = useState<{ owner: string; state: ComposerContextSuggestion } | null>(null);
  const contextSuggestion = contextSuggestionState?.owner === contextSuggestionOwner ? contextSuggestionState.state : null;
  const contextInput = () => inputHandleRef.current as RichComposerInputHandle | null;
  const closeContextSuggestions = (restoreFocus = false, dismissedToken?: string) => {
    contextInput()?.closeContextSuggestions?.(dismissedToken);
    contextSuggestionRef.current = null; setContextSuggestionState(null);
    if (restoreFocus) inputHandleRef.current?.focus({ preventScroll: true });
  };
  const handleContextSuggestionChange = (state: ComposerContextSuggestion | null) => {
    if (contextSuggestionOwner !== contextSuggestionOwnerRef.current) return;
    const owned = state ? { owner: contextSuggestionOwner, state } : null;
    contextSuggestionRef.current = owned; setContextSuggestionState(owned);
    if (state) {
      closeSlashPanel(); setSkillPanelOpen(false);
      if (state.activation === "synthetic") { closeMentionPanel(); setMenuFilter(""); }
      else { openMentionPanel(); setMenuFilter(`@${state.query}`); }
    }
  };
  const toggleContextSuggestions = (forceOpen = false) => {
    if (hasPendingApproval || pendingConversationSwitchId || planImplementation) return;
    closeSlashPanel(); closeMentionPanel(); setSkillPanelOpen(false); setMenuFilter("");
    contextInput()?.toggleContextSuggestions?.(forceOpen);
  };
  const historyReturnOwnerRef = useRef<string | null>(null);
  const historyReturnSelectionRef = useRef<ComposerSelection | null>(null);
  const [selectionRequest, setSelectionRequest] = useState<ComposerSelection>();
  const [referenceInsertion, setReferenceInsertion] = useState<{ owner: string; request: ComposerReferenceInsertion }>();
  const inlineReferences = useMemo(() => [...selectedMentions.filter((reference): reference is Exclude<typeof reference, { kind: "browser_annotation" }> => reference.kind !== "browser_annotation"),
    ...selectedSkills.map(skill => {
      const metadata = skillCatalog.find(item => skill.path ? workspaceFilePathsEqual(item.path, skill.path, workingDirectory) : item.name === skill.name);
      return metadata ? composerSkillReference(metadata) : skill;
    })], [selectedMentions, selectedSkills, skillCatalog, workingDirectory]);
  const submittingRef = useRef(new Map<string, object>());
  const [submittingOwners, setSubmittingOwners] = useState<ReadonlySet<string>>(() => new Set());
  const submitting = submittingOwners.has(editorKey);
  const stoppingRef = useRef(new Set<string>());
  const [stoppingOwners, setStoppingOwners] = useState<ReadonlySet<string>>(() => new Set());
  const isStopping = isStreaming && stoppingOwners.has(conversationId || "");
  const [menuFilter, setMenuFilter] = useState("");
  const [dragOverKind, setDragOverKind] = useState<ComposerDragKind | null>(null);
  const threadDropOwners = useRef(new WeakMap<DataTransfer, string>());
  const dragOver = dragOverKind !== null;
  const [selectedSlashCommand, setSelectedSlashCommand] = useState<string | null>(null);
  const selectedSlashCommandRef = useRef(selectedSlashCommand);
  selectedSlashCommandRef.current = selectedSlashCommand;
  const submittedDraftClaims = useRef(new Set<ReturnType<typeof claimSubmittedDraft>>());
  useEffect(() => { for (const claim of submittedDraftClaims.current) claim.observe(); }, [selectedSlashCommand]);
  useEffect(() => () => { for (const claim of submittedDraftClaims.current) claim.release(); submittedDraftClaims.current.clear(); }, []);
  const [skillPanelOpen, setSkillPanelOpen] = useState(false);
  const [menuEmpty, setMenuEmpty] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reviewOwner, setReviewOwner] = useState<CodeReviewOwner>();
  const [guardianApprovalOwner, setGuardianApprovalOwner] = useState<{ conversationId: string; input: string; selectedCommand: string | null }>();
  const [historyEntries, setHistoryEntries] = useState<PromptHistoryEntry[]>([]);
  const historyItems = useMemo(() => historyEntries.map((entry) => entry.text), [historyEntries]);
  // ArrowUp/ArrowDown recall cursor: -1 = live draft, 0..n-1 = position in
  // most-recent-first history. savedDraft preserves the in-progress text so
  // ArrowDown past the newest entry restores it.
  const historyCursorRef = useRef(-1);
  const historySavedDraftRef = useRef("");
  const historySavedDocumentRef = useRef<RichComposerDocument>();
  useEffect(() => {
    historyCursorRef.current = -1;
    historySavedDraftRef.current = "";
    historySavedDocumentRef.current = undefined;
    historyReturnOwnerRef.current = null;
    historyReturnSelectionRef.current = null;
    setHistoryOpen(false);
    setSelectionRequest(undefined);
    setReferenceInsertion(undefined);
  }, [editorKey]);
  useEffect(() => {
    closeContextSuggestions();
  }, [contextSuggestionOwner]);
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (state.conversationId !== previous.conversationId || state.activeConversationDraftId !== previous.activeConversationDraftId
      || state.workingDirectory !== previous.workingDirectory || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId) {
      closeContextSuggestions();
    }
  }), []);
  useEffect(() => {
    if (hasPendingApproval || pendingConversationSwitchId || planImplementation) closeContextSuggestions();
  }, [hasPendingApproval, pendingConversationSwitchId, planImplementation]);
  const hasReadyAttachment = useAppStore((s) => s.attachments.some((a) => a.status === "ready"));
  const hasReadyGoalAttachment = useAppStore((s) => s.attachments.some(
    (a) => a.status === "ready" && isGoalConsumableAttachment(a),
  ));
  const hasComposerAttachments = useAppStore((s) => s.attachments.length > 0);
  const hasGoalSelectionRef = selectedMentions.some(isGoalSelectionReference);
  const reviewPermissionPending = useAppStore(s => Boolean(s.conversationId && s.pendingPermissionModeChanges[s.conversationId]));
  useEffect(() => { setReviewOwner(undefined); }, [conversationId, activeDraftId, workingDirectory, pendingConversationSwitchId]);
  useEffect(() => { setGuardianApprovalOwner(undefined); }, [conversationId, workingDirectory, pendingConversationSwitchId]);

  const openGuardianApproval = () => {
    const state = useAppStore.getState();
    if (!state.conversationId || recentGuardianDenials(state.conversationId).length === 0) return;
    setGuardianApprovalOwner({ conversationId: state.conversationId, input: state.draft, selectedCommand: selectedSlashCommandRef.current });
    closeSlashPanel(); closeMentionPanel(); setSkillPanelOpen(false); setHistoryOpen(false); setMenuFilter("");
  };
  const finishGuardianApproval = () => {
    const owner = guardianApprovalOwner!;
    const state = useAppStore.getState();
    if (state.conversationId === owner.conversationId && state.draft === owner.input
      && selectedSlashCommandRef.current === owner.selectedCommand) {
      if (parseRuntimeSlashInput(owner.input)?.commandLine === "/approve") setDraft("");
      if (owner.selectedCommand === "/approve") setSelectedSlashCommand(null);
    }
    setGuardianApprovalOwner(undefined);
  };

  const openCodeReview = () => {
    const captured = useAppStore.getState();
    const selectedCommand = selectedSlashCommandRef.current;
    closeSlashPanel(); closeMentionPanel(); setSkillPanelOpen(false); setHistoryOpen(false); setMenuFilter("");
    void (async () => {
      const owner = captured.conversationId || await captured.ensureComposerConversation();
      if (!owner) return;
      const state = useAppStore.getState();
      if (state.conversationId !== owner || state.pendingConversationSwitchId) return;
      setReviewOwner({ conversationId: owner, draftId: captured.activeConversationDraftId,
        cwd: state.workingDirectory, input: captured.draft, selectedCommand });
    })().catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"));
  };

  const dismissCodeReview = () => {
    setReviewOwner(owner => owner ? { ...owner, dismissed: true } : undefined);
    closeSlashPanel(); closeMentionPanel(); setSkillPanelOpen(false); setMenuFilter("");
  };

  const startCodeReview = (mode: "uncommitted" | "base-branch", options: CodeReviewOptions, branch?: string) => {
    const owner = reviewOwner!;
    return runSubmission(async () => {
      const requestMessage = mode === "uncommitted" ? tr("请审阅未提交的更改")
        : tr("请审阅 {from} 相对 {to} 的更改", { from: options.currentBranch, to: branch! });
      const localInstructions = useAppStore.getState().workbenchPreferences.codeReviewLocalInstructions;
      const prepared = await createCodeReview(owner.conversationId, owner.cwd, mode, branch, undefined, requestMessage, localInstructions);
      const state = useAppStore.getState();
      if ((state.conversationId || "") !== (owner.conversationId || "") || !workspaceRootsEqual(state.workingDirectory, owner.cwd)) {
        throw new Error(tr("工作区已变化，请重新选择审阅目标。"));
      }
      const userMessageId = uniqueMessageId("u");
      let admittedOwner = prepared.reviewThreadId;
      const submittedOperation = submittingRef.current.get(editorKey);
      let published = false;
      const completeReviewAdmission = () => {
        if (published || isComposerConversationDeleted(admittedOwner)) return;
        published = true;
        if (prepared.delivery === "inline") clearSubmittedInput(owner.input, owner.conversationId || "", owner.cwd, owner.selectedCommand, admittedOwner, owner.draftId);
        publishCodeReview(prepared, admittedOwner, userMessageId);
        setReviewOwner(current => current === owner ? undefined : current);
        completeSubmission(editorKey, submittedOperation);
        if (prepared.delivery === "detached" && useAppStore.getState().conversationId === owner.conversationId) {
          useAppStore.getState().requestConversationSwitch(admittedOwner);
        }
      };
      const sent = await sendChatMessage({ displayContent: prepared.requestMessage, backendContent: prepared.prompt,
        conversationId: prepared.reviewThreadId, codeReview: prepared.scope, userMessageId, awaitAdmission: true,
        onAdmission: event => { if (typeof event.data?.conversation_id === "string") admittedOwner = event.data.conversation_id; },
        onModelAccepted: completeReviewAdmission,
      });
      if (sent) completeReviewAdmission();
    });
  };

  useEffect(() => {
    if (!dragOver) return;
    const clearDragOver = () => setDragOverKind(null);
    const cancelDrag = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      // The sidebar PointerSensor listens on document and must cancel its pending drop too.
      if (dragOverKind !== "thread" || !document.querySelector("[data-sidebar-sort-dragging]")) event.stopPropagation();
      clearDragOver();
    };
    window.addEventListener("drop", clearDragOver, true);
    window.addEventListener("dragend", clearDragOver);
    window.addEventListener("blur", clearDragOver);
    window.addEventListener("keydown", cancelDrag, true);
    return () => {
      window.removeEventListener("drop", clearDragOver, true);
      window.removeEventListener("dragend", clearDragOver);
      window.removeEventListener("blur", clearDragOver);
      window.removeEventListener("keydown", cancelDrag, true);
    };
  }, [dragOver, dragOverKind]);

  const activeSlashCommand = selectedSlashCommand ?? getActiveRuntimeSlashCommand(draft);
  const hasOfficialModelBinding = Boolean(
    (!conversationId && draftOfficialAccount)
    || (conversationId && cachedOfficialSelection?.binding && !cachedOfficialSelection?.unavailable_reason),
  );
  const isWorkingDirectoryMissing = Boolean(
    missingWorkingDirRoot && workingDirectory && workspaceRootsEqual(missingWorkingDirRoot, workingDirectory),
  );
  const sendState = submitting ? "sending" : deriveSendState({
    hasContent: goalMode
      ? hasRichComposerContent(richDraft, draft) || hasReadyGoalAttachment || hasGoalSelectionRef
      : hasRichComposerContent(richDraft, draft)
        || selectedSkills.length > 0 || selectedMentions.length > 0 || hasReadyAttachment || Boolean(selectedSlashCommand) || commentState.comments.length > 0 || selectionQuotes.length > 0,
    isStreaming,
    isConnected,
    hasModel: activeSlashCommand === "/compact" || currentModel.trim().length > 0 || hasOfficialModelBinding,
    handoffRunning,
    dictationActive,
  });
  // Both work modes use the code-mode chat presentation. Mode-specific tools
  // remain separate; transcript and composer geometry do not change.
  const codeLayout = !minimal;
  const wideMode = false;
  const commandModeActive = Boolean(activeSlashCommand && !slashPanelOpen);

  const openPromptHistory = useCallback(() => {
    historyReturnOwnerRef.current = editorKeyRef.current;
    const currentDraftLength = useAppStore.getState().draft.length;
    historyReturnSelectionRef.current = inputSelectionRef.current
      ? {
          start: Math.min(inputSelectionRef.current.start, currentDraftLength),
          end: Math.min(inputSelectionRef.current.end, currentDraftLength),
        }
      : { start: currentDraftLength, end: currentDraftLength };
    setReviewOwner(owner => owner ? { ...owner, dismissed: true } : undefined);
    closeSlashPanel();
    closeMentionPanel();
    setSkillPanelOpen(false);
    setMenuFilter("");
    setHistoryEntries(readPromptHistoryEntries(historyScope));
    setHistoryOpen(true);
  }, [closeMentionPanel, closeSlashPanel, historyScope]);

  const closePromptHistory = useCallback((restoreFocus = false) => {
    setHistoryOpen(false);
    const returnOwner = historyReturnOwnerRef.current;
    const returnSelection = historyReturnSelectionRef.current;
    historyReturnOwnerRef.current = null;
    historyReturnSelectionRef.current = null;
    if (!restoreFocus || returnOwner !== editorKeyRef.current) return;
    const state = useAppStore.getState();
    if (
      state.pendingApproval
      || state.pendingAskUser
      || state.pendingDiffReview
      || state.settingsOpen
      || state.commandPaletteOpen
      || hasBlockingComposerPrompt(state)
    ) {
      return;
    }
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusInOverlayOrDetached = !activeEl
      || activeEl === document.body
      || activeEl === document.documentElement
      || (activeEl instanceof Element && Boolean(activeEl.closest(".prompt-history-overlay")))
      || (activeEl instanceof Node && Boolean(containerRef.current?.contains(activeEl)));
    if (!focusInOverlayOrDetached) return;
    const maxOffset = state.draft.length;
    const start = returnSelection ? Math.min(returnSelection.start, maxOffset) : maxOffset;
    const end = returnSelection ? Math.min(returnSelection.end, maxOffset) : maxOffset;
    setSelectionRequest({ start, end });
  }, []);

  useEffect(() => {
    window.addEventListener("composer:history-search", openPromptHistory);
    return () => window.removeEventListener("composer:history-search", openPromptHistory);
  }, [openPromptHistory]);

  const recallHistory = useCallback(
    (direction: "up" | "down"): string | { value: string; document?: RichComposerDocument } | null => {
      const entries = readPromptHistoryEntries(historyScope);
      if (entries.length === 0) return null;
      const currentState = useAppStore.getState();
      const currentDraft = currentState.draft;
      const cursor = historyCursorRef.current;
      if (cursor === -1) {
        // Match Codex Desktop: entering history requires an empty (whitespace-only)
        // live draft on ArrowUp; never replace a non-empty authored draft.
        if (direction !== "up" || hasRichComposerContent(currentState.richDraft, currentDraft)) {
          return null;
        }
        historySavedDraftRef.current = currentDraft;
        historySavedDocumentRef.current = currentState.richDraft;
        historyCursorRef.current = 0;
        const entry = entries[0];
        return entry.document ? { value: entry.text, document: entry.document } : entry.text;
      }
      const activeEntry = entries[cursor];
      if (!activeEntry || activeEntry.text !== currentDraft) {
        historyCursorRef.current = -1;
        return null;
      }
      if (direction === "up") {
        const next = Math.min(cursor + 1, entries.length - 1);
        historyCursorRef.current = next;
        const entry = entries[next];
        return entry.document ? { value: entry.text, document: entry.document } : entry.text;
      }
      // direction === "down"
      const next = cursor - 1;
      historyCursorRef.current = next;
      if (next === -1) {
        return { value: historySavedDraftRef.current, document: historySavedDocumentRef.current };
      }
      const entry = entries[next];
      return entry.document ? { value: entry.text, document: entry.document } : entry.text;
    },
    [historyScope],
  );

  const escapeInterrupt = useCallback((): boolean => {
    if (dictationController.cancelActive()) return true;
    if (useAppStore.getState().retainedInputEdit) { cancelRetainedInputEdit(); return true; }
    if (useAppStore.getState().queuedEdit) { void cancelQueuedMessageEdit(); return true; }
    if (!useAppStore.getState().isStreaming) return false;
    void stopRun();
    return true;
  }, []);

  const sendUserMessage = async (
    content: string,
    readyAttachments: Record<string, unknown>[] = [],
    options?: {
      backendContent?: string;
      displayContent?: string;
      attachmentRefs?: MessageAttachmentRef[];
      conversationId?: string;
      allowWhileStreaming?: boolean;
      busyBehavior?: "queue" | "steer";
      expectedTurnId?: string | null;
      quotedMessage?: ComposerQuote | null;
      skipLocalAppend?: boolean;
      userMessageId?: string;
      userMessageFormat?: LocalUserMessageFormat;
      awaitAdmission?: boolean;
      threadRefOwnerKey?: string;
      threadReferences?: readonly ThreadReference[];
      onPreparing?: () => void;
      onPrepared?: (backendContent: string) => void;
      onAdmission?: (event: CommandResultEvent) => void;
      onModelAccepted?: () => void;
      onSubmitted?: () => void;
      onReceived?: () => void;
      onRejected?: (reason?: string) => void;
      onConversationCreated?: (conversationId: string) => void;
    },
  ) => {
    let capturedState = useAppStore.getState();
    const initialThreadRefOwnerKey = options?.threadRefOwnerKey
      ?? (capturedState.conversationId || capturedState.activeConversationDraftId || threadRefOwnerKey);
    if (!options?.conversationId && !capturedState.conversationId && !capturedState.activeConversationDraftId) {
      capturedState.startConversationDraft({ bindWorkspace: Boolean(capturedState.workingDirectory), appMode: capturedState.appMode });
      capturedState = useAppStore.getState();
    }
    let owner = options?.conversationId || capturedState.conversationId || "";
    const resolvedThreadRefOwnerKey = options?.threadRefOwnerKey
      ?? (owner || capturedState.activeConversationDraftId || initialThreadRefOwnerKey);
    if (!options?.threadReferences && initialThreadRefOwnerKey !== resolvedThreadRefOwnerKey) {
      transferThreadReferences(initialThreadRefOwnerKey, resolvedThreadRefOwnerKey, owner || null);
    }
    // Snapshot thread references synchronously at submission start before
    // releasing the draft or starting async context/materialization work.
    const capturedThreadRefs: ThreadReference[] = options?.threadReferences
      ? [...options.threadReferences]
      : [...getThreadReferences(resolvedThreadRefOwnerKey)];
    const threadAvailability = validateThreadReferencesAvailability(
      capturedThreadRefs,
      capturedState.runtimeCapabilities,
      {
        isEphemeral: isEphemeralConversation(capturedState, owner),
        isEn: locale === "en-US",
      },
    );
    if (!threadAvailability.allowed) {
      pushToast(
        threadAvailability.reason
          || formatMessage({
            id: "composer.threadReferences.toolUnavailable",
            defaultMessage: "Chat references aren't available here. Remove them or start a new chat",
          }),
        "warning",
      );
      return false;
    }
    const comments = cloneDiffComments(readComposerDiffCommentState(getDiffCommentScope(
      owner || capturedState.activeConversationDraftId, capturedState.workingDirectory)).comments);
    let materializing: Promise<string | null> | undefined;
    let sourceDraftId = capturedState.activeConversationDraftId;
    if (!owner && !sourceDraftId) {
      const pendingExt = getDraftExtendedOptions(PENDING_DRAFT_SLOT_ID);
      const pendingOverride = getDraftMemoryOverride(null);
      const pendingInclude = readSelectedIncludeUncommitted(capturedState.workingDirectory, null);
      const hasPendingDraftConfig = Boolean(
        pendingExt?.memoryMode
        || typeof pendingExt?.useMemories === "boolean"
        || typeof pendingExt?.includeUncommitted === "boolean"
        || typeof pendingOverride?.useMemories === "boolean"
        || typeof pendingOverride?.generateMemories === "boolean"
        || pendingInclude,
      );
      if (hasPendingDraftConfig && typeof capturedState.startConversationDraft === "function") {
        sourceDraftId = capturedState.startConversationDraft({
          bindWorkspace: Boolean(capturedState.workingDirectory),
          workspaceRoot: capturedState.workingDirectory,
          appMode: capturedState.appMode,
        });
      }
    }
    const preMaterializeExt = !owner && sourceDraftId
      ? (() => {
          syncPendingOptionsIntoDraft(sourceDraftId, capturedState.workingDirectory);
          const ext = getDraftExtendedOptions(sourceDraftId);
          return ext ? { ...ext } : undefined;
        })()
      : undefined;
    if (!owner && sourceDraftId) {
      // Materialization captures the submitted body synchronously. The editor
      // can now accept the next draft while resource creation runs separately.
      materializing = useAppStore.getState().materializeConversationDraft(sourceDraftId);
    }
    // Context and attachment preparation can take time for existing chats too.
    // Capture their owner and context above, then release the submitted draft.
    options?.onPreparing?.();
    if (materializing) {
      owner = await materializing || "";
      if (!owner) {
        const draftErr = sourceDraftId ? useAppStore.getState().conversationDrafts[sourceDraftId]?.selectionError : "";
        options?.onRejected?.(draftErr || (locale === "en-US" ? "Failed to create conversation. Please try again." : "无法创建会话，请重试。"));
        return false;
      }
      const migratedMemory = migrateDraftMemoryToConversation(sourceDraftId, owner, preMaterializeExt);
      clearConsumedIncludeUncommitted(capturedState.workingDirectory);
      if (migratedMemory?.memoryMode === "disabled") {
        useAppStore.setState((state) => ({
          conversations: state.conversations.map((conv) =>
            conv.id === owner && (!conv.memoryMode || conv.memoryMode === "enabled")
              ? { ...conv, memoryMode: "disabled" }
              : conv,
          ),
        }));
      }
      options?.onConversationCreated?.(owner);
    }
    const expectedTurnId = options && Object.hasOwn(options, "expectedTurnId") ? options.expectedTurnId
      : options?.allowWhileStreaming && options.busyBehavior === "steer"
        ? captureSteerTurnId(useAppStore.getState(), options.conversationId) : undefined;
    const outgoing = await buildOutgoingContext(owner, tr, capturedState, comments, options?.onRejected, content);
    if (owner && isComposerConversationDeleted(owner)) return false;
    if (!outgoing) return false;
    const threadRefsBlock = formatThreadReferencesPromptBlock(capturedThreadRefs);
    const mergedAttachments = [...readyAttachments, ...outgoing.attachments];
    const mergedAttachmentRefs = [...(options?.attachmentRefs ?? []), ...outgoing.attachmentRefs];
    const effectiveContent = [outgoing.prefix, threadRefsBlock, content].filter(Boolean).join("\n\n").trim();
    if (!effectiveContent && mergedAttachments.length === 0 && outgoing.comments.length === 0) return false;
    const backendContent = formatDiffCommentsPrompt([outgoing.prefix, threadRefsBlock, options?.backendContent ?? content].filter(Boolean).join("\n\n").trim(), outgoing.comments);
    options?.onPrepared?.(backendContent);
    const sent = await sendChatMessage({
      queuedEdit: outgoing.stateAtSend.queuedEdit,
      displayContent: options?.displayContent ?? content,
      backendContent,
      attachments: mergedAttachments,
      attachmentRefs: mergedAttachmentRefs,
      conversationId: outgoing.conversationId,
      agentMode: outgoing.stateAtSend.agentMode,
      primaryFile: outgoing.stateAtSend.workingDirectory
        ? outgoing.stateAtSend.activeTabPath ?? undefined
        : undefined,
      contextRefs: outgoing.contextRefs,
      quotedMessage: options?.quotedMessage ?? null,
      allowWhileStreaming: options?.allowWhileStreaming,
      busyBehavior: options?.busyBehavior,
      expectedTurnId,
      skipLocalAppend: options?.skipLocalAppend,
      userMessageId: options?.userMessageId,
      userMessageFormat: options?.userMessageFormat,
      awaitAdmission: options?.awaitAdmission,
      onAdmission: options?.onAdmission,
      onModelAccepted: options?.onModelAccepted,
      onSubmitted: options?.onSubmitted,
      onReceived: options?.onReceived,
      onRejected: options?.onRejected,
      onConversationCreated: options?.onConversationCreated,
    });
    if (sent && capturedThreadRefs.length > 0) {
      removeSubmittedThreadReferences(resolvedThreadRefOwnerKey, capturedThreadRefs);
      if (outgoing.conversationId && outgoing.conversationId !== resolvedThreadRefOwnerKey) {
        removeSubmittedThreadReferences(outgoing.conversationId, capturedThreadRefs);
      }
    }
    return sent;
  };

  const sendRuntimeSlashMessage = async (options: {
    displayContent: string;
    backendContent: string;
    skipLocalAppend: boolean;
  }, prepared?: { attachments: Record<string, unknown>[]; attachmentRefs: MessageAttachmentRef[]; conversationId?: string; quotedMessage?: ComposerQuote | null; userMessageFormat?: LocalUserMessageFormat },
    admission?: { userMessageId: string; onAdmission: (event: CommandResultEvent) => void; onModelAccepted?: () => void; onReceived?: () => void;
      onConversationCreated?: (conversationId: string) => void },
    busyBehavior: FollowUpBehavior = useAppStore.getState().followUpBehavior) => {
    const state = useAppStore.getState();
    // Compaction acts on its conversation. Draft attachments, mentions and
    // quoted text belong to the next agent prompt, not to this operation.
    if (options.skipLocalAppend && parseRuntimeSlashInput(options.backendContent)?.command === "/compact") return sendChatMessage({
      ...options,
      conversationId: prepared?.conversationId || state.conversationId || undefined,
      agentMode: state.agentMode,
      allowWhileStreaming: state.isStreaming,
      busyBehavior,
      awaitAdmission: true,
      ...admission,
    });
    return sendUserMessage(options.displayContent, prepared?.attachments, {
      ...prepared,
      ...options,
      backendContent: [prepared?.quotedMessage ? formatQuotedMessageForBackend(prepared.quotedMessage) : "", options.backendContent].filter(Boolean).join("\n\n"),
      allowWhileStreaming: state.isStreaming,
      busyBehavior,
      awaitAdmission: true,
      ...admission,
    });
  };

  const resetComposer = (options?: { deleteUnreferencedUploads?: boolean }) => {
    const shouldDeleteDraftUploads = options?.deleteUnreferencedUploads === true;
    const discardedAttachments = shouldDeleteDraftUploads ? [...useAppStore.getState().attachments] : [];
    const workspaceAtReset = useAppStore.getState().workingDirectory;
    setDraft("");
    historyCursorRef.current = -1;
    historySavedDraftRef.current = "";
    historySavedDocumentRef.current = undefined;
    clearAttachments();
    if (discardedAttachments.length > 0) {
      for (const attachment of discardedAttachments) {
        const rawArtifactId = attachment.artifactId || attachment.attachment?.artifact_id;
        const artifactId = typeof rawArtifactId === "string" && rawArtifactId.trim() ? rawArtifactId : undefined;
        if (artifactId) {
          deleteDraftUploadedAttachment({
            id: attachment.id,
            artifactId,
            conversationId: attachment.conversationId,
            workspaceRoot: workspaceAtReset,
          });
        }
      }
    }
    clearSelectedMentions();
    clearSelectedSkills();
    clearQuotedMessage();
    setMentionResults([]);
    closeSlashPanel();
    closeMentionPanel();
    setSkillPanelOpen(false);
    setMenuFilter("");
    setSelectedSlashCommand(null);
  };

  const stopRun = async () => {
    const state = useAppStore.getState();
    const command = buildInterruptCommand(state);
    const owner = command.conversation_id || "";
    if (stoppingRef.current.has(owner)) return;
    stoppingRef.current.add(owner);
    setStoppingOwners(new Set(stoppingRef.current));
    // Before agent.run.started binds a turn/message fence, the backend must
    // reject an unfenced interrupt rather than guessing which run to stop.
    // Finish the local optimistic state in that narrow window so Stop never
    // appears to do nothing; a fenced command still waits for the server's
    // authoritative terminal event.
    if (!hasInterruptFence(command)) state.interrupt();
    try {
      const result = await sendClientCommandAwaitResult(command, "interrupt", { silent: true });
      if (!commandResultSucceeded(result)) pushToast(result.message, "error", 4500);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 4500);
    } finally {
      stoppingRef.current.delete(owner);
      setStoppingOwners(new Set(stoppingRef.current));
    }
  };

  const composerFingerprint = (state = useAppStore.getState(), comments = readComposerDiffCommentState(
    getDiffCommentScope(state.conversationId || state.activeConversationDraftId, state.workingDirectory)).comments,
    command = selectedSlashCommandRef.current) => JSON.stringify({
      conversationId: String(state.conversationId || ""), draftId: state.activeConversationDraftId || "",
      workspaceRoot: state.workingDirectory, draft: state.draft, richDraft: state.richDraft,
      attachments: state.attachments.map(item => ({ id: item.id, status: item.status,
        artifactId: item.artifactId || item.attachment?.artifact_id || item.attachment?.id || "" })),
      mentions: state.selectedMentions, skills: state.selectedSkills, quotedMessage: state.quotedMessage,
      selectedSlashCommand: command, comments,
    });

  const clearSubmittedComposer = (fingerprint: string, originalOwner: string, workspace: string, userId: string,
    admittedOwner: string, historyContent?: string, submittedComments: readonly DiffComment[] = [],
    captured?: { draftId: string | null; command: string | null }) => {
    const state = useAppStore.getState(), draftId = captured?.draftId ?? null;
    const command = captured ? captured.command : selectedSlashCommandRef.current;
    const boundOwner = (draftId ? state.conversationDrafts[draftId]?.conversationId : null) || admittedOwner;
    const currentOwner = String(state.conversationId || "").trim();
    const sameOwner = draftId ? state.activeConversationDraftId === draftId || Boolean(boundOwner && currentOwner === boundOwner)
      : currentOwner === originalOwner || (!originalOwner && currentOwner === admittedOwner
        && state.messages.some(message => message.id === userId));
    const originalView = { ...state, activeConversationDraftId: draftId, conversationId: originalOwner, workingDirectory: workspace };
    if (sameOwner && (draftId || workspaceRootsEqual(state.workingDirectory, workspace))
      && composerFingerprint(originalView, readComposerDiffCommentState(getDiffCommentScope(currentOwner || draftId, workspace)).comments, command) === fingerprint) {
      resetComposer();
      // Materializing a blank conversation adopts the submitted composer into
      // its workbench before the user_message is sent. Once the transport has
      // accepted that message, the active draft is cleared above, but the
      // adopted workbench copy must be cleared as well or the conversation
      // switch projection restores the submitted text into the composer.
      if (boundOwner && boundOwner !== originalOwner) {
        const saved = useAppStore.getState().conversationWorkbenchStates[boundOwner];
        if (saved) {
          for (const attachment of saved.attachments) if (attachment.dataUrl?.startsWith("blob:")) URL.revokeObjectURL?.(attachment.dataUrl);
          useAppStore.setState(current => ({ conversationWorkbenchStates: { ...current.conversationWorkbenchStates,
            [boundOwner]: { ...saved, draft: "", richDraft: undefined, attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null },
          } }));
        }
      }
    } else if (boundOwner) {
      // Conversation switching can reset the visible rich draft before this
      // callback runs; the adopted hidden snapshot still owns the submission.
      const saved = state.conversationWorkbenchStates[boundOwner];
      if (saved && composerFingerprint({ ...originalView, ...saved, workingDirectory: workspace },
        readComposerDiffCommentState(getDiffCommentScope(boundOwner, workspace)).comments, command) === fingerprint) {
        for (const attachment of saved.attachments) if (attachment.dataUrl?.startsWith("blob:")) URL.revokeObjectURL?.(attachment.dataUrl);
        useAppStore.setState(current => ({ conversationWorkbenchStates: { ...current.conversationWorkbenchStates,
          [boundOwner]: { ...saved, draft: "", richDraft: undefined, attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null },
        } }));
      }
    }
    if (!originalOwner) {
      const key = draftId || composerWorkspaceKey(workspace);
      const saved = useAppStore.getState().workspaceComposerDrafts[key];
      if (saved && composerFingerprint({ ...originalView, ...saved }, undefined, command) === fingerprint) {
        useAppStore.setState(current => {
          const drafts = { ...current.workspaceComposerDrafts }; delete drafts[key];
          return { workspaceComposerDrafts: drafts };
        });
      }
    }
    clearSubmittedDiffComments(getDiffCommentScope(originalOwner || draftId, workspace), submittedComments);
    if (boundOwner && boundOwner !== originalOwner) clearSubmittedDiffComments(getDiffCommentScope(boundOwner, workspace), submittedComments);
  };

  const clearSubmittedInput = (input: string, originalOwner: string, workspace: string, selectedCommand: string | null,
    acceptedOwner: string, draftId: string | null = null) => {
    const state = useAppStore.getState();
    const boundOwner = (draftId ? state.conversationDrafts[draftId]?.conversationId : null) || acceptedOwner;
    const currentOwner = String(state.conversationId || "").trim();
    const sameOwner = draftId ? state.activeConversationDraftId === draftId || Boolean(boundOwner && currentOwner === boundOwner)
      : currentOwner === originalOwner || (!originalOwner && currentOwner === acceptedOwner);
    if (sameOwner && (draftId || workspaceRootsEqual(state.workingDirectory, workspace)) && state.draft === input
      && selectedSlashCommandRef.current === selectedCommand) {
      setDraft(""); setSelectedSlashCommand(null); closeSlashPanel(); setMenuFilter("");
    } else if (originalOwner || boundOwner) {
      const owner = originalOwner || boundOwner;
      const saved = state.conversationWorkbenchStates[owner];
      if (saved?.draft === input) useAppStore.setState(current => ({ conversationWorkbenchStates: {
        ...current.conversationWorkbenchStates, [owner]: { ...saved, draft: "", richDraft: undefined },
      } }));
    }
    if (!originalOwner) {
      const key = draftId || composerWorkspaceKey(workspace), saved = useAppStore.getState().workspaceComposerDrafts[key];
      if (saved?.draft === input) useAppStore.setState(current => ({ workspaceComposerDrafts: {
        ...current.workspaceComposerDrafts, [key]: { ...saved, draft: "", richDraft: undefined },
      } }));
    }
  };

  const completeSubmission = (owner: string, submission: object | undefined) => {
    if (submission && submittingRef.current.get(owner) === submission) {
      submittingRef.current.delete(owner);
      setSubmittingOwners(new Set(submittingRef.current.keys()));
    }
  };

  const runSubmission = async (action: () => Promise<void>) => {
    if (submittingRef.current.has(editorKey)) return;
    const submission = {};
    submittingRef.current.set(editorKey, submission);
    setSubmittingOwners(new Set(submittingRef.current.keys()));
    const slowTimer = window.setTimeout(() => {
      if (submittingRef.current.get(editorKey) === submission) {
        setSlowStartNotice(true);
      }
    }, 4500);
    try {
      await action();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("消息发送失败，请重试。"), "error", 4500);
    } finally {
      window.clearTimeout(slowTimer);
      setSlowStartNotice(false);
      completeSubmission(editorKey, submission);
    }
  };

  const submit = () => {
    if (hasPendingApproval) return;
    // Codex 647747 send-dictation: Enter or the send button while dictating
    // finishes the dictation and submits once the transcript is inserted.
    const liveDictationPhase = dictationController.getSnapshot().phase;
    if (liveDictationPhase === "recording" || liveDictationPhase === "transcribing") {
      dictationController.finishAndSubmit();
      return;
    }
    return runSubmission(() => submitCurrentDraft(useAppStore.getState().followUpBehavior));
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  const browserAnnotationOwner = useAppStore(browserOwnerId);
  const annotationInputsReady = useAppStore(state => state.composerDraftsReady
    && !state.attachments.some(item => item.status !== "ready"));
  useBrowserAnnotationSubmission(minimal ? "" : browserAnnotationOwner,
    annotationInputsReady && !hasPendingApproval && !planImplementation && !goalMode && !pendingConversationSwitchId
      && !isWorkingDirectoryMissing && (sendState === "idle" || sendState === "queue" || sendState === "offline-queue"),
    submit);

  const submitAlternateFollowUp = () => {
    if (hasPendingApproval) return;
    const behavior = useAppStore.getState().followUpBehavior === "queue" ? "steer" : "queue";
    return runSubmission(() => submitCurrentDraft(behavior));
  };

  const submitCurrentDraft = async (busyBehavior: FollowUpBehavior, navigation: "foreground" | "background" = "foreground") => {
    const liveAtSubmit = useAppStore.getState();
    if (liveAtSubmit.pendingConversationSwitchId) return;
    if (sendState === "stop" && !draft.trim()) return;
    if (sendState !== "idle" && sendState !== "queue" && sendState !== "offline-queue") return;
    const activeConvId = String(liveAtSubmit.conversationId || "").trim();
    const lostWorktree = activeConvId ? getLostWorktreeState(activeConvId) : null;
    if (lostWorktree?.kind === "restorable") {
      const isEn = locale === "en-US";
      pushToast(
        isEn
          ? "This chat's worktree was cleaned up. Restore it before sending."
          : "当前会话的工作树已被清理，请先恢复工作树后再发送消息。",
        "warning",
        6000,
        {
          id: `restore-worktree:${activeConvId}`,
          label: isEn ? "Restore worktree" : "恢复工作树",
          onClick: () => { void restoreTrackedWorktree(activeConvId); },
        },
      );
      return;
    }
    if (lostWorktree?.kind === "gone") {
      pushToast(
        locale === "en-US"
          ? "This chat's working directory no longer exists."
          : "当前会话的工作目录已不存在，无法继续发送。",
        "warning",
        5000,
      );
      return;
    }
    if (isWorkingDirectoryMissing) {
      pushToast(
        locale === "en-US"
          ? "Current working directory is missing. Restore or switch project folder before sending."
          : "当前工作目录不存在，请先恢复目录或切换项目后再发送。",
        "warning",
        5000,
      );
      return;
    }
    const pausedQueueItems = liveAtSubmit.messages.filter(
      (message) => message.role === "user" && message.queueState === "queued" && Boolean(message.queuePaused),
    );
    if (pausedQueueItems.length > 0 && busyBehavior !== "queue") {
      const { showChoice } = await import("../overlays/DialogService");
      const choice = await showChoice({
        title: formatMessage({ id: "composer.pausedQueueSubmit.title", defaultMessage: "Send message?" }),
        message: formatMessage(
          {
            id: "composer.pausedQueueSubmit.description",
            defaultMessage: "You are about to send a message. Do you want to clear the {count, plural, one {# message} other {# messages}} previously queued?",
          },
          { count: pausedQueueItems.length },
        ),
        confirmLabel: formatMessage({ id: "composer.pausedQueueSubmit.send", defaultMessage: "Send message" }),
        cancelLabel: formatMessage({ id: "composer.pausedQueueSubmit.clear", defaultMessage: "Clear queue" }),
      });
      if (choice === null) return;
      if (choice === false) {
        // Codex pausedQueueSubmit.clear: discard the paused queue, then send.
        for (const item of pausedQueueItems) {
          if (item.queueMessageId && activeConvId) {
            sendClientCommand({
              type: "user_message.queue.cancel",
              conversation_id: activeConvId,
              message_id: item.queueMessageId,
              user_message_id: item.id,
            });
          }
        }
      } else {
        // Codex pausedQueueSubmit.send: resume the interrupted queue instead of clearing it.
        const head = [...pausedQueueItems].sort(
          (left, right) => (left.queuePosition ?? Number.MAX_SAFE_INTEGER) - (right.queuePosition ?? Number.MAX_SAFE_INTEGER),
        )[0];
        if (head?.queueMessageId && activeConvId) {
          sendClientCommand({
            type: "user_message.queue.start",
            conversation_id: activeConvId,
            message_id: head.queueMessageId,
            user_message_id: head.id,
          });
        }
      }
    }
    if (useAppStore.getState().goalMode && capabilityFeatureEnabled(useAppStore.getState().runtimeCapabilities, "goals")) {
      await submitComposerGoal(tr);
      return;
    }
    const text = hasRichComposerContent(richDraft, draft) ? draft.trim() : "";
    const content = selectedSlashCommand
      ? [selectedSlashCommand, text].filter(Boolean).join(" ")
      : text;
    if (liveAtSubmit.subagents.length > 0) {
      const targetedAgentNames = new Set<string>();
      for (const match of content.matchAll(/@agent:([^\s]+)/gi)) {
        if (match[1]) targetedAgentNames.add(match[1].toLowerCase());
      }
      for (const mention of liveAtSubmit.selectedMentions) {
        if (mention.kind === "url" && mention.path.startsWith("minicode://subagent/")) {
          const targetId = decodeURIComponent(mention.path.slice("minicode://subagent/".length));
          const matched = liveAtSubmit.subagents.find((agent) => agent.id === targetId);
          if (matched && ["done", "cancelled", "error"].includes(matched.status)) {
            pushToast(
              locale === "en-US"
                ? `Subagent "${matched.role || matched.id}" is already closed and cannot receive messages.`
                : `目标子代理「${matched.role || matched.id}」已结束，无法继续接收消息；请移除该提及或启动新子代理。`,
              "warning",
              4500,
            );
            return;
          }
        }
      }
      for (const targetName of targetedAgentNames) {
        const matched = liveAtSubmit.subagents.find(
          (agent) => agent.role.toLowerCase() === targetName || agent.id.toLowerCase() === targetName,
        );
        if (matched && ["done", "cancelled", "error"].includes(matched.status)) {
          pushToast(
            locale === "en-US"
              ? `Subagent "${matched.role || matched.id}" is already closed and cannot receive messages.`
              : `目标子代理「${matched.role || matched.id}」已结束，无法继续接收消息；请移除该提及或启动新子代理。`,
            "warning",
            4500,
          );
          return;
        }
      }
    }

    const slashInput = parseRuntimeSlashInput(content);
    if (slashInput?.commandLine.trim() === "/goal" && useAppStore.getState().slashCommands.some(command => command.name === "goal" && command.source === "builtin")) {
      if (!enterComposerGoalMode()) return;
      setDraft(""); setSelectedSlashCommand(null); closeSlashPanel();
      return;
    }
    if (slashInput?.commandLine === "/approve" && useAppStore.getState().slashCommands.find(command => command.name === "approve")?.source === "builtin") {
      openGuardianApproval();
      return;
    }
    if (slashInput?.commandLine === "/review" && useAppStore.getState().slashCommands.some(command => command.name === "review" && command.source === "builtin")) {
      openCodeReview();
      return;
    }
    if (slashInput?.command === "/compact") {
      await executeSlashCommand(slashInput.commandLine, undefined, busyBehavior);
      return;
    }
    const composerAttachments = useAppStore.getState().attachments;
    const blockingAttachment = composerAttachments.find((a) => a.status !== "ready" || (!a.attachment && !a.contextRef));
    if (blockingAttachment) {
      const message = blockingAttachment.capturePhase === "permissionRequired"
        ? tr("“{name}”需要系统权限，请完成授权后再发送。", { name: blockingAttachment.name })
        : blockingAttachment.capturePhase === "capturing"
          ? tr("“{name}”仍在截取应用快照，请等待完成后发送。", { name: blockingAttachment.name })
        : blockingAttachment.status === "uploading"
          ? tr("“{name}”仍在上传，请等待完成后发送。", { name: blockingAttachment.name })
        : blockingAttachment.error
          ? `“${blockingAttachment.name}”${blockingAttachment.error}`
          : tr("“{name}”上传失败，请移除或重试后发送。", { name: blockingAttachment.name });
      pushToast(message, "warning", 3500);
      return;
    }

    const readyComposerAttachments = composerAttachments
      .filter((a) => a.status === "ready" && a.attachment);
    const missingOwner = readyComposerAttachments.find((attachment) => (
      !String(attachment.conversationId || "").trim()
    ));
    if (missingOwner) {
      pushToast(tr("“{name}”没有绑定会话，请重新上传。", { name: missingOwner.name }), "error", 4200);
      return;
    }
    const attachmentOwners = new Set(
      readyComposerAttachments
        .map((attachment) => String(attachment.conversationId || "").trim())
        .filter(Boolean),
    );
    if (attachmentOwners.size > 1) {
      pushToast(tr("这些附件来自不同会话，请移除后在同一会话重新上传。"), "error", 4500);
      return;
    }
    const attachmentConversationId = [...attachmentOwners][0] || "";
    const currentConversationId = String(useAppStore.getState().conversationId || "").trim();
    if (
      attachmentConversationId
      && currentConversationId
      && attachmentConversationId !== currentConversationId
    ) {
      pushToast(tr("附件属于另一个会话，请切回附件所在会话后发送。"), "warning", 4500);
      return;
    }
    if (
      attachmentConversationId
      && !currentConversationId
      && !await acceptAttachmentConversationOwner(attachmentConversationId)
    ) {
      pushToast(tr("附件已绑定到另一个会话，请切回该会话后发送。"), "warning", 4500);
      return;
    }
    const sendConversationId = attachmentConversationId || currentConversationId;
    if (
      readyComposerAttachments.some(isImageComposerAttachment)
      && !modelSupportsImageInputs(String(liveAtSubmit.currentModel || ""), {
        providerCapabilities: liveAtSubmit.runtimeCapabilities?.provider_capabilities,
        availableModelOptions: liveAtSubmit.availableModelOptions,
      })
    ) {
      pushToast(formatMessage({
        id: "composer.submit.imageInputsUnsupported",
        defaultMessage: "Remove images or switch models to send this message",
      }), "error");
      return;
    }
    const readyAttachments = readyComposerAttachments.map((a) => a.attachment as Record<string, unknown>);
    const attachmentRefs = readyComposerAttachments.map((a) => {
      const payload = a.attachment as Record<string, unknown>;
      const kind = String(payload.kind || (a.type.startsWith("image/") ? "image" : "document"));
      return {
        id: String(payload.id || a.id),
        name: String(payload.file_name || a.name),
        kind: kind === "image" ? "image" as const : kind === "document" ? "document" as const : "file" as const,
        mediaType: String(payload.media_type || a.type),
        sizeBytes: Number(payload.size_bytes || a.size || 0),
        artifactId: String(payload.artifact_id || a.artifactId || ""),
        docId: String(payload.doc_id || a.docId || ""),
        dataUrl: a.type.startsWith("image/") ? a.dataUrl : undefined,
        inputSource: payload.input_source === "pasted_text" || a.inputSource === "pasted_text"
          ? "pasted_text" as const
          : "upload" as const,
        sourceCharCount: Number(payload.source_char_count ?? a.sourceCharCount ?? 0) || undefined,
        sourceImage: normalizeSourceImageMetadata(payload.sourceImage),
      };
    });

    const finalContent = content;
    // Establish the draft owner before capturing the submission fingerprint.
    // sendUserMessage also materializes a draft for a blank workspace, but
    // doing it there is too late for clearSubmittedComposer: the owner changes
    // from the blank surface to the new conversation while the original
    // submission still needs to be claimed and cleared.
    const stateBeforeSubmission = useAppStore.getState();
    const preSubmissionSelectionOwner = selectionQuoteOwnerKey(
      stateBeforeSubmission.conversationId,
      stateBeforeSubmission.activeConversationDraftId,
    );
    const preSubmissionSelectionQuotes = [...getSelectionQuotes(preSubmissionSelectionOwner)];
    const preSubmissionThreadRefOwner = stateBeforeSubmission.conversationId
      || stateBeforeSubmission.activeConversationDraftId
      || "draft:default";
    if (!stateBeforeSubmission.conversationId && !stateBeforeSubmission.activeConversationDraftId) {
      stateBeforeSubmission.startConversationDraft({ bindWorkspace: Boolean(stateBeforeSubmission.workingDirectory), appMode: stateBeforeSubmission.appMode });
    }
    const submissionState = useAppStore.getState();
    const selectionOwnerAtSend = selectionQuoteOwnerKey(submissionState.conversationId, submissionState.activeConversationDraftId);
    if (preSubmissionSelectionOwner !== selectionOwnerAtSend && preSubmissionSelectionQuotes.length > 0) {
      transferSelectionQuotes(preSubmissionSelectionOwner, selectionOwnerAtSend);
    }
    const threadRefOwnerAtSend = submissionState.conversationId || submissionState.activeConversationDraftId || "draft:default";
    if (preSubmissionThreadRefOwner !== threadRefOwnerAtSend) {
      transferThreadReferences(preSubmissionThreadRefOwner, threadRefOwnerAtSend, submissionState.conversationId);
    }
    const submittedThreadRefs = [...getThreadReferences(threadRefOwnerAtSend)];
    const composerStateAtSend = composerFingerprint(submissionState);
    const capturedComposer = composerDraftOf(submissionState);
    const submittedFormat: LocalUserMessageFormat = (capturedComposer.richDraft
      ? Boolean(capturedComposer.richDraft.plainTextMode) : submissionState.composerPlainTextMode) ? "plain" : "markdown";
    const capturedDraft = { draftId: submissionState.activeConversationDraftId, command: selectedSlashCommandRef.current };
    const submittedComments = cloneDiffComments(readComposerDiffCommentState(getDiffCommentScope(
      submissionState.conversationId || submissionState.activeConversationDraftId, submissionState.workingDirectory)).comments);
    const conversationAtSend = (submissionState.conversationId || "").trim();
    const temporaryAtSend = isEphemeralConversation(submissionState);
    const workspaceAtSend = submissionState.workingDirectory;
    const submittedUserMessageId = uniqueMessageId("u");
    const submittedOperation = submittingRef.current.get(editorKey);
    let admittedConversationId = conversationAtSend;
    const accepted: { result?: CommandResultEvent } = {};
    let draftClaim: ReturnType<typeof claimSubmittedDraft> | undefined;
    let nextHomeId: string | undefined;
    let locallySubmitted = false;
    let explicitlyRejected = false;
    let failureReason: string | undefined;
    let draftRestored = false;
    let draftRetained = false;
    const currentOwnerQuotes = getSelectionQuotes(selectionOwnerAtSend);
    const seenQuoteIds = new Set<string>();
    const submittedSelectionQuotes = [...currentOwnerQuotes, ...preSubmissionSelectionQuotes].filter((item) => {
      if (seenQuoteIds.has(item.id)) return false;
      seenQuoteIds.add(item.id);
      return true;
    });
    const selectionSummary = summarizeSelectionQuotesForDisplay(submittedSelectionQuotes);
    const effectiveQuotedMessage = quotedMessage ?? (
      submittedSelectionQuotes.length > 0
        ? {
            id: submittedSelectionQuotes[0].id,
            role: submittedSelectionQuotes[0].role ?? ("assistant" as const),
            content: selectionSummary.quoteSummary,
          }
        : null
    );
    const quoteContext = [
      quotedMessage ? formatQuotedMessageForBackend(quotedMessage) : "",
      formatSelectionQuotesForBackend(submittedSelectionQuotes),
    ].filter(Boolean).join("\n\n");
    const displayContent = content.trim()
      ? content
      : submittedSelectionQuotes.length > 0
        ? (selectionSummary.commentSummary || selectionSummary.quoteSummary)
        : content;

    if (slashInput) {
      for (const mention of slashInput.mentions) addSelectedMention(mention);
      await executeSlashCommand(slashInput.commandLine, { attachments: readyAttachments, attachmentRefs, conversationId: sendConversationId || undefined, quotedMessage, userMessageFormat: submittedFormat }, busyBehavior);
      return;
    }

    const shellCommand = (
      !readyAttachments.length
      && !quotedMessage
      && !capturedComposer.queuedEdit
      && !selectedSlashCommandRef.current
    ) ? parseComposerShellCommand(finalContent) : null;
    if (shellCommand) {
      if (!sendConversationId || !workspaceAtSend) {
        pushToast(tr("请先打开工作区并选择一个会话以运行 Shell 命令。"), "warning");
        return;
      }
      const liveState = useAppStore.getState();
      const targetStreaming = sendConversationId === liveState.conversationId
        ? liveState.isStreaming
        : liveState.sideChats[sendConversationId]?.isStreaming ?? liveState.conversationStreaming[sendConversationId] ?? false;
      if (targetStreaming) {
        pushToast(tr("当前会话正在运行中，请等待完成后再执行 Shell 命令。"), "warning");
        return;
      }
      clearSubmittedInput(capturedComposer.draft, conversationAtSend, workspaceAtSend, capturedDraft.command, sendConversationId, capturedDraft.draftId);
      if (!temporaryAtSend) {
        const document = capturedComposer.richDraft?.markdown.trim() === finalContent.trim() ? capturedComposer.richDraft : undefined;
        const metadata = document ? { document } : undefined;
        appendPromptHistory({ conversationId: sendConversationId, workspaceRoot: workspaceAtSend }, finalContent, metadata);
        if (workspaceAtSend) appendPromptHistory({ conversationId: null, workspaceRoot: workspaceAtSend }, finalContent, metadata);
      }
      completeSubmission(editorKey, submittedOperation);
      const result = await sendClientCommandAwaitResult(
        {
          type: "terminal.exec",
          command: shellCommand,
          cwd: workspaceAtSend,
          workspace_root: workspaceAtSend,
          conversation_id: sendConversationId,
          record_transcript: true,
        },
        "terminal.exec",
      );
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || tr("执行 Shell 命令失败"), "error", 4000);
        return;
      }
      const resultData = (result.data ?? {}) as Record<string, unknown>;
      const outputText = typeof resultData.output === "string" ? resultData.output : "";
      const exitCode = typeof resultData.exit_code === "number" && Number.isInteger(resultData.exit_code)
        ? resultData.exit_code : undefined;
      const shellStatus = exitCode === undefined ? "pending" : exitCode === 0 ? "success" : "failed";
      const toolName = typeof resultData.tool_name === "string" ? resultData.tool_name : "exec_command";
      const toolArgs = resultData.tool_args && typeof resultData.tool_args === "object" && !Array.isArray(resultData.tool_args)
        ? resultData.tool_args as Record<string, unknown>
        : toolName === "exec_command" ? { cmd: shellCommand, workdir: workspaceAtSend } : { command: shellCommand, cwd: workspaceAtSend };
      const now = Date.now();
      const turnId = typeof resultData.turn_id === "string" ? resultData.turn_id : uniqueMessageId("turn");
      const userId = typeof resultData.user_message_id === "string" ? resultData.user_message_id : uniqueMessageId("u");
      const assistantId = typeof resultData.assistant_message_id === "string" ? resultData.assistant_message_id : uniqueMessageId("a");
      const toolCallId = typeof resultData.tool_call_id === "string" ? resultData.tool_call_id : uniqueMessageId("call");
      useAppStore.setState((store) => updateMessagesForConversation(
        store,
        sendConversationId,
        (messages) => [
          ...messages,
          {
            id: userId,
            turnId,
            role: "user",
            content: `!${shellCommand}`,
            artifacts: [],
            timestamp: now,
          },
          {
            id: assistantId,
            turnId,
            role: "assistant",
            content: "",
            artifacts: [],
            timestamp: now,
            completedAt: exitCode === undefined ? undefined : now,
            terminalStatus: exitCode === undefined ? undefined : exitCode === 0 ? "completed" : "failed",
            blocks: [{
              type: "tool_call",
              record: {
                id: toolCallId,
                name: toolName,
                args: toolArgs,
                status: shellStatus,
                commandId: typeof resultData.command_id === "string" && resultData.command_id.trim()
                  ? resultData.command_id : undefined,
                exitCode,
                summary: outputText,
                turnId,
                startedAt: now,
                finishedAt: exitCode === undefined ? undefined : now,
              },
            }],
          },
        ],
      ));
      return;
    }

    const submittedContextRefs = [...selectedContextReferences(capturedComposer),
      ...submittedComments.map(comment => ({ kind: "diff_comment" as const, name: comment.position.path,
        path: comment.position.path, comment }))];
    const submittedUserMessage: ChatMessage = {
      id: submittedUserMessageId, role: "user" as const, content: displayContent, timestamp: Date.now(), artifacts: [],
      localComposerFormat: submittedFormat,
      attachmentRefs, quotedMessage: effectiveQuotedMessage, contextRefs: submittedContextRefs, deliveryStatus: "sending" as const,
    };
    if (capturedDraft.draftId) useAppStore.setState(state => ({ conversationDrafts: { ...state.conversationDrafts,
      [capturedDraft.draftId!]: { ...state.conversationDrafts[capturedDraft.draftId!], pendingUserMessage: submittedUserMessage } } }));
    else if (conversationAtSend && !capturedComposer.queuedEdit) useAppStore.setState(state => ({
      preparingComposerMessages: { ...state.preparingComposerMessages, [conversationAtSend]: submittedUserMessage },
    }));
    const clearPreparingMessage = () => useAppStore.setState(state => {
      if (state.preparingComposerMessages[conversationAtSend]?.id !== submittedUserMessageId) return state;
      const preparingComposerMessages = { ...state.preparingComposerMessages };
      delete preparingComposerMessages[conversationAtSend];
      return { preparingComposerMessages };
    });
    const consumeDraft = () => {
      if (!capturedComposer.queuedEdit) retainPendingComposerInput({
        owner: conversationAtSend ? { kind: "conversation", id: conversationAtSend, workspaceRoot: workspaceAtSend }
          : { kind: "draft", id: capturedDraft.draftId!, workspaceRoot: workspaceAtSend },
        message: submittedUserMessage, draft: capturedComposer, comments: submittedComments,
        sourceInputId: !capturedComposer.retainedInputEdit?.completed ? capturedComposer.retainedInputEdit?.inputId : undefined,
      });
      clearSubmittedComposer(composerStateAtSend, conversationAtSend, workspaceAtSend, submittedUserMessageId,
        admittedConversationId, finalContent, submittedComments, capturedDraft);
      if (submittedSelectionQuotes.length > 0) {
        clearSelectionQuotes(selectionOwnerAtSend);
        if (preSubmissionSelectionOwner !== selectionOwnerAtSend) {
          clearSelectionQuotes(preSubmissionSelectionOwner);
        }
      }
      if (submittedThreadRefs.length > 0) {
        removeSubmittedThreadReferences(threadRefOwnerAtSend, submittedThreadRefs);
        if (preSubmissionThreadRefOwner !== threadRefOwnerAtSend) {
          removeSubmittedThreadReferences(preSubmissionThreadRefOwner, submittedThreadRefs);
        }
      }
      draftClaim = claimSubmittedDraft({ conversationId: conversationAtSend, draftId: capturedDraft.draftId,
        workspaceRoot: workspaceAtSend, userMessageId: submittedUserMessageId,
        selectedCommand: () => selectedSlashCommandRef.current });
      submittedDraftClaims.current.add(draftClaim);
      if (navigation === "background" && capturedDraft.draftId) {
        nextHomeId = continueHomeAfterBackgroundSubmit(capturedDraft.draftId);
      }
    };
    const restoreDraft = () => {
      if (draftRestored) return true;
      if (!draftClaim?.canRestore()) return false;
      const { owner, active, scope } = draftClaim.location();
      const state = useAppStore.getState();
      if (locallySubmitted && owner && state.getVisibleMessages(owner).filter(message => message.role === "user").at(-1)?.id !== submittedUserMessageId) return false;
      const restored = { draft: capturedComposer.draft, richDraft: capturedComposer.richDraft, attachments: capturedComposer.attachments.map(attachment => ({ ...attachment,
        ...(attachment.localFile && attachment.dataUrl?.startsWith("blob:") ? { dataUrl: URL.createObjectURL(attachment.localFile) } : {}),
      })), selectedMentions: capturedComposer.selectedMentions, selectedSkills: capturedComposer.selectedSkills, quotedMessage: capturedComposer.quotedMessage };
      if (active) useAppStore.setState(restored);
      else if (owner && !(capturedDraft.draftId && !state.conversationDrafts[capturedDraft.draftId]?.adopted)) useAppStore.setState(current => ({ conversationWorkbenchStates: { ...current.conversationWorkbenchStates,
        [owner]: { ...emptyConversationWorkbenchState(), ...current.conversationWorkbenchStates[owner], ...restored } } }));
      else useAppStore.setState(current => ({ workspaceComposerDrafts: { ...current.workspaceComposerDrafts,
        [capturedDraft.draftId || composerWorkspaceKey(workspaceAtSend)]: { ...emptyComposerDraft(), ...current.workspaceComposerDrafts[capturedDraft.draftId || composerWorkspaceKey(workspaceAtSend)], ...restored } } }));
      restoreSubmittedDiffComments(scope, submittedComments);
      if (submittedSelectionQuotes.length > 0) {
        const restoreSelectionOwner = selectionQuoteOwnerKey(
          owner && !(capturedDraft.draftId && !state.conversationDrafts[capturedDraft.draftId]?.adopted) ? owner : null,
          capturedDraft.draftId,
        );
        restoreSelectionQuotes(restoreSelectionOwner, submittedSelectionQuotes);
      }
      if (submittedThreadRefs.length > 0) {
        const restoreThreadOwner = owner && !(capturedDraft.draftId && !state.conversationDrafts[capturedDraft.draftId]?.adopted)
          ? owner
          : (capturedDraft.draftId || "draft:default");
        restoreThreadReferences(restoreThreadOwner, submittedThreadRefs, owner || null);
      }
      draftRestored = true;
      return true;
    };
    const preserveRejectedDraft = () => {
      if (!draftClaim || draftRetained) return;
      // A failed create has no sidebar destination. Keep the rejected input
      // accessible on its successor without overwriting the next message.
      const live = useAppStore.getState();
      const successor = nextHomeId && live.conversationDrafts[nextHomeId];
      const submitted = capturedDraft.draftId && live.conversationDrafts[capturedDraft.draftId];
      if (successor && submitted && !submitted.conversationId) {
        const owner = successor.adopted && successor.conversationId
          ? { kind: "conversation" as const, id: successor.conversationId, workspaceRoot: successor.executionCwd ?? workspaceAtSend }
          : { kind: "draft" as const, id: successor.id, workspaceRoot: workspaceAtSend };
        retainFailedComposerInput({ owner, message: { ...submittedUserMessage, failureMessage: failureReason || submitted.selectionError || undefined },
          draft: capturedComposer, comments: submittedComments });
        draftRetained = true;
        return;
      }
      if (restoreDraft()) { discardRetainedComposerInput(submittedUserMessageId); return; }
      if (capturedComposer.queuedEdit) return;
      const state = useAppStore.getState();
      const context = capturedDraft.draftId ? state.conversationDrafts[capturedDraft.draftId] : undefined;
      const owner = context && !context.adopted ? { kind: "draft" as const, id: context.id, workspaceRoot: context.workspaceRoot }
        : { kind: "conversation" as const, id: admittedConversationId || conversationAtSend, workspaceRoot: context?.executionCwd ?? workspaceAtSend };
      if (owner.id && (!capturedDraft.draftId || context)) {
        retainFailedComposerInput({ owner,
          message: { ...submittedUserMessage, failureMessage: failureReason || context?.selectionError || undefined },
          draft: composerDraftOf(capturedComposer), comments: submittedComments,
          sourceInputId: !capturedComposer.retainedInputEdit?.completed ? capturedComposer.retainedInputEdit?.inputId : undefined });
        draftRetained = true;
      }
    };
    let historyRecorded = false;
    const recordSubmittedPromptHistory = (allowFallbackScope = false) => {
      if (temporaryAtSend || historyRecorded || !finalContent.trim()) return;
      const currentState = useAppStore.getState();
      const draftContext = capturedDraft.draftId ? currentState.conversationDrafts[capturedDraft.draftId] : undefined;
      const resolvedOwner = String(
        admittedConversationId
        || draftContext?.conversationId
        || conversationAtSend
        || "",
      ).trim();
      if (!resolvedOwner && !allowFallbackScope) return;
      const ownerConversation = resolvedOwner
        ? currentState.conversations.find((item) => item.id === resolvedOwner)
        : undefined;
      if (ownerConversation?.ephemeral || draftContext?.ephemeral) return;
      const resolvedWorkspace =
        ownerConversation?.workspaceRoot
        || (resolvedOwner && currentState.conversationId === resolvedOwner ? currentState.workingDirectory : "")
        || draftContext?.executionCwd
        || workspaceAtSend;
      historyRecorded = true;
      const submittedRichDocument = capturedComposer.richDraft?.markdown.trim() === finalContent.trim()
        ? capturedComposer.richDraft
        : undefined;
      const historyMetadata = submittedRichDocument ? { document: submittedRichDocument } : undefined;
      appendPromptHistory(
        { conversationId: resolvedOwner || null, workspaceRoot: resolvedWorkspace },
        finalContent,
        historyMetadata,
      );
      // Mirror conversation submissions into the workspace-level history so new chats in the
      // same workspace can recall prior prompts without leaking across conversations or to global.
      if (resolvedOwner && resolvedWorkspace) {
        appendPromptHistory(
          { conversationId: null, workspaceRoot: resolvedWorkspace },
          finalContent,
          historyMetadata,
        );
      }
    };
    let releasedAnnotations = false;
    const releaseSubmittedAnnotations = () => {
      if (releasedAnnotations) return;
      releasedAnnotations = true;
      for (const ref of capturedComposer.selectedMentions) {
        if (ref.kind === "browser_annotation") releaseLinkedBrowserComment(ref,
          admittedConversationId || conversationAtSend || browserAnnotationOwner);
      }
    };
    let sent = false;
    try { sent = await sendUserMessage(finalContent, readyAttachments, {
      attachmentRefs,
      conversationId: sendConversationId || undefined,
      displayContent,
      quotedMessage: effectiveQuotedMessage,
      backendContent: [quoteContext, finalContent].filter(Boolean).join("\n\n"),
      allowWhileStreaming: true,
      busyBehavior,
      awaitAdmission: true,
      userMessageId: submittedUserMessageId,
      userMessageFormat: submittedFormat,
      threadRefOwnerKey: threadRefOwnerAtSend,
      threadReferences: submittedThreadRefs,
      onPreparing: capturedComposer.queuedEdit ? undefined : consumeDraft,
      onPrepared: capturedComposer.queuedEdit ? undefined : backendContent => {
        submittedUserMessage.backendContent = backendContent;
        useAppStore.setState(state => {
          const existing = state.retainedComposerInputs[submittedUserMessageId];
          if (!existing?.message) return {};
          return {
            retainedComposerInputs: {
              ...state.retainedComposerInputs,
              [submittedUserMessageId]: {
                ...existing,
                message: { ...existing.message, backendContent },
              },
            },
          };
        });
      },
      onAdmission: event => {
        accepted.result = event;
        if (typeof event.data?.conversation_id === "string") admittedConversationId = event.data.conversation_id;
        releaseSubmittedAnnotations();
        if (event.data?.native_completion === "completed") completeRetainedInputEdit(submittedUserMessageId);
      },
      onModelAccepted: () => {
        releaseSubmittedAnnotations();
        completeRetainedInputEdit(submittedUserMessageId);
      },
      onConversationCreated: owner => { admittedConversationId = owner; },
      onSubmitted: () => {
        locallySubmitted = true;
        if (!draftClaim) consumeDraft();
        recordSubmittedPromptHistory(false);
        clearPreparingMessage();
        completeSubmission(editorKey, submittedOperation);
      },
      onRejected: reason => { explicitlyRejected = true; failureReason = reason; preserveRejectedDraft(); },
    }); } catch (error) {
      failureReason = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (!sent && (!locallySubmitted || explicitlyRejected)) preserveRejectedDraft();
      clearPreparingMessage();
      if (draftClaim) { draftClaim.release(); submittedDraftClaims.current.delete(draftClaim); }
      if (capturedDraft.draftId) useAppStore.setState(state => {
        const context = state.conversationDrafts[capturedDraft.draftId!];
        return context?.pendingUserMessage?.id === submittedUserMessageId ? { conversationDrafts: { ...state.conversationDrafts,
          [context.id]: { ...context, pendingUserMessage: undefined } } } : state;
      });
    }
    if (!sent) return;
    recordSubmittedPromptHistory(true);
    completeRetainedInputEdit(submittedUserMessageId);
    if (accepted.result?.data?.native_completion === "completed") {
      clearSubmittedInput(capturedComposer.draft, conversationAtSend, workspaceAtSend, capturedDraft.command, admittedConversationId, capturedDraft.draftId);
      return;
    }
    if (!locallySubmitted && !draftClaim) clearSubmittedComposer(composerStateAtSend, conversationAtSend, workspaceAtSend, submittedUserMessageId, admittedConversationId, finalContent, submittedComments, capturedDraft);
  };

  const executeSlashCommand = async (commandLine: string, prepared?: { attachments: Record<string, unknown>[]; attachmentRefs: MessageAttachmentRef[]; conversationId?: string; quotedMessage?: ComposerQuote | null; userMessageFormat?: LocalUserMessageFormat },
    busyBehavior: FollowUpBehavior = useAppStore.getState().followUpBehavior) => {
    // Codex 647747.79f6dafb28.js: /compact is disabled while a chat is in progress.
    if (parseRuntimeSlashInput(commandLine)?.command === "/compact" && useAppStore.getState().isStreaming) {
      pushToast(formatMessage({
        id: "composer.compactSlashCommand.disabledInProgressToast",
        defaultMessage: "Compact is disabled while a chat is in progress",
      }), "error");
      return;
    }
    const composerStateAtSend = composerFingerprint();
    const originalState = useAppStore.getState();
    const originalInput = originalState.draft;
    const originalSelectedCommand = selectedSlashCommandRef.current;
    const originalOwner = (originalState.conversationId || "").trim();
    const capturedDraft = { draftId: originalState.activeConversationDraftId, command: originalSelectedCommand };
    const workspace = originalState.workingDirectory;
    const submittedComments = cloneDiffComments(readComposerDiffCommentState(getDiffCommentScope(originalOwner || capturedDraft.draftId, workspace)).comments);
    const userMessageId = uniqueMessageId("u");
    const submittedOperation = submittingRef.current.get(editorKey);
    let admittedOwner = originalOwner;
    let compactReceived = false;
    let inputConsumed = false;
    const consumeSlashInput = (wholeComposer: boolean) => {
      if (inputConsumed || isComposerConversationDeleted(admittedOwner)) return;
      inputConsumed = true;
      if (wholeComposer) clearSubmittedComposer(composerStateAtSend, originalOwner, workspace, userMessageId, admittedOwner, undefined, submittedComments, capturedDraft);
      else clearSubmittedInput(originalInput, originalOwner, workspace, originalSelectedCommand, admittedOwner, capturedDraft.draftId);
      completeSubmission(editorKey, submittedOperation);
    };
    const result = await executeRuntimeSlashCommand(commandLine, {
      getState: useAppStore.getState,
      setState: useAppStore.setState,
      sendClientCommand,
      sendChatMessage: (options) => sendRuntimeSlashMessage(options, prepared, { userMessageId, onReceived: () => {
        if (!options.skipLocalAppend || parseRuntimeSlashInput(commandLine)?.command !== "/compact") return;
        compactReceived = true;
        consumeSlashInput(false);
      }, onAdmission: event => {
        if (typeof event.data?.conversation_id === "string") admittedOwner = event.data.conversation_id;
        if (event.data?.native_completion === "completed") consumeSlashInput(false);
      }, onModelAccepted: () => {
        consumeSlashInput(true);
      }, onConversationCreated: owner => { admittedOwner = owner; } }, busyBehavior),
      sendUserMessage,
      confirmClear: async () => {
        const { showConfirm } = await import("../overlays/DialogService");
        return showConfirm({
          title: tr("清空会话"),
          message: tr("清空当前会话视图中的全部消息？此操作无法撤销。"),
          confirmLabel: tr("清空"),
          danger: true,
        });
      },
    });
    if (compactReceived || inputConsumed) return;
    if (result.reset === "composer") {
      consumeSlashInput(true);
      return;
    }
    if (result.reset === "input") {
      consumeSlashInput(false);
    }
  };

  const handleChange = (v: string, selection: ComposerSelection = { start: v.length, end: v.length }, rich?: RichComposerDocument) => {
    setReferenceInsertion(undefined);
    if (reviewOwner && v !== reviewOwner.input) setReviewOwner(undefined);
    if (guardianApprovalOwner && v !== guardianApprovalOwner.input) setGuardianApprovalOwner(undefined);
    if (historyOpen) closePromptHistory(false);
    // Reset the history-recall cursor whenever the draft changes for a reason
    // other than a recall fill, so the next ArrowUp starts from the live draft.
    if (historyCursorRef.current !== -1 && v !== historySavedDraftRef.current) {
      const items = readPromptHistory(historyScope);
      if (v !== items[historyCursorRef.current]) historyCursorRef.current = -1;
    }
    if (rich) {
      const references = inlineComposerReferences(rich);
      useAppStore.setState(state => ({ draft: v, richDraft: v ? rich : undefined,
        selectedMentions: [...references.filter((reference): reference is Exclude<InlineComposerReference, { kind: "skill" }> => reference.kind !== "skill"),
          ...state.selectedMentions.filter(reference => reference.kind === "browser_annotation")],
        selectedSkills: references.filter((reference): reference is Extract<InlineComposerReference, { kind: "skill" }> => reference.kind === "skill"),
      }));
    } else setDraft(v);
    refreshInputMenus(v, selection);
  };

  const refreshInputMenus = (v: string, selection: ComposerSelection) => {
    inputSelectionRef.current = selection;
    const document = useAppStore.getState().richDraft;
    if (document && (document.selection?.start !== selection.start || document.selection?.end !== selection.end)) {
      useAppStore.setState({ richDraft: { ...document, selection } });
    }
    const suggestion = contextSuggestionRef.current?.owner === contextSuggestionOwner ? contextSuggestionRef.current.state : null;
    if (suggestion) {
      closeSlashPanel(); setSkillPanelOpen(false);
      if (suggestion.activation === "synthetic") { closeMentionPanel(); setMenuFilter(""); }
      else { openMentionPanel(); setMenuFilter(`@${suggestion.query}`); }
      return;
    }
    if (reviewOwner && v === reviewOwner.input) return;
    if (selection.composing || selection.start !== selection.end) {
      closeMentionPanel(); closeSlashPanel(); setSkillPanelOpen(false); setMenuFilter(""); return;
    }
    const token = composerTokenAtSelection(v, selection);
    if (token?.kind === "skill") {
      closeMentionPanel();
      closeSlashPanel();
      setSkillPanelOpen(true);
      setMenuFilter(token.value);
      return;
    }

    if (token?.kind === "mention" && token.start !== inputHandleRef.current?.dismissedMentionStart) {
      closeSlashPanel();
      setSkillPanelOpen(false);
      if (!useAppStore.getState().mentionPanelOpen) openMentionPanel();
      setMenuFilter(token.value);
      return;
    }

    closeMentionPanel();
    setSkillPanelOpen(false);
    const menuState = useAppStore.getState();
    syncRuntimeSlashPanelForDraft(v, {
      slashPanelOpen: menuState.slashPanelOpen,
      slashCommands: menuState.slashCommands,
      openSlashPanel,
      closeSlashPanel,
      setMenuFilter,
      sendClientCommand,
    });
  };

  const handleMenuSelect = (value: string, reference?: InlineComposerReference) => {
    if (!value) {
      closeContextSuggestions(false, menuFilter);
      closeSlashPanel();
      closeMentionPanel();
      setSkillPanelOpen(false);
      setMenuFilter("");
      return;
    }

    const selectedToken = composerTokenAtSelection(draft, inputSelectionRef.current);
    const suggestion = contextSuggestionRef.current?.owner === contextSuggestionOwner ? contextSuggestionRef.current.state : null;
    const insertReference = (reference: InlineComposerReference, selection = suggestion
      ? { start: suggestion.replacementRange.from, end: suggestion.replacementRange.to } : selectedToken
      ? { start: selectedToken.start, end: selectedToken.end } : inputSelectionRef.current) => {
      setReferenceInsertion({ owner: editorKey, request: { reference, selection } });
      closeContextSuggestions();
      setMentionResults([]); closeMentionPanel(); closeSlashPanel(); setSkillPanelOpen(false); setMenuFilter("");
    };
    if (skillPanelOpen) {
      const encodedPath = value.match(/^skill-path:(.+)$/)?.[1];
      const encodedName = value.match(/^skill-name:(.+)$/)?.[1];
      const skillPath = encodedPath ? decodeURIComponent(encodedPath) : "";
      const skillName = encodedName ? decodeURIComponent(encodedName) : value.replace(/^\$/, "");
      const skill = useAppStore.getState().availableSkills.find((item) => (
        skillPath
          ? workspaceFilePathsEqual(item.path, skillPath, workingDirectory)
          : item.name === skillName
      ));
      if (skill) {
        insertReference(composerSkillReference(skill));
      }
      setSkillPanelOpen(false);
      setMenuFilter("");
      return;
    }

    if (slashPanelOpen) {
      if (value === "/pet") {
        setSelectedSlashCommand(null);
        setDraft(draft.replace(/^\s*\/[\w-]+\s*/, ""));
        closeSlashPanel(); setMenuFilter("");
        const petsApi = desktop()?.pets;
        if (petsApi) {
          void petsApi.getState()
            .then((petState) => petsApi.update({ petVisible: !petState.miniOpen }))
            .catch((error) => pushToast(error instanceof Error ? error.message : String(error), "error"));
        } else {
          pushToast(
            locale === "en-US" ? "Desktop companion is available in MiniCode Desktop." : "桌面智能伙伴仅可在 MiniCode 桌面端使用。",
            "info",
          );
        }
        return;
      }
      if (value === "/goal") {
        if (!enterComposerGoalMode()) return;
        setSelectedSlashCommand(null);
        setDraft(draft.replace(/^\s*\/[\w-]+\s*/, ""));
        closeSlashPanel(); setMenuFilter("");
        return;
      }
      if (value === "/approve" && useAppStore.getState().slashCommands.find(command => command.name === "approve")?.source === "builtin") {
        openGuardianApproval();
        return;
      }
      if (value === "/review" && useAppStore.getState().slashCommands.some(command => command.name === "review" && command.source === "builtin")) {
        openCodeReview();
        return;
      }
      const selection = resolveRuntimeSlashMenuSelection(value, useAppStore.getState());
      if (selection.kind === "skill_picker") {
        setSelectedSlashCommand(null);
        setDraft("/skill ");
        setMenuFilter("/skill ");
        sendClientCommand({ type: "skills.list" });
        return;
      }
      if (selection.kind === "skill") {
        const metadata = skillCatalog.find(item => selection.skill.path ? workspaceFilePathsEqual(item.path, selection.skill.path, workingDirectory) : item.name === selection.skill.name);
        insertReference(metadata ? composerSkillReference(metadata) : { ...selection.skill, kind: "skill" }, { start: 0, end: draft.length });
        setSelectedSlashCommand(null);
        closeSlashPanel();
        setMenuFilter("");
        return;
      }
      if (selection.kind === "tokenize") {
        setSelectedSlashCommand(selection.command);
        setDraft("");
      } else if (selection.kind === "execute") {
        setSelectedSlashCommand(null);
        void runSubmission(() => executeSlashCommand(selection.commandLine));
      }
      closeSlashPanel();
      setMenuFilter("");
    } else if (mentionPanelOpen || suggestion) {
      if (reference) { insertReference(reference); return; }
      const encodedPlugin = value.match(/^plugin:(.+)$/)?.[1];
      if (encodedPlugin) {
        const configName = decodeURIComponent(encodedPlugin);
        insertReference(reference ?? {
          kind: "plugin",
          name: configName,
          configName,
          path: `plugin://${configName}`,
        });
        setMentionResults([]);
        closeMentionPanel();
        setMenuFilter("");
        return;
      }
      const typed = value.match(/^(file|folder):(.*)$/);
      const rawPath = appendComposerTokenAnchor(typed ? typed[2] : value, suggestion?.query ?? selectedToken?.value ?? "");
      const kind = typed?.[1] === "folder" || rawPath.endsWith("/") || rawPath.endsWith("\\") ? "folder" : "file";
      const name = rawPath.split(/[/\\]/).filter(Boolean).pop() || rawPath;

      insertReference({ path: rawPath, name, kind: kind as "file" | "folder", workspaceRoot: workingDirectory });
      setMentionResults([]);
      closeMentionPanel();
      setMenuFilter("");
    }
  };

  useEffect(() => {
    const onClickOutside = (e: MouseEvent) => {
      if (!containerRef.current) return;
      if (!containerRef.current.contains(e.target as Node) && !contextMenuRef.current?.contains(e.target as Node)) {
        closeContextSuggestions();
        closeSlashPanel();
        closeMentionPanel();
        setSkillPanelOpen(false);
        setMenuFilter("");
      }
    };
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [closeSlashPanel, closeMentionPanel, contextSuggestionOwner]);

  // Request full command/skill lists once; websocket reconnect already refreshes
  // command metadata, so repeated Composer remounts should not spam the backend.
  useEffect(() => {
    if (minimal || initialCatalogRequested) return;
    initialCatalogRequested = true;
    if (useAppStore.getState().activeConversationDraftId) return;
    sendClientCommand({ type: "commands.list" });
    sendClientCommand({ type: "skills.list" });
  }, [minimal]);

  useEffect(() => {
    const onInsertText = (event: Event) => {
      const detail = (event as CustomEvent<{
        text?: string;
        ownerKey?: string;
        attachmentId?: string;
        source?: string;
        rejected?: boolean;
      }>).detail;
      const inserted = typeof detail?.text === "string" ? detail.text : "";
      if (!inserted) return;
      const state = useAppStore.getState();
      if (detail?.ownerKey && activeComposerOwnerKey(state) !== detail.ownerKey) {
        detail.rejected = true;
        return;
      }
      if (detail?.attachmentId && !state.attachments.some((item) => item.id === detail.attachmentId)) {
        detail.rejected = true;
        return;
      }
      event.preventDefault();
      const handle = inputHandleRef.current as RichComposerInputHandle | null;
      if (handle?.insertRestoredPastedTextAtSelection?.(inserted)) {
        inputSelectionRef.current = { start: handle.selectionStart, end: handle.selectionEnd };
        return;
      }
      const current = state.draft;
      const selection = inputSelectionRef.current;
      const start = Math.max(0, Math.min(selection.start, current.length));
      const end = Math.max(start, Math.min(selection.end, current.length));
      const nextValue = `${current.slice(0, start)}${inserted}${current.slice(end)}`;
      const nextCursor = start + inserted.length;
      state.setDraft(nextValue);
      inputSelectionRef.current = { start: nextCursor, end: nextCursor };
      setSelectionRequest({ start: nextCursor, end: nextCursor });
      queueMicrotask(() => inputHandleRef.current?.focus({ preventScroll: true }));
    };
    window.addEventListener("composer:insert-text", onInsertText);
    return () => window.removeEventListener("composer:insert-text", onInsertText);
  }, []);

  const audioRecordRequestIdRef = useRef(0);
  const audioMountedRef = useRef(true);
  const audioOwnerRef = useRef<CapturedComposerOwner | null>(null);
  const audioUploadsRef = useRef(new Set<AudioUpload>());

  const cancelAudioUpload = useCallback((upload: AudioUpload) => {
    audioUploadsRef.current.delete(upload);
    const pendingIds = upload.ids.filter(id => findComposerAttachment(id)?.status === "uploading");
    upload.cancel();
    pendingIds.forEach(id => useAppStore.getState().removeAttachment(id));
  }, []);

  const stopAudioRecording = useCallback((attach: boolean) => {
    if (!attach) {
      audioRecordRequestIdRef.current += 1;
      audioOwnerRef.current = null;
    }
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      if (!attach) {
        recorder.ondataavailable = null;
        recorder.onstop = null;
      }
      try { recorder.stop(); } catch { /* ignore */ }
    }
    if (!attach) {
      audioStreamRef.current?.getTracks().forEach((track) => track.stop());
      audioStreamRef.current = null;
      audioChunksRef.current = [];
      setAudioRecordingState({ active: false, elapsedSec: 0 });
    }
  }, []);

  const startOrStopAudioRecording = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      stopAudioRecording(true);
      return;
    }
    const isEn = locale === "en-US";
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      pushToast(isEn ? "Audio recording is not supported in this environment." : "当前环境不支持音频录制。", "warning");
      return;
    }
    if (useAppStore.getState().pendingConversationSwitchId) return;
    stopAudioRecording(false);
    const owner = captureComposerOwner();
    audioOwnerRef.current = owner;
    const requestId = ++audioRecordRequestIdRef.current;
    const requestIsCurrent = () => audioMountedRef.current && requestId === audioRecordRequestIdRef.current
      && audioOwnerRef.current === owner && audioOwnerIsCurrent(owner);
    void navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      if (!requestIsCurrent()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      audioStreamRef.current = stream;
      audioChunksRef.current = [];
      const mimeType = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      recorder.ondataavailable = (ev) => {
        if (requestIsCurrent() && ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        if (!requestIsCurrent()) return;
        stream.getTracks().forEach((track) => track.stop());
        mediaRecorderRef.current = null;
        audioStreamRef.current = null;
        audioOwnerRef.current = null;
        setAudioRecordingState({ active: false, elapsedSec: 0 });
        const blob = new Blob(audioChunksRef.current, { type: mimeType || "audio/webm" });
        audioChunksRef.current = [];
        if (blob.size === 0) return;
        if (blob.size > AUDIO_RECORDING_MAX_BYTES) {
          pushToast(
            isEn
              ? "Recorded audio exceeds the 37.5 MB attachment limit."
              : "录制的音频超过 37.5 MB 上限，无法附加。",
            "error",
            5000,
          );
          return;
        }
        const ext = (mimeType || "audio/webm").includes("mp4") ? "m4a" : "webm";
        const file = new File([blob], isEn ? `recording.${ext}` : `录音.${ext}`, { type: mimeType || "audio/webm" });
        const previousIds = new Set(useAppStore.getState().attachments.map(attachment => attachment.id));
        const cancel = uploadComposerFiles([file], undefined, owner);
        const ids = useAppStore.getState().attachments
          .filter(attachment => !previousIds.has(attachment.id) && attachment.status === "uploading")
          .map(attachment => attachment.id);
        if (ids.length > 0) {
          const upload = { owner, ids, cancel };
          audioUploadsRef.current.add(upload);
          if (!audioOwnerIsCurrent(owner, true)) cancelAudioUpload(upload);
        }
      };
      recorder.start();
      setAudioRecordingState({ active: true, elapsedSec: 0 });
    }).catch((error: unknown) => {
      if (!requestIsCurrent()) return;
      stopAudioRecording(false);
      pushToast(
        error instanceof Error ? error.message : (isEn ? "Microphone permission denied." : "无法访问麦克风，请检查系统权限。"),
        "error",
      );
    });
  }, [cancelAudioUpload, locale, stopAudioRecording]);

  useEffect(() => useAppStore.subscribe(() => {
    const owner = audioOwnerRef.current;
    if (owner && !audioOwnerIsCurrent(owner)) stopAudioRecording(false);
    for (const upload of audioUploadsRef.current) {
      const attachments = upload.ids.map(findComposerAttachment);
      const pending = attachments.some(attachment => attachment?.status === "uploading");
      if (attachments.some(attachment => !attachment)) cancelAudioUpload(upload);
      else if (!pending) audioUploadsRef.current.delete(upload);
      else if (!audioOwnerIsCurrent(upload.owner, true)) cancelAudioUpload(upload);
    }
  }), [cancelAudioUpload, stopAudioRecording]);

  useEffect(() => {
    if (!audioRecordingState.active) return;
    const timer = window.setInterval(() => {
      setAudioRecordingState((prev) => prev.active ? { active: true, elapsedSec: prev.elapsedSec + 1 } : prev);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [audioRecordingState.active]);

  useEffect(() => {
    audioMountedRef.current = true;
    return () => {
      audioMountedRef.current = false;
      stopAudioRecording(false);
      for (const upload of audioUploadsRef.current) cancelAudioUpload(upload);
    };
  }, [cancelAudioUpload, stopAudioRecording]);

  useEffect(() => {
    setActiveSlashCard(null);
    setGhostPrediction("");
    setGhostDismissedForDraft("");
    setBrowserEventAccessPrompt(null);
  }, [conversationId, activeDraftId]);

  // W14A-HOLD-08: real debounced ghost prediction backed by local prompt history prefix matching
  // (plus a single-shot capability check against /api/composer/predict that silences itself on 404/405/501).
  useEffect(() => {
    const menuActive = Boolean(contextSuggestion) || Boolean(reviewOwner && !reviewOwner.dismissed)
      || slashPanelOpen || mentionPanelOpen || skillPanelOpen || historyOpen;
    if (
      !showMessagePredictions
      || minimal
      || isStreaming
      || hasPendingApproval
      || menuActive
      || !draft
      || draft.trim().length < 2
      || draft.startsWith("/")
      || draft.includes("\n")
      || ghostDismissedForDraft === draft
    ) {
      setGhostPrediction("");
      return;
    }
    const lowerDraft = draft.toLowerCase();
    let activeController: AbortController | null = null;
    const remotePredictEnabled = capabilityFeatureEnabled(runtimeCapabilities, "composer_predictions", false);
    const timer = window.setTimeout(() => {
      const history = readPromptHistory(historyScope);
      let localMatch = "";
      for (let idx = history.length - 1; idx >= 0; idx -= 1) {
        const entry = history[idx];
        if (entry && entry.length > draft.length && !entry.includes("\n") && entry.toLowerCase().startsWith(lowerDraft)) {
          localMatch = `${draft}${entry.slice(draft.length)}`;
          break;
        }
      }
      setGhostPrediction(localMatch);
      if (isConnected && remotePredictEnabled && remoteGhostPredictSupported !== false && draft.trim().length >= 8) {
        const controller = new AbortController();
        activeController = controller;
        void fetch(new URL("/api/composer/predict", apiBase()).toString(), {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            prefix: draft,
            conversation_id: conversationId || undefined,
            workspace_root: workingDirectory || undefined,
          }),
          signal: controller.signal,
        })
          .then(async (res) => {
            if (controller.signal.aborted) return;
            if (res.status === 404 || res.status === 405 || res.status === 501) {
              remoteGhostPredictSupported = false;
              return;
            }
            if (!res.ok) return;
            remoteGhostPredictSupported = true;
            const payload = await res.json().catch(() => null) as { prediction?: unknown } | null;
            if (controller.signal.aborted) return;
            const prediction = typeof payload?.prediction === "string" ? payload.prediction : "";
            if (prediction.length > draft.length && prediction.toLowerCase().startsWith(lowerDraft)) {
              setGhostPrediction(`${draft}${prediction.slice(draft.length)}`);
            }
          })
          .catch(() => {
            // Network/test environments without this route fall back silently to local prompt history.
          });
      }
    }, 220);
    return () => {
      window.clearTimeout(timer);
      activeController?.abort();
    };
  }, [
    contextSuggestion,
    conversationId,
    draft,
    ghostDismissedForDraft,
    hasPendingApproval,
    historyOpen,
    historyScope,
    isConnected,
    isStreaming,
    mentionPanelOpen,
    minimal,
    reviewOwner,
    runtimeCapabilities,
    showMessagePredictions,
    skillPanelOpen,
    slashPanelOpen,
    workingDirectory,
  ]);

  // W14A-HOLD-09: subscribe to real embedded browser policy/block error events.
  useEffect(() => {
    if (minimal) return;
    const api = desktop()?.embeddedBrowser;
    if (!api || typeof api.onEvent !== "function") return;
    const unsubscribe = api.onEvent((event: EmbeddedBrowserState) => {
      if (event.type !== "error") return;
      if (conversationId && event.conversationId && event.conversationId !== conversationId) return;
      const errMsg = event.error || event.loadError?.errorDescription || "";
      if (!errMsg || !BROWSER_BLOCKED_ERR_RE.test(errMsg)) return;
      const parsed = parseHttpOrigin(event.requestedUrl || event.url);
      if (!parsed) return;
      setBrowserEventAccessPrompt({
        requestId: `browser-event:${event.id}:${parsed.origin}`,
        origin: parsed.origin,
        host: parsed.host,
        reason: errMsg,
      });
    });
    return () => { unsubscribe?.(); };
  }, [conversationId, minimal]);

  // W14A-HOLD-10: subscribe to real desktop remote host connection state & Windows env probe.
  useEffect(() => {
    const connApi = desktop()?.connections;
    if (!connApi) return;
    let active = true;
    void connApi.list().then((items) => {
      if (active && Array.isArray(items)) setRemoteConnections(items);
    }).catch(() => {}).finally(() => { if (active) setRemoteConnectionsLoaded(true); });
    const unsubscribe = connApi.onChanged?.((items) => {
      if (active && Array.isArray(items)) { setRemoteConnections(items); setRemoteConnectionsLoaded(true); }
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (envDetectedPlatformWin) return;
    const envApi = desktop()?.env;
    if (!envApi || typeof envApi.detect !== "function") return;
    let active = true;
    void envApi.detect().then((info) => {
      if (!active || !info) return;
      if (typeof info.home === "string" && /^[a-zA-Z]:[\\/]/.test(info.home)) {
        setEnvDetectedPlatformWin(true);
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [envDetectedPlatformWin]);

  const submitInBackground = () => {
    const state = useAppStore.getState();
    const owner = state.activeConversationDraftId;
    const context = owner ? state.conversationDrafts[owner] : undefined;
    if (minimal || hasPendingApproval || planImplementation || sendState !== "idle" || !state.composerDraftsReady
      || state.pendingConversationSwitchId || state.conversationId || owner !== activeDraftId || context?.materializing
      || context?.conversationId || state.queuedEdit || state.isStreaming || state.goalMode || activeSlashCommand
      || getDraftExtendedOptions(owner ?? PENDING_DRAFT_SLOT_ID)?.ephemeral
      || ["checking", "recording", "transcribing"].includes(dictationController.getSnapshot().phase)) return false;
    void runSubmission(() => submitCurrentDraft(state.followUpBehavior, "background"));
    return true;
  };
  const submitInBackgroundRef = useRef(submitInBackground);
  submitInBackgroundRef.current = submitInBackground;
  const submitWithBehaviorRef = useRef<(behavior: FollowUpBehavior) => void>(() => {});
  submitWithBehaviorRef.current = (behavior) => {
    if (minimal || hasPendingApproval) return;
    void runSubmission(() => submitCurrentDraft(behavior));
  };

  useEffect(() => {
    const isEn = locale === "en-US";
    const onOpenSlashCard = (event: Event) => {
      if (minimal) return;
      const kind = (event as CustomEvent<{ kind?: ComposerSlashCardKind }>).detail?.kind;
      if (kind !== "memories" && kind !== "status" && kind !== "mcp") return;
      event.preventDefault();
      setActiveSlashCard(kind);
    };
    const onAddPhotos = () => { if (!minimal) photoInputRef.current?.click(); };
    const onOpenSketch = () => openSketch();
    const onToggleAudioRecord = () => { if (!minimal) startOrStopAudioRecording(); };
    const onDirMissing = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceRoot?: string; missing?: boolean }>).detail;
      if (!detail) return;
      if (detail.missing && detail.workspaceRoot) setMissingWorkingDirRoot(detail.workspaceRoot);
      else if (!detail.missing) setMissingWorkingDirRoot(null);
    };
    const onSubmitBackground = () => {
      submitInBackgroundRef.current();
    };
    const onSubmitQueue = () => submitWithBehaviorRef.current("queue");
    const onSubmitSteer = () => submitWithBehaviorRef.current("steer");
    let dictationSubmitTimer = 0;
    const onDictationSubmit = () => {
      // Let the composer re-render after the dictation phase returns to idle
      // before submitting the inserted transcript.
      window.clearTimeout(dictationSubmitTimer);
      dictationSubmitTimer = window.setTimeout(() => { submitRef.current(); }, 0);
    };
    const onToggleDictation = () => {
      if (minimal) return;
      if (dictationController.getSnapshot().phase !== "idle") dictationController.stop();
      else void dictationController.start();
    };
    const onStartVoiceMode = () => {
      if (minimal) return;
      void dictationController.start();
    };
    const onCaptureRegion = () => {
      if (minimal) return;
      const api = desktop()?.appshots;
      if (!api) {
        pushToast(isEn ? "Screen capture is available in MiniCode Desktop." : "区域截屏功能仅可在 MiniCode 桌面端使用。", "info");
        return;
      }
      void import("../desktop/AppshotsBridge")
        .then(({ attachFrontmostAppshotWithOutcome }) => attachFrontmostAppshotWithOutcome(api, tr))
        .catch((error) => pushToast(error instanceof Error ? error.message : String(error), "error"));
    };
    window.addEventListener("composer:open-slash-card", onOpenSlashCard);
    window.addEventListener("composer:dictation-submit", onDictationSubmit);
    window.addEventListener("composer:add-photos", onAddPhotos);
    window.addEventListener("composer:open-sketch", onOpenSketch);
    window.addEventListener("composer:toggle-audio-record", onToggleAudioRecord);
    window.addEventListener("workspace:directory-missing", onDirMissing);
    window.addEventListener("composer:submit-in-background", onSubmitBackground);
    window.addEventListener("composer:submit-queue", onSubmitQueue);
    window.addEventListener("composer:submit-steer", onSubmitSteer);
    window.addEventListener("composer:toggle-dictation", onToggleDictation);
    window.addEventListener("toggle-dictation", onToggleDictation);
    window.addEventListener("composer:start-voice-mode", onStartVoiceMode);
    window.addEventListener("start-voice", onStartVoiceMode);
    window.addEventListener("composer:capture-region-screenshot", onCaptureRegion);
    return () => {
      window.clearTimeout(dictationSubmitTimer);
      window.removeEventListener("composer:open-slash-card", onOpenSlashCard);
      window.removeEventListener("composer:dictation-submit", onDictationSubmit);
      window.removeEventListener("composer:add-photos", onAddPhotos);
      window.removeEventListener("composer:open-sketch", onOpenSketch);
      window.removeEventListener("composer:toggle-audio-record", onToggleAudioRecord);
      window.removeEventListener("workspace:directory-missing", onDirMissing);
      window.removeEventListener("composer:submit-in-background", onSubmitBackground);
      window.removeEventListener("composer:submit-queue", onSubmitQueue);
      window.removeEventListener("composer:submit-steer", onSubmitSteer);
      window.removeEventListener("composer:toggle-dictation", onToggleDictation);
      window.removeEventListener("toggle-dictation", onToggleDictation);
      window.removeEventListener("composer:start-voice-mode", onStartVoiceMode);
      window.removeEventListener("start-voice", onStartVoiceMode);
      window.removeEventListener("composer:capture-region-screenshot", onCaptureRegion);
    };
  }, [locale, minimal, openSketch, startOrStopAudioRecording, tr]);

  const activeRemoteHost = window.__MINICODE_RUNTIME__?.remoteHost;
  const matchedRemoteConnection = useMemo(() => {
    if (!activeRemoteHost) return null;
    return remoteConnections.find(
      (conn) => conn.id === activeRemoteHost.id || conn.displayName === activeRemoteHost.displayName,
    ) ?? null;
  }, [activeRemoteHost, remoteConnections]);

  const effectiveRemoteReconnect = useMemo<ComposerRemoteReconnectNotice | null>(() => {
    if (!activeRemoteHost) return null;
    const connStatus = matchedRemoteConnection?.status;
    const disconnectedByBridge = connStatus === "disconnected" || connStatus === "error" || connStatus === "ssh_authentication_paused";
    const connectionName = matchedRemoteConnection?.displayName || activeRemoteHost.displayName;
    const connectionKind = matchedRemoteConnection?.kind || activeRemoteHost.kind;
    if (connStatus === "connecting" && !remoteReconnectError) {
      return { status: "connecting", retryInSec: 0, connectionName, kind: connectionKind,
        connectionId: matchedRemoteConnection?.id || activeRemoteHost.id };
    }
    if (!disconnectedByBridge && isConnected) return null;
    const isError = connStatus === "error" || connStatus === "ssh_authentication_paused" || Boolean(remoteReconnectError);
    const errorDetail = remoteReconnectError
      || matchedRemoteConnection?.disconnectReason
      || (connStatus === "ssh_authentication_paused" || matchedRemoteConnection?.authPaused
        ? (locale === "en-US" ? "SSH authentication is paused and requires re-verification." : "SSH 身份验证已暂停，需要重新验证连接。")
        : undefined);
    return {
      status: isError ? "error" : "reconnecting",
      retryInSec: isError ? 0 : 5,
      errorDetail: errorDetail || undefined,
      localHistoryMissing: Boolean(conversationId && emptyConversation),
      connectionId: matchedRemoteConnection?.id || activeRemoteHost.id,
      connectionName,
      kind: connectionKind,
    };
  }, [activeRemoteHost, matchedRemoteConnection, isConnected, remoteReconnectError, locale, conversationId, emptyConversation]);

  useEffect(() => {
    if (!effectiveRemoteReconnect) {
      setRemoteCountdown(0);
      setRemoteReconnectError(null);
      return;
    }
    if (effectiveRemoteReconnect.status === "reconnecting" && remoteCountdown === 0) {
      setRemoteCountdown(effectiveRemoteReconnect.retryInSec ?? 5);
    }
  }, [effectiveRemoteReconnect?.status, effectiveRemoteReconnect?.connectionId]);

  const triggerRemoteReconnectRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!effectiveRemoteReconnect || remoteCountdown <= 0) return;
    const timer = window.setTimeout(() => {
      if (remoteCountdown <= 1) {
        setRemoteCountdown(0);
        if (effectiveRemoteReconnect.status === "reconnecting") {
          triggerRemoteReconnectRef.current();
        }
      } else {
        setRemoteCountdown(remoteCountdown - 1);
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [effectiveRemoteReconnect, remoteCountdown]);

  const effectiveWindowsSandbox = useMemo<ComposerWindowsSandboxNotice | null>(() => {
    if (sandboxDismissed) return null;
    if (sandboxRetrying) return { status: "initializing" };
    const sandboxStatus = runtimeSession?.sandbox_status ?? runtimeCapabilities?.permission?.sandbox_status;
    const isWinSandbox = envDetectedPlatformWin
      || Boolean(sandboxStatus?.os && /win/i.test(sandboxStatus.os))
      || Boolean(sandboxStatus?.backend && /win/i.test(sandboxStatus.backend));
    if (!isWinSandbox) return null;
    if (sandboxSetupError) {
      return { status: "error", message: sandboxSetupError };
    }
    if (!sandboxStatus) return null;
    if (sandboxStatus.probe_status === "probing" || sandboxStatus.probe_status === "initializing") {
      return { status: "initializing", message: sandboxStatus.reason };
    }
    if (
      sandboxStatus.backend_available === false
      || sandboxStatus.probe_status === "unavailable"
      || sandboxStatus.probe_status === "error"
      || sandboxStatus.probe_status === "failed"
    ) {
      return {
        status: sandboxStatus.probe_status === "unavailable" ? "unavailable" : "error",
        code: sandboxStatus.unavailable_action || sandboxStatus.backend || undefined,
        message: sandboxStatus.reason || undefined,
      };
    }
    return null;
  }, [sandboxDismissed, sandboxRetrying, sandboxSetupError, runtimeSession?.sandbox_status, runtimeCapabilities?.permission?.sandbox_status, envDetectedPlatformWin]);

  // W14A-HOLD-09: derive website access prompt from real pendingApproval or embedded browser block event.
  const effectiveBrowserAccessPrompt = useMemo<ComposerBrowserAccessPrompt | null>(() => {
    if (minimal) return null;
    if (
      pendingApproval
      && pendingApproval.status !== "submitted"
      && (!pendingApproval.conversationId || !conversationId || pendingApproval.conversationId === conversationId)
    ) {
      const fromNetwork = pendingApproval.networkApprovalContext?.host
        ? parseHttpOrigin(`${pendingApproval.networkApprovalContext.protocol || "https"}://${pendingApproval.networkApprovalContext.host}`)
        : null;
      const fromToolArgs = BROWSER_TOOL_RE.test(pendingApproval.toolName || "")
        ? parseHttpOrigin(pendingApproval.args?.url ?? pendingApproval.args?.origin ?? pendingApproval.args?.target_url)
        : null;
      const parsed = fromNetwork ?? fromToolArgs;
      if (parsed && !dismissedBrowserPromptKeys.has(pendingApproval.requestId)) {
        return {
          requestId: pendingApproval.requestId,
          approvalRequestId: pendingApproval.requestId,
          origin: parsed.origin,
          host: parsed.host,
          reason: pendingApproval.approvalReason || undefined,
        };
      }
    }
    if (browserEventAccessPrompt && !dismissedBrowserPromptKeys.has(browserEventAccessPrompt.requestId)) {
      return browserEventAccessPrompt;
    }
    return null;
  }, [minimal, pendingApproval, conversationId, browserEventAccessPrompt, dismissedBrowserPromptKeys]);

  // W14A-HOLD-09: derive tool/MCP/plugin continuation card from real settled assistant message + mcpServers state.
  const effectiveToolSuggestion = useMemo<ComposerToolSuggestionCard | null>(() => {
    if (minimal || !latestSettledAssistantMessage) return null;
    const latest = latestSettledAssistantMessage;
    const isEn = locale === "en-US";
    const toolCalls = getToolCallsFromMessage(latest);
    const failedTool = [...toolCalls].reverse().find(
      (tc) => tc.status === "failed"
        || tc.status === "blocked"
        || tc.status === "timeout"
        || Boolean(tc.errorInfo || tc.errorKind)
        || Boolean(tc.stderrPreview && MISSING_TOOL_ERR_RE.test(tc.stderrPreview))
        || Boolean(tc.outputPreview && MISSING_TOOL_ERR_RE.test(tc.outputPreview)),
    );
    const failedToolDetail = [
      failedTool?.userSummary || "",
      failedTool?.developerDetail || "",
      failedTool?.errorInfo?.user_message || "",
      failedTool?.errorInfo?.user_summary || "",
      failedTool?.errorInfo?.developer_detail || "",
      failedTool?.stderrPreview || "",
      failedTool?.outputPreview || "",
      failedTool?.summary || "",
    ].filter(Boolean).join(" ").trim();
    const haystack = [
      latest.failureMessage || "",
      failedTool?.name || "",
      failedTool?.mcpSource?.server || "",
      failedToolDetail,
      latest.terminalStatus === "failed" ? (latest.content || "") : "",
    ].join("\n").toLowerCase();

    if (haystack.trim()) {
      for (const srv of mcpServers) {
        const key = srv.name.toLowerCase();
        const titleKey = (srv.title || "").toLowerCase();
        const referenced = failedTool?.mcpSource?.server?.toLowerCase() === key
          || haystack.includes(key)
          || (titleKey && haystack.includes(titleKey));
        if (!referenced) continue;
        const cardId = `mcp:${srv.name}:${latest.id}`;
        if (dismissedToolSuggestionIds.has(cardId)) return null;
        return {
          id: cardId,
          kind: "mcp",
          name: srv.title || srv.name,
          description: srv.status === "connected"
            ? (isEn ? "MCP server is connected and ready to resume." : "MCP 服务器已连接，可继续任务。")
            : (srv.lastError || srv.setupHint || (isEn ? "MCP server is offline or errored." : "MCP 服务器离线或连接异常。")),
          settingsTab: "connectors",
          ready: srv.status === "connected",
          resumePrompt: isEn
            ? `The ${srv.title || srv.name} MCP server is ready. Please continue the previous step.`
            : `MCP 服务器 ${srv.title || srv.name} 已就绪，请继续刚才的步骤。`,
        };
      }
      if (failedTool && MISSING_TOOL_ERR_RE.test(haystack)) {
        const cardId = `tool:${failedTool.name}:${latest.id}`;
        if (dismissedToolSuggestionIds.has(cardId)) return null;
        const isPlugin = /plugin|skill|插件/i.test(haystack);
        return {
          id: cardId,
          kind: isPlugin ? "plugin" : "connector",
          name: failedTool.name,
          description: failedToolDetail || (isEn ? "Required tool or integration needs setup." : "需要配置对应的工具或集成后继续。"),
          settingsTab: isPlugin ? "plugins" : "connectors",
          ready: false,
        };
      }
    }
    return null;
  }, [minimal, latestSettledAssistantMessage, mcpServers, dismissedToolSuggestionIds, locale]);

  const legacyWslBannerState: ComposerLegacyWslBannerState | null = (() => {
    if (minimal || !workingDirectory || !LEGACY_WSL_PATH_RE.test(workingDirectory) || dismissedWslPath === workingDirectory) return null;
    if (!remoteConnectionsLoaded) return "checking";
    return remoteConnections.some((connection) => connection.kind === "wsl") ? "openConnections" : "createProject";
  })();
  const showLegacyWslBanner = legacyWslBannerState !== null;
  // Codex WorktreeOnboardingBannerController: shown in an empty local composer
  // on a Git checkout that is not itself a worktree, dismissible per install.
  const showWorktreeSuggestionBanner = Boolean(
    !minimal
    && !worktreeTipDismissed
    && workspaceGit
    && !workspaceGit.isWorktree
    && emptyConversation
    && !isStreaming,
  );
  const toolSuggestionReady = useMemo(() => {
    if (!effectiveToolSuggestion) return false;
    if (effectiveToolSuggestion.ready) return true;
    if (effectiveToolSuggestion.kind === "mcp") {
      return mcpServers.some(
        (srv) => (srv.name.toLowerCase() === effectiveToolSuggestion.name.toLowerCase()
          || (srv.title || "").toLowerCase() === effectiveToolSuggestion.name.toLowerCase())
          && srv.status === "connected",
      );
    }
    return false;
  }, [effectiveToolSuggestion, mcpServers]);

  const resolveBrowserWebsiteAccess = async (decision: "allow_site" | "deny" | "allow_any") => {
    const prompt = effectiveBrowserAccessPrompt;
    if (!prompt) return;
    const isEn = locale === "en-US";
    if (decision === "allow_any") {
      const { showConfirm } = await import("../overlays/DialogService");
      const ok = await showConfirm({
        title: isEn ? "Allow embedded browser access to ANY website?" : "确认允许内置浏览器访问任意网站？",
        message: isEn
          ? "Granting wildcard website access lets the agent navigate arbitrary third-party domains without asking again, which increases prompt-injection and data-exfiltration risk. Are you sure?"
          : "允许访问任意网站将使代理在未经再次确认的情况下访问任意第三方域名，存在提示注入与敏感信息泄露的高风险。确定要开启吗？",
        confirmLabel: isEn ? "Allow any website" : "确认允许任意网站",
        cancelLabel: isEn ? "Cancel" : "取消",
        danger: true,
      });
      if (!ok) return;
    }
    const browserApi = desktop()?.embeddedBrowser;
    if (decision === "allow_site") {
      void browserApi?.setSettings?.({
        browserUse: { operation: "site", origin: prompt.origin, values: { origin: "allow" } },
      })?.catch?.(() => {});
      void browserApi?.setSitePolicy?.({ origin: prompt.origin, category: "javascript", setting: "allow" })?.catch?.(() => {});
    } else if (decision === "allow_any") {
      void browserApi?.setSettings?.({
        browserUse: { operation: "default", resource: "origin", value: "allow" },
      })?.catch?.(() => {});
    } else {
      void browserApi?.setSettings?.({
        browserUse: { operation: "site", origin: prompt.origin, values: { origin: "block" } },
      })?.catch?.(() => {});
    }
    if (prompt.approvalRequestId) {
      const activeApproval = useAppStore.getState().pendingApproval;
      const owner = activeApproval?.requestId === prompt.approvalRequestId
        ? {
            ...(activeApproval.conversationId ? { conversationId: activeApproval.conversationId } : {}),
            ...(activeApproval.turnId ? { turnId: activeApproval.turnId } : {}),
            ...(activeApproval.messageId ? { messageId: activeApproval.messageId } : {}),
            ...(activeApproval.taskId ? { taskId: activeApproval.taskId } : {}),
          }
        : (conversationId ? { conversationId } : undefined);
      const command = buildApprovalResponseCommand(
        prompt.approvalRequestId,
        decision === "deny" ? "reject" : "approve",
        {
          rememberForSession: decision === "allow_site",
          rememberForFuture: decision === "allow_any",
          owner,
        },
      );
      try {
        const res = await sendPromptResponseCommand(command);
        if (res && !commandResultSucceeded(res)) {
          pushToast(res.message || (isEn ? "Failed to submit browser access decision." : "提交网站访问授权失败。"), "error");
          return;
        }
        useAppStore.getState().clearApproval(prompt.approvalRequestId, owner);
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
        return;
      }
    }
    setDismissedBrowserPromptKeys((prev) => new Set([...prev, prompt.requestId]));
    setBrowserEventAccessPrompt((prev) => (prev?.requestId === prompt.requestId ? null : prev));
  };

  const triggerRemoteReconnect = () => {
    const connId = effectiveRemoteReconnect?.connectionId || activeRemoteHost?.id;
    const connApi = desktop()?.connections;
    setRemoteCountdown(5);
    setRemoteReconnectError(null);
    if (connId && connApi?.connect) {
      void connApi.connect(connId).catch((error) => {
        const detail = error instanceof Error ? error.message : String(error);
        setRemoteReconnectError(detail);
        pushToast(detail, "error");
      });
      return;
    }
    (getWebSocket() as { reconnect?: () => void } | null)?.reconnect?.();
  };
  triggerRemoteReconnectRef.current = triggerRemoteReconnect;

  const retryWindowsSandboxSetup = () => {
    const isEn = locale === "en-US";
    const sandboxApi = desktop()?.sandbox;
    setSandboxDismissed(false);
    setSandboxSetupError(null);
    setSandboxRetrying(true);
    if (sandboxApi && typeof sandboxApi.setup === "function") {
      void sandboxApi.setup()
        .then((result) => {
          if (result?.ok) {
            sendClientCommand({ type: "runtime.capabilities.inspect" });
            pushToast(isEn ? "Windows sandbox initialized." : "Windows 沙箱初始化已完成。", "success", 2400);
          } else if (!result?.cancelled) {
            const msg = result?.error || (isEn ? "Windows sandbox setup failed." : "Windows 沙箱初始化失败。");
            setSandboxSetupError(msg);
            pushToast(msg, "error");
          }
        })
        .catch((error) => {
          const msg = error instanceof Error ? error.message : String(error);
          setSandboxSetupError(msg);
          pushToast(msg, "error");
        })
        .finally(() => setSandboxRetrying(false));
      return;
    }
    sendClientCommand({ type: "runtime.capabilities.inspect" });
    setSandboxRetrying(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (hasPendingApproval || pendingConversationSwitchId) return;
    const kind = detectComposerDragKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    if (kind === "thread") {
      const liveState = useAppStore.getState();
      const owner = liveState.conversationId || liveState.activeConversationDraftId || "draft:default";
      const hovered = threadDropOwners.current.get(e.dataTransfer);
      if (liveState.pendingConversationSwitchId || owner !== threadRefOwnerKey || (hovered && hovered !== owner)) return;
      const host = currentSettingsHost().id || "local";
      const dragged = parseDraggedThreadPayload(e.dataTransfer, host);
      if (!dragged.length) return;
      const addedAt = Date.now();
      const refs: ThreadReference[] = dragged.map(item => ({
        ...item, title: item.title || item.threadId, hostId: item.hostId || host, source: "drop", addedAt,
      }));
      // DzPi.E / ViMj.B filter self and duplicates against the live owner once.
      const added = restoreThreadReferences(owner, refs, liveState.conversationId);
      if (!added) return;
      if (dragged.length > 1) recordThreadDrop(owner, liveState.conversationId, refs);
      const message = dragged.length === 1
        ? (locale === "en-US" ? `Referenced chat: ${refs[0].title}` : `已引用聊天：${refs[0].title}`)
        : (locale === "en-US" ? `Referenced ${added} chat${added > 1 ? "s" : ""}` : `已引用 ${added} 个对话`);
      pushToast(message, "info", 1800);
      return;
    }
    if (kind === "reference") {
      const entries = parseDraggedWorkspaceFilePayload(e.dataTransfer);
      if (!entries.length) return;
      for (const entry of entries) {
        addSelectedMention({
          path: entry.path,
          name: entry.name || entry.path,
          kind: entry.kind ?? "file",
        });
      }
      pushToast(
        locale === "en-US"
          ? `Added ${entries.length} reference${entries.length > 1 ? "s" : ""}`
          : `已添加 ${entries.length} 项文件引用`,
        "info",
        1800,
      );
      return;
    }
    const files = e.dataTransfer.files;
    if (!files.length) return;
    uploadComposerFiles(Array.from(files));
  };

  const handleComposerFiles = (files: File[]) => {
    uploadComposerFiles(files);
  };

  const handleComposerTipPrefill = useCallback((text: string) => {
    if (!text) return;
    const current = useAppStore.getState().draft;
    const needsSeparator = current.length > 0 && !/\s$/.test(current);
    const next = `${current}${needsSeparator ? " " : ""}${text}`;
    setDraft(next);
    const cursor = next.length;
    inputSelectionRef.current = { start: cursor, end: cursor };
    setSelectionRequest({ start: cursor, end: cursor });
    queueMicrotask(() => {
      const input = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-input]"))
        .find((node) => !node.closest("[hidden], [inert], [aria-hidden='true']"));
      input?.focus({ preventScroll: true });
    });
  }, [setDraft]);

  const showComposerTip = !minimal && !hasPendingApproval && !planImplementation && !effectiveToolSuggestion && !audioRecordingState.active;
  const hasStatusBanner = Boolean(
    subagents.length > 0
    || showWorktreeSuggestionBanner
    || effectiveRemoteReconnect
    || effectiveWindowsSandbox
    || showLegacyWslBanner
    || effectiveBrowserAccessPrompt
    || effectiveToolSuggestion
    || audioRecordingState.active
    || slowStartNotice,
  );
  // Codex 647747.79f6dafb28.js Eu6K: the beacon only shows on a desktop
  // thread surface in full-access mode with no transcript, queued messages,
  // goal, subagents, status panel, or other composer rail/banner content.
  const showFullAccessWarning = !minimal
    && permissionMode === "bypass"
    && emptyConversation
    && !hasPendingApproval
    && !planImplementation
    && !persistentTurn
    && !activeGoal
    && !goalMode
    && !hasStatusBanner
    && !fullAccessWarningSuppressed;
  const dismissFullAccessWarning = (scope: "session" | "thirty-days") => {
    if (scope === "session") dismissFullAccessWarningForSession();
    else dismissFullAccessWarningForThirtyDays();
    setFullAccessWarningSuppressed(true);
  };

  return (
    <>
      {persistentTurn ? (
        <PersistentTurnProgress turn={persistentTurn}>
          {!hasPendingApproval && <TurnPlanProgress wide={wideMode} />}
        </PersistentTurnProgress>
      ) : !minimal && <TurnPlanProgress wide={wideMode} />}
      {showComposerTip && <ComposerTip wideMode={wideMode} onPrefill={handleComposerTipPrefill} />}
      {!minimal && Boolean(
        subagents.length > 0
        || showWorktreeSuggestionBanner
        || effectiveRemoteReconnect
        || effectiveWindowsSandbox
        || showLegacyWslBanner
        || effectiveBrowserAccessPrompt
        || effectiveToolSuggestion
        || audioRecordingState.active
        || slowStartNotice
        || showFullAccessWarning,
      ) && (
        <Suspense fallback={null}>
          <ComposerStatusBanners
            fullAccessWarning={showFullAccessWarning}
            onDismissFullAccessForSession={() => dismissFullAccessWarning("session")}
            onDismissFullAccessForThirtyDays={() => dismissFullAccessWarning("thirty-days")}
            wideMode={wideMode}
            conversationId={conversationId}
            workingDirectory={workingDirectory}
            subagents={subagents}
            subagentsExpanded={subagentsExpanded}
            onToggleSubagentsExpanded={() => setSubagentsExpanded((prev) => !prev)}
            showWorktreeSuggestion={showWorktreeSuggestionBanner}
            worktreeBranch={workspaceGit?.branch}
            onOpenWorktreeGuide={() => setWorktreeGuideOpen(true)}
            onDismissWorktreeSuggestion={() => {
              setWorktreeTipDismissed(true);
              try { localStorage.setItem(WORKTREE_TIP_DISMISSED_KEY, "1"); } catch { /* ignore */ }
            }}
            remoteReconnectNotice={effectiveRemoteReconnect}
            remoteCountdown={remoteCountdown}
            onOpenRemoteErrorModal={() => setRemoteErrorModalOpen(true)}
            onReconnectRemote={triggerRemoteReconnect}
            windowsSandboxNotice={effectiveWindowsSandbox}
            onRetryWindowsSandbox={retryWindowsSandboxSetup}
            onDismissWindowsSandbox={() => {
              setSandboxDismissed(true);
              setSandboxSetupError(null);
            }}
            legacyWslState={legacyWslBannerState}
            onDismissWslBanner={() => setDismissedWslPath(workingDirectory)}
            browserAccessPrompt={effectiveBrowserAccessPrompt}
            onResolveBrowserAccess={(decision) => void resolveBrowserWebsiteAccess(decision)}
            toolSuggestion={effectiveToolSuggestion}
            toolSuggestionReady={toolSuggestionReady}
            onDismissToolSuggestion={() => {
              if (effectiveToolSuggestion) {
                setDismissedToolSuggestionIds((prev) => new Set([...prev, effectiveToolSuggestion.id]));
              }
            }}
            audioRecordingState={audioRecordingState}
            onStopAudioRecording={stopAudioRecording}
            slowStartNotice={slowStartNotice}
          />
        </Suspense>
      )}
      {!minimal && activeSlashCard && (
        <div style={{ width: wideMode ? "var(--chat-wide-axis-width)" : "var(--chat-composer-axis-width)", margin: "0 auto" }}>
          <Suspense fallback={null}>
            <ComposerSlashInlineCard
              key={`${activeSlashCard}:${conversationId || activeDraftId || "draft"}`}
              kind={activeSlashCard}
              onClose={() => setActiveSlashCard(null)}
            />
          </Suspense>
        </div>
      )}
      <QueuedMessageList wide={wideMode} minimal={minimal} />
      <GoalBar hidden={hasPendingApproval || Boolean(planImplementation)} />
      <div
        ref={containerRef}
        onMouseDown={focusComposerSurface}
        onDragOver={(e) => {
          if (hasPendingApproval || pendingConversationSwitchId) return;
          const kind = detectComposerDragKind(e.dataTransfer);
          if (!kind) return;
          if (kind === "thread" && !threadDropOwners.current.has(e.dataTransfer)) {
            threadDropOwners.current.set(e.dataTransfer, threadRefOwnerKey);
          }
          e.preventDefault();
          setDragOverKind(kind);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOverKind(null);
        }}
        onDropCapture={() => setDragOverKind(null)}
        onDrop={handleDrop}
        className="composer-container relative mx-auto flex flex-col transition-[background_140ms_ease,border-color_300ms_ease,box-shadow_140ms_ease]"
        data-approval-replacement={hasPendingApproval || planImplementation ? "true" : "false"}
        data-command-mode={commandModeActive ? "true" : "false"}
        data-goal-mode={goalMode ? "true" : "false"}
        data-drag-over={dragOver ? "true" : "false"}
        data-drag-kind={dragOverKind ?? undefined}
        data-empty={!draft.length && !hasComposerAttachments && !selectedSkills.length && !selectedMentions.length && !quotedMessage && !selectionQuotes.length && !activeGoal && !activeSlashCommand && !commentState.comments.length
          && !hasPendingPrompt && !goalMode ? "true" : "false"}
        data-layout-mode={codeLayout ? "code" : "cowork"}
        data-composer-placement={!minimal && !conversationId && !pendingConversationSwitchId && emptyConversation ? "home" : undefined}
        style={{
          position: "relative",
          left: undefined,
          bottom: undefined,
          transform: undefined,
          zIndex: minimal ? undefined : "var(--z-composer)",
          display: "flex",
          flexDirection: "column",
          width: minimal ? "100%" : wideMode ? "var(--chat-wide-axis-width)" : "var(--chat-composer-axis-width)",
          marginBottom: codeLayout ? "14px" : 0,
        }}
      >
      {!pendingConversationSwitchId && hasPendingPrompt && <Suspense fallback={null}><InlineAgentPrompt /></Suspense>}
      {!hasPendingPrompt && planImplementation && <PlanImplementationPrompt key={`${conversationId}:${planImplementation.messageId}`} owner={conversationId!} plan={planImplementation} />}
      {!minimal && emptyConversation && !isStreaming && !hasPendingApproval && !planImplementation && <ProjectScopePicker />}
      <div
        className="composer-surface-card"
        hidden={hasPendingApproval || Boolean(planImplementation)}
        style={{
          padding: codeLayout ? "8px var(--composer-card-inset, 10px)" : "12px 12px 8px",
        }}
      >
      {dragOverKind && (
        <div className="composer-drop-overlay" role="status" data-drop-kind={dragOverKind} aria-live="polite">
          <span>
            {dragOverKind === "thread"
              ? (locale === "en-US" ? "Drop to reference chat" : "松开以引用聊天")
              : dragOverKind === "reference"
                ? (locale === "en-US" ? "Drop to add reference" : "松开以添加引用")
                : (locale === "en-US" ? "Drop to attach" : "松开以附加文件")}
          </span>
        </div>
      )}
      <div className="composer-input-region" hidden={hasPendingApproval || Boolean(planImplementation)}>
      <ContextChipRegion />
      <AttachmentStrip />
      <ThreadReferenceStrip ownerKey={threadRefOwnerKey} isEphemeral={temporaryChat} />
      {threadPickerOpen && (
        <ThreadReferencePicker
          open={threadPickerOpen}
          ownerKey={threadRefOwnerKey}
          currentConversationId={conversationId}
          onClose={() => setThreadPickerOpen(false)}
        />
      )}
      <DiffCommentAttachments key={commentScope} comments={commentState.comments}
        onRemove={comment => removeDiffComment(commentScope, diffCommentKey(comment))}
        onRemoveAll={() => clearSubmittedDiffComments(commentScope, commentState.comments)} />
      {quotedMessage && <MessageQuote message={quotedMessage} onRemove={clearQuotedMessage} />}
      <SelectionQuoteStrip ownerKey={selectionQuoteOwner} />
      <ComposerTextarea
        rich
        richDocument={richDraft}
        documentKey={editorKey}
        references={inlineReferences}
        referenceInsertion={referenceInsertion?.owner === editorKey ? referenceInsertion.request : undefined}
        workspaceRoot={workingDirectory}
        value={draft}
        onChange={handleChange}
        onSelectionChange={refreshInputMenus}
        inputHandleRef={inputHandleRef}
        onContextSuggestionChange={handleContextSuggestionChange}
        selectionRequest={selectionRequest}
        onSubmit={submit}
        onSubmitInBackground={submitInBackground}
        onAlternateSubmit={submitAlternateFollowUp}
        isResponseInProgress={isStreaming}
        menuOpen={Boolean(contextSuggestion) || Boolean(reviewOwner && !reviewOwner.dismissed) || slashPanelOpen || mentionPanelOpen || skillPanelOpen || historyOpen}
        menuEmpty={menuEmpty}
        onHistorySearch={openPromptHistory}
        onDropFiles={handleComposerFiles}
        onPasteText={handlePasteThreadDeepLinks}
        minimal={minimal}
        commandMode={commandModeActive}
        commandLabel={selectedSlashCommand ? selectedSlashCommand.slice(1) : null}
        onRecallHistory={recallHistory}
        onEscape={escapeInterrupt}
        onClearCommand={() => setSelectedSlashCommand(null)}
        skillTokens={selectedSkills.map((skill) => {
          const metadata = skillCatalog.find((item) => skill.path ? item.path === skill.path : item.name === skill.name);
          return { name: skill.name, displayName: metadata?.display_name, description: skill.description, icon: metadata?.icon };
        })}
        onRemoveSkill={removeSelectedSkill}
        onRemoveLastSkill={() => {
          const last = useAppStore.getState().selectedSkills.at(-1);
          if (last) removeSelectedSkill(last.name);
        }}
        placeholder={persistentTurn?.isSleeping
          ? formatMessage({ id: "composer.placeholder.persistentSleeping" }, { productName: "MiniCode" })
          : selectedSlashCommand ? tr("补充指令…") : conversationId !== null ? tr("和 MiniCode 一起工作") : tr("随心输入")}
        ghostPrediction={ghostPrediction}
        onAcceptGhostPrediction={() => {
          if (!ghostPrediction) return;
          const next = draft ? `${draft}${ghostPrediction.startsWith(draft) ? ghostPrediction.slice(draft.length) : ` ${ghostPrediction}`}` : ghostPrediction;
          setDraft(next);
          setGhostPrediction("");
          setGhostDismissedForDraft("");
          queueMicrotask(() => inputHandleRef.current?.focus({ preventScroll: true }));
        }}
        onDismissGhostPrediction={() => {
          setGhostDismissedForDraft(draft);
          setGhostPrediction("");
        }}
      />
      {!hasPendingApproval && !guardianApprovalOwner && !(reviewOwner && !reviewOwner.dismissed) && (slashPanelOpen || mentionPanelOpen || skillPanelOpen) && (
        <LazyMenuOverlay
          open
          kind={slashPanelOpen ? "slash" : skillPanelOpen ? "skill" : "mention"}
          filter={menuFilter}
          onSelect={handleMenuSelect}
          onCompleteQuery={(query, token) => contextInput()?.completeSuggestionQuery(query, token)}
          placement={minimal ? "below" : "above"}
          ownerKey={contextSuggestionOwner}
          source={contextSuggestion?.source}
          composing={contextSuggestion?.composing}
          onEmptyChange={setMenuEmpty}
        />
      )}
      {reviewOwner && !reviewOwner.dismissed && !pendingConversationSwitchId && <Suspense fallback={null}><CodeReviewMenu owner={reviewOwner} pending={submitting || reviewPermissionPending || !isConnected || !currentModel}
        onClose={dismissCodeReview} onSelect={startCodeReview} /></Suspense>}
      {guardianApprovalOwner && !pendingConversationSwitchId && (
        <Suspense fallback={null}>
          <GuardianApprovalMenu
            conversationId={guardianApprovalOwner.conversationId}
            onClose={() => setGuardianApprovalOwner(undefined)}
            onApproved={finishGuardianApproval}
          />
        </Suspense>
      )}
      <FooterRow
        sendState={sendState}
        submitting={submitting}
        isStopping={isStopping}
        onSend={sendState === "stop" ? stopRun : submit}
        onStop={stopRun}
        compact={codeLayout}
        minimal={minimal}
        contextSuggestions={{ state: contextSuggestion?.activation === "synthetic" ? contextSuggestion : null,
          surfaceRef: contextMenuRef,
          ownerKey: contextSuggestionOwner, toggle: toggleContextSuggestions, close: closeContextSuggestions,
          clear: () => contextInput()?.clearContextSuggestion?.(), select: handleMenuSelect,
          setSource: source => contextInput()?.setContextSuggestionSource?.(source) }}
      />
      {historyOpen && !hasPendingApproval && (
        <LazyPromptHistoryOverlay
          open
          items={historyItems}
          placement={minimal ? "below" : "above"}
          onClose={() => closePromptHistory(true)}
          onSelect={(prompt) => {
            closePromptHistory(false);
            const matchedEntry = historyEntries.find((entry) => entry.text === prompt);
            const selection = { start: prompt.length, end: prompt.length };
            handleChange(prompt, selection, matchedEntry?.document);
            setSelectionRequest(selection);
          }}
          onClear={() => {
            clearPromptHistory(historyScope);
            setHistoryEntries([]);
          }}
        />
      )}
      </div>
      </div>
      </div>
      {!minimal && (
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          multiple
          data-composer-photo-input="true"
          className="absolute w-px h-px p-0 -m-px overflow-hidden whitespace-nowrap border-0"
          style={{ clip: "rect(0 0 0 0)" }}
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = "";
            if (files.length > 0) uploadComposerFiles(files);
          }}
        />
      )}
      {sketch && (
        <Suspense fallback={null}>
          <ComposerSketchModal
            key={sketch.id}
            isAvailable={() => sketchOwnerRef.current === sketch.owner && audioOwnerIsCurrent(sketch.owner, true)}
            onClose={() => { if (sketchOwnerRef.current === sketch.owner) closeSketch(); }}
            onAttach={(file) => {
              if (sketchOwnerRef.current === sketch.owner && audioOwnerIsCurrent(sketch.owner, true)) {
                uploadComposerFiles([file], undefined, sketch.owner);
              }
            }}
          />
        </Suspense>
      )}
      {worktreeGuideOpen && (
        <Suspense fallback={null}>
          <ManagedWorktreeGuideModal
            onClose={() => setWorktreeGuideOpen(false)}
            onCreateWorktree={() => window.dispatchEvent(new CustomEvent("composer:switch-execution-target", { detail: { target: "worktree" } }))}
          />
        </Suspense>
      )}
      {remoteErrorModalOpen && effectiveRemoteReconnect?.errorDetail && (
        <Suspense fallback={null}>
          <RemoteHostErrorModal
            hostLabel={activeRemoteHost?.displayName || "SSH"}
            detail={effectiveRemoteReconnect.errorDetail}
            onClose={() => setRemoteErrorModalOpen(false)}
            onReconnect={triggerRemoteReconnect}
          />
        </Suspense>
      )}
    </>
  );
};

const formatQuotedMessageForBackend = (quote: ComposerQuote): string => {
  const speaker = quote.role === "user" ? "User" : quote.role === "assistant" ? "Assistant" : "System";
  return [`Quoted ${speaker} message:`, quote.content.trim()].filter(Boolean).join("\n");
};

const buildSkillInvocationLine = (skills: Array<{ name: string }>): string =>
  skills.map((skill) => `$${skill.name}`).join(" ");
