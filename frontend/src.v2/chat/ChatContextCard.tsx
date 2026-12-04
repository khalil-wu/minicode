import { useI18n } from "../i18n";
import {
  GitBranch,
  LoaderCircle,
  MessageCirclePlus,
  Square,
  SquarePlus,
  SquareTerminal,
  Trash2,
} from "../lib/icons";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { AgentAvatar } from "../components/AgentAvatar";
import { BrandIcon } from "../components/BrandIcon";
import { RollingNumber } from "../components/RollingNumber";
import {
  embeddedBrowserActivate,
  embeddedBrowserList,
  isDesktop,
  onEmbeddedBrowserEvent,
  type EmbeddedBrowserState,
} from "../desktop/runtime";
import { ResourceSectionChevron } from "../lib/conversation-resource-icons";
import { agentStatusSummary, projectAgentViews } from "../lib/agent-view-model";
import { effectiveSubagentStatus } from "../lib/collaborationDisplay";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { stopBackgroundCommand } from "../protocol/conversation-resources";
import { useAppStore } from "../stores";
import type { BackgroundTaskEntry, SubagentState } from "../stores/types";
import { useTurnChanges } from "./useTurnChanges";
import { useConversationResources } from "./useConversationResources";
import { ConversationResourcesSection } from "./ConversationResourcesSection";
import { threadSummaryDisplayMode, threadSummarySurface } from "./thread-summary-layout";
import {
  discardSideChatThread,
  listOwnedSideChatThreads,
  openNewSideChat,
  reopenSideChatThread,
  setSkipSideChatCloseConfirm,
  shouldConfirmSideChatClose,
  sideChatHasActiveTurn,
  sideChatNeedsCloseConfirmation,
  useSideChatMetaStore,
} from "./openSideChat";
import "./ChatContextCard.css";

const SUMMARY_MOTION = {
  visible: { opacity: 1, transform: "translateX(0%)" },
  hidden: { opacity: 0, transform: "translateX(100%)" },
};

const ContextCardSurface = ({ surface, displayMode, label, children }: {
  surface: "inline" | "popover";
  displayMode: ReturnType<typeof threadSummaryDisplayMode>;
  label: string;
  children: React.ReactNode;
}) => {
  const present = useIsPresent();
  const reducedMotion = useAppStore(state => state.reducedMotion);
  return <motion.aside
    id="thread-summary-panel"
    className="mc-chat-context-card"
    role={surface === "popover" ? "dialog" : undefined}
    data-surface={surface}
    data-display-mode={displayMode}
    data-state={present ? "visible" : "hidden"}
    data-collapsed={!present}
    aria-label={label}
    aria-hidden={!present || undefined}
    {...(!present ? { inert: "" } : {})}
    variants={SUMMARY_MOTION}
    initial={reducedMotion ? false : "hidden"}
    animate="visible"
    exit="hidden"
    transition={{ type: "spring", duration: reducedMotion ? 0 : 0.3, bounce: 0.01 }}
  >{children}</motion.aside>;
};

const shortPath = (path: string): string => {
  const normalized = path.replace(/[\\/]+$/, "");
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) || path || "未选择工作区";
};

const sourceLabel = (value: string): string => {
  try {
    const url = new URL(value);
    return url.hostname.replace(/^www\./, "") || value;
  } catch {
    return shortPath(value);
  }
};

const isActiveBackgroundTask = (task: BackgroundTaskEntry): boolean =>
  task.status === "running" || task.status === "stalled" || Boolean(task.cleanupPending);

const backgroundTaskStatusLabel = (tr: ReturnType<typeof useI18n>["t"], task: BackgroundTaskEntry): string => {
  if (task.cleanupPending) return tr("清理未完成");
  switch (task.status) {
    case "running": return tr("运行中");
    case "stalled": return tr("等待输入");
    case "completed": return tr("已完成");
    case "failed": return tr("失败");
    case "cancelled": return tr("已停止");
  }
};

const LEGACY_SUBAGENTS_AUTO_COLLAPSE_MS = 30_000;
const SUMMARY_AUTO_COLLAPSE_MAX_OWNERS = 20;
type AutoCollapseState = "pending" | "collapsed" | "canceled";

// Retain per-conversation auto-collapse decisions (notably manual "canceled")
// across owner roundtrips and summary unmounts with a bounded LRU cache.
const summaryAutoCollapseByOwner = new Map<string, AutoCollapseState>();
const summaryAutoCollapseListeners = new Set<() => void>();

function summaryAutoCollapseOwnerKey(conversationId: string | null): string {
  return conversationId ?? "__draft__";
}

function subscribeSummaryAutoCollapse(listener: () => void): () => void {
  summaryAutoCollapseListeners.add(listener);
  return () => {
    summaryAutoCollapseListeners.delete(listener);
  };
}

function readSummaryAutoCollapseState(ownerKey: string): AutoCollapseState {
  return summaryAutoCollapseByOwner.get(ownerKey) ?? "pending";
}

function touchSummaryAutoCollapseOwner(ownerKey: string): void {
  const existing = summaryAutoCollapseByOwner.get(ownerKey);
  if (existing === undefined) return;
  summaryAutoCollapseByOwner.delete(ownerKey);
  summaryAutoCollapseByOwner.set(ownerKey, existing);
}

function writeSummaryAutoCollapseState(ownerKey: string, state: AutoCollapseState): void {
  const prev = summaryAutoCollapseByOwner.get(ownerKey);
  summaryAutoCollapseByOwner.delete(ownerKey);
  summaryAutoCollapseByOwner.set(ownerKey, state);
  while (summaryAutoCollapseByOwner.size > SUMMARY_AUTO_COLLAPSE_MAX_OWNERS) {
    const oldestKey = summaryAutoCollapseByOwner.keys().next().value;
    if (oldestKey === undefined) break;
    summaryAutoCollapseByOwner.delete(oldestKey);
  }
  if (prev !== state) {
    summaryAutoCollapseListeners.forEach((listener) => listener());
  }
}

export function resetSummaryAutoCollapseStateForTests(): void {
  summaryAutoCollapseByOwner.clear();
  summaryAutoCollapseListeners.forEach((listener) => listener());
}

function shouldAutoCollapseLegacySubagents(subagents: SubagentState[]): boolean {
  const visible = subagents.filter((agent) => agent.role !== "message" && agent.role !== "workflow");
  if (visible.length === 0) return false;
  if (visible.some((agent) => agent.sourceSpawnVersion === "v2" || Boolean(agent.agentPath?.trim()))) {
    return false;
  }
  return visible.every((agent) => (
    agent.sourceSpawnVersion === "v1"
    && String(agent.displayName || agent.teammateName || "").trim().length > 0
    && effectiveSubagentStatus(agent) === "done"
    && !agent.cleanupPending
  ));
}

function useSectionExpanded(sectionKey: "background-subagents" | "background-tasks") {
  const preferenceKey = `minicode.thread-summary-panel-section-expanded-${sectionKey}`;
  const [expanded, setExpandedState] = useState(() => localStorage.getItem(preferenceKey) !== "false");
  const setExpanded = (next: boolean | ((current: boolean) => boolean)) => setExpandedState((value) => {
    const resolved = typeof next === "function" ? next(value) : next;
    localStorage.setItem(preferenceKey, String(resolved));
    return resolved;
  });
  return [expanded, setExpanded] as const;
}

function AnimatedSummarySectionBody({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  return (
    <motion.div
      className="mc-chat-context-resource-section-body"
      aria-hidden={!present || undefined}
      {...(!present ? { inert: "" } : {})}
      initial={{ height: 0, opacity: 0, marginTop: 0 }}
      animate={{ height: "auto", opacity: 1, marginTop: 2 }}
      exit={{ height: 0, opacity: 0, marginTop: 0 }}
      transition={{ duration: 0.3, ease: [0.19, 1, 0.22, 1] }}
    >
      {children}
    </motion.div>
  );
}

function CollapsibleSectionBody({ expanded, reducedMotion, content }: {
  expanded: boolean;
  reducedMotion: boolean;
  content: ReactNode;
}) {
  if (reducedMotion) {
    return expanded ? <div className="mc-chat-context-resource-section-body" style={{ marginTop: 2 }}>{content}</div> : null;
  }
  return (
    <AnimatePresence initial={false}>
      {expanded && <AnimatedSummarySectionBody key="content">{content}</AnimatedSummarySectionBody>}
    </AnimatePresence>
  );
}

export const ChatContextCard = ({ displayMode = threadSummaryDisplayMode(window.innerWidth) }: {
  displayMode?: ReturnType<typeof threadSummaryDisplayMode>;
} = {}) => {
  const { t: tr, locale } = useI18n();
  const isConnected = useAppStore((state) => state.isConnected);
  const subagents = useAppStore((state) => state.subagents);
  const backgroundTasks = useAppStore((state) => state.backgroundTasks);
  const conversationId = useAppStore((state) => state.conversationId);
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const permissionMode = useAppStore((state) => state.permissionMode);
  const workspaceGit = useAppStore((state) => state.workspaceGit);
  const { summary: changes, openReview } = useTurnChanges();
  const collapsed = useAppStore((state) => state.contextCardCollapsed);
  const setCollapsed = useAppStore((state) => state.setContextCardCollapsed);
  const pinned = useAppStore((state) => state.contextCardPinned);
  const reducedMotion = useAppStore((state) => state.reducedMotion);
  const setRightStackTab = useAppStore((state) => state.setRightStackTab);
  const setFocusedSubagentId = useAppStore((state) => state.setFocusedSubagentId);
  const openBackgroundCommand = useAppStore((state) => state.openBackgroundCommand);
  const addBackgroundTask = useAppStore((state) => state.addBackgroundTask);
  const [subagentsPersistedExpanded, setSubagentsExpanded] = useSectionExpanded("background-subagents");
  const [backgroundTasksExpanded, setBackgroundTasksExpanded] = useSectionExpanded("background-tasks");
  const subagentsOwnerKey = summaryAutoCollapseOwnerKey(conversationId);
  const subagentsAutoCollapseState = useSyncExternalStore(
    subscribeSummaryAutoCollapse,
    () => readSummaryAutoCollapseState(subagentsOwnerKey),
  );
  const setSubagentsAutoCollapseState = (state: AutoCollapseState) => {
    writeSummaryAutoCollapseState(subagentsOwnerKey, state);
  };
  useEffect(() => {
    touchSummaryAutoCollapseOwner(subagentsOwnerKey);
  }, [subagentsOwnerKey]);
  const subagentsAutoCollapseEligible = shouldAutoCollapseLegacySubagents(subagents);
  const subagentsAutoCollapseEnabled = subagentsAutoCollapseState !== "canceled";
  const effectiveSubagentsExpanded = !(subagentsAutoCollapseEligible && subagentsAutoCollapseState === "collapsed")
    && subagentsPersistedExpanded;
  useEffect(() => {
    if (!subagentsAutoCollapseEnabled) return;
    if (!subagentsAutoCollapseEligible) {
      if (subagentsAutoCollapseState === "collapsed") {
        writeSummaryAutoCollapseState(subagentsOwnerKey, "pending");
      }
      return;
    }
    if (subagentsAutoCollapseState !== "pending") return;
    const targetOwnerKey = subagentsOwnerKey;
    const timer = window.setTimeout(() => {
      if (readSummaryAutoCollapseState(targetOwnerKey) === "pending") {
        writeSummaryAutoCollapseState(targetOwnerKey, "collapsed");
      }
    }, LEGACY_SUBAGENTS_AUTO_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [subagentsAutoCollapseEnabled, subagentsAutoCollapseEligible, subagentsAutoCollapseState, subagentsOwnerKey]);
  const [browserTargets, setBrowserTargets] = useState<EmbeddedBrowserState[]>([]);
  const [stoppingConversationId, setStoppingConversationId] = useState<string | null>(null);
  const stopRequestTokenRef = useRef(0);
  const surface = threadSummarySurface(displayMode, pinned, !collapsed);
  const popover = surface === "popover";
  useEffect(() => {
    if (!popover) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!target.closest('#thread-summary-panel, [aria-controls="thread-summary-panel"], #workbench-right-sidebar, [aria-controls="workbench-right-sidebar"], #right-panel-drawer, [aria-controls="right-panel-drawer"], .context-menu-surface')) setCollapsed(true);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setCollapsed(true);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape); };
  }, [popover, setCollapsed]);
  const sideChatsMap = useAppStore(state => state.sideChats);
  const allConversations = useAppStore(state => state.conversations);
  const activeSideChatId = useAppStore(state => state.activeSideChatId);
  const sideChatUnreadIds = useSideChatMetaStore(state => state.unreadIds);
  const [sideChatsExpanded, setSideChatsExpanded] = useState(true);
  const ownedSideChats = useMemo(() => {
    if (!conversationId) return [];
    const byId = new Map<string, { id: string; title: string; isStreaming: boolean; unread: boolean; messageCount: number }>();
    for (const thread of listOwnedSideChatThreads({ sideChats: sideChatsMap }, workingDirectory, conversationId)) {
      if (!thread.messages.length && !thread.draft.trim() && !thread.isStreaming && !thread.hasHistory) continue;
      const firstUser = thread.messages.find((msg) => msg.role === "user")?.content?.trim() || "";
      byId.set(thread.id, {
        id: thread.id,
        title: firstUser ? (firstUser.length > 42 ? `${firstUser.slice(0, 42)}…` : firstUser) : tr("侧边聊天"),
        isStreaming: Boolean(thread.isStreaming),
        unread: Boolean(sideChatUnreadIds[thread.id]),
        messageCount: thread.messages.length,
      });
    }
    for (const conv of allConversations) {
      if (conv.archived) continue;
      const belongs = conv.attachedToThreadId === conversationId
        || (conv.parentConversationId === conversationId && conv.conversationType === "side_chat");
      if (!belongs || byId.has(conv.id)) continue;
      byId.set(conv.id, {
        id: conv.id,
        title: conv.title?.trim() || tr("侧边聊天"),
        isStreaming: conv.sessionStatus === "running",
        unread: Boolean(conv.hasUnreadTurn || sideChatUnreadIds[conv.id]),
        messageCount: conv.messageCount ?? 0,
      });
    }
    return [...byId.values()];
  }, [allConversations, conversationId, sideChatUnreadIds, sideChatsMap, tr, workingDirectory]);
  const agentViews = useMemo(() => projectAgentViews(subagents), [subagents]);
  const { sources, outputs } = useConversationResources(conversationId, surface !== null);

  useEffect(() => {
    if (!isDesktop()) return;
    setBrowserTargets([]);
    let cancelled = false;
    const refresh = () => {
      if (!conversationId) return;
      void Promise.resolve(embeddedBrowserList(conversationId)).then((targets) => {
        if (!cancelled && Array.isArray(targets)) {
          setBrowserTargets(targets.filter((target) => target.url && target.url !== "about:blank"));
        }
      });
    };
    refresh();
    const unsubscribe = onEmbeddedBrowserEvent((event) => {
      if (event.conversationId !== conversationId) return;
      if (event.type === "closed") {
        setBrowserTargets((current) => current.filter((target) => target.id !== event.id));
        return;
      }
      if (!event.url || event.url === "about:blank" || event.type === "new-tab-request"
        || event.type === "numbered-shortcut" || event.type === "external-link-request") return;
      setBrowserTargets((current) => {
        const existing = current.find((target) => target.id === event.id);
        // The native producer marks background tabs explicitly and sends loading
        // updates without changing the active view; only an activated target may
        // demote the others.
        const active = typeof event.active === "boolean" ? event.active : existing?.active ?? false;
        const nextTarget = { ...event, active };
        return existing
          ? current.map((target) => target.id === event.id ? nextTarget : active ? { ...target, active: false } : target)
          : [nextTarget, ...(active ? current.map((target) => ({ ...target, active: false })) : current)];
      });
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [conversationId]);

  useEffect(() => {
    let cancelled = false;
    if (!collapsed && isDesktop()) {
      if (!conversationId) return;
      void Promise.resolve(embeddedBrowserList(conversationId)).then((targets) => {
        if (!cancelled && Array.isArray(targets)) {
          setBrowserTargets(targets.filter((target) => target.url && target.url !== "about:blank"));
        }
      });
    }
    return () => { cancelled = true; };
  }, [conversationId, collapsed]);

  const agentSummary = agentStatusSummary(agentViews);
  const activeAgentViews = agentViews.filter(agent => !["done", "partial", "cancelled", "error"].includes(agent.effectiveStatus));
  const terminalAgentViews = agentViews.filter(agent => ["done", "partial", "cancelled", "error"].includes(agent.effectiveStatus));
  const avatarViews = [...activeAgentViews, ...terminalAgentViews];
  const scopedBackgroundTasks = backgroundTasks.filter((task) =>
    Boolean(conversationId) && task.conversationId === conversationId
  );
  const activeBackgroundTasks = scopedBackgroundTasks.filter(isActiveBackgroundTask);
  const stalledBackgroundTasks = activeBackgroundTasks.filter((task) => task.status === "stalled").length;
  const runningBackgroundTasks = activeBackgroundTasks.filter((task) => task.status === "running").length;
  const cleanupPendingBackgroundTasks = activeBackgroundTasks.filter((task) => Boolean(task.cleanupPending)).length;
  const backgroundTaskSummary = stalledBackgroundTasks > 0
    ? tr("{v0} 个等待输入", { v0: stalledBackgroundTasks })
    : runningBackgroundTasks > 0
      ? tr("{v0} 个运行中", { v0: runningBackgroundTasks })
      : cleanupPendingBackgroundTasks > 0
        ? tr("清理未完成")
        : "";
  const hasBackgroundTasks = activeBackgroundTasks.length > 0;
  const stoppingAllBackground = Boolean(conversationId && stoppingConversationId === conversationId);
  const contextCount = outputs.length + sources.length + browserTargets.length + agentViews.length + (hasBackgroundTasks ? 1 : 0) + (changes ? 1 : 0);
  const hasEnvironment = Boolean(changes || workspaceGit?.branch || conversationId);
  const isProjectless = !workingDirectory.trim();
  const hasSummaryContent = contextCount > 0 || hasEnvironment;

  const openAgent = (agentId?: string) => {
    setFocusedSubagentId(agentId ?? null);
    setRightStackTab("subagents");
  };
  const openBrowserTarget = (target?: EmbeddedBrowserState) => {
    if (target?.id && conversationId) void embeddedBrowserActivate(conversationId, target.id);
    setRightStackTab("browser");
  };
  const stopAllBackgroundCommands = async () => {
    if (!conversationId || !isConnected || stoppingAllBackground) return;
    const targetConversationId = conversationId;
    const targetTasks = activeBackgroundTasks.map((task) => ({ ...task }));
    if (targetTasks.length === 0) return;
    const token = ++stopRequestTokenRef.current;
    setStoppingConversationId(targetConversationId);
    try {
      const results = await Promise.allSettled(
        targetTasks.map((task) => stopBackgroundCommand(targetConversationId, task.id)),
      );
      let firstError = "";
      results.forEach((result, index) => {
        const original = targetTasks[index];
        if (result.status === "fulfilled") {
          const detail = result.value;
          const nextStatus: BackgroundTaskEntry["status"] = detail.cleanup_pending
            ? (original.status === "stalled" ? "stalled" : "running")
            : detail.status === "cancelled" || detail.status === "completed" || detail.status === "failed" || detail.status === "running" || detail.status === "stalled"
              ? detail.status
              : "failed";
          addBackgroundTask({
            ...original,
            command: detail.command || original.command,
            description: detail.description ?? original.description,
            status: nextStatus,
            exitCode: detail.exit_code ?? undefined,
            cleanupPending: detail.cleanup_pending,
            cleanupReason: detail.cleanup_reason || original.cleanupReason,
            completedAt: detail.completed_at ? detail.completed_at * 1000 : original.completedAt,
          });
          if (detail.cleanup_pending && !firstError) {
            firstError = detail.cleanup_reason || tr("清理未完成");
          }
        } else if (!firstError) {
          firstError = result.reason instanceof Error ? result.reason.message : String(result.reason);
        }
      });
      if (firstError) {
        pushToast(tr("停止后台终端失败：{v0}", { v0: firstError }), "error", 3500);
      }
    } finally {
      if (stopRequestTokenRef.current === token) {
        setStoppingConversationId((current) => (current === targetConversationId ? null : current));
      }
    }
  };

  return (
    <AnimatePresence initial={false}>
    {hasSummaryContent && surface !== null && <ContextCardSurface
      surface={surface}
      displayMode={displayMode}
      label={tr("工作区上下文摘要")}
    >
      <div className="mc-chat-context-card-scroll">
      <div className="mc-chat-context-card-body">
        {(changes || workspaceGit?.branch || conversationId) && <section className="mc-chat-context-card-section" aria-label={tr("环境信息")}>
          <div className="mc-chat-context-section-content">
          {changes ? <button type="button" className="mc-chat-context-environment-row" onClick={() => openReview()} title={tr("审阅本轮文件更改")}>
            <SquarePlus size={16} aria-hidden="true" />
            <span>{tr("变更")}</span>
            <span className="mc-chat-context-change-stats"><RollingNumber className="chat-change-added" prefix="+" value={changes.additions} /><RollingNumber className="chat-change-deleted" prefix="-" value={changes.deletions} /></span>
          </button> : workspaceGit?.branch ? <button type="button" className="mc-chat-context-environment-row" onClick={() => setRightStackTab("diff")} title={tr("变更")}>
            <GitBranch size={16} aria-hidden="true" />
            <span>{workspaceGit.branch}</span>
          </button> : null}
          {conversationId && <button type="button" className="mc-chat-context-environment-row" onClick={() => openNewSideChat({ conversationId, workspaceRoot: workingDirectory, permissionMode })} title={tr("侧边聊天")}>
            <MessageCirclePlus size={16} aria-hidden="true" />
            <span>{tr("侧边聊天")}</span>
          </button>}
          </div>
        </section>}
        {ownedSideChats.length > 0 && (
          <section
            className="mc-chat-context-card-section"
            data-expanded={sideChatsExpanded}
            data-testid="context-card-side-chats"
            aria-label={locale === "en-US" ? "Side chats" : "侧边聊天列表"}
          >
            <header className="mc-chat-context-section-header">
              <button
                type="button"
                className="mc-chat-context-section-title"
                aria-expanded={sideChatsExpanded}
                onClick={() => setSideChatsExpanded((value) => !value)}
              >
                <span>{locale === "en-US" ? "Side chats" : "侧边聊天"}</span>
                <span className="mc-chat-context-section-count">
                  <span aria-hidden="true">·</span>
                  <span>{new Intl.NumberFormat(locale).format(ownedSideChats.length)}</span>
                </span>
                <ResourceSectionChevron size={14} className="mc-chat-context-source-disclosure" data-expanded={sideChatsExpanded} aria-hidden="true" />
              </button>
            </header>
            {sideChatsExpanded && (
              <div className="mc-chat-context-section-content">
                {ownedSideChats.map((sc) => (
                  <div
                    key={sc.id}
                    className="mc-chat-context-environment-row"
                    data-side-chat-id={sc.id}
                    data-active={activeSideChatId === sc.id ? "true" : undefined}
                    style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}
                  >
                    <button
                      type="button"
                      aria-label={locale === "en-US" ? `Open side chat: ${sc.title}` : `打开侧边聊天：${sc.title}`}
                      style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: "6px", background: "transparent", border: "none", color: "inherit", textAlign: "left", padding: 0, cursor: "pointer" }}
                      onClick={() => reopenSideChatThread(sc.id)}
                    >
                      {sc.isStreaming ? (
                        <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                      ) : sc.unread ? (
                        <span
                          aria-label={locale === "en-US" ? "Unread reply" : "未读回复"}
                          data-side-chat-unread="true"
                          style={{ width: "7px", height: "7px", borderRadius: "50%", background: "var(--accent-primary)", flexShrink: 0 }}
                        />
                      ) : (
                        <MessageCirclePlus size={13} aria-hidden="true" />
                      )}
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{sc.title}</span>
                    </button>
                    <button
                      type="button"
                      className="mc-icon-btn"
                      aria-label={locale === "en-US" ? `Archive side chat ${sc.title}` : `归档侧边聊天 ${sc.title}`}
                      title={locale === "en-US" ? "Close side chat" : "关闭并清理侧边聊天"}
                      onClick={async () => {
                        const state = useAppStore.getState();
                        const needsConfirm = sideChatNeedsCloseConfirmation(sc.id, state);
                        const hasActiveTurn = sideChatHasActiveTurn(sc.id, state);
                        if (needsConfirm && (hasActiveTurn || shouldConfirmSideChatClose())) {
                          const isEn = locale === "en-US";
                          const skipNext = { current: false };
                          const confirmed = await showConfirm({
                            title: hasActiveTurn
                              ? (isEn ? "Stop and close side chat?" : "停止并关闭侧边聊天？")
                              : (isEn ? "Close side chat?" : "关闭侧边聊天？"),
                            message: (
                              <div>
                                <p style={{ margin: 0 }}>
                                  {hasActiveTurn
                                    ? (isEn
                                      ? "This side chat has an active response or pending action. Closing it interrupts the run and permanently deletes this side chat."
                                      : "此侧边聊天仍有正在进行的回复或待处理确认。关闭会立即中断并永久删除聊天记录。")
                                    : (isEn
                                      ? "Closing this side chat permanently deletes its conversation history."
                                      : "关闭此侧边聊天将永久删除其聊天记录。")}
                                </p>
                                {!hasActiveTurn && (
                                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 10, cursor: "pointer", fontSize: "var(--text-xs)" }}>
                                    <input
                                      type="checkbox"
                                      onChange={(event) => { skipNext.current = event.target.checked; }}
                                    />
                                    <span>{isEn ? "Don't ask again" : "不再询问"}</span>
                                  </label>
                                )}
                              </div>
                            ),
                            confirmLabel: isEn ? "Close side chat" : "关闭侧边聊天",
                            cancelLabel: isEn ? "Cancel" : "取消",
                            danger: true,
                            initialFocus: "cancel",
                          });
                          if (!confirmed) return;
                          if (skipNext.current && !hasActiveTurn) {
                            setSkipSideChatCloseConfirm(true);
                          }
                        }
                        void discardSideChatThread(sc.id);
                      }}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
        {agentViews.length > 0 && <section
          className="mc-chat-context-card-section"
          data-expanded={effectiveSubagentsExpanded}
          aria-label={tr("子智能体摘要")}
          onClick={subagentsAutoCollapseEnabled ? () => setSubagentsAutoCollapseState("canceled") : undefined}
        >
          <header className="mc-chat-context-section-header">
            <button
              type="button"
              className="mc-chat-context-section-title"
              aria-expanded={effectiveSubagentsExpanded}
              onClick={() => setSubagentsExpanded(!effectiveSubagentsExpanded)}
            >
              <span>{tr("子智能体")}</span>
              {!effectiveSubagentsExpanded && (
                <span className="mc-chat-context-section-count">
                  <span aria-hidden="true">·</span>
                  <span>{new Intl.NumberFormat(locale).format(agentViews.length)}</span>
                </span>
              )}
              <ResourceSectionChevron size={14} className="mc-chat-context-source-disclosure" data-expanded={effectiveSubagentsExpanded} aria-hidden="true" />
            </button>
          </header>
          <CollapsibleSectionBody
            expanded={effectiveSubagentsExpanded}
            reducedMotion={reducedMotion}
            content={
              <div className="mc-chat-context-section-content">
                <div className="mc-chat-context-agents" aria-label={tr("最近的子智能体")}>
                  {avatarViews.slice(0, 4).map((agent) => (
                    <button
                      key={agent.id}
                      type="button"
                      className="mc-chat-context-agent"
                      aria-label={tr("打开子智能体：{v0}", { v0: agent.title })}
                      title={`${agent.teammateName ? `${agent.teammateName} · ` : ""}${agent.title}\n${agent.statusLabel}${agent.summary && agent.summary !== agent.title ? ` · ${agent.summary}` : ""}`}
                      onClick={() => openAgent(agent.id)}
                    >
                      <AgentAvatar identityKey={agent.avatarSeed} status={agent.status} showStatus={false} size="small" />
                    </button>
                  ))}
                  <button type="button" className="mc-chat-context-agent-summary" aria-label={agentSummary} title={agentSummary} onClick={() => openAgent()}>
                    {activeAgentViews.length > 0 && <span>{agentStatusSummary(activeAgentViews)}</span>}
                    {terminalAgentViews.length > 0 && <span className="mc-chat-context-agent-finished">{agentStatusSummary(terminalAgentViews)}</span>}
                  </button>
                </div>
              </div>
            }
          />
        </section>}

        <ConversationResourcesSection key={`outputs:${conversationId}`} section="outputs" items={outputs} conversationId={conversationId} />
        <ConversationResourcesSection
          key={`sources:${conversationId}`}
          section="sources"
          items={sources}
          conversationId={conversationId}
          showEmpty={Boolean(conversationId) && isProjectless}
        />

        {browserTargets.length > 0 && (
          <section className="mc-chat-context-card-section" aria-label={tr("浏览器摘要")}>
            <header className="mc-chat-context-section-header">
            <button
              type="button"
              className="mc-chat-context-section-title"
              onClick={() => openBrowserTarget(browserTargets.find((target) => target.active) ?? browserTargets[0])}
            >
              <span>{tr("浏览器")}</span>
              <small>{browserTargets.length}</small>
            </button>
            </header>
            <div className="mc-chat-context-section-content">
            {browserTargets.slice(0, 2).map((target) => (
              <button
                key={target.id}
                type="button"
                className="mc-chat-context-source"
                title={target.url}
                onClick={() => openBrowserTarget(target)}
              >
                <span>
                  <BrandIcon
                    value={`${target.title || ""} ${target.url}`}
                    iconUrl={target.faviconUrl}
                    websiteUrl={target.url}
                    fallback="web"
                    size={18}
                  />
                </span>
                <span className="mc-chat-context-source-content">
                  <span>{target.title || sourceLabel(target.url)}</span>
                  <small>{sourceLabel(target.url)}</small>
                </span>
              </button>
            ))}
            </div>
          </section>
        )}

        {hasBackgroundTasks && (
          <section className="mc-chat-context-card-section" data-expanded={backgroundTasksExpanded} aria-label={tr("后台任务摘要")}>
            <header className="mc-chat-context-section-header">
              <button type="button" className="mc-chat-context-section-title" aria-expanded={backgroundTasksExpanded} onClick={() => setBackgroundTasksExpanded(current => !current)}>
                <span>{tr("后台任务")}</span>
                {backgroundTaskSummary && <small>{backgroundTaskSummary}</small>}
                {!backgroundTasksExpanded && (
                  <span className="mc-chat-context-section-count">
                    <span aria-hidden="true">·</span>
                    <span>{new Intl.NumberFormat(locale).format(activeBackgroundTasks.length)}</span>
                  </span>
                )}
                <ResourceSectionChevron size={14} className="mc-chat-context-source-disclosure" data-expanded={backgroundTasksExpanded} aria-hidden="true" />
              </button>
              {activeBackgroundTasks.length > 0 && (
                <button
                  type="button"
                  className="mc-chat-context-stop-all"
                  aria-label={tr("停止全部后台终端")}
                  title={tr("停止全部后台终端")}
                  aria-busy={stoppingAllBackground}
                  data-busy={stoppingAllBackground || undefined}
                  disabled={stoppingAllBackground || !isConnected}
                  onClick={() => void stopAllBackgroundCommands()}
                >
                  {stoppingAllBackground
                    ? <LoaderCircle size={13} className="mc-chat-context-spinner" aria-hidden="true" />
                    : <Square size={12} aria-hidden="true" />}
                </button>
              )}
            </header>
            <CollapsibleSectionBody
              expanded={backgroundTasksExpanded}
              reducedMotion={reducedMotion}
              content={
                <div className="mc-chat-context-section-content">
                  {activeBackgroundTasks.map((task) => {
                    const commandLabel = task.description?.trim() || task.command;
                    const statusLabel = backgroundTaskStatusLabel(tr, task);
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className="mc-chat-context-task-row"
                        aria-label={tr("查看后台任务：{v0}", { v0: commandLabel })}
                        title={task.command}
                        onClick={() => openBackgroundCommand(conversationId!, task.id)}
                      >
                        <span className="mc-chat-context-task-leading" aria-hidden="true">
                          <SquareTerminal size={15} />
                        </span>
                        <span className="mc-chat-context-task-copy">
                          <span>{commandLabel}</span>
                          <small>{statusLabel}</small>
                        </span>
                      </button>
                    );
                  })}
                </div>
              }
            />
          </section>
        )}
      </div>
      </div>
    </ContextCardSurface>}
    </AnimatePresence>
  );
};
