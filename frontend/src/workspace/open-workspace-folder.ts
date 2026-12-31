import { desktop, isDesktop, pickWorkspaceDirectory, type VSCodeFolderSelection } from "../desktop/runtime";
import { showPrompt } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { toBackendPermissionMode } from "../protocol/permissions";
import { isAbsoluteWorkspacePath, normalizeWorkspacePath, workspaceRootsEqual } from "../lib/workspace-path";
import { showFolderTrustDialog } from "./FolderTrustDialog";
import { translateApp } from "../i18n";

/** Close Workspace selects the existing projectless draft owner. The old
 * conversation, root and authored input stay in their current snapshot stores. */
export const activateEmptyWorkspace = (current: () => boolean): string | null => {
  if (!current()) return null;
  const state = useAppStore.getState();
  const id = state.startConversationDraft({ bindWorkspace: false, appMode: "code" });
  // A saved projectless draft can have last been used in Cowork. The normal
  // mode consumer updates that same draft instead of replacing its body.
  const selected = useAppStore.getState();
  if (selected.activeConversationDraftId !== id || selected.conversationId !== null || selected.workingDirectory !== "") return null;
  selected.setAppMode("code");
  return id;
};

export const openWorkspaceFolder = async (mode: "code" | "cowork" = "code"): Promise<string | null> => {
  try {
    const workspacePath = isDesktop()
      ? await pickWorkspaceDirectory()
      : await showPrompt({
        title: translateApp("打开项目"),
        message: translateApp("输入后端所在电脑上、已在桌面端授权的项目文件夹绝对路径。浏览器不会上传本机文件。"),
        placeholder: translateApp("例如 C:\\Projects\\my-app 或 /home/user/my-app"),
        defaultValue: useAppStore.getState().workingDirectory || "",
        confirmLabel: translateApp("打开项目"),
      });
    if (!workspacePath?.trim()) return null;
    return activateWorkspaceFolder(workspacePath.trim(), mode);
  } catch (error) {
    pushToast(error instanceof Error ? error.message : translateApp("无法打开项目选择器。"), "error", 5000);
    return null;
  }
};

export const activateWorkspaceFolder = async (
  workspacePath: string,
  mode: "code" | "cowork" = "code",
  onActivated?: () => void,
  retriedAfterTrust = false,
  current: () => boolean = () => true,
  sourceFolder?: VSCodeFolderSelection,
): Promise<string | null> => {
  try {
    if (!current()) return null;
    const result = await sendClientCommandAwaitResult(
      { type: "workspace.set", path: workspacePath, permission_mode: toBackendPermissionMode(useAppStore.getState().permissionMode) },
      "workspace.set",
    );
    // The source navigation owner can disappear while the existing command or
    // trust dialog is pending. It must not grant trust or retry for a new task.
    if (!current()) return null;
    if (!commandResultSucceeded(result)) {
      if (result.data?.error_code === "workspace_untrusted") {
        const api = desktop();
        if (isDesktop() && typeof api?.trustWorkspace === "function" && !retriedAfterTrust) {
          const decision = await showFolderTrustDialog({ folderPath: workspacePath });
          if (!current()) return null;
          if (decision === "trust") {
            if (!current()) return null;
            let trusted = await api.trustWorkspace(workspacePath, { consent: true });
            if (!current()) return null;
            // A path from the original Code dialog can be outside every
            // desktop grant. Ask for that folder only after explicit trust.
            if (!trusted && sourceFolder && mode === "code") {
              trusted = await api.pickWorkspaceDirectory({ ...sourceFolder, workspaceRoot: workspacePath });
              if (!current() || trusted === null) return null;
            }
            if (!trusted) {
              pushToast(translateApp("无法信任工作区 {path}：桌面端拒绝了授权请求。", { path: workspacePath }), "error", 5000);
              return null;
            }
            return activateWorkspaceFolder(trusted, mode, onActivated, true, current);
          }
          if (decision === "restricted") {
            useAppStore.getState().setPermissionMode("plan");
            pushToast(translateApp("已保持受限只读模式：{path} 未被加入信任列表，不会自动加载项目钩子或脚本。", { path: workspacePath }), "info", 5000);
            return null;
          }
          return null;
        }
        pushToast(translateApp("此项目尚未授权。请先在桌面端打开并信任该目录，然后在浏览器中重试。"), "error", 5000);
        return null;
      }
      pushToast(result.message || translateApp("无法打开工作区。"), "error", 5000);
      return null;
    }
    const activatedPath = typeof result.data?.workspace_root === "string" ? result.data.workspace_root : workspacePath;
    // conversation.switched owns the new conversation and workspace together.
    // Applying the directory again here can overwrite a later user selection.
    const state = useAppStore.getState();
    if (state.conversationId === result.data?.conversation_id && workspaceRootsEqual(state.workingDirectory, activatedPath)) {
      state.setAppMode(mode);
      onActivated?.();
    }
    pushToast(translateApp("已打开工作区：{path}", { path: activatedPath }), "info", 2200);
    return activatedPath;
  } catch (error) {
    if (!current()) return null;
    pushToast(error instanceof Error ? error.message : translateApp("无法打开工作区。"), "error", 5000);
    return null;
  }
};

/** Disk navigation uses its actual workspace and the existing activation owner check. */
export const openWorkspaceSourceFile = (path: string, workspaceRoot?: string, line?: number): void => {
  if (workspaceRoot === "") return;
  const state = useAppStore.getState();
  const target = { ...(line !== undefined ? { line } : {}), exact: true };
  if (!workspaceRoot || workspaceRootsEqual(workspaceRoot, state.workingDirectory)) {
    state.openEditorFile(path, path.split(/[/\\]/).pop(), target);
    return;
  }
  const normalized = normalizeWorkspacePath(path);
  const normalizedRoot = normalizeWorkspacePath(workspaceRoot);
  const absolutePath = isAbsoluteWorkspacePath(normalized)
    ? normalized
    : normalizedRoot.endsWith("/")
      ? `${normalizedRoot}${normalized}`
      : `${normalizedRoot}/${normalized}`;
  void activateWorkspaceFolder(workspaceRoot, "code", () => useAppStore.getState().openEditorFile(absolutePath, path.split(/[/\\]/).pop(), target));
};
