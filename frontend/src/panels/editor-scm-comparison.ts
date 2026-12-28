import { ApiError } from "../protocol/api";
import { readWorkspaceGitEditorText, type WorkspaceGitEditorText } from "../protocol/file-workspace";
import type { WorkspaceRequestOwner } from "../protocol/workspace-owner";
import type { WorkspaceGitRefreshOwner } from "../lib/refresh-workspace-git-snapshot";

export type EditorScmSection = "staged" | "working" | "untracked";

export interface EditorScmOpenRequest {
  path: string;
  section: EditorScmSection;
  workspaceRoot: string;
  timestamp: number;
  owner: WorkspaceGitRefreshOwner;
}

export type EditorScmRequestWindow = Window & { __minicodePendingGitDiff?: EditorScmOpenRequest };

export function editorScmOwnerKey(owner?: WorkspaceRequestOwner): string {
  return JSON.stringify(owner ? [owner.session_id, owner.conversation_id, owner.environment_id ?? "", owner.path_uri ?? ""] : null);
}

export interface EditorScmComparison {
  original: string;
  modified?: string;
  editable: boolean;
}

/** A missing comparison row permits an index/HEAD fallback; unavailable content does not. */
function missingComparison(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.message.startsWith("File is not part of the selected comparison:");
}

export async function readEditorScmComparison(path: string, root: string, section: EditorScmSection,
  owner?: WorkspaceRequestOwner, encoding?: string, signal?: AbortSignal): Promise<EditorScmComparison> {
  const read = (source: "staged" | "unstaged" | "head", side: "old" | "new"): Promise<WorkspaceGitEditorText> =>
    readWorkspaceGitEditorText(path, root, source, side, owner, encoding, signal);
  if (section === "staged") {
    const [original, modified] = await Promise.all([read("staged", "old"), read("staged", "new")]);
    return { original: original.content, modified: modified.content, editable: false };
  }
  if (section === "untracked") return { original: "", editable: true };
  try {
    return { original: (await read("unstaged", "old")).content, editable: true };
  } catch (error) {
    if (!missingComparison(error)) throw error;
  }
  try {
    return { original: (await read("staged", "new")).content, editable: true };
  } catch (error) {
    if (!missingComparison(error)) throw error;
  }
  return { original: (await read("head", "old")).content, editable: true };
}
