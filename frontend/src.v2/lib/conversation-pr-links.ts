import { useSyncExternalStore } from "react";

export interface LinkedConversationPr {
  number: number;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft?: boolean;
  url?: string;
  headRefName?: string;
  baseRefName?: string;
  source: "manual" | "thread";
  attachedAt: number;
}

const PR_LINKS_STORAGE_KEY = "minicode.conversation.prLinks.v1";
const HIDE_MERGED_STORAGE_KEY = "minicode.contextCard.hideMergedPrs";
const SKIP_DIFF_REVERT_CONFIRM_KEY = "minicode.diff.skipRevertConfirm";

const EMPTY_PR_LIST: LinkedConversationPr[] = [];
const EMPTY_BATCH_KEYS: string[] = [];

const prLinkListeners = new Set<() => void>();
const hideMergedListeners = new Set<() => void>();
const batchListeners = new Set<() => void>();

let cachedPrMapRaw: string | null | undefined;
let cachedPrMap: Record<string, LinkedConversationPr[]> = {};
const lastDetachedByConversation = new Map<string, LinkedConversationPr>();
const reviewBatchByScope = new Map<string, string[]>();

function notifyPrListeners(): void {
  prLinkListeners.forEach((listener) => listener());
}

function notifyHideMergedListeners(): void {
  hideMergedListeners.forEach((listener) => listener());
}

function notifyBatchListeners(): void {
  batchListeners.forEach((listener) => listener());
}

function readPrMap(): Record<string, LinkedConversationPr[]> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PR_LINKS_STORAGE_KEY);
  } catch {
    return cachedPrMap;
  }
  if (raw === cachedPrMapRaw) return cachedPrMap;
  cachedPrMapRaw = raw;
  if (!raw) {
    cachedPrMap = {};
    return cachedPrMap;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      cachedPrMap = parsed as Record<string, LinkedConversationPr[]>;
      return cachedPrMap;
    }
  } catch {
    // ignore malformed storage
  }
  cachedPrMap = {};
  return cachedPrMap;
}

function writePrMap(next: Record<string, LinkedConversationPr[]>): void {
  cachedPrMap = next;
  try {
    const serialized = JSON.stringify(next);
    cachedPrMapRaw = serialized;
    localStorage.setItem(PR_LINKS_STORAGE_KEY, serialized);
  } catch {
    // ignore quota / storage errors
  }
  notifyPrListeners();
}

export function normalizePullRequestState(state: string | undefined): LinkedConversationPr["state"] {
  const upper = String(state || "OPEN").trim().toUpperCase();
  if (upper === "MERGED") return "MERGED";
  if (upper === "CLOSED") return "CLOSED";
  return "OPEN";
}

export function parsePullRequestInput(raw: string): { number: number; url?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = trimmed.match(/^#?(\d+)$/);
  if (direct) {
    const num = Number(direct[1]);
    return Number.isFinite(num) && num > 0 ? { number: num } : null;
  }
  const urlMatch = trimmed.match(/^https?:\/\/[^\s]+\/(?:pull|merge_requests)\/(\d+)(?:[/?#].*)?$/i);
  if (urlMatch) {
    const num = Number(urlMatch[1]);
    return Number.isFinite(num) && num > 0 ? { number: num, url: trimmed } : null;
  }
  return null;
}

function subscribePrLinks(listener: () => void): () => void {
  prLinkListeners.add(listener);
  return () => prLinkListeners.delete(listener);
}

export function getLinkedConversationPrs(conversationId: string | null | undefined): LinkedConversationPr[] {
  if (!conversationId) return EMPTY_PR_LIST;
  const map = readPrMap();
  return map[conversationId] ?? EMPTY_PR_LIST;
}

export function useLinkedConversationPrs(conversationId: string | null | undefined): LinkedConversationPr[] {
  return useSyncExternalStore(
    subscribePrLinks,
    () => getLinkedConversationPrs(conversationId),
  );
}

export function useLastDetachedConversationPr(conversationId: string | null | undefined): LinkedConversationPr | null {
  return useSyncExternalStore(
    subscribePrLinks,
    () => (conversationId ? lastDetachedByConversation.get(conversationId) ?? null : null),
  );
}

export function attachConversationPr(
  conversationId: string,
  pr: Omit<LinkedConversationPr, "attachedAt" | "source" | "state"> & {
    state?: string;
    source?: "manual" | "thread";
  },
): LinkedConversationPr {
  const map = readPrMap();
  const existing = map[conversationId] ?? [];
  const nextItem: LinkedConversationPr = {
    number: pr.number,
    title: pr.title.trim() || `PR #${pr.number}`,
    state: normalizePullRequestState(pr.state),
    isDraft: Boolean(pr.isDraft),
    url: pr.url,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    source: pr.source ?? "manual",
    attachedAt: Date.now(),
  };
  const filtered = existing.filter((item) => item.number !== nextItem.number);
  lastDetachedByConversation.delete(conversationId);
  writePrMap({
    ...map,
    [conversationId]: [nextItem, ...filtered],
  });
  return nextItem;
}

export function detachConversationPr(conversationId: string, prNumber: number): LinkedConversationPr | null {
  const map = readPrMap();
  const existing = map[conversationId] ?? [];
  const target = existing.find((item) => item.number === prNumber) ?? null;
  if (!target) return null;
  const remaining = existing.filter((item) => item.number !== prNumber);
  lastDetachedByConversation.set(conversationId, target);
  const nextMap = { ...map };
  if (remaining.length > 0) nextMap[conversationId] = remaining;
  else delete nextMap[conversationId];
  writePrMap(nextMap);
  return target;
}

export function undoDetachConversationPr(conversationId: string): LinkedConversationPr | null {
  const detached = lastDetachedByConversation.get(conversationId);
  if (!detached) return null;
  lastDetachedByConversation.delete(conversationId);
  return attachConversationPr(conversationId, detached);
}

export function clearLastDetachedConversationPr(conversationId: string): void {
  if (!lastDetachedByConversation.delete(conversationId)) return;
  notifyPrListeners();
}

function readHideMergedPrs(): boolean {
  try {
    return localStorage.getItem(HIDE_MERGED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function setHideMergedPrs(next: boolean): void {
  try {
    localStorage.setItem(HIDE_MERGED_STORAGE_KEY, String(next));
  } catch {
    // ignore storage errors
  }
  notifyHideMergedListeners();
}

export function useHideMergedPrs(): readonly [boolean, (next: boolean) => void] {
  const value = useSyncExternalStore(
    (listener) => {
      hideMergedListeners.add(listener);
      return () => hideMergedListeners.delete(listener);
    },
    readHideMergedPrs,
  );
  return [value, setHideMergedPrs] as const;
}

export function readSkipDiffRevertConfirm(): boolean {
  try {
    return localStorage.getItem(SKIP_DIFF_REVERT_CONFIRM_KEY) === "true";
  } catch {
    return false;
  }
}

export function setSkipDiffRevertConfirm(skip: boolean): void {
  try {
    if (skip) localStorage.setItem(SKIP_DIFF_REVERT_CONFIRM_KEY, "true");
    else localStorage.removeItem(SKIP_DIFF_REVERT_CONFIRM_KEY);
  } catch {
    // ignore storage errors
  }
}

function subscribeReviewBatch(listener: () => void): () => void {
  batchListeners.add(listener);
  return () => batchListeners.delete(listener);
}

export function getDiffReviewBatchKeys(scope: string): string[] {
  return reviewBatchByScope.get(scope) ?? EMPTY_BATCH_KEYS;
}

export function useDiffReviewBatchKeys(scope: string): string[] {
  return useSyncExternalStore(
    subscribeReviewBatch,
    () => getDiffReviewBatchKeys(scope),
  );
}

export function addToDiffReviewBatch(scope: string, commentKey: string): void {
  const current = reviewBatchByScope.get(scope) ?? EMPTY_BATCH_KEYS;
  if (current.includes(commentKey)) return;
  reviewBatchByScope.set(scope, [...current, commentKey]);
  notifyBatchListeners();
}

export function removeFromDiffReviewBatch(scope: string, commentKey: string): void {
  const current = reviewBatchByScope.get(scope);
  if (!current || !current.includes(commentKey)) return;
  const next = current.filter((key) => key !== commentKey);
  if (next.length === 0) reviewBatchByScope.delete(scope);
  else reviewBatchByScope.set(scope, next);
  notifyBatchListeners();
}

export function clearDiffReviewBatch(scope: string): void {
  if (!reviewBatchByScope.delete(scope)) return;
  notifyBatchListeners();
}

export function resetConversationPrLinksForTests(): void {
  cachedPrMapRaw = undefined;
  cachedPrMap = {};
  lastDetachedByConversation.clear();
  reviewBatchByScope.clear();
  try {
    localStorage.removeItem(PR_LINKS_STORAGE_KEY);
    localStorage.removeItem(HIDE_MERGED_STORAGE_KEY);
    localStorage.removeItem(SKIP_DIFF_REVERT_CONFIRM_KEY);
  } catch {
    // ignore
  }
  notifyPrListeners();
  notifyHideMergedListeners();
  notifyBatchListeners();
}
