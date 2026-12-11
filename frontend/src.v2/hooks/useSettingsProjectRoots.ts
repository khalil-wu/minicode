import { useEffect, useState } from "react";
import { projectProjection, projectWorkspaceRoots, selectedWorkspaceProject } from "../lib/project-registry";
import { currentSettingsHost, settingsRequest } from "../protocol/settings-host";
import type { WorkspaceRecentProjectPayload } from "../protocol/workspace-types";
import { useAppStore } from "../stores";

// Codex VwOf -> ndjw.FM -> qj4H.P -> workspaceRoots.read -> projects manager.
// The existing project registry owns the roots; this hook only reads that owner.
export function settingsProjectRoots(roots: string[], preferredRoots: string[]): string[] {
  const preferred = new Set(preferredRoots);
  return [...preferred, ...Array.from(new Set(roots)).filter(root => !preferred.has(root)).sort((a, b) => a.localeCompare(b))];
}

export function useSettingsProjectRoots(hostId: string, active: boolean) {
  const recentProjects = useAppStore(state => state.recentWorkspaces);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const conversation = useAppStore(state => state.conversations.find(item => item.id === state.conversationId));
  const isWindowHost = hostId === currentSettingsHost().id;
  const registryRevision = isWindowHost
    ? JSON.stringify(recentProjects.map(project => [project.path, projectWorkspaceRoots(project)])) : "";
  const [snapshot, setSnapshot] = useState<{ hostId: string; projects?: WorkspaceRecentProjectPayload[]; loading: boolean; error: string }>({
    hostId, loading: active, error: "",
  });
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setSnapshot(previous => ({ hostId, projects: previous.hostId === hostId ? previous.projects : undefined, loading: true, error: "" }));
    void settingsRequest<{ projects: WorkspaceRecentProjectPayload[] }>(hostId, "read-projects", undefined, controller.signal).then(value => {
      if (!Array.isArray(value.projects) || value.projects.some(project => !project || typeof project.path !== "string"
        || !project.path.trim() || (project.source_folders !== undefined && (!Array.isArray(project.source_folders)
          || project.source_folders.some(root => typeof root !== "string" || !root.trim()))))) {
        throw new Error("Project roots are unavailable.");
      }
      if (!controller.signal.aborted) setSnapshot({ hostId, projects: value.projects, loading: false, error: "" });
    }).catch(reason => {
      if (!controller.signal.aborted) setSnapshot({ hostId, loading: false, error: String(reason) });
    });
    return () => controller.abort();
  }, [active, hostId, registryRevision]);
  if (snapshot.hostId !== hostId || !snapshot.projects) {
    return { roots: undefined, loading: active && (snapshot.hostId !== hostId || snapshot.loading), error: snapshot.hostId === hostId ? snapshot.error : "" };
  }
  const projects = snapshot.projects.map(projectProjection);
  const selected = isWindowHost ? selectedWorkspaceProject(projects, conversation?.projectId, workingDirectory) : undefined;
  return { roots: settingsProjectRoots(projects.flatMap(projectWorkspaceRoots), selected ? projectWorkspaceRoots(selected) : []),
    loading: snapshot.loading, error: snapshot.error };
}
