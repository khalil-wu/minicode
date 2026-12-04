import { desktop, desktopNotificationConversationVisible } from "../desktop/runtime";
import type { CompletionNotification } from "../protocol/notification-types";
import type { ScheduledTaskRunEntry } from "../stores/types";
import { useAppStore } from "../stores";
import { recordPetCompletionNotification } from "../pets/petNotificationReceipts";

let dotNotificationsEnabled = false;

export const setDotNotificationsEnabled = (enabled: boolean): void => {
  dotNotificationsEnabled = Boolean(enabled);
};

export const isDotNotificationsEnabled = (): boolean => dotNotificationsEnabled;

export interface DotAlertPayload {
  conversationId: string;
  title: string;
  body: string;
  dotId?: string;
  turnId?: string;
  messageId?: string;
  taskId?: string;
  requestId?: string;
  conversationVisible?: boolean;
}

export const notifyDotAlert = (payload: DotAlertPayload): void => {
  const api = desktop();
  if (!api?.notify) return;
  const state = useAppStore.getState();
  const visible = payload.conversationVisible ?? desktopNotificationConversationVisible(
    payload.conversationId,
    state.conversationId,
    state.settingsOpen || state.modelsOpen,
    state.pendingConversationSwitchId,
  );
  const dotId = payload.dotId
    || [payload.conversationId, payload.requestId || payload.turnId || payload.messageId || payload.taskId || "dot"].join(":");
  const dotNotification = {
    kind: "dot" as const,
    title: payload.title,
    body: payload.body,
    conversationId: payload.conversationId,
    dotId,
    ...(payload.turnId ? { turnId: payload.turnId } : {}),
    ...(payload.messageId ? { messageId: payload.messageId } : {}),
    ...(payload.taskId ? { taskId: payload.taskId } : {}),
    ...(payload.requestId ? { requestId: payload.requestId } : {}),
    target: {
      kind: "conversation" as const,
      conversationId: payload.conversationId,
      ...(payload.requestId ? { requestId: payload.requestId, approvalId: payload.requestId, focusPrompt: true } : {}),
      ...(payload.turnId ? { turnId: payload.turnId } : {}),
    },
    conversationVisible: visible,
  };
  void api.notify(dotNotification as unknown as Parameters<typeof api.notify>[0]);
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
  void desktop()?.notify({ kind: "completion", title,
    body: notification.body, target: { kind: "conversation", conversationId }, ...identity });
  if (dotNotificationsEnabled) {
    const visible = desktopNotificationConversationVisible(
      conversationId,
      state.conversationId,
      state.settingsOpen || state.modelsOpen,
      state.pendingConversationSwitchId,
    );
    const windowHidden = typeof document !== "undefined" && (document.hidden || !document.hasFocus());
    if (!visible || windowHidden) {
      notifyDotAlert({
        conversationId,
        title,
        body: notification.body,
        dotId: [conversationId, "completion", identity.turnId || identity.messageId || "turn"].join(":"),
        turnId: identity.turnId,
        messageId: identity.messageId,
        conversationVisible: visible,
      });
    }
  }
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
