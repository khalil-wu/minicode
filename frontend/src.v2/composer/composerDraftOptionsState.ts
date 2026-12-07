import { getDraftExtendedOptions, setDraftExtendedOptions } from "../stores/conversation-drafts";

export const MEMORY_SETTINGS_STORAGE_KEY = "minicode:composer-memory-settings:v1";
const MATERIALIZED_MEMORY_SESSION_KEY = "minicode:composer-materialized-memory:v1";
export const PENDING_DRAFT_SLOT_ID = "draft:pending";

export interface ComposerMemoryPreference {
  useMemories: boolean;
  generateMemories: boolean;
}

export interface DraftMemoryOverride {
  useMemories?: boolean;
  generateMemories?: boolean;
}

export interface MaterializedConversationMemoryState {
  useMemories?: boolean;
  memoryMode?: "enabled" | "disabled";
}

const draftMemoryOverrides = new Map<string, DraftMemoryOverride>();
const conversationMemoryStates = new Map<string, MaterializedConversationMemoryState>();
const workspaceIncludeUncommitted = new Map<string, boolean>();
let pendingIncludeUncommitted: boolean | undefined;
const globalMemoryListeners = new Set<() => void>();

function normalizeWorkspaceKey(workspaceRoot: string | null | undefined): string {
  return (workspaceRoot || "").trim().replace(/[\\/]+$/, "") || "__global__";
}

function hydrateMaterializedSessionMap(): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    const raw = sessionStorage.getItem(MATERIALIZED_MEMORY_SESSION_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, MaterializedConversationMemoryState>;
    if (!parsed || typeof parsed !== "object") return;
    for (const [convId, entry] of Object.entries(parsed)) {
      if (!convId || !entry || typeof entry !== "object") continue;
      if (!conversationMemoryStates.has(convId)) {
        conversationMemoryStates.set(convId, {
          ...(typeof entry.useMemories === "boolean" ? { useMemories: entry.useMemories } : {}),
          ...(entry.memoryMode === "enabled" || entry.memoryMode === "disabled" ? { memoryMode: entry.memoryMode } : {}),
        });
      }
    }
  } catch {
    // ignore sessionStorage errors
  }
}

function persistMaterializedSessionMap(): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    const serialized: Record<string, MaterializedConversationMemoryState> = {};
    for (const [convId, entry] of conversationMemoryStates.entries()) {
      serialized[convId] = entry;
    }
    sessionStorage.setItem(MATERIALIZED_MEMORY_SESSION_KEY, JSON.stringify(serialized));
  } catch {
    // ignore sessionStorage errors
  }
}

export function readGlobalMemorySettings(): ComposerMemoryPreference {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(MEMORY_SETTINGS_STORAGE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ComposerMemoryPreference>;
      return {
        useMemories: parsed.useMemories !== false,
        generateMemories: parsed.generateMemories !== false,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { useMemories: true, generateMemories: true };
}

export function writeGlobalMemorySettings(next: Partial<ComposerMemoryPreference>): ComposerMemoryPreference {
  const merged: ComposerMemoryPreference = {
    ...readGlobalMemorySettings(),
    ...(typeof next.useMemories === "boolean" ? { useMemories: next.useMemories } : {}),
    ...(typeof next.generateMemories === "boolean" ? { generateMemories: next.generateMemories } : {}),
  };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MEMORY_SETTINGS_STORAGE_KEY, JSON.stringify(merged));
    }
  } catch {
    // ignore storage errors
  }
  for (const listener of globalMemoryListeners) {
    listener();
  }
  return merged;
}

export function notifyGlobalMemorySettingsChanged(): void {
  for (const listener of globalMemoryListeners) {
    listener();
  }
}

export function subscribeGlobalMemorySettings(listener: () => void): () => void {
  globalMemoryListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === MEMORY_SETTINGS_STORAGE_KEY) {
      listener();
    }
  };
  const onCustom = () => listener();
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", onStorage);
    window.addEventListener("minicode:memory-settings-changed", onCustom);
  }
  return () => {
    globalMemoryListeners.delete(listener);
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("minicode:memory-settings-changed", onCustom);
    }
  };
}

export function setDraftMemoryOverride(draftId: string, patch: DraftMemoryOverride): DraftMemoryOverride {
  const key = draftId || PENDING_DRAFT_SLOT_ID;
  const next: DraftMemoryOverride = {
    ...(draftMemoryOverrides.get(key) ?? {}),
    ...(typeof patch.useMemories === "boolean" ? { useMemories: patch.useMemories } : {}),
    ...(typeof patch.generateMemories === "boolean" ? { generateMemories: patch.generateMemories } : {}),
  };
  draftMemoryOverrides.set(key, next);
  return next;
}

export function getDraftMemoryOverride(draftId: string | null | undefined): DraftMemoryOverride | undefined {
  if (draftId && draftMemoryOverrides.has(draftId)) {
    return draftMemoryOverrides.get(draftId);
  }
  return draftMemoryOverrides.get(PENDING_DRAFT_SLOT_ID);
}

export function resolveDraftMemorySettings(draftId: string | null | undefined): ComposerMemoryPreference {
  const base = readGlobalMemorySettings();
  const ext = getDraftExtendedOptions(draftId) ?? getDraftExtendedOptions(PENDING_DRAFT_SLOT_ID);
  const override = getDraftMemoryOverride(draftId);
  const useMemories = typeof ext?.useMemories === "boolean"
    ? ext.useMemories
    : typeof override?.useMemories === "boolean"
      ? override.useMemories
      : base.useMemories;
  const generateMemories = ext?.memoryMode === "enabled" || ext?.memoryMode === "disabled"
    ? ext.memoryMode === "enabled"
    : typeof override?.generateMemories === "boolean"
      ? override.generateMemories
      : base.generateMemories;
  return { useMemories, generateMemories };
}

export function recordMaterializedConversationMemoryState(
  conversationId: string,
  state: MaterializedConversationMemoryState,
): void {
  if (!conversationId) return;
  hydrateMaterializedSessionMap();
  const existing = conversationMemoryStates.get(conversationId) ?? {};
  const next: MaterializedConversationMemoryState = {
    ...existing,
    ...(typeof state.useMemories === "boolean" ? { useMemories: state.useMemories } : {}),
    ...(state.memoryMode === "enabled" || state.memoryMode === "disabled" ? { memoryMode: state.memoryMode } : {}),
  };
  if (Object.keys(next).length === 0) return;
  conversationMemoryStates.set(conversationId, next);
  persistMaterializedSessionMap();
}

export function migrateDraftMemoryToConversation(
  draftId: string | null | undefined,
  conversationId: string,
  preCapturedExt?: { useMemories?: boolean; memoryMode?: "enabled" | "disabled"; ephemeral?: boolean },
): MaterializedConversationMemoryState | undefined {
  if (!conversationId) return undefined;
  const ext = preCapturedExt ?? getDraftExtendedOptions(draftId) ?? getDraftExtendedOptions(PENDING_DRAFT_SLOT_ID);
  const override = (draftId ? draftMemoryOverrides.get(draftId) : undefined) ?? draftMemoryOverrides.get(PENDING_DRAFT_SLOT_ID);
  const useMemories = ext?.ephemeral
    ? false
    : typeof ext?.useMemories === "boolean"
      ? ext.useMemories
      : override?.useMemories;
  const memoryMode: "enabled" | "disabled" | undefined = ext?.ephemeral
    ? "disabled"
    : ext?.memoryMode === "enabled" || ext?.memoryMode === "disabled"
      ? ext.memoryMode
      : typeof override?.generateMemories === "boolean"
        ? (override.generateMemories ? "enabled" : "disabled")
        : undefined;
  if (typeof useMemories === "boolean" || memoryMode) {
    recordMaterializedConversationMemoryState(conversationId, { useMemories, memoryMode });
  }
  if (draftId) draftMemoryOverrides.delete(draftId);
  draftMemoryOverrides.delete(PENDING_DRAFT_SLOT_ID);
  return getMaterializedConversationMemoryState(conversationId);
}

export function getMaterializedConversationMemoryState(
  conversationId: string | null | undefined,
  conversationDrafts?: Record<string, { id: string; conversationId?: string | null; requestedConversationId?: string }>,
): MaterializedConversationMemoryState | undefined {
  if (!conversationId) return undefined;
  hydrateMaterializedSessionMap();
  const existing = conversationMemoryStates.get(conversationId);
  if (existing && (typeof existing.useMemories === "boolean" || existing.memoryMode)) {
    return existing;
  }
  if (conversationDrafts) {
    for (const draft of Object.values(conversationDrafts)) {
      if (draft && (draft.conversationId === conversationId || draft.requestedConversationId === conversationId)) {
        const migrated = migrateDraftMemoryToConversation(draft.id, conversationId);
        if (migrated) return migrated;
      }
    }
  }
  return existing;
}

export function writeSelectedIncludeUncommitted(workspaceRoot: string | null | undefined, include: boolean): void {
  workspaceIncludeUncommitted.set(normalizeWorkspaceKey(workspaceRoot), include);
  pendingIncludeUncommitted = include;
}

export function readSelectedIncludeUncommitted(
  workspaceRoot: string | null | undefined,
  draftId?: string | null,
): boolean {
  const ext = getDraftExtendedOptions(draftId) ?? getDraftExtendedOptions(PENDING_DRAFT_SLOT_ID);
  if (typeof ext?.includeUncommitted === "boolean") {
    return ext.includeUncommitted;
  }
  const key = normalizeWorkspaceKey(workspaceRoot);
  if (workspaceIncludeUncommitted.has(key)) {
    return Boolean(workspaceIncludeUncommitted.get(key));
  }
  return Boolean(pendingIncludeUncommitted);
}

export function syncPendingOptionsIntoDraft(draftId: string, workspaceRoot?: string | null): void {
  if (!draftId) return;
  const pendingExt = getDraftExtendedOptions(PENDING_DRAFT_SLOT_ID);
  const override = getDraftMemoryOverride(draftId);
  const currentExt = getDraftExtendedOptions(draftId);
  const includeKey = normalizeWorkspaceKey(workspaceRoot);
  const hasInclude = workspaceIncludeUncommitted.has(includeKey) || pendingIncludeUncommitted !== undefined;
  const includeVal = workspaceIncludeUncommitted.has(includeKey)
    ? workspaceIncludeUncommitted.get(includeKey)
    : pendingIncludeUncommitted;

  const patch: {
    memoryMode?: "enabled" | "disabled";
    useMemories?: boolean;
    includeUncommitted?: boolean;
    environmentName?: string;
  } = {};

  if (currentExt?.memoryMode === undefined) {
    if (pendingExt?.memoryMode) patch.memoryMode = pendingExt.memoryMode;
    else if (typeof override?.generateMemories === "boolean") {
      patch.memoryMode = override.generateMemories ? "enabled" : "disabled";
    }
  }
  if (currentExt?.useMemories === undefined) {
    if (typeof pendingExt?.useMemories === "boolean") patch.useMemories = pendingExt.useMemories;
    else if (typeof override?.useMemories === "boolean") patch.useMemories = override.useMemories;
  }
  if (currentExt?.includeUncommitted === undefined) {
    if (typeof pendingExt?.includeUncommitted === "boolean") patch.includeUncommitted = pendingExt.includeUncommitted;
    else if (hasInclude && typeof includeVal === "boolean") patch.includeUncommitted = includeVal;
  }
  if (!currentExt?.environmentName && pendingExt?.environmentName) {
    patch.environmentName = pendingExt.environmentName;
  }
  if (Object.keys(patch).length > 0) {
    setDraftExtendedOptions(draftId, patch);
  }
}

export function clearConsumedIncludeUncommitted(workspaceRoot?: string | null): void {
  workspaceIncludeUncommitted.delete(normalizeWorkspaceKey(workspaceRoot));
  pendingIncludeUncommitted = undefined;
}
