import { useI18n } from "../i18n";
import { LoaderCircle } from "../lib/icons";
import { useAppStore } from "../stores";
import { ConversationFilesTree } from "../shell/tabs/ConversationFilesTree";
import { currentFileWorkspaceOwner, fileWorkspaceComparisonOwner, fileWorkspaceScope, workspaceFileSystemRoot } from "../protocol/file-workspace";
import { useEffect, useMemo, useRef } from "react";
import { FileBrowserControls, FileBrowserFrame, OpenFileEmptyState } from "./FileBrowserFrame";
import { hasPersistedTreePreference, useFileBrowserShell } from "./file-browser-state";

/** A selected directory changes the browser, while the task retains its execution owner. */
export function FilesPanel({ active = true, reuseCodeExplorer = false }: { active?: boolean; reuseCodeExplorer?: boolean }) {
  const { t } = useI18n();
  const appMode = useAppStore(state => state.appMode);
  const conversationId = useAppStore(state => state.conversationId);
  const conversation = useAppStore(state => state.conversations.find(item => item.id === state.conversationId));
  const connected = useAppStore(state => state.isConnected);
  const pendingSwitch = useAppStore(state => state.pendingConversationSwitchId);
  const version = useAppStore(state => state.fileTreeVersion);
  const directory = useAppStore(state => state.workingDirectory);
  const selectedRoot = useAppStore(state => state.fileBrowserRoots[fileWorkspaceScope(state)]);
  const owner = useMemo(() => {
    const value = currentFileWorkspaceOwner(useAppStore.getState());
    return selectedRoot ? fileWorkspaceComparisonOwner(value, selectedRoot) : value;
  }, [conversationId, conversation, directory, selectedRoot]);
  const browserRoot = owner.browserRoot;
  const treeVisible = useFileBrowserShell(state => state.treeVisible);
  const opened = useRef(false);
  useEffect(() => {
    if (active && !reuseCodeExplorer && !pendingSwitch && !opened.current) {
      opened.current = true;
      if (!hasPersistedTreePreference()) {
        useFileBrowserShell.getState().setTreeVisible(true, { animate: false, persist: false });
      }
    }
  }, [active, pendingSwitch, reuseCodeExplorer]);

  if (reuseCodeExplorer) return null;

  return <div className="mc-files-panel">
    {pendingSwitch ? <div className="mc-files-panel-loading" role="status" aria-label={t("正在加载文件…")}><LoaderCircle size={18} className="animate-spin" /></div>
      : null}
    <div className="mc-files-panel-content" hidden={Boolean(pendingSwitch)}>
      <ConversationFilesTree key={`${owner.scopeId}:${owner.executionCwd}:${browserRoot}`}
        owner={owner} browserRoot={browserRoot} rootSelected={Boolean(selectedRoot)} onRootChange={path => useAppStore.getState().setFileBrowserRoot(owner.scopeId, path)}
        connected={active && connected && !pendingSwitch && treeVisible} version={version} navigationPosition="header"
        renderFrame={(tree, rootNavigation) => <FileBrowserFrame navigation={appMode === "code" ? rootNavigation : <nav className="mc-file-browser-empty-nav" aria-label={t("文件路径")}><span className="mc-file-browser-empty-path">{workspaceFileSystemRoot(browserRoot)}</span></nav>} tree={tree} treeAvailable={Boolean(browserRoot)}
          controls={<FileBrowserControls onSearch={() => useAppStore.getState().openWorkspaceSearch({ owner, root: browserRoot,
            initialQuery: window.getSelection()?.toString() || undefined })} />}><OpenFileEmptyState /></FileBrowserFrame>} />
    </div>
  </div>;
}
