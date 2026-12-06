import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";
import { desktop, runtime } from "./runtime";

function currentCatalogHost(): { hostId: string; hostKind: string; displayName: string } {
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
    hasUnreadTurn: Boolean(raw.unread),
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
      const applied = applyBootstrapRows(bootstrap.threads, hostId);
      if (applied > 0) return applied;
    }
  } catch (error) {
    console.warn("[thread-catalog] initial bootstrap failed", error);
  }
  const current = useAppStore.getState();
  if (current.conversations.length === 0 && current.conversationInventoryRevision === 0 && native.threadCatalog?.list) {
    void native.threadCatalog
      .list({ hostId, includeArchived: true, limit: 200 })
      .then((rows) => {
        if (Array.isArray(rows) && rows.length > 0) {
          applyBootstrapRows(rows, hostId);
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
      .filter((item) => item.id && !item.attachedToThreadId && item.conversationType !== "side_chat")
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
