import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { isAbsoluteWorkspacePath, normalizeWorkspacePath, workspaceRootsEqual } from "../lib/workspace-path";

export interface ProjectGitOrigin {
  dir: string;
  root: string;
  common_dir: string;
  origin_url: string | null;
}

export interface ProjectGitInventoryResponse {
  project_path: string;
  project_kind: "local";
  workspace_roots: string[];
  origins: ProjectGitOrigin[];
  unavailable_roots: string[];
}

/** Executor URIs belong to their executor service, never the local registry probe. */
export const isLocalProjectGitPath = (value: string): boolean => Boolean(value.trim()
  && (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) || /^[A-Za-z]:[\\/]/.test(value))
  && isAbsoluteWorkspacePath(normalizeWorkspacePath(value)));

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const localPaths = (value: unknown): value is string[] => Array.isArray(value)
  && value.every((path) => typeof path === "string" && isLocalProjectGitPath(path));

export async function fetchProjectGitInventory(
  projectPath: string,
  options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<ProjectGitInventoryResponse> {
  if (!isLocalProjectGitPath(projectPath)) throw new Error("Project Git inventory requires a local registered project.");
  const url = new URL("/api/projects/git-origins", apiBase());
  url.searchParams.set("project_path", projectPath);
  if (options.forceRefresh) url.searchParams.set("force_refresh", "true");
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal: options.signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  const value: unknown = await response.json();
  if (!record(value) || value.project_kind !== "local" || typeof value.project_path !== "string"
    || !workspaceRootsEqual(value.project_path, projectPath) || !localPaths(value.workspace_roots)
    || !localPaths(value.unavailable_roots) || !Array.isArray(value.origins)
    || !value.origins.every((origin) => record(origin) && typeof origin.dir === "string" && isLocalProjectGitPath(origin.dir)
      && typeof origin.root === "string" && isLocalProjectGitPath(origin.root)
      && typeof origin.common_dir === "string" && isLocalProjectGitPath(origin.common_dir)
      && (origin.origin_url === null || typeof origin.origin_url === "string"))) {
    throw new Error("Project Git inventory returned an invalid local project snapshot.");
  }
  return value as unknown as ProjectGitInventoryResponse;
}
