import { useI18n } from "../i18n";
import "../../node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css";
import { useAppStore } from "../stores";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { visitNavigationRoot } from "../lib/page-navigation";
import { useCodeSidebarStore, setCodeSidebarView, type CodeSidebarView } from "./codeSidebarStore";

export const CodeActivityBar = ({ className }: { className?: string }) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const codeSidebarView = useCodeSidebarStore((s) => s.activeView);
  const workspaceSearchOpen = useAppStore((s) => s.workspaceSearchOpen);
  const explorerOpen = useAppStore((s) => s.editorExplorerOpen !== false);
  const skillsMarketplaceOpen = useAppStore((s) => s.skillsMarketplaceOpen);
  const modelsOpen = useAppStore((s) => s.modelsOpen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const globalSearchEnabled = useAppStore((s) => capabilityFeatureEnabled(s.runtimeCapabilities, "global_search", true));
  const workspaceSearchBindings = useAppStore((s) => s.shortcutBindings.workspaceSearch);
  const workspaceSearchShortcut = formatShortcutForDisplay(workspaceSearchBindings.filter(Boolean));
  const gitChanges = useAppStore((s) => s.gitChanges);
  const gitChangeCount = gitChanges.workingTree.length + gitChanges.staged.length + gitChanges.untracked.length;
  const effectiveCodeView = workspaceSearchOpen ? "search" : codeSidebarView;
  const filesActive = explorerOpen && effectiveCodeView === "files" && !skillsMarketplaceOpen;
  const searchActive = explorerOpen && effectiveCodeView === "search" && !skillsMarketplaceOpen;
  const gitActive = explorerOpen && effectiveCodeView === "git" && !skillsMarketplaceOpen;
  const debugActive = explorerOpen && effectiveCodeView === "debug" && !skillsMarketplaceOpen;
  const testingActive = explorerOpen && effectiveCodeView === "testing" && !skillsMarketplaceOpen;
  const activateSidebarView = (view: CodeSidebarView) => {
    const store = useAppStore.getState();
    const activeView = store.workspaceSearchOpen ? "search" : useCodeSidebarStore.getState().activeView;
    if (store.editorExplorerOpen !== false && activeView === view) {
      store.setEditorExplorerOpen(false);
      return;
    }
    setCodeSidebarView(view);
  };
  return (
    <div
      className={className ? `file-tree-activity-bar ${className}` : "file-tree-activity-bar"}
      role="toolbar"
      aria-orientation="vertical"
      aria-label={isEn ? "Workbench views" : "工作台视图"}
    >
      <button
        type="button"
        className="file-tree-activity-btn"
        aria-label={isEn ? "Explorer view" : "资源管理器视图"}
        title={isEn ? "Explorer" : "资源管理器"}
        aria-pressed={filesActive}
        onClick={() => activateSidebarView("files")}
      >
        <span className="file-tree-activity-icon" aria-hidden="true">{"\ueaf0"}</span>
      </button>
      <button
        type="button"
        className="file-tree-activity-btn"
        aria-label={isEn ? "Global search view" : "全局搜索视图"}
        title={workspaceSearchShortcut ? `${tr("搜索项目内容")} · ${workspaceSearchShortcut}` : tr("搜索项目内容")}
        aria-pressed={searchActive}
        disabled={!globalSearchEnabled}
        onClick={() => activateSidebarView("search")}
      >
        <span className="file-tree-activity-icon" aria-hidden="true">{"\uea6d"}</span>
      </button>
      <button
        type="button"
        className="file-tree-activity-btn"
        aria-label={isEn ? "Source control view" : "源代码管理视图"}
        title={isEn ? "Source Control" : "源代码管理"}
        aria-pressed={gitActive}
        onClick={() => activateSidebarView("git")}
      >
        <span className="file-tree-activity-icon" aria-hidden="true">{"\uea68"}</span>
        {gitChangeCount > 0 && (
          <span className="file-tree-activity-badge" aria-hidden="true">
            {gitChangeCount > 99 ? "99+" : gitChangeCount}
          </span>
        )}
      </button>
      <button
        type="button"
        className="file-tree-activity-btn"
        aria-label={isEn ? "Debug view" : "运行与调试视图"}
        title={isEn ? "Run and Debug" : "运行与调试"}
        aria-pressed={debugActive}
        onClick={() => activateSidebarView("debug")}
      >
        <span className="file-tree-activity-icon" aria-hidden="true">{"\ueb91"}</span>
      </button>
      <button
        type="button"
        className="file-tree-activity-btn"
        data-testid="code-activity-extensions"
        aria-label={isEn ? "Extensions" : "扩展"}
        title={isEn ? "Extensions" : "扩展"}
        aria-pressed={skillsMarketplaceOpen}
        onClick={() => {
          const store = useAppStore.getState();
          if (store.skillsMarketplaceOpen) {
            store.toggleSkillsMarketplace("app", "plugins");
          } else {
            visitNavigationRoot("plugins");
          }
        }}
      >
        <span className="file-tree-activity-icon" aria-hidden="true">{"\ueae6"}</span>
      </button>
      <button
        type="button"
        className="file-tree-activity-btn"
        aria-label={isEn ? "Testing view" : "测试资源管理器视图"}
        title={isEn ? "Testing" : "测试"}
        aria-pressed={testingActive}
        onClick={() => activateSidebarView("testing")}
      >
        <span className="file-tree-activity-icon" aria-hidden="true">{"\uea79"}</span>
      </button>
      <div className="file-tree-activity-bottom">
        <button
          type="button"
          className="file-tree-activity-btn file-tree-activity-accounts"
          data-testid="code-activity-accounts"
          aria-label={isEn ? "Accounts" : "账号"}
          title={isEn ? "Accounts & Models" : "模型与账号"}
          aria-pressed={modelsOpen}
          onClick={() => useAppStore.getState().openModelsAccounts()}
        >
          <span className="file-tree-activity-icon" aria-hidden="true">{"\ueb99"}</span>
        </button>
        <button
          type="button"
          className="file-tree-activity-btn file-tree-activity-settings"
          aria-label={tr("设置")}
          title={tr("设置")}
          aria-pressed={settingsOpen}
          onClick={() => useAppStore.getState().toggleSettings()}
        >
          <span className="file-tree-activity-icon" aria-hidden="true">{"\ueb51"}</span>
        </button>
      </div>
    </div>
  );
};
