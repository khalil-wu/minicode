import { recordAppUndo } from "../composer/queued-message-undo";
import { getWebSocket } from "../hooks/useWebSocket";
import type { useI18n } from "../i18n";
import { pushToast } from "../overlays/ToastContainer";
import { normalizeSidebarSections, threadMetadataRequest, type SidebarSection } from "../protocol/thread-metadata";
import { useAppStore } from "../stores";
import { saveProject } from "./project-registry";
import { canonicalWorkspacePath } from "./workspace-display";
import { workspacePathComparisonKey } from "./workspace-path";

type FormatMessage = ReturnType<typeof useI18n>["formatMessage"];
const projectKey = (path: string) => workspacePathComparisonKey(canonicalWorkspacePath(path));

export function projectSectionPlacement(path: string, sections: readonly SidebarSection[]) {
  const identity = projectKey(path);
  for (const section of sections) {
    const index = section.item_keys.findIndex(key => key.startsWith("project:") && projectKey(key.slice(8)) === identity);
    if (index >= 0) return { section, nextKey: section.item_keys[index + 1] };
  }
  return null;
}

export function restoreProjectPlacement(origin: NonNullable<ReturnType<typeof projectSectionPlacement>>) {
  return {
    section_id: origin.section.id,
    ...(origin.nextKey ? { before_item_key: origin.nextKey } : { append: true }),
  };
}

// 49173 Sy5U.C queues only transitions on the same project, including undo.
const pending = new Map<string, Promise<void>>();
function transition(key: string, apply: () => Promise<void>) {
  const previous = pending.get(key);
  const task = previous ? previous.then(apply, apply) : apply();
  pending.set(key, task);
  return task.finally(() => { if (pending.get(key) === task) pending.delete(key); });
}

export function setProjectPinned(path: string, pinned: boolean, format: FormatMessage,
  placement?: ReturnType<typeof projectSectionPlacement>) {
  const session = getWebSocket()?.sessionId;
  const owner = `sidebar-project-pin:${projectKey(path)}`;
  const failure = format({ id: "sidebar.projectPin.saveError" });
  const assertSession = () => {
    if (getWebSocket()?.sessionId !== session) throw new Error(failure);
  };
  const current = () => useAppStore.getState().recentWorkspaces.find(entry => entry.path === path);
  const perform = async () => {
    assertSession();
    const project = current();
    if (!project || (project.pinned === true) === pinned) return;
    // The project index has no section list. Look it up only when pinning.
    if (pinned && placement === undefined && session) {
      const result = await threadMetadataRequest<{ sections: unknown }>("/sections", undefined, session);
      placement = projectSectionPlacement(path, normalizeSidebarSections(result.sections));
    }
    const origin = pinned && placement ? placement : null;
    const apply = async (forward: boolean) => {
      assertSession();
      if (!origin) {
        await saveProject({ path, pinned: forward ? pinned : !pinned });
        return;
      }
      const destination = forward ? { section_id: "pinned" } : restoreProjectPlacement(origin);
      await threadMetadataRequest("/sections/move", {
        method: "POST", body: JSON.stringify({ kind: "project", id: path, ...destination }),
      }, session);
    };
    await apply(true);
    assertSession();
    const restore = (forward: boolean) => transition(owner, async () => {
      const latest = current();
      if (!latest || (latest.pinned === true) !== (forward ? !pinned : pinned)) throw new Error(failure);
      try { await apply(forward); } catch { throw new Error(failure); }
    });
    recordAppUndo({
      ownerId: owner,
      expiresAfterMs: 60_000,
      switchToOwnerOnRestore: false,
      undoToast: format({ id: pinned ? "appUndo.projectUnpinned" : "appUndo.projectPinned" }),
      redoToast: format({ id: pinned ? "appUndo.projectPinned" : "appUndo.projectUnpinned" }),
      undo: () => restore(false),
      redo: () => restore(true),
    });
  };
  void transition(owner, perform).catch(() => pushToast(failure, "error"));
}
