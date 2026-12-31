import { useI18n, formatSourceMessage, getAppLocale } from "../i18n";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { workspaceDisplayName } from "../lib/workspace-display";
import { desktop } from "../desktop/runtime";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import type { RecentWorkspaceProjection } from "../stores/types";
import { showFolderTrustDialog } from "./FolderTrustDialog";

export function useConfirmRemoveProject() {
  const { formatMessage } = useI18n();
  return async (project: RecentWorkspaceProjection) => {
    const { path } = project;
    // ChatGPT 26.1218.102019 (49173), 509236 H6pI: sidebarElectron.removeProject.dialog.*
    const projectLabel = project.name || workspaceDisplayName(project.path);
    return showConfirm({
      title: formatMessage({ id: "sidebarElectron.removeProject.dialog.title", defaultMessage: "Remove {projectLabel}?" }, { projectLabel }),
      message: formatMessage({ id: "sidebarElectron.removeProject.dialog.description.local", defaultMessage: "This only removes the project from the app. Files on your computer and existing chats won't be deleted." }),
      confirmLabel: formatMessage({ id: "sidebarElectron.removeProject.dialog.confirm.local", defaultMessage: "Remove project" }),
      pendingLabel: formatMessage({ id: "sidebarElectron.removeProject.removing", defaultMessage: "Removing…" }),
      danger: true,
      onConfirm: async () => {
        try {
          const result = await sendClientCommandAwaitResult({ type: "workspace.recent.remove", path }, "workspace.recent.remove");
          if (!commandResultSucceeded(result)) throw new Error(result.message);
        } catch (reason) {
          const detail = String(reason instanceof Error ? reason.message : reason).replace(/^Error:\s*/, "");
          const message = formatMessage({ id: "sidebarElectron.removeProject.error", defaultMessage: "Failed to remove {projectLabel}" }, { projectLabel });
          pushToast(detail ? `${message}: ${detail}` : message, "error");
          return false;
        }
      },
    });
  };
}

type TrustState = { path: string; trustLevel: "trusted" | "untrusted" | null; trusted: boolean };

async function readSourceState(folder: string): Promise<TrustState> {
  const url = new URL("/api/workspace/trust-state", apiBase());
  url.searchParams.set("path", folder);
  const response = await fetchWithTimeout(url, { headers: authHeaders() });
  if (!response.ok) throw new Error(response.statusText);
  const state = await response.json() as TrustState;
  if (!state.path || typeof state.trusted !== "boolean" || ![null, "trusted", "untrusted"].includes(state.trustLevel)) {
    throw new Error(formatSourceMessage(getAppLocale(), { id: "projectSetup.cloudFolders.readError" }));
  }
  return state;
}

// Desktop 49173 eOH.confirm waits for both groups before writing any grant.
export async function confirmProjectSourceFolders(folders: string[]): Promise<boolean> {
  const unknown = new Set<string>();
  const restricted = new Set<string>();
  for (const folder of new Set(folders)) {
    const state = await readSourceState(folder);
    if (state.trustLevel === "untrusted") restricted.add(state.path);
    else if (!state.trusted) unknown.add(state.path);
  }
  if (unknown.size && await showFolderTrustDialog({ folders: [...unknown], explicitlyUntrusted: false }) !== "trust") return false;
  if (restricted.size && await showFolderTrustDialog({ folders: [...restricted], explicitlyUntrusted: true }) !== "restricted") return false;
  if (unknown.size && !await desktop()?.projectSources?.confirm([...unknown])) {
    throw new Error(formatSourceMessage(getAppLocale(), { id: "onboarding.workspace.consentError" }));
  }
  return true;
}
