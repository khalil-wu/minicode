import { useSyncExternalStore } from "react";
import type { AgentCapabilitiesPayload } from "../protocol/capabilities";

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
  if (excludeConversationId && excludeConversationId.trim() === threadId) {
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
  const features = (runtimeCapabilities as { features?: Record<string, unknown> } | null | undefined)?.features;
  const tools = (runtimeCapabilities as { tools?: Record<string, unknown> } | null | undefined)?.tools;
  const disabledByFeature = features && (
    features.read_thread === false
    || features.cross_thread_references === false
    || features.codex_app === false
  );
  const disabledByTool = tools && (
    tools.read_thread === false
    || tools.codex_app === false
  );
  if (disabledByFeature || disabledByTool) {
    return {
      allowed: false,
      code: "composer.threadReferences.toolUnavailable",
      reason: isEn
        ? "Referenced chats cannot be sent right now because the cross-thread reader tool (read_thread) is unavailable in the active runtime."
        : "当前运行时未启用跨对话读取工具（read_thread），暂时无法发送已引用的其他对话。请先移除引用或切换支持跨对话引用的运行时。",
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
  return [
    "<parent_thread_context>",
    `This side chat was opened from parent thread "${boundary.parentThreadId}" (host "${boundary.hostId}").`,
    "Stay focused on the side question and do not overwrite the parent thread's primary plan unless explicitly asked.",
    "</parent_thread_context>",
  ].join("\n");
}
