import { useSyncExternalStore } from "react";
import { capabilityHasInventory, type AgentCapabilitiesPayload } from "../protocol/capabilities";
import { currentSettingsHost } from "../protocol/settings-host";

export type ThreadReferenceSource = "picker" | "paste" | "drop" | "sidechat";

export interface ThreadReference {
  threadId: string;
  hostId: string;
  title: string;
  workspaceRoot?: string;
  pinned?: boolean;
  source: ThreadReferenceSource;
  addedAt: number;
}

export interface ParsedThreadDeepLink {
  raw: string;
  scheme: "codex" | "minicode";
  threadId: string;
  hostId?: string;
}

export interface ThreadReferenceAvailabilityResult {
  allowed: boolean;
  code?: "composer.threadReferences.toolUnavailable";
  reason?: string;
}

export interface SideChatParentBoundary {
  parentThreadId: string;
  hostId: string;
}

const EMPTY_REFS: readonly ThreadReference[] = [];
const refsByOwner = new Map<string, ThreadReference[]>();
const sideChatBoundaries = new Map<string, SideChatParentBoundary>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

const SAFE_THREAD_ID_RE = /^[A-Za-z0-9._:@-]{2,160}$/;

// XzO6.W accepts a single named link. Scanning prose with parseThreadDeepLinks
// would replace an entire clipboard selection with the first matching chat.
export function parsePastedThreadLink(text: string): ParsedThreadDeepLink | null {
  const raw = text.trim();
  const localLink = raw.startsWith("minicode://conversation?");
  const devLink = raw.startsWith("codex-dev://threads/");
  if ((!localLink && !devLink && !raw.startsWith("codex://threads/")) || /\s/.test(raw)) return null;
  const url = new URL(raw);
  const hosts = url.searchParams.getAll("hostId");
  if (url.hash || hosts.length > 1 || (hosts.length && !/^(?:[a-zA-Z0-9._:~!*'()-]|%[a-fA-F0-9]{2})+$/.test(hosts[0]))) return null;
  if ([...url.searchParams.keys()].some(key => key !== "hostId" && !(localLink && key === "conversation_id"))) return null;
  const threadId = localLink ? url.searchParams.get("conversation_id") : url.pathname.slice(1);
  if (!threadId || !SAFE_THREAD_ID_RE.test(threadId) || (localLink && url.searchParams.getAll("conversation_id").length !== 1)) return null;
  if (!localLink && !devLink && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(threadId)) return null;
  return { raw, scheme: localLink ? "minicode" : "codex", threadId, hostId: hosts[0] };
}

// ViMj.B and the submit handler both identify a chat by (hostId, threadId).
const isCurrentThread = (threadId: string, hostId: string, excludeConversationId?: string | null) =>
  excludeConversationId?.trim() === threadId && hostId === (currentSettingsHost().id || "local");

export function parseThreadDeepLinks(text: string): ParsedThreadDeepLink[] {
  if (!text || typeof text !== "string") return [];
  const results: ParsedThreadDeepLink[] = [];
  const seen = new Set<string>();

  // 1) codex://threads/<id> or minicode://threads/<id> (optional ?hostId=...)
  const threadPathRe = /\b(codex|minicode):\/\/threads\/([A-Za-z0-9%._:@-]+)(?:\?([^\s"'<>]+))?/gi;
  let match: RegExpExecArray | null;
  while ((match = threadPathRe.exec(text)) !== null) {
    const scheme = match[1].toLowerCase() as "codex" | "minicode";
    let decodedId = "";
    try {
      decodedId = decodeURIComponent(match[2]).trim();
    } catch {
      decodedId = match[2].trim();
    }
    if (!SAFE_THREAD_ID_RE.test(decodedId)) continue;
    let hostId: string | undefined;
    if (match[3]) {
      try {
        const params = new URLSearchParams(match[3]);
        const h = (params.get("hostId") || params.get("host") || "").trim();
        if (h && SAFE_THREAD_ID_RE.test(h)) hostId = h;
      } catch {
        /* ignore malformed query */
      }
    }
    const key = `${hostId || "local"}\0${decodedId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ raw: match[0], scheme, threadId: decodedId, hostId });
  }

  // 2) minicode://conversation?conversation_id=<id> or codex://conversation?thread_id=<id>
  const queryLinkRe = /\b(codex|minicode):\/\/conversation\?([^\s"'<>]+)/gi;
  while ((match = queryLinkRe.exec(text)) !== null) {
    const scheme = match[1].toLowerCase() as "codex" | "minicode";
    try {
      const params = new URLSearchParams(match[2]);
      const id = (params.get("conversation_id") || params.get("thread_id") || params.get("id") || "").trim();
      if (!SAFE_THREAD_ID_RE.test(id)) continue;
      const h = (params.get("hostId") || params.get("host") || "").trim();
      const hostId = h && SAFE_THREAD_ID_RE.test(h) ? h : undefined;
      const key = `${hostId || "local"}\0${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ raw: match[0], scheme, threadId: id, hostId });
    } catch {
      /* ignore malformed query */
    }
  }

  return results;
}

export function parseThreadDeepLink(text: string): ParsedThreadDeepLink | null {
  return parseThreadDeepLinks(text)[0] ?? null;
}

export function subscribeThreadReferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getThreadReferences(ownerKey: string): readonly ThreadReference[] {
  if (!ownerKey) return EMPTY_REFS;
  return refsByOwner.get(ownerKey) ?? EMPTY_REFS;
}

export function useThreadReferences(ownerKey: string): readonly ThreadReference[] {
  return useSyncExternalStore(
    subscribeThreadReferences,
    () => getThreadReferences(ownerKey),
    () => EMPTY_REFS,
  );
}

export function addThreadReference(
  ownerKey: string,
  reference: Omit<ThreadReference, "addedAt"> & { addedAt?: number },
  excludeConversationId?: string | null,
): boolean {
  const cleanOwner = ownerKey.trim();
  const threadId = reference.threadId.trim();
  const hostId = (reference.hostId || "local").trim() || "local";
  if (!cleanOwner || !threadId) return false;
  if (isCurrentThread(threadId, hostId, excludeConversationId)) {
    return false;
  }
  const existing = refsByOwner.get(cleanOwner) ?? [];
  if (existing.some((item) => item.threadId === threadId && item.hostId === hostId)) {
    return false;
  }
  const next: ThreadReference[] = [
    ...existing,
    {
      threadId,
      hostId,
      title: reference.title.trim() || threadId,
      workspaceRoot: reference.workspaceRoot,
      pinned: reference.pinned,
      source: reference.source,
      addedAt: reference.addedAt ?? Date.now(),
    },
  ];
  refsByOwner.set(cleanOwner, next);
  notify();
  return true;
}

export function removeThreadReference(
  ownerKey: string,
  threadId: string,
  hostId?: string,
): boolean {
  const existing = refsByOwner.get(ownerKey);
  if (!existing?.length) return false;
  const next = existing.filter((item) =>
    item.threadId !== threadId || (hostId !== undefined && item.hostId !== hostId),
  );
  if (next.length === existing.length) return false;
  if (next.length === 0) refsByOwner.delete(ownerKey);
  else refsByOwner.set(ownerKey, next);
  notify();
  return true;
}

export function removeSubmittedThreadReferences(
  ownerKey: string,
  submitted: readonly ThreadReference[],
): number {
  if (!ownerKey || !submitted.length) return 0;
  const existing = refsByOwner.get(ownerKey);
  if (!existing?.length) return 0;
  const submittedSet = new Set(submitted);
  const remaining = existing.filter((item) => !submittedSet.has(item));
  const removed = existing.length - remaining.length;
  if (removed === 0) return 0;
  if (remaining.length === 0) refsByOwner.delete(ownerKey);
  else refsByOwner.set(ownerKey, remaining);
  notify();
  return removed;
}

export function restoreThreadReferences(
  ownerKey: string,
  refs: readonly ThreadReference[],
  excludeConversationId?: string | null,
): number {
  const cleanOwner = ownerKey.trim();
  if (!cleanOwner || !refs.length) return 0;
  const existing = refsByOwner.get(cleanOwner) ?? [];
  const next = [...existing];
  let restored = 0;
  for (const ref of refs) {
    if (isCurrentThread(ref.threadId, ref.hostId, excludeConversationId)) continue;
    if (next.some((item) => item.threadId === ref.threadId && item.hostId === ref.hostId)) continue;
    next.push(ref);
    restored += 1;
  }
  if (restored === 0) return 0;
  refsByOwner.set(cleanOwner, next);
  notify();
  return restored;
}

export function transferThreadReferences(
  fromOwnerKey: string,
  toOwnerKey: string,
  excludeConversationId?: string | null,
): number {
  const from = fromOwnerKey.trim();
  const to = toOwnerKey.trim();
  if (!from || !to || from === to) return 0;
  const source = refsByOwner.get(from);
  if (!source?.length) return 0;
  const existing = refsByOwner.get(to) ?? [];
  const next = [...existing];
  let moved = 0;
  for (const ref of source) {
    if (isCurrentThread(ref.threadId, ref.hostId, excludeConversationId)) continue;
    if (next.some((item) => item.threadId === ref.threadId && item.hostId === ref.hostId)) continue;
    next.push(ref);
    moved += 1;
  }
  refsByOwner.delete(from);
  if (next.length > 0) refsByOwner.set(to, next);
  notify();
  return moved;
}

export function clearThreadReferences(ownerKey: string): void {
  if (!refsByOwner.has(ownerKey)) return;
  refsByOwner.delete(ownerKey);
  notify();
}

export function copyThreadReferences(
  fromOwnerKey: string,
  toOwnerKey: string,
  excludeConversationId?: string | null,
): number {
  const source = getThreadReferences(fromOwnerKey);
  if (!source.length || !toOwnerKey.trim()) return 0;
  let copied = 0;
  for (const ref of source) {
    if (addThreadReference(toOwnerKey, { ...ref, source: "sidechat" }, excludeConversationId)) {
      copied += 1;
    }
  }
  return copied;
}

export function setSideChatParentBoundary(
  sideChatId: string,
  parentThreadId: string,
  hostId = "local",
): void {
  if (!sideChatId.trim() || !parentThreadId.trim()) return;
  sideChatBoundaries.set(sideChatId.trim(), {
    parentThreadId: parentThreadId.trim(),
    hostId: hostId.trim() || "local",
  });
}

export function getSideChatParentBoundary(sideChatId: string): SideChatParentBoundary | null {
  return sideChatBoundaries.get(sideChatId.trim()) ?? null;
}

export function clearSideChatParentBoundary(sideChatId: string): void {
  sideChatBoundaries.delete(sideChatId.trim());
}

export function resetThreadReferencesForTests(): void {
  refsByOwner.clear();
  sideChatBoundaries.clear();
  notify();
}

const READ_THREAD_TOOL_NAMES = new Set([
  "read_thread",
  "mcp__codex_app__read_thread",
  "codex_app:read_thread",
  "codex_app.read_thread",
  "codex_app/read_thread",
]);

function hasReadThreadToolInCapabilities(capabilities: AgentCapabilitiesPayload): boolean {
  const tools = Array.isArray(capabilities.tools) ? capabilities.tools : [];
  for (const item of tools) {
    const rawName = typeof item?.name === "string"
      ? item.name
      : typeof item?.function?.name === "string"
        ? item.function.name
        : "";
    if (rawName && READ_THREAD_TOOL_NAMES.has(rawName.trim().toLowerCase())) {
      return true;
    }
  }
  const views = Array.isArray(capabilities.tool_views) ? capabilities.tool_views : [];
  for (const view of views) {
    const rawName = typeof view?.name === "string" ? view.name : "";
    if (rawName && READ_THREAD_TOOL_NAMES.has(rawName.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function validateThreadReferencesAvailability(
  refs: readonly ThreadReference[],
  runtimeCapabilities: AgentCapabilitiesPayload | null | undefined,
  options?: { isEphemeral?: boolean; isEn?: boolean },
): ThreadReferenceAvailabilityResult {
  if (!refs.length) return { allowed: true };
  const isEn = Boolean(options?.isEn);
  if (options?.isEphemeral) {
    return {
      allowed: false,
      code: "composer.threadReferences.toolUnavailable",
      reason: isEn
        ? "Cross-thread references are unavailable in ephemeral/temporary chats because the read_thread tool cannot access external threads."
        : "临时对话无法使用跨对话引用：当前会话未启用跨对话读取工具（read_thread）。",
    };
  }
  const featureFlags = runtimeCapabilities?.feature_flags;
  const disabledByFlag = Boolean(
    featureFlags
    && (
      featureFlags.read_thread?.enabled === false
      || featureFlags.cross_thread_references?.enabled === false
      || featureFlags.codex_app?.enabled === false
    ),
  );
  if (disabledByFlag) {
    return {
      allowed: false,
      code: "composer.threadReferences.toolUnavailable",
      reason: isEn
        ? "Referenced chats cannot be sent right now because the cross-thread reader tool (read_thread) is disabled in the active runtime."
        : "当前运行时已禁用跨对话读取工具（read_thread），暂时无法发送已引用的其他对话。请先移除引用或切换运行时。",
    };
  }
  if (runtimeCapabilities && capabilityHasInventory(runtimeCapabilities) && !hasReadThreadToolInCapabilities(runtimeCapabilities)) {
    return {
      allowed: false,
      code: "composer.threadReferences.toolUnavailable",
      reason: isEn
        ? "Referenced chats cannot be sent right now because the active runtime does not expose the read_thread tool."
        : "当前运行时未提供跨对话读取工具（read_thread），暂时无法发送已引用的其他对话。请先移除引用或等待后端支持。",
    };
  }
  return { allowed: true };
}

export function formatThreadReferencesPromptBlock(refs: readonly ThreadReference[]): string {
  if (!refs.length) return "";
  const lines = refs.map((ref) => {
    const safeTitle = ref.title.replace(/[\r\n]+/g, " ").trim();
    const workspacePart = ref.workspaceRoot ? ` workspace="${ref.workspaceRoot}"` : "";
    return `- [thread:${ref.threadId} host="${ref.hostId}"${workspacePart}] ${safeTitle}`;
  });
  return [
    "<referenced_threads>",
    "The user referenced the following prior threads. Use read_thread to inspect their relevant turns before answering:",
    ...lines,
    "</referenced_threads>",
  ].join("\n");
}

export function buildParentChatBoundaryInstruction(boundary: SideChatParentBoundary): string {
  const payload = JSON.stringify({
    threadId: boundary.parentThreadId,
    hostId: boundary.hostId,
  });
  return [
    `Parent chat: ${payload}`,
    "Use this reference with read_thread, send_message_to_thread, or wait_threads when those tools are available. Sending a message requires explicit user authorization in this side conversation.",
  ].join("\n");
}
