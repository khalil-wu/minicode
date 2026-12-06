import { useCallback, useEffect, useMemo, useState } from "react";

export interface ReviewViewedFile {
  path: string;
  oldPath?: string | null;
  status?: string;
  additions?: number | null;
  deletions?: number | null;
  patch?: string;
  revision?: string | null;
  oldOid?: string | null;
  newOid?: string | null;
}

export interface ReviewViewedScopeIdentity {
  hostId?: string | null;
  owner: string;
  scope: string;
  source?: string | null;
  baseBranch?: string | null;
  commitSha?: string | null;
  targetId?: string | null;
}

const MAX_VIEWED_SCOPES = 20;
const STORAGE_KEY = "minicode.review-viewed-files.v1";

const normalizeViewedPath = (path: string): string => path.replaceAll("\\", "/");

/**
 * Stable scope key bound only to host, review owner, and comparison identity.
 * Transient refresh counters, file-tree versions, and snapshot generations
 * must never appear here so unchanged files retain viewed progress on refresh.
 */
export function buildReviewViewedScopeKey(identity: ReviewViewedScopeIdentity): string {
  return JSON.stringify([
    (identity.hostId ?? "").trim(),
    identity.owner,
    identity.scope,
    identity.source ?? "",
    identity.baseBranch ?? "",
    identity.commitSha ?? "",
    identity.targetId ?? "",
  ]);
}

type PersistedScopes = Array<[string, Array<[string, string]>]>;

function readPersistedScopes(): Map<string, Map<string, string>> {
  const scopes = new Map<string, Map<string, string>>();
  if (typeof localStorage === "undefined") return scopes;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return scopes;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return scopes;
    for (const entry of parsed) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) continue;
      const files = new Map<string, string>();
      for (const pair of entry[1]) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
          files.set(pair[0], pair[1]);
        }
      }
      if (files.size > 0) scopes.set(entry[0], files);
    }
    while (scopes.size > MAX_VIEWED_SCOPES) {
      const oldest = scopes.keys().next().value;
      if (oldest === undefined) break;
      scopes.delete(oldest);
    }
  } catch {
    // Ignore storage read / JSON corruption errors.
  }
  return scopes;
}

function persistScopes(scopes: ReadonlyMap<string, ReadonlyMap<string, string>>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const serialized: PersistedScopes = [];
    for (const [scopeKey, files] of scopes) {
      if (files.size > 0) serialized.push([scopeKey, Array.from(files.entries())]);
    }
    if (serialized.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(serialized));
  } catch {
    // Ignore quota / privacy mode storage errors.
  }
}

const fnv1aHash = (input: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
};

/**
 * Deterministic fingerprint for a diff file entry. Binds viewed state to the
 * file's real diff revision, git object IDs, rename origin, patch content, and
 * line delta counts so refreshes of unchanged files keep viewed progress while
 * real diff updates invalidate it.
 */
export function diffFileViewedSignature(file: ReviewViewedFile): string {
  const patch = file.patch ?? "";
  const revision = (file.revision ?? "").trim();
  const oldOid = (file.oldOid ?? "").trim();
  const newOid = (file.newOid ?? "").trim();
  const oldPath = file.oldPath ? normalizeViewedPath(file.oldPath) : "";
  const body = `${revision}|${oldOid}|${newOid}|${oldPath}|${file.status ?? ""}|${file.additions ?? 0}|${file.deletions ?? 0}|${patch.length}|${patch}`;
  return `${fnv1aHash(body).toString(16)}:${patch.length}`;
}

export function pruneViewedMap(
  viewed: ReadonlyMap<string, string>,
  files: ReadonlyArray<ReviewViewedFile>,
): Map<string, string> {
  if (viewed.size === 0 || files.length === 0) return new Map();
  const currentSignatures = new Map<string, string>();
  for (const file of files) {
    currentSignatures.set(normalizeViewedPath(file.path), diffFileViewedSignature(file));
  }
  const next = new Map<string, string>();
  for (const [rawPath, signature] of viewed) {
    const path = normalizeViewedPath(rawPath);
    const current = currentSignatures.get(path);
    if (current !== undefined && current === signature) {
      next.set(path, signature);
    }
  }
  return next;
}

export function countViewedFiles(
  viewed: ReadonlyMap<string, string>,
  files: ReadonlyArray<ReviewViewedFile>,
): number {
  return pruneViewedMap(viewed, files).size;
}

export function useReviewViewed(scopeKey: string, files: ReadonlyArray<ReviewViewedFile>) {
  const [scopes, setScopes] = useState<Map<string, Map<string, string>>>(() => readPersistedScopes());

  useEffect(() => {
    setScopes((previous) => {
      const existing = previous.get(scopeKey);
      if (!existing) return previous;
      const keys = Array.from(previous.keys());
      if (keys[keys.length - 1] === scopeKey) return previous;
      const reordered = new Map(previous);
      reordered.delete(scopeKey);
      reordered.set(scopeKey, existing);
      persistScopes(reordered);
      return reordered;
    });
  }, [scopeKey]);

  const signatureByPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const file of files) {
      map.set(normalizeViewedPath(file.path), diffFileViewedSignature(file));
    }
    return map;
  }, [files]);

  const activeMap = useMemo(
    () => pruneViewedMap(scopes.get(scopeKey) ?? new Map(), files),
    [scopes, scopeKey, files],
  );

  const isViewed = useCallback((path: string) => activeMap.has(normalizeViewedPath(path)), [activeMap]);

  const toggleViewed = useCallback((rawPath: string): boolean => {
    const path = normalizeViewedPath(rawPath);
    const signature = signatureByPath.get(path);
    if (signature === undefined) return false;
    const nextViewed = !activeMap.has(path);
    setScopes((previous) => {
      const nextMap = pruneViewedMap(previous.get(scopeKey) ?? new Map(), files);
      if (nextViewed) {
        nextMap.set(path, signature);
      } else {
        nextMap.delete(path);
      }
      const nextScopes = new Map(previous);
      nextScopes.delete(scopeKey);
      if (nextMap.size > 0) {
        nextScopes.set(scopeKey, nextMap);
      }
      while (nextScopes.size > MAX_VIEWED_SCOPES) {
        const oldest = nextScopes.keys().next().value;
        if (oldest === undefined) break;
        nextScopes.delete(oldest);
      }
      persistScopes(nextScopes);
      return nextScopes;
    });
    return nextViewed;
  }, [activeMap, files, scopeKey, signatureByPath]);

  const clearViewed = useCallback(() => {
    setScopes((previous) => {
      const existing = previous.get(scopeKey);
      if (!existing || existing.size === 0) return previous;
      const nextScopes = new Map(previous);
      nextScopes.delete(scopeKey);
      persistScopes(nextScopes);
      return nextScopes;
    });
  }, [scopeKey]);

  return {
    isViewed,
    toggleViewed,
    clearViewed,
    viewedCount: activeMap.size,
    totalCount: files.length,
  };
}
