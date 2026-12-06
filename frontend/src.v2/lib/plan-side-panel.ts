import { useSyncExternalStore } from "react";
import { useAppStore } from "../stores";

export interface PlanSidePanelEntry {
  key: string;
  tabId: `plan:${string}`;
  conversationId: string;
  planKey: string;
  title: string;
  content: string;
  cwd?: string;
  open: boolean;
}

export interface OpenPlanSidePanelInput {
  key: string;
  conversationId?: string;
  planKey?: string;
  title: string;
  content: string;
  cwd?: string;
}

interface PlanContentOverride {
  conversationId: string;
  content: string;
}

let entries: PlanSidePanelEntry[] = [];
const contentOverrides = new Map<string, PlanContentOverride>();
const MAX_PLAN_SIDE_PANELS = 32;
const MAX_PLAN_CONTENT_OVERRIDES = 64;
const DOWNLOAD_REVOKE_DELAY_MS = 1000;
const listeners = new Set<() => void>();
const closeHandlers = new Set<(tabId: `plan:${string}`) => void>();

const publish = (next: PlanSidePanelEntry[]) => {
  entries = next;
  listeners.forEach((listener) => listener());
};

const rememberContentOverride = (key: string, conversationId: string, content: string) => {
  if (contentOverrides.has(key)) {
    contentOverrides.delete(key);
  }
  contentOverrides.set(key, { conversationId, content });
  while (contentOverrides.size > MAX_PLAN_CONTENT_OVERRIDES) {
    const oldestKey = contentOverrides.keys().next().value;
    if (oldestKey === undefined) break;
    contentOverrides.delete(oldestKey);
  }
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const snapshot = () => entries;

export const usePlanSidePanels = () => useSyncExternalStore(subscribe, snapshot);

export function getPlanSidePanelEntry(key: string): PlanSidePanelEntry | undefined {
  return entries.find((entry) => entry.key === key);
}

export function getPlanSidePanelContent(key: string): string | undefined {
  const entry = entries.find((item) => item.key === key);
  if (entry) return entry.content;
  return contentOverrides.get(key)?.content;
}

export function updatePlanSidePanelContent(
  key: string,
  content: string,
): PlanSidePanelEntry | undefined {
  const normalizedKey = key.trim();
  if (!normalizedKey) return undefined;
  const existing = entries.find((entry) => entry.key === normalizedKey);
  const existingOverride = contentOverrides.get(normalizedKey);
  const owner = existing?.conversationId ?? existingOverride?.conversationId ?? "";
  rememberContentOverride(normalizedKey, owner, content);
  if (!existing) {
    if (!existingOverride || existingOverride.content !== content) {
      publish([...entries]);
    }
    return undefined;
  }
  if (existing.content === content) {
    return existing;
  }
  const updatedEntry: PlanSidePanelEntry = {
    ...existing,
    content,
  };
  publish(entries.map((entry) => (entry.key === normalizedKey ? updatedEntry : entry)));
  return updatedEntry;
}

export function planSidePanelTabId(key: string): `plan:${string}` {
  return `plan:${key}`;
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function resolvePlanSidePanelKey({
  conversationId,
  turnId,
  content,
}: {
  conversationId?: string;
  turnId?: string;
  content: string;
}): string {
  const owner = (conversationId || "").trim();
  const normalizedTurn = (turnId || "").trim();
  if (normalizedTurn) {
    return owner ? `${owner}:${normalizedTurn}` : normalizedTurn;
  }
  return `${owner || "thread"}:${stableHash(content)}`;
}

export function registerPlanSidePanelCloseHandler(
  handler: (tabId: `plan:${string}`) => void,
): () => void {
  closeHandlers.add(handler);
  return () => {
    closeHandlers.delete(handler);
  };
}

export function openPlanSidePanel(input: OpenPlanSidePanelInput): PlanSidePanelEntry {
  const key = input.key;
  const tabId = planSidePanelTabId(key);
  const nextEntry: PlanSidePanelEntry = {
    key,
    tabId,
    conversationId: input.conversationId ?? "",
    planKey: input.planKey ?? key,
    title: input.title,
    content: input.content,
    cwd: input.cwd,
    open: true,
  };
  const existing = entries.some((entry) => entry.key === key);
  const updated = existing
    ? entries.map((entry) => (entry.key === key ? nextEntry : entry))
    : [...entries, nextEntry];
  publish(updated.length > MAX_PLAN_SIDE_PANELS ? updated.slice(updated.length - MAX_PLAN_SIDE_PANELS) : updated);
  useAppStore.getState().setRightStackTab(tabId);
  return nextEntry;
}

export function markPlanSidePanelClosed(key: string): void {
  if (!entries.some((entry) => entry.key === key)) return;
  publish(entries.filter((entry) => entry.key !== key));
}

export function closePlanSidePanel(key: string): void {
  const tabId = planSidePanelTabId(key);
  markPlanSidePanelClosed(key);
  if (closeHandlers.size > 0) {
    closeHandlers.forEach((handler) => handler(tabId));
    return;
  }
  const state = useAppStore.getState();
  if (state.rightStackTab === tabId) {
    useAppStore.setState({
      rightStackTab: "tasks",
      rightPanelOpen: false,
    });
  }
}

export function clearPlanSidePanelsForConversation(conversationId: string): void {
  const normalized = conversationId.trim();
  if (!normalized) return;
  let removedOverrides = false;
  for (const [overrideKey, override] of contentOverrides.entries()) {
    if (override.conversationId === normalized) {
      contentOverrides.delete(overrideKey);
      removedOverrides = true;
    }
  }
  const removed = entries.filter((entry) => entry.conversationId === normalized);
  if (removed.length === 0) {
    if (removedOverrides) publish([...entries]);
    return;
  }
  const removedTabs = new Set<string>(removed.map((entry) => entry.tabId));
  publish(entries.filter((entry) => entry.conversationId !== normalized));
  const state = useAppStore.getState();
  if (removedTabs.has(state.rightStackTab)) {
    useAppStore.setState({ rightStackTab: "tasks" });
  }
}

export function downloadPlanMarkdown(content: string, filename = "PLAN.md"): void {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body?.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, DOWNLOAD_REVOKE_DELAY_MS);
  }
}

export function resetPlanSidePanels(): void {
  const hadOverrides = contentOverrides.size > 0;
  contentOverrides.clear();
  if (entries.length > 0) {
    const removedTabs = new Set<string>(entries.map((entry) => entry.tabId));
    publish([]);
    const state = useAppStore.getState();
    if (removedTabs.has(state.rightStackTab)) {
      useAppStore.setState({ rightStackTab: "tasks" });
    }
  } else if (hadOverrides) {
    publish([]);
  }
}
