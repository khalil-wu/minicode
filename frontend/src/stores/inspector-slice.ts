import type { StateCreator } from "zustand";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import type { AppStore, ChatMessage, InspectorEntry, InspectorSlice } from "./types";

export function entryMatchesInspectorFocus(
  entry: InspectorEntry,
  focus: InspectorSlice["inspectorFocus"],
  activeConversationId?: string | null,
): boolean {
  if (!focus) return false;
  const activeOwner = (activeConversationId ?? "").trim();
  const focusOwner = (focus.conversationId ?? activeOwner).trim();
  if (focusOwner !== activeOwner) return false;
  const entryOwner = (entry.conversationId ?? "").trim();
  return (
    entry.targetKind === focus.kind
    && entry.targetId === focus.id
    && (!entryOwner || entryOwner === focusOwner)
  );
}

export function hasFocusedInspectorRecord(
  focus: InspectorSlice["inspectorFocus"],
  entries: InspectorEntry[],
  messages: ChatMessage[],
  activeConversationId?: string | null,
): boolean {
  if (!focus) return false;
  const activeOwner = (activeConversationId ?? "").trim();
  const focusOwner = (focus.conversationId ?? activeOwner).trim();
  if (focusOwner !== activeOwner) return false;
  if (entries.some((entry) => entryMatchesInspectorFocus(entry, focus, activeConversationId))) {
    return true;
  }
  if (focus.kind === "tool_call") {
    return messages.some((message) =>
      getToolCallsFromMessage(message).some((record) => record.id === focus.id),
    );
  }
  return false;
}

export const MAX_INSPECTOR_ENTRIES_PER_OWNER = 500;
export const MAX_INSPECTOR_ENTRIES_GLOBAL = 2000;

function inspectorOwner(entry: InspectorEntry): string | undefined {
  const raw = entry.conversationId ?? entry.payload.conversation_id ?? entry.payload.conversationId;
  return typeof raw === "string" ? raw.trim() || undefined : undefined;
}

const targetKey = (entry: InspectorEntry) => `${entry.targetKind}:${entry.targetId}`;

// Transcript restores and trace imports normally belong to one conversation.
// Without a pinned item or global eviction, upserting in order is equivalent
// to retaining the last occurrence of each target, newest first up to the cap.
function restoreOwnerBatch(current: InspectorEntry[], entries: InspectorEntry[]): InspectorEntry[] | null {
  if (current.length + Math.min(entries.length, MAX_INSPECTOR_ENTRIES_PER_OWNER) > MAX_INSPECTOR_ENTRIES_GLOBAL) return null;
  const owner = inspectorOwner(entries[0]);
  if (!owner || !entries.every(entry => inspectorOwner(entry) === owner)) return null;

  const seen = new Set<string>();
  const newest: InspectorEntry[] = [];
  for (let i = entries.length - 1; i >= 0 && seen.size < MAX_INSPECTOR_ENTRIES_PER_OWNER; i--) {
    const entry = entries[i];
    const key = targetKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    newest.push({ ...entry, conversationId: owner });
  }

  let remaining = MAX_INSPECTOR_ENTRIES_PER_OWNER - seen.size;
  for (let i = current.length - 1; i >= 0; i--) {
    const entry = current[i];
    if (entry.conversationId === owner) {
      if (!remaining || seen.has(targetKey(entry))) continue;
      remaining--;
    }
    newest.push(entry);
  }
  return newest.reverse();
}

export const createInspectorSlice: StateCreator<AppStore, [], [], InspectorSlice> = (set, get) => ({
  inspectorEntries: [],
  inspectorFocus: null,
  addInspectorEntry: (entry) => get().addInspectorEntries([entry]),
  addInspectorEntries: (entries) => {
    if (!entries.length) return;
    set((s) => {
      if (entries.length > 1 && !s.inspectorFocus) {
        const restored = restoreOwnerBatch(s.inspectorEntries, entries);
        if (restored) return { inspectorEntries: restored };
      }
      let next = s.inspectorEntries;
      for (const entry of entries) {
        const conversationId = inspectorOwner(entry);
        const ownedEntry = conversationId ? { ...entry, conversationId } : entry;
        const deduped = next.filter((candidate) => !(
          candidate.conversationId === conversationId
          && candidate.targetKind === entry.targetKind && candidate.targetId === entry.targetId
        ));
        const pinned = deduped.find((candidate) =>
          entryMatchesInspectorFocus(candidate, s.inspectorFocus, s.conversationId),
        );
        // Enforce per-owner retention so importing large traces neither truncates at 50
        // nor evicts records belonging to other conversations.
        const sameOwnerEntries = deduped.filter((candidate) => candidate.conversationId === conversationId);
        if (sameOwnerEntries.length >= MAX_INSPECTOR_ENTRIES_PER_OWNER) {
          const toDropCount = sameOwnerEntries.length - (MAX_INSPECTOR_ENTRIES_PER_OWNER - 1);
          const droppable = sameOwnerEntries.filter((candidate) => candidate !== pinned).slice(0, toDropCount);
          const dropSet = new Set(droppable);
          next = [...deduped.filter((candidate) => !dropSet.has(candidate)), ownedEntry];
        } else {
          next = [...deduped, ownedEntry];
        }
        if (next.length > MAX_INSPECTOR_ENTRIES_GLOBAL) {
          const activeOwner = (s.conversationId ?? "").trim() || undefined;
          const excess = next.length - MAX_INSPECTOR_ENTRIES_GLOBAL;
          const evictOrder = [
            ...next.filter((candidate) => candidate !== pinned && candidate !== ownedEntry && candidate.conversationId !== activeOwner),
            ...next.filter((candidate) => candidate !== pinned && candidate !== ownedEntry && candidate.conversationId === activeOwner),
          ];
          const dropSet = new Set(evictOrder.slice(0, excess));
          next = next.filter((candidate) => !dropSet.has(candidate));
        }
      }
      return { inspectorEntries: next };
    });
  },
  setInspectorFocus: (focus) => set({ inspectorFocus: focus
    ? { ...focus, conversationId: focus.conversationId ?? get().conversationId ?? undefined }
    : null }),
  clearInspector: () => set({ inspectorEntries: [], inspectorFocus: null }),
});
