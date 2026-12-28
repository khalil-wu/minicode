import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";
import { getWebSocket } from "../hooks/useWebSocket";
import { revealConversationMessage } from "../chat/reveal-conversation-message";
import { pushToast } from "../overlays/ToastContainer";
import { desktop, runtime } from "./runtime";
import { hasNativeLocalThreadReadState, nativeLocalThreadUnread } from "./native-thread-read-state";

export interface CatalogHostInfo {
  hostId: string;
  hostKind: string;
  displayName: string;
}

export interface CrossHostCatalogThread {
  hostId: string;
  hostKind: string;
  hostName: string;
  conversation: ConversationMeta;
  preview?: string;
}

interface CrossHostCatalogState {
  hosts: Map<string, CatalogHostInfo>;
  threads: Map<string, CrossHostCatalogThread>;
}

const crossHostCatalog: CrossHostCatalogState = {
  hosts: new Map(),
  threads: new Map(),
};

export function currentCatalogHost(): CatalogHostInfo {
  const remote = runtime()?.remoteHost;
  if (remote?.id) {
    return {
      hostId: remote.id,
      hostKind: remote.kind || "ssh",
      displayName: remote.displayName || remote.id,
    };
  }
  return { hostId: "local", hostKind: "local", displayName: "Local" };
}

function recordCrossHostCatalogRows(
  rows: ReadonlyArray<Record<string, unknown>>,
  hosts?: ReadonlyArray<{ hostId: string; hostKind?: string; displayName?: string }>,
): void {
  if (Array.isArray(hosts)) {
    for (const host of hosts) {
      const hostId = String(host?.hostId || "").trim();
      if (!hostId) continue;
      crossHostCatalog.hosts.set(hostId, {
        hostId,
        hostKind: String(host.hostKind || (hostId === "local" ? "local" : "ssh")).trim() || "local",
        displayName: String(host.displayName || (hostId === "local" ? "Local" : hostId)).trim() || hostId,
      });
    }
  }
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const mapped = mapCatalogRowToConversationMeta(row);
    if (!mapped) continue;
    const rowHostId = String(row.hostId ?? row.host_id ?? "local").trim() || "local";
    const knownHost = crossHostCatalog.hosts.get(rowHostId);
    const hostKind = String(row.hostKind ?? row.host_kind ?? knownHost?.hostKind ?? (rowHostId === "local" ? "local" : "ssh")).trim() || "local";
    const hostName = String(row.hostName ?? row.host_name ?? knownHost?.displayName ?? (rowHostId === "local" ? "Local" : rowHostId)).trim() || rowHostId;
    if (!knownHost) {
      crossHostCatalog.hosts.set(rowHostId, { hostId: rowHostId, hostKind, displayName: hostName });
    }
    const preview = String(row.preview ?? row.snippet ?? mapped.summary ?? "").trim() || undefined;
    crossHostCatalog.threads.set(`${rowHostId}:${mapped.id}`, {
      hostId: rowHostId,
      hostKind,
      hostName,
      conversation: mapped,
      preview,
    });
  }
}

export function listCrossHostCatalogThreads(): CrossHostCatalogThread[] {
  return [...crossHostCatalog.threads.values()];
}

export function resolveCatalogHostDisplayName(hostId: string | null | undefined): string {
  const clean = String(hostId || "").trim();
  if (!clean || clean === "local") return "Local";
  return crossHostCatalog.hosts.get(clean)?.displayName || clean;
}

export function resetCrossHostCatalogForTests(): void {
  crossHostCatalog.hosts.clear();
  crossHostCatalog.threads.clear();
}

export interface HostConversationNavigationTarget {
  conversationId: string;
  hostId?: string;
  hostName?: string;
  messageId?: string;
  expectedSessionId?: string;
}

export interface HostConversationNavigationResult {
  ok: boolean;
  crossHost: boolean;
  hostId: string;
  error?: string;
}

/**
 * Navigate to a conversation search hit while preserving its owning host identity.
 * Same-host hits switch/reveal inside the current window; cross-host hits route
 * through desktop host/deep-link bridges without sending a foreign ID to the current host.
 */
export async function navigateToHostConversation(
  target: HostConversationNavigationTarget,
): Promise<HostConversationNavigationResult> {
  const conversationId = String(target.conversationId || "").trim();
  const currentHost = currentCatalogHost();
  const targetHostId = String(target.hostId || "").trim() || currentHost.hostId;
  if (!conversationId) {
    return { ok: false, crossHost: targetHostId !== currentHost.hostId, hostId: targetHostId };
  }

  if (targetHostId === currentHost.hostId) {
    if (target.messageId) {
      if (!target.expectedSessionId || getWebSocket()?.sessionId === target.expectedSessionId) {
        revealConversationMessage(conversationId, target.messageId);
      } else {
        return { ok: false, crossHost: false, hostId: targetHostId };
      }
    } else {
      useAppStore.getState().requestConversationSwitch(conversationId);
    }
    return { ok: true, crossHost: false, hostId: targetHostId };
  }

  const hostLabel = String(target.hostName || "").trim() || resolveCatalogHostDisplayName(targetHostId);
  const deepLinkUrl = `minicode://threads/${encodeURIComponent(conversationId)}?hostId=${encodeURIComponent(targetHostId)}`;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("desktop:open-host-conversation", {
      detail: {
        hostId: targetHostId,
        hostName: hostLabel,
        conversationId,
        ...(target.messageId ? { messageId: target.messageId } : {}),
        deepLinkUrl,
      },
    }));
  }

  const native = desktop() as (ReturnType<typeof desktop> & {
    openDeepLink?: (url: string) => Promise<boolean>;
  }) | null;

  try {
    if (targetHostId !== "local" && typeof native?.connections?.open === "function") {
      await native.connections.open(targetHostId);
      return { ok: true, crossHost: true, hostId: targetHostId };
    }
    if (targetHostId === "local" && typeof native?.windowControls?.returnToMain === "function") {
      const returned = await native.windowControls.returnToMain({ conversationId });
      if (returned) return { ok: true, crossHost: true, hostId: targetHostId };
    }
    if (typeof native?.openDeepLink === "function") {
      const opened = await native.openDeepLink(deepLinkUrl);
      if (opened !== false) return { ok: true, crossHost: true, hostId: targetHostId };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushToast(message, "error");
    return { ok: false, crossHost: true, hostId: targetHostId, error: message };
  }

  const unavailable = `无法切换到目标主机（${hostLabel}）打开会话，请在桌面端连接该主机后重试。`;
  pushToast(unavailable, "warning");
  return { ok: false, crossHost: true, hostId: targetHostId, error: unavailable };
}

function toIsoTimestamp(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return new Date(asNumber).toISOString();
    }
    return raw.trim();
  }
  return new Date(0).toISOString();
}

export function mapCatalogRowToConversationMeta(raw: Record<string, unknown>): ConversationMeta | null {
  const id = String(raw.threadId ?? raw.id ?? raw.conversationId ?? "").trim();
  if (!id) return null;
  const metadata = raw.metadata && typeof raw.metadata === "object"
    ? (raw.metadata as Record<string, unknown>)
    : {};
  if (raw.ephemeral === true || metadata.ephemeral === true) return null;
  const workspaceRoot = String(raw.workspaceRoot ?? raw.workspace_root ?? metadata.workspaceRoot ?? "").trim() || undefined;
  const projectId = String(raw.projectId ?? raw.project_id ?? metadata.projectId ?? "").trim() || null;
  const gitBranch = String(raw.branch ?? raw.gitBranch ?? metadata.gitBranch ?? "").trim() || undefined;
  const worktreePath = String(metadata.worktreePath ?? "").trim() || undefined;
  const summary = String(raw.preview ?? metadata.summary ?? "").trim() || undefined;
  const conversationType = metadata.conversationType === "side_chat" ? "side_chat" : undefined;
  const attachedToThreadId = String(metadata.attachedToThreadId ?? "").trim() || undefined;
  const updatedAt = toIsoTimestamp(raw.updatedAt ?? raw.updated_at);
  const createdAtRaw = raw.createdAt ?? raw.created_at;
  const createdAt = createdAtRaw !== undefined && createdAtRaw !== null ? toIsoTimestamp(createdAtRaw) : undefined;
  return {
    id,
    title: String(raw.title ?? "").trim() || "新聊天",
    updatedAt,
    ...(createdAt ? { createdAt } : {}),
    ...(summary ? { summary } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(projectId ? { projectId } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(conversationType ? { conversationType } : {}),
    ...(attachedToThreadId ? { attachedToThreadId } : {}),
    archived: Boolean(raw.archived),
    pinned: Boolean(raw.pinned),
    hasUnreadTurn: hasNativeLocalThreadReadState() && String(raw.hostId ?? raw.host_id ?? "local") === "local"
      ? nativeLocalThreadUnread(id) ?? false : Boolean(raw.unread),
  };
}

export function mapConversationMetaToCatalogEntry(
  conversation: ConversationMeta,
  pinnedIds: Set<string>,
): Record<string, unknown> {
  return {
    threadId: conversation.id,
    title: conversation.title || "",
    preview: conversation.summary || conversation.compactionSummary || "",
    workspaceRoot: conversation.workspaceRoot || conversation.worktreePath || "",
    projectId: conversation.projectId || "",
    branch: conversation.gitBranch || "",
    updatedAt: conversation.updatedAt,
    createdAt: conversation.createdAt || conversation.updatedAt,
    archived: Boolean(conversation.archived),
    pinned: Boolean(conversation.pinned || pinnedIds.has(conversation.id)),
    unread: Boolean(conversation.hasUnreadTurn),
    metadata: {
      ...(conversation.worktreePath ? { worktreePath: conversation.worktreePath } : {}),
      ...(conversation.conversationType ? { conversationType: conversation.conversationType } : {}),
      ...(conversation.attachedToThreadId ? { attachedToThreadId: conversation.attachedToThreadId } : {}),
      ...(conversation.gitIsolated ? { gitIsolated: true } : {}),
    },
  };
}

function applyBootstrapRows(rows: Array<Record<string, unknown>>, hostId: string): number {
  const current = useAppStore.getState();
  if (current.conversations.length > 0 || current.conversationInventoryRevision > 0) {
    return 0;
  }
  const hydrated: ConversationMeta[] = [];
  const seen = new Set<string>();
  const pinnedIds: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rowHostId = String(row.hostId ?? row.host_id ?? "local").trim() || "local";
    if (rowHostId !== hostId) continue;
    const mapped = mapCatalogRowToConversationMeta(row);
    if (!mapped || seen.has(mapped.id)) continue;
    seen.add(mapped.id);
    hydrated.push(mapped);
    if (mapped.pinned) pinnedIds.push(mapped.id);
  }
  if (hydrated.length === 0) return 0;
  useAppStore.setState((state) => {
    if (state.conversations.length > 0 || state.conversationInventoryRevision > 0) return state;
    return {
      conversations: hydrated,
      ...(state.pinnedConversationIds.length === 0 && pinnedIds.length > 0
        ? { pinnedConversationIds: pinnedIds }
        : {}),
    };
  });
  return hydrated.length;
}

/**
 * Cold-start hydration from Electron's worker-backed SQLite thread catalog.
 * Reads synchronous `sidebar.getInitialBootstrap()` first and falls back to
 * `threadCatalog.list()` asynchronously, strictly yielding once live WebSocket
 * inventory (`conversationInventoryRevision > 0`) arrives.
 */
export function hydrateConversationsFromThreadCatalog(): number {
  const native = desktop();
  if (!native) return 0;
  const { hostId } = currentCatalogHost();
  try {
    const bootstrap = native.sidebar?.getInitialBootstrap?.();
    if (bootstrap && Array.isArray(bootstrap.threads) && bootstrap.threads.length > 0) {
      recordCrossHostCatalogRows(bootstrap.threads, bootstrap.hosts);
      const applied = applyBootstrapRows(bootstrap.threads, hostId);
      if (applied > 0) return applied;
    }
  } catch (error) {
    console.warn("[thread-catalog] initial bootstrap failed", error);
  }
  const current = useAppStore.getState();
  if (native.threadCatalog?.list) {
    const shouldHydrateCurrentHost = current.conversations.length === 0 && current.conversationInventoryRevision === 0;
    void native.threadCatalog
      .list({ includeArchived: true, limit: 200 })
      .then((rows) => {
        if (Array.isArray(rows) && rows.length > 0) {
          recordCrossHostCatalogRows(rows);
          if (shouldHydrateCurrentHost) {
            applyBootstrapRows(rows, hostId);
          }
        }
      })
      .catch((error) => console.warn("[thread-catalog] async list fallback failed", error));
  }
  return 0;
}

function isInventoryPaginated(state: ReturnType<typeof useAppStore.getState>): boolean {
  const dir = state.conversationDirectory;
  if (!dir) return false;
  if (typeof dir.nextCursor === "string" && dir.nextCursor.trim().length > 0) return true;
  if (dir.projectCursors && typeof dir.projectCursors === "object") {
    for (const cursor of Object.values(dir.projectCursors)) {
      if (typeof cursor === "string" && cursor.trim().length > 0) return true;
    }
  }
  return false;
}

export function startThreadCatalogSync(options?: { debounceMs?: number }): () => void {
  const native = desktop();
  if (!native) return () => {};
  const debounceMs = options?.debounceMs ?? 250;
  hydrateConversationsFromThreadCatalog();

  const upsertApi = native.threadCatalog?.upsert;
  const removeApi = native.threadCatalog?.remove;
  if (!upsertApi && !removeApi) return () => {};

  let lastPayloadSignature = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  const syncedThreadIdsByHost = new Map<string, Set<string>>();

  const flushUpsert = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    dirty = false;
    const state = useAppStore.getState();
    // Only write back authoritative inventory synced from the backend so an empty
    // cold-start store or speculative cache never overwrites SQLite state.
    if (state.conversationInventoryRevision <= 0) return;
    const host = currentCatalogHost();
    const pinnedIds = new Set(state.pinnedConversationIds);
    const threads = state.conversations
      .filter((item) => item.id && !item.ephemeral && !item.attachedToThreadId && item.conversationType !== "side_chat")
      .map((item) => mapConversationMetaToCatalogEntry(item, pinnedIds));
    const currentIds = new Set(threads.map((item) => String(item.threadId)));
    const previousIds = syncedThreadIdsByHost.get(host.hostId);
    const removedThreadIds = previousIds
      ? [...previousIds].filter((id) => !currentIds.has(id))
      : [];
    const authoritativeSnapshot = !isInventoryPaginated(state);
    if (threads.length === 0 && removedThreadIds.length === 0 && !authoritativeSnapshot) return;
    const payload = {
      hostId: host.hostId,
      hostKind: host.hostKind,
      displayName: host.displayName,
      threads,
      ...(removedThreadIds.length > 0 ? { removedThreadIds } : {}),
      authoritativeSnapshot,
    };
    const signature = JSON.stringify(payload);
    if (signature === lastPayloadSignature) return;
    lastPayloadSignature = signature;
    syncedThreadIdsByHost.set(host.hostId, currentIds);
    if (removedThreadIds.length > 0 && typeof removeApi === "function") {
      void removeApi({ hostId: host.hostId, threadIds: removedThreadIds }).catch((error) => {
        console.warn("[thread-catalog] remove failed", error);
      });
    }
    if (typeof upsertApi === "function") {
      void upsertApi(payload).catch((error) => {
        lastPayloadSignature = "";
        console.warn("[thread-catalog] upsert failed", error);
      });
    }
  };

  const scheduleUpsert = () => {
    const state = useAppStore.getState();
    if (state.conversationInventoryRevision <= 0) return;
    dirty = true;
    if (debounceMs <= 0) {
      flushUpsert();
      return;
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flushUpsert, debounceMs);
  };

  scheduleUpsert();
  const unsubscribe = useAppStore.subscribe(
    (state) => [
      state.conversations,
      state.pinnedConversationIds,
      state.conversationInventoryRevision,
      state.conversationDirectory,
    ] as const,
    scheduleUpsert,
    {
      equalityFn: (left, right) =>
        left[0] === right[0] && left[1] === right[1] && left[2] === right[2] && left[3] === right[3],
    },
  );

  return () => {
    unsubscribe();
    if (dirty) flushUpsert();
    else if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
