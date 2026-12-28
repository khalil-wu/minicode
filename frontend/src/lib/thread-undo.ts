import { isSavedSideChat } from "../chat/active-conversation";
import { setConversationArchived } from "../chat/archive-conversation";
import { recordQueuedMessageUndo } from "../composer/queued-message-undo";
import { translateApp as tr } from "../i18n";
import type { ConversationPinSetCommand } from "../protocol/conversation-types";
import type { CommandResultEvent } from "../protocol/events";
import { useAppStore } from "../stores";

const THREAD_UNDO_EXPIRES_MS = 60_000;

export function survivingBeforeId(
  previousIds: readonly string[],
  previousIndex: number,
  currentIds: readonly string[],
): string | null {
  if (previousIndex < 0 || previousIndex >= previousIds.length) return null;
  const targetId = previousIds[previousIndex];
  const remaining = currentIds.filter((id) => id !== targetId);
  const remainingSet = new Set(remaining);
  const nextSurviving = previousIds.slice(previousIndex + 1).find((id) => remainingSet.has(id));
  if (nextSurviving !== undefined) return nextSurviving;
  const previousSurviving = [...previousIds.slice(0, previousIndex)]
    .reverse()
    .find((id) => remainingSet.has(id));
  if (previousSurviving === undefined) return null;
  return remaining[remaining.indexOf(previousSurviving) + 1] ?? null;
}

export function currentPinnedIdsFromStore(): string[] {
  const state = useAppStore.getState();
  const pinnedActive = state.conversations.filter(
    (item) => item.pinned && !item.archived && item.conversationType !== "side_chat",
  );
  const pinnedSet = new Set(pinnedActive.map((item) => item.id));
  const ordered: string[] = [];
  for (const id of state.pinnedConversationIds) {
    if (pinnedSet.has(id) && !ordered.includes(id)) ordered.push(id);
  }
  for (const item of pinnedActive) {
    if (!ordered.includes(item.id)) ordered.push(item.id);
  }
  return ordered;
}

export async function executePinWithUndo({
  conversationId,
  pinned,
  sendPinCommand,
  isSucceeded,
  onError,
}: {
  conversationId: string;
  pinned: boolean;
  sendPinCommand: (command: ConversationPinSetCommand) => Promise<CommandResultEvent>;
  isSucceeded: (event: CommandResultEvent) => boolean;
  onError: (message: string) => void;
}): Promise<CommandResultEvent | undefined> {
  const state = useAppStore.getState();
  const target = state.conversations.find((item) => item.id === conversationId);
  const eligible = Boolean(target && !target.archived && target.conversationType !== "side_chat");
  const previousPinnedIds = currentPinnedIdsFromStore();
  const previousIndex = previousPinnedIds.indexOf(conversationId);

  const result = await sendPinCommand({
    type: "conversation.pin.set",
    conversation_id: conversationId,
    pinned,
  });
  if (!isSucceeded(result)) {
    onError(result.message || tr("聊天操作未完成，请重试。"));
    return result;
  }
  if (!eligible) return result;

  let lastPinnedIds = previousPinnedIds;
  let lastPinnedIndex = previousIndex;
  let lastSectionId = typeof result.data?.previous_section_id === "string"
    ? result.data.previous_section_id
    : undefined;
  let lastSectionItemKeys = Array.isArray(result.data?.previous_section_item_keys)
    ? result.data.previous_section_item_keys.filter((item): item is string => typeof item === "string")
    : undefined;

  const captureSectionSnapshot = (event: CommandResultEvent) => {
    if (typeof event.data?.previous_section_id === "string") {
      lastSectionId = event.data.previous_section_id;
    }
    if (Array.isArray(event.data?.previous_section_item_keys)) {
      lastSectionItemKeys = event.data.previous_section_item_keys.filter(
        (item): item is string => typeof item === "string",
      );
    }
  };

  recordQueuedMessageUndo({
    ownerId: conversationId,
    expiresAfterMs: THREAD_UNDO_EXPIRES_MS,
    switchToOwnerOnRestore: false,
    undoToast: tr(pinned ? "已取消固定聊天" : "已固定聊天"),
    undo: async () => {
      const latest = useAppStore.getState().conversations.find((item) => item.id === conversationId);
      if (!latest || latest.archived) {
        throw new Error(tr("无法撤销固定状态，请重试。"));
      }
      if (pinned) {
        const snapshotIds = currentPinnedIdsFromStore();
        const snapshotIndex = snapshotIds.indexOf(conversationId);
        if (snapshotIndex >= 0) {
          lastPinnedIds = snapshotIds;
          lastPinnedIndex = snapshotIndex;
        }
      }
      let undoCommand: ConversationPinSetCommand;
      if (!pinned && lastPinnedIndex >= 0) {
        const beforeId = survivingBeforeId(lastPinnedIds, lastPinnedIndex, currentPinnedIdsFromStore());
        undoCommand = {
          type: "conversation.pin.set",
          conversation_id: conversationId,
          pinned: true,
          ...(beforeId ? { before_conversation_id: beforeId } : {}),
        };
      } else {
        undoCommand = {
          type: "conversation.pin.set",
          conversation_id: conversationId,
          pinned: !pinned,
          ...(pinned && lastSectionId
            ? {
                restore_section_id: lastSectionId,
                ...(lastSectionItemKeys ? { previous_section_item_keys: lastSectionItemKeys } : {}),
              }
            : {}),
        };
      }
      const undoResult = await sendPinCommand(undoCommand);
      if (!isSucceeded(undoResult)) {
        throw new Error(undoResult.message || tr("无法撤销固定状态，请重试。"));
      }
      captureSectionSnapshot(undoResult);
    },
    redo: async () => {
      const latest = useAppStore.getState().conversations.find((item) => item.id === conversationId);
      if (!latest || latest.archived) {
        throw new Error(tr("无法重做固定状态，请重试。"));
      }
      if (!pinned) {
        const snapshotIds = currentPinnedIdsFromStore();
        const snapshotIndex = snapshotIds.indexOf(conversationId);
        if (snapshotIndex >= 0) {
          lastPinnedIds = snapshotIds;
          lastPinnedIndex = snapshotIndex;
        }
      }
      let redoCommand: ConversationPinSetCommand;
      if (pinned && lastPinnedIndex >= 0) {
        const beforeId = survivingBeforeId(lastPinnedIds, lastPinnedIndex, currentPinnedIdsFromStore());
        redoCommand = {
          type: "conversation.pin.set",
          conversation_id: conversationId,
          pinned: true,
          ...(beforeId ? { before_conversation_id: beforeId } : {}),
        };
      } else {
        redoCommand = {
          type: "conversation.pin.set",
          conversation_id: conversationId,
          pinned,
          ...(!pinned && lastSectionId
            ? {
                restore_section_id: lastSectionId,
                ...(lastSectionItemKeys ? { previous_section_item_keys: lastSectionItemKeys } : {}),
              }
            : {}),
        };
      }
      const redoResult = await sendPinCommand(redoCommand);
      if (!isSucceeded(redoResult)) {
        throw new Error(redoResult.message || tr("无法重做固定状态，请重试。"));
      }
      captureSectionSnapshot(redoResult);
    },
  });
  return result;
}

// 509236.9d5822ab29.js, aR. Only the selected row opens a new chat.
// session.restored marks that same row pending until conversation.switched.
export function isActiveArchiveTarget(id: string) {
  const state = useAppStore.getState();
  const pending = state.pendingConversationSwitchId ?? state.pendingConversationCreateId;
  return state.conversationId === id && (!pending || pending === id);
}

export async function executeArchiveWithUndo({
  conversationId,
  isCurrentScope,
  archiveCommand = setConversationArchived,
  isSucceeded,
  onError,
}: {
  conversationId: string;
  isCurrentScope: () => boolean;
  archiveCommand?: typeof setConversationArchived;
  isSucceeded: (event: CommandResultEvent) => boolean;
  onError: (message: string) => void;
}): Promise<CommandResultEvent | undefined> {
  const initial = useAppStore.getState();
  const target = initial.conversations.find((item) => item.id === conversationId);
  const side = initial.sideChats[conversationId];
  const savedSide = isSavedSideChat(target, side);
  let wasActive = !savedSide && isActiveArchiveTarget(conversationId);
  let wasPinned = !savedSide && Boolean(target?.pinned);
  let previousPinnedIds = currentPinnedIdsFromStore();
  let previousPinnedIndex = previousPinnedIds.indexOf(conversationId);
  const eligible = !target?.archived && !side?.archived && (savedSide || Boolean(target && target.conversationType !== "side_chat"));

  const result = await archiveCommand(conversationId, true, wasActive ? "home" : undefined);
  if (!isSucceeded(result)) {
    onError(result.message || tr("聊天操作未完成，请重试。"));
    return result;
  }
  if (!eligible || !isCurrentScope()) return result;

  // Track whether the user actively navigated to a different chat (including Home / New Chat) after archiving.
  let landingConversationId: string | null | undefined;
  let userNavigatedElsewhere = false;
  let unsubscribeNavigation: (() => void) | undefined;
  const armNavigationTracker = () => {
    unsubscribeNavigation?.();
    unsubscribeNavigation = undefined;
    userNavigatedElsewhere = false;
    if (!wasActive) {
      landingConversationId = undefined;
      return;
    }
    landingConversationId = useAppStore.getState().conversationId;
    unsubscribeNavigation = useAppStore.subscribe((next, previous) => {
      if (next.conversationId === previous.conversationId) {
        if (
          next.conversationId === null
          && next.activeConversationDraftId !== previous.activeConversationDraftId
        ) {
          userNavigatedElsewhere = true;
        }
        return;
      }
      if (next.conversationId === null) {
        if (landingConversationId === conversationId) {
          landingConversationId = null;
        } else if (landingConversationId !== null) {
          userNavigatedElsewhere = true;
        }
        return;
      }
      if (landingConversationId === conversationId && next.conversationId !== conversationId) {
        landingConversationId = next.conversationId;
        return;
      }
      if (next.conversationId !== landingConversationId && next.conversationId !== conversationId) {
        userNavigatedElsewhere = true;
      }
    });
  };
  armNavigationTracker();

  recordQueuedMessageUndo({
    ownerId: conversationId,
    expiresAfterMs: THREAD_UNDO_EXPIRES_MS,
    switchToOwnerOnRestore: false,
    undoToast: tr("已恢复聊天"),
    onFinalize: () => {
      unsubscribeNavigation?.();
      unsubscribeNavigation = undefined;
    },
    undo: async () => {
      if (!isCurrentScope()) throw new Error(tr("无法取消归档聊天，请重试。"));
      const beforeId = wasPinned && previousPinnedIndex >= 0
        ? survivingBeforeId(previousPinnedIds, previousPinnedIndex, currentPinnedIdsFromStore())
        : null;
      const undoResult = await archiveCommand(
        conversationId,
        false,
        undefined,
        wasPinned
          ? {
              restorePin: true,
              ...(beforeId ? { beforeConversationId: beforeId } : {}),
            }
          : undefined,
      );
      if (!isSucceeded(undoResult)) {
        throw new Error(undoResult.message || tr("无法取消归档聊天，请重试。"));
      }
    },
    onUndoSuccess: () => {
      unsubscribeNavigation?.();
      unsubscribeNavigation = undefined;
      if (isCurrentScope() && wasActive && !userNavigatedElsewhere) {
        const current = useAppStore.getState();
        if (!current.pendingConversationSwitchId && current.conversationId !== conversationId) {
          current.requestConversationSwitch(conversationId);
        }
      }
    },
    redo: async () => {
      if (!isCurrentScope()) throw new Error(tr("无法重新归档聊天，请重试。"));
      const current = useAppStore.getState();
      const latest = current.conversations.find((item) => item.id === conversationId);
      wasActive = !savedSide && isActiveArchiveTarget(conversationId);
      wasPinned = !savedSide && Boolean(latest?.pinned);
      previousPinnedIds = currentPinnedIdsFromStore();
      previousPinnedIndex = previousPinnedIds.indexOf(conversationId);
      const redoResult = await archiveCommand(conversationId, true, wasActive ? "home" : undefined);
      if (!isSucceeded(redoResult)) {
        throw new Error(redoResult.message || tr("无法重新归档聊天，请重试。"));
      }
      armNavigationTracker();
    },
  });
  return result;
}
