import { useI18n } from "../i18n";
import { AlertTriangle, CornerDownLeft, Copy, ListEnd, MessageCirclePlus, MoreHorizontal, Pencil, Play, RotateCcw, Trash2, X } from "../lib/icons";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import truncate from "lodash-es/truncate.js";
import { DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { useShallow } from "zustand/react/shallow";
import type { ChatMessage } from "../stores/types";
import { captureSteerTurnId } from "../lib/steer-command";
import { pushToast } from "../overlays/ToastContainer";
import { beginQueuedMessageEdit, deleteQueuedMessage } from "./queued-message-edit";
import { userMessageAttachmentsForTransport } from "../chat/userMessageInput";
import type { ComposerAttachment, MessageContextRef } from "../stores/types";
import { cloneDiffComment } from "../lib/diff-comments";
import { artifactResourceUrl } from "../lib/artifact-resource";
import { chatFileIcon } from "../lib/chat-file-icons";
import { getWebSocket } from "../hooks/useWebSocket";
import { openAttachmentPreview, openLocalFilePreview } from "../chat/openAttachmentPreview";
import { openNewSideChat } from "../chat/openSideChat";
import { isDesktop } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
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

export const QueuedMessageList = ({ wide = false, minimal = false, ownerId }: { wide?: boolean; minimal?: boolean; ownerId?: string }) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const queuedMessages = useAppStore(useShallow((state) => (ownerId ? state.sideChats[ownerId]?.messages ?? NO_MESSAGES : state.messages)
    .filter((message) => message.role === "user" && message.queueState === "queued")));
  const conversationId = useAppStore((state) => ownerId ?? state.conversationId);
  const isStreaming = useAppStore((state) => ownerId ? state.sideChats[ownerId]?.isStreaming : state.isStreaming);
  const isConnected = useAppStore((state) => state.isConnected);
  const localFollowUpBehavior = useAppStore((state) => state.followUpBehavior);
  const setFollowUpBehavior = useAppStore((state) => state.setFollowUpBehavior);
  const { preferences: desktopPreferences, update: updateDesktopPreferences } = useDesktopPreferences();
  const followUpBehavior = desktopPreferences?.followUpBehavior ?? localFollowUpBehavior;
  const isQueueingEnabled = followUpBehavior === "queue";
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [previewMessageId, setPreviewMessageId] = useState<string | null>(null);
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
  const previewMessage = previewMessageId ? queued.find((item) => item.id === previewMessageId) ?? null : null;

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
      const items = Array.from(menuRoot?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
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
                [message.id]: { kind: "error", reason: result.message || (isEn ? "Failed to send" : "发送失败") },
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
            {isEn ? "Queue paused because you interrupted" : "因你中断当前轮次，队列已暂停"}
          </span>
          <button
            type="button"
            className="queued-message-resume-btn"
            disabled={resumingQueue}
            onClick={() => void resumePausedQueue()}
          >
            <Play size={12} aria-hidden="true" />
            <span>{isEn ? "Resume" : "恢复队列"}</span>
          </button>
        </div>
      )}
      {steerTipVisible && !isQueueingEnabled && (
        <div className="queued-message-steer-tip" role="note" data-testid="follow-up-steer-tip">
          <span>{isEn ? "Follow-ups steer the active turn by default." : "追问默认直接引导当前轮次。"}</span>
          <button
            type="button"
            className="queued-message-steer-tip-action"
            onClick={() => {
              dismissSteerTip();
              toggleQueueing();
            }}
          >
            {isEn ? "Use Queue by default" : "默认使用排队"}
          </button>
          <button
            type="button"
            className="queued-message-icon"
            aria-label={isEn ? "Dismiss steer tip" : "关闭引导提示"}
            onClick={dismissSteerTip}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}
      <DndContext sensors={sensors} onDragStart={() => { dragging.current = { ownerId: conversationId, ids: queued.map(message => message.queueMessageId!) }; }}
        onDragCancel={() => { dragging.current = null; }} onDragEnd={({ active, over }) => {
          const captured = dragging.current; dragging.current = null;
          if (!captured || !over || active.id === over.id) return;
          const ids = [...captured.ids];
          const from = ids.indexOf(String(active.id)); const to = ids.indexOf(String(over.id));
          if (from < 0 || to < 0) return;
          ids.splice(to, 0, ids.splice(from, 1)[0]);
          void sendClientCommandAwaitResult({ type: "user_message.queue.reorder", conversation_id: captured.ownerId,
            message_ids: ids }, "user_message.queue.reorder", { silent: true }).then(result => {
              if (!commandResultSucceeded(result)) pushToast(result.message, "error");
            }, error => pushToast(error instanceof Error ? error.message : String(error), "error"));
        }}>
      <SortableContext items={queuedIds} strategy={verticalListSortingStrategy}>
      {queued.map((message, index) => {
        const attachmentNames = (message.attachmentRefs ?? []).map((attachment) => attachment.name).filter(Boolean);
        const commentCount = message.contextRefs?.filter(ref => ref.kind === "diff_comment").length ?? 0;
        const commentLabel = commentCount === 1 ? tr("1 条评论") : tr("{count} 条评论", { count: commentCount });
        const label = message.content.trim() || attachmentNames.join(", ") || (commentCount ? commentLabel : "Attachment");
        const displayNumber = message.queuePosition ?? index + 1;
        const previewLabel = formatMessage({ id: "composer.queuedMessage.preview.trigger.label" }, {
          position: displayNumber,
          preview: truncate(label.replace(/\s+/g, " ").trim(), { length: 80, omission: "…" }),
        });
        const deleteLabel = formatMessage({ id: "composer.queuedMessage.deleteAtPosition" }, { position: displayNumber });
        const delivery = deliveryStateById[message.id]
          ?? (message.deliveryStatus === "failed" || Boolean(message.failureMessage)
            ? { kind: "error" as const, reason: message.failureMessage || (isEn ? "Failed to send" : "发送失败") }
            : undefined);
        return (
          <SortableQueuedRow key={message.id} id={message.queueMessageId!}
            numberLabel={tr("队列第 {count} 项", { count: displayNumber })} dragLabel={tr("拖动以重新排序排队消息")}>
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
            <button
              type="button"
              className="queued-message-text queued-message-text-trigger"
              title={label}
              aria-label={previewLabel}
              onClick={() => setPreviewMessageId(message.id)}
            >
              {label}
            </button>
            {message.queuePaused ? <span className="queued-message-paused">{tr("已暂停")}</span> : null}
            {delivery?.kind === "unconfirmed" ? (
              <span className="queued-message-unconfirmed" role="status" title={delivery.reason || undefined}>
                <AlertTriangle size={12} aria-hidden="true" />
                <span>{isEn ? "Delivery unconfirmed" : "投递未确认"}</span>
              </span>
            ) : null}
            {delivery?.kind === "error" ? (
              <button
                type="button"
                className="queued-message-retry"
                title={delivery.reason || (isEn ? "Retry sending message" : "重试发送")}
                onClick={() => sendQueueAction("retry", message)}
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>{isEn ? "Retry" : "重试"}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="queued-message-steer"
              onClick={() => sendQueueAction("send", message)}
              title={isStreaming ? tr("下一步用这条消息引导当前任务") : tr("发送这条消息并继续队列")}
            >
              <CornerDownLeft size={14} aria-hidden="true" />
              <span>{isStreaming ? tr("引导") : tr("发送")}</span>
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
                title={tr("更多排队消息操作")}
                aria-label={tr("排队消息 {count} 的更多操作", { count: displayNumber })}
                aria-expanded={menuFor === message.id}
              >
                <MoreHorizontal size={15} />
              </button>
              {menuFor === message.id ? (
                <div className="queued-message-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => {
                    setMenuFor(null); void beginQueuedMessageEdit(conversationId, message);
                  }}><Pencil size={14} aria-hidden="true" />{tr("编辑")}</button>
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
                      {isEn ? "Open in side chat" : "在侧边聊天中打开"}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void navigator.clipboard?.writeText(message.content || label);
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
                    {isQueueingEnabled ? tr("关闭排队") : tr("开启排队")}
                  </button>
                </div>
              ) : null}
            </div>
          </SortableQueuedRow>
        );
      })}
      </SortableContext>
      </DndContext>
      {previewMessage && (
        <QueuedMessagePreviewModal
          message={previewMessage}
          conversationId={conversationId}
          isStreaming={Boolean(isStreaming)}
          isConnected={isConnected}
          isEn={isEn}
          onClose={() => setPreviewMessageId(null)}
          onEdit={() => {
            const target = previewMessage;
            setPreviewMessageId(null);
            void beginQueuedMessageEdit(conversationId, target);
          }}
          onSendNow={() => {
            const target = previewMessage;
            setPreviewMessageId(null);
            sendQueueAction("send", target);
          }}
        />
      )}
    </div>
  );
};

function QueuedMessagePreviewModal({
  message,
  conversationId,
  isStreaming,
  isConnected,
  isEn,
  onClose,
  onEdit,
  onSendNow,
}: {
  message: ChatMessage;
  conversationId: string;
  isStreaming: boolean;
  isConnected: boolean;
  isEn: boolean;
  onClose: () => void;
  onEdit: () => void;
  onSendNow: () => void;
}) {
  const { t: tr, formatMessage } = useI18n();
  const previewLabel = formatMessage({ id: "composer.queuedMessage.preview.dialog.label" });
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, dialogRef);
  return createPortal(
    <div className="mc-dialog-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="mc-dialog-panel queued-message-preview-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={previewLabel}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="queued-message-preview-header">
          <h3>{previewLabel}</h3>
          <button type="button" className="mc-icon-button mc-icon-button-compact" aria-label={tr("关闭")} onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="queued-message-preview-body">
          <pre className="queued-message-preview-content">{message.content || (isEn ? "(No text)" : "（无正文）")}</pre>
          {Boolean(message.attachmentRefs?.length) && (
            <div className="queued-message-preview-attachments">
              {message.attachmentRefs!.map((attachment) => {
                const imageUrl = attachment.kind === "image"
                  ? artifactResourceUrl({
                      artifactId: attachment.artifactId,
                      originalUrl: attachment.dataUrl,
                      source: "attachment",
                      conversationId,
                      sessionId: getWebSocket()?.sessionId,
                      isConnected,
                    })
                  : "";
                return (
                  <div key={attachment.id} className="queued-message-preview-attachment-chip">
                    {imageUrl ? <img src={imageUrl} alt={attachment.name} /> : chatFileIcon(attachment.name, { size: 16 })}
                    <span>{attachment.name}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <footer className="queued-message-preview-footer">
          <button type="button" className="btn btn-sm" onClick={onEdit}>
            <Pencil size={13} aria-hidden="true" />
            <span>{tr("编辑")}</span>
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={onSendNow}>
            <CornerDownLeft size={13} aria-hidden="true" />
            <span>{isStreaming ? tr("引导") : tr("发送")}</span>
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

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
