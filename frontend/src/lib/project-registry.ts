import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import type { WorkspaceRecentProjectPayload } from "../protocol/workspace-types";
import { useAppStore } from "../stores";
import type { ConversationMeta, RecentWorkspaceProjection } from "../stores/types";
import type { ProjectAppearance } from "./project-appearance";
import { canonicalWorkspacePath, workspaceDisplayName } from "./workspace-display";
import { workspaceRootsEqual } from "./workspace-path";

export const projectSourceFolders = (project: RecentWorkspaceProjection): string[] => project.sourceFolders ?? [project.path];
export const projectWorkspaceRoots = (project: RecentWorkspaceProjection): string[] => {
  const sources = projectSourceFolders(project);
  return sources.length ? sources : [project.managedWorkspaceRoot || project.path];
};
export const projectExecutionRoot = (project: RecentWorkspaceProjection): string => projectWorkspaceRoots(project)[0];
export const projectDisplayLabel = (project: RecentWorkspaceProjection | undefined, root = "") => {
  const path = project?.path || root;
  return project?.name?.trim() || (path ? workspaceDisplayName(canonicalWorkspacePath(path)) : "");
};

/** Move a selected source folder to index 0 while preserving all other sources in order. */
export const promotePrimarySourceFolder = (folders: readonly string[], target: string): string[] => {
  const chosen = folders.find((folder) => workspaceRootsEqual(folder, target));
  if (!chosen) return [...folders];
  return [chosen, ...folders.filter((folder) => !workspaceRootsEqual(folder, chosen))];
};
export const projectOwnsWorkspace = (project: RecentWorkspaceProjection, root: string): boolean => projectWorkspaceRoots(project).some(folder => workspaceRootsEqual(folder, root));
export const selectedWorkspaceProject = (
  projects: readonly RecentWorkspaceProjection[],
  projectId: string | null | undefined,
  workspaceRoot: string,
): RecentWorkspaceProjection | undefined => projects.find((project) => project.path === projectId)
  ?? (workspaceRoot ? projects.find((project) => projectOwnsWorkspace(project, workspaceRoot)) : undefined);
export const projectOwnsConversation = (project: RecentWorkspaceProjection, conversation: Pick<ConversationMeta, "projectId" | "worktreePath" | "workspaceRoot">): boolean => {
  if (conversation.projectId !== undefined && conversation.projectId !== null) {
    return workspaceRootsEqual(project.path, conversation.projectId);
  }
  const rawRoot = conversation.worktreePath || conversation.workspaceRoot || "";
  if (!rawRoot) return false;
  if (projectOwnsWorkspace(project, rawRoot)) return true;
  const canonical = canonicalWorkspacePath(rawRoot);
  return canonical !== rawRoot && projectOwnsWorkspace(project, canonical);
};

export const projectProjection = (project: WorkspaceRecentProjectPayload): RecentWorkspaceProjection => ({ path: project.path, name: project.name,
  projectType: project.project_type, lastOpened: project.last_opened,
  ...(project.source_folders !== undefined ? { sourceFolders: project.source_folders } : {}), ...(project.pinned !== undefined ? { pinned: project.pinned } : {}),
  ...(project.managed_workspace_root !== undefined ? { managedWorkspaceRoot: project.managed_workspace_root } : {}),
  ...(project.appearance !== undefined ? { appearance: project.appearance } : {}), ...(project.named !== undefined ? { named: project.named } : {}) });

export async function saveProject(project: { path?: string; name?: string; source_folders?: string[]; initialize_git_repository?: boolean; pinned?: boolean; appearance?: ProjectAppearance | null }) {
  const response = await fetchWithTimeout(new URL("/api/projects", apiBase()), { method: project.path ? "PATCH" : "POST",
    headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(project) });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  const payload = await response.json() as { projects: WorkspaceRecentProjectPayload[]; project: WorkspaceRecentProjectPayload };
  useAppStore.getState().setRecentWorkspaces(payload.projects.map(projectProjection));
  return projectProjection(payload.project);
}
