import { useI18n } from "../i18n";
import { forwardRef, lazy, Suspense, useCallback, useDeferredValue, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { defaultRangeExtractor, elementScroll, observeElementOffset, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { useAppStore } from "../stores";
import { programmaticScrollBehavior } from "../stores/shared-helpers";
import {
  ScrollToBottomButton,
  isPastScrollBottomThreshold,
} from "./ScrollToBottomButton";
import { HomeTaskMark } from "./HomeTaskMark";
import { TemporaryChatHero } from "../shell/TemporaryChat";
import { isEphemeralConversation } from "../stores/composer-drafts";
import { projectDisplayLabel, selectedWorkspaceProject } from "../lib/project-registry";
import { useProjectGitInventory } from "../hooks/useProjectGitInventory";
import {
  createRecentTurnProjectionCache,
  projectMessagesToTurns,
  projectRecentMessagesToTurns,
} from "./chat-surface-state";
import { LoaderCircle } from "../lib/icons";
import { isChunkLoadError, SafeBoundary } from "../shell/ChunkErrorBoundary";
import {
  clearHistoryPaginationError,
  loadEarlierConversationMessages,
  useHistoryPaginationError,
} from "./history-pagination";
import { hasVisibleActiveConversation } from "./active-conversation";
import { applyAuthoritativeTurnDiff } from "../lib/turn-diff";
import type { ChatTurnState } from "./cells/cell-types";
import { clearRevealMessageLocator, loadRevealMessage, resolveRevealedMessage } from "./reveal-conversation-message";
import { useReplyViewport } from "./useReplyViewport";
import { ForkedFromConversationNotice } from "./ForkedFromConversationNotice";
import { conversationReadingState } from "./transcript-reading-state";
import { ProjectScopePicker } from "../composer/ProjectScopePicker";
import { selectPendingDraftUserMessage } from "../stores/conversation-drafts";
import { useShallow } from "zustand/react/shallow";
import { visibleRetainedComposerInputs } from "../composer/retained-composer-inputs";
import { conversationWorkspacePath } from "../stores/shared-helpers";
import { workspacePathWithin } from "../lib/workspace-path";
import type { ChatMessage } from "../stores/types";
import { createNavigationUserSelector, findNavigationMessage, threadNavigationItems, waitForNavigationMessage, type ThreadNavigationItem } from "./thread-navigation";
import { toggleThreadBookmark, useThreadBookmarkStore } from "./thread-bookmark-store";

const EMPTY_MESSAGES: ChatMessage[] = [];
const ChatTurn = lazy(() => import("./components/ChatTurn").then(module => ({ default: module.ChatTurn })));
const ThreadNavigation = lazy(() => import("./ThreadNavigation").then(module => ({ default: module.ThreadNavigation })));

// A turn that throws while rendering must not take the rest of the transcript
// down with it: the row keeps its place and offers a local reset/retry, matching
// Codex's turn render error copy. Only a failed chunk load requires a reload.
const TurnRenderFallback = ({ error, resetError }: { error?: Error; resetError?: () => void }) => {
  const { t: tr, formatMessage } = useI18n();
  const chunkLoadError = isChunkLoadError(error);
  return (
    <div role="alert" style={{ padding: "8px 12px", color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>
      {chunkLoadError
        ? tr("此回复渲染失败")
        : formatMessage({ id: "localConversation.turnRenderError.title" })}
      <button
        type="button"
        onClick={() => {
          if (chunkLoadError) window.location.reload();
          else if (resetError) resetError();
          else window.location.reload();
        }}
        style={{ marginLeft: 8 }}
      >
        {chunkLoadError
          ? tr("重新加载")
          : formatMessage({ id: "localConversation.turnRenderError.retry" })}
      </button>
    </div>
  );
};

const RECENT_TURN_WINDOW = 40;
const MAX_TURNS_WITHOUT_VIRTUALIZATION = 8;
const ESTIMATED_TURN_HEIGHT = 220;
const ESTIMATED_TURN_GAP = 8;
const INITIAL_VIRTUAL_VIEWPORT_HEIGHT = 800;
const EMPTY_TURN_INDEXES: number[] = [];

function containsNavigationMessage(turn: ChatTurnState, id: string) {
  return turn.userCell?.id === id || turn.workItems?.some(item => item.kind === "user" && item.cell.id === id);
}

export interface MessageListHandle {
  captureSearchCloseAnchor: () => void;
}

type SearchAnchorKind = "assistant" | "user" | "turn" | "other";

type SearchAnchorTarget = {
  messageId: string;
  cellId: string | null;
  zone: string | null;
  kind: SearchAnchorKind;
  isLeaf: boolean;
  sameKindIndex: number;
  sameIdIndex: number;
};

type SearchCloseAnchor = {
  conversationId: string | null;
  turnId: string;
  messageId: string | null;
  messageTarget: SearchAnchorTarget | null;
  markHeight: number;
  viewportOffset: number;
  offsetWithinTurn: number;
  offsetWithinMessage: number;
  needsAllHistory: boolean;
  fromActiveMatch: boolean;
};

function findActiveSearchMark(root: HTMLElement | null): HTMLElement | null {
  if (!root) return null;
  const direct = root.querySelector<HTMLElement>("mark[data-search-match][data-active]");
  if (direct) return direct;
  const queue: Element[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.shadowRoot) {
      const shadowMatch = current.shadowRoot.querySelector<HTMLElement>("mark[data-search-match][data-active]");
      if (shadowMatch) return shadowMatch;
      for (const child of current.shadowRoot.children) queue.push(child);
    }
    for (const child of current.children) queue.push(child);
  }
  return null;
}

function classifyMessageAnchorKind(element: HTMLElement): SearchAnchorKind {
  if (element.classList.contains("assistant-cell-wrap")) return "assistant";
  if (element.classList.contains("user-cell-wrap")) return "user";
  if (element.classList.contains("chat-turn") || element.classList.contains("agent-loop-turn")) return "turn";
  return "other";
}

function messageAnchorZone(element: HTMLElement): string | null {
  return element.closest<HTMLElement>("[data-zone]")?.dataset.zone ?? null;
}

function collectTurnMessageElements(turnEl: HTMLElement, messageId: string): HTMLElement[] {
  const result: HTMLElement[] = [];
  if (turnEl.dataset.messageId === messageId) result.push(turnEl);
  for (const element of turnEl.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (element.dataset.messageId === messageId) result.push(element);
  }
  return result;
}

function hasNestedSameMessageId(element: HTMLElement, messageId: string): boolean {
  for (const descendant of element.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (descendant.dataset.messageId === messageId) return true;
  }
  return false;
}

function describeMessageAnchorTarget(messageElement: HTMLElement, turnElement: HTMLElement): SearchAnchorTarget | null {
  const messageId = messageElement.dataset.messageId;
  if (!messageId) return null;
  const cellId = messageElement.dataset.cellId ?? null;
  const zone = messageAnchorZone(messageElement);
  const kind = classifyMessageAnchorKind(messageElement);
  const isLeaf = !hasNestedSameMessageId(messageElement, messageId);
  const allSameId = collectTurnMessageElements(turnElement, messageId);
  const sameKindAndZone = allSameId.filter(
    (el) => classifyMessageAnchorKind(el) === kind && messageAnchorZone(el) === zone,
  );
  const sameKindCandidates = isLeaf
    ? sameKindAndZone.filter((el) => !hasNestedSameMessageId(el, messageId))
    : sameKindAndZone;
  return {
    messageId,
    cellId,
    zone,
    kind,
    isLeaf,
    sameKindIndex: Math.max(0, sameKindCandidates.indexOf(messageElement)),
    sameIdIndex: Math.max(0, allSameId.indexOf(messageElement)),
  };
}

function resolveMessageAnchorElement(turnEl: HTMLElement, target: SearchAnchorTarget): HTMLElement | null {
  const allSameId = collectTurnMessageElements(turnEl, target.messageId);
  if (allSameId.length === 0) return null;
  if (target.cellId) {
    const exactCell = allSameId.find((el) => el.dataset.cellId === target.cellId);
    if (exactCell) return exactCell;
    if (target.zone === "work") return null;
  }
  const sameKindAndZone = allSameId.filter(
    (el) => classifyMessageAnchorKind(el) === target.kind && messageAnchorZone(el) === target.zone,
  );
  if (sameKindAndZone.length > 0) {
    const candidates = target.isLeaf
      ? sameKindAndZone.filter((el) => !hasNestedSameMessageId(el, target.messageId))
      : sameKindAndZone;
    if (candidates.length > 0) {
      return candidates[target.sameKindIndex] ?? candidates[candidates.length - 1] ?? null;
    }
  }
  if (target.kind === "assistant" || target.kind === "user") return null;
  if (target.isLeaf) {
    const leafCandidates = allSameId.filter((el) => !hasNestedSameMessageId(el, target.messageId));
    if (leafCandidates.length === 0) return null;
    return leafCandidates[target.sameKindIndex] ?? leafCandidates[leafCandidates.length - 1] ?? null;
  }
  return allSameId[target.sameIdIndex] ?? allSameId[0] ?? null;
}

function findContainingTurnAndMessage(node: Node | null, stopAt: HTMLElement): {
  turnElement: HTMLElement | null;
  messageElement: HTMLElement | null;
} {
  let cursor: Node | null = node;
  let messageElement: HTMLElement | null = null;
  let turnElement: HTMLElement | null = null;
  while (cursor && cursor !== stopAt) {
    if (cursor instanceof HTMLElement) {
      if (!messageElement && cursor.dataset.messageId) messageElement = cursor;
      if (!turnElement && cursor.dataset.turnId) {
        turnElement = cursor;
        break;
      }
    }
    if (cursor.parentNode) {
      cursor = cursor.parentNode;
    } else {
      const root = cursor.getRootNode();
      cursor = root instanceof ShadowRoot ? root.host : null;
    }
  }
  return { turnElement, messageElement };
}

function rangeIntersectsTurnElement(range: Range, element: HTMLElement): boolean {
  if (range.collapsed) return false;
  if (typeof range.intersectsNode === "function") {
    try {
      return range.intersectsNode(element);
    } catch {
      // Fall back to endpoint containment when a range crosses disconnected nodes.
    }
  }
  return element.contains(range.startContainer) || element.contains(range.endContainer);
}

function collectSelectedTurnIds(root: HTMLElement | null): string[] {
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  if (!root || !selection || selection.rangeCount === 0 || selection.isCollapsed) return [];
  const turnElements = root.querySelectorAll<HTMLElement>("[data-turn-id]");
  if (turnElements.length === 0) return [];
  const selectedIds = new Set<string>();
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (range.collapsed) continue;
    for (const turnElement of turnElements) {
      const turnId = turnElement.getAttribute("data-turn-id");
      if (!turnId || selectedIds.has(turnId)) continue;
      if (rangeIntersectsTurnElement(range, turnElement)) {
        selectedIds.add(turnId);
      }
    }
  }
  return Array.from(selectedIds);
}

function mergeVirtualIndexes(baseIndexes: number[], extraIndexes: number[], count: number): number[] {
  if (extraIndexes.length === 0 || count <= 0) return baseIndexes;
  const merged = new Set(baseIndexes);
  let added = false;
  for (const index of extraIndexes) {
    if (index >= 0 && index < count && !merged.has(index)) {
      merged.add(index);
      added = true;
    }
  }
  if (!added) return baseIndexes;
  return Array.from(merged).sort((a, b) => a - b);
}

function observeMessageListOffset<T extends Element>(
  instance: Virtualizer<T, Element>,
  cb: (offset: number, isScrolling: boolean) => void,
): (() => void) | undefined {
  let active = true;
  const unsub = observeElementOffset(instance, (offset, isScrolling) => {
    if (active) cb(offset, isScrolling);
  });
  return () => {
    active = false;
    unsub?.();
    // TanStack Virtual's cleanup() detaches listeners without clearing isScrolling;
    // toggling virtualization within isScrollingResetDelay (150ms) would otherwise
    // trigger maybeNotify() -> flushSync(rerender) synchronously inside useLayoutEffect.
    instance.isScrolling = false;
  };
}

export const MessageList = forwardRef<MessageListHandle, { searchActive?: boolean; previewConversationId?: string; archivedReadOnly?: boolean }>(
  function MessageList({ searchActive = false, previewConversationId, archivedReadOnly = false } = {}, forwardedRef) {
  const { t: tr } = useI18n();
  const messages = useAppStore((s) => previewConversationId ? s.conversationMessages[previewConversationId] ?? EMPTY_MESSAGES : s.messages);
  const retainedDraftInputs = useAppStore(useShallow(state => previewConversationId ? [] : visibleRetainedComposerInputs(state)));
  const pendingDraftMessage = useAppStore(state => previewConversationId ? undefined : selectPendingDraftUserMessage(state)
    ?? (state.conversationId ? state.preparingComposerMessages[state.conversationId] : undefined));
  const ownedMessages = useMemo(() => {
    const retained = retainedDraftInputs.filter(input => !messages.some(message => message.id === input.message.id)).map(input => input.message);
    const next = retained.length ? [...messages, ...retained] : messages;
    return pendingDraftMessage && !next.some(message => message.id === pendingDraftMessage.id) ? [...next, pendingDraftMessage] : next;
  }, [messages, pendingDraftMessage, retainedDraftInputs]);
  const isStreaming = useAppStore((s) => !previewConversationId && s.isStreaming);
  const reducedMotion = useAppStore((s) => s.reducedMotion);
  const conversationId = useAppStore((s) => previewConversationId ?? s.conversationId);
  const temporaryChat = useAppStore(state => !previewConversationId && isEphemeralConversation(state));
  const renderedConversationIdRef = useRef(conversationId);
  renderedConversationIdRef.current = conversationId;
  const readingState = useMemo(() => conversationId ? conversationReadingState(conversationId) : undefined, [conversationId]);
  const historyPage = useAppStore((s) => (!previewConversationId || archivedReadOnly) && conversationId ? s.conversationHistoryPages[conversationId] : undefined);
  const revealTarget = useAppStore((s) => previewConversationId ? null : s.messageRevealTarget);
  const hydrating = useAppStore((s) => Boolean(!previewConversationId && conversationId && s.conversationHydration[conversationId]?.isHydrating));
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const activeConversationDraftId = useAppStore((s) => s.activeConversationDraftId);
  const workingDirectory = useAppStore((s) => previewConversationId
    ? conversationWorkspacePath(s.conversations.find(item => item.id === previewConversationId)) : s.workingDirectory);
  const hasVisibleActiveConversationFlag = useAppStore((s) => hasVisibleActiveConversation(conversationId, s.conversations));
  const turnDiff = useAppStore((s) => conversationId ? s.turnDiffs[conversationId] : undefined);
  const [sourceMessage, setSourceMessage] = useState<{ conversationId: string; id: string; requestId: string } | null>(null);
  const [revealStatus, setRevealStatus] = useState<{ conversationId: string; text: string } | null>(null);
  const startedReveal = useRef<string | null>(null);
  const settledRevealRequestRef = useRef<string | null>(null);
  const ownedSourceMessage = !pendingConversationSwitchId
    && !activeConversationDraftId
    && conversationId
    && sourceMessage?.conversationId === conversationId
    ? sourceMessage
    : null;
  const visibleRevealStatus = !pendingConversationSwitchId
    && !activeConversationDraftId
    && conversationId
    && revealStatus?.conversationId === conversationId
    ? revealStatus.text
    : "";
  const historyScrollRef = useRef<{
    conversationId: string | null;
    scrollTop: number;
    scrollHeight: number;
  } | null>(null);

  // Defer settled transcript updates to keep composer input responsive.
  // Owner changes, committed turn progression, and history commits use the current transcript immediately.
  const transcriptVersionRef = useRef(0);
  const committedTranscriptRef = useRef<{
    conversationId: string | null;
    workspaceRoot: string;
    version: number;
  } | null>(null);
  const currentTranscript = useMemo(
    () => ({
      conversationId,
      workspaceRoot: workingDirectory,
      messages: ownedMessages,
      version: ++transcriptVersionRef.current,
    }),
    [conversationId, ownedMessages, workingDirectory],
  );
  const deferredTranscript = useDeferredValue(currentTranscript);
  const currentTailMessage = ownedMessages.at(-1);
  const deferredTailMessage = deferredTranscript.messages.at(-1);
  const committedTranscript = committedTranscriptRef.current;
  const deferredBehindCurrent = deferredTranscript !== currentTranscript && (
    (committedTranscript !== null
      && committedTranscript.conversationId === conversationId
      && committedTranscript.workspaceRoot === workingDirectory
      && deferredTranscript.version < committedTranscript.version)
    || deferredTranscript.messages.length !== ownedMessages.length
    || deferredTranscript.messages[0]?.id !== ownedMessages[0]?.id
    || deferredTailMessage?.id !== currentTailMessage?.id
    || deferredTailMessage?.terminalStatus !== currentTailMessage?.terminalStatus
    || deferredTailMessage?.isStreaming !== currentTailMessage?.isStreaming
  );
  const useImmediateTranscript = Boolean(
    isStreaming
    || pendingDraftMessage
    || retainedDraftInputs.length
    || messages.at(-1)?.role === "user"
    || ownedSourceMessage
    || revealTarget
    || historyScrollRef.current
    || deferredTranscript.conversationId !== conversationId
    || deferredTranscript.workspaceRoot !== workingDirectory
    || deferredBehindCurrent
  );
  const displayedTranscript = useImmediateTranscript ? currentTranscript : deferredTranscript;
  const displayMessages = displayedTranscript.messages;
  useLayoutEffect(() => {
    committedTranscriptRef.current = {
      conversationId,
      workspaceRoot: workingDirectory,
      version: displayedTranscript.version,
    };
  }, [conversationId, displayedTranscript.version, workingDirectory]);
  // Queue filtering is performed by the turn projector while it scans only
  // the visible recent window.  Filtering the full transcript here made every
  // streaming token copy an otherwise unchanged multi-thousand-message array.
  const timelineMessages = displayMessages;
  const recentProjectionCacheRef = useRef(createRecentTurnProjectionCache());
  const ref = useRef<HTMLDivElement>(null);
  const getScrollElement = useCallback(() => ref.current, []);
  const contentRef = useRef<HTMLDivElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const tailContentRef = useRef<HTMLDivElement>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [isFollowing, setIsFollowing] = useState(readingState?.viewport?.isFollowing ?? true);
  const isNearBottom = useRef(readingState?.viewport?.isFollowing ?? true);
  const lastRenderedMessageIdRef = useRef<string | null>(messages.at(-1)?.id ?? null);
  const lastRenderedMessageCountRef = useRef(messages.length);
  const userScrollIntentRef = useRef(0);
  const navigationHoldRef = useRef(false);
  const navigationTransactionRef = useRef<AbortController | null>(null);
  const releaseNavigation = useCallback(() => {
    navigationTransactionRef.current?.abort();
    navigationTransactionRef.current = null;
    navigationHoldRef.current = false;
  }, []);
  const [navigationReveal, setNavigationReveal] = useState<{ id: string; signal: AbortSignal; viewport: number } | null>(null);
  const followPausedRef = useRef(false);
  followPausedRef.current = Boolean(previewConversationId) || searchActive || Boolean(ownedSourceMessage);
  const [showAllHistory, setShowAllHistory] = useState(readingState?.viewport?.showAllHistory ?? false);
  const visibleHistoryRef = useRef(showAllHistory);
  visibleHistoryRef.current = showAllHistory;
  const [isScrollbarActive, setIsScrollbarActive] = useState(false);
  const scrollbarFadeTimerRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const bottomAnimationRafRef = useRef<number | null>(null);
  const programmaticScrollRafRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const cancelBottomScroll = useCallback(() => {
    for (const frame of [scrollRafRef, bottomAnimationRafRef, programmaticScrollRafRef]) {
      if (frame.current !== null) {
        cancelAnimationFrame(frame.current);
        frame.current = null;
      }
    }
    programmaticScrollRef.current = false;
  }, []);

  const shouldShowMessages = hasVisibleActiveConversationFlag
    || Boolean(archivedReadOnly && previewConversationId)
    || retainedDraftInputs.length > 0
    || Boolean(pendingDraftMessage)
    || (isStreaming && messages.length > 0);

  const projectedTurns = useMemo(
    () => !shouldShowMessages
      ? { turns: [], hiddenTurnCount: 0, totalTurnCount: 0 }
      : showAllHistory || searchActive
        ? {
            turns: projectMessagesToTurns(timelineMessages, isStreaming, workingDirectory),
            hiddenTurnCount: 0,
            totalTurnCount: 0,
          }
        : projectRecentMessagesToTurns(
            timelineMessages,
            isStreaming,
            RECENT_TURN_WINDOW,
            recentProjectionCacheRef.current,
            conversationId ?? "",
            workingDirectory,
          ),
    [conversationId, isStreaming, showAllHistory, searchActive, shouldShowMessages, timelineMessages, workingDirectory],
  );
  const turns = useMemo(
    () => applyAuthoritativeTurnDiff(projectedTurns.turns, turnDiff),
    [projectedTurns.turns, turnDiff],
  );
  const hiddenTurnCount = projectedTurns.hiddenTurnCount;
  // Keep recent turns in one keyed list. Appending a reply must not remount
  // the previous reply by moving it from a tail container into history.
  const tailTurn = turns.at(-1) ?? null;
  const liveTurn = isStreaming && tailTurn?.status === "streaming" ? tailTurn : null;
  const reserveLatestReply = Boolean(tailTurn?.userCell && !searchActive && !ownedSourceMessage);
  // DOM Range search needs all loaded turns, not just the current viewport.
  // Use the existing full-history renderer only while the user searches.
  const shouldVirtualize = !searchActive && !ownedSourceMessage && turns.length > MAX_TURNS_WITHOUT_VIRTUALIZATION + 1;
  const historicalTurns = useMemo(() => shouldVirtualize ? turns.slice(0, -MAX_TURNS_WITHOUT_VIRTUALIZATION) : [], [shouldVirtualize, turns]);
  const recentTurns = useMemo(() => shouldVirtualize ? turns.slice(-MAX_TURNS_WITHOUT_VIRTUALIZATION) : turns, [shouldVirtualize, turns]);
  const latestTimelineMessagesRef = useRef(timelineMessages);
  latestTimelineMessagesRef.current = timelineMessages;
  const searchActiveRef = useRef(searchActive);
  searchActiveRef.current = searchActive;
  const measuredTurnHeightsRef = useRef<Map<string, number>>(new Map());
  const turnsRef = useRef<ChatTurnState[]>([]);
  turnsRef.current = turns;
  const historicalTurnsRef = useRef<ChatTurnState[]>([]);
  historicalTurnsRef.current = historicalTurns;
  const estimateHistoricalTurnHeight = useCallback((index: number) => {
    const turn = historicalTurnsRef.current[index];
    return (turn && measuredTurnHeightsRef.current.get(turn.id)) ?? ESTIMATED_TURN_HEIGHT;
  }, []);
  const liveSearchAnchorRef = useRef<SearchCloseAnchor | null>(null);
  const [pendingSearchAnchor, setPendingSearchAnchor] = useState<SearchCloseAnchor | null>(null);
  const pendingSearchAnchorRef = useRef<SearchCloseAnchor | null>(null);
  pendingSearchAnchorRef.current = pendingSearchAnchor;
  const userScrolledSinceMatchRef = useRef(false);
  const lastSeenActiveMarkRef = useRef<HTMLElement | null>(null);
  const prevSearchActiveRef = useRef(searchActive);
  const measuredCloseAnchorRef = useRef<SearchCloseAnchor | null>(null);
  const searchAlignRafRef = useRef<number | null>(null);
  const cancelSearchAnchorAlignment = useCallback(() => {
    if (searchAlignRafRef.current !== null) {
      cancelAnimationFrame(searchAlignRafRef.current);
      searchAlignRafRef.current = null;
    }
    measuredCloseAnchorRef.current = null;
    pendingSearchAnchorRef.current = null;
    setPendingSearchAnchor((current) => (current === null ? current : null));
  }, []);
  const selectNavigationUsers = useMemo(createNavigationUserSelector, [conversationId]);
  const navigationUsers = selectNavigationUsers(shouldShowMessages && !previewConversationId && !searchActive
    ? timelineMessages : EMPTY_MESSAGES);
  const bookmarkedTurnIds = useThreadBookmarkStore((state) => (
    conversationId ? (temporaryChat ? state.temporaryByConversation : state.byConversation)[conversationId] : undefined
  ));
  const navigationItems = useMemo(() => {
    const bookmarks = new Set(bookmarkedTurnIds);
    return threadNavigationItems(navigationUsers, workingDirectory, () => latestTimelineMessagesRef.current)
      .map(item => ({ ...item, bookmarkId: item.id, isBookmarked: bookmarks.has(item.id) }));
  }, [navigationUsers, workingDirectory, bookmarkedTurnIds]);
  const changeBookmark = useCallback((item: ThreadNavigationItem, bookmarked: boolean) => {
    if (conversationId) toggleThreadBookmark(conversationId, item.id, bookmarked, temporaryChat);
  }, [conversationId, temporaryChat]);
  const beforeNavigationScroll = useCallback((transaction: AbortController) => {
    cancelBottomScroll();
    navigationTransactionRef.current = transaction;
    navigationHoldRef.current = true;
    isNearBottom.current = false;
    setIsFollowing(false);
    setShowScrollBtn(true);
  }, [cancelBottomScroll]);
  const [retainedSelection, setRetainedSelection] = useState<{ conversationId: string | null; turnIds: string[] }>({
    conversationId,
    turnIds: [],
  });

  useEffect(() => {
    setSourceMessage(null);
    setRevealStatus(null);
    settledRevealRequestRef.current = null;
    if (pendingConversationSwitchId || activeConversationDraftId || revealTarget?.conversationId !== conversationId) {
      startedReveal.current = null;
    }
    cancelSearchAnchorAlignment();
    liveSearchAnchorRef.current = null;
    lastSeenActiveMarkRef.current = null;
    userScrolledSinceMatchRef.current = false;
    measuredTurnHeightsRef.current.clear();
    setRetainedSelection((current) => (
      current.conversationId === conversationId && current.turnIds.length === 0
        ? current
        : { conversationId, turnIds: [] }
    ));
  }, [cancelSearchAnchorAlignment, conversationId, pendingConversationSwitchId, activeConversationDraftId]);
  useEffect(() => {
    if (
      !revealTarget
      || !conversationId
      || revealTarget.conversationId !== conversationId
      || pendingConversationSwitchId
      || activeConversationDraftId
      || hydrating
      || historyPage?.loading
      || startedReveal.current === revealTarget.requestId
    ) return;
    cancelBottomScroll();
    startedReveal.current = revealTarget.requestId;
    settledRevealRequestRef.current = null;
    const ownerState = useAppStore.getState();
    const chat = ownerState.panelSlots.find((slot) => slot.kind === "chat");
    if (chat) ownerState.focusPanel(chat.id);
    setRevealStatus({ conversationId: revealTarget.conversationId, text: tr("正在定位来源消息…") });
    isNearBottom.current = false;
    setIsFollowing(false);
    setShowScrollBtn(true);
    void loadRevealMessage(revealTarget).then((result) => {
      const latest = useAppStore.getState();
      if (
        latest.messageRevealTarget?.requestId !== revealTarget.requestId
        || latest.conversationId !== revealTarget.conversationId
        || latest.pendingConversationSwitchId
        || latest.activeConversationDraftId
      ) return;
      if (result === "found") {
        const resolvedMessage = resolveRevealedMessage(latest.messages, revealTarget);
        setShowAllHistory(true);
        setSourceMessage({
          conversationId: revealTarget.conversationId,
          id: resolvedMessage?.id ?? latest.messageRevealTarget?.messageId ?? revealTarget.messageId,
          requestId: revealTarget.requestId,
        });
      } else {
        settledRevealRequestRef.current = revealTarget.requestId;
        setRevealStatus({
          conversationId: revealTarget.conversationId,
          text: result === "missing"
            ? tr("找不到来源消息，它可能已被删除。")
            : tr("来源历史加载失败，请再次点击“回到对话”重试。"),
        });
        useAppStore.setState({ messageRevealTarget: null });
      }
    });
  }, [cancelBottomScroll, revealTarget, conversationId, pendingConversationSwitchId, activeConversationDraftId, hydrating, historyPage?.loading]);
  useLayoutEffect(() => {
    if (!ownedSourceMessage || settledRevealRequestRef.current === ownedSourceMessage.requestId || hydrating) return;
    const latest = useAppStore.getState();
    if (
      latest.conversationId !== ownedSourceMessage.conversationId
      || latest.pendingConversationSwitchId
      || latest.activeConversationDraftId
    ) return;
    cancelBottomScroll();
    const target = [...(contentRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])]
      .find((element) => element.dataset.messageId === ownedSourceMessage.id);
    if (!target) {
      settledRevealRequestRef.current = ownedSourceMessage.requestId;
      const queued = latest.messages.find((message) => message.id === ownedSourceMessage.id)?.queueState === "queued";
      setRevealStatus({
        conversationId: ownedSourceMessage.conversationId,
        text: queued
          ? tr("来源消息仍在队列中，执行后会出现在对话中。")
          : tr("来源消息已载入，但当前视图无法显示这条记录。"),
      });
      if (latest.messageRevealTarget?.requestId === ownedSourceMessage.requestId) {
        useAppStore.setState({ messageRevealTarget: null });
      }
      return;
    }
    settledRevealRequestRef.current = ownedSourceMessage.requestId;
    clearRevealMessageLocator(ownedSourceMessage.requestId);
    target.scrollIntoView({ block: "center", behavior: programmaticScrollBehavior(latest) });
    ref.current?.focus({ preventScroll: true });
    setRevealStatus(null);
    if (latest.messageRevealTarget?.requestId === ownedSourceMessage.requestId) {
      useAppStore.setState({ messageRevealTarget: null });
    }
  }, [cancelBottomScroll, ownedSourceMessage, hydrating, showAllHistory, reducedMotion]);
  const firstHistoricalTurnId = historicalTurns[0]?.id;
  const lastHistoricalTurnId = historicalTurns.at(-1)?.id;
  // TanStack includes getItemKey identity in its measurement cache key. Keep
  // that callback stable while only the streaming tail changes; otherwise a
  // long transcript rebuilds every historical row measurement on each delta.
  const getHistoricalTurnKey = useMemo(() => {
    const keys = historicalTurns.map((turn) => turn.id);
    return (index: number) => keys[index] ?? index;
  }, [conversationId, firstHistoricalTurnId, historicalTurns.length, lastHistoricalTurnId]);
  const initialVirtualOffset = useCallback(() => Math.max(
    0,
    readingState?.viewport?.scrollTop ?? historicalTurns.length * (ESTIMATED_TURN_HEIGHT + ESTIMATED_TURN_GAP)
      - INITIAL_VIRTUAL_VIEWPORT_HEIGHT,
  ), [firstHistoricalTurnId, historicalTurns.length, lastHistoricalTurnId, readingState]);
  const virtualListRef = useRef<HTMLDivElement>(null);
  const [virtualScrollMargin, setVirtualScrollMargin] = useState(0);
  useLayoutEffect(() => {
    if (!shouldVirtualize) {
      setVirtualScrollMargin((current) => current === 0 ? current : 0);
      return;
    }
    const list = virtualListRef.current;
    const scrollElement = ref.current;
    if (!list || !scrollElement) return;
    const listRect = list.getBoundingClientRect();
    const scrollRect = scrollElement.getBoundingClientRect();
    const next = Math.max(0, Math.round(listRect.top - scrollRect.top + scrollElement.scrollTop));
    setVirtualScrollMargin((current) => current === next ? current : next);
  }, [hiddenTurnCount, shouldVirtualize]);
  useEffect(() => {
    const syncSelectedTurns = () => {
      const nextIds = collectSelectedTurnIds(contentRef.current);
      setRetainedSelection((current) => (
        current.conversationId === conversationId
        && current.turnIds.length === nextIds.length
        && current.turnIds.every((id, index) => id === nextIds[index])
          ? current
          : { conversationId, turnIds: nextIds }
      ));
    };
    syncSelectedTurns();
    document.addEventListener("selectionchange", syncSelectedTurns);
    return () => document.removeEventListener("selectionchange", syncSelectedTurns);
  }, [conversationId, previewConversationId]);

  const retainedHistoricalIndexes = useMemo(() => {
    if (!shouldVirtualize) return EMPTY_TURN_INDEXES;
    const retainedSet = retainedSelection.conversationId === conversationId && retainedSelection.turnIds.length > 0
      ? new Set(retainedSelection.turnIds)
      : null;
    const anchorTurnId = pendingSearchAnchor && pendingSearchAnchor.conversationId === conversationId
      ? pendingSearchAnchor.turnId
      : null;
    if (!retainedSet && !anchorTurnId) return EMPTY_TURN_INDEXES;
    const indexes = new Set<number>();
    for (let index = 0; index < historicalTurns.length; index += 1) {
      const turnId = historicalTurns[index].id;
      if (retainedSet?.has(turnId)) {
        indexes.add(index);
      }
      if (anchorTurnId && turnId === anchorTurnId) {
        for (let neighbor = Math.max(0, index - 1); neighbor <= Math.min(historicalTurns.length - 1, index + 1); neighbor += 1) {
          indexes.add(neighbor);
        }
      }
    }
    return indexes.size > 0 ? Array.from(indexes).sort((a, b) => a - b) : EMPTY_TURN_INDEXES;
  }, [conversationId, historicalTurns, pendingSearchAnchor, retainedSelection, shouldVirtualize]);

  const navigationIndex = useMemo(() => navigationReveal
    ? historicalTurns.findIndex(turn => containsNavigationMessage(turn, navigationReveal.id))
    : -1, [navigationReveal, historicalTurns]);
  const navigationRows = navigationReveal
    ? Math.max(1, Math.ceil(navigationReveal.viewport / (ESTIMATED_TURN_HEIGHT + ESTIMATED_TURN_GAP))) : 0;
  const historicalRangeExtractor = useMemo(() => {
    if (navigationIndex < 0 && !retainedHistoricalIndexes.length) return defaultRangeExtractor;
    return (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      // The 10px inset exposes the preceding row. Mount it and the destination
      // viewport together so the prompt formats can settle in one batch.
      const destination = navigationIndex < 0 ? range : {
        ...range,
        startIndex: Math.max(0, navigationIndex - 1),
        endIndex: Math.min(range.count - 1, navigationIndex + navigationRows - 1),
      };
      return mergeVirtualIndexes(defaultRangeExtractor(destination), retainedHistoricalIndexes, range.count);
    };
  }, [navigationIndex, navigationRows, retainedHistoricalIndexes]);

  const turnVirtualizer = useVirtualizer({
    enabled: shouldVirtualize,
    count: shouldVirtualize ? historicalTurns.length : 0,
    getScrollElement,
    observeElementOffset: observeMessageListOffset,
    scrollToFn: (offset, options, instance) => {
      // During a reveal or live follow, the destination owns positioning. A
      // virtual row correction can otherwise look like a user scrolling up
      // before the content resize observer snaps to the new bottom.
      if (options.adjustments !== undefined && (navigationIndex >= 0
        || (isNearBottom.current && !followPausedRef.current))) return;
      elementScroll(offset, options, instance);
    },
    estimateSize: estimateHistoricalTurnHeight,
    getItemKey: getHistoricalTurnKey,
    rangeExtractor: historicalRangeExtractor,
    overscan: 3,
    gap: ESTIMATED_TURN_GAP,
    scrollMargin: virtualScrollMargin,
    initialRect: { width: 0, height: INITIAL_VIRTUAL_VIEWPORT_HEIGHT },
    initialOffset: initialVirtualOffset,
    initialMeasurementsCache: readingState?.viewport?.measurements,
  });
  const virtualRows = shouldVirtualize ? turnVirtualizer.getVirtualItems() : [];
  const hasVirtualTurnsBelow = (virtualRows.at(-1)?.index ?? -1) < historicalTurns.length - 1;
  const readSearchAnchor = useCallback((recordHeights: boolean): SearchCloseAnchor | null => {
    const scrollEl = ref.current;
    const contentEl = contentRef.current;
    if (!scrollEl || !contentEl) return null;
    const ownerId = renderedConversationIdRef.current ?? null;
    if (recordHeights) {
      for (const element of contentEl.querySelectorAll<HTMLElement>("[data-turn-id]")) {
        const tid = element.dataset.turnId;
        if (!tid) continue;
        const height = element.getBoundingClientRect().height;
        if (height > 0) measuredTurnHeightsRef.current.set(tid, height);
      }
    }
    const scrollRect = scrollEl.getBoundingClientRect();
    const hasLayout = scrollRect.height > 0;
    const activeMark = findActiveSearchMark(contentEl);
    if (activeMark) {
      const { turnElement, messageElement } = findContainingTurnAndMessage(activeMark, contentEl);
      const turnId = turnElement?.dataset.turnId;
      if (turnElement && turnId) {
        const markRect = activeMark.getBoundingClientRect();
        const matchInViewport = !hasLayout || markRect.height <= 0
          || (markRect.bottom >= scrollRect.top - 40 && markRect.top <= scrollRect.bottom + 40);
        if (!userScrolledSinceMatchRef.current || matchInViewport) {
          const turnRect = turnElement.getBoundingClientRect();
          const messageRect = messageElement?.getBoundingClientRect();
          const turnIndex = turnsRef.current.findIndex((turn) => turn.id === turnId);
          return {
            conversationId: ownerId,
            turnId,
            messageId: messageElement?.dataset.messageId ?? null,
            messageTarget: messageElement ? describeMessageAnchorTarget(messageElement, turnElement) : null,
            markHeight: hasLayout && markRect.height > 0 ? markRect.height : 16,
            viewportOffset: hasLayout && markRect.height > 0
              ? Math.max(0, Math.min(Math.max(0, scrollRect.height - 24), markRect.top - scrollRect.top))
              : 0,
            offsetWithinTurn: hasLayout && turnRect.height > 0
              ? Math.max(0, markRect.top - turnRect.top)
              : 0,
            offsetWithinMessage: hasLayout && messageRect && messageRect.height > 0 && markRect.height > 0
              ? Math.max(0, markRect.top - messageRect.top)
              : 0,
            needsAllHistory: turnIndex >= 0 && turnIndex < turnsRef.current.length - RECENT_TURN_WINDOW,
            fromActiveMatch: true,
          };
        }
      }
    }
    if (isNearBottom.current && (!hasLayout || scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 80)) {
      return null;
    }
    for (const element of contentEl.querySelectorAll<HTMLElement>("[data-turn-id]")) {
      const tid = element.dataset.turnId;
      if (!tid) continue;
      const rect = element.getBoundingClientRect();
      if (!hasLayout || rect.height <= 0 || rect.bottom <= scrollRect.top + 8) continue;
      const turnIndex = turnsRef.current.findIndex((turn) => turn.id === tid);
      return {
        conversationId: ownerId,
        turnId: tid,
        messageId: null,
        messageTarget: null,
        markHeight: 16,
        viewportOffset: Math.max(0, Math.min(Math.max(0, scrollRect.height - 24), rect.top - scrollRect.top)),
        offsetWithinTurn: Math.max(0, scrollRect.top - rect.top),
        offsetWithinMessage: 0,
        needsAllHistory: turnIndex >= 0 && turnIndex < turnsRef.current.length - RECENT_TURN_WINDOW,
        fromActiveMatch: false,
      };
    }
    return null;
  }, []);
  const activateSearchCloseAnchor = useCallback((anchor: SearchCloseAnchor | null) => {
    if (!anchor || anchor.conversationId !== renderedConversationIdRef.current) return;
    if (anchor.needsAllHistory && !visibleHistoryRef.current) {
      setShowAllHistory(true);
    }
    if (anchor.fromActiveMatch || !isNearBottom.current) {
      cancelBottomScroll();
      navigationHoldRef.current = true;
      isNearBottom.current = false;
      setIsFollowing(false);
      setShowScrollBtn(true);
    }
    if (searchAlignRafRef.current !== null) {
      cancelAnimationFrame(searchAlignRafRef.current);
      searchAlignRafRef.current = null;
    }
    measuredCloseAnchorRef.current = null;
    pendingSearchAnchorRef.current = anchor;
    setPendingSearchAnchor(anchor);
  }, [cancelBottomScroll]);
  useImperativeHandle(forwardedRef, () => ({
    captureSearchCloseAnchor: () => {
      const anchor = readSearchAnchor(true) ?? liveSearchAnchorRef.current;
      activateSearchCloseAnchor(anchor);
    },
  }), [activateSearchCloseAnchor, readSearchAnchor]);
  useLayoutEffect(() => {
    const wasActive = prevSearchActiveRef.current;
    prevSearchActiveRef.current = searchActive;
    if (searchActive && !wasActive) {
      userScrolledSinceMatchRef.current = false;
      lastSeenActiveMarkRef.current = null;
      liveSearchAnchorRef.current = null;
      cancelSearchAnchorAlignment();
      return;
    }
    if (wasActive && !searchActive) {
      if (!pendingSearchAnchorRef.current) {
        const fallback = liveSearchAnchorRef.current;
        if (fallback && fallback.conversationId === conversationId) {
          activateSearchCloseAnchor(fallback);
        }
      }
      liveSearchAnchorRef.current = null;
      lastSeenActiveMarkRef.current = null;
      userScrolledSinceMatchRef.current = false;
    }
  }, [activateSearchCloseAnchor, cancelSearchAnchorAlignment, conversationId, searchActive]);
  useEffect(() => {
    if (!searchActive) return;
    const contentEl = contentRef.current;
    if (!contentEl) return;
    const sync = () => {
      const activeMark = findActiveSearchMark(contentEl);
      if (activeMark && activeMark !== lastSeenActiveMarkRef.current) {
        lastSeenActiveMarkRef.current = activeMark;
        userScrolledSinceMatchRef.current = false;
      } else if (!activeMark) {
        lastSeenActiveMarkRef.current = null;
      }
      liveSearchAnchorRef.current = readSearchAnchor(true);
    };
    sync();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(contentEl, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-active"] });
    return () => observer.disconnect();
  }, [conversationId, readSearchAnchor, searchActive]);
  const renderedMeasurementsRef = useRef(turnVirtualizer.measurementsCache);
  useLayoutEffect(() => { renderedMeasurementsRef.current = turnVirtualizer.measurementsCache; });
  const revealNavigationItem = useCallback(async (item: ThreadNavigationItem, signal: AbortSignal) => {
    const scroll = ref.current;
    if (!scroll || signal.aborted) return null;
    const request = { id: item.id, signal, viewport: scroll.clientHeight };
    if (!visibleHistoryRef.current && !turnsRef.current.some(turn => containsNavigationMessage(turn, item.id))) {
      setShowAllHistory(true);
    }
    setNavigationReveal(request);
    try {
      // A measured turn can still be missing its prompt during an IndexedDB
      // format read. Wait for the prompt, then allow two frames for row sizes.
      return await waitForNavigationMessage(scroll, item.id, signal, 2, prompt => {
        const row = prompt.closest<HTMLElement>("[data-index]");
        const list = virtualListRef.current;
        if (!list || !row || row.parentElement !== list) return true;
        // Formatting a prompt can replace a reply-only row between the
        // ResizeObserver notification and the virtualizer's React commit.
        // Keep the reveal active until positions use the new row heights.
        for (const node of list.children) {
          if (node === row) break;
          if (!(node instanceof HTMLElement)) continue;
          const measurement = renderedMeasurementsRef.current[Number(node.dataset.index)];
          if (measurement && measurement.size !== node.offsetHeight) return false;
        }
        return true;
      });
    } finally {
      setNavigationReveal(current => current === request ? null : current);
    }
  }, []);
  const navigationTop = navigationIndex < 0 ? undefined : turnVirtualizer.measurementsCache[navigationIndex]?.start;
  useLayoutEffect(() => {
    const scroll = ref.current;
    if (!navigationReveal || !scroll || navigationTop === undefined) return;
    const { signal } = navigationReveal;
    let cancelled = false;
    // scrollToIndex schedules uncancellable retries. Follow only changes to the
    // destination's measured position, outside React's commit, until alignment.
    queueMicrotask(() => {
      if (cancelled || signal.aborted) return;
      const target = findNavigationMessage(scroll, navigationReveal.id);
      let top = navigationTop;
      if (target) {
        const bounds = scroll.getBoundingClientRect();
        const scale = scroll.offsetHeight > 0 && bounds.height > 0 ? bounds.height / scroll.offsetHeight : 1;
        top = scroll.scrollTop + (target.getBoundingClientRect().top - bounds.top) / scale;
      }
      const offset = Math.max(0, top - 10);
      if (Math.abs(scroll.scrollTop - offset) >= 0.5) {
        scroll.scrollTo({ top: offset, behavior: "instant" });
      } else if (Math.abs((turnVirtualizer.scrollOffset ?? 0) - scroll.scrollTop) > 1) {
        // A clamped first row can already be at zero without a scroll event.
        scroll.dispatchEvent(new Event("scroll"));
      }
    });
    return () => { cancelled = true; };
  }, [navigationReveal, navigationTop, turnVirtualizer]);
  // Measurements are keyed by turn id and stay valid across conversation
  // switches; discarding them here left the saved scroll offset mapping onto
  // estimated sizes when the user returned to a long conversation.
  const liveScrollSignature = useMemo(() => {
    if (!shouldShowMessages || timelineMessages.length === 0) return "empty";
    let last = timelineMessages[timelineMessages.length - 1];
    // A user input is an item in the same physical turn. Its canonical row
    // can follow the aggregate assistant, whose work/reply still grows.
    if (tailTurn) for (let index = timelineMessages.length - 1; index >= 0; index -= 1) {
      if (timelineMessages[index].id === tailTurn.id) {
        last = timelineMessages[index];
        break;
      }
    }
    const blocks = last?.blocks ?? [];
    const lastBlockRaw = blocks[blocks.length - 1];
    const lastBlock = (lastBlockRaw && typeof lastBlockRaw === "object")
      ? lastBlockRaw as unknown as Record<string, unknown>
      : undefined;
    const record = (lastBlock?.record && typeof lastBlock.record === "object")
      ? lastBlock.record as unknown as Record<string, unknown>
      : undefined;
    return [
      conversationId || "",
      timelineMessages.length,
      last?.id || "",
      last?.role || "",
      last?.content?.length || 0,
      Boolean(last?.isStreaming),
      Boolean(last?.isThinkingStreaming),
      blocks.length,
      String(lastBlock?.type || ""),
      String(lastBlock?.content || "").length,
      String(lastBlock?.status || record?.status || ""),
      String(record?.outputPreview || "").length,
      String(record?.stdoutPreview || "").length,
      String(record?.stderrPreview || "").length,
      turns.length,
      hiddenTurnCount,
    ].join("|");
  }, [conversationId, hiddenTurnCount, shouldShowMessages, timelineMessages, turns.length, tailTurn?.id]);

  const setScrollTop = useCallback((el: HTMLDivElement, top: number) => {
    cancelBottomScroll();
    programmaticScrollRef.current = true;
    el.scrollTop = top;
    lastScrollTopRef.current = el.scrollTop;
    programmaticScrollRafRef.current = requestAnimationFrame(() => {
      programmaticScrollRafRef.current = null;
      programmaticScrollRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
    });
  }, [cancelBottomScroll]);

  const followBottom = useCallback((force = false, alignTurnStart = false) => {
    if (!force && (bottomAnimationRafRef.current !== null || !isNearBottom.current || followPausedRef.current)) return;
    if (force) {
      cancelBottomScroll();
      isNearBottom.current = true;
      setIsFollowing(true);
      setShowScrollBtn(false);
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = ref.current;
      if (!el || (!force && (!isNearBottom.current || followPausedRef.current))) return;
      if (force) {
        isNearBottom.current = true;
        setIsFollowing(true);
        setShowScrollBtn(false);
      }
      // One owned snap per frame preserves upstream reading and turn alignment.
      const tail = tailRef.current;
      const top = alignTurnStart && tail
        ? el.scrollTop + tail.getBoundingClientRect().top - el.getBoundingClientRect().top
          - Number(getComputedStyle(el).paddingTop.replace("px", ""))
        : el.scrollHeight;
      setScrollTop(el, top);
    });
  }, [cancelBottomScroll, setScrollTop]);
  const startLatestTurn = useCallback(() => {
    releaseNavigation();
    cancelSearchAnchorAlignment();
    followBottom(true, true);
  }, [cancelSearchAnchorAlignment, followBottom, releaseNavigation]);
  const replyViewportHeight = useReplyViewport(ref);
  const reserveLatestReplyRef = useRef(reserveLatestReply);
  reserveLatestReplyRef.current = reserveLatestReply;
  const replyViewportHeightRef = useRef(replyViewportHeight);
  replyViewportHeightRef.current = replyViewportHeight;
  const shouldShowScrollButton = useCallback((el: HTMLDivElement) => isPastScrollBottomThreshold(
    el, reserveLatestReplyRef.current ? replyViewportHeightRef.current : 0, tailRef.current, tailContentRef.current,
  ), []);

  useLayoutEffect(() => {
    if (searchActive || !pendingSearchAnchor || pendingSearchAnchor.conversationId !== conversationId) return;
    if (pendingSearchAnchor.needsAllHistory && hiddenTurnCount > 0) {
      setShowAllHistory(true);
      return;
    }
    const scrollEl = ref.current;
    const contentEl = contentRef.current;
    if (!scrollEl || !contentEl) return;

    const historicalIndex = shouldVirtualize
      ? historicalTurns.findIndex((turn) => turn.id === pendingSearchAnchor.turnId)
      : -1;
    let cancelled = false;
    const syncVirtualizerScrollOffset = () => {
      if (!shouldVirtualize) return;
      const currentScrollTop = scrollEl.scrollTop;
      if (Math.abs((turnVirtualizer.scrollOffset ?? 0) - currentScrollTop) <= 1) return;
      const maxVirtualOffset = Math.max(
        0,
        turnVirtualizer.getTotalSize() + (turnVirtualizer.options.scrollMargin ?? 0) - scrollEl.clientHeight,
      );
      if (currentScrollTop <= maxVirtualOffset) {
        if (programmaticScrollRafRef.current !== null) {
          cancelAnimationFrame(programmaticScrollRafRef.current);
          programmaticScrollRafRef.current = null;
        }
        programmaticScrollRef.current = true;
        lastScrollTopRef.current = scrollEl.scrollTop;
        turnVirtualizer.scrollToOffset(currentScrollTop, { align: "start", behavior: "auto" });
        programmaticScrollRafRef.current = requestAnimationFrame(() => {
          programmaticScrollRafRef.current = null;
          programmaticScrollRef.current = false;
          lastScrollTopRef.current = scrollEl.scrollTop;
        });
      } else {
        const wasProgrammatic = programmaticScrollRef.current;
        programmaticScrollRef.current = true;
        scrollEl.dispatchEvent(new Event("scroll"));
        programmaticScrollRef.current = wasProgrammatic;
      }
    };
    if (shouldVirtualize && measuredCloseAnchorRef.current !== pendingSearchAnchor) {
      measuredCloseAnchorRef.current = pendingSearchAnchor;
      queueMicrotask(() => {
        if (cancelled || pendingSearchAnchorRef.current !== pendingSearchAnchor) return;
        turnVirtualizer.measure();
        syncVirtualizerScrollOffset();
      });
    }

    const alignOnce = (inLayoutEffect: boolean): "settled" | "adjust" => {
      const turnEl = Array.from(contentEl.querySelectorAll<HTMLElement>("[data-turn-id]"))
        .find((element) => element.dataset.turnId === pendingSearchAnchor.turnId);
      if (!turnEl) {
        if (!inLayoutEffect && historicalIndex >= 0) {
          turnVirtualizer.scrollToIndex(historicalIndex, { align: "start", behavior: "auto" });
        }
        return "adjust";
      }
      const scrollRect = scrollEl.getBoundingClientRect();
      if (scrollRect.height <= 0) {
        if (historicalIndex >= 0) {
          queueMicrotask(() => {
            if (!cancelled) turnVirtualizer.scrollToIndex(historicalIndex, { align: "start", behavior: "auto" });
          });
        }
        return "settled";
      }
      const turnRect = turnEl.getBoundingClientRect();
      if (turnRect.height <= 0) return "adjust";

      const msgEl = pendingSearchAnchor.messageTarget
        ? resolveMessageAnchorElement(turnEl, pendingSearchAnchor.messageTarget)
        : pendingSearchAnchor.messageId
          ? collectTurnMessageElements(turnEl, pendingSearchAnchor.messageId).at(-1) ?? null
          : null;
      const msgRect = msgEl?.getBoundingClientRect();
      const anchorPadding = Math.max(1, Math.min(24, pendingSearchAnchor.markHeight || 16));

      let currentTop: number;
      let desiredTop: number;
      if (pendingSearchAnchor.fromActiveMatch && msgRect && msgRect.height > 0) {
        const clamped = Math.min(pendingSearchAnchor.offsetWithinMessage, Math.max(0, msgRect.height - anchorPadding));
        desiredTop = pendingSearchAnchor.viewportOffset - clamped;
        currentTop = msgRect.top - scrollRect.top;
      } else {
        const clamped = Math.min(pendingSearchAnchor.offsetWithinTurn, Math.max(0, turnRect.height - anchorPadding));
        desiredTop = pendingSearchAnchor.viewportOffset - clamped;
        currentTop = turnRect.top - scrollRect.top;
      }
      const delta = currentTop - desiredTop;
      if (Math.abs(delta) > 1) {
        setScrollTop(scrollEl, Math.max(0, scrollEl.scrollTop + delta));
        setShowScrollBtn(shouldShowScrollButton(scrollEl));
        return "adjust";
      }
      setShowScrollBtn(shouldShowScrollButton(scrollEl));
      return "settled";
    };

    const finishAlignment = (inLayoutEffect = false) => {
      if (searchAlignRafRef.current !== null) {
        cancelAnimationFrame(searchAlignRafRef.current);
        searchAlignRafRef.current = null;
      }
      if (!inLayoutEffect) {
        syncVirtualizerScrollOffset();
      }
      const hasLayout = scrollEl.getBoundingClientRect().height > 0;
      if (hasLayout && pendingSearchAnchorRef.current === pendingSearchAnchor) {
        if (scrollEl.clientHeight > 0) {
          setShowScrollBtn(shouldShowScrollButton(scrollEl));
        }
        pendingSearchAnchorRef.current = null;
        setPendingSearchAnchor((current) => (current === pendingSearchAnchor ? null : current));
      }
    };

    let settledFrames = 0;
    let totalFrames = 0;
    if (alignOnce(true) === "settled") {
      settledFrames = 1;
      if (scrollEl.getBoundingClientRect().height <= 0) {
        finishAlignment(true);
        return () => {
          cancelled = true;
        };
      }
    }
    const tick = () => {
      searchAlignRafRef.current = null;
      if (cancelled || pendingSearchAnchorRef.current !== pendingSearchAnchor) return;
      totalFrames += 1;
      syncVirtualizerScrollOffset();
      if (alignOnce(false) === "settled") {
        settledFrames += 1;
        if (settledFrames >= 2) {
          finishAlignment();
          return;
        }
      } else {
        settledFrames = 0;
      }
      if (totalFrames >= 8) {
        finishAlignment();
        return;
      }
      searchAlignRafRef.current = requestAnimationFrame(tick);
    };
    searchAlignRafRef.current = requestAnimationFrame(tick);

    const virtualEl = virtualListRef.current;
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      if (cancelled || pendingSearchAnchorRef.current !== pendingSearchAnchor) return;
      settledFrames = 0;
      alignOnce(false);
    }) : null;
    resizeObserver?.observe(contentEl);
    if (virtualEl) resizeObserver?.observe(virtualEl);

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      if (searchAlignRafRef.current !== null) {
        cancelAnimationFrame(searchAlignRafRef.current);
        searchAlignRafRef.current = null;
      }
    };
  }, [conversationId, hiddenTurnCount, historicalTurns, pendingSearchAnchor, searchActive, setScrollTop, shouldShowScrollButton, shouldVirtualize, turnVirtualizer]);

  useLayoutEffect(() => {
    const el = ref.current!;
    const viewport = readingState?.viewport;
    setShowAllHistory(viewport?.showAllHistory ?? false);
    isNearBottom.current = viewport?.isFollowing ?? true;
    releaseNavigation();
    setIsFollowing(isNearBottom.current);
    setShowScrollBtn(!isNearBottom.current);
    const state = useAppStore.getState();
    const currentMessages = previewConversationId ? state.conversationMessages[previewConversationId] ?? EMPTY_MESSAGES : state.messages;
    lastRenderedMessageIdRef.current = currentMessages.at(-1)?.id ?? null;
    lastRenderedMessageCountRef.current = currentMessages.length;
    historyScrollRef.current = null;
    const frame = viewport && !viewport.isFollowing ? requestAnimationFrame(() => {
      if (!isNearBottom.current) {
        setScrollTop(el, viewport.scrollTop);
        setShowScrollBtn(shouldShowScrollButton(el));
      }
    }) : null;
    if (!viewport || viewport.isFollowing) followBottom(Boolean(previewConversationId));
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      cancelBottomScroll();
      if (readingState && !previewConversationId) readingState.viewport = {
        // React has already replaced the content before layout cleanup. A
        // shorter preview may clamp the DOM position; retain this owner's
        // last observed position instead of reading the incoming transcript.
        scrollTop: lastScrollTopRef.current,
        isFollowing: isNearBottom.current,
        showAllHistory: visibleHistoryRef.current,
        measurements: renderedMeasurementsRef.current,
      };
    };
  }, [cancelBottomScroll, readingState, followBottom, releaseNavigation, setScrollTop, previewConversationId]);

  const captureHistoryScroll = useCallback(() => {
    const el = ref.current;
    if (!el || renderedConversationIdRef.current !== conversationId) return;
    cancelBottomScroll();
    historyScrollRef.current = { conversationId, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight };
    isNearBottom.current = false;
    setIsFollowing(false);
  }, [cancelBottomScroll, conversationId]);

  const historyError = useHistoryPaginationError(conversationId);
  const historyErrorRef = useRef(historyError);
  historyErrorRef.current = historyError;

  useEffect(() => {
    if (!conversationId || !historyPage?.hasMore) {
      if (conversationId) clearHistoryPaginationError(conversationId);
    }
  }, [conversationId, historyPage?.beforeMessageId, historyPage?.hasMore]);

  const revealEarlierHistory = useCallback((options?: { manual?: boolean }) => {
    if (followPausedRef.current) return;
    if (hiddenTurnCount > 0) {
      captureHistoryScroll();
      setShowAllHistory(true);
    } else if (conversationId && historyPage?.hasMore && !historyPage.loading) {
      // Stop top-scroll/wheel request storms after a paging failure until the user explicitly retries.
      if (!options?.manual && historyErrorRef.current) return;
      if (options?.manual) clearHistoryPaginationError(conversationId);
      void loadEarlierConversationMessages(conversationId, () => {
        if (useAppStore.getState().conversationId !== conversationId) return;
        captureHistoryScroll();
        setShowAllHistory(true);
      });
    }
  }, [captureHistoryScroll, conversationId, hiddenTurnCount, historyPage]);

  useLayoutEffect(() => {
    const previous = historyScrollRef.current;
    const el = ref.current;
    if (!previous || !el) return;
    historyScrollRef.current = null;
    if (previous.conversationId !== conversationId) return;
    setScrollTop(el, previous.scrollTop + Math.max(0, el.scrollHeight - previous.scrollHeight));
    setShowScrollBtn(shouldShowScrollButton(el));
  }, [conversationId, showAllHistory, timelineMessages, setScrollTop, shouldShowScrollButton]);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    releaseNavigation();
    cancelSearchAnchorAlignment();
    cancelBottomScroll();
    setSourceMessage(null);
    el.focus({ preventScroll: true });
    isNearBottom.current = true;
    setIsFollowing(true);

    const finish = () => {
      setShowScrollBtn(false);
      setScrollTop(el, el.scrollHeight);
    };
    const viewport = el.clientHeight;
    const distance = el.scrollHeight - viewport - el.scrollTop;
    // Desktop skips traversing unmounted rows only for distant, explicit jumps.
    if (programmaticScrollBehavior(useAppStore.getState()) !== "smooth" || distance <= 24
      || (distance > 2 * viewport && el.querySelector("[data-turn-activity-spacer], [data-virtualized-turns-below]"))) {
      finish();
      return;
    }

    const startedAt = performance.now();
    programmaticScrollRef.current = true;
    const step = (now: number) => {
      const progress = Math.min(1, Math.max(0, now - startedAt) / 260);
      const bottom = el.scrollHeight - el.clientHeight;
      el.scrollTop = Math.max(0, bottom - distance * (1 - progress) ** 3);
      lastScrollTopRef.current = el.scrollTop;
      if (progress < 1 && bottom - lastScrollTopRef.current > 24) {
        setShowScrollBtn(shouldShowScrollButton(el));
        bottomAnimationRafRef.current = requestAnimationFrame(step);
        return;
      }
      bottomAnimationRafRef.current = null;
      finish();
    };
    bottomAnimationRafRef.current = requestAnimationFrame(step);
  }, [cancelBottomScroll, cancelSearchAnchorAlignment, releaseNavigation, setScrollTop, shouldShowScrollButton]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const showScrollbarBriefly = () => {
      setIsScrollbarActive(true);
      if (scrollbarFadeTimerRef.current !== null) window.clearTimeout(scrollbarFadeTimerRef.current);
      scrollbarFadeTimerRef.current = window.setTimeout(() => {
        scrollbarFadeTimerRef.current = null;
        setIsScrollbarActive(false);
      }, 700);
    };
    const onScroll = () => {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      const prev = lastScrollTopRef.current;
      lastScrollTopRef.current = el.scrollTop;
      // Ignore the scroll event fired by our own follow snap.
      if (programmaticScrollRef.current) {
        return;
      }
      showScrollbarBriefly();
      if (navigationHoldRef.current || pendingSearchAnchorRef.current !== null) {
        setShowScrollBtn(shouldShowScrollButton(el));
        return;
      }
      if (el.scrollTop <= 160) revealEarlierHistory();
      // Any user-driven upward scroll (wheel OR drag) disengages auto-follow —
      // the old 80px band yanked users back who scrolled up < 80px to read.
      if (el.scrollTop < prev - 4) {
        userScrollIntentRef.current = Date.now();
        isNearBottom.current = false;
        setIsFollowing(false);
        setShowScrollBtn(shouldShowScrollButton(el));
        return;
      }
      if (Date.now() - userScrollIntentRef.current < 200) {
        setShowScrollBtn(shouldShowScrollButton(el));
        return;
      }
      isNearBottom.current = gap < 80;
      setIsFollowing(gap < 80);
      setShowScrollBtn(shouldShowScrollButton(el));
    };
    const nestedScrollConsumesUpwardInput = (event: Event) => {
      for (const target of event.composedPath()) {
        if (target === el) break;
        if (!(target instanceof HTMLElement)) continue;
        const style = getComputedStyle(target);
        const scrollable = style.overflowY === "auto" || style.overflowY === "scroll";
        if ((scrollable || style.overflowY === "hidden")
          && (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none")) return true;
        if (scrollable && target.scrollTop > 0) return true;
      }
      return false;
    };
    const takeUserScrollControl = () => {
      releaseNavigation();
      cancelSearchAnchorAlignment();
      const pending = bottomAnimationRafRef.current !== null || scrollRafRef.current !== null;
      cancelBottomScroll();
      if (pending) {
        userScrollIntentRef.current = Date.now();
        isNearBottom.current = false;
        setIsFollowing(false);
        setShowScrollBtn(shouldShowScrollButton(el));
      }
    };
    const markUserSearchScroll = () => {
      if (!searchActiveRef.current) return;
      userScrolledSinceMatchRef.current = true;
      liveSearchAnchorRef.current = readSearchAnchor(false);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)
        || event.deltaY < 0 && nestedScrollConsumesUpwardInput(event)) return;
      takeUserScrollControl();
      markUserSearchScroll();
      showScrollbarBriefly();
      if (event.deltaY < 0) {
        userScrollIntentRef.current = Date.now();
        isNearBottom.current = false;
        setIsFollowing(false);
        setShowScrollBtn(shouldShowScrollButton(el));
        if (el.scrollTop <= 160) revealEarlierHistory();
      }
    };
    el.addEventListener("scroll", onScroll);
    el.addEventListener("wheel", onWheel, { passive: true });
    const onPointerDown = (event: PointerEvent) => {
      releaseNavigation();
      if (event.pointerType === "mouse" && event.target === el) {
        takeUserScrollControl();
        markUserSearchScroll();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      releaseNavigation();
      if (event.defaultPrevented || event.repeat) return;
      const target = event.target;
      const space = event.key === " " || event.key === "Spacebar";
      if (target instanceof HTMLElement && target !== el && (target.isContentEditable || target.closest("input, select, textarea")
        || space && target.closest('button, [role="button"]'))) return;
      if (event.key === "End" && target === el && el.ownerDocument.activeElement === el
        && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        scrollToBottom();
        return;
      }
      const upward = ["ArrowUp", "Home", "PageUp"].includes(event.key) || space && event.shiftKey;
      if (!upward && !space && !["ArrowDown", "End", "PageDown"].includes(event.key)) return;
      if (upward && nestedScrollConsumesUpwardInput(event)) return;
      takeUserScrollControl();
      markUserSearchScroll();
    };
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("keydown", onKeyDown);
      if (scrollbarFadeTimerRef.current !== null) window.clearTimeout(scrollbarFadeTimerRef.current);
    };
  }, [cancelBottomScroll, cancelSearchAnchorAlignment, readSearchAnchor, releaseNavigation, revealEarlierHistory, scrollToBottom, shouldShowScrollButton]);

  useLayoutEffect(() => {
    followBottom();
  }, [followBottom, isStreaming, liveScrollSignature, replyViewportHeight]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || isNearBottom.current || programmaticScrollRef.current || bottomAnimationRafRef.current !== null) return;
    setShowScrollBtn(shouldShowScrollButton(el));
  }, [shouldShowScrollButton, liveScrollSignature, replyViewportHeight, reserveLatestReply]);

  useLayoutEffect(() => {
    if (!shouldShowMessages) {
      lastRenderedMessageIdRef.current = messages.at(-1)?.id ?? null;
      lastRenderedMessageCountRef.current = messages.length;
      return;
    }
    const previousCount = lastRenderedMessageCountRef.current;
    const previousTailId = lastRenderedMessageIdRef.current;
    let appendedMessages = previousCount === 0 ? messages : [];
    if (messages.length > previousCount && previousTailId) {
      // A history prepend increases length without adding a new turn at the
      // tail. Walk only the new suffix instead of mistaking old users for sends.
      let previousTailIndex = messages.length - 1;
      while (previousTailIndex >= 0 && messages[previousTailIndex].id !== previousTailId) previousTailIndex -= 1;
      if (previousTailIndex >= 0) appendedMessages = messages.slice(previousTailIndex + 1);
    }
    lastRenderedMessageCountRef.current = messages.length;
    const latest = messages.at(-1);
    const latestId = latest?.id ?? null;
    const messageChanged = Boolean(latestId && latestId !== lastRenderedMessageIdRef.current);
    lastRenderedMessageIdRef.current = latestId;
    if (!messageChanged && appendedMessages.length === 0) return;
    if (appendedMessages.some((message) => message.role === "user" && !message.queueState && !message.steeredIntoMessageId
      && message.messageSource?.kind !== "scheduled_task") && !searchActive) {
      setSourceMessage(null);
      startLatestTurn();
    }
    else if (latest?.role === "assistant") followBottom();
  }, [followBottom, startLatestTurn, messages, searchActive, shouldShowMessages, ownedSourceMessage]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      followBottom();
      const el = ref.current;
      if (el && !isNearBottom.current && !programmaticScrollRef.current && bottomAnimationRafRef.current === null) {
        setShowScrollBtn(shouldShowScrollButton(el));
      }
    });
    observer.observe(content);
    if (tailContentRef.current) observer.observe(tailContentRef.current);
    return () => observer.disconnect();
  }, [followBottom, shouldShowScrollButton, tailTurn?.id]);

  useEffect(() => () => cancelBottomScroll(), [cancelBottomScroll]);

  const switchPendingPreview = Boolean(previewConversationId && !archivedReadOnly);

  return (
    <div
      data-testid="message-list-shell"
      ref={node => { if (node) node.inert = switchPendingPreview; }}
      className="relative flex-1 min-h-0 h-full flex flex-col"
      style={{ position: "relative", flex: 1, minHeight: 0, height: "100%", display: "flex", flexDirection: "column" }}
    >
      <div
        aria-hidden="true"
        hidden={!shouldShowMessages || timelineMessages.length === 0}
        className="mc-message-list-top-fade"
        data-testid="message-list-top-fade"
      />
      {visibleRevealStatus && <div role="status" className="chat-reveal-status">{visibleRevealStatus}</div>}
      <div
        ref={ref}
        data-testid="message-list-scroll"
        className={`message-list-scroll chat-scrollbar-auto-hide${isScrollbarActive ? " is-scrolling" : ""} flex-1 min-h-0 overflow-y-auto flex flex-col`}
        role="log"
        aria-label={tr("会话历史")}
        tabIndex={0}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          // TanStack owns height compensation while historical rows are
          // virtualized. Native anchoring would apply the same delta twice.
          overflowAnchor: shouldVirtualize ? "none" : undefined,
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-turn-gap)",
          overscrollBehavior: "contain",
          scrollbarGutter: "stable both-edges",
          opacity: 1,
        }}
      >
        <div
          ref={contentRef}
          className="message-list-content flex flex-col"
          data-thread-user-message-navigation-content
          data-layout-mode="code"
          style={{
            gap: "var(--space-turn-gap)",
            minHeight: "100%",
            flex: "0 0 auto",
          }}
        >
          {!shouldShowMessages || timelineMessages.length === 0 ? (
            temporaryChat ? <TemporaryChatHero /> : <EmptyState />
          ) : (
            <>
            {!previewConversationId && <ForkedFromConversationNotice />}
            {!previewConversationId && conversationId && (historyError || historyPage?.loading || historyPage?.hasMore) && (
              <div
                className="message-list-history-controls"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: "6px 12px",
                  flex: "0 0 auto",
                }}
              >
                {historyError ? (
                  <div
                    role="alert"
                    data-testid="history-load-error"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "8px",
                      padding: "6px 10px",
                      borderRadius: "8px",
                      border: "1px solid var(--border-subtle)",
                      background: "var(--surface-elevated)",
                      fontSize: "var(--text-xs)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    <span>{tr("historyPagination.loadFailed")}</span>
                    <button
                      type="button"
                      className="mc-dialog-btn"
                      data-variant="ghost"
                      data-testid="history-load-retry"
                      style={{ padding: "2px 8px", fontSize: "var(--text-xs)" }}
                      onClick={() => revealEarlierHistory({ manual: true })}
                    >
                      {tr("重试")}
                    </button>
                  </div>
                ) : historyPage?.loading ? (
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="history-load-loading"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      fontSize: "var(--text-xs)",
                      color: "var(--text-muted)",
                    }}
                  >
                    <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                    <span>{tr("historyPagination.loadingEarlier")}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="mc-dialog-btn"
                    data-variant="ghost"
                    data-testid="history-load-earlier"
                    style={{ padding: "4px 10px", fontSize: "var(--text-xs)" }}
                    onClick={() => revealEarlierHistory({ manual: true })}
                  >
                    {tr("historyPagination.loadEarlier")}
                  </button>
                )}
              </div>
            )}
            {shouldVirtualize ? (
              <div
                ref={virtualListRef}
                data-testid="virtual-turn-list"
                data-virtualized-turns-below={hasVirtualTurnsBelow || undefined}
                style={{
                  flex: "0 0 auto",
                  height: turnVirtualizer.getTotalSize(),
                  position: "relative",
                  width: "100%",
                }}
              >
                {virtualRows.map((virtualRow) => {
                  const turn = historicalTurns[virtualRow.index];
                  if (!turn) return null;
                  return (
                    <div
                      key={turn.id}
                      ref={turnVirtualizer.measureElement}
                      data-index={virtualRow.index}
                      data-turn-id={turn.id}
                      style={{
                        left: 0,
                        position: "absolute",
                        top: 0,
                        transform: `translateY(${virtualRow.start - virtualScrollMargin}px)`,
                        width: "100%",
                      }}
                    >
                      <SafeBoundary fallback={<TurnRenderFallback />}>
                        <Suspense fallback={null}>
                        <ChatTurn turn={turn} conversationId={conversationId ?? undefined} workspaceRoot={workingDirectory} readOnly={Boolean(previewConversationId)} isLatestTurn={false} onBeforeHistoryPrepend={switchPendingPreview ? undefined : captureHistoryScroll} />
                        </Suspense>
                      </SafeBoundary>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {recentTurns.map((turn) => {
              const isTail = turn === tailTurn;

              return (
                <div
                  key={turn.id}
                  data-turn-id={turn.id}
                  ref={isTail ? tailRef : undefined}
                  data-testid={isTail ? liveTurn ? "streaming-turn-tail" : "latest-turn-tail" : undefined}
                  data-reply-viewport={isTail ? reserveLatestReply ? "true" : "false" : undefined}
                  style={{
                    flex: "0 0 auto",
                    minHeight: isTail && reserveLatestReply ? replyViewportHeight : undefined,
                  }}
                >
                <div ref={isTail ? tailContentRef : undefined}>
                <SafeBoundary fallback={<TurnRenderFallback />}>
                  <Suspense fallback={null}>
                  <ChatTurn turn={turn} conversationId={conversationId ?? undefined} workspaceRoot={workingDirectory} readOnly={Boolean(previewConversationId)} isLatestTurn={isTail} onBeforeHistoryPrepend={switchPendingPreview ? undefined : captureHistoryScroll} />
                  </Suspense>
                </SafeBoundary>
                </div>
                </div>
              );
            })}
            </>
          )}
        </div>
      </div>
      {!previewConversationId && !searchActive && navigationItems.length > 0 && (
        <Suspense fallback={null}>
          <ThreadNavigation key={conversationId ?? ""} getScrollElement={getScrollElement} items={navigationItems}
            reducedMotion={reducedMotion}
            onBookmarkChange={conversationId ? changeBookmark : undefined}
            onRevealItem={revealNavigationItem} onBeforeScroll={beforeNavigationScroll} />
        </Suspense>
      )}
      <ScrollToBottomButton
        show={showScrollBtn && shouldShowMessages && timelineMessages.length > 0}
        isWorking={isStreaming}
        label={tr("回到底部")}
        title={isStreaming && !isFollowing ? tr("回到底部 · 正在回复") : tr("回到底部")}
        onClick={scrollToBottom}
        className="chat-scroll-to-bottom"
        testId="scroll-to-bottom-button"
      />
    </div>
  );
});

const EmptyState = () => {
  const { formatMessage, formatRichMessage } = useI18n();
  const workingDirectory = useAppStore((state) => {
    const conversation = state.conversations.find((item) => item.id === state.conversationId);
    return conversation?.executionCwd && !conversation.workspaceRoot && !conversation.worktreePath ? "" : state.workingDirectory;
  });
  const workspaceGit = useAppStore((state) => state.workspaceGit);
  const conversation = useAppStore((state) => state.conversations.find((item) => item.id === state.conversationId));
  const projects = useAppStore((state) => state.recentWorkspaces);
  const selectedProject = selectedWorkspaceProject(projects, conversation?.projectId, workingDirectory);
  const inventory = useProjectGitInventory(workingDirectory ? selectedProject : undefined);
  const activeGitContext = Boolean(workingDirectory && workspaceGit && !workspaceGit.error
    && workspacePathWithin(workingDirectory, workspaceGit.currentPath)
    && (workspaceGit.isGitRepo ?? Boolean(workspaceGit.branch || workspaceGit.isWorktree
      || workspaceGit.mainRepoPath || (workspaceGit.worktreeCount ?? 0) > 0)));
  const hasGitContext = Boolean(workingDirectory && (inventory.gitRepos.length > 0
    || (!selectedProject || inventory.isLocalProject) && activeGitContext));
  // 49173, 628488.t1. Each translation owns the punctuation inside the
  // project button, including the English question mark.
  const heading = workingDirectory
    ? formatRichMessage({ id: hasGitContext
      ? "home.hero.whatShouldWeBuildInSelectedProject"
      : "home.hero.whatShouldWeWorkOnInProject" }, {
      projectName: projectDisplayLabel(selectedProject, workingDirectory),
      projectSelect: children => <ProjectScopePicker key="project-select" variant="hero">{children}</ProjectScopePicker>,
    })
    : formatMessage({ id: "home.hero.noProjectWhatShouldWeBuild" });
  return (
  <div className="workbench-empty-state">
    <section className="workbench-empty-hero">
      <div className="workbench-empty-brand">
        <div className="workbench-empty-mark" aria-hidden="true">
          <HomeTaskMark />
        </div>
        <h1 className="workbench-empty-title">{heading}</h1>
      </div>
    </section>
  </div>
  );
};
