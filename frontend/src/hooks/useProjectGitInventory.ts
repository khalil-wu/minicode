import { useEffect, useRef, useState } from "react";
import { apiBase } from "../protocol/api";
import { fetchProjectGitInventory, isLocalProjectGitPath, type ProjectGitInventoryResponse, type ProjectGitOrigin } from "../protocol/project-git-inventory";
import { projectWorkspaceRoots } from "../lib/project-registry";
import { workspacePathComparisonKey, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { useAppStore } from "../stores";
import type { RecentWorkspaceProjection } from "../stores/types";

const STALE_MS = 5_000;
const MAX_CACHED_PROJECTS = 128;
interface CachedInventory {
  projectPath: string;
  data?: ProjectGitInventoryResponse;
  fetchedAt: number;
  pending?: Promise<ProjectGitInventoryResponse>;
  forceToken?: string;
}
const cache = new Map<string, CachedInventory>();
const focusVersions = new WeakMap<Event, number>();
let nextFocusVersion = 0;

export function invalidateProjectGitInventory(projectPath?: string): void {
  for (const [key, entry] of cache) {
    if (projectPath === undefined || workspaceRootsEqual(entry.projectPath, projectPath)) cache.delete(key);
  }
}

export interface ProjectGitRepository {
  root: string;
  commonDir: string;
  originUrl: string | null;
  workspaceRoots: string[];
}

/** Native r8w8: match actual requested dirs, then combine sources in one checkout. */
export function projectGitRepositories(roots: readonly string[], origins: readonly ProjectGitOrigin[]): ProjectGitRepository[] {
  const byDir = new Map(origins.map((origin) => [workspacePathComparisonKey(origin.dir), origin]));
  const byCheckout = new Map<string, ProjectGitRepository>();
  for (const source of roots) {
    const origin = byDir.get(workspacePathComparisonKey(source));
    if (!origin) continue;
    const key = workspacePathComparisonKey(origin.root);
    const previous = byCheckout.get(key);
    if (previous) previous.workspaceRoots.push(source);
    else byCheckout.set(key, { root: origin.root, commonDir: origin.common_dir, originUrl: origin.origin_url, workspaceRoots: [source] });
  }
  return [...byCheckout.values()];
}

const rootsMatch = (actual: readonly string[], expected: readonly string[]): boolean => actual.length === expected.length
  && actual.every((root) => expected.some((source) => workspaceRootsEqual(root, source)));

async function readInventory(key: string, projectPath: string, roots: readonly string[], forceRefresh: boolean, forceToken: string): Promise<ProjectGitInventoryResponse> {
  const existing = cache.get(key);
  const sameRequest = !forceRefresh || existing?.forceToken === forceToken;
  if (sameRequest && existing?.pending) return existing.pending;
  if (sameRequest && existing?.data && Date.now() - existing.fetchedAt < STALE_MS) return existing.data;
  const entry: CachedInventory = { projectPath, fetchedAt: 0, data: existing?.data, forceToken: forceRefresh ? forceToken : undefined };
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHED_PROJECTS) cache.delete(cache.keys().next().value!);
  const pending = fetchProjectGitInventory(projectPath, { forceRefresh }).then((data) => {
    if (!rootsMatch(data.workspace_roots, roots)) throw new Error("The registered project source folders changed during Git discovery.");
    if (cache.get(key) === entry) {
      entry.data = data;
      entry.fetchedAt = Date.now();
    }
    return data;
  }).finally(() => {
    if (entry.pending === pending) entry.pending = undefined;
  });
  entry.pending = pending;
  return pending;
}

export function useProjectGitInventory(project: RecentWorkspaceProjection | undefined) {
  const roots = project ? projectWorkspaceRoots(project) : [];
  const isLocalProject = Boolean(project && [project.path, ...roots].every(isLocalProjectGitPath));
  const projectPath = project?.path ?? "";
  const key = isLocalProject ? JSON.stringify([apiBase(), workspacePathComparisonKey(projectPath), roots.map(workspacePathComparisonKey).sort()]) : "";
  const connected = useAppStore((state) => state.isConnected);
  const fileTreeVersion = useAppStore((state) => state.fileTreeVersion);
  const gitOverviewVersion = useAppStore((state) => roots.some((root) => workspacePathWithin(root, state.gitOverviewInvalidation.workspaceRoot)
    || workspacePathWithin(state.gitOverviewInvalidation.workspaceRoot, root)) ? state.gitOverviewInvalidation.version : 0);
  const [refresh, setRefresh] = useState(0);
  const previous = useRef({ key, projectPath, gitOverviewVersion, refresh });
  const [snapshot, setSnapshot] = useState<{ key: string; data?: ProjectGitInventoryResponse; loading: boolean; error?: string }>({ key: "", loading: false });

  useEffect(() => {
    if (!key) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFocus = (event: Event) => {
      if (document.visibilityState === "hidden") return;
      if (timer) clearTimeout(timer);
      let version = focusVersions.get(event);
      if (version === undefined) {
        version = ++nextFocusVersion;
        focusVersions.set(event, version);
      }
      const focusVersion = version;
      timer = setTimeout(() => setRefresh(focusVersion), 150);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (timer) clearTimeout(timer);
    };
  }, [key]);

  useEffect(() => {
    let cancelled = false;
    const forceRefresh = previous.current.projectPath === projectPath && previous.current.key !== key
      || previous.current.key === key
      && (previous.current.gitOverviewVersion !== gitOverviewVersion || previous.current.refresh !== refresh);
    previous.current = { key, projectPath, gitOverviewVersion, refresh };
    if (!key) return;
    const data = cache.get(key)?.data ?? (snapshot.key === key ? snapshot.data : undefined);
    setSnapshot({ key, data, loading: !data });
    void readInventory(key, projectPath, roots, forceRefresh, `${gitOverviewVersion}:${refresh}`).then((result) => {
      if (!cancelled) setSnapshot({ key, data: result, loading: false });
    }).catch((error: unknown) => {
      if (!cancelled) setSnapshot({ key, data, loading: false, error: error instanceof Error ? error.message : String(error) });
    });
    return () => { cancelled = true; };
  }, [key, projectPath, connected, fileTreeVersion, gitOverviewVersion, refresh]);

  const current = snapshot.key === key ? snapshot : { key, data: cache.get(key)?.data, loading: Boolean(key), error: undefined };
  return {
    isLocalProject,
    gitRepos: key && current.data ? projectGitRepositories(roots, current.data.origins) : [],
    loading: current.loading,
    error: current.error,
    unavailableRoots: current.data?.unavailable_roots ?? [],
  };
}
