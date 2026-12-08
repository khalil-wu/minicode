/*---------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/
import { ContextKeyExpr } from "monaco-editor/platform/contextkey/common/contextkey.js";

/** Exact Git extension registrations from VS Code 1.149.0 (fd90a6d).
 * `group`, `when`, and command definitions are retained before host group/order parsing.
 * SCM context menus use secondary actions; inline actions belong on the resource/group row.
 */
export interface SourceScmMenuRegistration {
  command: string;
  when: string;
  group: string;
  commandDefinition: { command: string; title: string; category: string; icon?: string; enablement?: string };
}
export type SourceScmContext = Record<string, string | boolean | number | undefined>;
export type SourceScmMenuKind = "resource" | "group";
export interface SourceScmMenuAction extends SourceScmMenuRegistration {
  enabled: boolean;
  menuGroup: string;
  order: number;
}

export const sourceScmResourceMenus: Record<SourceScmMenuKind, readonly SourceScmMenuRegistration[]> = {
  "resource": [
    {
      "command": "git.stage",
      "when": "scmProvider == git && scmResourceGroup == merge",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.stage",
        "title": "Stage Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.openFile",
      "when": "scmProvider == git && scmResourceGroup == merge",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openFile",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.stage",
      "when": "scmProvider == git && scmResourceGroup == merge",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.stage",
        "title": "Stage Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.revealFileInOS.linux",
      "when": "scmProvider == git && scmResourceGroup == merge && remoteName == '' && isLinux",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.linux",
        "title": "Open Containing Folder",
        "category": "Git"
      }
    },
    {
      "command": "git.revealFileInOS.mac",
      "when": "scmProvider == git && scmResourceGroup == merge && remoteName == '' && isMac",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.mac",
        "title": "Reveal in Finder",
        "category": "Git"
      }
    },
    {
      "command": "git.revealFileInOS.windows",
      "when": "scmProvider == git && scmResourceGroup == merge && remoteName == '' && isWindows",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.windows",
        "title": "Reveal in File Explorer",
        "category": "Git"
      }
    },
    {
      "command": "git.revealInExplorer",
      "when": "scmProvider == git && scmResourceGroup == merge",
      "group": "2_view@2",
      "commandDefinition": {
        "command": "git.revealInExplorer",
        "title": "Reveal in Explorer View",
        "category": "Git"
      }
    },
    {
      "command": "git.openFile2",
      "when": "scmProvider == git && scmResourceGroup == merge && config.git.showInlineOpenFileAction && config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openFile2",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.openChange",
      "when": "scmProvider == git && scmResourceGroup == merge && config.git.showInlineOpenFileAction && !config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openChange",
        "title": "Open Changes",
        "category": "Git",
        "icon": "$(compare-changes)"
      }
    },
    {
      "command": "git.openChange",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openChange",
        "title": "Open Changes",
        "category": "Git",
        "icon": "$(compare-changes)"
      }
    },
    {
      "command": "git.openFile",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openFile",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.openHEADFile",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openHEADFile",
        "title": "Open File (HEAD)",
        "category": "Git"
      }
    },
    {
      "command": "git.unstage",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.unstage",
        "title": "Unstage Changes",
        "category": "Git",
        "icon": "$(remove)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.unstage",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.unstage",
        "title": "Unstage Changes",
        "category": "Git",
        "icon": "$(remove)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.revealFileInOS.linux",
      "when": "scmProvider == git && scmResourceGroup == index && remoteName == '' && isLinux",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.linux",
        "title": "Open Containing Folder",
        "category": "Git"
      }
    },
    {
      "command": "git.revealFileInOS.mac",
      "when": "scmProvider == git && scmResourceGroup == index && remoteName == '' && isMac",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.mac",
        "title": "Reveal in Finder",
        "category": "Git"
      }
    },
    {
      "command": "git.revealFileInOS.windows",
      "when": "scmProvider == git && scmResourceGroup == index && remoteName == '' && isWindows",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.windows",
        "title": "Reveal in File Explorer",
        "category": "Git"
      }
    },
    {
      "command": "git.revealInExplorer",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "2_view@2",
      "commandDefinition": {
        "command": "git.revealInExplorer",
        "title": "Reveal in Explorer View",
        "category": "Git"
      }
    },
    {
      "command": "git.compareWithWorkspace",
      "when": "scmProvider == git && scmResourceGroup == index && scmResourceState == worktree",
      "group": "worktree_diff",
      "commandDefinition": {
        "command": "git.compareWithWorkspace",
        "title": "Compare with Workspace",
        "category": "Git"
      }
    },
    {
      "command": "git.openFile2",
      "when": "scmProvider == git && scmResourceGroup == index && config.git.showInlineOpenFileAction && config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openFile2",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.openChange",
      "when": "scmProvider == git && scmResourceGroup == index && config.git.showInlineOpenFileAction && !config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openChange",
        "title": "Open Changes",
        "category": "Git",
        "icon": "$(compare-changes)"
      }
    },
    {
      "command": "git.openChange",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openChange",
        "title": "Open Changes",
        "category": "Git",
        "icon": "$(compare-changes)"
      }
    },
    {
      "command": "git.openHEADFile",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openHEADFile",
        "title": "Open File (HEAD)",
        "category": "Git"
      }
    },
    {
      "command": "git.openFile",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openFile",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.stage",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.stage",
        "title": "Stage Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.clean",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.clean",
        "title": "Discard Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.clean",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.clean",
        "title": "Discard Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stage",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.stage",
        "title": "Stage Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.compareWithWorkspace",
      "when": "scmProvider == git && scmResourceGroup == workingTree && scmResourceState == worktree",
      "group": "worktree_diff",
      "commandDefinition": {
        "command": "git.compareWithWorkspace",
        "title": "Compare with Workspace",
        "category": "Git"
      }
    },
    {
      "command": "git.openFile2",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.showInlineOpenFileAction && config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openFile2",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.openChange",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.showInlineOpenFileAction && !config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openChange",
        "title": "Open Changes",
        "category": "Git",
        "icon": "$(compare-changes)"
      }
    },
    {
      "command": "git.ignore",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "1_modification@3",
      "commandDefinition": {
        "command": "git.ignore",
        "title": "Add to .gitignore",
        "category": "Git",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.revealFileInOS.linux",
      "when": "scmProvider == git && scmResourceGroup == workingTree && remoteName == '' && isLinux",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.linux",
        "title": "Open Containing Folder",
        "category": "Git"
      }
    },
    {
      "command": "git.revealFileInOS.mac",
      "when": "scmProvider == git && scmResourceGroup == workingTree && remoteName == '' && isMac",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.mac",
        "title": "Reveal in Finder",
        "category": "Git"
      }
    },
    {
      "command": "git.revealFileInOS.windows",
      "when": "scmProvider == git && scmResourceGroup == workingTree && remoteName == '' && isWindows",
      "group": "2_view@1",
      "commandDefinition": {
        "command": "git.revealFileInOS.windows",
        "title": "Reveal in File Explorer",
        "category": "Git"
      }
    },
    {
      "command": "git.revealInExplorer",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "2_view@2",
      "commandDefinition": {
        "command": "git.revealInExplorer",
        "title": "Reveal in Explorer View",
        "category": "Git"
      }
    },
    {
      "command": "git.openChange",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openChange",
        "title": "Open Changes",
        "category": "Git",
        "icon": "$(compare-changes)"
      }
    },
    {
      "command": "git.openHEADFile",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openHEADFile",
        "title": "Open File (HEAD)",
        "category": "Git"
      }
    },
    {
      "command": "git.openFile",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "navigation",
      "commandDefinition": {
        "command": "git.openFile",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.stage",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.stage",
        "title": "Stage Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.clean",
      "when": "scmProvider == git && scmResourceGroup == untracked && !gitFreshRepository",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.clean",
        "title": "Discard Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.clean",
      "when": "scmProvider == git && scmResourceGroup == untracked && !gitFreshRepository",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.clean",
        "title": "Discard Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stage",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.stage",
        "title": "Stage Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.openFile2",
      "when": "scmProvider == git && scmResourceGroup == untracked && config.git.showInlineOpenFileAction && config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openFile2",
        "title": "Open File",
        "category": "Git",
        "icon": "$(go-to-file)"
      }
    },
    {
      "command": "git.openChange",
      "when": "scmProvider == git && scmResourceGroup == untracked && config.git.showInlineOpenFileAction && !config.git.openDiffOnClick",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.openChange",
        "title": "Open Changes",
        "category": "Git",
        "icon": "$(compare-changes)"
      }
    },
    {
      "command": "git.ignore",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "1_modification@3",
      "commandDefinition": {
        "command": "git.ignore",
        "title": "Add to .gitignore",
        "category": "Git",
        "enablement": "!operationInProgress"
      }
    }
  ],
  "group": [
    {
      "command": "git.stageAllMerge",
      "when": "scmProvider == git && scmResourceGroup == merge",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.stageAllMerge",
        "title": "Stage All Merge Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stageAllMerge",
      "when": "scmProvider == git && scmResourceGroup == merge",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.stageAllMerge",
        "title": "Stage All Merge Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.unstageAll",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.unstageAll",
        "title": "Unstage All Changes",
        "category": "Git",
        "icon": "$(remove)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.unstageAll",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.unstageAll",
        "title": "Unstage All Changes",
        "category": "Git",
        "icon": "$(remove)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.viewStagedChanges",
      "when": "scmProvider == git && scmResourceGroup == index",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.viewStagedChanges",
        "title": "Open Staged Changes",
        "icon": "$(diff-multiple)",
        "category": "Git",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.viewChanges",
      "when": "scmProvider == git && scmResourceGroup == workingTree",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.viewChanges",
        "title": "Open Changes",
        "icon": "$(diff-multiple)",
        "category": "Git",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.cleanAll",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges == mixed",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.cleanAll",
        "title": "Discard All Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stageAll",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges == mixed",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.stageAll",
        "title": "Stage All Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.cleanAll",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges == mixed",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.cleanAll",
        "title": "Discard All Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stageAll",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges == mixed",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.stageAll",
        "title": "Stage All Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.cleanAllTracked",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges != mixed",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.cleanAllTracked",
        "title": "Discard All Tracked Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stageAllTracked",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges != mixed",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.stageAllTracked",
        "title": "Stage All Tracked Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.cleanAllTracked",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges != mixed",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.cleanAllTracked",
        "title": "Discard All Tracked Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stageAllTracked",
      "when": "scmProvider == git && scmResourceGroup == workingTree && config.git.untrackedChanges != mixed",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.stageAllTracked",
        "title": "Stage All Tracked Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.cleanAllUntracked",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.cleanAllUntracked",
        "title": "Discard All Untracked Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stageAllUntracked",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "1_modification",
      "commandDefinition": {
        "command": "git.stageAllUntracked",
        "title": "Stage All Untracked Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.viewUntrackedChanges",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "inline@1",
      "commandDefinition": {
        "command": "git.viewUntrackedChanges",
        "title": "Open Untracked Changes",
        "icon": "$(diff-multiple)",
        "category": "Git",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.cleanAllUntracked",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.cleanAllUntracked",
        "title": "Discard All Untracked Changes",
        "category": "Git",
        "icon": "$(discard)",
        "enablement": "!operationInProgress"
      }
    },
    {
      "command": "git.stageAllUntracked",
      "when": "scmProvider == git && scmResourceGroup == untracked",
      "group": "inline@2",
      "commandDefinition": {
        "command": "git.stageAllUntracked",
        "title": "Stage All Untracked Changes",
        "category": "Git",
        "icon": "$(add)",
        "enablement": "!operationInProgress"
      }
    }
  ]
};

// Original zh-Hans Git language-pack labels (1.148.2026120321).
const sourceScmChineseLabels: Record<string, string> = {
  "git.stage": "暂存更改",
  "git.openFile": "打开文件",
  "git.revealFileInOS.linux": "打开包含的文件夹",
  "git.revealFileInOS.mac": "在访达中显示",
  "git.revealFileInOS.windows": "在文件资源管理器中显示",
  "git.revealInExplorer": "在资源管理器视图中显示",
  "git.openFile2": "打开文件",
  "git.openChange": "打开更改",
  "git.openHEADFile": "打开文件 (HEAD)",
  "git.unstage": "取消暂存更改",
  "git.compareWithWorkspace": "与工作区进行比较",
  "git.clean": "放弃更改",
  "git.ignore": "添加到 .gitignore",
  "git.stageAllMerge": "暂存所有合并更改",
  "git.unstageAll": "取消暂存所有更改",
  "git.viewStagedChanges": "打开暂存更改",
  "git.viewChanges": "打开更改",
  "git.cleanAll": "放弃所有更改",
  "git.stageAll": "暂存所有更改",
  "git.cleanAllTracked": "放弃所有跟踪的更改",
  "git.stageAllTracked": "暂存所有跟踪的更改",
  "git.cleanAllUntracked": "放弃所有未跟踪的更改",
  "git.stageAllUntracked": "暂存所有未跟踪的更改",
  "git.viewUntrackedChanges": "打开未跟踪的更改"
};

export function sourceScmMenuLabel(action: SourceScmMenuRegistration, english: boolean): string {
  return english ? action.commandDefinition.title : sourceScmChineseLabels[action.command] ?? action.commandDefinition.title;
}

function matches(expression: string | undefined, context: SourceScmContext): boolean {
  if (!expression) return true;
  const parsed = ContextKeyExpr.deserialize(expression);
  return Boolean(parsed && parsed.evaluate({ getValue: (key: string) => context[key] }));
}

// Mirrors MenuInfo._compareMenuItems after the extension contribution's @order parsing.
function compareActions(a: SourceScmMenuAction, b: SourceScmMenuAction): number {
  if (a.menuGroup !== b.menuGroup) {
    if (!a.menuGroup) return 1;
    if (!b.menuGroup) return -1;
    if (a.menuGroup === "navigation") return -1;
    if (b.menuGroup === "navigation") return 1;
    const value = a.menuGroup.localeCompare(b.menuGroup);
    if (value !== 0) return value;
  }
  return a.order - b.order || a.commandDefinition.title.localeCompare(b.commandDefinition.title);
}

/** Availability comes from real consumer adapters, separately from the unchanged source `when`. */
export function resolveSourceScmMenu(
  kind: SourceScmMenuKind,
  context: SourceScmContext,
  placement: "context" | "inline",
  availableCommands: ReadonlySet<string>,
): SourceScmMenuAction[] {
  return sourceScmResourceMenus[kind].flatMap(entry => {
    const at = entry.group.lastIndexOf("@");
    const menuGroup = at < 0 ? entry.group : entry.group.slice(0, at);
    const order = at < 0 ? 0 : Number(entry.group.slice(at + 1)) || 0;
    if ((menuGroup === "inline") !== (placement === "inline")
      || !availableCommands.has(entry.command) || !matches(entry.when, context)) return [];
    return [{ ...entry, menuGroup, order, enabled: matches(entry.commandDefinition.enablement, context) }];
  }).sort(compareActions);
}
