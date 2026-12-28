import { useI18n } from "../i18n";
import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, LoaderCircle, Search, X } from "../lib/icons";
import { getWebSocket } from "../hooks/useWebSocket";
import { ApiError, searchConversationOccurrences } from "../protocol/api";
import { usePanelVisible } from "../shell/panel-visibility";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useCodeSourceThemeStyle } from "../shell/code-source-theme";
import { useAppStore } from "../stores";
import type { ChatMessage } from "../stores/types";
import { browserOwnerId, readBrowserWorkbench } from "../stores/browser-workbench";
import { programmaticScrollBehavior } from "../stores/shared-helpers";
import { loadEarlierConversationMessages, loadEarlierToolItems } from "./history-pagination";
import { messageContainsItemId, resolveRevealedMessage, revealConversationMessage } from "./reveal-conversation-message";
import "./ChatSearch.css";

export const MAX_DOM_SEARCH_MATCHES = 250;
export const MAX_HISTORY_SEARCH_OCCURRENCES = 200;
const EMPTY_MESSAGES: readonly ChatMessage[] = [];

export type FindTargetScope = "chat" | "diff" | "file" | "browser";

export interface ThreadSearchOccurrence {
  turnId?: string;
  itemId?: string;
  messageId?: string;
  snippet: string;
  snippetMatchRange?: { start: number; end: number };
  turnCursor?: string;
  /** 0-based occurrence index within the same message/item. */
  matchIndex?: number;
  /** 0-based ordinal in the returned persisted-search occurrence list. */
  ordinal?: number;
}

export interface ThreadSearchOccurrencesResult {
  occurrences: ThreadSearchOccurrence[];
  nextCursor: string | null;
  capped: boolean;
}

export type ThreadSearchOccurrencesRpc = (
  method: "thread/searchOccurrences",
  params: {
    threadId: string;
    searchTerm: string;
    caseSensitive?: boolean;
    limit?: number;
    cursor?: string;
  },
) => Promise<{
  data?: Array<{
    turnId?: string;
    itemId?: string;
    messageId?: string;
    snippet?: string;
    snippetMatchRange?: { start: number; end: number };
    turnCursor?: string;
    matchIndex?: number;
  }>;
  nextCursor?: string | null;
}>;

const normalizeOccurrenceItems = (
  rawItems: ReadonlyArray<{
    turnId?: string;
    itemId?: string;
    messageId?: string;
    snippet?: string;
    snippetMatchRange?: { start: number; end: number };
    turnCursor?: string;
    matchIndex?: number;
  }>,
  limit: number,
  nextCursor: string | null,
): ThreadSearchOccurrencesResult => {
  const perItemCounters = new Map<string, number>();
  const occurrences: ThreadSearchOccurrence[] = [];
  for (const item of rawItems.slice(0, limit)) {
    const turnId = item.turnId ? String(item.turnId).trim() : undefined;
    const itemId = item.itemId ? String(item.itemId).trim() : undefined;
    const messageId = item.messageId ? String(item.messageId).trim() : undefined;
    const snippet = String(item.snippet || "").trim();
    if (!snippet || !(messageId || itemId || turnId)) continue;
    const itemKey = `${turnId ?? ""}::${itemId ?? ""}::${messageId ?? ""}`;
    const seen = perItemCounters.get(itemKey) ?? 0;
    const explicitIndex = typeof item.matchIndex === "number" && Number.isFinite(item.matchIndex) && item.matchIndex >= 0
      ? Math.floor(item.matchIndex)
      : seen;
    perItemCounters.set(itemKey, Math.max(seen + 1, explicitIndex + 1));
    occurrences.push({
      turnId,
      itemId,
      messageId,
      snippet,
      snippetMatchRange: item.snippetMatchRange,
      turnCursor: item.turnCursor,
      matchIndex: explicitIndex,
      ordinal: occurrences.length,
    });
  }
  return {
    occurrences,
    nextCursor,
    capped: Boolean(nextCursor || rawItems.length >= limit),
  };
};

export async function searchThreadOccurrences(options: {
  conversationId: string;
  query: string;
  caseSensitive?: boolean;
  limit?: number;
  cursor?: string;
  signal?: AbortSignal;
  rpc?: ThreadSearchOccurrencesRpc;
}): Promise<ThreadSearchOccurrencesResult> {
  const {
    conversationId,
    query,
    caseSensitive = false,
    limit = MAX_HISTORY_SEARCH_OCCURRENCES,
    cursor,
    signal,
    rpc,
  } = options;
  const trimmed = query.trim();
  if (!conversationId || !trimmed) {
    return { occurrences: [], nextCursor: null, capped: false };
  }
  signal?.throwIfAborted();

  if (typeof rpc === "function") {
    const response = await rpc("thread/searchOccurrences", {
      threadId: conversationId,
      searchTerm: trimmed,
      caseSensitive,
      limit,
      ...(cursor ? { cursor } : {}),
    });
    signal?.throwIfAborted();
    const rawItems = Array.isArray(response?.data) ? response.data : [];
    const nextCursor = typeof response?.nextCursor === "string" && response.nextCursor.trim()
      ? response.nextCursor.trim()
      : null;
    return normalizeOccurrenceItems(rawItems, limit, nextCursor);
  }

  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  if (!sessionId) {
    return { occurrences: [], nextCursor: null, capped: false };
  }
  const boundedLimit = Math.max(1, Math.min(Math.floor(limit), MAX_HISTORY_SEARCH_OCCURRENCES));
  const response = await searchConversationOccurrences(conversationId, {
    sessionId,
    query: trimmed,
    caseSensitive,
    cursor,
    limit: boundedLimit,
    signal,
  });
  signal?.throwIfAborted();
  return normalizeOccurrenceItems(response.data, boundedLimit, response.nextCursor);
}

type SearchSpan = { node: Text; start: number; end: number };
type SearchTextStream = { root: Node; text: string; spans: SearchSpan[]; previousBlock: Element | null };
const excludedSearchContent = "script, style, [hidden], [aria-hidden='true'], input, textarea, [contenteditable='true'], .cell-action-btn, .exec-cell-stop-button";
const searchBlock = "p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, .user-cell-bubble, .assistant-cell-content, .agent-loop-turn, .inline-diff-line";
const SHADOW_STYLE_ID = "codex-thread-find-shadow-style";
const SHADOW_MARK_CSS = `
mark[data-search-match] {
  background-color: var(--codex-chart-yellow, #ffc300);
  color: var(--text-primary, inherit);
  border-radius: 2px;
}

mark[data-search-match][data-active] {
  background-color: var(--codex-chart-orange, #fb6a22);
}
`;

function ensureShadowMarkStyle(shadowRoot: ShadowRoot) {
  if (shadowRoot.getElementById(SHADOW_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = SHADOW_STYLE_ID;
  style.textContent = SHADOW_MARK_CSS;
  shadowRoot.append(style);
}

/** DOM Ranges stay inside one tree root, in the transcript's displayed order. */
function searchTextStreams(container: HTMLElement) {
  const streams: SearchTextStream[] = [];
  const roots: Node[] = [container];
  const visit = (node: Node, block: Element | null) => {
    if (node instanceof Text) {
      // Monaco uses NBSP for displayed spaces; this keeps the UTF-16 offsets.
      const value = node.data.replaceAll("\u00a0", " ");
      if (!value) return;
      const root = node.getRootNode();
      let stream = streams.at(-1);
      if (!stream || stream.root !== root) {
        stream = { root, text: "", spans: [], previousBlock: block };
        streams.push(stream);
      }
      if (stream.spans.length > 0 && block !== stream.previousBlock) stream.text += "\n";
      stream.previousBlock = block;
      stream.spans.push({ node, start: stream.text.length, end: stream.text.length + value.length });
      stream.text += value;
      return;
    }
    let children = node.childNodes;
    if (node instanceof Element) {
      if (node.matches(excludedSearchContent)) return;
      if (node.matches(searchBlock)) block = node;
      if (node.shadowRoot) {
        ensureShadowMarkStyle(node.shadowRoot);
        roots.push(node.shadowRoot);
        children = node.shadowRoot.childNodes;
      } else if (node instanceof HTMLSlotElement) {
        for (const child of node.assignedNodes({ flatten: true })) visit(child, block);
        return;
      }
    }
    for (const child of children) visit(child, block);
  };
  visit(container, null);
  return { streams, roots };
}

function walkAncestorsToContainer(startNode: Node | null, container: HTMLElement | null): Node[] {
  const chain: Node[] = [];
  let node: Node | null = startNode;
  while (node && node !== container) {
    chain.push(node);
    if (node.parentNode) {
      node = node.parentNode;
    } else {
      const root = node.getRootNode();
      node = root instanceof ShadowRoot ? root.host : null;
    }
  }
  return chain;
}

interface DomMatchLocator {
  itemId?: string;
  messageId?: string;
  turnId?: string;
}

interface MatchDomAnchor extends DomMatchLocator {
  conversationId: string | null;
  query: string;
  matchIndex: number;
  snippet?: string;
}

function extractDomMatchLocator(mark: HTMLElement | undefined, container: HTMLElement | null): DomMatchLocator {
  if (!mark) return {};
  const locator: DomMatchLocator = {};
  for (const node of walkAncestorsToContainer(mark, container)) {
    if (!(node instanceof HTMLElement)) continue;
    if (!locator.itemId) {
      const itemId = node.dataset.itemId || node.dataset.toolCallId || node.dataset.cellId;
      if (itemId) locator.itemId = itemId;
    }
    if (!locator.messageId && node.dataset.messageId) {
      locator.messageId = node.dataset.messageId;
    }
    if (!locator.turnId && node.dataset.turnId) {
      locator.turnId = node.dataset.turnId;
    }
    if (locator.itemId && locator.messageId && locator.turnId) break;
  }
  return locator;
}

function normalizeSnippetNeedle(snippet: string | undefined): string {
  if (!snippet) return "";
  return snippet.replace(/^\.{3}\s*/, "").replace(/\s*\.{3}$/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function findDomMatchIndexForAnchor(
  matchGroups: readonly HTMLElement[][],
  container: HTMLElement | null,
  anchor: MatchDomAnchor,
  messages: readonly ChatMessage[],
): number {
  if (matchGroups.length === 0) return -1;
  const resolvedMessage = resolveRevealedMessage(
    messages,
    { messageId: anchor.messageId ?? anchor.itemId ?? anchor.turnId ?? "" },
    { messageId: anchor.messageId, turnId: anchor.turnId, itemId: anchor.itemId },
  );
  const resolvedMessageId = resolvedMessage?.id;
  const locators = matchGroups.map((marks) => extractDomMatchLocator(marks[0], container));

  let candidates: number[] = [];
  if (anchor.itemId) {
    candidates = locators
      .map((loc, idx) => (loc.itemId === anchor.itemId || loc.messageId === anchor.itemId ? idx : -1))
      .filter((idx) => idx >= 0);
  }
  if (candidates.length === 0 && (resolvedMessageId || anchor.messageId)) {
    candidates = locators
      .map((loc, idx) => (
        (resolvedMessageId && loc.messageId === resolvedMessageId)
        || (anchor.messageId && loc.messageId === anchor.messageId)
          ? idx
          : -1
      ))
      .filter((idx) => idx >= 0);
  }
  if (candidates.length === 0 && anchor.turnId) {
    candidates = locators
      .map((loc, idx) => (loc.turnId === anchor.turnId ? idx : -1))
      .filter((idx) => idx >= 0);
  }
  if (candidates.length === 0 && anchor.snippet) {
    const snippetNeedle = normalizeSnippetNeedle(anchor.snippet);
    if (snippetNeedle) {
      candidates = matchGroups
        .map((marks, idx) => {
          const mark = marks[0];
          if (!mark) return -1;
          const block = walkAncestorsToContainer(mark, container).find(
            (node): node is HTMLElement => node instanceof HTMLElement && node.matches(searchBlock),
          ) ?? mark.parentElement;
          const blockText = (block?.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          return blockText && blockText.includes(snippetNeedle) ? idx : -1;
        })
        .filter((idx) => idx >= 0);
    }
  }
  if (candidates.length === 0) return -1;
  const bounded = Math.max(0, Math.min(anchor.matchIndex, candidates.length - 1));
  return candidates[bounded];
}

function buildAnchorForDomMatch(
  matchIndex: number,
  matchGroups: readonly HTMLElement[][],
  container: HTMLElement | null,
  conversationId: string | null,
  query: string,
): MatchDomAnchor | null {
  const marks = matchGroups[matchIndex];
  if (!marks || marks.length === 0) return null;
  const loc = extractDomMatchLocator(marks[0], container);
  if (!loc.itemId && !loc.messageId && !loc.turnId) return null;
  let localOrdinal = 0;
  for (let i = 0; i < matchIndex; i += 1) {
    const prev = extractDomMatchLocator(matchGroups[i]?.[0], container);
    if (loc.itemId ? prev.itemId === loc.itemId : loc.messageId ? prev.messageId === loc.messageId : prev.turnId === loc.turnId) {
      localOrdinal += 1;
    }
  }
  return {
    conversationId,
    query,
    messageId: loc.messageId,
    turnId: loc.turnId,
    itemId: loc.itemId,
    matchIndex: localOrdinal,
  };
}

interface HighlightRecord {
  origNode: Text;
  originalData: string;
  sliceData: string | null;
  insideMark: HTMLElement | null;
  insertedNodes: Node[];
}

function createSearchMark(matchIndex: number): HTMLElement {
  const mark = document.createElement("mark");
  mark.dataset.searchMatch = "";
  mark.dataset.contentSearchMatchId = String(matchIndex);
  return mark;
}

function unwrapHighlights(records: HighlightRecord[]) {
  // Restore original Text nodes without calling parent.normalize() globally so
  // React 18 text fiber stateNodes keep exact identity and updated streaming text.
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (record.insideMark) {
      const mark = record.insideMark;
      const parent = mark.parentNode;
      if (parent && record.origNode.parentNode === mark) {
        parent.insertBefore(record.origNode, mark);
      }
      if (mark.isConnected) mark.remove();
    }
    for (const inserted of record.insertedNodes) {
      if (inserted.isConnected) inserted.parentNode?.removeChild(inserted);
    }
    if (
      record.origNode.isConnected
      && record.sliceData !== null
      && record.origNode.data === record.sliceData
    ) {
      record.origNode.data = record.originalData;
    }
  }
}

export interface ChatSearchHandle {
  focusAndSelect: () => void;
  clearHighlights: () => void;
}

interface ChatSearchProps {
  onClose: () => void;
  containerRef: React.RefObject<HTMLElement>;
  onCompositionChange?: (composing: boolean) => void;
  visible?: boolean;
  initialQuery?: string;
  /** Override owning conversation id (`null` disables thread history search, e.g. subagent detail). */
  conversationId?: string | null;
  /** Show unified Chat / Diff / File / Browser scope pills when right-pane panels are open. */
  enableTargetScopes?: boolean;
  /** Optional explicit `thread/searchOccurrences` RPC override (defaults to backend `/api/conversations/{id}/search-occurrences`). */
  searchOccurrencesRpc?: ThreadSearchOccurrencesRpc;
}

export const ChatSearch = forwardRef<ChatSearchHandle, ChatSearchProps>(function ChatSearch(
  {
    onClose,
    containerRef,
    onCompositionChange,
    visible = true,
    initialQuery,
    conversationId: propConversationId,
    enableTargetScopes = true,
    searchOccurrencesRpc,
  },
  ref,
) {
  const { t: tr } = useI18n();
  const sourceThemeStyle = useCodeSourceThemeStyle();
  const inputId = useId();
  const panelVisible = usePanelVisible();
  const isShown = visible && panelVisible;
  const storeConversationId = useAppStore((state) => state.conversationId);
  const conversationId = propConversationId !== undefined ? propConversationId : storeConversationId;
  const rightStackTab = useAppStore((state) => state.rightStackTab);
  const diffReview = useAppStore((state) => state.diffReview);
  const workspaceFileTabs = useAppStore((state) => state.workspaceFileTabs);
  const activeConversationDraftId = useAppStore((state) => state.activeConversationDraftId);
  const conversationDrafts = useAppStore((state) => state.conversationDrafts);
  const loadedMessages = useAppStore((state) => (
    conversationId && state.conversationId === conversationId
      ? state.messages
      : (conversationId ? (state.conversationMessages[conversationId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES)
  ));
  const historyPage = useAppStore((state) => conversationId ? state.conversationHistoryPages[conversationId] : undefined);
  const unloadedToolMessageId = useAppStore((state) => (
    isShown && conversationId && state.conversationId === conversationId
      ? state.messages.find((message) => (message.toolPage?.remaining ?? 0) > 0)?.id
      : undefined
  ));
  const [loadingTools, setLoadingTools] = useState(false);
  const [query, setQuery] = useState(() => initialQuery ?? "");
  const [matchCount, setMatchCount] = useState(0);
  const [capped, setCapped] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [targetScope, setTargetScope] = useState<FindTargetScope>("chat");
  const [domScopeRevision, setDomScopeRevision] = useState(0);
  const [externalMatchState, setExternalMatchState] = useState<{
    scope: "file" | "browser";
    current: number;
    total: number;
  } | null>(null);
  const activeExternalScopeRef = useRef<"file" | "browser" | null>(null);
  const [historySearching, setHistorySearching] = useState(false);
  const [rawHistoryMatches, setRawHistoryMatches] = useState<ThreadSearchOccurrence[]>([]);
  const [historyMatchesCapped, setHistoryMatchesCapped] = useState(false);
  const [historySearchError, setHistorySearchError] = useState("");
  const [activeHistoryIndex, setActiveHistoryIndex] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const historyListRef = useRef<HTMLDivElement>(null);
  const highlightRecordsRef = useRef<HighlightRecord[]>([]);
  const matchGroupsRef = useRef<HTMLElement[][]>([]);
  const activeMarksRef = useRef<HTMLElement[]>([]);
  const currentIndexRef = useRef(0);
  const activeHistoryIndexRef = useRef<number | null>(null);
  const pendingHydrationTargetRef = useRef<MatchDomAnchor | null>(null);
  const activeDomAnchorRef = useRef<MatchDomAnchor | null>(null);
  const composingRef = useRef(false);
  const observerRef = useRef<MutationObserver | null>(null);
  const temporarilyOpenedDetailsRef = useRef<Set<HTMLDetailsElement>>(new Set());

  const historyMatches = useMemo<ThreadSearchOccurrence[]>(() => {
    if (rawHistoryMatches.length === 0) return rawHistoryMatches;
    const unloadedToolIds = new Set(
      loadedMessages.filter((msg) => (msg.toolPage?.remaining ?? 0) > 0).map((msg) => msg.id),
    );
    return rawHistoryMatches.filter((item) => {
      const loadedMatch = resolveRevealedMessage(
        loadedMessages,
        { messageId: item.messageId ?? item.itemId ?? item.turnId ?? "" },
        { messageId: item.messageId, turnId: item.turnId, itemId: item.itemId },
      );
      if (!loadedMatch) return true;
      if (!unloadedToolIds.has(loadedMatch.id)) return false;
      if (item.itemId && messageContainsItemId(loadedMatch, item.itemId)) return false;
      return true;
    });
  }, [rawHistoryMatches, loadedMessages]);

  useEffect(() => {
    if (activeHistoryIndex !== null && activeHistoryIndex >= historyMatches.length) {
      activeHistoryIndexRef.current = null;
      setActiveHistoryIndex(null);
    }
  }, [activeHistoryIndex, historyMatches.length]);

  const openRightFileTab = useMemo(() => {
    if (rightStackTab.startsWith("file:")) {
      const id = rightStackTab.slice(5);
      const activeTab = workspaceFileTabs.find((tab) => tab.id === id && tab.open);
      if (activeTab) return activeTab;
    }
    return workspaceFileTabs.find((tab) => tab.open && tab.pane === "right");
  }, [rightStackTab, workspaceFileTabs]);

  useLayoutEffect(() => {
    if (!enableTargetScopes || !isShown) return;
    setDomScopeRevision((value) => value + 1);
  }, [enableTargetScopes, isShown, rightStackTab]);

  const availableScopes = useMemo<FindTargetScope[]>(() => {
    void domScopeRevision;
    if (!enableTargetScopes) return ["chat"];
    const scopes: FindTargetScope[] = ["chat"];
    const hasDiffScope = Boolean(
      rightStackTab === "diff"
      || diffReview
      || (typeof document !== "undefined" && document.querySelector(".mc-diff-panel")),
    );
    if (hasDiffScope) scopes.push("diff");
    const hasFileScope = Boolean(
      openRightFileTab
      || rightStackTab.startsWith("file:")
      || (typeof document !== "undefined" && document.querySelector(".mc-file-viewer")),
    );
    if (hasFileScope) scopes.push("file");
    const owner = browserOwnerId({
      conversationId: storeConversationId,
      activeConversationDraftId,
      conversationDrafts,
    });
    const browserSnapshot = owner ? readBrowserWorkbench(owner) : null;
    const hasBrowserScope = Boolean(
      rightStackTab === "browser"
      || (browserSnapshot?.tabs.length ?? 0) > 0
      || (typeof document !== "undefined" && document.querySelector(".mc-browser-panel, [data-panel-kind='browser']")),
    );
    if (hasBrowserScope) scopes.push("browser");
    return scopes;
  }, [
    enableTargetScopes,
    rightStackTab,
    diffReview,
    openRightFileTab,
    storeConversationId,
    activeConversationDraftId,
    conversationDrafts,
    domScopeRevision,
  ]);

  const dispatchExternalFind = useCallback(
    (scope: "file" | "browser", detail: { tabId?: string; query?: string; direction?: "next" | "prev"; close?: boolean }) => {
      if (scope === "file") {
        window.dispatchEvent(new CustomEvent("file-viewer:find", {
          detail: {
            ...(openRightFileTab?.id ? { tabId: openRightFileTab.id } : {}),
            ...detail,
            externalHost: true,
          },
        }));
      } else {
        window.dispatchEvent(new CustomEvent("browser:find", {
          detail: { ...detail, externalHost: true },
        }));
      }
    },
    [openRightFileTab?.id],
  );

  useEffect(() => {
    if (!availableScopes.includes(targetScope)) {
      if (activeExternalScopeRef.current) {
        dispatchExternalFind(activeExternalScopeRef.current, { close: true });
        activeExternalScopeRef.current = null;
      }
      setExternalMatchState(null);
      setTargetScope("chat");
    }
  }, [availableScopes, targetScope, dispatchExternalFind]);

  const resolveActiveSearchContainer = useCallback((): HTMLElement | null => {
    if (targetScope === "chat") return containerRef.current;
    if (typeof document === "undefined") return null;
    if (targetScope === "diff") return document.querySelector<HTMLElement>(".mc-diff-panel");
    // FileViewerPanel renders source inside Shadow DOM and BrowserPanel runs native
    // Chromium findInPage; both are driven via their dedicated find events, never Light DOM scan.
    return null;
  }, [containerRef, targetScope]);

  const handleSelectScope = useCallback((nextScope: FindTargetScope) => {
    if (activeExternalScopeRef.current && activeExternalScopeRef.current !== nextScope) {
      dispatchExternalFind(activeExternalScopeRef.current, { close: true });
      activeExternalScopeRef.current = null;
    }
    setExternalMatchState(null);
    setTargetScope(nextScope);
    const store = useAppStore.getState();
    if (nextScope === "diff") {
      store.setRightPanelOpen(true);
      store.setRightStackTab("diff");
      return;
    }
    if (nextScope === "file") {
      store.setRightPanelOpen(true);
      const targetTab = openRightFileTab ? `file:${openRightFileTab.id}` as const : (rightStackTab.startsWith("file:") ? rightStackTab : null);
      if (targetTab) store.setRightStackTab(targetTab);
      return;
    }
    if (nextScope === "browser") {
      store.setRightPanelOpen(true);
      store.setRightStackTab("browser");
    }
  }, [openRightFileTab, rightStackTab, dispatchExternalFind]);

  const handleClose = useCallback(() => {
    if (activeExternalScopeRef.current) {
      dispatchExternalFind(activeExternalScopeRef.current, { close: true });
      activeExternalScopeRef.current = null;
    }
    setExternalMatchState(null);
    onClose();
  }, [dispatchExternalFind, onClose]);

  useEffect(() => {
    if (!isShown) {
      if (activeExternalScopeRef.current) {
        dispatchExternalFind(activeExternalScopeRef.current, { close: true });
        activeExternalScopeRef.current = null;
      }
      return;
    }
    if (targetScope === "file" || targetScope === "browser") {
      activeExternalScopeRef.current = targetScope;
      dispatchExternalFind(targetScope, { query });
    }
  }, [isShown, targetScope, query, dispatchExternalFind]);

  useEffect(() => {
    const onFileState = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string; current?: number; total?: number }>).detail;
      if (!detail || targetScope !== "file") return;
      setExternalMatchState({
        scope: "file",
        current: typeof detail.current === "number" ? detail.current : 0,
        total: typeof detail.total === "number" ? detail.total : 0,
      });
    };
    const onBrowserState = (event: Event) => {
      const detail = (event as CustomEvent<{ matches?: number; activeMatchOrdinal?: number }>).detail;
      if (!detail || targetScope !== "browser") return;
      setExternalMatchState({
        scope: "browser",
        current: typeof detail.activeMatchOrdinal === "number" ? detail.activeMatchOrdinal : 0,
        total: typeof detail.matches === "number" ? detail.matches : 0,
      });
    };
    window.addEventListener("file-viewer:find-state", onFileState);
    window.addEventListener("browser:find-state", onBrowserState);
    return () => {
      window.removeEventListener("file-viewer:find-state", onFileState);
      window.removeEventListener("browser:find-state", onBrowserState);
    };
  }, [targetScope]);

  useEffect(() => {
    return () => {
      if (activeExternalScopeRef.current) {
        dispatchExternalFind(activeExternalScopeRef.current, { close: true });
        activeExternalScopeRef.current = null;
      }
    };
  }, [dispatchExternalFind]);

  const restoreOpenedDetails = useCallback(() => {
    for (const detail of temporarilyOpenedDetailsRef.current) {
      if (detail.isConnected) detail.open = false;
    }
    temporarilyOpenedDetailsRef.current.clear();
  }, []);

  const clearHighlights = useCallback(() => {
    for (const mark of activeMarksRef.current) {
      mark.removeAttribute("data-active");
    }
    activeMarksRef.current = [];
    matchGroupsRef.current = [];
    if (highlightRecordsRef.current.length > 0) {
      unwrapHighlights(highlightRecordsRef.current);
      highlightRecordsRef.current = [];
    }
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      focusAndSelect: () => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.select();
      },
      clearHighlights: () => {
        clearHighlights();
        restoreOpenedDetails();
      },
    }),
    [clearHighlights, restoreOpenedDetails],
  );

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    if (initialQuery) input.select();
  }, []);

  // Report composition state cleanly on unmount.
  useEffect(() => {
    return () => {
      onCompositionChange?.(false);
    };
  }, [onCompositionChange]);

  const selectMatch = useCallback((index: number, scroll = true) => {
    const marks = matchGroupsRef.current[index];
    if (!marks || marks.length === 0) return;

    for (const prev of activeMarksRef.current) {
      prev.removeAttribute("data-active");
    }
    for (const mark of marks) {
      mark.setAttribute("data-active", "");
    }
    activeMarksRef.current = marks;
    activeHistoryIndexRef.current = null;
    setActiveHistoryIndex(null);

    const firstMark = marks[0];
    // Expand any closed ancestor <details> containing this hit so mark and scroll are visible.
    const activeContainer = resolveActiveSearchContainer();
    for (const ancestor of walkAncestorsToContainer(firstMark, activeContainer)) {
      if (ancestor instanceof HTMLDetailsElement && !ancestor.open) {
        ancestor.open = true;
        temporarilyOpenedDetailsRef.current.add(ancestor);
      }
    }

    if (scroll) {
      firstMark.scrollIntoView?.({
        block: "center",
        inline: "nearest",
        behavior: programmaticScrollBehavior(useAppStore.getState()),
      });
    }
    currentIndexRef.current = index + 1;
    setCurrentIndex(index + 1);
    activeDomAnchorRef.current = buildAnchorForDomMatch(
      index,
      matchGroupsRef.current,
      activeContainer,
      conversationId ?? null,
      query,
    );
  }, [resolveActiveSearchContainer, conversationId, query]);

  const collectMatches = useCallback(
    (text: string, resetSelection = true) => {
      const previousActiveIndex = Math.max(0, currentIndexRef.current - 1);
      clearHighlights();
      if (resetSelection) restoreOpenedDetails();

      const targetContainer = resolveActiveSearchContainer();
      if (!text || !targetContainer) {
        currentIndexRef.current = 0;
        setMatchCount(0);
        setCapped(false);
        setCurrentIndex(0);
        return [];
      }

      const { streams, roots } = searchTextStreams(targetContainer);
      // Case folding can change UTF-16 length (for example İ). Regex matches
      // retain original offsets, which are the offsets DOM nodes require.
      const pattern = new RegExp(text.replace(/[.*+?^\u0024{}()|[\]\\]/g, "\\$&"), "giu");

      type NodeSlice = { start: number; end: number; matchIndex: number };
      const nodeSlices = new Map<Text, NodeSlice[]>();
      const nodeOrder: Text[] = [];
      const matchGroups: HTMLElement[][] = [];
      let isCapped = false;

      for (const { text: combined, spans } of streams) {
        let spanIndex = 0;
        for (const match of combined.matchAll(pattern)) {
          const start = match.index;
          const end = start + match[0].length;
          while (spanIndex < spans.length && start >= spans[spanIndex].end) spanIndex += 1;
          const startSpan = spans[spanIndex];
          let endSpanIndex = spanIndex;
          while (endSpanIndex < spans.length && end > spans[endSpanIndex].end) endSpanIndex += 1;
          const endSpan = spans[endSpanIndex];

          if (startSpan && endSpan && start >= startSpan.start && end > endSpan.start) {
            if (matchGroups.length >= MAX_DOM_SEARCH_MATCHES) {
              isCapped = true;
              break;
            }
            const matchIndex = matchGroups.length;
            matchGroups.push([]);
            for (let idx = spanIndex; idx <= endSpanIndex; idx += 1) {
              const span = spans[idx];
              const localStart = Math.max(0, start - span.start);
              const localEnd = Math.min(span.node.data.length, end - span.start);
              if (localEnd <= localStart) continue;
              let list = nodeSlices.get(span.node);
              if (!list) {
                list = [];
                nodeSlices.set(span.node, list);
                nodeOrder.push(span.node);
              }
              list.push({ start: localStart, end: localEnd, matchIndex });
            }
          }
          spanIndex = endSpanIndex;
        }
        if (isCapped) break;
      }

      const records: HighlightRecord[] = [];
      for (const origNode of nodeOrder) {
        const parent = origNode.parentNode;
        const slices = nodeSlices.get(origNode);
        if (!parent || !slices || slices.length === 0) continue;

        const originalData = origNode.data;
        slices.sort((a, b) => a.start - b.start);

        if (slices.length === 1 && slices[0].start === 0 && slices[0].end === originalData.length) {
          const mark = createSearchMark(slices[0].matchIndex);
          parent.insertBefore(mark, origNode);
          mark.appendChild(origNode);
          matchGroups[slices[0].matchIndex].push(mark);
          records.push({
            origNode,
            originalData,
            sliceData: null,
            insideMark: mark,
            insertedNodes: [],
          });
          continue;
        }

        // Keep origNode connected in its parent and replace one unhighlighted gap
        // directly in origNode.data so React text fiber references survive intact.
        type Piece =
          | { kind: "gap"; text: string }
          | { kind: "hit"; text: string; matchIndex: number };
        const pieces: Piece[] = [];
        let cursor = 0;
        for (const slice of slices) {
          if (slice.start > cursor) {
            pieces.push({ kind: "gap", text: originalData.slice(cursor, slice.start) });
          }
          pieces.push({
            kind: "hit",
            text: originalData.slice(slice.start, slice.end),
            matchIndex: slice.matchIndex,
          });
          cursor = slice.end;
        }
        if (cursor < originalData.length) {
          pieces.push({ kind: "gap", text: originalData.slice(cursor) });
        }

        const primaryGapIndex = pieces.findIndex((piece) => piece.kind === "gap");
        const insertedNodes: Node[] = [];
        const anchorNext = origNode.nextSibling;

        if (primaryGapIndex >= 0) {
          for (let i = 0; i < primaryGapIndex; i += 1) {
            const piece = pieces[i];
            if (piece.kind === "hit") {
              const mark = createSearchMark(piece.matchIndex);
              mark.textContent = piece.text;
              parent.insertBefore(mark, origNode);
              matchGroups[piece.matchIndex].push(mark);
              insertedNodes.push(mark);
            } else {
              const textNode = document.createTextNode(piece.text);
              parent.insertBefore(textNode, origNode);
              insertedNodes.push(textNode);
            }
          }
          const primaryGap = pieces[primaryGapIndex];
          origNode.data = primaryGap.text;
          for (let i = primaryGapIndex + 1; i < pieces.length; i += 1) {
            const piece = pieces[i];
            if (piece.kind === "hit") {
              const mark = createSearchMark(piece.matchIndex);
              mark.textContent = piece.text;
              parent.insertBefore(mark, anchorNext);
              matchGroups[piece.matchIndex].push(mark);
              insertedNodes.push(mark);
            } else {
              const textNode = document.createTextNode(piece.text);
              parent.insertBefore(textNode, anchorNext);
              insertedNodes.push(textNode);
            }
          }
          records.push({
            origNode,
            originalData,
            sliceData: primaryGap.text,
            insideMark: null,
            insertedNodes,
          });
        } else {
          // Multiple adjacent hits cover 100% of origNode with zero unhighlighted gaps:
          // keep origNode inside the first mark and put remaining marks after it.
          const first = pieces[0];
          if (first.kind === "hit") {
            const firstMark = createSearchMark(first.matchIndex);
            origNode.data = first.text;
            parent.insertBefore(firstMark, origNode);
            firstMark.appendChild(origNode);
            matchGroups[first.matchIndex].push(firstMark);
            for (let i = 1; i < pieces.length; i += 1) {
              const piece = pieces[i];
              if (piece.kind === "hit") {
                const mark = createSearchMark(piece.matchIndex);
                mark.textContent = piece.text;
                parent.insertBefore(mark, anchorNext);
                matchGroups[piece.matchIndex].push(mark);
                insertedNodes.push(mark);
              }
            }
            records.push({
              origNode,
              originalData,
              sliceData: first.text,
              insideMark: firstMark,
              insertedNodes,
            });
          }
        }
      }

      highlightRecordsRef.current = records;
      matchGroupsRef.current = matchGroups;
      setMatchCount(matchGroups.length);
      setCapped(isCapped);

      const storeState = useAppStore.getState();
      const currentMessages = conversationId && storeState.conversationId === conversationId
        ? storeState.messages
        : (conversationId ? (storeState.conversationMessages[conversationId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES);

      const pendingTarget = pendingHydrationTargetRef.current;
      if (
        pendingTarget
        && pendingTarget.conversationId === (conversationId ?? null)
        && pendingTarget.query === text
      ) {
        const resolvedIdx = findDomMatchIndexForAnchor(matchGroups, targetContainer, pendingTarget, currentMessages);
        if (resolvedIdx >= 0) {
          pendingHydrationTargetRef.current = null;
          selectMatch(resolvedIdx, true);
          return roots;
        }
        if (activeHistoryIndexRef.current !== null) {
          currentIndexRef.current = 0;
          setCurrentIndex(0);
          return roots;
        }
      }

      if (!resetSelection && activeHistoryIndexRef.current !== null) {
        currentIndexRef.current = 0;
        setCurrentIndex(0);
        return roots;
      }

      if (!resetSelection && matchGroups.length > 0) {
        const anchor = activeDomAnchorRef.current;
        if (anchor && anchor.conversationId === (conversationId ?? null) && anchor.query === text) {
          const anchoredIdx = findDomMatchIndexForAnchor(matchGroups, targetContainer, anchor, currentMessages);
          if (anchoredIdx >= 0) {
            selectMatch(anchoredIdx, false);
            return roots;
          }
        }
      }

      if (matchGroups.length > 0) {
        const nextIndex = resetSelection
          ? 0
          : Math.min(Math.max(0, previousActiveIndex), matchGroups.length - 1);
        selectMatch(nextIndex, resetSelection);
      } else {
        currentIndexRef.current = 0;
        setCurrentIndex(0);
      }
      return roots;
    },
    [clearHighlights, resolveActiveSearchContainer, restoreOpenedDetails, selectMatch, conversationId],
  );

  // Synchronous layout effect cleanup ensures highlights are restored before
  // React tears down the search bar or switches conversations.
  useLayoutEffect(() => {
    pendingHydrationTargetRef.current = null;
    activeDomAnchorRef.current = null;
    activeHistoryIndexRef.current = null;
    setActiveHistoryIndex(null);
    const roots = collectMatches(query);
    if (!resolveActiveSearchContainer() || !query) {
      return () => {
        observerRef.current?.disconnect();
        observerRef.current = null;
        clearHighlights();
        restoreOpenedDetails();
      };
    }

    // MutationObserver does not cross ShadowRoot boundaries. Observe each
    // displayed tree and refresh that set when a disclosure mounts or unmounts.
    const observe = (nextRoots: Node[]) => {
      observer.disconnect();
      for (const root of nextRoots) {
        observer.observe(root, { childList: true, characterData: true, subtree: true });
      }
    };
    const observer = new MutationObserver(() => {
      const nextRoots = collectMatches(query, false);
      observe(nextRoots);
      observer.takeRecords();
    });
    observerRef.current = observer;
    observe(roots);
    observer.takeRecords();

    return () => {
      observer.disconnect();
      observerRef.current = null;
      clearHighlights();
      restoreOpenedDetails();
    };
  }, [query, targetScope, conversationId, collectMatches, clearHighlights, restoreOpenedDetails, resolveActiveSearchContainer]);

  // If messages hydrate into the store after a history hit was selected, re-sync
  // DOM selection so the exact target occurrence activates and stays anchored.
  useLayoutEffect(() => {
    if (targetScope !== "chat" || !query) return;
    const pending = pendingHydrationTargetRef.current;
    if (!pending || pending.conversationId !== (conversationId ?? null) || pending.query !== query) return;
    collectMatches(query, false);
  }, [loadedMessages, targetScope, conversationId, query, collectMatches]);

  // Search unloaded persisted history via backend paginated `search-occurrences`
  // endpoint (or optional RPC override) without ever eagerly loading full history into memory.
  const hasMoreScope = Boolean(targetScope === "chat" && conversationId && (historyPage?.hasMore || unloadedToolMessageId));
  useEffect(() => {
    const trimmed = query.trim();
    const hasSession = Boolean(getWebSocket()?.sessionId?.trim());
    const canSearchHistory = Boolean(
      isShown
      && targetScope === "chat"
      && conversationId
      && trimmed
      && (typeof searchOccurrencesRpc === "function" || (hasMoreScope && hasSession)),
    );
    if (!canSearchHistory) {
      setHistorySearching(false);
      setRawHistoryMatches([]);
      setHistoryMatchesCapped(false);
      setHistorySearchError("");
      activeHistoryIndexRef.current = null;
      setActiveHistoryIndex(null);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setHistorySearching(true);
      setHistorySearchError("");
      void searchThreadOccurrences({
        conversationId: conversationId!,
        query: trimmed,
        limit: MAX_HISTORY_SEARCH_OCCURRENCES,
        signal: controller.signal,
        rpc: searchOccurrencesRpc,
      })
        .then((result) => {
          if (controller.signal.aborted) return;
          setRawHistoryMatches(result.occurrences);
          setHistoryMatchesCapped(result.capped);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setRawHistoryMatches([]);
          setHistoryMatchesCapped(false);
          // When the backend endpoint is unavailable (404 / 501 / offline), stay cleanly in bounded DOM search.
          if (
            (error instanceof ApiError && (error.status === 404 || error.status === 501 || error.status === 0))
            || error instanceof TypeError
          ) {
            setHistorySearchError("");
            return;
          }
          setHistorySearchError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (!controller.signal.aborted) setHistorySearching(false);
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isShown, targetScope, conversationId, query, hasMoreScope, searchOccurrencesRpc]);

  const activateHistoryMatch = useCallback((index: number) => {
    const hit = historyMatches[index];
    if (!hit || !conversationId) return;
    for (const prev of activeMarksRef.current) {
      prev.removeAttribute("data-active");
    }
    activeMarksRef.current = [];
    currentIndexRef.current = 0;
    setCurrentIndex(0);
    activeHistoryIndexRef.current = index;
    setActiveHistoryIndex(index);
    activeDomAnchorRef.current = null;
    pendingHydrationTargetRef.current = {
      conversationId,
      query,
      messageId: hit.messageId,
      turnId: hit.turnId,
      itemId: hit.itemId,
      matchIndex: hit.matchIndex ?? 0,
      snippet: hit.snippet,
    };
    revealConversationMessage(conversationId, {
      messageId: hit.messageId,
      turnId: hit.turnId,
      itemId: hit.itemId,
      matchIndex: hit.matchIndex ?? 0,
      query: query.trim(),
      snippet: hit.snippet,
      snippetMatchRange: hit.snippetMatchRange,
      turnCursor: hit.turnCursor,
    });
    const itemBtn = historyListRef.current?.querySelector<HTMLElement>(`[data-history-hit-index="${index}"]`);
    itemBtn?.scrollIntoView?.({ block: "nearest" });
  }, [historyMatches, conversationId, query]);

  const isExternalScope = targetScope === "file" || targetScope === "browser";
  const chatHistoryCount = targetScope === "chat" ? historyMatches.length : 0;
  const activeUnifiedIndex = targetScope === "chat"
    ? (activeHistoryIndex !== null && activeHistoryIndex < chatHistoryCount
      ? activeHistoryIndex
      : (matchCount > 0 && currentIndex > 0 ? chatHistoryCount + (currentIndex - 1) : null))
    : (matchCount > 0 && currentIndex > 0 ? currentIndex - 1 : null);
  const effectiveMatchCount = isExternalScope
    ? (externalMatchState?.scope === targetScope ? externalMatchState.total : 0)
    : chatHistoryCount + matchCount;
  const effectiveCurrentIndex = isExternalScope
    ? (externalMatchState?.scope === targetScope ? externalMatchState.current : 0)
    : (activeUnifiedIndex !== null ? activeUnifiedIndex + 1 : 0);
  const effectiveCapped = isExternalScope ? false : (capped || (targetScope === "chat" && historyMatchesCapped));

  const findNext = useCallback(
    (backwards = false) => {
      if (!query) return;
      if (targetScope === "file" || targetScope === "browser") {
        dispatchExternalFind(targetScope, { query, direction: backwards ? "prev" : "next" });
        return;
      }
      if (targetScope === "chat") {
        const total = historyMatches.length + matchCount;
        if (total === 0) return;
        const nextUnified = activeUnifiedIndex === null
          ? (backwards ? total - 1 : 0)
          : backwards
            ? (activeUnifiedIndex - 1 + total) % total
            : (activeUnifiedIndex + 1) % total;
        if (nextUnified < historyMatches.length) {
          activateHistoryMatch(nextUnified);
        } else {
          pendingHydrationTargetRef.current = null;
          selectMatch(nextUnified - historyMatches.length, true);
        }
        return;
      }
      if (matchCount === 0) return;
      const current = Math.max(0, currentIndex - 1);
      const next = backwards
        ? (current - 1 + matchCount) % matchCount
        : (current + 1) % matchCount;
      selectMatch(next);
    },
    [query, targetScope, dispatchExternalFind, historyMatches.length, matchCount, activeUnifiedIndex, activateHistoryMatch, currentIndex, selectMatch],
  );

  useEffect(() => {
    const next = () => findNext();
    const previous = () => findNext(true);
    window.addEventListener("chat:find-next", next);
    window.addEventListener("chat:find-previous", previous);
    return () => {
      window.removeEventListener("chat:find-next", next);
      window.removeEventListener("chat:find-previous", previous);
    };
  }, [findNext]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (composingRef.current || isImeComposingEvent(e)) {
      if (e.key === "Escape") e.stopPropagation();
      return;
    }
    if (e.defaultPrevented) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      handleClose();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      findNext(e.shiftKey);
    }
  };

  const hasQuery = query.length > 0;
  const statusText = !hasQuery
    ? ""
    : effectiveMatchCount > 0
      ? effectiveCapped
        ? tr("chatSearch.resultsCapped", { active: effectiveCurrentIndex, matches: effectiveMatchCount })
        : tr("{active} 个结果，共 {matches} 个结果", { active: effectiveCurrentIndex, matches: effectiveMatchCount })
      : tr("0 个结果");

  const scopeLabel = (scope: FindTargetScope): string => {
    switch (scope) {
      case "chat":
        return tr("chatSearch.scopeChat");
      case "diff":
        return tr("chatSearch.scopeDiff");
      case "file":
        return tr("chatSearch.scopeFile");
      case "browser":
        return tr("chatSearch.scopeBrowser");
    }
  };

  const surface = (
    <div className="chat-search-portal" hidden={!isShown || undefined}
      data-source-code-theme={sourceThemeStyle ? "true" : undefined} style={sourceThemeStyle}>
      <div
        role="search"
        aria-label={tr("在对话中搜索")}
        className="chat-pane-search chat-search-surface"
        data-content-search-bar="true"
        data-search-scope={targetScope}
        data-has-scopes={availableScopes.length > 1 ? "true" : undefined}
      >
        {availableScopes.length > 1 && (
          <div className="chat-search-target-tabs" role="tablist" aria-label={tr("chatSearch.scopeSelector")}>
            {availableScopes.map((scope) => (
              <button
                key={scope}
                type="button"
                role="tab"
                aria-selected={targetScope === scope}
                data-search-scope-pill={scope}
                className="chat-search-target-pill"
                onClick={() => handleSelectScope(scope)}
              >
                {scopeLabel(scope)}
              </button>
            ))}
          </div>
        )}
        <div className="chat-search-input-row">
          <Search size={16} aria-hidden="true" className="chat-search-icon" />
          <label className="sr-only" htmlFor={inputId}>
            {tr("搜索对话内容")}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
              onCompositionChange?.(true);
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              onCompositionChange?.(false);
            }}
            onKeyDown={handleKeyDown}
            placeholder={tr("在对话中搜索…")}
            aria-label={tr("搜索对话内容")}
            data-codex-find-input="true"
            className="chat-search-input"
          />
        </div>

        <div className="chat-search-close-row">
          <div className="chat-search-divider" aria-hidden="true" />
          <button
            type="button"
            onClick={handleClose}
            title={tr("关闭搜索（Escape）")}
            aria-label={tr("关闭搜索")}
            className="chat-search-close-btn"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="chat-search-nav-row" data-visible={hasQuery ? "true" : "false"}>
          <div className="chat-search-nav-buttons">
            <button
              type="button"
              onClick={() => findNext(true)}
              title={tr("上一个匹配项（Shift + Enter）")}
              aria-label={tr("上一个匹配项")}
              disabled={effectiveMatchCount === 0}
              className="chat-search-nav-btn"
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => findNext(false)}
              title={tr("下一个匹配项（Enter）")}
              aria-label={tr("下一个匹配项")}
              disabled={effectiveMatchCount === 0}
              className="chat-search-nav-btn"
            >
              <ArrowDown size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <span
          className="chat-search-status-row"
          data-visible={hasQuery ? "true" : "false"}
          data-capped={effectiveCapped ? "true" : undefined}
        >
          {statusText}
        </span>

        {targetScope === "chat" && hasQuery && (historySearching || historyMatches.length > 0 || historySearchError) && (
          <div className="chat-search-history-results" data-testid="chat-search-history-results">
            <div className="chat-search-history-header">
              {historySearching ? (
                <span className="chat-search-history-status">
                  <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
                  {tr("chatSearch.searchingHistory")}
                </span>
              ) : historySearchError ? (
                <span className="chat-search-history-error" role="alert">{historySearchError}</span>
              ) : (
                <span className="chat-search-history-status">
                  {historyMatchesCapped
                    ? tr("chatSearch.historyMatchesCapped", { count: historyMatches.length })
                    : tr("chatSearch.historyMatches", { count: historyMatches.length })}
                </span>
              )}
            </div>
            {historyMatches.length > 0 && conversationId && (
              <div ref={historyListRef} className="chat-search-history-list" role="list">
                {historyMatches.map((hit, idx) => {
                  const isActive = activeHistoryIndex === idx;
                  return (
                    <button
                      key={`${hit.messageId ?? hit.turnId ?? "hit"}-${hit.itemId ?? "item"}-${hit.matchIndex ?? idx}-${idx}`}
                      type="button"
                      role="listitem"
                      className="chat-search-history-hit"
                      data-history-hit-index={idx}
                      data-active={isActive ? "true" : undefined}
                      aria-current={isActive ? "true" : undefined}
                      style={isActive ? { background: "var(--surface-active, var(--surface-hover))", fontWeight: 500 } : undefined}
                      onClick={() => activateHistoryMatch(idx)}
                    >
                      <span className="chat-search-history-snippet">{hit.snippet}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {hasMoreScope && (
          <div className="chat-search-scope">
            <span>
              {tr("搜索已加载的正文与工具记录")}
              {tr(" · 还有更早历史未检索")}
            </span>
            {historyPage?.hasMore && conversationId && (
              <button
                type="button"
                disabled={historyPage.loading}
                onClick={() => void loadEarlierConversationMessages(conversationId)}
                className="chat-search-scope-btn"
              >
                {historyPage.loading ? tr("正在加载…") : tr("载入更早历史继续搜索")}
              </button>
            )}
            {unloadedToolMessageId && conversationId && (
              <button
                type="button"
                disabled={loadingTools}
                onClick={() => {
                  setLoadingTools(true);
                  void loadEarlierToolItems(conversationId, unloadedToolMessageId).finally(() => setLoadingTools(false));
                }}
                className="chat-search-scope-btn"
              >
                {loadingTools ? tr("正在加载…") : tr("载入更早工具记录")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return typeof document === "undefined" ? surface : createPortal(surface, document.body);
});
