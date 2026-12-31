import { useI18n } from "../i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, AtSign, LoaderCircle, Plus, Search, ShieldAlert, Square, X } from "../lib/icons";
import { useAppStore } from "../stores";
import { programmaticScrollBehavior } from "../stores/shared-helpers";
import {
  ScrollToBottomButton,
  isPastScrollBottomThreshold,
  useComposerOverlayHeight,
} from "../chat/ScrollToBottomButton";
import type { CommandResultEvent } from "../protocol/events";
import { attachmentRefFromPayload, sendChatMessage } from "../chat/send-chat-message";
import type { LocalUserMessageFormat } from "../chat/local-user-message-formats";
import { captureSteerTurnId } from "../lib/steer-command";
import type { CodeSelectionContext, ComposerQuote, EffortLevel, FollowUpBehavior, MessageContextRef, PermissionMode, SideChatThread } from "../stores/types";
import { formatDiffCommentsPrompt } from "../lib/diff-comments";
import { contextReferenceLabel, openContextReference } from "../chat/context-reference-actions";
import { AttachmentStrip } from "../composer/AttachmentStrip";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import type { ComposerContextSuggestion, ComposerInputHandle, RichComposerInputHandle } from "../composer/RichComposerEditor";
import { hasRichComposerContent, inlineComposerReferences, type RichComposerDocument } from "../composer/rich-composer-document";
import { appendComposerTokenAnchor, composerTokenAtSelection, type ComposerSelection } from "../composer/input-selection";
import { composerSkillReference, type ComposerReferenceInsertion, type InlineComposerReference } from "../composer/composer-references";
import { MenuOverlay } from "../composer/MenuOverlay";
import { QueuedMessageList } from "../composer/QueuedMessageList";
import { cancelQueuedMessageEdit } from "../composer/queued-message-edit";
import { uploadComposerFiles } from "../composer/uploads";
import { buildContextNativeAttachments, buildContextPayload } from "../composer/context-payload";
import { getWebSocket } from "../hooks/useWebSocket";
import { loadCompleteConversationMessages } from "../chat/conversation-history";
import { pushToast } from "../overlays/ToastContainer";
import { formatModelLabel } from "../lib/model-label";
import { effortOption } from "../composer/model-effort-options";
import {
  buildRuntimeSlashArgMenuItems,
  getRuntimeSlashCommandLine,
  isRuntimeSlashSkillPicker,
  resolveRuntimeSlashMenuSelection,
} from "../lib/runtime-commands";
import { ModelPickerMenu, type ModelPickerView } from "../composer/ModelPickerMenu";
import { ComposerPermissionPicker, FullAccessDetails } from "../composer/ComposerPermissionPicker";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { openSettings } from "../lib/settings-navigation";
import { ChatTurn } from "../chat/components/ChatTurn";
import { ChatSearch, type ChatSearchHandle } from "../chat/ChatSearch";
import { TranscriptSearchContext } from "../chat/TranscriptSearchContext";
import { OrdinaryVisualizationSurface } from "../chat/visualizations/OrdinaryVisualizationSurface";
import { projectMessagesToTurns } from "../chat/chat-surface-state";
import { applyAuthoritativeTurnDiff } from "../lib/turn-diff";
import { InlineAgentPrompt } from "../chat/InlineAgentPrompt";
import { isComputerUseApproval } from "../chat/ComputerUseApprovalCard";
import { toBackendPermissionMode } from "../protocol/permissions";
import {
  commandResultSucceeded,
  sendClientCommand,
  sendClientCommandAwaitResult,
} from "../protocol/ws-outbox";
import { archiveScope } from "../lib/archive-confirmation";
import { normalizedConversationRevision } from "../chat/active-conversation";
import { buildInterruptCommand } from "../lib/interrupt-command";
import { hasLocalPendingPromptForConversation } from "../lib/pending-prompts";
import { workspaceFilePathsEqual, workspaceRootsEqual } from "../lib/workspace-path";
import { useReplyViewport } from "../chat/useReplyViewport";
import {
  clearSideChatCreatePromise,
  clearSideChatExpired,
  clearSideChatQuotedMessage,
  consumeSideChatAutoSubmit,
  consumeSideChatComposerFocus,
  discardSideChatThread,
  getSideChatQuotedMessage,
  hasPendingSideChatAutoSubmit,
  findOwnedSideChatId,
  hideSideChatTab,
  isAnySideChatClosing,
  isSideChatClosing,
  isSideChatCreatedOnServer,
  markSideChatCreatedOnServer,
  markSideChatExpired,
  markSideChatRead,
  markSideChatUnread,
  newSideChatId,
  openNewSideChat,
  registerSideChatCreatePromise,
  sideChatMatchesOwner,
  useSideChatMetaStore,
} from "../chat/open-side-chat";
import { hydrateMessages } from "../chat/transcript-hydration";
import { SideChatEmptyState } from "./SideChatEmptyState";
import "./SideChatPanel.css";

type SideChatOwner = { id: string; workspaceRoot: string; permissionMode: PermissionMode; parentConversationId?: string };

export const SideChatPanel = ({ active = true }: { active?: boolean }) => {
  const workspaceRoot = useAppStore((state) => state.workingDirectory);
  const permissionMode = useAppStore((state) => state.permissionMode);
  const parentConversationId = useAppStore((state) => state.conversationId);
  const activeSideChatId = useAppStore((state) => state.activeSideChatId);
  const draftsReady = useAppStore(state => state.composerDraftsReady);
  const [owners, setOwners] = useState<SideChatOwner[]>([]);
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (state.sideChats === previous.sideChats) return;
    setOwners((current) => {
      const next = current.filter(({ id }) => state.sideChats[id] && !state.sideChats[id].tabClosed && !state.sideChats[id].archived);
      return next.length === current.length ? current : next;
    });
  }), []);
  useLayoutEffect(() => {
    if (!draftsReady || !active) return;
    const state = useAppStore.getState();
    const openId = findOwnedSideChatId(state, workspaceRoot, parentConversationId);
    const saved = openId && !isSideChatClosing(openId) ? state.sideChats[openId] : undefined;
    if (!saved && isAnySideChatClosing()) return;
    const id = saved?.id ?? newSideChatId();
    if (!saved) state.ensureSideChat(id, { workspaceRoot, permissionMode, parentConversationId: parentConversationId ?? undefined });
    // The layout effect can replay before a pending owner registration commits.
    setOwners(current => current.some(owner => owner.id === id) ? current : [...current, {
      id, workspaceRoot: saved?.quickChatDock ? saved.workspaceRoot ?? "" : workspaceRoot,
      permissionMode: saved?.permissionMode ?? permissionMode,
      parentConversationId: saved ? saved.parentConversationId : parentConversationId ?? undefined,
    }]);
    if (activeSideChatId !== id) useAppStore.setState({ activeSideChatId: id });
  }, [active, owners, workspaceRoot, permissionMode, draftsReady, parentConversationId, activeSideChatId]);

  return <div style={{ display: "flex", flex: 1, minHeight: 0, minWidth: 0 }}>
    {owners.map((owner) => {
      const selected = owner.id === activeSideChatId;
      return <div key={owner.id} hidden={!selected} data-side-chat-workspace={owner.workspaceRoot}
        style={{ display: selected ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0 }}>
        <SideChatThreadPanel owner={owner} active={active && selected} />
      </div>;
    })}
  </div>;
};

function sameRichDraftContent(a?: RichComposerDocument, b?: RichComposerDocument): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.markdown === b.markdown
    && a.document === b.document
    && a.sourceRichDocument === b.sourceRichDocument
    && Boolean(a.plainTextMode) === Boolean(b.plainTextMode);
}

const isSideChatChipContextRef = (reference: MessageContextRef): boolean =>
  reference.kind === "browser_annotation"
  || reference.kind === "diff_comment"
  || (reference.kind === "file" && Boolean(reference.text || reference.range));

const formatSideChatQuotedMessage = (quote: ComposerQuote): string => {
  const speaker = quote.role === "user" ? "User" : quote.role === "assistant" ? "Assistant" : "System";
  return [`Quoted ${speaker} message:`, quote.content.trim()].filter(Boolean).join("\n");
};

const SideChatThreadPanel = ({ active, owner }: { active: boolean; owner: SideChatOwner }) => {
  const { t: tr, formatMessage } = useI18n();
  const ensureSideChat = useAppStore((s) => s.ensureSideChat);
  const setDraft = useAppStore((s) => s.setSideChatDraft);
  const [referenceInsertion, setReferenceInsertion] = useState<{ owner: string; request: ComposerReferenceInsertion }>();
  const isConnected = useAppStore((s) => s.isConnected);
  const workingDirectory = owner.workspaceRoot;
  const permissionMode = owner.permissionMode;
  const sendShortcut = useAppStore((s) => s.sendShortcut);
  const availableModels = useAppStore((s) => s.availableModels);
  const availableModelOptions = useAppStore((s) => s.availableModelOptions);
  const availableModelLabels = useAppStore((s) => s.availableModelLabels);
  const currentModel = useAppStore((s) => s.currentModel);
  const globalEffortLevel = useAppStore((s) => s.effortLevel);

  const id = owner.id;
  // Each mounted side-chat thread should observe only its own projection;
  // another agent's stream must not rerender every hidden side panel.
  const thread = useAppStore((s) => s.sideChats[id]);
  const inlineReferences = useMemo(() => (
    hasPendingSideChatAutoSubmit(id)
      ? []
      : (thread?.contextRefs ?? []).filter((reference): reference is InlineComposerReference => !isSideChatChipContextRef(reference))
  ), [id, thread?.contextRefs]);
  const waitingForInput = useAppStore((s) => hasLocalPendingPromptForConversation([
    s.pendingApproval, ...s.approvalQueue, s.pendingAskUser, ...s.askUserQueue,
    s.pendingDiffReview, ...s.diffReviewQueue,
  ], id));
  const hasPendingApproval = useAppStore((s) => hasLocalPendingPromptForConversation([
    s.pendingApproval, ...s.approvalQueue, s.pendingDiffReview, ...s.diffReviewQueue,
    ...[s.pendingAskUser, ...s.askUserQueue].filter((request) => request && isComputerUseApproval(request)),
  ], id));
  const submittedContextRef = useRef<CodeSelectionContext>();
  const hasPendingContext = Boolean(thread?.selectedContext && thread.selectedContext !== submittedContextRef.current);
  const [submitting, setSubmitting] = useState(false);
  const submittingOperationRef = useRef<object | null>(null);
  const [menuState, setMenuState] = useState<{ kind: "mention" | "slash"; filter: string } | null>(null);
  const sideEffort = useSideChatMetaStore(state => state.efforts[id]);
  const sideModelSelection = useSideChatMetaStore(state => state.modelSelections[id]);
  const [settingsBusy, setSettingsBusy] = useState<"model" | "effort" | "permission" | null>(null);
  const { preferences } = useDesktopPreferences();
  const runtimeCapabilities = useAppStore(state => state.runtimeCapabilities);
  const followUpBehavior = useAppStore(state => state.followUpBehavior);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelView, setModelView] = useState<ModelPickerView>("simple");
  const modelRef = useRef<HTMLDivElement>(null);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const permissionRef = useRef<HTMLDivElement>(null);
  const closeModelMenu = useCallback(() => {
    setModelOpen(false);
    queueMicrotask(() => modelRef.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true }));
  }, []);
  useEffect(() => {
    const closeOutside = (event: MouseEvent | FocusEvent) => {
      if (modelOpen && !modelRef.current?.contains(event.target as Node)) setModelOpen(false);
      if (permissionOpen && !permissionRef.current?.contains(event.target as Node)) setPermissionOpen(false);
    };
    const closeOnBlur = () => { setModelOpen(false); setPermissionOpen(false); };
    document.addEventListener("mousedown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    window.addEventListener("blur", closeOnBlur);
    return () => {
      document.removeEventListener("mousedown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      window.removeEventListener("blur", closeOnBlur);
    };
  }, [modelOpen, permissionOpen]);
  useEffect(() => { if (!active) { setModelOpen(false); setPermissionOpen(false); } }, [active]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const inputHandleRef = useRef<ComposerInputHandle | null>(null);
  const contextSuggestionRef = useRef<ComposerContextSuggestion | null>(null);
  const inputSelectionRef = useRef<ComposerSelection>({ start: 0, end: 0 });
  const [selectionRequest, setSelectionRequest] = useState<ComposerSelection>();
  const draftGenerationRef = useRef(0);
  useEffect(() => useAppStore.subscribe((state, previous) => {
    const current = state.sideChats[id];
    const prev = previous.sideChats[id];
    if (current?.draft !== prev?.draft || !sameRichDraftContent(current?.richDraft, prev?.richDraft)) {
      draftGenerationRef.current += 1;
    }
  }), [id]);
  const isCapturedDraftCurrent = (
    current: SideChatThread | undefined,
    captured: { draft: string; richDraft?: RichComposerDocument; generation: number },
  ): boolean => Boolean(
    current
    && current.draft === captured.draft
    && sameRichDraftContent(current.richDraft, captured.richDraft)
    && draftGenerationRef.current === captured.generation,
  );
  const turnDiff = useAppStore((s) => s.turnDiffs[id]);
  const turns = useMemo(() => thread
    ? applyAuthoritativeTurnDiff(projectMessagesToTurns(thread.messages, thread.isStreaming, workingDirectory), turnDiff)
    : [], [thread?.messages, thread?.isStreaming, turnDiff, workingDirectory]);
  const createInFlightRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const listRef = useRef<HTMLDivElement>(null);
  const [serverReady, setServerReady] = useState(() => isSideChatCreatedOnServer(id));
  const [creationError, setCreationError] = useState("");
  const [creationAttempt, setCreationAttempt] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<ChatSearchHandle>(null);

  useEffect(() => {
    setSearchOpen(false);
  }, [id]);

  const cleanupUnmountedShell = (scope: string) => {
    if (mountedRef.current || createInFlightRef.current || isSideChatClosing(id) || scope !== archiveScope()) return;
    const saved = useAppStore.getState().sideChats[id];
    if (!saved || saved.tabClosed || saved.archived || saved.ephemeral === false) return;
    if (isSideChatCreatedOnServer(id) && saved.ephemeral !== true) return;
    void discardSideChatThread(id, { blankOnly: true });
  };

  useEffect(() => {
    mountedRef.current = true;
    const transcript = listRef.current;
    const scope = archiveScope();
    ensureSideChat(id, { workspaceRoot: workingDirectory, permissionMode, parentConversationId: owner.parentConversationId });
    return () => {
      mountedRef.current = false;
      // StrictMode replays effects with the same transcript still mounted.
      if (!transcript?.isConnected) cleanupUnmountedShell(scope);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (!isConnected || isSideChatCreatedOnServer(id) || createInFlightRef.current || isSideChatClosing(id)) return;
    const scope = archiveScope();
    setServerReady(false);
    setCreationError("");
    let create!: Promise<void>;
    create = (async () => {
      try {
        const stored = useAppStore.getState();
        const docked = stored.sideChats[id]?.quickChatDock;
        const attached = stored.conversations.find(row => row.id === id && (docked || row.attachedToThreadId));
        let data: Record<string, unknown>;
        let restored: ReturnType<typeof hydrateMessages>;
        if (attached || docked) {
          const sessionId = getWebSocket()?.sessionId;
          if (!sessionId || (!docked && attached?.attachedToThreadId !== owner.parentConversationId) || attached?.archived) {
            throw new Error(tr("服务器没有确认当前侧边对话的标识。"));
          }
          restored = await loadCompleteConversationMessages({ id, sessionId, messages: [] }, {
            afterMessageIndex: docked ? -1 : attached?.parentMessageIndex ?? -1,
          });
          if (archiveScope() !== scope) return;
          data = { revision: attached?.revision, ephemeral: false };
        } else {
          const result = await sendClientCommandAwaitResult({
            type: "conversation.create",
            conversation_id: id,
            title: tr("侧边对话"),
            conversation_type: "side_chat",
            ...(owner.parentConversationId ? { source_conversation_id: owner.parentConversationId } : {}),
            workspace_root: workingDirectory || undefined,
            permission_mode: toBackendPermissionMode(permissionMode),
            activate: false,
          }, "conversation.create");
          if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法创建侧边对话。"));
          if (result.data?.conversation_id !== id) throw new Error(tr("服务器没有确认当前侧边对话的标识。"));
          if (archiveScope() !== scope) return;
          data = result.data;
          if (typeof data.parent_conversation_id === "string" && data.parent_conversation_id !== owner.parentConversationId) {
            throw new Error(tr("服务器没有确认当前侧边对话的标识。"));
          }
          restored = Array.isArray(data.side_chat_transcript) ? hydrateMessages(data.side_chat_transcript) : [];
        }
        const revision = normalizedConversationRevision(data.revision);
        let applied = false;
        useAppStore.setState(state => {
          const saved = state.sideChats[id];
          if (!saved || (docked ? saved.quickChatDock !== docked
            : !sideChatMatchesOwner(saved, workingDirectory, owner.parentConversationId))) return state;
          applied = true;
          const currentRevision = normalizedConversationRevision(saved.revision);
          const older = currentRevision !== undefined && (revision === undefined || revision < currentRevision);
          const newer = revision !== undefined && (currentRevision === undefined || revision > currentRevision);
          // The receipt can fill cold history. Messages already projected by
          // the renderer may have changed or completed since it was captured.
          let messages = saved.messages;
          if (restored.length > 0 && !messages.length) {
            messages = restored;
          } else if (restored.length > 0 && !older) {
            const live = new Map(messages.map(message => [message.id, message]));
            if (restored.some(message => !live.has(message.id))) {
              const restoredIds = new Set(restored.map(message => message.id));
              messages = [...restored.map(message => live.get(message.id) ?? message),
                ...messages.filter(message => !restoredIds.has(message.id))];
            }
          }
          const ephemeral = !older && (newer || saved.ephemeral === undefined) && typeof data.ephemeral === "boolean"
            ? data.ephemeral : saved.ephemeral;
          const archived = !older && (newer || saved.archived === undefined) && typeof data.archived === "boolean"
            ? data.archived : saved.archived;
          const hasHistory = messages.length > 0 || saved.hasHistory;
          if (messages === saved.messages && !newer && ephemeral === saved.ephemeral
            && archived === saved.archived && hasHistory === saved.hasHistory) return state;
          return { sideChats: { ...state.sideChats, [id]: { ...saved, messages, hasHistory, ephemeral, archived,
            ...(newer ? { revision } : {}),
          } } };
        });
        if (!applied) return;
        if (useAppStore.getState().sideChats[id]?.archived) hideSideChatTab(id);
        markSideChatCreatedOnServer(id);
        if (mountedRef.current && !isSideChatClosing(id)) setServerReady(true);
      } catch (error) {
        if (mountedRef.current && archiveScope() === scope) setCreationError(error instanceof Error ? error.message : String(error));
      }
    })().finally(() => {
      clearSideChatCreatePromise(id, create);
      createInFlightRef.current = null;
      cleanupUnmountedShell(scope);
    });
    registerSideChatCreatePromise(id, create);
    createInFlightRef.current = create;
  }, [id, isConnected, workingDirectory, permissionMode, creationAttempt]);

  const tailRef = useRef<HTMLDivElement>(null);
  const tailContentRef = useRef<HTMLDivElement>(null);
  const isFollowingRef = useRef(true);
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  const [composerRegionEl, setComposerRegionEl] = useState<HTMLDivElement | null>(null);
  useComposerOverlayHeight(composerRegionEl, panelEl);
  const followLatest = useCallback(() => {
    if (active && isFollowingRef.current && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [active]);
  const replyViewportHeight = useReplyViewport(listRef, Boolean(thread));
  const lastTurnHasUserCell = Boolean(turns.at(-1)?.userCell);
  const shouldShowScrollButton = useCallback((list: HTMLDivElement) => isPastScrollBottomThreshold(
    list, lastTurnHasUserCell ? replyViewportHeight : 0, tailRef.current, tailContentRef.current,
  ), [lastTurnHasUserCell, replyViewportHeight]);
  const shouldShowScrollButtonRef = useRef(shouldShowScrollButton);
  shouldShowScrollButtonRef.current = shouldShowScrollButton;
  useLayoutEffect(followLatest, [active, thread?.messages, thread?.isStreaming, replyViewportHeight]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || isFollowingRef.current) return;
    setShowScrollButton(shouldShowScrollButton(list));
  }, [shouldShowScrollButton, turns]);

  const prevActiveRef = useRef(false);
  const prevSelectedContextTextRef = useRef(thread?.selectedContext?.text);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    const nextContextText = thread?.selectedContext?.text;
    const contextAdded = Boolean(nextContextText && nextContextText !== prevSelectedContextTextRef.current);
    prevSelectedContextTextRef.current = nextContextText;
    const explicitFocus = active ? consumeSideChatComposerFocus(id) : false;
    if (!active) return;
    if (explicitFocus || contextAdded) {
      window.dispatchEvent(new Event(`composer:focus:${id}`));
      return;
    }
    if (wasActive) return;
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (activeElement?.closest('[role="tablist"], [role="tab"], [role="menu"], [role="menuitem"]')) {
      return;
    }
    window.dispatchEvent(new Event(`composer:focus:${id}`));
  }, [active, id, thread?.selectedContext?.text]);

  useEffect(() => {
    const onInsertText = (event: Event) => {
      const detail = (event as CustomEvent<{
        text?: string;
        ownerKey?: string;
        attachmentId?: string;
        rejected?: boolean;
      }>).detail;
      const inserted = typeof detail?.text === "string" ? detail.text : "";
      if (!inserted) return;
      const current = useAppStore.getState().sideChats[id];
      if (isSideChatClosing(id) || !current) {
        if (detail) detail.rejected = true;
        return;
      }
      if (detail?.ownerKey && detail.ownerKey !== `side:${id}`) {
        detail.rejected = true;
        return;
      }
      if (detail?.attachmentId && !(current.attachments ?? []).some((item) => item.id === detail.attachmentId)) {
        detail.rejected = true;
        return;
      }
      event.preventDefault();
      const handle = inputHandleRef.current as RichComposerInputHandle | null;
      if (handle?.insertRestoredPastedTextAtSelection?.(inserted)) {
        inputSelectionRef.current = { start: handle.selectionStart, end: handle.selectionEnd };
        return;
      }
      const selection = inputSelectionRef.current;
      const start = Math.max(0, Math.min(selection.start, current.draft.length));
      const end = Math.max(start, Math.min(selection.end, current.draft.length));
      const nextValue = `${current.draft.slice(0, start)}${inserted}${current.draft.slice(end)}`;
      const nextCursor = start + inserted.length;
      setDraft(id, nextValue);
      inputSelectionRef.current = { start: nextCursor, end: nextCursor };
      setSelectionRequest({ start: nextCursor, end: nextCursor });
      queueMicrotask(() => inputHandleRef.current?.focus({ preventScroll: true }));
    };
    const eventName = `composer:insert-text:${id}`;
    window.addEventListener(eventName, onInsertText);
    return () => window.removeEventListener(eventName, onInsertText);
  }, [id, setDraft]);

  const selectionRef: MessageContextRef | undefined = hasPendingContext && thread?.selectedContext?.source ? {
    kind: "file", name: thread.selectedContext.source.split(/[/\\]/).pop()!, path: thread.selectedContext.source,
    range: thread.selectedContext.range, text: thread.selectedContext.text, workspaceRoot: thread.selectedContext.workspaceRoot,
  } : undefined;

  const submit = () => submitWithBehavior(useAppStore.getState().followUpBehavior);
  const submitAlternateFollowUp = () => submitWithBehavior(useAppStore.getState().followUpBehavior === "queue" ? "steer" : "queue");
  const submitWithBehavior = async (busyBehavior: FollowUpBehavior) => {
    if (isSideChatClosing(id)) return;
    const expectedTurnId = busyBehavior === "steer" ? captureSteerTurnId(useAppStore.getState(), id) : undefined;
    const liveThread = useAppStore.getState().sideChats[id] ?? thread;
    const content = hasRichComposerContent(liveThread?.richDraft, liveThread?.draft) ? liveThread!.draft.trim() : "";
    if (!liveThread || submitting || waitingForInput || !isConnected || !serverReady) return;
    const attachments = liveThread.attachments ?? [];
    const pendingQuote = getSideChatQuotedMessage(id);
    if (!content && !attachments.length && !liveThread.contextRefs?.length && !hasPendingContext && !pendingQuote) return;
    if (attachments.some((attachment) => attachment.status !== "ready")) {
      pushToast(tr("请等待附件上传完成，或重试 / 移除失败的附件。"), "warning");
      return;
    }
    const selectedPrefix = hasPendingContext && !selectionRef && liveThread.selectedContext?.text
      ? `Selected context${liveThread.selectedContext.source ? ` (${liveThread.selectedContext.source})` : ""}:\n\n${liveThread.selectedContext.text}\n\n`
      : "";
    const quotePrefix = pendingQuote ? formatSideChatQuotedMessage(pendingQuote) : "";
    const contextRefs = [...(liveThread.contextRefs ?? []), ...(selectionRef ? [selectionRef] : [])];
    const diffComments = contextRefs
      .filter((ref): ref is Extract<MessageContextRef, { kind: "diff_comment" }> => ref.kind === "diff_comment")
      .map((ref) => ref.comment);
    const capturedInput = {
      draft: liveThread.draft,
      richDraft: liveThread.richDraft,
      selectedContext: liveThread.selectedContext,
      generation: draftGenerationRef.current,
    };
    const submittedFormat: LocalUserMessageFormat = (liveThread.richDraft
      ? Boolean(liveThread.richDraft.plainTextMode)
      : useAppStore.getState().composerPlainTextMode) ? "plain" : "markdown";
    const operation = {};
    submittingOperationRef.current = operation;
    const finishSubmission = () => {
      if (submittingOperationRef.current !== operation) return;
      submittingOperationRef.current = null;
      if (mountedRef.current) setSubmitting(false);
    };
    // The input owner outlives the UI's command-result wait and this panel.
    // A late definitive admission consumes only the captured authoring state.
    const consumeNativeInput = (event: CommandResultEvent) => {
      if (event.data?.native_completion !== "completed") return;
      useAppStore.setState(state => {
        const current = state.sideChats[id];
        return isCapturedDraftCurrent(current, capturedInput) ? { sideChats: { ...state.sideChats,
          [id]: { ...current!, draft: "", richDraft: undefined },
        } } : state;
      });
      finishSubmission();
    };
    const consumeModelInput = () => {
      for (const attachment of attachments) if (attachment.dataUrl?.startsWith("blob:")) URL.revokeObjectURL?.(attachment.dataUrl);
      submittedContextRef.current = capturedInput.selectedContext;
      if (pendingQuote) clearSideChatQuotedMessage(id, pendingQuote);
      isFollowingRef.current = true;
      if (mountedRef.current) setShowScrollButton(false);
      useAppStore.setState((state) => {
        const current = state.sideChats[id];
        if (!current) return state;
        return { sideChats: { ...state.sideChats, [id]: { ...current,
          ...(isCapturedDraftCurrent(current, capturedInput) ? { draft: "", richDraft: undefined } : {}),
          selectedContext: current.selectedContext === capturedInput.selectedContext ? undefined : current.selectedContext,
          contextRefs: current.contextRefs?.filter((ref) => !contextRefs.includes(ref)),
          attachments: current.attachments?.filter((attachment) => !attachments.includes(attachment)),
        } } };
      });
      finishSubmission();
    };
    const activeQueuedEdit = useAppStore.getState().conversationWorkbenchStates[id]?.queuedEdit;
    const isEditingQueued = Boolean(activeQueuedEdit && !activeQueuedEdit.completed);
    setSubmitting(true);
    try {
      const sessionId = getWebSocket()?.sessionId;
      const activeMainConversationId = useAppStore.getState().conversationId;
      const nativeContext = await buildContextNativeAttachments(
        contextRefs,
        sessionId,
        id,
        workingDirectory,
        {
          workspaceOwner: sessionId && activeMainConversationId
            ? { session_id: sessionId, conversation_id: activeMainConversationId }
            : undefined,
        },
      );
      const prefix = await buildContextPayload(contextRefs);
      if (!mountedRef.current) return;
      const rawBackendContent = [selectedPrefix, quotePrefix, prefix, nativeContext.notes, content].filter(Boolean).join("\n\n");
      const backendContent = formatDiffCommentsPrompt(rawBackendContent, diffComments);
      await sendChatMessage({
        ...(isEditingQueued ? { queuedEdit: activeQueuedEdit } : {}),
        displayContent: content,
        backendContent,
        conversationId: id,
        primaryFile: liveThread.selectedContext?.source,
        attachments: [...attachments.map((attachment) => attachment.attachment!), ...nativeContext.attachments],
        attachmentRefs: [...attachments.map((attachment) => ({ ...attachmentRefFromPayload(attachment.attachment!)!, dataUrl: attachment.dataUrl })), ...nativeContext.attachmentRefs],
        contextRefs,
        ...(pendingQuote ? { quotedMessage: pendingQuote } : {}),
        allowWhileStreaming: liveThread.isStreaming,
        busyBehavior,
        expectedTurnId,
        userMessageFormat: submittedFormat,
        awaitAdmission: true,
        onAdmission: consumeNativeInput,
        onModelAccepted: consumeModelInput,
      });
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("侧边消息发送失败，请重试。"), "error");
    } finally { finishSubmission(); }
  };

  const stop = () => {
    sendClientCommand(buildInterruptCommand(useAppStore.getState(), id));
  };

  useEffect(() => {
    if (!thread || !active || !isConnected || !serverReady || submitting || waitingForInput) return;
    const autoSubmit = consumeSideChatAutoSubmit(id);
    if (!autoSubmit) return;
    const latestDraft = useAppStore.getState().sideChats[id]?.draft?.trim() ?? "";
    if (latestDraft === autoSubmit.prompt) {
      void submit();
    }
  }, [active, id, isConnected, serverReady, submitting, waitingForInput, thread]);

  const sendDisabled = useMemo(
    () => !thread || submitting || waitingForInput || !isConnected || !serverReady
      || (!hasRichComposerContent(thread.richDraft, thread.draft)
        && !thread.attachments?.length
        && !thread.contextRefs?.length
        && !hasPendingContext
        && !getSideChatQuotedMessage(id)),
    [isConnected, serverReady, thread, waitingForInput, submitting, hasPendingContext, id],
  );

  const updateContext = (refs: MessageContextRef[]) => useAppStore.setState((state) => ({ sideChats: {
    ...state.sideChats, [id]: { ...state.sideChats[id], contextRefs: refs },
  } }));
  const attachFiles = (files: File[]) => {
    if (!serverReady) { pushToast(tr("侧边对话正在准备，完成后即可添加附件。"), "info"); return; }
    uploadComposerFiles(files, id);
  };
  const submitSlashCommandLine = async (commandLine: string) => {
    const trimmed = commandLine.trim();
    if (!trimmed || isSideChatClosing(id) || !isConnected || !serverReady || submitting || waitingForInput) {
      setDraft(id, trimmed);
      setSelectionRequest({ start: trimmed.length, end: trimmed.length });
      return;
    }
    const liveThread = useAppStore.getState().sideChats[id] ?? thread;
    const capturedInput = {
      draft: liveThread?.draft ?? "",
      richDraft: liveThread?.richDraft,
      generation: draftGenerationRef.current,
    };
    const operation = {};
    submittingOperationRef.current = operation;
    const finishSubmission = () => {
      if (submittingOperationRef.current !== operation) return;
      submittingOperationRef.current = null;
      if (mountedRef.current) setSubmitting(false);
    };
    let consumed = false;
    const consumeCapturedSlashInput = () => {
      if (consumed) return;
      consumed = true;
      useAppStore.setState((state) => {
        const current = state.sideChats[id];
        return isCapturedDraftCurrent(current, capturedInput)
          ? { sideChats: { ...state.sideChats, [id]: { ...current!, draft: "", richDraft: undefined } } }
          : state;
      });
      finishSubmission();
    };
    setSubmitting(true);
    try {
      await sendChatMessage({
        displayContent: trimmed,
        backendContent: trimmed,
        conversationId: id,
        allowWhileStreaming: Boolean(liveThread?.isStreaming),
        busyBehavior: useAppStore.getState().followUpBehavior,
        awaitAdmission: true,
        onModelAccepted: consumeCapturedSlashInput,
        onAdmission: (event) => {
          if (event.data?.native_completion !== "completed") return;
          consumeCapturedSlashInput();
        },
      });
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("侧边消息发送失败，请重试。"), "error");
    } finally {
      finishSubmission();
    }
  };
  const onMenuSelect = (value: string, reference?: InlineComposerReference) => {
    const activeKind = menuState?.kind;
    const suggestion = contextSuggestionRef.current;
    if (suggestion || !value) (inputHandleRef.current as RichComposerInputHandle | null)?.closeContextSuggestions?.(value ? undefined : menuState?.filter);
    setMenuState(null);
    if (!value) return;
    if (activeKind === "slash") {
      const storeState = useAppStore.getState();
      const selection = resolveRuntimeSlashMenuSelection(value, {
        availableSkills: storeState.availableSkills,
        workingDirectory,
        slashCommands: storeState.slashCommands,
      });
      if (selection.kind === "close") return;
      if (selection.kind === "skill_picker") {
        setDraft(id, "/skill ");
        setMenuState({ kind: "slash", filter: "/skill " });
        setSelectionRequest({ start: 7, end: 7 });
        sendClientCommand({ type: "skills.list" });
        return;
      }
      if (selection.kind === "skill") {
        const matched = storeState.availableSkills.find((item) => (
          selection.skill.path
            ? workspaceFilePathsEqual(item.path, selection.skill.path, workingDirectory)
            : item.name === selection.skill.name
        ));
        const draftLength = thread?.draft?.length ?? 0;
        setReferenceInsertion({
          owner: id,
          request: {
            reference: matched ? composerSkillReference(matched) : { ...selection.skill, kind: "skill" },
            selection: { start: 0, end: draftLength },
          },
        });
        return;
      }
      if (selection.kind === "tokenize") {
        const next = `${selection.command} `;
        setDraft(id, next);
        setSelectionRequest({ start: next.length, end: next.length });
        return;
      }
      if (selection.kind === "execute") {
        void submitSlashCommandLine(selection.commandLine);
      }
      return;
    }
    const token = composerTokenAtSelection(thread?.draft ?? "", inputSelectionRef.current, suggestion);
    const plugin = value.match(/^plugin:(.+)$/)?.[1];
    const typed = value.match(/^(file|folder):(.*)$/);
    const path = appendComposerTokenAnchor(typed?.[2] ?? value, token?.value ?? "");
    const configName = plugin ? decodeURIComponent(plugin) : "";
    const ref: InlineComposerReference = reference ?? (plugin ? { kind: "plugin", name: configName, configName, path: `plugin://${configName}` }
      : { kind: typed?.[1] === "folder" ? "folder" : "file", name: path.split(/[/\\]/).filter(Boolean).pop() || path, path, workspaceRoot: workingDirectory });
    setReferenceInsertion({ owner: id, request: { reference: ref, selection: token ? { start: token.start, end: token.end } : inputSelectionRef.current } });
  };
  const refreshComposerMenu = (value: string, selection: ComposerSelection) => {
    inputSelectionRef.current = selection;
    const document = useAppStore.getState().sideChats[id]?.richDraft;
    if (document && (document.selection?.start !== selection.start || document.selection?.end !== selection.end)) {
      useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], richDraft: { ...document, selection } } } }));
    }
    const token = composerTokenAtSelection(value, selection, contextSuggestionRef.current);
    if (token?.kind === "mention" && token.start !== inputHandleRef.current?.dismissedMentionStart) {
      setMenuState({ kind: "mention", filter: token.value });
      return;
    }
    const slashCommands = useAppStore.getState().slashCommands;
    const slashLine = getRuntimeSlashCommandLine(value);
    const slashMenuLine = slashLine && (
      !/\s/.test(slashLine)
      || isRuntimeSlashSkillPicker(slashLine, slashCommands)
      || buildRuntimeSlashArgMenuItems(slashLine, slashCommands) !== null
    ) ? slashLine : null;
    if (slashMenuLine) {
      setMenuState({ kind: "slash", filter: slashMenuLine });
      if (/^\/skills?(?:\s|$)/i.test(slashMenuLine)) {
        sendClientCommand({ type: "skills.list" });
      }
      return;
    }
    setMenuState(null);
  };

  const modelChoices = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const option of sideModelSelection ? sideModelSelection.available_model_options ?? [] : availableModelOptions) {
      if (option.model && !seen.has(option.model)) {
        seen.add(option.model);
        list.push(option.model);
      }
    }
    for (const model of sideModelSelection ? sideModelSelection.available_models ?? [] : availableModels) {
      if (model && !seen.has(model)) {
        seen.add(model);
        list.push(model);
      }
    }
    if (thread?.model && !seen.has(thread.model)) {
      seen.add(thread.model);
      list.push(thread.model);
    }
    return list;
  }, [availableModelOptions, availableModels, sideModelSelection, thread?.model]);

  const effectiveModel = thread?.model || currentModel || "";
  const effortChoices = useMemo<readonly EffortLevel[]>(() => {
    if (sideModelSelection?.reasoning_effort_supported === false) return [];
    const selected = sideModelSelection?.available_model_options?.find(option => option.model === effectiveModel);
    if (selected) return selected.reasoning_effort_levels;
    if (sideModelSelection?.reasoning_effort_levels) return sideModelSelection.reasoning_effort_levels;
    if (sideModelSelection) return [];
    return availableModelOptions.find(option => option.model === effectiveModel)?.reasoningEffortLevels ?? [];
  }, [availableModelOptions, effectiveModel, sideModelSelection]);
  const selectedEffort: EffortLevel = sideEffort ?? (sideModelSelection ? "" : globalEffortLevel);
  const effectivePermissionMode: PermissionMode = thread?.permissionMode ?? permissionMode;
  const modelLabel = effectiveModel ? formatModelLabel(availableModelLabels[effectiveModel] ?? effectiveModel) : tr("选择模型");
  const effortOptions = effortChoices.map(level => effortOption(level, tr));
  const selectedEffortOption = effortOptions.find(option => option.id === selectedEffort)
    ?? effortOption(selectedEffort, tr);

  const updateSideModel = async (nextModel: string) => {
    if (!isConnected || !serverReady || settingsBusy !== null) return;
    setSettingsBusy("model");
    try {
      const result = await sendClientCommandAwaitResult(
        nextModel
          ? { type: "llm.model.set", conversation_id: id, model: nextModel, selection_mode: "model" }
          : { type: "llm.model.set", conversation_id: id, selection_mode: "default" },
        "model.set",
      );
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || tr("切换侧边对话模型失败。"), "error");
        return;
      }
      if (mountedRef.current) setModelView("simple");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("切换侧边对话模型失败。"), "error");
    } finally {
      if (mountedRef.current) setSettingsBusy(null);
    }
  };

  const updateSideEffort = async (nextEffort: EffortLevel) => {
    if (!isConnected || !serverReady || settingsBusy !== null) return;
    setSettingsBusy("effort");
    try {
      const result = await sendClientCommandAwaitResult(
        { type: "llm.config.set", conversation_id: id, reasoning_effort: nextEffort, source: "frontend.footer" },
        "effort",
      );
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || tr("更新侧边对话推理强度失败。"), "error");
        return;
      }
      // llm.model.updated projects the effective provider value before the receipt.
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("更新侧边对话推理强度失败。"), "error");
    } finally {
      if (mountedRef.current) setSettingsBusy(null);
    }
  };

  const updateSidePermissionMode = async (nextMode: PermissionMode) => {
    if (!isConnected || !serverReady || settingsBusy !== null) return;
    if (!useAppStore.getState().runtimeCapabilities?.permission?.available_modes?.includes(nextMode)) return;
    if (nextMode === "bypass") {
      setPermissionOpen(false);
      const { showConfirm } = await import("../overlays/DialogService");
      const ok = await showConfirm({ title: tr("要开启完全访问吗？"), titleIcon: <ShieldAlert size={17} />,
        message: <FullAccessDetails tr={tr} />,
        confirmLabel: tr("确认"), cancelLabel: tr("取消"), danger: true });
      const current = useAppStore.getState();
      if (!ok || !mountedRef.current || current.activeSideChatId !== id || !current.sideChats[id]
        || !workspaceRootsEqual(current.workingDirectory, workingDirectory)
        || !current.runtimeCapabilities?.permission?.available_modes?.includes(nextMode)) return;
    }
    setSettingsBusy("permission");
    try {
      const result = await sendClientCommandAwaitResult(
        { type: "conversation.permission_mode.set", conversation_id: id, mode: toBackendPermissionMode(nextMode), source: "frontend.ui" },
        "conversation.permission_mode.set",
      );
      if (!commandResultSucceeded(result)) {
        const failureTitle = formatMessage({ id: "composer.permissionSelection.updateError", defaultMessage: "Could not update permissions" });
        pushToast(result.message ? `${failureTitle}: ${result.message}` : failureTitle, "error");
        return;
      }
      useAppStore.setState((state) => {
        const current = state.sideChats[id];
        if (!current) return state;
        return { sideChats: { ...state.sideChats, [id]: { ...current, permissionMode: nextMode } } };
      });
      setPermissionOpen(false);
      queueMicrotask(() => permissionRef.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true }));
    } catch (error) {
      const failureTitle = formatMessage({ id: "composer.permissionSelection.updateError", defaultMessage: "Could not update permissions" });
      pushToast(error instanceof Error ? `${failureTitle}: ${error.message}` : failureTitle, "error");
    } finally {
      if (mountedRef.current) setSettingsBusy(null);
    }
  };

  const sideQueuedEdit = useAppStore((state) => state.conversationWorkbenchStates[id]?.queuedEdit);
  const editingQueuedMessage = Boolean(sideQueuedEdit && !sideQueuedEdit.completed);
  const expiredReason = useSideChatMetaStore((state) => state.expiredIds[id] || "");
  const parentConversationId = thread?.parentConversationId || owner.parentConversationId || null;
  const parentExists = useAppStore((state) => !parentConversationId
    || state.conversationId === parentConversationId
    || state.conversations.some((item) => item.id === parentConversationId && !item.archived));
  const isContextExpired = Boolean(
    expiredReason
    || (!parentExists && Boolean(parentConversationId))
    || /not[_\s-]?found|expired|stale|已过期|不存在/i.test(creationError),
  );
  const prevStreamingRef = useRef(Boolean(thread?.isStreaming));
  useEffect(() => {
    if (active) markSideChatRead(id);
  }, [active, id]);
  useEffect(() => {
    const currentlyStreaming = Boolean(thread?.isStreaming);
    if (prevStreamingRef.current && !currentlyStreaming && !active) {
      markSideChatUnread(id);
    }
    prevStreamingRef.current = currentlyStreaming;
  }, [active, id, thread?.isStreaming]);
  useEffect(() => {
    if (/not[_\s-]?found|expired|stale|已过期|不存在/i.test(creationError)) {
      markSideChatExpired(id, creationError);
    }
  }, [creationError, id]);
  const rebuildExpiredSideChat = () => {
    const state = useAppStore.getState();
    const carriedDraft = thread?.draft || "";
    clearSideChatExpired(id);
    void discardSideChatThread(id, { keepDraft: true });
    const nextId = openNewSideChat({
      conversationId: state.conversationId || "",
      workspaceRoot: state.workingDirectory,
      permissionMode: state.permissionMode,
    });
    if (carriedDraft.trim()) {
      useAppStore.getState().setSideChatDraft(nextId, carriedDraft);
    }
  };
  if (!thread) return null;

  return (
    <div ref={setPanelEl} className="side-chat-panel chat-pane" data-conversation-id={id} data-search-active={searchOpen || undefined} onKeyDown={(event) => {
      if (
        (event.ctrlKey || event.metaKey)
        && !event.shiftKey
        && !event.altKey
        && event.key.toLowerCase() === "f"
        && !event.nativeEvent.isComposing
        && event.keyCode !== 229
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (searchOpen) searchRef.current?.focusAndSelect();
        else setSearchOpen(true);
        return;
      }
      if (hasPendingApproval || event.defaultPrevented || event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.stopPropagation();
      if (searchOpen) {
        event.preventDefault();
        setSearchOpen(false);
        return;
      }
      if (menuState !== null) {
        event.preventDefault();
        setMenuState(null);
        return;
      }
      if (editingQueuedMessage) {
        event.preventDefault();
        void cancelQueuedMessageEdit(id);
        return;
      }
      if (thread.isStreaming) {
        event.preventDefault();
        stop();
      }
    }}>
      {searchOpen && (
        <ChatSearch
          ref={searchRef}
          containerRef={listRef}
          conversationId={id}
          visible={active}
          enableTargetScopes={false}
          onClose={() => setSearchOpen(false)}
        />
      )}
      {isContextExpired && (
        <div
          role="status"
          data-sidechat-expired="true"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            padding: "8px 12px",
            borderBottom: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
            color: "var(--text-primary)",
            fontSize: "12px",
          }}
        >
          <span>
            {expiredReason
              || formatMessage({ id: "localConversation.sideChat.expired.description", defaultMessage: "This temporary side chat is no longer available; start a new side chat to continue" })}
          </span>
          <button
            type="button"
            className="mc-dialog-btn"
            data-variant="primary"
            style={{ flexShrink: 0, padding: "4px 10px", fontSize: "12px" }}
            onClick={rebuildExpiredSideChat}
          >
            {formatMessage({ id: "localConversation.sideChat.expired.action", defaultMessage: "Start new side chat" })}
          </button>
        </div>
      )}
      <div className="side-chat-transcript-region">
        <div
          ref={listRef}
          className="side-chat-transcript"
          role="log"
          aria-label={tr("侧边对话历史")}
          tabIndex={0}
          onScroll={(event) => {
            const list = event.currentTarget;
            const gap = list.scrollHeight - list.scrollTop - list.clientHeight;
            isFollowingRef.current = gap <= 64;
            setShowScrollButton(shouldShowScrollButtonRef.current(list));
          }}
          onLoadCapture={followLatest}
        >
          <TranscriptSearchContext.Provider value={searchOpen}>
          <OrdinaryVisualizationSurface id={`side-chat:${id}`} threadId={id} active={active}>
          {thread.messages.length === 0 ? (
            <SideChatEmptyState />
          ) : (
            turns.map((turn, index) => {
              const isTail = index === turns.length - 1;
              return (
              <div key={turn.id}
                ref={isTail ? tailRef : undefined}
                data-reply-viewport={isTail && turn.userCell ? "true" : "false"}
                style={{ flex: "0 0 auto", minHeight: isTail && turn.userCell ? replyViewportHeight : undefined }}>
                <div ref={isTail ? tailContentRef : undefined}>
                  <ChatTurn turn={turn} conversationId={id} workspaceRoot={workingDirectory} isLatestTurn={isTail} />
                </div>
              </div>
              );
            })
          )}
          </OrdinaryVisualizationSurface>
          </TranscriptSearchContext.Provider>
        </div>
        <ScrollToBottomButton
          show={showScrollButton && thread.messages.length > 0}
          label={tr("回到侧边对话最新消息")}
          onClick={() => {
            isFollowingRef.current = true;
            setShowScrollButton(false);
            listRef.current?.focus({ preventScroll: true });
            listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: programmaticScrollBehavior(useAppStore.getState()) });
          }}
          className="side-chat-follow-latest"
        />
      </div>
      <div ref={setComposerRegionEl} className="side-chat-composer-region" data-approval-replacement={hasPendingApproval ? "true" : "false"}>
        <QueuedMessageList ownerId={id} minimal />
        <div className="side-chat-prompt-region"><InlineAgentPrompt conversationId={id} /></div>
        <div ref={composerRef} className="side-chat-composer composer-container" data-dictation-side-chat={id} data-command-mode={menuState?.kind === "slash" ? "true" : "false"} hidden={hasPendingApproval}>
          {editingQueuedMessage && (
            <div
              role="status"
              data-sidechat-queued-edit="true"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                padding: "6px 10px",
                marginBottom: "6px",
                borderRadius: "8px",
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-elevated)",
                fontSize: "12px",
                color: "var(--text-secondary)",
              }}
            >
              <span>{tr("正在编辑排队消息（按 Esc 取消并恢复原队列）")}</span>
              <button
                type="button"
                className="mc-dialog-btn"
                data-variant="ghost"
                style={{ padding: "2px 8px", fontSize: "11px" }}
                onClick={() => void cancelQueuedMessageEdit(id)}
              >
                {tr("取消编辑")}
              </button>
            </div>
          )}
          {creationError && <div role="alert" className="side-chat-creation-error">
            <span>{creationError}</span>
            <button type="button" disabled={!isConnected} onClick={() => setCreationAttempt((attempt) => attempt + 1)}>{tr("重试创建")}</button>
          </div>}
          {thread.selectedContext && hasPendingContext && <details className="side-chat-selected-context">
            <summary>{selectionRef ? contextReferenceLabel(selectionRef) : tr("所选内容")} · {thread.selectedContext.text.length.toLocaleString()} {tr("字符")}</summary>
            <div className="side-chat-context-actions">
              {selectionRef && <button type="button" onClick={() => openContextReference(selectionRef, id)}>{tr("返回原选区")}</button>}
              <button type="button" onClick={() => useAppStore.setState((state) => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], selectedContext: undefined } } }))}>{tr("移除引用")}</button>
            </div>
            <pre>{thread.selectedContext.text}</pre>
          </details>}
          <div className="side-chat-context-chips">{thread.contextRefs?.filter(isSideChatChipContextRef).map((ref, idx) => <span key={`${ref.kind}:${ref.path}:${idx}`}>
            <button type="button" onClick={() => openContextReference(ref, id)} title={ref.path}>{contextReferenceLabel(ref)}</button>
            <button type="button" aria-label={tr("移除 {v0}", { v0: ref.name })} onClick={() => updateContext(thread.contextRefs!.filter((item) => item !== ref))}><X size={12} /></button>
          </span>)}</div>
          <AttachmentStrip conversationId={id} />
          <ComposerTextarea rich richDocument={thread.richDraft} documentKey={id} value={thread.draft} conversationId={id} ariaLabel={tr("侧边对话消息")}
            inputHandleRef={inputHandleRef}
            onContextSuggestionChange={suggestion => { contextSuggestionRef.current = suggestion; }}
            references={inlineReferences} referenceInsertion={referenceInsertion?.owner === id ? referenceInsertion.request : undefined} workspaceRoot={workingDirectory}
            onChange={(value, selection = { start: value.length, end: value.length }, rich) => {
              setReferenceInsertion(undefined);
              if (rich) useAppStore.setState(state => ({ sideChats: { ...state.sideChats, [id]: { ...state.sideChats[id], draft: value,
                richDraft: value ? rich : undefined, contextRefs: [...inlineComposerReferences(rich), ...(state.sideChats[id].contextRefs ?? [])
                  .filter(isSideChatChipContextRef)] } } }));
              else setDraft(id, value);
              refreshComposerMenu(value, selection);
            }}
            onSelectionChange={refreshComposerMenu}
            selectionRequest={selectionRequest}
            onSubmit={submit} onAlternateSubmit={submitAlternateFollowUp} isResponseInProgress={thread.isStreaming}
            menuOpen={menuState !== null} onDropFiles={attachFiles}
            onEscape={() => {
              if (menuState !== null) { setMenuState(null); return true; }
              if (editingQueuedMessage) { void cancelQueuedMessageEdit(id); return true; }
              if (thread.isStreaming) { stop(); return true; }
              return false;
            }}
            placeholder={thread.isStreaming ? tr("补充要求，将加入队列…") : tr("描述任务或提出问题…")} />
          <MenuOverlay
            open={menuState !== null && !hasPendingApproval}
            kind={menuState?.kind ?? "mention"}
            filter={menuState?.filter ?? ""}
            workspaceRoot={workingDirectory}
            ownerKey={id}
            onCompleteQuery={(query, token) => (inputHandleRef.current as RichComposerInputHandle | null)?.completeSuggestionQuery(query, token)}
            onSelect={onMenuSelect}
          />
          <div className="side-chat-composer-footer composer-footer">
            <input type="file" ref={fileInputRef} multiple hidden onChange={(event) => { attachFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
            <button type="button" className="composer-attach-btn" aria-label={tr("添加附件")} disabled={!serverReady} onClick={() => fileInputRef.current?.click()}><Plus size={17} /></button>
            <button type="button" className="composer-attach-btn" aria-label={tr("添加上下文")} onClick={() => {
              const next = `${thread.draft}${thread.draft && !/\s$/.test(thread.draft) ? " " : ""}@`;
              setDraft(id, next); refreshComposerMenu(next, { start: next.length, end: next.length });
              setSelectionRequest({ start: next.length, end: next.length });
            }}><AtSign size={15} /></button>
            {thread.messages.length > 0 && (
              <button
                type="button"
                className="composer-attach-btn"
                aria-label={tr("在对话中搜索")}
                title={tr("在对话中搜索")}
                aria-pressed={searchOpen}
                onClick={() => {
                  if (searchOpen) setSearchOpen(false);
                  else setSearchOpen(true);
                }}
              >
                <Search size={15} />
              </button>
            )}
            <ComposerPermissionPicker refEl={permissionRef} open={permissionOpen}
              setOpen={(open) => { setPermissionOpen(open); if (open) setModelOpen(false); }}
              mode={effectivePermissionMode} availableModes={runtimeCapabilities?.permission?.available_modes}
              disabledReasons={runtimeCapabilities?.permission?.disabled_reasons}
              showFullAccess={preferences?.showFullAccess === true}
              title={tr("侧边对话权限模式")}
              disabled={!isConnected || !serverReady || settingsBusy !== null || submitting}
              onSelect={(mode) => { void updateSidePermissionMode(mode); }} />
            <span className="composer-footer-spacer" aria-hidden="true" />
            {!isConnected || !serverReady ? (
              <span className="side-chat-send-hint">{!isConnected ? tr("正在连接…") : tr("正在准备对话…")}</span>
            ) : (
              <div ref={modelRef} className="composer-model-controls composer-model-picker" role="group" aria-label={tr("模型与推理强度")}>
                <button type="button" className="composer-model-select" aria-label={tr("侧边对话模型与推理强度")}
                  aria-haspopup="menu" aria-expanded={modelOpen} disabled={settingsBusy !== null || submitting}
                  onClick={() => { setModelOpen(!modelOpen); setPermissionOpen(false); }}>
                  <span className="composer-model-trigger-copy"><span className="composer-model-trigger-label">{modelLabel}</span>
                    {effortChoices.includes(selectedEffort) && <span className="composer-model-trigger-effort" data-effort={selectedEffort}>{selectedEffortOption.label}</span>}</span>
                </button>
                {modelOpen && <ModelPickerMenu view={modelView} onViewChange={setModelView}
                  modelLabel={modelLabel} currentModel={effectiveModel} selectionMode={sideModelSelection?.model_selection_mode ?? (thread.model ? "model" : "default")}
                  defaultAvailable models={modelChoices} labels={availableModelLabels} effortOptions={effortOptions}
                  selectedEffort={selectedEffortOption} canSlide={effortChoices.includes(selectedEffort) && effortOptions.length > 1} effortDisabled={settingsBusy !== null || submitting}
                  effortOwner={`${id}:${effectiveModel}:${effortChoices.join(",")}`}
                  onModelSelect={(selection) => { void updateSideModel(selection.mode === "model" ? selection.model : ""); }}
                  onEffortSelect={(effort) => { void updateSideEffort(effort); }} onClose={closeModelMenu}
                  onConfigure={() => { setModelOpen(false); openSettings("provider"); }} />}
              </div>
            )}
            {thread.isStreaming && <button type="button" className="composer-stop-current-btn" aria-label={tr("停止")} onClick={stop}><Square size={11} fill="currentColor" /></button>}
            <button
              type="button"
              onClick={submit}
              disabled={sendDisabled}
              aria-label={!thread.isStreaming
                ? formatMessage({ id: "composer.submitButtonTooltip.send", defaultMessage: "Send" })
                : followUpBehavior === "steer"
                  ? formatMessage({ id: "composer.submitButtonTooltip.steer", defaultMessage: "Steer" })
                  : formatMessage({ id: "composer.submitButtonTooltip.queue", defaultMessage: "Queue" })}
              title={!thread.isStreaming
                ? formatMessage({ id: "composer.submitButtonTooltip.send", defaultMessage: "Send" })
                : followUpBehavior === "steer"
                  ? formatMessage({ id: "composer.submitButtonTooltip.steer", defaultMessage: "Steer" })
                  : formatMessage({ id: "composer.submitButtonTooltip.queue", defaultMessage: "Queue" })}
              className="composer-send-btn"
            >
              {submitting ? <LoaderCircle size={15} className="animate-spin" /> : <ArrowUp size={16} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
