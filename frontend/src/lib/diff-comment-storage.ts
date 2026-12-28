import { windowDraftWorkspaceKey } from "../stores/draft-window-owner";
import { normalizeWorkspaceRoot } from "./workspace-path";
import { cloneDiffComments, diffCommentKey, mergeDiffComments, type DiffComment, type DiffCommentDraft } from "./diff-comments";

const storagePrefix = "minicode.diff_comments.";

export interface DiffCommentState {
  comments: DiffComment[];
  drafts: Record<string, DiffCommentDraft>;
  revision: number;
}

interface Entry { raw: string | null; snapshot: DiffCommentState }
const entries = new Map<string, Entry>();
type DiffCommentListener = (changedScope?: string) => void;
const listeners = new Set<DiffCommentListener>();
const EMPTY_SNAPSHOT: DiffCommentState = Object.freeze({ comments: [], drafts: {}, revision: 0 });
const MAX_CACHED_SCOPES = 64;

let ephemeralScopes: ReadonlySet<string> = new Set();

// A draft and its eventual conversation have separate keys. Retire cached
// data on an ownership change without touching an existing saved record.
export function setEphemeralDiffCommentScopes(scopes: ReadonlySet<string>): void {
  let changed = false;
  for (const scope of entries.keys()) {
    if (ephemeralScopes.has(scope) !== scopes.has(scope)) {
      entries.delete(scope);
      changed = true;
    }
  }
  ephemeralScopes = scopes;
  if (changed) emit();
}

function readStorageRaw(scope: string): string | null {
  if (ephemeralScopes.has(scope)) return null;
  try {
    return localStorage.getItem(storagePrefix + scope);
  } catch {
    return null;
  }
}

function writeStorageRaw(scope: string, value: string | null): boolean {
  if (ephemeralScopes.has(scope)) return false;
  const key = storagePrefix + scope;
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function isValidDiffComment(value: unknown): value is DiffComment {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DiffComment>;
  if (candidate.type !== "comment") return false;
  if (!Array.isArray(candidate.content)) return false;
  if (!candidate.content.every(block => Boolean(
    block && typeof block === "object"
    && (block as { content_type?: unknown }).content_type === "text"
    && typeof (block as { text?: unknown }).text === "string",
  ))) return false;
  const pos = candidate.position;
  if (!pos || typeof pos !== "object") return false;
  return typeof pos.path === "string"
    && (pos.side === "left" || pos.side === "right")
    && typeof pos.line === "number"
    && Number.isFinite(pos.line);
}

function parseStoredComments(scope: string, raw: string | null): DiffComment[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      writeStorageRaw(scope, null);
      return [];
    }
    return parsed.filter(isValidDiffComment);
  } catch {
    writeStorageRaw(scope, null);
    return [];
  }
}

function setEntry(scope: string, entry: Entry): void {
  entries.delete(scope);
  if (entry.snapshot.comments.length === 0 && Object.keys(entry.snapshot.drafts).length === 0 && entry.raw === null) {
    return;
  }
  entries.set(scope, entry);
  while (entries.size > MAX_CACHED_SCOPES) {
    // Temporary feedback has no durable copy to re-read after eviction.
    const oldestKey = [...entries.keys()].find(key => !ephemeralScopes.has(key));
    if (oldestKey === undefined || oldestKey === scope) break;
    entries.delete(oldestKey);
  }
}

/** New chats share the existing window-owned workspace composer identity. */
export const getDiffCommentScope = (conversationId: string | null | undefined, workingDirectory: string): string =>
  conversationId || `workspace:${windowDraftWorkspaceKey(normalizeWorkspaceRoot(workingDirectory))}`;

function readEntry(scope: string): Entry {
  const raw = readStorageRaw(scope);
  const entry = entries.get(scope);
  if (entry && entry.raw === raw) return entry;
  if (!entry && raw === null) return { raw: null, snapshot: EMPTY_SNAPSHOT };
  const comments = parseStoredComments(scope, raw);
  const next: Entry = {
    raw: comments.length === 0 && raw !== null ? readStorageRaw(scope) : raw,
    snapshot: {
      comments,
      drafts: entry?.snapshot.drafts ?? {},
      revision: entry ? entry.snapshot.revision + 1 : 1,
    },
  };
  setEntry(scope, next);
  return next;
}

export const readDiffCommentState = (scope: string): DiffCommentState => readEntry(scope).snapshot;

// Keep pending reviews in the same durable record as their text. A separate
// in-memory key loses ownership on edit, window transfer or reload.
const composerSnapshots = new WeakMap<DiffCommentState, DiffCommentState>();
export function readComposerDiffCommentState(scope: string): DiffCommentState {
  const snapshot = readDiffCommentState(scope);
  const cached = composerSnapshots.get(snapshot);
  if (cached) return cached;
  const comments = snapshot.comments.filter(comment => !comment.pendingReview);
  const visible = comments.length === snapshot.comments.length ? snapshot : { ...snapshot, comments };
  composerSnapshots.set(snapshot, visible);
  return visible;
}

export function setComposerDiffComments(scope: string, comments: readonly DiffComment[]): void {
  setDiffComments(scope, current => [...current.filter(comment => comment.pendingReview), ...comments]);
}

const emit = (scope?: string) => { for (const listener of listeners) listener(scope); };

function onStorage(event: StorageEvent) {
  if (event.key !== null && !event.key.startsWith(storagePrefix)) return;
  let changed = false;
  if (event.key !== null) {
    const scope = event.key.slice(storagePrefix.length);
    const prev = entries.get(scope);
    const next = readEntry(scope);
    if (!prev || next !== prev) changed = true;
  } else {
    for (const [scope, entry] of [...entries.entries()]) {
      const next = readEntry(scope);
      if (next !== entry) changed = true;
    }
  }
  if (changed) emit(event.key?.slice(storagePrefix.length));
}

export function subscribeDiffComments(listener: DiffCommentListener): () => void {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function setDiffComments(scope: string, value: readonly DiffComment[] | ((comments: DiffComment[]) => readonly DiffComment[])): void {
  const entry = readEntry(scope);
  const comments = cloneDiffComments(typeof value === "function" ? value(entry.snapshot.comments) : value);
  const raw = comments.length === 0 || ephemeralScopes.has(scope) ? null : JSON.stringify(comments);
  const persisted = writeStorageRaw(scope, raw);
  const nextRaw = persisted ? raw : readStorageRaw(scope);
  setEntry(scope, { raw: nextRaw, snapshot: { ...entry.snapshot, comments, revision: entry.snapshot.revision + 1 } });
  emit(scope);
}

export function saveDiffComment(scope: string, comment: DiffComment, previous?: DiffComment): void {
  if (!previous) {
    setDiffComments(scope, comments => [...comments, comment]);
    return;
  }
  const key = diffCommentKey(previous);
  const { comments } = readDiffCommentState(scope);
  // A peer may have removed, edited or submitted this comment since the
  // editor opened. A stale save must not rewrite the peer's storage record.
  if (!comments.some(item => diffCommentKey(item) === key)) return;
  // The editor only owns the text. A peer can update the hunk or Git review
  // marker without changing the key while the editor is open.
  setDiffComments(scope, current => current.map(item =>
    diffCommentKey(item) === key ? { ...item, content: comment.content } : item));
}

export function removeDiffComment(scope: string, key: string): void {
  setDiffComments(scope, comments => comments.filter(comment => diffCommentKey(comment) !== key));
}

/** Delete only the submitted immutable snapshot; a later edit is a new key. */
export function clearSubmittedDiffComments(scope: string, submitted: readonly DiffComment[]): void {
  const keys = new Set(submitted.map(diffCommentKey));
  setDiffComments(scope, comments => comments.filter(comment => comment.pendingReview || !keys.has(diffCommentKey(comment))));
}

/** The composer owns the submitted draft token; this only merges its context. */
export function restoreSubmittedDiffComments(scope: string, submitted: readonly DiffComment[]): void {
  setDiffComments(scope, comments => mergeDiffComments(comments, submitted));
}

export function transferDiffComments(fromScope: string, toScope: string): void {
  if (fromScope === toScope) return;
  const fromState = readDiffCommentState(fromScope);
  const incomingComments = fromState.comments;
  const incomingDrafts = fromState.drafts;
  const hasDrafts = Object.keys(incomingDrafts).length > 0;
  if (incomingComments.length > 0) {
    setDiffComments(toScope, comments => mergeDiffComments(comments, incomingComments));
  }
  if (hasDrafts) {
    const targetEntry = readEntry(toScope);
    const mergedDrafts: Record<string, DiffCommentDraft> = { ...targetEntry.snapshot.drafts };
    for (const [key, draft] of Object.entries(incomingDrafts)) {
      if (!mergedDrafts[key]) {
        mergedDrafts[key] = { ...draft, position: { ...draft.position } };
      }
    }
    setEntry(toScope, {
      ...targetEntry,
      snapshot: { ...targetEntry.snapshot, drafts: mergedDrafts, revision: targetEntry.snapshot.revision + 1 },
    });
  }
  writeStorageRaw(fromScope, null);
  entries.delete(fromScope);
  emit(fromScope);
}

export function clearDiffCommentScope(scope: string): void {
  writeStorageRaw(scope, null);
  entries.delete(scope);
  emit(scope);
}

export function setDiffCommentDraft(scope: string, draft: DiffCommentDraft): void {
  const entry = readEntry(scope);
  const snapshot = { ...entry.snapshot, drafts: { ...entry.snapshot.drafts, [draft.key]: {
    ...draft, position: { ...draft.position },
  } }, revision: entry.snapshot.revision + 1 };
  setEntry(scope, { ...entry, snapshot });
  emit(scope);
}

export function removeDiffCommentDraft(scope: string, key: string): void {
  const entry = readEntry(scope);
  const { [key]: removed, ...drafts } = entry.snapshot.drafts;
  if (!removed) return;
  setEntry(scope, { ...entry, snapshot: { ...entry.snapshot, drafts, revision: entry.snapshot.revision + 1 } });
  emit(scope);
}

/** A reader host owns all of its source views, including currently hidden scopes. */
export function clearDiffReaderDrafts(readerOwnerId: string): void {
  let changed = false;
  for (const scope of [...entries.keys()]) {
    const entry = readEntry(scope);
    const drafts = Object.fromEntries(Object.entries(entry.snapshot.drafts)
      .filter(([, draft]) => !draft.ownerId.startsWith(`${readerOwnerId}::`)));
    if (Object.keys(drafts).length === Object.keys(entry.snapshot.drafts).length) continue;
    setEntry(scope, { ...entry, snapshot: { ...entry.snapshot, drafts, revision: entry.snapshot.revision + 1 } });
    changed = true;
  }
  if (changed) emit();
}
