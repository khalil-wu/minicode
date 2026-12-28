import { useSyncExternalStore } from "react";
import * as desktopRuntime from "../desktop/runtime";
import type { CompletionNotification } from "../protocol/notification-types";
import type { ScheduledTaskRunEntry } from "../stores/types";
import { useAppStore } from "../stores";
import { recordPetCompletionNotification } from "../pets/pet-notification-receipts";

export interface DesktopDotNotificationEvent {
  type?: "delivered" | "cleared";
  unreadDotCount?: number;
  // Also accept the legacy status/activeCount shape. Preload forwards the event unchanged.
  status?: "delivered" | "cleared" | string;
  dotId?: string | null;
  conversationId?: string | null;
  title?: string;
  body?: string;
  activeCount?: number;
}

const activeDotsById = new Map<string, string>();
let dotUnreadConversationIds: ReadonlySet<string> = new Set();
const dotUnreadListeners = new Set<() => void>();

const publishDotUnread = () => {
  const next = new Set<string>(activeDotsById.values());
  if (next.size === dotUnreadConversationIds.size && [...next].every((id) => dotUnreadConversationIds.has(id))) {
    return;
  }
  dotUnreadConversationIds = next;
  for (const listener of dotUnreadListeners) listener();
};

export const subscribeDotUnreadConversations = (listener: () => void): (() => void) => {
  dotUnreadListeners.add(listener);
  return () => { dotUnreadListeners.delete(listener); };
};

export const getDotUnreadConversationIds = (): ReadonlySet<string> => dotUnreadConversationIds;

export const hasDotUnreadForConversation = (conversationId: string): boolean =>
  dotUnreadConversationIds.has(conversationId.trim());

export const useDotUnreadConversationIds = (): ReadonlySet<string> =>
  useSyncExternalStore(subscribeDotUnreadConversations, getDotUnreadConversationIds, getDotUnreadConversationIds);

export const clearDotUnreadForConversation = (conversationId: string): void => {
  const cid = conversationId.trim();
  if (!cid) return;
  let removed = false;
  for (const [dotId, ownerId] of activeDotsById.entries()) {
    if (ownerId === cid) {
      activeDotsById.delete(dotId);
      removed = true;
    }
  }
  if (removed) publishDotUnread();
};

const isConversationVisible = (
  conversationId: string,
  state: ReturnType<typeof useAppStore.getState>,
): boolean => {
  try {
    const fn = desktopRuntime.desktopNotificationConversationVisible;
    if (typeof fn === "function") {
      return fn(
        conversationId,
        state.conversationId,
        state.settingsOpen || state.modelsOpen,
        state.pendingConversationSwitchId,
      );
    }
  } catch {
    // Partial test mocks of ../desktop/runtime may omit desktopNotificationConversationVisible.
  }
  return Boolean(
    conversationId
    && conversationId === state.conversationId
    && !state.settingsOpen
    && !state.modelsOpen
    && !state.pendingConversationSwitchId,
  );
};

export const applyDesktopDotNotificationEvent = (
  payload: DesktopDotNotificationEvent | null | undefined,
  options?: { isWindowFocused?: boolean },
): void => {
  if (!payload || typeof payload !== "object") return;
  const status = payload.type ?? (typeof payload.status === "string" ? payload.status.trim().toLowerCase() : "");
  const dotId = typeof payload.dotId === "string" && payload.dotId.trim() ? payload.dotId.trim() : "";
  const cid = typeof payload.conversationId === "string" && payload.conversationId.trim()
    ? payload.conversationId.trim()
    : "";

  if (status === "delivered") {
    if (!cid) return;
    const state = useAppStore.getState();
    const visible = isConversationVisible(cid, state);
    const focused = options?.isWindowFocused ?? (typeof document !== "undefined" ? (!document.hidden && document.hasFocus()) : true);
    if (visible && focused) return;
    activeDotsById.set(dotId || `conv:${cid}`, cid);
    publishDotUnread();
    return;
  }

  if (status === "cleared") {
    let changed = false;
    if (dotId && activeDotsById.delete(dotId)) changed = true;
    if (cid) {
      for (const [key, ownerId] of activeDotsById.entries()) {
        if (ownerId === cid && (!dotId || key === dotId || key === `conv:${cid}`)) {
          activeDotsById.delete(key);
          changed = true;
        }
      }
    }
    if (!dotId && !cid && (payload.unreadDotCount ?? payload.activeCount) === 0 && activeDotsById.size > 0) {
      activeDotsById.clear();
      changed = true;
    }
    if (changed) publishDotUnread();
  }
};

export const resetDotUnreadForTests = (): void => {
  activeDotsById.clear();
  dotUnreadConversationIds = new Set();
  for (const listener of dotUnreadListeners) listener();
};

export const notifyCompletedTurn = (
  conversationId: string, notification: CompletionNotification | null | undefined,
  identity: { turnId?: string; messageId?: string },
) => {
  recordPetCompletionNotification(conversationId, notification, identity);
  if (!notification?.eligible || notification.body === null) return;
  const state = useAppStore.getState();
  const conversation = state.conversations.find(item => item.id === conversationId);
  const title = conversation?.title || "回合完成";
  const api = desktopRuntime.desktop();
  if (!api?.notify) return;
  // A suppressed ordinary completion is final. Dot has its own source and preference.
  void Promise.resolve(api.notify({
    kind: "completion",
    title,
    body: notification.body,
    target: { kind: "conversation", conversationId },
    ...identity,
  })).catch(() => {});
};

const observedRunsByWorkspace = new Map<string, Map<string, string>>();

export const notifyScheduledCompletions = (workspaceRoot: string, runs: ScheduledTaskRunEntry[]) => {
  const previous = observedRunsByWorkspace.get(workspaceRoot);
  observedRunsByWorkspace.set(workspaceRoot, new Map(runs.map(run => [run.id, run.status])));
  if (previous === undefined) return;
  for (const run of runs) {
    if (run.conversation_id && run.completion_notification && run.status !== previous.get(run.id)
      && ["completed", "partial", "failed", "cancelled"].includes(run.status)) {
      notifyCompletedTurn(run.conversation_id, run.completion_notification, { messageId: run.message_id });
    }
  }
};
