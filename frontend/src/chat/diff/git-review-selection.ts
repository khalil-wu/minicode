import { useEffect, useSyncExternalStore } from "react";
import type { GitDiffSource } from "../../stores/types";
import { workspaceRootsEqual } from "../../lib/workspace-path";

export interface ReviewSelection {
  source: GitDiffSource | "last-turn";
  baseBranch?: string;
  commitSha?: string;
}
export type ReviewScope = "review" | "history" | "git";
const key = "last-explicit-review-diff-filter";
const PERSISTED_REVIEW_SOURCES = new Set<ReviewSelection["source"]>([
  "branch",
  "uncommitted",
  "unstaged",
  "staged",
  "last-turn",
]);
const owners = new Map<string, { cwd: string; selection: ReviewSelection; scope?: ReviewScope }>();
const listeners = new Set<() => void>();
let revision = 0;
const notify = () => { revision++; listeners.forEach(listener => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function readPersistedSource(): ReviewSelection["source"] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return "branch";
    const parsed = JSON.parse(raw);
    if (typeof parsed === "string" && PERSISTED_REVIEW_SOURCES.has(parsed as ReviewSelection["source"])) {
      return parsed as ReviewSelection["source"];
    }
  } catch {
    // Corrupted JSON or restricted storage environment must fall back safely.
  }
  return "branch";
}

function save(owner: string, cwd: string, selection: ReviewSelection, scope?: ReviewScope) {
  const previous = owners.get(owner);
  owners.delete(owner);
  owners.set(owner, { cwd, selection, scope: scope ?? (previous && workspaceRootsEqual(previous.cwd, cwd) ? previous.scope : undefined) });
  if (owners.size > 20) owners.delete(owners.keys().next().value!);
  notify();
}

export function clearGitReviewSelection(owner: string) { owners.delete(owner); notify(); }

function readSelection(owner: string, cwd: string): ReviewSelection {
  const stored = owners.get(owner);
  if (stored && workspaceRootsEqual(stored.cwd, cwd)) {
    if (stored.selection.source === "commit" && !stored.selection.commitSha) {
      return { source: readPersistedSource() };
    }
    return stored.selection;
  }
  // Never carry a thread/repo-scoped "commit" selection across a cwd change without its commitSha.
  const preservedSource =
    stored?.selection.source
    && stored.selection.source !== "commit"
    && PERSISTED_REVIEW_SOURCES.has(stored.selection.source)
      ? stored.selection.source
      : readPersistedSource();
  return { source: preservedSource };
}

/** Review, history and Git use the same owner scope when opening file search. */
export function useGitReviewScope(owner: string, cwd: string, defaultScope: ReviewScope) {
  useSyncExternalStore(subscribe, () => revision);
  const stored = owners.get(owner);
  const scope = stored && workspaceRootsEqual(stored.cwd, cwd) ? stored.scope ?? defaultScope : defaultScope;
  const update = (next: ReviewScope | ((current: ReviewScope) => ReviewScope)) => {
    const value = typeof next === "function" ? next(scope) : next;
    const current = owners.get(owner);
    if (current?.scope === value && workspaceRootsEqual(current.cwd, cwd)) return;
    save(owner, cwd, readSelection(owner, cwd), value);
  };
  return [scope, update] as const;
}

/** Per-owner selections retain twenty owners; only the explicit source preference is global. */
export function useGitReviewSelection(owner: string, cwd: string) {
  useSyncExternalStore(subscribe, () => revision);
  const stored = owners.get(owner);
  const selection = readSelection(owner, cwd);
  useEffect(() => {
    if (stored && !workspaceRootsEqual(stored.cwd, cwd)) save(owner, cwd, selection);
  }, [owner, cwd]);
  const update = (next: ReviewSelection | ((current: ReviewSelection) => ReviewSelection), explicitSource = false) => {
    const value = typeof next === "function" ? next(selection) : next;
    // A selected commit belongs to its thread scope, never the global preference.
    if (explicitSource && value.source !== "commit" && PERSISTED_REVIEW_SOURCES.has(value.source)) {
      try {
        localStorage.setItem(key, JSON.stringify(value.source));
      } catch {
        // Storage quota/security error must not block in-memory selection updates.
      }
    }
    save(owner, cwd, value);
  };
  return [selection, update] as const;
}
