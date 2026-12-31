import { useAppStore } from "../stores";
import type { AppStore } from "../stores/types";
import { projectOwnsWorkspace } from "../lib/project-registry";
import { workspaceDisplayName } from "../lib/workspace-display";
import { orderSidebarItems } from "../shell/sidebar-order";
import { desktop, runtime, type DesktopTaskPresence, type DesktopTaskPresenceUsageLimit } from "./runtime";
import { pushToast } from "../overlays/ToastContainer";
import { getAppLocale, translateApp } from "../i18n";

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(Math.round(tokens));
}

function buildUsageLimits(state: AppStore): DesktopTaskPresenceUsageLimit[] {
  const limits: DesktopTaskPresenceUsageLimit[] = [];
  const ctx = state.contextUsage;
  if (ctx && Number.isFinite(ctx.used) && Number.isFinite(ctx.limit) && ctx.limit > 0) {
    const pct = Math.min(100, Math.max(0, Math.round((ctx.used / ctx.limit) * 100)));
    limits.push({
      id: "context-window",
      label: `${translateApp("上下文")} ${pct}% (${formatCompactTokens(ctx.used)} / ${formatCompactTokens(ctx.limit)})`,
    });
  }
  const totals = state.usageTotals;
  if (totals && totals.turns > 0) {
    const totalTokens = (totals.input || 0) + (totals.output || 0);
    if (totalTokens > 0) {
      const prefix = getAppLocale() === "en-US" ? "Session usage" : "会话用量";
      limits.push({
        id: "session-tokens",
        label: `${prefix} ${formatCompactTokens(totalTokens)} tokens (${totals.turns})`,
      });
    }
  }
  return limits;
}

function visibleInTaskPresence(conversation: AppStore["conversations"][number]): boolean {
  return !conversation.ephemeral && !conversation.archived && !conversation.attachedToThreadId && conversation.conversationType !== "side_chat";
}

export function buildTaskPresenceSnapshot(state: AppStore): DesktopTaskPresence {
  const activeIds = new Set(state.isConnected ? state.runtimeSession?.active_stream_conversation_ids ?? [] : []);
  const runningChild = state.isConnected && state.runtimeSession?.active_subagents?.some(agent => agent.status === "running");
  const conversations = state.conversations.filter(visibleInTaskPresence);
  const pins = new Map(state.pinnedConversationIds.map((id, index) => [id, index]));
  const pinned = conversations.filter(conversation => conversation.pinned).sort((left, right) =>
    state.pinnedConversationSortMode === "updated_at" ? right.updatedAt.localeCompare(left.updatedAt)
      : (pins.get(left.id) ?? pins.size) - (pins.get(right.id) ?? pins.size)
        || (left.pinnedAt ?? "").localeCompare(right.pinnedAt ?? ""));
  const unpinned = conversations.filter(conversation => !conversation.pinned).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const chatSortMode = state.sidebarOrder?.chat_sort_mode ?? state.sidebarOrder?.sort_mode;
  const recent = chatSortMode === "manual" && state.sidebarOrder
    ? orderSidebarItems(unpinned, state.sidebarOrder.recent_thread_ids, conversation => conversation.id) : unpinned;
  const ordered = [...pinned, ...recent];
  const thread = (conversation: AppStore["conversations"][number]) => {
    const root = conversation.workspaceRoot || conversation.worktreePath || "";
    const project = state.recentWorkspaces.find(project => projectOwnsWorkspace(project, root));
    return {
      conversationId: conversation.id,
      title: conversation.title.trim() || translateApp("新聊天"),
      projectLabel: project?.name || workspaceDisplayName(root),
      isProjectless: Boolean(conversation.projectlessOutputDir) || !root,
    };
  };
  const usageLimits = buildUsageLimits(state);
  return {
    hasRunningLocalTask: !runtime()?.remoteHost && (activeIds.size > 0 || Boolean(runningChild)),
    runningThreads: ordered.filter(conversation => activeIds.has(conversation.id)).map(thread),
    unreadThreads: ordered.filter(conversation => conversation.hasUnreadTurn).map(thread),
    pinnedThreads: pinned.map(thread),
    recentThreads: recent.filter(conversation => !conversation.hasUnreadTurn).map(thread),
    ...(usageLimits.length > 0 ? { usageLimits } : {}),
  };
}

export function startTaskPresenceMirror(): () => void {
  const native = desktop();
  if (!native) return () => {};
  let published = "";
  const knownTitles = new Map<string, string>();
  const syncKnownTitles = (conversations: AppStore["conversations"], notifyDiffs: boolean) => {
    const nextIds = new Set<string>();
    for (const conversation of conversations) {
      if (!visibleInTaskPresence(conversation)) continue;
      const nextTitle = conversation.title.trim() || translateApp("新聊天");
      nextIds.add(conversation.id);
      const prevTitle = knownTitles.get(conversation.id);
      if (notifyDiffs && prevTitle !== undefined && prevTitle !== nextTitle) {
        void native.taskPresence.updateThreadTitle?.(conversation.id, nextTitle)
          ?.catch(error => pushToast(String(error), "error"));
      }
      knownTitles.set(conversation.id, nextTitle);
    }
    for (const existingId of [...knownTitles.keys()]) {
      if (!nextIds.has(existingId)) knownTitles.delete(existingId);
    }
  };
  const publish = (notifyTitleDiffs = false) => {
    const state = useAppStore.getState();
    syncKnownTitles(state.conversations, notifyTitleDiffs);
    const snapshot = buildTaskPresenceSnapshot(state);
    const serialized = JSON.stringify(snapshot);
    if (serialized === published) return;
    published = serialized;
    void native.taskPresence.update(snapshot).catch(error => pushToast(String(error), "error"));
  };
  publish(false);
  const unsubscribe = useAppStore.subscribe(state => [state.isConnected, state.runtimeSession, state.conversations,
    state.pinnedConversationIds, state.pinnedConversationSortMode, state.sidebarOrder, state.recentWorkspaces,
    state.contextUsage, state.usageTotals], () => publish(true),
  { equalityFn: (left, right) => left.every((value, index) => value === right[index]) });
  return () => {
    unsubscribe();
    void native.taskPresence.clear().catch(error => pushToast(String(error), "error"));
  };
}
