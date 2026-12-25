import { isDesktop } from "../desktop/runtime";
import { getWebSocket } from "../hooks/useWebSocket";
import { formatSourceMessage, getAppLocale } from "../i18n";
import { archiveScope } from "../lib/archive-confirmation";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { currentSettingsHost } from "../protocol/settings-host";
import { commandResultSucceeded, LONG_COMMAND_RESULT_TIMEOUT_MS, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";

// dlkQ.x tracks pending deletion by host and thread, including the items
// waiting behind the in-flight one. A native menu reply can arrive late.
const pending = new Set<string>();
const key = (scope: string, id: string) => scope + ":" + id;
export const isSidebarDeletePending = (id: string) => pending.size > 0 && pending.has(key(archiveScope(), id));

function deleteMessage(count: number, name: string, value = count) {
  const prefix = count === 1 ? "sidebarElectron.deleteThreadDialog." : "sidebarElectron.deleteThreadsDialog.";
  return formatSourceMessage(getAppLocale(), { id: prefix + name }, { count: value });
}

export const deleteDialogOptions = (count: number) => ({
  variant: "thread-delete" as const, danger: true, initialFocus: "confirm" as const,
  title: deleteMessage(count, "title"), message: deleteMessage(count, "description"),
  confirmLabel: deleteMessage(1, "confirm"), cancelLabel: deleteMessage(1, "cancel"),
});

type Selection = {
  threads: ConversationMeta[];
  isCurrent: () => boolean;
  ownsThread: (id: string, live: ConversationMeta | undefined) => boolean;
};

// h95v.n allows deletion only when all entries have a concrete local thread.
// The local WS directory projects threadSource, and has no durable host.
export function selectedChatDeletion({ threads, isCurrent, ownsThread }: Selection) {
  const scope = archiveScope();
  const available = () => useAppStore.getState().isConnected && !!getWebSocket()?.sessionId
    && currentSettingsHost().kind === "local" && archiveScope() === scope;
  const busy = (chat: ConversationMeta) => pending.has(key(scope, chat.id));
  if (!available() || threads.some(chat => !chat.id || chat.threadSource === "aeon" || busy(chat))) return;
  const ids = new Set(threads.map(chat => chat.id));
  if (ids.size !== threads.length) return;
  let list: ConversationMeta[] | undefined;
  let byId = new Map<string, ConversationMeta>();
  const sameTarget = (chat: ConversationMeta) => {
    const { conversations } = useAppStore.getState();
    if (list !== conversations) {
      list = conversations;
      byId = new Map(conversations.filter(item => ids.has(item.id)).map(item => [item.id, item]));
    }
    const live = byId.get(chat.id);
    return !!live && !live.archived && ownsThread(chat.id, live) && live.createdAt === chat.createdAt
      && live.threadSource === chat.threadSource && !!live.gitIsolated === !!chat.gitIsolated;
  };

  // s4nN closes the dialog before dispatch. Reopening from a toast is a
  // fresh confirmation for the failures only, even if the reader changed.
  async function confirm(targets: ConversationMeta[], current?: () => boolean) {
    const count = targets.length;
    let { conversationId, activeConversationDraftId, workingDirectory } = useAppStore.getState();
    const ownsReader = () => {
      const state = useAppStore.getState();
      return state.conversationId === conversationId && state.activeConversationDraftId === activeConversationDraftId
        && state.workingDirectory === workingDirectory
        && !state.pendingConversationSwitchId && !state.pendingConversationCreateId;
    };
    const valid = () => available() && ownsReader() && (!current || current())
      && targets.every(chat => !busy(chat) && sameTarget(chat));
    if (!valid()) return;
    const options = deleteDialogOptions(count);
    if (!await showConfirm({ ...options, subscribe: useAppStore.subscribe, resolveOptions: () => valid() ? options : null }) || !valid()) return;
    const failed: ConversationMeta[] = [];
    let warning = "";
    for (const chat of targets) pending.add(key(scope, chat.id));
    try {
      // s4nN leaves a selected route before the first command. Use the
      // sidebar's normal draft selection so a background switch from the
      // service cannot seize the foreground or replace a saved home draft.
      if (targets.some(chat => chat.id === conversationId)) {
        const state = useAppStore.getState();
        state.startConversationDraft(currentNewConversationOptions(state));
        ({ conversationId, activeConversationDraftId, workingDirectory } = useAppStore.getState());
      }
      for (const [index, chat] of targets.entries()) {
        if (!available() || !ownsReader() || !sameTarget(chat)) {
          failed.push(...targets.slice(index));
          break;
        }
        try {
          const result = await sendClientCommandAwaitResult({
            type: "conversation.delete", conversation_id: chat.id,
            cleanup_worktree: !!chat.gitIsolated, client_resource_cleanup: isDesktop(),
          }, "conversation.delete", { silent: true, timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS });
          const data = result.data;
          // A previous deletion can also remove an attached chat. Only
          // tolerate the exact missing-id reply for a multi-item request.
          if (count > 1 && data?.conversation_id === chat.id && result.message === "Conversation '" + chat.id + "' not found") continue;
          if (!commandResultSucceeded(result) || data?.deleted !== true || (data.conversation_id && data.conversation_id !== chat.id)) {
            failed.push(chat);
            continue;
          }
          if (data.attached_deletion_incomplete || (Array.isArray(data.failed_attached_ids) && data.failed_attached_ids.length)) {
            warning = formatSourceMessage(getAppLocale(), { id: "localConversation.attachedThreadDeletionIncomplete" });
          } else if (result.level === "warning" && !warning) warning = result.message;
        } catch {
          failed.push(chat);
        }
      }
    } finally {
      for (const chat of targets) pending.delete(key(scope, chat.id));
    }
    if (failed.length) {
      const retry = available() && failed.every(sameTarget) ? {
        id: "retry-delete:" + failed[0].id, label: deleteMessage(1, "retry"),
        onClick: () => { void confirm(failed); },
      } : undefined;
      pushToast(deleteMessage(count, "error", failed.length), "error", 6000, retry);
    } else if (warning) pushToast(warning, "warning", 7000);
    else pushToast(deleteMessage(count, "success"), "success");
  }
  return () => { void confirm(threads, isCurrent); };
}
