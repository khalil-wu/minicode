import { useI18n } from "../i18n";
import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Search, X } from "../lib/icons";
import { usePanelVisible } from "../shell/panelVisibility";
import { useAppStore } from "../stores";
import { programmaticScrollBehavior } from "../stores/shared-helpers";
import { loadEarlierConversationMessages, loadEarlierToolItems } from "./historyPagination";
import "./ChatSearch.css";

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
}

export const ChatSearch = forwardRef<ChatSearchHandle, ChatSearchProps>(function ChatSearch(
  { onClose, containerRef, onCompositionChange, visible = true, initialQuery },
  ref,
) {
  const { t: tr } = useI18n();
  const inputId = useId();
  const panelVisible = usePanelVisible();
  const isShown = visible && panelVisible;
  const conversationId = useAppStore((state) => state.conversationId);
  const historyPage = useAppStore((state) => conversationId ? state.conversationHistoryPages[conversationId] : undefined);
  const unloadedToolMessageId = useAppStore((state) => (
    isShown
      ? state.messages.find((message) => (message.toolPage?.remaining ?? 0) > 0)?.id
      : undefined
  ));
  const [loadingTools, setLoadingTools] = useState(false);
  const [query, setQuery] = useState(() => initialQuery ?? "");
  const [matchCount, setMatchCount] = useState(0);
  const [currentIndex, setCurrentIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const highlightRecordsRef = useRef<HighlightRecord[]>([]);
  const matchGroupsRef = useRef<HTMLElement[][]>([]);
  const activeMarksRef = useRef<HTMLElement[]>([]);
  const currentIndexRef = useRef(0);
  const composingRef = useRef(false);
  const observerRef = useRef<MutationObserver | null>(null);
  const temporarilyOpenedDetailsRef = useRef<Set<HTMLDetailsElement>>(new Set());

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

    const firstMark = marks[0];
    // Expand any closed ancestor <details> containing this hit so mark and scroll are visible.
    for (const ancestor of walkAncestorsToContainer(firstMark, containerRef.current)) {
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
  }, [containerRef]);

  const collectMatches = useCallback(
    (text: string, resetSelection = true) => {
      const previousActiveIndex = Math.max(0, currentIndexRef.current - 1);
      clearHighlights();
      if (resetSelection) restoreOpenedDetails();

      if (!text || !containerRef.current) {
        currentIndexRef.current = 0;
        setMatchCount(0);
        setCurrentIndex(0);
        return [];
      }

      const { streams, roots } = searchTextStreams(containerRef.current);
      // Case folding can change UTF-16 length (for example İ). Regex matches
      // retain original offsets, which are the offsets DOM nodes require.
      const pattern = new RegExp(text.replace(/[.*+?^\u0024{}()|[\]\\]/g, "\\$&"), "giu");

      type NodeSlice = { start: number; end: number; matchIndex: number };
      const nodeSlices = new Map<Text, NodeSlice[]>();
      const nodeOrder: Text[] = [];
      const matchGroups: HTMLElement[][] = [];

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
    [clearHighlights, containerRef, restoreOpenedDetails, selectMatch],
  );

  // Synchronous layout effect cleanup ensures highlights are restored before
  // React tears down the search bar or switches conversations.
  useLayoutEffect(() => {
    const roots = collectMatches(query);
    if (!containerRef.current || !query) {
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
  }, [query, collectMatches, clearHighlights, restoreOpenedDetails, containerRef]);

  const findNext = useCallback(
    (backwards = false) => {
      if (!query || matchCount === 0) return;
      const current = Math.max(0, currentIndex - 1);
      const next = backwards
        ? (current - 1 + matchCount) % matchCount
        : (current + 1) % matchCount;
      selectMatch(next);
    },
    [query, matchCount, currentIndex, selectMatch],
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
    if (
      composingRef.current
      || e.nativeEvent.isComposing
      || (e as unknown as { isComposing?: boolean }).isComposing
      || e.keyCode === 229
    ) {
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      findNext(e.shiftKey);
    }
  };

  const hasQuery = query.length > 0;
  const hasMoreScope = Boolean(historyPage?.hasMore || unloadedToolMessageId);
  const statusText = !hasQuery
    ? ""
    : matchCount > 0
      ? tr("{active} 个结果，共 {matches} 个结果", { active: currentIndex, matches: matchCount })
      : tr("0 个结果");

  const surface = (
    <div className="chat-search-portal" hidden={!isShown || undefined}>
      <div
        role="search"
        aria-label={tr("在对话中搜索")}
        className="chat-pane-search chat-search-surface"
        data-content-search-bar="true"
      >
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
            onClick={onClose}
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
              disabled={matchCount === 0}
              className="chat-search-nav-btn"
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => findNext(false)}
              title={tr("下一个匹配项（Enter）")}
              aria-label={tr("下一个匹配项")}
              disabled={matchCount === 0}
              className="chat-search-nav-btn"
            >
              <ArrowDown size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <span className="chat-search-status-row" data-visible={hasQuery ? "true" : "false"}>
          {statusText}
        </span>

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
