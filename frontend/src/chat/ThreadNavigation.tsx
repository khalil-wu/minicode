import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useI18n } from "../i18n";
import { BookmarkBarIcon } from "../panels/BrowserBookmarkIcons";
import { fileIcon } from "../lib/file-icons";
import {
  isEditableElementFocused,
  isModalTarget,
  isTopLevelModalOpen,
  shortcutEventWithin,
} from "../lib/shortcut-context";
import { useAppStore } from "../stores";
import { adjacentNavigationItem, groupNavigationItems, hasNavigationGutter, findNavigationMessage, keyboardNavigationTarget, keepNavigationMarkerVisible, navigationScrollBehavior, waitForNavigationMessage, type NavigationGroup, type ThreadNavigationItem } from "./thread-navigation";
import { isPlanImplementationMessage } from "./PlanImplementationPrompt";
import "./thread-navigation.css";

const THREAD_NAV_BLOCKED_TARGET_SELECTOR =
  "input,textarea,select,[contenteditable='true'],[contenteditable=''],.ProseMirror,[data-composer-input],.composer-container,[data-codex-composer],.monaco-editor,.live-markdown-editor,.xterm,[data-codex-terminal],[role='menu'],[role='listbox'],[role='dialog'],[role='alertdialog']";

function hasOpenOverlayMenuOrDialog(): boolean {
  if (typeof document === "undefined") return false;
  const overlays = document.querySelectorAll<HTMLElement>(
    "[role='menu'], [role='dialog']:not([aria-modal='false']), [role='alertdialog']:not([aria-modal='false'])",
  );
  for (const overlay of overlays) {
    if (overlay.hasAttribute("hidden") || overlay.getAttribute("aria-hidden") === "true" || overlay.getAttribute("data-state") === "closed") continue;
    if (overlay.closest("[hidden], [inert], [aria-hidden='true']")) continue;
    return true;
  }
  return false;
}

interface Props {
  getScrollElement: () => HTMLElement | null;
  items: ThreadNavigationItem[];
  reducedMotion: boolean;
  onBeforeScroll: (transaction: AbortController) => void;
  onRevealItem: (item: ThreadNavigationItem, signal: AbortSignal) => Promise<HTMLElement | null | void>;
  onBookmarkChange?: (item: ThreadNavigationItem, bookmarked: boolean) => void;
  hasPartialCoverage?: boolean;
}

interface TopicCluster {
  key: string;
  label: string;
  itemIds: string[];
}

function formatNavigationItemLabel(item: ThreadNavigationItem, implementPlanLabel: string): string {
  const raw = item.getLabel();
  return isPlanImplementationMessage(raw) ? implementPlanLabel : raw;
}

function buildTopicClusters(items: ThreadNavigationItem[], implementPlanLabel: string): TopicCluster[] {
  const clusters = new Map<string, TopicCluster>();
  for (const item of items) {
    const raw = (formatNavigationItemLabel(item, implementPlanLabel) || "").replace(/\s+/g, " ").trim();
    if (!raw) continue;
    const cleaned = raw.replace(/^[#*\-\d.\s]+/, "").trim();
    const keySource = cleaned.split(/[。！？!?.\n:：]/)[0]?.trim() || cleaned;
    const tokens = keySource.split(/\s+/).filter(Boolean);
    const label = tokens.length > 4
      ? tokens.slice(0, 4).join(" ")
      : keySource.slice(0, 22);
    const normalizedKey = label.toLocaleLowerCase();
    if (!normalizedKey) continue;
    const existing = clusters.get(normalizedKey);
    if (existing) {
      existing.itemIds.push(item.id);
    } else {
      clusters.set(normalizedKey, { key: normalizedKey, label, itemIds: [item.id] });
    }
  }
  return Array.from(clusters.values());
}

function markerRange(ids: ReadonlySet<string>, positions: ReadonlyMap<string, number>) {
  let first = positions.size;
  let last = -1;
  for (const id of ids) {
    const index = positions.get(id);
    if (index === undefined) continue;
    first = Math.min(first, index);
    last = Math.max(last, index);
  }
  return { first, last };
}

export const ThreadNavigation = memo(function ThreadNavigation(props: Props) {
  const { getScrollElement, items, reducedMotion, onBeforeScroll, onRevealItem } = props;
  const transactionRef = useRef<AbortController | null>(null);
  useEffect(() => () => { transactionRef.current?.abort(); }, []);
  const jump = useCallback(async (item: ThreadNavigationItem, behavior: ScrollBehavior, keyboard = false) => {
    transactionRef.current?.abort();
    const transaction = new AbortController();
    transactionRef.current = transaction;
    const scroll = getScrollElement();
    if (!scroll) return;
    onBeforeScroll(transaction);
    let target = findNavigationMessage(scroll, item.id);
    if (!target) {
      if (behavior === "instant" && !item.isLoaded) return;
      const revealed = await onRevealItem(item, transaction.signal);
      if (transaction.signal.aborted || revealed === null) return;
      target = revealed ?? await waitForNavigationMessage(scroll, item.id, transaction.signal);
      if (transaction.signal.aborted) return;
      if (!keyboard) behavior = "instant";
    }
    if (!target || !scroll.contains(target)) return;
    const location = keyboard ? keyboardNavigationTarget(target) : { measureElement: target, scrollElement: target };
    const scrollIntoView = () => location.scrollElement.scrollIntoView({ block: "start", behavior: navigationScrollBehavior(scroll, location.scrollElement, behavior, reducedMotion) });
    scrollIntoView();
    if (keyboard) {
      window.setTimeout(() => {
        if (transaction.signal.aborted || !scroll.isConnected || !location.measureElement.isConnected || !location.scrollElement.isConnected) return;
        if (Math.abs(location.measureElement.getBoundingClientRect().top - scroll.getBoundingClientRect().top) > 24) scrollIntoView();
      }, 350);
      return;
    }
    const bubble = target.querySelector<HTMLElement>("[data-user-message-bubble], [data-composer-attachment-pill]");
    bubble?.animate?.([
      { backgroundColor: "color-mix(in srgb, var(--text-primary) 14%, transparent)" },
      { backgroundColor: "color-mix(in srgb, var(--text-primary) 14%, transparent)", offset: .35 },
      { backgroundColor: "var(--message-user-bg)" },
    ], { duration: reducedMotion ? 0 : 1400, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
  }, [getScrollElement, onBeforeScroll, onRevealItem, reducedMotion]);
  useEffect(() => {
    const navigate = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !event.altKey || event.shiftKey || event.ctrlKey || event.metaKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
      if (
        isTopLevelModalOpen(useAppStore.getState())
        || hasOpenOverlayMenuOrDialog()
        || isModalTarget(event.target)
        || isModalTarget(document.activeElement)
        || isEditableElementFocused(event.target)
        || shortcutEventWithin(event, THREAD_NAV_BLOCKED_TARGET_SELECTOR)
      ) {
        return;
      }
      const scroll = getScrollElement();
      const owner = event.target instanceof Element ? event.target.closest(".message-list-scroll") : null;
      if (!scroll || owner && owner !== scroll) return;
      const item = adjacentNavigationItem(items, scroll, event.key === "ArrowUp" ? "previous" : "next");
      if (!item) return;
      event.preventDefault();
      void jump(item, "smooth", true);
    };
    document.addEventListener("keydown", navigate);
    return () => { document.removeEventListener("keydown", navigate); };
  }, [getScrollElement, items, jump]);
  const showFullRail = items.length >= 4;
  const showBookmarkEntry = items.length > 0 && Boolean(props.onBookmarkChange);
  return (showFullRail || showBookmarkEntry) ? <NavigationRail {...props} showMarkers={showFullRail} onJump={jump} /> : null;
});

interface MarkerGroupState extends NavigationGroup {
  bookmarked: boolean[];
}

// Buttons show position and bookmark state. Previews and jumps use the live
// item, so replacing a message need not invalidate every group in the rail.
function markerGroupState(group: NavigationGroup, items: ThreadNavigationItem[], previous?: MarkerGroupState): MarkerGroupState {
  const { key, startIndex, itemIds } = group;
  const bookmarked = (offset: number) => Boolean(items[startIndex + offset].isBookmarked);
  if (previous && previous.key === key && previous.startIndex === startIndex
    && previous.itemIds.length === itemIds.length
    && itemIds.every((id, i) => previous.itemIds[i] === id && previous.bookmarked[i] === bookmarked(i))) {
    return previous;
  }
  return { ...group, bookmarked: itemIds.map((_, i) => bookmarked(i)) };
}

function NavigationRail({ getScrollElement, items, reducedMotion, onBookmarkChange, hasPartialCoverage = false, showMarkers = true, onJump: jump }: Props & { showMarkers?: boolean; onJump: (item: ThreadNavigationItem, behavior: ScrollBehavior) => Promise<void> }) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const tooltipId = useId();
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const [currentIds, setCurrentIds] = useState(() => new Set([items.at(-1)!.id]));
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [scrubId, setScrubId] = useState<string | null>(null);
  const [topicRailOpen, setTopicRailOpen] = useState(false);
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [selectedTopicKey, setSelectedTopicKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const topicRailRef = useRef<HTMLDivElement>(null);
  // Keep refs only for current and preview markers. Scrolling must not query the full rail.
  const markerAnchors = useRef(new Map<string, HTMLButtonElement>());
  const groupRef = useRef<MarkerGroupState[]>([]);
  const committedItems = useRef(items);
  const hoveringRef = useRef(false);
  const pointerRef = useRef<{ id: number; itemId: string; target: HTMLElement } | null>(null);
  const suppressClickRef = useRef(false);
  const clickResetRef = useRef<number | null>(null);
  const itemIdsKey = useMemo(() => items.map(item => item.id).join("\0"), [items]);
  const ids = useMemo(() => itemIdsKey.split("\0"), [itemIdsKey]);
  const positions = useMemo(() => new Map(ids.map((id, index) => [id, index])), [ids]);
  const implementPlanLabel = t("是的，执行这个计划");
  const topicClusters = useMemo(() => topicRailOpen ? buildTopicClusters(items, implementPlanLabel) : [], [topicRailOpen, items, implementPlanLabel]);
  const bookmarkedCount = useMemo(() => items.filter((item) => item.isBookmarked).length, [items]);
  const activeTopic = topicClusters.find((cluster) => cluster.key === selectedTopicKey) ?? null;
  const filteredRailItems = useMemo(() => {
    let next = items;
    if (bookmarkedOnly) next = next.filter((item) => item.isBookmarked);
    if (activeTopic) {
      const idSet = new Set(activeTopic.itemIds);
      next = next.filter((item) => idSet.has(item.id));
    }
    return next;
  }, [items, bookmarkedOnly, activeTopic]);
  const layout = useMemo(() => groupNavigationItems(ids, groupRef.current), [ids]);
  const groups = useMemo(() => layout.map((group, i) => markerGroupState(group, items, groupRef.current[i])), [layout, items]);
  useLayoutEffect(() => {
    groupRef.current = groups;
    committedItems.current = items;
  }, [groups, items]);
  const previewIndex = positions.get(previewId ?? "") ?? -1;
  const previewItem = items[previewIndex];
  const targetIndex = positions.get(scrubId ?? hoverId ?? "") ?? -1;
  const currentIndexes = useMemo(() => markerRange(currentIds, positions), [currentIds, positions]);
  const currentId = ids[currentIndexes.first];

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const marker = markerAnchors.current.get(currentId);
    if (!marker || pointerRef.current) return;
    if (typeof IntersectionObserver === "undefined") {
      keepNavigationMarkerVisible(list, marker);
      return;
    }
    // Like the desktop rail, only read offsets if the marker is clipped.
    let active = true;
    const observer = new IntersectionObserver(entries => {
      observer.disconnect();
      const entry = entries.at(-1);
      if (active && entry && entry.intersectionRatio < 1 && !pointerRef.current && list.contains(marker)) {
        keepNavigationMarkerVisible(list, marker);
      }
    }, { root: list, threshold: 1 });
    observer.observe(marker);
    return () => { active = false; observer.disconnect(); };
  }, [currentId, itemIdsKey, portal]);

  useLayoutEffect(() => {
    const scroll = getScrollElement();
    const content = scroll?.querySelector<HTMLElement>("[data-thread-user-message-navigation-content]");
    if (!scroll || !content) return;
    let frame: number | null = null;
    const position = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        setPortal(hasNavigationGutter(scroll, content) ? scroll.parentElement : null);
      });
    };
    const resize = new ResizeObserver(position);
    resize.observe(scroll);
    resize.observe(content);
    const mutation = new MutationObserver(position);
    mutation.observe(scroll.firstElementChild ?? scroll, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", position);
    position();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [getScrollElement]);

  useEffect(() => {
    const scroll = getScrollElement();
    if (!scroll || typeof IntersectionObserver === "undefined") return;
    const visible = new Set<string>();
    const observed = new Map<HTMLElement, string>();
    const updateCurrent = () => {
      if (!visible.size) return;
      const { first, last } = markerRange(visible, positions);
      const next = new Set(ids.slice(first, last + 1));
      setCurrentIds(current => current.size === next.size && [...current].every(id => next.has(id)) ? current : next);
    };
    const intersection = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = observed.get(entry.target as HTMLElement);
        if (id) entry.isIntersecting ? visible.add(id) : visible.delete(id);
      }
      updateCurrent();
    }, { root: scroll, rootMargin: "-16px 0px 0px 0px" });
    const sync = () => {
      const next = new Set<HTMLElement>();
      for (const row of scroll.querySelectorAll<HTMLElement>("[data-message-id]")) {
        const id = row.dataset.messageId;
        if (!id || !positions.has(id)) continue;
        const turn = row.closest<HTMLElement>(".chat-turn");
        const target = turn && !next.has(turn) ? turn : row;
        next.add(target);
        if (!observed.has(target)) intersection.observe(target);
        observed.set(target, id);
      }
      for (const [node, id] of observed) if (!next.has(node)) {
        visible.delete(id);
        intersection.unobserve(node);
        observed.delete(node);
      }
      updateCurrent();
    };
    const mutation = new MutationObserver(entries => {
      if (entries.some(entry => [...entry.addedNodes, ...entry.removedNodes].some(node => node instanceof HTMLElement
        && (node.matches("[data-message-id]") || node.querySelector("[data-message-id]"))))) sync();
    });
    mutation.observe(scroll, { childList: true, subtree: true });
    sync();
    return () => { mutation.disconnect(); intersection.disconnect(); };
  }, [getScrollElement, ids, positions]);

  useLayoutEffect(() => {
    if (!previewItem || !portal) return;
    const position = () => {
      const marker = markerAnchors.current.get(previewItem.id);
      const preview = previewRef.current;
      if (!marker || !preview) return;
      const anchor = marker.getBoundingClientRect();
      const list = listRef.current!.getBoundingClientRect();
      if (anchor.bottom < list.top || anchor.top > list.bottom) { setPreviewId(null); return; }
      const width = preview.offsetWidth;
      const height = preview.offsetHeight;
      const dpr = window.devicePixelRatio || 1;
      const left = Math.round(Math.min(anchor.right, window.innerWidth - width - 8) * dpr) / dpr;
      const top = Math.round(Math.max(8, Math.min(anchor.top + anchor.height / 2 - height / 2, window.innerHeight - height - 8)) * dpr) / dpr;
      // Position during the mount commit so an immediate ArrowRight can focus
      // the button. An extra state update leaves it hidden until the next commit.
      preview.style.left = `${left}px`;
      preview.style.top = `${top}px`;
    };
    const resize = new ResizeObserver(position);
    if (previewRef.current) resize.observe(previewRef.current);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    position();
    return () => { resize.disconnect(); window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true); };
  }, [previewItem, portal]);

  useEffect(() => {
    if (!previewItem) return;
    const outside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !navRef.current?.contains(event.target) && !previewRef.current?.contains(event.target)) setPreviewId(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (previewRef.current?.contains(document.activeElement)) markerAnchors.current.get(previewItem.id)?.focus({ preventScroll: true });
      setPreviewId(null);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", escape); };
  }, [previewItem]);

  useEffect(() => () => {
    if (clickResetRef.current !== null) clearTimeout(clickResetRef.current);
  }, []);

  const itemAt = (list: HTMLElement, target: Element | null) => {
    const button = target?.closest<HTMLElement>("[data-thread-user-message-navigation-item-id]");
    const index = button && list.contains(button) ? positions.get(button.dataset.threadUserMessageNavigationItemId!) : undefined;
    const item = index === undefined ? null : items[index];
    return button && item ? { button, item } : null;
  };
  const endScrub = (event: PointerEvent<HTMLDivElement>) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.id !== event.pointerId) return;
    pointerRef.current = null;
    setScrubId(null);
    setHoverId(hoveringRef.current ? pointer.itemId : null);
    if (!hoveringRef.current) setPreviewId(null);
    if (pointer.target.hasPointerCapture?.(event.pointerId)) pointer.target.releasePointerCapture(event.pointerId);
    clickResetRef.current = window.setTimeout(() => { suppressClickRef.current = false; clickResetRef.current = null; }, 0);
  };

  useEffect(() => {
    if (!topicRailOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !navRef.current?.contains(event.target) && !topicRailRef.current?.contains(event.target)) {
        setTopicRailOpen(false);
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTopicRailOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onEscape);
    };
  }, [topicRailOpen]);

  const renderButton = useCallback(({ id, bookmarked, index, current, preview, scrubbing, hovered, distance }: MarkerProps) => {
    return <button key={id} type="button"
      ref={current || preview ? node => {
        if (node) markerAnchors.current.set(id, node);
        else markerAnchors.current.delete(id);
      } : undefined}
      className="thread-navigation-button" data-thread-user-message-navigation-item-id={id}
      data-scrub-target={scrubbing || undefined} data-preview-target={hovered || undefined}
      id={preview ? `${tooltipId}-marker` : undefined}
      aria-current={current ? "true" : undefined} aria-describedby={preview ? tooltipId : undefined}
      aria-keyshortcuts={onBookmarkChange ? "ArrowRight" : undefined}
      aria-label={bookmarked ? t("跳转到用户消息 {position}，已添加书签", { position: index + 1 }) : t("跳转到用户消息 {position}", { position: index + 1 })}
      onPointerEnter={() => {
        setHoverId(id);
        if (!pointerRef.current && !previewRef.current?.querySelector(":focus-visible")) setPreviewId(id);
      }}
      onFocus={() => { setPreviewId(id); }}
      onBlur={event => { if (!navRef.current?.contains(event.relatedTarget as Node) && !previewRef.current?.contains(event.relatedTarget as Node)) setPreviewId(null); }}
      onKeyDown={event => {
        if (event.key !== "ArrowRight" || !onBookmarkChange) return;
        event.preventDefault();
        // ZkIU (49173) mounts the preview before focusing it, including after Escape.
        flushSync(() => setPreviewId(id));
        previewRef.current?.querySelector<HTMLButtonElement>("button[aria-pressed]:enabled")?.focus();
      }}
      onClick={() => {
        if (suppressClickRef.current) { suppressClickRef.current = false; return; }
        const item = committedItems.current[index];
        if (item?.id !== id) return;
        setPreviewId(id);
        void jump(item, "smooth");
      }}>
      <span className="thread-navigation-marker" data-bookmarked={bookmarked || undefined}
        data-neighbor-distance={distance} />
    </button>;
  }, [jump, onBookmarkChange, t, tooltipId]);

  if (!portal) return null;
  const RailTag = showMarkers ? "nav" : "div";
  return createPortal(<RailTag ref={navRef as React.RefObject<HTMLDivElement>} className="thread-navigation-rail" aria-label={showMarkers ? t("用户消息") : undefined}
    data-reduced-motion={reducedMotion || undefined}
    data-compact-rail={!showMarkers || undefined}
    onPointerLeave={event => {
      if (pointerRef.current || previewRef.current?.contains(event.relatedTarget as Node) || previewRef.current?.contains(document.activeElement)) return;
      setPreviewId(null);
    }}>
    <button
      type="button"
      className="thread-topic-rail-trigger"
      data-testid="thread-topic-rail-trigger"
      data-active={topicRailOpen || bookmarkedOnly || Boolean(selectedTopicKey) ? "true" : undefined}
      aria-label={isEn ? "Topics and bookmarks" : "主题与书签导航"}
      aria-expanded={topicRailOpen}
      title={isEn ? "Topics & bookmarks" : "主题与回合书签"}
      onClick={() => setTopicRailOpen((open) => !open)}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M5 2.5h6a1 1 0 0 1 1 1v10L8 11l-4 2.5v-10a1 1 0 0 1 1-1Z" fill={bookmarkedCount > 0 ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.2" />
      </svg>
      {bookmarkedCount > 0 && <span className="thread-topic-rail-count">{bookmarkedCount}</span>}
    </button>
    {showMarkers && <div ref={listRef} className="thread-navigation-list" data-floating-navigation-rail-list data-thread-user-message-navigation-rail-list
      data-scrubbing={scrubId !== null || undefined}
      onPointerEnter={() => { hoveringRef.current = true; }}
      onPointerLeave={() => { hoveringRef.current = false; setHoverId(null); }}
      onPointerDownCapture={event => {
        if (event.button !== 0) return;
        const selected = itemAt(event.currentTarget, event.target instanceof Element ? event.target : null);
        if (!selected) return;
        suppressClickRef.current = false;
        hoveringRef.current = true;
        pointerRef.current = { id: event.pointerId, itemId: selected.item.id, target: selected.button };
        setScrubId(selected.item.id);
        setPreviewId(selected.item.id);
        selected.button.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={event => {
        const pointer = pointerRef.current;
        if (!pointer || pointer.id !== event.pointerId) return;
        if (event.buttons % 2 === 0) { endScrub(event); return; }
        const bounds = event.currentTarget.getBoundingClientRect();
        const selected = itemAt(event.currentTarget, document.elementFromPoint(bounds.left + bounds.width / 2, Math.max(bounds.top, Math.min(event.clientY, bounds.bottom - 1))));
        if (!selected || selected.item.id === pointer.itemId) return;
        pointerRef.current = { ...pointer, itemId: selected.item.id };
        suppressClickRef.current = true;
        setScrubId(selected.item.id);
        setPreviewId(selected.item.id);
        void jump(selected.item, "instant");
      }}
      onPointerUpCapture={endScrub} onPointerCancelCapture={endScrub} onLostPointerCapture={endScrub}>
      {groups.map(group => {
        const start = group.startIndex;
        const end = start + group.itemIds.length;
        const nearTarget = targetIndex >= 0 && targetIndex >= start - 3 && targetIndex < end + 3;
        return <MarkerGroup key={group.key} group={group} renderButton={renderButton}
          currentIds={currentIndexes.first < end && currentIndexes.last >= start ? currentIds : undefined}
          previewIndex={previewIndex >= start && previewIndex < end ? previewIndex : -1}
          targetIndex={nearTarget ? targetIndex : -1}
          scrubId={nearTarget ? scrubId : null} hoverId={nearTarget ? hoverId : null} />;
      })}
    </div>}
    {previewItem && createPortal(<div ref={previewRef} id={tooltipId} role={onBookmarkChange ? "dialog" : "tooltip"}
      aria-labelledby={onBookmarkChange ? `${tooltipId}-marker` : undefined}
      className="thread-navigation-preview" data-thread-user-message-navigation-tooltip-preview
      onPointerLeave={event => { if (!navRef.current?.contains(event.relatedTarget as Node) && !previewRef.current?.contains(document.activeElement)) setPreviewId(null); }}>
      <NavigationPreview item={previewItem} onBookmarkChange={onBookmarkChange} />
    </div>, document.body)}
    {topicRailOpen && (
      <div
        ref={topicRailRef}
        role="region"
        aria-label={isEn ? "Conversation topics and bookmarks" : "对话主题与书签"}
        className="thread-topic-rail-panel"
        data-testid="thread-topic-rail"
      >
        <div className="thread-topic-rail-header">
          <strong>{isEn ? "Topics & Bookmarks" : "主题与书签"}</strong>
          <div className="thread-topic-rail-header-actions">
            {onBookmarkChange && (
              <button
                type="button"
                className="thread-topic-rail-filter-btn"
                data-testid="thread-bookmark-filter-toggle"
                aria-pressed={bookmarkedOnly}
                onClick={() => setBookmarkedOnly((current) => !current)}
              >
                {isEn ? `Bookmarked (${bookmarkedCount})` : `仅看书签 (${bookmarkedCount})`}
              </button>
            )}
            <button
              type="button"
              className="thread-topic-rail-close-btn"
              aria-label={isEn ? "Close topic rail" : "关闭主题导航"}
              onClick={() => setTopicRailOpen(false)}
            >
              ×
            </button>
          </div>
        </div>
        {hasPartialCoverage && (
          <div className="thread-topic-rail-coverage" data-testid="thread-topic-rail-partial">
            {isEn ? "Showing loaded turns only (earlier history not loaded)." : "仅涵盖当前已加载回合（更早历史尚未加载）。"}
          </div>
        )}
        {topicClusters.length > 0 && (
          <div className="thread-topic-rail-topics" role="group" aria-label={isEn ? "Topics" : "对话主题"}>
            {topicClusters.map((cluster) => (
              <button
                key={cluster.key}
                type="button"
                className="thread-topic-rail-chip"
                aria-pressed={selectedTopicKey === cluster.key}
                onClick={() => setSelectedTopicKey((current) => current === cluster.key ? null : cluster.key)}
              >
                <span className="thread-topic-rail-chip-label">{cluster.label}</span>
                <span className="thread-topic-rail-chip-count">{cluster.itemIds.length}</span>
              </button>
            ))}
            {(selectedTopicKey || bookmarkedOnly) && (
              <button
                type="button"
                className="thread-topic-rail-clear"
                onClick={() => { setSelectedTopicKey(null); setBookmarkedOnly(false); }}
              >
                {isEn ? "Show all" : "清除筛选"}
              </button>
            )}
          </div>
        )}
        <div className="thread-topic-rail-items">
          {filteredRailItems.length === 0 ? (
            <div className="thread-topic-rail-empty" data-testid="thread-topic-rail-empty">
              {bookmarkedOnly
                ? (isEn ? "No bookmarked turns yet." : "暂无已加书签的回合。")
                : (isEn ? "No matching turns." : "暂无匹配的回合。")}
            </div>
          ) : (
            filteredRailItems.map((item) => {
              const turnNumber = positions.get(item.id)! + 1;
              return (
                <div key={item.id} className="thread-topic-rail-row" data-current={currentIds.has(item.id) || undefined}>
                  <button
                    type="button"
                    className="thread-topic-rail-jump"
                    onClick={() => {
                      void jump(item, "smooth");
                      setTopicRailOpen(false);
                    }}
                  >
                    <span className="thread-topic-rail-turn-idx">#{turnNumber}</span>
                    <span className="thread-topic-rail-turn-text">{formatNavigationItemLabel(item, implementPlanLabel) || t("（无内容）")}</span>
                  </button>
                  {onBookmarkChange && (
                    <button
                      type="button"
                      className="thread-topic-rail-bookmark-btn"
                      aria-label={item.isBookmarked ? t("移除书签") : t("为此轮添加书签")}
                      aria-pressed={item.isBookmarked === true}
                      onClick={() => onBookmarkChange(item, !item.isBookmarked)}
                    >
                      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M5 2.5h6a1 1 0 0 1 1 1v10L8 11l-4 2.5v-10a1 1 0 0 1 1-1Z" fill={item.isBookmarked ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.2" />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    )}
  </RailTag>, portal);
}

interface MarkerProps {
  id: string;
  bookmarked: boolean;
  index: number;
  current: boolean;
  preview: boolean;
  scrubbing: boolean;
  hovered: boolean;
  distance?: number;
}

// Only groups intersecting the visible range, preview or three-marker hover
// neighborhood receive new props as the user scrolls and scrubs.
const MarkerGroup = memo(function MarkerGroup({ group, currentIds, previewIndex, targetIndex, scrubId, hoverId, renderButton }: {
  group: MarkerGroupState;
  currentIds?: Set<string>;
  previewIndex: number;
  targetIndex: number;
  scrubId: string | null;
  hoverId: string | null;
  renderButton: (props: MarkerProps) => React.ReactNode;
}) {
  return <div className="thread-navigation-group" style={{ height: group.itemIds.length * 10 }}>
    {group.itemIds.map((id, offset) => {
      const index = group.startIndex + offset;
      const distance = Math.abs(index - targetIndex);
      return renderButton({
        id, bookmarked: group.bookmarked[offset], index, current: currentIds?.has(id) ?? false, preview: index === previewIndex,
        scrubbing: scrubId === id, hovered: hoverId === id,
        distance: targetIndex >= 0 && distance <= 3 ? distance : undefined,
      });
    })}
  </div>;
});

function NavigationPreview({ item, onBookmarkChange }: Pick<Props, "onBookmarkChange"> & { item: ThreadNavigationItem }) {
  const { t } = useI18n();
  const implementPlanLabel = t("是的，执行这个计划");
  const preview = useMemo(() => item.getPreview(), [item]);
  if (item.previewState === "loading") return <div role="status" className="thread-navigation-loading">{t("正在加载预览")}</div>;
  return <>
    <div className="thread-navigation-preview-title">
      <span>{item.previewState === "unavailable" ? t("预览不可用") : formatNavigationItemLabel(item, implementPlanLabel) || t("（无内容）")}</span>
      {onBookmarkChange && <button type="button" disabled={item.bookmarkId === null && !item.isBookmarked}
        aria-label={item.isBookmarked ? t("移除书签") : t("为此轮添加书签")} aria-pressed={item.isBookmarked === true}
        onClick={event => { event.stopPropagation(); onBookmarkChange(item, !item.isBookmarked); }}>
        {/* 49173 142398.211ca9dc27.js, filled bookmark. */}
        {item.isBookmarked ? <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M10.2 1.475c1.8375 0 3.325 1.4875 3.325 3.325v7.275c0 1.55-1.6875 2.525-3.0375 1.75l-2-1.15c-0.3-0.175-0.675-0.175-0.975 0l-2 1.15c-1.35 0.775-3.0375-0.2-3.0375-1.75v-7.275c0-1.8375 1.4875-3.325 3.325-3.325h4.4z" fill="currentColor" />
        </svg> : <BookmarkBarIcon />}
      </button>}
    </div>
    {preview.response && <div className="thread-navigation-preview-response">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ img: () => null, a: ({ children }) => <span>{children}</span> }}>{preview.response}</ReactMarkdown>
    </div>}
    {preview.outputs.length > 0 && <div className="thread-navigation-preview-outputs">
      {preview.outputs.slice(0, 2).map((output, index) => <span key={output.type + ":" + (output.label ?? index)}>
        {fileIcon(output.label ?? (output.type === "image" ? "image.png" : "file"), { size: 16 })}
        <span>{output.label?.split(/[\\/]/).at(-1) ?? (output.type === "image" ? t("图片") : t("文件"))}</span>
      </span>)}
      {preview.outputs.length > 2 && <span className="thread-navigation-more">+{preview.outputs.length - 2}</span>}
    </div>}
  </>;
}
