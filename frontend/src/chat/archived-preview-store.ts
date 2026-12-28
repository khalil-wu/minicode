import { create } from "zustand";
import { ApiError, apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import type { ConversationRecordPayload } from "../protocol/conversation-types";
import { hasValidHistoricalTurnDiffMetadata } from "../protocol/server-event-validation";
import { getWebSocket } from "../hooks/useWebSocket";
import { getAppLocale } from "../i18n";
import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";
import { hydrateMessages } from "./transcript-hydration";

interface ArchivedPreviewState {
  conversation: ConversationMeta | null;
  loading: boolean;
  error: string;
}

interface PreviewOwner {
  sessionId: string;
  inventoryId: string | null;
  controller?: AbortController;
}

let activePreview: PreviewOwner | null = null;

export const useArchivedPreviewStore = create<ArchivedPreviewState>(() => ({
  conversation: null,
  loading: false,
  error: "",
}));

export function closeArchivedConversationPreview(): void {
  activePreview?.controller?.abort();
  activePreview = null;
  const current = useArchivedPreviewStore.getState();
  if (!current.conversation && !current.loading && !current.error) return;
  useArchivedPreviewStore.setState({ conversation: null, loading: false, error: "" });
}

// Session restoration can open a deep link before the first inventory arrives.
// Once known, a different inventory or a cursor reset invalidates the preview.
function keepPreviewForOwner(): boolean {
  if (!activePreview) return true;
  const inventoryId = useAppStore.getState().conversationInventoryInstanceId;
  if (activePreview.sessionId !== (getWebSocket()?.sessionId ?? "")
    || (activePreview.inventoryId !== null && activePreview.inventoryId !== inventoryId)) {
    closeArchivedConversationPreview();
    return false;
  }
  activePreview.inventoryId = inventoryId;
  return true;
}

export async function openArchivedConversationPreview(conversation: ConversationMeta): Promise<void> {
  const id = conversation.id.trim();
  if (!id) return;

  const store = useAppStore.getState();
  if (store.settingsOpen || store.modelsOpen) {
    useAppStore.setState({ settingsOpen: false, modelsOpen: false });
  }
  if (store.appMode === "code") {
    store.setAppMode("cowork");
  }

  ensureArchivedPreviewStoreSync();
  activePreview?.controller?.abort();
  const sessionId = getWebSocket()?.sessionId ?? "";
  const owner: PreviewOwner = { sessionId, inventoryId: store.conversationInventoryInstanceId };
  activePreview = owner;

  const existingCached = store.conversationMessages[id];
  useArchivedPreviewStore.setState({
    conversation,
    loading: true,
    error: "",
  });

  // The renderer still has a session id while the transport reconnects.
  if (!sessionId || (!store.isConnected && existingCached)) {
    if (existingCached) {
      useArchivedPreviewStore.setState({ conversation, loading: false, error: "" });
      return;
    }
    useArchivedPreviewStore.setState({
      conversation,
      loading: false,
      error: getAppLocale() === "en-US"
        ? "Not connected to a backend session. Could not load archived chats."
        : "当前未连接到后端会话，无法加载已归档的聊天。",
    });
    return;
  }

  const controller = new AbortController();
  owner.controller = controller;
  const url = new URL(`${apiBase()}/api/conversations/${encodeURIComponent(id)}/messages`);
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("limit", "80");

  try {
    const response = await fetchWithTimeout(url, { headers: authHeaders(), signal: controller.signal });
    if (!response.ok) {
      throw new ApiError(response.status, errorMessageFromResponseText(await response.text(), response.statusText));
    }
    const payload = await response.json() as Partial<Pick<ConversationRecordPayload, "transcript" | "transcript_page">>;
    if (activePreview !== owner || !keepPreviewForOwner()) return;
    const transcript = Array.isArray(payload.transcript) ? payload.transcript : [];
    if (!transcript.every((message) => hasValidHistoricalTurnDiffMetadata(message, id))) {
      throw new Error("历史消息的文件差异摘要无效");
    }
    const hydrated = hydrateMessages(transcript);
    const confirmedUserMessageIds = hydrated.filter((message) => message.role === "user").map((message) => message.id);
    useAppStore.getState().hydrateConversationMessages(id, hydrated, {
      activate: false,
      isStreaming: false,
      confirmedUserMessageIds,
      historyPage: payload.transcript_page
        ? {
            beforeMessageId: payload.transcript_page.before_message_id,
            hasMore: payload.transcript_page.has_more,
            loading: false,
          }
        : undefined,
    });
    if (activePreview === owner) {
      useArchivedPreviewStore.setState({ conversation, loading: false, error: "" });
    }
  } catch (reason) {
    if (activePreview !== owner || !keepPreviewForOwner()) return;
    useArchivedPreviewStore.setState({
      conversation,
      loading: false,
      error: reason instanceof Error ? reason.message : String(reason),
    });
  } finally {
    owner.controller = undefined;
  }
}

export async function retryArchivedConversationPreview(): Promise<void> {
  const current = useArchivedPreviewStore.getState().conversation;
  if (!current || !keepPreviewForOwner()) return;
  await openArchivedConversationPreview(current);
}

let storeSyncSubscribed = false;

function ensureArchivedPreviewStoreSync(): void {
  if (storeSyncSubscribed) return;
  storeSyncSubscribed = true;
  // Keep archived read-only preview synchronized with main navigation and archive mutations.
  useAppStore.subscribe((state, previous) => {
    const preview = useArchivedPreviewStore.getState().conversation;
    if (!preview || !keepPreviewForOwner()) return;
    if (
      (state.pendingConversationSwitchId && state.pendingConversationSwitchId !== previous.pendingConversationSwitchId)
      || (state.activeConversationDraftId && state.activeConversationDraftId !== previous.activeConversationDraftId)
      || (state.conversationId !== previous.conversationId && state.conversationId !== preview.id)
    ) {
      closeArchivedConversationPreview();
      return;
    }
    const latestMeta = state.conversations.find((item) => item.id === preview.id);
    if (latestMeta && !latestMeta.archived) {
      closeArchivedConversationPreview();
    }
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("minicode:close-archived-preview", () => {
    closeArchivedConversationPreview();
  });
}
