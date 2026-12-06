import type { Translate } from "../i18n";
import { useAppStore } from "../stores";
import type { EditorTab } from "../stores/types";
import {
  editorPathsEqual,
  editorStateForWorkspace,
  mergeRestoredEditorTabs,
  restoreWorkspaceEditorDrafts,
} from "../stores/shared-helpers";
import { compareWriteWorkspaceFile } from "../protocol/workspace";
import {
  workspaceFileOwner,
  workspaceRequestOwner,
  workspaceViewRoot,
  type WorkspaceRequestOwner,
} from "../protocol/workspace-owner";
import { registeredSettingsEditorOwner } from "../desktop/runtime";
import { workspaceRootsEqual } from "./workspace-path";
import { isPreviewableMediaPath } from "./media-types";
import { pushToast } from "../overlays/ToastContainer";

export interface CloseEditorTabEventDetail {
  path?: string;
  allowPinned?: boolean;
  expectedId?: string;
  handled?: boolean;
  result?: Promise<boolean>;
}

const fallbackPendingCloseTabs = new Map<string, Promise<boolean>>();

const basename = (path: string): string => {
  const clean = path.replace(/[\\/]+$/, "");
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return index >= 0 ? clean.slice(index + 1) : clean;
};

const resolveFallbackWorkspaceOwner = (
  tabOwner: WorkspaceRequestOwner | undefined,
  path: string,
  workspaceRoot: string,
): WorkspaceRequestOwner | undefined => {
  const registeredOwner = registeredSettingsEditorOwner(path, workspaceRoot);
  if (registeredOwner) return registeredOwner;
  if (!tabOwner || tabOwner.conversation_id === "") return tabOwner;
  const currentOwner = workspaceRequestOwner();
  if (!currentOwner || !workspaceRootsEqual(workspaceViewRoot(), workspaceRoot)) return tabOwner;
  const conversation = useAppStore.getState().conversations.find((item) => item.id === currentOwner.conversation_id);
  const convRoot = conversation?.executionCwd || conversation?.worktreePath || conversation?.workspaceRoot;
  if (convRoot && !workspaceRootsEqual(convRoot, workspaceRoot)) return tabOwner;
  return {
    ...tabOwner,
    session_id: currentOwner.session_id,
    conversation_id: currentOwner.conversation_id,
  };
};

type SaveOutcome = { path: string; status: "saved" | "conflict" | "failed" | "ignored" };

const saveTabFallback = async (
  tab: EditorTab,
  saveWorkspace: string,
  tr: Translate,
): Promise<SaveOutcome> => {
  const savePath = tab.path;
  const saveContent = tab.content;
  const saveOriginal = tab.original;
  const expectedHash = tab.contentHash ?? "";
  const saveOwner = resolveFallbackWorkspaceOwner(tab.workspaceOwner, savePath, saveWorkspace);
  try {
    const result = await compareWriteWorkspaceFile(savePath, expectedHash, saveContent, saveWorkspace, saveOwner);
    const state = useAppStore.getState();
    const workspace = workspaceRootsEqual(state.workingDirectory, saveWorkspace)
      ? state
      : editorStateForWorkspace(saveWorkspace);
    const currentTab = workspace.editorTabs.find((candidate) => candidate.id === tab.id);
    if (!currentTab || currentTab.original !== saveOriginal || (currentTab.contentHash ?? "") !== expectedHash) {
      return { path: currentTab?.path ?? savePath, status: "ignored" };
    }
    const currentOwner = resolveFallbackWorkspaceOwner(currentTab.workspaceOwner, currentTab.path, saveWorkspace);
    if (
      saveOwner?.session_id !== currentOwner?.session_id
      || saveOwner?.conversation_id !== currentOwner?.conversation_id
      || saveOwner?.environment_id !== currentOwner?.environment_id
    ) {
      return { path: currentTab.path, status: "ignored" };
    }
    const pathRenamed = !editorPathsEqual(currentTab.path, savePath, saveWorkspace);
    const ownerUriMoved = Boolean(
      saveOwner?.path_uri
      && currentOwner?.path_uri
      && saveOwner.path_uri !== currentOwner.path_uri,
    );
    const currentPath = currentTab.path;
    if (result.ok) {
      const nextSavedOwner = (pathRenamed || ownerUriMoved)
        ? (registeredSettingsEditorOwner(currentPath, saveWorkspace) ?? currentTab.workspaceOwner)
        : (registeredSettingsEditorOwner(currentPath, saveWorkspace) ?? workspaceFileOwner(result.file));
      state.markTabSaved(
        currentPath,
        saveContent,
        result.file.content_hash,
        result.file.size_bytes ?? result.file.size,
        saveWorkspace,
        nextSavedOwner,
      );
      return { path: currentPath, status: "saved" };
    }
    if (result.conflict) {
      state.markTabExternalChanged(currentPath, { workspaceRoot: saveWorkspace });
      return { path: currentPath, status: "conflict" };
    }
    return { path: currentPath, status: "failed" };
  } catch {
    return { path: savePath, status: "failed" };
  }
};

/**
 * Route an editor tab close through EditorPanel's canonical dirty/recovery confirmation
 * flow when mounted, falling back to the identical confirmation + guarded save flow when
 * EditorPanel is unmounted (e.g., closing from FileTree's Open Editors list while in chat view).
 */
export function requestCloseEditorTab(
  path: string,
  options: {
    workingDirectory: string;
    allowPinned?: boolean;
    expectedId?: string;
    tr: Translate;
  },
): Promise<boolean> {
  const { workingDirectory, allowPinned = false, expectedId, tr } = options;
  if (typeof window !== "undefined") {
    const detail: CloseEditorTabEventDetail = {
      path,
      allowPinned,
      expectedId,
      handled: false,
    };
    window.dispatchEvent(new CustomEvent<CloseEditorTabEventDetail>("editor:close-tab", { detail }));
    if (detail.handled && detail.result) {
      return detail.result;
    }
  }

  const state = useAppStore.getState();
  if (!workspaceRootsEqual(state.workingDirectory, workingDirectory)) return Promise.resolve(false);
  const initialTab = state.editorTabs.find((tab) => editorPathsEqual(tab.path, path, workingDirectory));
  if (!initialTab) return Promise.resolve(true);
  if ((expectedId && initialTab.id !== expectedId) || (initialTab.pinned && !allowPinned)) {
    return Promise.resolve(false);
  }
  if (!initialTab.recoveryPending && initialTab.content === initialTab.original) {
    state.closeEditorTab(initialTab.path);
    return Promise.resolve(true);
  }
  const pending = fallbackPendingCloseTabs.get(initialTab.id);
  if (pending) return pending;

  const closeConversationId = state.conversationId;
  const runtimeOwner = workspaceRequestOwner();
  const closeScopeIsCurrent = () => {
    const current = useAppStore.getState();
    const currentOwner = workspaceRequestOwner();
    return workspaceRootsEqual(current.workingDirectory, workingDirectory)
      && current.conversationId === closeConversationId
      && currentOwner?.session_id === runtimeOwner?.session_id
      && currentOwner?.conversation_id === runtimeOwner?.conversation_id;
  };

  const request = (async (): Promise<boolean> => {
    if (initialTab.recoveryPending) {
      let restored: EditorTab[];
      try {
        restored = await restoreWorkspaceEditorDrafts(workingDirectory);
      } catch {
        return false;
      }
      if (!closeScopeIsCurrent()) return false;
      const current = useAppStore.getState();
      if (!current.editorTabs.some((tab) => tab.id === initialTab.id && editorPathsEqual(tab.path, path, workingDirectory))) {
        return false;
      }
      useAppStore.setState((next) => ({
        editorTabs: mergeRestoredEditorTabs(next.editorTabs, restored, workingDirectory),
      }));
    }

    const tab = useAppStore.getState().editorTabs.find((candidate) => candidate.id === initialTab.id);
    if (!tab || !closeScopeIsCurrent() || (tab.pinned && !allowPinned)) return false;

    if (tab.content !== tab.original) {
      const canSave = !tab.readOnly && !tab.loading && !tab.error && !tab.largeFile && !isPreviewableMediaPath(tab.path);
      const { showChoice, showConfirm } = await import("../overlays/DialogService");
      const choice = canSave
        ? await showChoice({
          title: tr("要保存对 {v0} 的更改吗？", { v0: basename(tab.path) }),
          message: tr("如果不保存，更改将丢失。"),
          confirmLabel: tr("保存"),
          cancelLabel: tr("放弃"),
          dismissLabel: tr("取消"),
          initialFocus: "dismiss",
        })
        : (await showConfirm({
          title: tr("放弃更改"),
          message: tr("确定放弃对 {v0} 的更改吗？", { v0: basename(tab.path) }),
          confirmLabel: tr("放弃"),
          danger: true,
        }) ? false : null);
      if (choice !== true && choice !== false) return false;
      const current = useAppStore.getState();
      if (!closeScopeIsCurrent() || !current.editorTabs.includes(tab) || (tab.pinned && !allowPinned)) {
        return false;
      }
      if (choice === true) {
        const result = await saveTabFallback(tab, workingDirectory, tr);
        const afterSave = useAppStore.getState();
        const savedTab = afterSave.editorTabs.find((candidate) => candidate.id === tab.id);
        if (
          !closeScopeIsCurrent()
          || result.status !== "saved"
          || !savedTab
          || !editorPathsEqual(savedTab.path, result.path, workingDirectory)
          || savedTab.content !== savedTab.original
          || (savedTab.pinned && !allowPinned)
        ) {
          if (closeScopeIsCurrent()) {
            if (result.status === "conflict") {
              pushToast(tr("{v0} 已在磁盘上更改。为避免覆盖，已跳过保存。", { v0: basename(tab.path) }), "warning", 4200);
            } else if (result.status === "failed") {
              pushToast(tr("保存失败：{v0}", { v0: basename(tab.path) }), "error", 3500);
            }
          }
          return false;
        }
        afterSave.closeEditorTab(savedTab.path);
        return true;
      }
    }

    useAppStore.getState().closeEditorTab(tab.path);
    return true;
  })().finally(() => {
    fallbackPendingCloseTabs.delete(initialTab.id);
  });

  fallbackPendingCloseTabs.set(initialTab.id, request);
  return request;
}
