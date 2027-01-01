import { useI18n } from "../i18n";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FocusEvent, Ref, SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import type { DraggableAttributes } from "@dnd-kit/core";
import { Folder, GitBranch, Globe, Laptop, Mic, RotateCcw } from "../lib/icons";
import type { ConversationMeta } from "../stores/types";
import { useAppStore } from "../stores";
import { desktop } from "../desktop/runtime";
import { SessionArchiveIcon, SessionPinIcon } from "./SessionRowActionIcons";
import { ChatBubbleEllipsis, InfoCircleIcon, LoadingIndicator } from "../lib/codex-source-icons";
import { Tip } from "../components/Tooltip";
import { ProjectMarkerIcon } from "../components/ProjectMarker";
import type { ProjectAppearance } from "../lib/project-appearance";
import { ThreadPullRequestBadge, type LinkedPullRequest, type PullRequestProjection } from "./ThreadPullRequestBadge";
import { IconAction, ConversationMenu } from "./sidebar-components";
import type { SelectedChatMenu } from "./ConversationMenu";
import { canOpenThreadWindow, openThreadWindow, threadWindowModifier } from "./thread-window-actions";
import { SidebarMarqueeText } from "./SidebarMarqueeText";
import { isNewChatPlaceholder } from "./conversation-title";
import { SidebarThreadSelection, writeThreadDragData } from "./sidebar-thread-drag";
import { canUpdateThreadReadState } from "../chat/thread-read-state";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import {
  sessionRowStyle,
  sessionMainButtonStyle,
  sessionTitleStyle,
  renameInputStyle,
} from "./sidebar-styles";

export type SessionRowWaitingKind = "approval" | "input" | "review";

export type SessionRowProps = {
  conversation: ConversationMeta;
  rowId?: string;
  recentRow?: boolean;
  sessionStatus: "running" | "waiting" | "idle" | "error";
  active: boolean;
  deleting?: boolean;
  archivePreview?: boolean;
  onOpenArchived?: (conversation: ConversationMeta) => void;
  menuOpen: boolean;
  renaming: boolean;
  renameValue: string;
  waitingLabel: string | null;
  waitingKind?: SessionRowWaitingKind | null;
  waitingProgress?: number | null;
  hasError?: boolean;
  hasDotUnread?: boolean;
  dictationPhase?: "recording" | "transcribing" | "error" | null;
  onSwitch: (id: string, rowId: string) => void;
  onSetMenuFor: (id: string | null) => void;
  getSelectedMenu?: (ids: string[], target: ConversationMeta) => SelectedChatMenu | undefined;
  onStartRename: (id: string, title: string, rowId?: string) => void;
  onInlineRename?: (id: string, title: string) => void | Promise<void>;
  onRenameFromMenu?: (id: string, title: string, rowId?: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onSetRenameValue: (value: string) => void;
  onArchive: (id: string, archived: boolean) => void;
  onFork?: (id: string, target?: "worktree") => void;
  onDelete?: (id: string) => void;
  onCopyLink: (id: string) => void;
  onCopyMarkdown: (id: string) => void;
  onHandoff: (id: string, target: "local" | "worktree") => void;
  onCopy: (path?: string) => void;
  onPin?: (id: string, pinned: boolean) => void;
  onReadState: (id: string, hasUnreadTurn: boolean, expectedRevision?: string) => void;
  onProjectChange: (id: string, projectId: string) => void;
  currentProject: string;
  projectName?: string;
  projectAppearance?: ProjectAppearance | null;
  projectOptions: { id: string; name: string }[];
  sectionOptions?: { id: string; name: string }[];
  currentSection?: string;
  onRemoveFromSection?: () => void;
  onSectionChange?: (id: string, sectionId: string | null) => void;
  onNewSection?: (id: string) => void;
  pullRequest?: LinkedPullRequest | null;
  pullRequestStatus?: PullRequestProjection | null;
  treeDepth?: number;
  dragActivatorRef?: Ref<HTMLButtonElement>;
  dragAttributes?: DraggableAttributes;
};

const HOVER_CARD_OPEN_DELAY_MS = 350;
const HOVER_CARD_CLOSE_DELAY_MS = 150;
const HOVER_CARD_WIDTH = 320;
const HOVER_CARD_MARGIN = 8;

// Let the action tooltip see clicks and pointer presses before stopping them
// at the rail, so the sortable row never takes ownership of those presses.
const stopActionEvent = (event: SyntheticEvent) => event.stopPropagation();

// cSic.J cancels the deferred focus action for nested controls. The focused
// button retains its accessible name and remains the keyboard event target.
function handleRowFocus(event: FocusEvent<HTMLDivElement>) {
  const { currentTarget, target } = event;
  if (target !== currentTarget && currentTarget.contains(target)
      && !target.closest("[data-interactive-row-link], [data-interactive-row-button]")) event.preventDefault();
}

// cSic.y reserves min-w-[36px], min-w-14 or min-w-20 for trailing actions.
function sessionActionStyle(count: number) {
  const minimum = count >= 3 ? 80 : count === 2 ? 56 : count === 1 ? 36 : 0;
  return { "--session-trailing-width": String(minimum) + "px" };
}

function formatHoverCardTimestamp(value: string | undefined, locale: string): { short: string; full: string; iso?: string } | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    const trimmed = value.trim();
    return trimmed ? { short: trimmed, full: trimmed } : null;
  }
  const date = new Date(parsed);
  const now = new Date();
  const diffDays = Math.round(
    (new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
      - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000,
  );
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const short = new Intl.DateTimeFormat(
    locale,
    diffDays === 0
      ? { hour: "numeric", minute: "2-digit", timeZone }
      : diffDays < 0 && diffDays > -7
        ? { weekday: "short", hour: "numeric", minute: "2-digit", timeZone }
        : { month: "short", day: "numeric", timeZone },
  ).format(date);
  const full = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "short", timeZone }).format(date);
  return { short, full, iso: date.toISOString() };
}

function compactHoverSummary(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\b(?:User|Assistant)\s*:\s*/gi, "")
    .replace(/\s*\|\s*/g, " · ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactHoverPath(raw: string | undefined): string {
  if (!raw) return "";
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 2) return normalized;
  return `…/${segments.slice(-2).join("/")}`;
}

function hoverPathBasename(raw: string | undefined): string {
  if (!raw) return "";
  const segments = raw.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  return segments.at(-1) ?? "";
}

const SessionRowComponent = ({
  conversation,
  rowId,
  recentRow = false,
  sessionStatus,
  active,
  deleting,
  archivePreview = false,
  onOpenArchived,
  menuOpen,
  renaming,
  renameValue,
  waitingLabel,
  waitingKind,
  waitingProgress,
  hasError,
  hasDotUnread,
  dictationPhase,
  onSwitch,
  onSetMenuFor,
  getSelectedMenu,
  onStartRename,
  onInlineRename,
  onRenameFromMenu,
  onCommitRename,
  onCancelRename,
  onSetRenameValue,
  onArchive,
  onFork,
  onDelete,
  onCopyLink,
  onCopyMarkdown,
  onHandoff,
  onCopy,
  onPin, onReadState, onProjectChange, currentProject, projectName, projectAppearance, projectOptions,
  sectionOptions, currentSection, onRemoveFromSection, onSectionChange, onNewSection, pullRequest, pullRequestStatus,
  treeDepth = 0,
  dragActivatorRef, dragAttributes,
}: SessionRowProps) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const c = conversation;
  const displayTitle = isNewChatPlaceholder(c) ? tr("新聊天") : c.title;
  const selection = useContext(SidebarThreadSelection);
  const resolvedWaitingKind: SessionRowWaitingKind = waitingKind
    ?? (waitingLabel && /批准|approval|approve|permission/i.test(waitingLabel)
      ? "approval"
      : waitingLabel && /审阅|review/i.test(waitingLabel)
        ? "review"
        : "input");
  const waitingPillLabel = resolvedWaitingKind === "approval"
    ? formatMessage({ id: "sidebar.aggregate.awaitingApproval", defaultMessage: "Needs approval" })
    : resolvedWaitingKind === "review"
      ? (isEn ? "Needs review" : "待审阅")
      : formatMessage({ id: "sidebar.aggregate.needsInput", defaultMessage: "Needs input" });
  const clampedWaitingProgress = typeof waitingProgress === "number" && Number.isFinite(waitingProgress)
    ? Math.max(0, Math.min(1, waitingProgress))
    : null;
  // Desktop 49173, PSwL.y → eZPW.u selects one trailing indicator.
  const indicator = archivePreview || deleting ? null
    : sessionStatus === "waiting" ? "waiting"
    : sessionStatus === "error" || hasError ? "error"
    : dictationPhase ? "recording"
    : sessionStatus === "running" ? "working"
    : (c.hasUnreadTurn || hasDotUnread) && !active ? "unread"
    : pullRequest || pullRequestStatus?.pr || pullRequestStatus?.fallbackUrl ? "pullRequest" : null;
  const showErrorIndicator = indicator === "error";
  const failedLabel = formatMessage({ id: "taskRow.failed", defaultMessage: "Task failed" });
  const workingLabel = formatMessage({ id: "taskRow.working", defaultMessage: "Working" });
  const rowRef = useRef<HTMLDivElement>(null);
  const [contextInvocation, setContextInvocation] = useState<{
    position: { x: number; y: number }; target: HTMLButtonElement; pointer?: boolean; webFallback?: boolean;
    selected?: SelectedChatMenu;
  } | null>(null);
  const [hoverCardPosition, setHoverCardPosition] = useState<{ left: number; top: number } | null>(null);
  const [cardRenaming, setCardRenaming] = useState(false);
  const inlineTitle = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!renaming) return;
    inlineTitle.current?.focus({ preventScroll: true });
    inlineTitle.current?.select();
  }, [renaming]);
  const [cardRenameValue, setCardRenameValue] = useState(c.title);
  const [cardRenameBusy, setCardRenameBusy] = useState(false);
  const cardInputRef = useRef<HTMLInputElement | null>(null);
  const hoverCardRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pointerInsideRef = useRef(false);
  const cardRenamingRef = useRef(false);
  cardRenamingRef.current = cardRenaming;
  const hoverCardOpen = hoverCardPosition !== null;
  const presentationId = rowId || c.id;
  const menuId = `conversation-actions-${presentationId}`;
  const showArchiveAction = !deleting && !renaming;
  // cqWs.j captures the range once, in list order. Losing a member closes
  // the request instead of exposing actions for just the clicked thread.
  const selected = contextInvocation?.selected;
  useLayoutEffect(() => {
    if (!selected) return;
    if (!menuOpen) { setContextInvocation(null); return; }
    const current = [...selection];
    if (current.length !== selected.ids.length || current.some((id, index) => id !== selected.ids[index]) || !selected.isCurrent()) {
      onSetMenuFor(null);
      return;
    }
    return useAppStore.subscribe(() => { if (!selected.isCurrent()) onSetMenuFor(null); });
  }, [selected, selection, menuOpen, onSetMenuFor]);
  const openMenu = (target: HTMLButtonElement, position: { x: number; y: number }, pointer = false) => {
    const multiple = selection.size > 1 && selection.has(c.id);
    const selected = multiple ? getSelectedMenu?.([...selection], c) : undefined;
    if (multiple && !selected) { onSetMenuFor(null); return; }
    setContextInvocation({ position, target, pointer, selected });
    onSetMenuFor(presentationId);
  };
  // 49173 RSO8 → trdK.X → rtCC.E uses HklR for local project, pinned,
  // recent and section rows. Only the separate click trigger disables it.
  const rowMenu = (c.environment ?? "local") === "local";
  const host = menuOpen && rowMenu && contextInvocation && !contextInvocation.webFallback ? desktop() : undefined;
  const nativeMenu = host?.platformInfo?.platform === "darwin" ? host.menu?.showContextMenu : undefined;
  const showPinAction = showArchiveAction && !archivePreview && !c.archived && Boolean(onPin || onRemoveFromSection);
  const previewActionCount = Number(showArchiveAction) + Number(showPinAction);
  const archiveActionLabel = formatMessage({ id: "chatgptConversations.sidebar.archive", defaultMessage: "Archive chat" });
  const pinLabel = onRemoveFromSection
    ? (isEn ? "Remove from section" : "从分区中移除")
    : c.pinned ? (isEn ? "Unpin chat" : "取消置顶聊天") : (isEn ? "Pin chat" : "置顶聊天");

  const clearHoverTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closeHoverCardImmediately = useCallback(() => {
    clearHoverTimers();
    pointerInsideRef.current = false;
    cardRenamingRef.current = false;
    setHoverCardPosition(null);
    setCardRenaming(false);
    setCardRenameBusy(false);
  }, [clearHoverTimers]);

  const enterActions = () => {
    if (!cardRenamingRef.current) closeHoverCardImmediately();
  };

  const computeHoverCardPosition = useCallback((
    measuredWidth?: number,
    measuredHeight?: number,
    requireRowVisible = false,
  ) => {
    const node = rowRef.current;
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1280;
    const viewportHeight = window.innerHeight || 800;
    if (requireRowVisible && (rect.bottom <= 0 || rect.top >= viewportHeight || rect.right <= 0 || rect.left >= viewportWidth)) {
      return null;
    }
    const cardWidth = measuredWidth && measuredWidth > 0
      ? Math.min(measuredWidth, Math.max(200, viewportWidth - HOVER_CARD_MARGIN * 2))
      : Math.min(HOVER_CARD_WIDTH, Math.max(200, viewportWidth - HOVER_CARD_MARGIN * 2));
    const cardHeight = measuredHeight && measuredHeight > 0 ? measuredHeight : 200;
    const preferRight = rect.right + HOVER_CARD_MARGIN;
    const rawLeft = preferRight + cardWidth <= viewportWidth - HOVER_CARD_MARGIN
      ? preferRight
      : rect.left - cardWidth - HOVER_CARD_MARGIN;
    const left = Math.max(HOVER_CARD_MARGIN, Math.min(rawLeft, viewportWidth - cardWidth - HOVER_CARD_MARGIN));
    const top = Math.max(HOVER_CARD_MARGIN, Math.min(rect.top - 4, viewportHeight - cardHeight - HOVER_CARD_MARGIN));
    return { left, top };
  }, []);

  const scheduleHoverOpen = useCallback(() => {
    if (archivePreview) return;
    pointerInsideRef.current = true;
    if (renaming || menuOpen || deleting) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (hoverCardOpen) return;
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      const pos = computeHoverCardPosition();
      if (pos) setHoverCardPosition(pos);
    }, HOVER_CARD_OPEN_DELAY_MS);
  }, [archivePreview, computeHoverCardPosition, deleting, hoverCardOpen, menuOpen, renaming]);

  const scheduleHoverClose = useCallback(() => {
    pointerInsideRef.current = false;
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (cardRenamingRef.current) return;
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (!cardRenamingRef.current && !pointerInsideRef.current) {
        setHoverCardPosition(null);
      }
    }, HOVER_CARD_CLOSE_DELAY_MS);
  }, []);

  const keepHoverOpen = useCallback(() => {
    pointerInsideRef.current = true;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimers, [clearHoverTimers]);
  useEffect(() => {
    if (archivePreview || renaming || menuOpen || deleting) closeHoverCardImmediately();
  }, [archivePreview, closeHoverCardImmediately, deleting, menuOpen, renaming]);
  useEffect(() => {
    if (!hoverCardOpen) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || cardRenamingRef.current) return;
      closeHoverCardImmediately();
    };
    const onViewportChange = (event: Event) => {
      if (event.type === "scroll" && event.target instanceof Node && hoverCardRef.current?.contains(event.target)) {
        return;
      }
      if (!cardRenamingRef.current) {
        closeHoverCardImmediately();
        return;
      }
      const cardRect = hoverCardRef.current?.getBoundingClientRect();
      const nextPos = computeHoverCardPosition(cardRect?.width, cardRect?.height, true);
      if (!nextPos) {
        closeHoverCardImmediately();
        return;
      }
      setHoverCardPosition((current) => (
        current && Math.abs(current.left - nextPos.left) < 0.5 && Math.abs(current.top - nextPos.top) < 0.5
          ? current
          : nextPos
      ));
    };
    document.addEventListener("keydown", onEscape);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    return () => {
      document.removeEventListener("keydown", onEscape);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [closeHoverCardImmediately, computeHoverCardPosition, hoverCardOpen]);
  useEffect(() => {
    if (cardRenaming) {
      cardInputRef.current?.focus({ preventScroll: true });
      cardInputRef.current?.select();
    }
  }, [cardRenaming]);

  const finishCardInlineRename = useCallback((blurredOutside = false) => {
    cardRenamingRef.current = false;
    setCardRenaming(false);
    setCardRenameBusy(false);
    if (blurredOutside || !pointerInsideRef.current) {
      closeHoverCardImmediately();
    }
  }, [closeHoverCardImmediately]);

  const startCardInlineRename = useCallback(() => {
    if (deleting) return;
    if (!onInlineRename) {
      closeHoverCardImmediately();
      onStartRename(c.id, c.title, presentationId);
      return;
    }
    keepHoverOpen();
    setCardRenameValue(c.title);
    cardRenamingRef.current = true;
    setCardRenaming(true);
  }, [c.id, c.title, closeHoverCardImmediately, deleting, keepHoverOpen, onInlineRename, onStartRename, presentationId]);

  const cancelCardInlineRename = useCallback(() => {
    setCardRenameValue(c.title);
    finishCardInlineRename(false);
  }, [c.title, finishCardInlineRename]);

  const commitCardInlineRename = useCallback((blurredOutside = false) => {
    if (!cardRenamingRef.current || cardRenameBusy) return;
    const nextTitle = cardRenameValue.trim();
    if (!nextTitle || nextTitle === c.title || !onInlineRename) {
      setCardRenameValue(c.title);
      finishCardInlineRename(blurredOutside);
      return;
    }
    cardRenamingRef.current = false;
    const pending = onInlineRename(c.id, nextTitle);
    if (pending && typeof (pending as Promise<void>).then === "function") {
      setCardRenameBusy(true);
      void (pending as Promise<void>).then(
        () => {
          finishCardInlineRename(blurredOutside);
        },
        () => {
          setCardRenameBusy(false);
          if (blurredOutside || !pointerInsideRef.current) {
            closeHoverCardImmediately();
          } else {
            cardRenamingRef.current = true;
          }
        },
      );
    } else {
      finishCardInlineRename(blurredOutside);
    }
  }, [c.id, c.title, cardRenameBusy, cardRenameValue, closeHoverCardImmediately, finishCardInlineRename, onInlineRename]);

  const hoverTimestamp = useMemo(
    () => (hoverCardOpen ? formatHoverCardTimestamp(c.updatedAt || c.createdAt, locale) : null),
    [c.createdAt, c.updatedAt, hoverCardOpen, locale],
  );
  const resolvedProjectName = projectName
    || projectOptions.find((item) => item.id === currentProject)?.name
    || hoverPathBasename(c.workspaceRoot);
  const hoverPath = c.executionCwd || c.worktreePath || c.workspaceRoot;
  const hoverEnvLabel = useMemo(() => {
    if (!hoverCardOpen) return "";
    const parts: string[] = [];
    if (c.environment === "ssh") parts.push("SSH");
    else if (c.environment === "remote") parts.push(isEn ? "Remote" : "远程");
    const shortPath = compactHoverPath(hoverPath);
    if (shortPath) parts.push(shortPath);
    return parts.join(" · ");
  }, [c.environment, hoverCardOpen, hoverPath, isEn]);
  const hoverSummary = useMemo(
    () => (hoverCardOpen ? compactHoverSummary(c.summary || c.compactionSummary) : ""),
    [c.compactionSummary, c.summary, hoverCardOpen],
  );
  const hoverStatusInfo = useMemo(() => {
    if (!hoverCardOpen) return null;
    if (showErrorIndicator) return { label: failedLabel, tone: "danger" as const };
    if (sessionStatus === "waiting") return { label: waitingLabel || waitingPillLabel, tone: "warning" as const };
    if (indicator === "working") return { label: workingLabel, tone: "accent" as const };
    return null;
  }, [failedLabel, hoverCardOpen, indicator, sessionStatus, showErrorIndicator, waitingLabel, waitingPillLabel, workingLabel]);

  useLayoutEffect(() => {
    if (!hoverCardOpen) return;
    const cardNode = hoverCardRef.current;
    if (!cardNode) return;
    const cardRect = cardNode.getBoundingClientRect();
    if (cardRect.height <= 0 && cardRect.width <= 0) return;
    const clamped = computeHoverCardPosition(cardRect.width, cardRect.height);
    if (!clamped) return;
    setHoverCardPosition((current) => (
      current && Math.abs(current.left - clamped.left) < 0.5 && Math.abs(current.top - clamped.top) < 0.5
        ? current
        : clamped
    ));
  }, [
    computeHoverCardPosition,
    hoverCardOpen,
    cardRenaming,
    displayTitle,
    resolvedProjectName,
    c.gitBranch,
    hoverEnvLabel,
    hoverSummary,
    hoverStatusInfo,
  ]);
  const isSortableRow = Boolean(dragActivatorRef);
  const handleThreadDragStart = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (renaming || deleting || !event.dataTransfer) return;
    event.stopPropagation();
    writeThreadDragData(event.dataTransfer, c);
  }, [c, deleting, renaming]);
  return (
    <div
      ref={rowRef}
      className="session-row-hover"
      data-session-row="true"
      data-sidebar-indicator={indicator ?? undefined}
      data-recent-row={recentRow || undefined}
      data-sidebar-cycle-item={!deleting && !renaming && (!c.archived || archivePreview) ? "" : undefined}
      data-session-thread-id={!deleting && !renaming ? c.id : undefined}
      data-session-presentation={presentationId}
      data-active={active || undefined}
      data-app-action-sidebar-thread-selected={active || selection.has(c.id)}
      data-unread={(!archivePreview && c.hasUnreadTurn && !active) || undefined}
      data-preview-actions="row-hover"
      draggable={!archivePreview && !isSortableRow && !renaming && !deleting ? true : undefined}
      onDragStart={!archivePreview && !isSortableRow ? handleThreadDragStart : undefined}
      onFocus={handleRowFocus}
      onPointerEnter={archivePreview ? undefined : scheduleHoverOpen}
      onPointerLeave={archivePreview ? undefined : scheduleHoverClose}
      onMouseEnter={archivePreview ? undefined : scheduleHoverOpen}
      onMouseLeave={archivePreview ? undefined : scheduleHoverClose}
      onContextMenu={event => {
        if (archivePreview || renaming || deleting) return;
        closeHoverCardImmediately();
        event.preventDefault(); event.stopPropagation();
        const target = rowRef.current!.querySelector<HTMLButtonElement>(":scope > button")!;
        openMenu(target, { x: event.clientX, y: event.clientY }, true);
      }}
      onKeyDown={event => {
        if (archivePreview || renaming || deleting || isImeComposingEvent(event)
          || !(event.key === "ContextMenu" || event.key === "F10" && event.shiftKey)) return;
        const target = event.currentTarget.querySelector<HTMLButtonElement>(":scope > button")!;
        // nJ1j.ar opens at the row's bottom left only from its navigation target.
        if (rowMenu && event.target !== target && event.target !== event.currentTarget) return;
        event.preventDefault(); event.stopPropagation();
        closeHoverCardImmediately();
        const bounds = (rowMenu ? event.currentTarget : target).getBoundingClientRect();
        openMenu(target, { x: bounds.left, y: bounds.bottom + (rowMenu ? 0 : 4) });
      }}
      style={{
        ...sessionRowStyle,
        paddingLeft: `calc(var(--conversation-row-indent, 32px) + ${Math.min(treeDepth, 6) * 16}px)`,
        borderColor: "transparent",
        background: active ? "var(--surface-active)" : "transparent",
        opacity: c.archived || deleting ? 0.6 : 1,
        ...sessionActionStyle(previewActionCount),
      } as CSSProperties}
    >
      {renaming ? (
        <div style={sessionMainButtonStyle}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <input
              ref={inlineTitle}
              value={renameValue}
              dir="auto"
              data-inline-rename-input=""
              data-codex-escape-boundary=""
              aria-label={formatMessage({ id: "chatgptConversations.sidebar.renameDialog.ariaLabel" })}
              onFocus={event => event.currentTarget.select()}
              onPointerDown={event => event.stopPropagation()}
              onContextMenu={event => event.stopPropagation()}
              onChange={(e) => onSetRenameValue(e.target.value)}
              onBlur={onCommitRename}
              onKeyDown={(e) => {
                if (e.key === " ") e.stopPropagation();
                if (isImeComposingEvent(e)) {
                  if (e.key === "Escape") e.stopPropagation();
                  return;
                }
                if (e.defaultPrevented) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  onCommitRename();
                  queueMicrotask(() => {
                    if (hasActiveFocusTrap()) return;
                    rowRef.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true });
                  });
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelRename();
                  queueMicrotask(() => {
                    if (hasActiveFocusTrap()) return;
                    rowRef.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus({ preventScroll: true });
                  });
                }
              }}
              style={renameInputStyle}
            />
          </div>
        </div>
      ) : (
        <button
          type="button"
          data-interactive-row-button="true"
          aria-current={active ? "page" : undefined}
          ref={dragActivatorRef}
          {...dragAttributes}
          aria-haspopup={archivePreview || deleting ? undefined : "menu"}
          aria-expanded={archivePreview || deleting ? undefined : menuOpen}
          aria-controls={!archivePreview && menuOpen && !nativeMenu ? menuId : undefined}
          aria-keyshortcuts={archivePreview || deleting ? undefined : "Shift+F10 ContextMenu"}
          disabled={(c.archived && !archivePreview) || deleting}
          onClick={event => {
            closeHoverCardImmediately();
            if (archivePreview) {
              onOpenArchived?.(c);
              return;
            }
            if (canOpenThreadWindow(c) && threadWindowModifier(event)) {
              event.preventDefault(); event.stopPropagation();
              void openThreadWindow(c.id);
              return;
            }
            // The second click reaches this button before the title's dblclick.
            // Keep the pending switch and let an independent click retry it.
            if (event.detail > 1 && useAppStore.getState().pendingConversationSwitchId === c.id) return;
            onSwitch(c.id, presentationId);
          }}
          style={sessionMainButtonStyle}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <SidebarMarqueeText key={displayTitle}
              data-thread-title="true"
              onDoubleClick={(e) => {
                if (archivePreview) return;
                e.stopPropagation();
                onStartRename(c.id, c.title, presentationId);
              }}
              style={sessionTitleStyle}
            >
              {displayTitle}
              {c.branchKind === "context_fork" && (
                <span
                  title={tr("上下文分支")}
                  aria-label={tr("上下文分支")}
                  style={{ display: "inline-flex", marginLeft: 6, color: "var(--text-muted)", verticalAlign: "-2px" }}
                >
                  <GitBranch size={14} />
                </span>
              )}
              {c.branchKind === "clone" && (
                <span title={tr("会话副本")} aria-label={tr("会话副本")} style={{ marginLeft: 6, color: "var(--text-muted)", fontSize: "var(--text-3xs)" }}>
                  {tr("副本")}</span>
              )}
              {c.mergedIntoConversationId && (
                <span title={tr("已合并")} aria-label={tr("已合并")} style={{ marginLeft: 6, color: "var(--state-success)", fontSize: "var(--text-3xs)" }}>
                  {tr("已合并")}</span>
              )}
            </SidebarMarqueeText>
          </div>
        </button>
      )}

      {indicator === "pullRequest" && (
        <ThreadPullRequestBadge
          pr={pullRequest ?? pullRequestStatus?.pr}
          fallbackUrl={pullRequestStatus?.fallbackUrl}
          loading={pullRequestStatus?.loading}
          error={pullRequestStatus?.error}
        />
      )}
      {indicator === "recording" && (
        <span
          className="mc-session-status-icon"
          data-testid="session-row-dictation-badge"
          data-dictation-phase={dictationPhase}
          role="status"
          aria-label={
            dictationPhase === "recording"
              ? (isEn ? "Dictation recording" : "正在语音听写")
              : dictationPhase === "transcribing"
                ? (isEn ? "Transcribing dictation" : "正在转写语音")
                : (isEn ? "Dictation needs attention" : "听写待重试")
          }
          title={
            dictationPhase === "recording"
              ? (isEn ? "Dictation recording" : "正在语音听写")
              : dictationPhase === "transcribing"
                ? (isEn ? "Transcribing dictation" : "正在转写语音")
                : (isEn ? "Dictation needs attention" : "听写待重试")
          }
          style={{
            alignItems: "center",
            color: dictationPhase === "error" ? "var(--state-danger)" : "var(--accent-primary)",
            flexShrink: 0,
          }}
        >
          <Mic size={13} aria-hidden="true" />
        </span>
      )}
      {indicator === "working" && (
        <span role="status" className="mc-session-status-icon mc-session-working" aria-label={workingLabel}>
          <ChatBubbleEllipsis size={16} className="mc-session-static" aria-hidden="true" />
          <LoadingIndicator size={16} className="session-status-spinner" aria-hidden="true" />
        </span>
      )}
      {indicator === "waiting" && (
        <span
          className="mc-session-status-pill"
          data-waiting-kind={resolvedWaitingKind}
          role="status"
          aria-label={waitingLabel || waitingPillLabel}
          title={waitingLabel || waitingPillLabel}
        >
          {clampedWaitingProgress !== null && (
            <span
              className="mc-session-status-pill-progress"
              style={{ transform: `scaleX(${clampedWaitingProgress})` }}
              aria-hidden="true"
            />
          )}
          <span className="mc-session-status-pill-label">{waitingPillLabel}</span>
          {waitingLabel && waitingLabel !== waitingPillLabel && <span className="sr-only">{waitingLabel}</span>}
        </span>
      )}
      {showErrorIndicator && (
        <span className="mc-session-status-icon mc-session-status-error" role="img" aria-label={failedLabel}>
          <Tip content={failedLabel} lazyTrigger>
            <InfoCircleIcon size={16} aria-hidden="true" />
          </Tip>
        </span>
      )}

      {indicator === "unread" && (
        <span
          className="mc-session-unread-dot"
          data-dot-notification={hasDotUnread && !c.hasUnreadTurn ? "true" : undefined}
          aria-label={tr("未读")}
        />
      )}
      {previewActionCount > 0 && <span className="mc-session-action-rail"
        onClick={stopActionEvent} onPointerDown={stopActionEvent}
        onFocus={enterActions} onPointerEnter={enterActions} onMouseEnter={enterActions}
        onPointerLeave={event => {
          if (event.relatedTarget instanceof Node && rowRef.current?.contains(event.relatedTarget)) scheduleHoverOpen();
        }}>
        {showPinAction && <span className="session-row-pin">
          <IconAction hasPopup={false} label={pinLabel} tooltipLabel={recentRow ? null : !onRemoveFromSection && c.pinned ? tr("取消置顶") : undefined} onClick={() => {
            if (onRemoveFromSection) onRemoveFromSection();
            else onPin?.(c.id, !c.pinned);
          }}>
            <SessionPinIcon filled={Boolean(onRemoveFromSection || c.pinned)} />
          </IconAction>
        </span>}
        {showArchiveAction && <span className="session-row-archive">
          <IconAction
            hasPopup={false}
            label={recentRow ? archiveActionLabel : tr(c.archived ? "取消归档" : "归档")}
            tooltipLabel={recentRow ? null : c.archived ? undefined : archiveActionLabel}
            onClick={() => onArchive(c.id, !c.archived)}
          >
            {c.archived ? <RotateCcw size={14} /> : <SessionArchiveIcon />}
          </IconAction>
        </span>}
      </span>}
      {!archivePreview && !deleting && menuOpen && (
        <ConversationMenu
          anchor={contextInvocation?.target ?? rowRef.current?.querySelector<HTMLButtonElement>(":scope > button") ?? null}
          position={contextInvocation?.position}
          nativeMenu={nativeMenu}
          selected={selected}
          onNativeMenuFallback={() => setContextInvocation(current =>
            current && current === contextInvocation ? { ...current, webFallback: true } : current)}
          focusFirst={!contextInvocation?.pointer}
          menuId={menuId}
          conversationId={c.id}
          workspaceRoot={c.executionCwd || c.worktreePath || c.workspaceRoot}
          conversationType={c.conversationType}
          environment={c.environment}
          archived={Boolean(c.archived)}
          isIsolated={Boolean(c.gitIsolated || c.worktreePath)}
          canCopy={Boolean(c.executionCwd || c.worktreePath || c.workspaceRoot)}
          canHandoff={Boolean(c.gitBranch || c.gitIsolated || c.worktreePath)}
          pinned={c.pinned} hasUnreadTurn={c.hasUnreadTurn} currentProject={currentProject} projectOptions={projectOptions}
          onPin={onPin ? () => onPin(c.id, !c.pinned) : undefined}
          onReadState={canUpdateThreadReadState(c) ? () => onReadState(c.id, !c.hasUnreadTurn, c.readState?.revision) : undefined}
          onProjectChange={projectId => onProjectChange(c.id, projectId)}
          sectionOptions={sectionOptions} currentSection={currentSection}
          onSectionChange={sectionId => onSectionChange?.(c.id, sectionId)} onNewSection={onNewSection ? () => onNewSection(c.id) : undefined}
          onRename={() => (onRenameFromMenu ?? onStartRename)(c.id, c.title, presentationId)}
          onCopyLink={() => onCopyLink(c.id)}
          onCopyMarkdown={() => onCopyMarkdown(c.id)}
          onCopy={() => onCopy(c.executionCwd || c.worktreePath || c.workspaceRoot)}
          onFork={contextInvocation && onFork && !c.ephemeral && c.conversationType !== "side_chat" && !c.attachedToThreadId
            ? target => target ? onFork(c.id, target) : onFork(c.id)
            : undefined}
          onDelete={onDelete ? () => onDelete(c.id) : undefined}
          onHandoff={() => onHandoff(c.id, c.gitIsolated ? "local" : "worktree")}
          onArchive={() => onArchive(c.id, !c.archived)}
          onClose={() => onSetMenuFor(null)}
        />
      )}
      {!archivePreview && !deleting && !renaming && !menuOpen && hoverCardPosition && typeof document !== "undefined" && createPortal(
        <div
          ref={hoverCardRef}
          className="mc-task-hover-card"
          data-testid="session-row-hover-card"
          data-session-id={c.id}
          role="region"
          aria-label={displayTitle}
          style={{ left: hoverCardPosition.left, top: hoverCardPosition.top }}
          onPointerEnter={keepHoverOpen}
          onPointerLeave={scheduleHoverClose}
          onMouseEnter={keepHoverOpen}
          onMouseLeave={scheduleHoverClose}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="mc-task-hover-card-header">
            <div className="mc-task-hover-card-title-wrap">
              {cardRenaming ? (
                <input
                  ref={cardInputRef}
                  type="text"
                  className="mc-task-hover-card-title-input"
                  aria-label={isEn ? "Chat title" : "聊天标题"}
                  value={cardRenameValue}
                  readOnly={cardRenameBusy}
                  onChange={(event) => setCardRenameValue(event.target.value)}
                  onBlur={(event) => {
                    const nextTarget = event.relatedTarget as Node | null;
                    const stayedInsideCard = Boolean(nextTarget && hoverCardRef.current?.contains(nextTarget));
                    commitCardInlineRename(!stayedInsideCard);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === " ") event.stopPropagation();
                    if (isImeComposingEvent(event)) {
                      if (event.key === "Escape") event.stopPropagation();
                      return;
                    }
                    if (event.defaultPrevented) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.stopPropagation();
                      commitCardInlineRename(false);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelCardInlineRename();
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="mc-task-hover-card-title-btn"
                  title={isEn ? "Click to rename" : "点击重命名"}
                  onClick={startCardInlineRename}
                >
                  {displayTitle}
                </button>
              )}
            </div>
            {(hoverTimestamp || ((c.hasUnreadTurn || hasDotUnread) && !active)) && (
              <div className="mc-task-hover-card-meta-trailing">
                {hoverTimestamp && (
                  <time
                    className="mc-task-hover-card-time"
                    dateTime={hoverTimestamp.iso}
                    title={hoverTimestamp.full}
                  >
                    {hoverTimestamp.short}
                  </time>
                )}
                {(c.hasUnreadTurn || hasDotUnread) && !active && (
                  <span className="mc-task-hover-card-unread" aria-hidden="true" />
                )}
              </div>
            )}
          </div>
          {hoverStatusInfo && (
            <div className="mc-task-hover-card-status" data-tone={hoverStatusInfo.tone}>
              {hoverStatusInfo.label}
            </div>
          )}
          {resolvedProjectName && (
            <div className="mc-task-hover-card-meta-row" data-meta-kind="project">
              <span className="mc-task-hover-card-meta-icon" aria-hidden="true">
                {projectAppearance ? <ProjectMarkerIcon appearance={projectAppearance} size={14} /> : <Folder size={14} />}
              </span>
              <span className="mc-task-hover-card-meta-label">{resolvedProjectName}</span>
            </div>
          )}
          {c.gitBranch && (
            <div className="mc-task-hover-card-meta-row" data-meta-kind="repository">
              <span className="mc-task-hover-card-meta-icon" aria-hidden="true">
                <GitBranch size={14} />
              </span>
              <span className="mc-task-hover-card-meta-label">
                {c.gitBranch}
                {(c.gitIsolated || c.worktreePath) ? (isEn ? " · Worktree" : " · 工作树") : ""}
              </span>
            </div>
          )}
          {hoverEnvLabel && (
            <div className="mc-task-hover-card-meta-row" data-meta-kind="environment">
              <span className="mc-task-hover-card-meta-icon" aria-hidden="true">
                {c.environment === "ssh" || c.environment === "remote" ? <Globe size={14} /> : <Laptop size={14} />}
              </span>
              <span className="mc-task-hover-card-meta-label" title={hoverPath}>{hoverEnvLabel}</span>
            </div>
          )}
          {hoverSummary && (
            <p className="mc-task-hover-card-summary">{hoverSummary}</p>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
};

SessionRowComponent.displayName = "SessionRow";

export const SessionRow = memo(SessionRowComponent);

// The archived row has only an unarchive action. It must never start an inline
// rename, drag, fork or switch the live reader when opening a preview.
export function ArchivedSessionRow({ conversation, active, restoring, onOpen, onRestore }: {
  conversation: ConversationMeta;
  active: boolean;
  restoring: boolean;
  onOpen: (item: ConversationMeta) => void;
  onRestore?: (id: string) => void;
}) {
  const { formatMessage } = useI18n();
  const title = conversation.title.trim() || formatMessage({ id: "sidebarElectron.archivedTasks.untitled" });
  return <div className="session-row-hover" data-session-row="true" data-sidebar-cycle-item="" data-session-presentation={`archived:${conversation.id}`}
    onFocus={handleRowFocus}
    data-active={active || undefined} data-preview-actions={restoring ? "visible" : "row-hover"}
    style={{ ...sessionRowStyle, paddingLeft: "var(--conversation-row-indent)", ...sessionActionStyle(onRestore ? 1 : 0) }}>
    <button type="button" data-interactive-row-button="true" style={sessionMainButtonStyle}
      aria-current={active ? "page" : undefined} onClick={() => onOpen(conversation)}>
      <SidebarMarqueeText data-thread-title="true" style={sessionTitleStyle}>{title}</SidebarMarqueeText>
    </button>
    {onRestore && <span className="mc-session-action-rail" style={restoring ? { opacity: 1 } : undefined}
      onClick={stopActionEvent} onPointerDown={stopActionEvent}>
      <span className="session-row-archive">
        <IconAction hasPopup={false} disabled={restoring} label={formatMessage({ id: "sidebarElectron.archivedTasks.unarchiveLabel" }, { title })}
          onClick={() => onRestore(conversation.id)}>
          {restoring ? <LoadingIndicator size={16} aria-hidden="true" /> : <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4.9625 2.3c0.2125-0.2125 0.5375-0.2125 0.75 0 0.2 0.2 0.2 0.5375 0 0.7375l-1.825 1.825h5.45c2.4875 0 4.525 2 4.525 4.4875 0 2.5-2.0375 4.5125-4.525 4.5125h-2.7c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h2.7c1.9125 0 3.475-1.55 3.475-3.4625 0-1.9-1.5625-3.4375-3.475-3.4375h-5.35l1.725 1.7125c0.2 0.2125 0.2 0.5375 0 0.75-0.2125 0.2-0.5375 0.2-0.75 0l-2.4875-2.5c-0.3-0.3-0.3-0.7875 0-1.0875l2.4875-2.4875z" fill="currentColor"/>
          </svg>}
        </IconAction>
      </span>
    </span>}
  </div>;
}
