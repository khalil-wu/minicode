import { useI18n } from "../i18n";
import { AlertTriangle, ArrowDown, ArrowUp, CornerDownLeft, Copy, ListEnd, MessageCirclePlus, MoreHorizontal, Pencil, Play, RotateCcw, Trash2, X } from "../lib/icons";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { useShallow } from "zustand/react/shallow";
import type { ChatMessage } from "../stores/types";
import { captureSteerTurnId } from "../lib/steer-command";
import { pushToast } from "../overlays/ToastContainer";
import { showConfirm } from "../overlays/DialogService";
import { beginQueuedMessageEdit, deleteQueuedMessage } from "./queued-message-edit";
import { userMessageAttachmentsForTransport } from "../chat/user-message-input";
import { userMessageRows } from "../chat/user-message-rows";
import type { ComposerAttachment, MessageContextRef } from "../stores/types";
import { cloneDiffComment } from "../lib/diff-comments";
import { artifactResourceUrl } from "../lib/artifact-resource";
import { chatFileIcon } from "../lib/chat-file-icons";
import { getWebSocket } from "../hooks/useWebSocket";
import { openAttachmentPreview, openLocalFilePreview } from "../chat/open-attachment-preview";
import { openNewSideChat } from "../chat/open-side-chat";
import { isDesktop } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { QueuedMessagePreview } from "./QueuedMessagePreview";
import { formatShortcut } from "../lib/keyboard-shortcuts";

const NO_MESSAGES: ChatMessage[] = [];
const STEER_TIP_DISMISSED_KEY = "minicode.composer.followUpSteerTipDismissed";
const STEER_TIP_SEEN_KEY = "minicode.composer.firstSteerTriggered";

function readStorageFlag(key: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

function writeStorageFlag(key: string, value: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value) localStorage.setItem(key, "true");
    else localStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

type QueuedDeliveryState = {
  kind: "error" | "unconfirmed";
  reason?: string;
};

const reorderPreview = (text: string): string => {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 80 ? `${collapsed.slice(0, 79)}…` : collapsed;
};

export const QueuedMessageList = ({ wide = false, minimal = false, ownerId }: { wide?: boolean; minimal?: boolean; ownerId?: string }) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const queuedMessages = useAppStore(useShallow((state) => userMessageRows(
    ownerId ? state.sideChats[ownerId]?.messages ?? NO_MESSAGES : state.messages,
  ).queued));
  const conversationId = useAppStore((state) => ownerId ?? state.conversationId);
  const isStreaming = useAppStore((state) => ownerId ? state.sideChats[ownerId]?.isStreaming : state.isStreaming);
  const isConnected = useAppStore((state) => state.isConnected);
  const localFollowUpBehavior = useAppStore((state) => state.followUpBehavior);
  const setFollowUpBehavior = useAppStore((state) => state.setFollowUpBehavior);
  const sendShortcut = useAppStore((state) => state.sendShortcut);
  const { preferences: desktopPreferences, update: updateDesktopPreferences } = useDesktopPreferences();
  const followUpBehavior = desktopPreferences?.followUpBehavior ?? localFollowUpBehavior;
  const isQueueingEnabled = followUpBehavior === "queue";
  const queueShortcut = formatShortcut(sendShortcut === "enter" ? "Mod+Enter" : "Mod+Shift+Enter");
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [previewMessageId, setPreviewMessageId] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const setPreviewOpen = useCallback((messageId: string, open: boolean) => {
    setPreviewMessageId(current => open ? messageId : current === messageId ? null : current);
  }, []);
  const [resumingQueue, setResumingQueue] = useState(false);
  const [deliveryStateById, setDeliveryStateById] = useState<Record<string, QueuedDeliveryState>>({});
  const [steerTipVisible, setSteerTipVisible] = useState(
    () => !isQueueingEnabled && readStorageFlag(STEER_TIP_SEEN_KEY) && !readStorageFlag(STEER_TIP_DISMISSED_KEY),
  );
  const menuRootRef = useRef<HTMLDivElement>(null);
  const menuTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const dragging = useRef<{ ownerId: string; ids: string[] } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (!ownerId && (state.conversationId !== previous.conversationId || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId)) {
      dragging.current = null;
      setDragActive(false);
      setMenuFor(null);
      setPreviewMessageId(null);
      setDeliveryStateById((prev) => (Object.keys(prev).length ? {} : prev));
    }
  }), [ownerId]);
  const queued = useMemo(
    () => [...queuedMessages]
      .sort((left, right) => (left.queuePosition ?? Number.MAX_SAFE_INTEGER) - (right.queuePosition ?? Number.MAX_SAFE_INTEGER)),
    [queuedMessages],
  );
  const queuedIdsKey = queued.map((message) => message.queueMessageId!).join("\0");
  const queuedIds = useMemo(
    () => (queuedIdsKey ? queuedIdsKey.split("\0") : []),
    [queuedIdsKey],
  );
  const pausedMessages = useMemo(() => queued.filter((message) => Boolean(message.queuePaused)), [queued]);
  const hasPausedQueue = pausedMessages.length > 0;
  useEffect(() => {
    if (previewMessageId && !queued.some(item => item.id === previewMessageId)) setPreviewMessageId(null);
  }, [queued, previewMessageId]);

  useEffect(() => {
    if (!menuFor) return;
    const menuRoot = menuRootRef.current;
    queueMicrotask(() => menuRoot?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus());
    const close = (event: MouseEvent) => {
      if (!menuRootRef.current?.contains(event.target as Node)) setMenuFor(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuFor(null);
        menuTriggerRefs.current.get(menuFor)?.focus();
      }
    };
    const navigateMenu = (event: KeyboardEvent) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
      const items = Array.from(menuRoot?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "Home" || event.key === "End") {
        items[event.key === "Home" ? 0 : items.length - 1].focus();
        return;
      }
      const next = event.key === "ArrowDown" ? (current + 1 + items.length) % items.length : (current - 1 + items.length) % items.length;
      items[next].focus();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", closeOnEscape);
    menuRoot?.addEventListener("keydown", navigateMenu);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", closeOnEscape);
      menuRoot?.removeEventListener("keydown", navigateMenu);
    };
  }, [menuFor]);

  if (!conversationId || queued.length === 0) return null;

  const markFirstSteerTriggered = () => {
    writeStorageFlag(STEER_TIP_SEEN_KEY, true);
    if (!readStorageFlag(STEER_TIP_DISMISSED_KEY)) {
      setSteerTipVisible(true);
    }
  };

  const dismissSteerTip = () => {
    writeStorageFlag(STEER_TIP_DISMISSED_KEY, true);
    setSteerTipVisible(false);
  };

  const submitQueueReorder = (ownerId: string, messageIds: string[]) => {
    void sendClientCommandAwaitResult({ type: "user_message.queue.reorder", conversation_id: ownerId,
      message_ids: messageIds }, "user_message.queue.reorder", { silent: true }).then(result => {
        if (!commandResultSucceeded(result)) pushToast(result.message, "error");
      }, error => pushToast(error instanceof Error ? error.message : String(error), "error"));
  };

  const moveQueuedMessage = (fromIndex: number, delta: -1 | 1) => {
    const toIndex = fromIndex + delta;
    if (fromIndex < 0 || toIndex < 0 || toIndex >= queued.length) return;
    const ids = queued.map(item => item.queueMessageId);
    if (ids.some(id => !id)) return;
    const next = ids.filter((id): id is string => Boolean(id));
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    submitQueueReorder(conversationId, next);
  };

  const sendQueueAction = (action: "cancel" | "send" | "retry", message: typeof queued[number]) => {
    if (!message.queueMessageId) return;
    if (action === "cancel") {
      setDeliveryStateById((prev) => {
        if (!(message.id in prev)) return prev;
        const next = { ...prev };
        delete next[message.id];
        return next;
      });
      void deleteQueuedMessage(conversationId, message);
      return;
    }
    const latestState = useAppStore.getState();
    const expectedTurnId = captureSteerTurnId(latestState, conversationId);
    if (expectedTurnId === null) {
      pushToast(tr("当前任务尚未提供回合标识，无法引导；请稍后重试。"), "warning");
      return;
    }
    const latestMsgs = ownerId ? latestState.sideChats[ownerId]?.messages ?? NO_MESSAGES : latestState.messages;
    const lastMsg = latestMsgs.at(-1);
    const compactingNow = Boolean(
      lastMsg
      && lastMsg.role === "system"
      && /compacting|正在压缩上下文|压缩上下文中/i.test(lastMsg.content || ""),
    );
    if (expectedTurnId !== undefined && compactingNow) {
      pushToast(
        isEn
          ? "Context compaction is in progress. Your steer message will be sent once compaction completes."
          : "正在压缩上下文，完成后将发送你的引导消息。",
        "info",
        3500,
      );
    }
    const target = {
      conversation_id: conversationId,
      message_id: message.queueMessageId,
      user_message_id: message.id,
    };
    const clearDelivery = () => setDeliveryStateById((prev) => {
      if (!(message.id in prev)) return prev;
      const next = { ...prev };
      delete next[message.id];
      return next;
    });
    clearDelivery();
    if (expectedTurnId === undefined) {
      if (!isConnected) {
        setDeliveryStateById((prev) => ({ ...prev, [message.id]: { kind: "unconfirmed" } }));
      }
      if (action === "retry") {
        void sendClientCommandAwaitResult({ type: "user_message.queue.start", ...target }, "user_message.queue.start", { silent: true })
          .then((result) => {
            if (!commandResultSucceeded(result)) {
              setDeliveryStateById((prev) => ({
                ...prev,
                [message.id]: { kind: "error", reason: result.message || formatMessage({ id: "composer.queuedMessage.retryUnconfirmed.failed", defaultMessage: "Couldn’t retry this message. Check the chat before trying again." }) },
              }));
            }
          })
          .catch((error: unknown) => {
            setDeliveryStateById((prev) => ({
              ...prev,
              [message.id]: {
                kind: /timeout|timed out|disconnect|socket/i.test(String(error)) ? "unconfirmed" : "error",
                reason: error instanceof Error ? error.message : String(error),
              },
            }));
          });
      } else {
        const dispatched = sendClientCommand({ type: "user_message.queue.start", ...target });
        if (dispatched === false) {
          setDeliveryStateById((prev) => ({ ...prev, [message.id]: { kind: "unconfirmed" } }));
        }
      }
    } else {
      markFirstSteerTriggered();
      const dispatched = sendClientCommand({ type: "user_message.queue.steer", ...target, expected_turn_id: expectedTurnId });
      if (dispatched === false) {
        setDeliveryStateById((prev) => ({ ...prev, [message.id]: { kind: "unconfirmed" } }));
      }
    }
  };

  const confirmRetryMessage = async (message: typeof queued[number]) => {
    const confirmed = await showConfirm({
      title: formatMessage({ id: "composer.queuedMessage.retryUnconfirmed.title", defaultMessage: "Retry this message?" }),
      message: formatMessage({ id: "composer.queuedMessage.retryUnconfirmed.description", defaultMessage: "The original message may already have arrived. Check the chat first, since sending again could run the same request twice." }),
      confirmLabel: formatMessage({ id: "composer.queuedMessage.retryUnconfirmed.send", defaultMessage: "Send again" }),
      cancelLabel: formatMessage({ id: "composer.queuedMessage.retryUnconfirmed.cancel", defaultMessage: "Cancel" }),
      initialFocus: "cancel",
    });
    if (!confirmed) return;
    sendQueueAction("retry", message);
  };

  const resumePausedQueue = async () => {
    const head = pausedMessages[0];
    if (!head?.queueMessageId || resumingQueue) return;
    setResumingQueue(true);
    try {
      const result = await sendClientCommandAwaitResult(
        {
          type: "user_message.queue.start",
          conversation_id: conversationId,
          message_id: head.queueMessageId,
          user_message_id: head.id,
        },
        "user_message.queue.start",
        { silent: true },
      );
      if (!commandResultSucceeded(result)) {
        const reason = result.message || (isEn ? "Could not resume queue" : "恢复队列失败");
        setDeliveryStateById((prev) => ({ ...prev, [head.id]: { kind: "error", reason } }));
        pushToast(reason, "error");
      } else {
        setDeliveryStateById((prev) => {
          if (!(head.id in prev)) return prev;
          const next = { ...prev };
          delete next[head.id];
          return next;
        });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const unconfirmed = /timeout|timed out|disconnect|socket|not connected/i.test(reason);
      setDeliveryStateById((prev) => ({
        ...prev,
        [head.id]: { kind: unconfirmed ? "unconfirmed" : "error", reason },
      }));
      pushToast(
        unconfirmed
          ? (isEn ? "Delivery unconfirmed — check connection before retrying." : "投递状态未确认，请检查连接后决定是否重试。")
          : reason,
        "warning",
      );
    } finally {
      setResumingQueue(false);
    }
  };
  const toggleQueueing = () => {
    const nextBehavior = isQueueingEnabled ? "steer" : "queue";
    if (isDesktop()) {
      void updateDesktopPreferences({ followUpBehavior: nextBehavior }, { rethrow: true }).then(() => {
        if (useAppStore.getState().followUpBehavior !== nextBehavior) {
          setFollowUpBehavior(nextBehavior);
        }
      }, () => {});
    } else {
      setFollowUpBehavior(nextBehavior);
    }
  };

  return (
    <div
      className="queued-message-list"
      aria-label={tr("排队中的消息")}
      style={{ width: minimal ? "calc(100% - 24px)" : wide ? "calc(var(--chat-code-composer-width) - 24px)" : "calc(var(--chat-composer-axis-width) - 24px)" }}
    >
      {hasPausedQueue && (
        <div className="queued-message-paused-banner" role="status" data-testid="queued-paused-banner">
          <span className="queued-message-paused-banner-copy">
            {formatMessage({ id: "composer.queuedMessage.interruptedQueue", defaultMessage: "Queue paused because you interrupted" })}
          </span>
          {pausedMessages[0]?.canSendNow !== false && (
            <button
              type="button"
              className="queued-message-resume-btn"
              disabled={resumingQueue}
              onClick={() => void resumePausedQueue()}
            >
              <Play size={12} aria-hidden="true" />
              <span>{formatMessage({ id: "composer.queuedMessage.resumeInterruptedQueue", defaultMessage: "Resume" })}</span>
            </button>
          )}
        </div>
      )}
      {steerTipVisible && !isQueueingEnabled && (
        <div className="queued-message-steer-tip" role="note" data-testid="follow-up-steer-tip">
          <span title={minimal ? undefined : formatMessage({ id: "composer.followUpSteerTip.content", defaultMessage: "Follow-ups now steer the running turn. Press {shortcut} to queue a message." }, { shortcut: queueShortcut })}>
            {minimal
              ? formatMessage({ id: "composer.followUpSteerTip.compactContent", defaultMessage: "Follow-ups steer. Press {shortcut} to queue." }, { shortcut: queueShortcut })
              : formatMessage({ id: "composer.followUpSteerTip.content", defaultMessage: "Follow-ups now steer the running turn. Press {shortcut} to queue a message." }, { shortcut: queueShortcut })}
          </span>
          <button
            type="button"
            className="queued-message-steer-tip-action"
            onClick={() => {
              dismissSteerTip();
              toggleQueueing();
            }}
          >
            {formatMessage({ id: "composer.followUpSteerTip.useQueue", defaultMessage: "Use Queue by default" })}
          </button>
          <button
            type="button"
            className="queued-message-icon"
            aria-label={formatMessage({ id: "composerTips.dismiss", defaultMessage: "Dismiss tip" })}
            onClick={dismissSteerTip}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}
      <DndContext sensors={sensors} accessibility={{
        container: typeof document !== "undefined" ? document.body : undefined,
        screenReaderInstructions: {
          draggable: formatMessage({ id: "composer.queuedMessage.reorderInstructions", defaultMessage: "Press Space to pick up the message, use the arrow keys to move it, then press Space to drop it or Escape to cancel" }),
        },
        announcements: {
          onDragStart: () => formatMessage({ id: "composer.queuedMessage.pickedUp", defaultMessage: "Message picked up" }),
          onDragOver: ({ over }) => {
            const index = over ? queuedIds.indexOf(String(over.id)) : -1;
            return index < 0 ? undefined : formatMessage(
              { id: "composer.queuedMessage.reorderPosition", defaultMessage: "Position {position, number} of {count, number}" },
              { position: index + 1, count: queuedIds.length },
            );
          },
          onDragEnd: ({ active, over }) => {
            const from = queuedIds.indexOf(String(active.id));
            const to = over ? queuedIds.indexOf(String(over.id)) : -1;
            return from >= 0 && to >= 0
              ? formatMessage({ id: "composer.queuedMessage.dropped", defaultMessage: "Message dropped" })
              : formatMessage({ id: "composer.queuedMessage.reorderCancelled", defaultMessage: "Reordering cancelled" });
          },
          onDragCancel: () => formatMessage({ id: "composer.queuedMessage.reorderCancelled", defaultMessage: "Reordering cancelled" }),
        },
      }} onDragStart={() => {
          dragging.current = { ownerId: conversationId, ids: queued.map(message => message.queueMessageId!) };
          setDragActive(true);
          setPreviewMessageId(null);
        }} onDragCancel={() => { dragging.current = null; setDragActive(false); }} onDragEnd={({ active, over }) => {
          const captured = dragging.current; dragging.current = null;
          setDragActive(false);
          if (!captured || !over || active.id === over.id) return;
          const ids = [...captured.ids];
          const from = ids.indexOf(String(active.id)); const to = ids.indexOf(String(over.id));
          if (from < 0 || to < 0) return;
          ids.splice(to, 0, ids.splice(from, 1)[0]);
          submitQueueReorder(captured.ownerId, ids);
        }}>
      <SortableContext items={queuedIds} strategy={verticalListSortingStrategy}>
      {queued.map((message, index) => {
        const attachmentNames = (message.attachmentRefs ?? []).map((attachment) => attachment.name).filter(Boolean);
        const commentCount = message.contextRefs?.filter(ref => ref.kind === "diff_comment").length ?? 0;
        const commentLabel = commentCount === 1 ? tr("1 条评论") : tr("{count} 条评论", { count: commentCount });
        const hasText = Boolean(message.content.trim());
        const label = hasText ? message.content : attachmentNames.join(", ") || (commentCount ? commentLabel : "");
        const displayNumber = message.queuePosition ?? index + 1;
        const deleteLabel = formatMessage({ id: "composer.queuedMessage.deleteAtPosition" }, { position: displayNumber });
        const reorderLabel = formatMessage(
          { id: "composer.queuedMessage.reorder", defaultMessage: "Reorder queued message {position, number}: {preview}" },
          { position: displayNumber, preview: reorderPreview(label) },
        );
        const pausedTitle = `${formatMessage({ id: "composer.queuedMessage.pausedTooltip", defaultMessage: "This queued message could not be sent" })} ${formatMessage({ id: "composer.queuedMessage.pausedTooltipRemedy", defaultMessage: "Retry, edit, or delete it to continue the queue" })}`;
        const sendNowLabel = formatMessage({ id: "composer.queuedMessage.sendNow", defaultMessage: "Steer" });
        const moreLabel = formatMessage({ id: "composer.queuedMessage.more", defaultMessage: "Queued message actions" });
        const delivery = deliveryStateById[message.id]
          ?? (message.deliveryStatus === "failed" || Boolean(message.failureMessage)
            ? { kind: "error" as const, reason: message.failureMessage || (isEn ? "Failed to send" : "发送失败") }
            : undefined);
        return (
          <SortableQueuedRow key={message.id} id={message.queueMessageId!}
            numberLabel={reorderLabel} dragLabel={tr("拖动以重新排序排队消息")}>
            {Boolean(message.attachmentRefs?.length) && <span className="queued-message-attachments" aria-label={tr("附件")}>
              {message.attachmentRefs!.map(attachment => {
                const imageUrl = attachment.kind === "image" ? artifactResourceUrl({ artifactId: attachment.artifactId,
                  originalUrl: attachment.dataUrl, source: "attachment", conversationId, sessionId: getWebSocket()?.sessionId, isConnected }) : "";
                const contents = imageUrl ? <img src={imageUrl} alt="" /> : chatFileIcon(attachment.name, { size: 16 });
                return attachment.artifactId || attachment.dataUrl
                  ? <button type="button" className="queued-message-attachment" key={attachment.id} title={tr("预览 {v0}", { v0: attachment.name })}
                    aria-label={tr("预览 {v0}", { v0: attachment.name })} onClick={() => {
                      const target = { name: attachment.name, mediaType: attachment.mediaType, kind: attachment.kind, conversationId };
                      if (attachment.artifactId) openAttachmentPreview({ ...target, artifactId: attachment.artifactId });
                      else openLocalFilePreview({ ...target, id: attachment.id, url: attachment.dataUrl });
                    }}>{contents}</button>
                  : <span className="queued-message-attachment" key={attachment.id} title={attachment.name}>{contents}</span>;
              })}
            </span>}
            {label ? <QueuedMessagePreview
              messageId={message.id}
              position={displayNumber}
              summary={label}
              text={hasText ? message.content : label}
              formatted={hasText}
              conversationId={conversationId}
              open={previewMessageId === message.id}
              dragging={dragActive}
              onOpenChange={setPreviewOpen}
            /> : <div className="queued-message-text" />}
            {message.queuePaused ? <span className="queued-message-paused" title={pausedTitle} aria-label={pausedTitle}>{tr("已暂停")}</span> : null}
            {delivery?.kind === "unconfirmed" ? (
              <span
                className="queued-message-unconfirmed"
                role="status"
                title={formatMessage({ id: "composer.queuedMessage.deliveryUnconfirmed", defaultMessage: "Delivery could not be confirmed. Check the conversation before deleting this saved message." })}
              >
                <AlertTriangle size={12} aria-hidden="true" />
                <span>{formatMessage({ id: "composer.queuedMessage.unconfirmedLabel", defaultMessage: "Delivery unconfirmed" })}</span>
              </span>
            ) : null}
            {delivery?.kind === "error" || delivery?.kind === "unconfirmed" ? (
              <button
                type="button"
                className="queued-message-retry"
                title={delivery.reason || formatMessage({ id: "composer.queuedMessage.retryTooltip", defaultMessage: "Try sending this queued message again" })}
                onClick={() => void confirmRetryMessage(message)}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>{formatMessage({ id: "composer.queuedMessage.retry", defaultMessage: "Retry" })}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="queued-message-steer"
              disabled={message.canSendNow === false}
              onClick={() => sendQueueAction("send", message)}
              title={isStreaming
                ? formatMessage({ id: "composer.queuedMessage.sendNowTooltip", defaultMessage: "Submit without interrupting the model" })
                : tr("发送这条消息并继续队列")}
            >
              <CornerDownLeft size={14} aria-hidden="true" />
              <span>{isStreaming ? sendNowLabel : tr("发送")}</span>
            </button>
            <button
              type="button"
              className="queued-message-icon"
              onClick={() => sendQueueAction("cancel", message)}
              title={deleteLabel}
              aria-label={deleteLabel}
            >
              <Trash2 size={14} />
            </button>
            <div className="queued-message-more" ref={menuFor === message.id ? menuRootRef : undefined}>
              <button
                type="button"
                className="queued-message-icon"
                ref={(node) => { if (node) menuTriggerRefs.current.set(message.id, node); else menuTriggerRefs.current.delete(message.id); }}
                onClick={() => setMenuFor((current) => current === message.id ? null : message.id)}
                title={moreLabel}
                aria-label={moreLabel}
                aria-expanded={menuFor === message.id}
              >
                <MoreHorizontal size={15} />
              </button>
              {menuFor === message.id ? (
                <div className="queued-message-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => {
                    setMenuFor(null); void beginQueuedMessageEdit(conversationId, message);
                  }}><Pencil size={14} aria-hidden="true" />{formatMessage({ id: "composer.queuedMessage.edit", defaultMessage: "Edit message" })}</button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={index <= 0}
                    onClick={() => { setMenuFor(null); moveQueuedMessage(index, -1); }}
                  ><ArrowUp size={14} aria-hidden="true" />{formatMessage({ id: "chat-window.composer.queue.moveUp", defaultMessage: "Move up" })}</button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={index >= queued.length - 1}
                    onClick={() => { setMenuFor(null); moveQueuedMessage(index, 1); }}
                  ><ArrowDown size={14} aria-hidden="true" />{formatMessage({ id: "chat-window.composer.queue.moveDown", defaultMessage: "Move down" })}</button>
                  {!ownerId && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuFor(null);
                        void (async () => {
                          const prompt = (message.content || "").trim();
                          const state = useAppStore.getState();
                          const transferredContextRefs: MessageContextRef[] = (message.contextRefs ?? []).map((ref) => (
                            ref.kind === "diff_comment"
                              ? { ...ref, comment: cloneDiffComment(ref.comment) }
                              : ref.kind === "file" && ref.range
                                ? { ...ref, range: { ...ref.range } }
                                : { ...ref }
                          ));
                          const transferredQuote = message.quotedMessage ? { ...message.quotedMessage } : undefined;
                          const deleted = await deleteQueuedMessage(conversationId, message, { preserveAttachments: true });
                          if (!deleted) return;
                          const transportPayloads = userMessageAttachmentsForTransport(message);
                          const transferredAttachments: ComposerAttachment[] = (message.attachmentRefs ?? []).map((ref, idx) => ({
                            id: `side-transfer-${message.id}-${idx}`,
                            name: ref.name,
                            type: ref.mediaType,
                            size: ref.sizeBytes ?? 0,
                            status: "ready",
                            conversationId,
                            workspaceRoot: state.workingDirectory,
                            artifactId: ref.artifactId,
                            docId: ref.docId,
                            dataUrl: ref.dataUrl,
                            attachment: transportPayloads[idx],
                            inputSource: ref.inputSource,
                            sourceCharCount: ref.sourceCharCount,
                          }));
                          openNewSideChat({
                            conversationId,
                            workspaceRoot: state.workingDirectory,
                            permissionMode: state.permissionMode,
                            ...(prompt ? { initialPrompt: prompt } : {}),
                            ...(transferredAttachments.length > 0 ? { initialAttachments: transferredAttachments } : {}),
                            ...(transferredContextRefs.length > 0 ? { initialContextRefs: transferredContextRefs } : {}),
                            ...(transferredQuote ? { initialQuotedMessage: transferredQuote } : {}),
                            autoSubmit: Boolean(prompt || transferredAttachments.length > 0 || transferredContextRefs.length > 0 || transferredQuote),
                          });
                        })();
                      }}
                    >
                      <MessageCirclePlus size={14} aria-hidden="true" />
                      {formatMessage({ id: "composer.queuedMessage.openInSideChat", defaultMessage: "Open in side chat" })}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void navigator.clipboard?.writeText(message.content || label || "Attachment");
                      setMenuFor(null);
                    }}
                  >
                    <Copy size={14} aria-hidden="true" />
                    {tr("复制内容")}</button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuFor(null);
                      toggleQueueing();
                    }}
                  >
                    <ListEnd size={14} aria-hidden="true" />
                    {isQueueingEnabled
                      ? formatMessage({ id: "composer.queuedMessage.turnOff", defaultMessage: "Turn off queueing" })
                      : formatMessage({ id: "composer.queuedMessage.turnOn", defaultMessage: "Turn on queueing" })}
                  </button>
                </div>
              ) : null}
            </div>
          </SortableQueuedRow>
        );
      })}
      </SortableContext>
      </DndContext>
    </div>
  );
};

function SortableQueuedRow({ id, numberLabel, dragLabel, children }: {
  id: string; numberLabel: string; dragLabel: string; children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } = useSortable({ id });
  return <div className="queued-message-row" ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition }}>
    <span className="queued-message-number" ref={setActivatorNodeRef} {...attributes} {...listeners}
      aria-label={numberLabel} title={dragLabel} style={{ cursor: "grab", touchAction: "none" }}><ListEnd size={15} aria-hidden="true" /></span>
    {children}
  </div>;
}
