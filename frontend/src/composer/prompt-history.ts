import { canonicalWorkspacePath } from "../lib/workspace-display";
import { normalizeWorkspaceRoot } from "../lib/workspace-path";
import { safeJsonParse } from "../lib/safe-parse";
import type { RichComposerDocument } from "./rich-composer-document";

export const PROMPT_HISTORY_STORAGE_KEY = "minicode.prompt-history.v2";
const LEGACY_STORAGE_PREFIX = "minicode.prompt-history.v1:";
export const PROMPT_HISTORY_LIMIT = 100;
export const PROMPT_HISTORY_MAX_SCOPES = 100;

export type PromptHistoryScope =
  | string
  | null
  | undefined
  | { conversationId?: string | null; workspaceRoot?: string | null };

export interface PromptHistoryEntry {
  text: string;
  document?: RichComposerDocument;
}

export interface AppendPromptHistoryOptions {
  document?: RichComposerDocument;
}

type PromptHistoryStoreMap = Record<string, PromptHistoryEntry[]>;

const storage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

export const promptHistoryWorkspaceKey = (workspaceRoot: string | null | undefined): string => {
  const canonical = canonicalWorkspacePath(workspaceRoot);
  const normalized = normalizeWorkspaceRoot(canonical);
  return normalized || "global";
};

export const promptHistoryScopeKey = (scope: PromptHistoryScope): string => {
  if (scope && typeof scope === "object") {
    const conversationId = String(scope.conversationId || "").trim();
    if (conversationId) return `conv:${conversationId}`;
    return promptHistoryWorkspaceKey(scope.workspaceRoot);
  }
  return promptHistoryWorkspaceKey(scope);
};

const isRichComposerDocument = (value: unknown): value is RichComposerDocument =>
  Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof (value as RichComposerDocument).markdown === "string"
    && (value as RichComposerDocument).document
    && typeof (value as RichComposerDocument).document === "object",
  );

const sanitizeRichDocument = (doc?: RichComposerDocument): RichComposerDocument | undefined => {
  if (!isRichComposerDocument(doc)) return undefined;
  return {
    markdown: doc.markdown,
    document: doc.document,
    ...(doc.sourceRichDocument ? { sourceRichDocument: doc.sourceRichDocument } : {}),
    ...(doc.plainTextMode !== undefined ? { plainTextMode: doc.plainTextMode } : {}),
  };
};

const normalizeEntries = (raw: unknown): PromptHistoryEntry[] => {
  if (!Array.isArray(raw)) return [];
  const entries: PromptHistoryEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let text = "";
    let document: RichComposerDocument | undefined;
    if (typeof item === "string") {
      text = item.trim();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const candidate = item as { text?: unknown; document?: unknown };
      if (typeof candidate.text === "string") {
        text = candidate.text.trim();
        document = sanitizeRichDocument(candidate.document as RichComposerDocument | undefined);
      }
    }
    if (!text || seen.has(text)) continue;
    seen.add(text);
    entries.push(document ? { text, document } : { text });
    if (entries.length >= PROMPT_HISTORY_LIMIT) break;
  }
  return entries;
};

const pruneLruScopes = (store: PromptHistoryStoreMap): PromptHistoryStoreMap => {
  const nonGlobalKeys = Object.keys(store).filter((key) => key !== "global");
  if (nonGlobalKeys.length <= PROMPT_HISTORY_MAX_SCOPES) return store;
  const evictCount = nonGlobalKeys.length - PROMPT_HISTORY_MAX_SCOPES;
  for (const key of nonGlobalKeys.slice(0, evictCount)) {
    delete store[key];
  }
  return store;
};

const readStore = (target: Storage): PromptHistoryStoreMap => {
  const store: PromptHistoryStoreMap = {};
  const raw = target.getItem(PROMPT_HISTORY_STORAGE_KEY);
  if (raw) {
    const parsed = safeJsonParse<unknown>(raw, null);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [scopeKey, entries] of Object.entries(parsed as Record<string, unknown>)) {
        const normalized = normalizeEntries(entries);
        if (normalized.length > 0) store[scopeKey] = normalized;
      }
    }
  }
  const legacyKeys: string[] = [];
  for (let index = 0; index < target.length; index += 1) {
    const key = target.key(index);
    if (key && key.startsWith(LEGACY_STORAGE_PREFIX)) {
      legacyKeys.push(key);
    }
  }
  if (legacyKeys.length > 0) {
    for (const legacyKey of legacyKeys) {
      const scopeKey = legacyKey.slice(LEGACY_STORAGE_PREFIX.length);
      if (scopeKey && !store[scopeKey]) {
        const parsed = safeJsonParse<unknown>(target.getItem(legacyKey) || "[]", []);
        const normalized = normalizeEntries(parsed);
        if (normalized.length > 0) store[scopeKey] = normalized;
      }
      try {
        target.removeItem(legacyKey);
      } catch {
        // Ignore restricted storage cleanup errors.
      }
    }
    pruneLruScopes(store);
    try {
      target.setItem(PROMPT_HISTORY_STORAGE_KEY, JSON.stringify(store));
    } catch {
      // Ignore quota errors during migration.
    }
  }
  return store;
};

const writeStore = (target: Storage, store: PromptHistoryStoreMap): void => {
  pruneLruScopes(store);
  try {
    if (Object.keys(store).length === 0) {
      target.removeItem(PROMPT_HISTORY_STORAGE_KEY);
    } else {
      target.setItem(PROMPT_HISTORY_STORAGE_KEY, JSON.stringify(store));
    }
  } catch {
    // History is a convenience. Sending must never fail because storage is unavailable.
  }
};

export const readPromptHistoryEntries = (scope: PromptHistoryScope): PromptHistoryEntry[] => {
  const target = storage();
  if (!target) return [];
  try {
    const store = readStore(target);
    return store[promptHistoryScopeKey(scope)] ?? [];
  } catch {
    return [];
  }
};

export const readPromptHistory = (scope: PromptHistoryScope): string[] =>
  readPromptHistoryEntries(scope).map((entry) => entry.text);

export const appendPromptHistory = (
  scope: PromptHistoryScope,
  prompt: string,
  options?: AppendPromptHistoryOptions,
): string[] => {
  const value = prompt.trim();
  if (!value) return readPromptHistory(scope);
  const target = storage();
  const document = sanitizeRichDocument(options?.document);
  const entry: PromptHistoryEntry = document ? { text: value, document } : { text: value };
  if (!target) return [value];
  try {
    const store = readStore(target);
    const scopeKey = promptHistoryScopeKey(scope);
    const existing = store[scopeKey] ?? [];
    const next = [entry, ...existing.filter((item) => item.text !== value)].slice(0, PROMPT_HISTORY_LIMIT);
    // Delete then re-insert to move this scope to the most-recently-used tail.
    delete store[scopeKey];
    store[scopeKey] = next;
    writeStore(target, store);
    return next.map((item) => item.text);
  } catch {
    return [value];
  }
};

export const clearPromptHistory = (scope: PromptHistoryScope): void => {
  const target = storage();
  if (!target) return;
  try {
    const store = readStore(target);
    const scopeKey = promptHistoryScopeKey(scope);
    if (Object.prototype.hasOwnProperty.call(store, scopeKey)) {
      delete store[scopeKey];
      writeStore(target, store);
    }
  } catch {
    // Ignore restricted or full storage.
  }
};
