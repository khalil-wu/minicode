import type { Translate, TranslationKey } from "../i18n";
import sourceDefaults from "../i18n/source-message-defaults.json";
import sourceChinese from "../i18n/source-message-seed.zh-CN.json";
import { NUMBER_SHORTCUT_GROUPS, numberShortcutBinding, numberShortcutGroup, numberedShortcut, type PrimaryNumberShortcutTarget } from "./shortcut-navigation";

const numberCommands = NUMBER_SHORTCUT_GROUPS.flatMap(group => group.commandIds.map((id, index) => {
  const title = `codex.command.${id}` as const;
  const description = `codex.commandDescription.${group.description}` as const;
  return { id, group: "navigation", label: sourceChinese[title], description: sourceChinese[description],
    action: sourceDefaults[title], defaultBinding: numberShortcutBinding(group, index + 1, "tabs") } as const;
}));

export const SHORTCUT_DEFINITIONS = [
  { id: "undoAppAction", group: "app", label: "撤销上一操作", description: "撤销最近的应用操作", action: "Undo last action", defaultBinding: "Mod+Z" },
  { id: "redoAppAction", group: "app", label: "重做上一操作", description: "重做最近的应用操作", action: "Redo last action", defaultBinding: "Mod+Y" },
  { id: "commandPalette", nativeId: "openCommandMenu", label: "命令面板", description: "查找并运行应用命令。", action: "Command Palette", defaultBinding: "Mod+K" },
  { id: "spotlightSearch", group: "navigation", label: "全局 Spotlight 搜索", description: "打开跨作用域全局 Spotlight 搜索窗口。", action: "Open Spotlight search", defaultBinding: "Alt+K" },
  { id: "settings", group: "app", label: "设置", description: "打开或关闭设置页面。", action: "Settings", defaultBinding: "Mod+Comma" },
  { id: "shortcutHelp", nativeId: "showKeyboardShortcuts", label: "快捷键", description: "查看当前快捷键与消息发送方式。", action: "Keyboard Shortcuts", defaultBinding: "Mod+Slash" },
  { id: "keyboardShortcuts", label: "打开键盘快捷键设置", description: "自定义键盘快捷键", action: "Open keyboard shortcut settings", defaultBinding: "" },
  { id: "promptHistory", label: "提示词历史", description: "在输入框中查找历史提示词。", action: "Prompt history", defaultBinding: "", codeOnly: true },
  { id: "newConversation", group: "thread", nativeId: "newTask", label: "新聊天", description: "开始新聊天", action: "New chat", defaultBinding: "Mod+N" },
  { id: "temporaryChat", group: "thread", label: "新建临时聊天", description: "开始不写入本地历史记录的临时聊天。", action: "New temporary chat", defaultBinding: "Mod+Shift+N" },
  { id: "forkThread", group: "thread", label: "分支聊天", description: "从当前会话创建分支聊天。", action: "Branch chat", defaultBinding: "" },
  { id: "nextThreadNeedingAttention", group: "thread", label: "下一个待关注聊天", description: "跳转到下一个等待审批、等待输入或未读的聊天。", action: "Next chat needing attention", defaultBinding: "Mod+Alt+A" },
  { id: "clearAllUnreads", group: "thread", label: "清除所有未读", description: "一键清除所有聊天与定时任务的未读标记。", action: "Clear all unreads", defaultBinding: "Shift+Escape" },
  { id: "togglePriorityFilter", group: "thread", label: "切换活动视图", description: "开启或关闭侧栏活动/优先事项过滤视图。", action: "Toggle activity view", defaultBinding: "Mod+Alt+U" },
  { id: "searchChatsPrevious", group: "navigation", label: "切换聊天（上一条）…", description: "打开聊天切换器并逆向循环。", action: "Switch chat (previous)…", defaultBinding: "" },
  { id: "previousRecentThread", group: "navigation", label: "上一个最近访问聊天", description: "按最近访问（MRU）顺序切换到上一个聊天。", action: "Previous recent chat", defaultBinding: "" },
  { id: "nextRecentThread", group: "navigation", label: "下一个最近访问聊天", description: "按最近访问（MRU）顺序切换到下一个聊天。", action: "Next recent chat", defaultBinding: "" },
  ...numberCommands,
  { id: "newProjectlessTask", group: "thread", label: "新建独立聊天", description: "在项目外开始新聊天", action: "New standalone chat", defaultBinding: "Mod+Alt+O" },
  { id: "copyLastCodeBlock", group: "thread", label: "复制最后一个代码块", description: "复制当前聊天中助手提供的最后一个代码块", action: "Copy last code block", defaultBinding: "Mod+Shift+Semicolon" },
  { id: "approval.approve", group: "thread", label: "批准请求", description: "批准当前请求", action: "Approve request", defaultBinding: "Enter" },
  { id: "approval.decline", group: "thread", label: "拒绝请求", description: "拒绝当前请求", action: "Decline request", defaultBinding: "Escape" },
  { id: "copyConversationPath", group: "thread", label: "复制对话路径", description: "复制当前对话的完整路径标识。", action: "Copy conversation path", defaultBinding: "" },
  { id: "copyConversationMarkdown", group: "thread", label: "复制为 Markdown", description: "将当前聊天复制为 Markdown", action: "Copy as Markdown", defaultBinding: "" },
  { id: "deleteChat", group: "thread", label: "删除聊天", description: "确认是否要删除当前聊天", action: "Delete chat", defaultBinding: "" },
  { id: "markThreadUnread", group: "thread", label: "标记为未读", description: "将当前聊天标记为未读", action: "Mark as unread", defaultBinding: "Mod+Shift+U" },
  { id: "openThreadInNewWindow", group: "thread", label: "在新窗口中打开", description: "在新窗口中打开当前聊天", action: "Open in new window", defaultBinding: "" },
  { id: "renameThread", label: "重命名聊天", description: "重命名当前聊天", action: "Rename chat", defaultBinding: "Mod+Alt+R" },
  { id: "toggleThreadPin", group: "thread", label: "切换置顶状态", description: "置顶或取消置顶当前聊天", action: "Toggle pin", defaultBinding: "Mod+Alt+P" },
  { id: "archiveThread", group: "thread", label: "快捷键归档聊天", description: "归档当前聊天", action: "Archive chat", defaultBinding: "Mod+Shift+A" },
  { id: "copyDeeplink", label: "复制深度链接", description: "复制当前聊天的深度链接", action: "Copy deeplink", defaultBinding: "Mod+Alt+L" },
  { id: "copyWorkingDirectory", label: "复制工作目录", description: "复制当前聊天的工作目录", action: "Copy working directory", defaultBinding: "Mod+Shift+C" },
  { id: "openSideChat", group: "thread", label: "打开侧边聊天", description: "在侧边聊天中打开当前聊天", action: "Open side chat", defaultBinding: "Mod+Alt+S" },
  { id: "clearComposer", nativeId: "composer.clear", label: "清空输入框", description: "清空当前草稿并聚焦输入框。", action: "Clear composer", defaultBinding: "", codeOnly: true },
  { id: "processDetail", label: "切换过程详情", description: "依次切换普通、详细与摘要显示。", action: "Cycle process detail", defaultBinding: "", codeOnly: true },
  { id: "globalSearch", nativeId: "searchFiles", label: "全局搜索", description: "在当前工作区快速查找并打开文件。", action: "Global search", defaultBinding: "Mod+P" },
  { id: "workspaceSearch", label: "搜索项目内容", description: "搜索当前工作区中的文本内容。", action: "Search project text", defaultBinding: "Mod+Shift+F", codeOnly: true },
  { id: "toggleDiff", label: "切换差异面板", description: "打开或收起代码变更审阅。", action: "Toggle diff panel", defaultBinding: "", codeOnly: true },
  { id: "openReviewTab", group: "panels", label: "打开审阅标签", description: "在任意工作模式下打开工作区变更审阅标签。", action: "Open review tab", defaultBinding: "Ctrl+Shift+G" },
  { id: "toggleReviewTab", group: "panels", label: "切换审阅标签", description: "在任意工作模式下显示或隐藏工作区变更审阅标签。", action: "Toggle review tab", defaultBinding: "" },
  { id: "toggleWorkspaceTabs", group: "navigation", label: "在聊天和标签页之间切换", description: "在完整视图下切换聊天与标签页，或在分屏视图下显示或隐藏标签页", action: "Switch between Chat and tabs", defaultBinding: "" },
  { id: "stepWorkspaceLayout", group: "panels", label: "循环切换工作区布局", description: "在全屏视图、分屏视图、隐藏标签页与侧边标签页之间循环切换。", action: "Cycle workspace layout", defaultBinding: "Mod+Shift+B" },
  { id: "showWorkspaceTabView", group: "panels", label: "完整标签视图", description: "进入或退出右侧栏完整标签视图。", action: "Full view", defaultBinding: "Mod+Shift+F" },
  { id: "closeOtherTabs", group: "panels", label: "关闭其他标签页", description: "关闭除当前标签页外的全部打开标签页。", action: "Close other tabs", defaultBinding: "Mod+Alt+W" },
  { id: "reopenClosedTab", group: "panels", label: "重新打开已关闭的面板标签页", description: "重新打开最近关闭的面板标签页", action: "Reopen closed panel tab", defaultBinding: "Mod+Shift+T" },
  { id: "editorNavigateBack", group: "navigation", nativeId: "file.navigateBack", label: "编辑器位置后退", description: "在编辑器光标历史栈中后退到上一位置。", action: "Editor navigate back", defaultBinding: "Ctrl+Alt+Minus" },
  { id: "editorNavigateForward", group: "navigation", nativeId: "file.navigateForward", label: "编辑器位置前进", description: "在编辑器光标历史栈中前进到下一位置。", action: "Editor navigate forward", defaultBinding: "Ctrl+Shift+Minus" },
  { id: "file.goToDefinition", group: "navigation", label: "转到定义", description: "打开所选文件符号的定义", action: "Go to definition", defaultBinding: "F12" },
  { id: "file.findReferences", group: "navigation", label: "查找用法", description: "查找所选文件符号的用法", action: "Find usages", defaultBinding: "Shift+F12" },
  { id: "focusMainChat", group: "navigation", label: "聚焦主聊天输入框", description: "将焦点快速切回主聊天输入框。", action: "Focus main chat", defaultBinding: "Alt+L" },
  { id: "focusSideChat", group: "navigation", label: "聚焦侧边聊天输入框", description: "打开并将焦点切到侧边聊天输入框。", action: "Focus side chat", defaultBinding: "" },
  { id: "toggleChatFocus", group: "navigation", label: "切换主/侧聊天焦点", description: "在主聊天输入框与已打开的侧边聊天输入框之间切换焦点。", action: "Switch chat focus", defaultBinding: "Ctrl+Slash" },
  { id: "switchToMode1", group: "navigation", label: "切换到主模式 1（Cowork）", description: "快速切换到 Cowork 工作模式。", action: "Switch to mode 1 (Cowork)", defaultBinding: "" },
  { id: "switchToMode2", group: "navigation", label: "切换到主模式 2（Code）", description: "快速切换到 Code 编辑器工作模式。", action: "Switch to mode 2 (Code)", defaultBinding: "" },
  { id: "switchToMode3", group: "navigation", label: "切换到主模式 3（Chat）", description: "快速切换到轻量 Chat 对话模式。", action: "Switch to mode 3 (Chat)", defaultBinding: "" },
  { id: "environmentAction1", group: "workspace", label: "环境动作 1", description: "运行当前本地环境配置的第 1 个动作。", action: "Environment action 1", defaultBinding: "" },
  { id: "environmentAction2", group: "workspace", label: "环境动作 2", description: "运行当前本地环境配置的第 2 个动作。", action: "Environment action 2", defaultBinding: "" },
  { id: "environmentAction3", group: "workspace", label: "环境动作 3", description: "运行当前本地环境配置的第 3 个动作。", action: "Environment action 3", defaultBinding: "" },
  { id: "environmentAction4", group: "workspace", label: "环境动作 4", description: "运行当前本地环境配置的第 4 个动作。", action: "Environment action 4", defaultBinding: "" },
  { id: "environmentAction5", group: "workspace", label: "环境动作 5", description: "运行当前本地环境配置的第 5 个动作。", action: "Environment action 5", defaultBinding: "" },
  { id: "environmentAction6", group: "workspace", label: "环境动作 6", description: "运行当前本地环境配置的第 6 个动作。", action: "Environment action 6", defaultBinding: "" },
  { id: "environmentAction7", group: "workspace", label: "环境动作 7", description: "运行当前本地环境配置的第 7 个动作。", action: "Environment action 7", defaultBinding: "" },
  { id: "environmentAction8", group: "workspace", label: "环境动作 8", description: "运行当前本地环境配置的第 8 个动作。", action: "Environment action 8", defaultBinding: "" },
  { id: "environmentAction9", group: "workspace", label: "环境动作 9", description: "运行当前本地环境配置的第 9 个动作。", action: "Environment action 9", defaultBinding: "" },
  { id: "gitCommit", group: "workspace", nativeId: "git.commit", label: "Git 提交或推送", description: "打开 Git 提交与推送工作流。", action: "Commit or push", defaultBinding: "" },
  { id: "gitCreatePullRequest", group: "workspace", nativeId: "git.createPullRequest", label: "创建 Pull Request", description: "为当前分支创建 Pull Request。", action: "Create PR", defaultBinding: "" },
  { id: "gitCreateDraftPullRequest", group: "workspace", nativeId: "git.createDraftPullRequest", label: "创建草稿 PR", description: "为当前分支创建草稿 Pull Request。", action: "Create draft PR", defaultBinding: "" },
  { id: "gitCreateBranch", group: "workspace", nativeId: "git.createBranch", label: "新建 Git 分支", description: "从当前提交创建并切换新分支。", action: "Create branch", defaultBinding: "" },
  { id: "gitMergePullRequest", group: "workspace", nativeId: "git.mergePullRequest", label: "合并 Pull Request", description: "打开并合并当前关联的 Pull Request。", action: "Merge PR", defaultBinding: "" },
  { id: "gitOpenPullRequest", group: "workspace", nativeId: "git.openPullRequest", label: "在 GitHub 打开 PR", description: "在浏览器中打开当前关联的 Pull Request。", action: "Open PR on GitHub", defaultBinding: "" },
  { id: "gitToggleBlame", group: "workspace", nativeId: "git.toggleBlame", label: "切换 Git Blame", description: "在编辑器中显示或隐藏行内 Git Blame 标注。", action: "Toggle Git blame", defaultBinding: "" },
  { id: "screenshotToCurrentChat", group: "thread", label: "区域截屏到当前聊天", description: "框选屏幕区域并直接附到当前聊天输入框。", action: "Screenshot to current chat", defaultBinding: "Ctrl+Shift+Digit4" },
  { id: "screenshotToNewChat", group: "thread", label: "区域截屏到新聊天", description: "框选屏幕区域并附到新建聊天输入框。", action: "Screenshot to new chat", defaultBinding: "Ctrl+Alt+Shift+Digit4" },
  { id: "browserToggleAnnotationMode", group: "panels", nativeId: "browser.toggleAnnotationMode", label: "切换浏览器批注模式", description: "在内置浏览器中开启或关闭页面批注模式。", action: "Toggle browser annotation mode", defaultBinding: "Mod+Shift+Period" },
  { id: "browserBookmarkPage", group: "panels", nativeId: "browser.bookmarkPage", label: "将页面加入书签", description: "将当前浏览器页面保存为书签，或编辑其书签信息", action: "Bookmark page", defaultBinding: "Mod+D" },
  { id: "composerSubmit", group: "thread", nativeId: "composer.submit", label: "发送消息", description: "发送当前编辑器中的消息", action: "Send message", defaultBinding: "" },
  { id: "composerSubmitInBackground", group: "thread", nativeId: "composer.submitInBackground", label: "后台发送消息", description: "在后台提交当前消息而不切换焦点。", action: "Submit in background", defaultBinding: "Mod+Enter" },
  { id: "composer.queue", group: "thread", label: "排队提示词", description: "将当前输入框的提示词作为排队消息提交", action: "Queue prompt", defaultBinding: "" },
  { id: "composer.steer", group: "thread", label: "引导提示词", description: "将当前输入框的提示词作为引导消息提交", action: "Steer prompt", defaultBinding: "" },
  { id: "composerCaptureAppshot", group: "thread", nativeId: "composer.captureAppshot", label: "捕获应用快照", description: "截取前台应用窗口快照到当前输入框。", action: "Capture appshot", defaultBinding: "" },
  { id: "composerAddPhotos", group: "thread", nativeId: "composer.addPhotos", label: "添加照片", description: "从本地选择图片附入当前输入框。", action: "Add photos", defaultBinding: "" },
  { id: "composerAddFiles", group: "thread", nativeId: "composer.addFiles", label: "添加文件附件", description: "打开文件选择器将附件添加到当前输入框。", action: "Add files", defaultBinding: "Mod+U" },
  { id: "composerToggleDictation", group: "thread", nativeId: "composer.toggleDictation", label: "开关语音听写", description: "开始或停止输入框语音听写。", action: "Toggle dictation", defaultBinding: "Mod+Shift+D" },
  { id: "composerStartVoiceMode", group: "thread", nativeId: "composer.startVoiceMode", label: "切换语音聊天", description: "开始或结束语音聊天。", action: "Toggle voice chat", defaultBinding: "Ctrl+Shift+V" },
  { id: "toggleTraceRecording", group: "app", label: "切换诊断追踪录制", description: "开始或停止性能与诊断追踪录制。", action: "Toggle trace recording", defaultBinding: "" },
  { id: "toggleDebugModal", group: "app", label: "切换调试面板", description: "打开或关闭开发者调试与 GPU 撕裂隔离浮层。", action: "Toggle debug panel", defaultBinding: "Ctrl+D" },
  { id: "forceReloadSkills", group: "skills", label: "强制重载技能列表", description: "重新扫描并刷新所有技能定义。", action: "Force reload skills", defaultBinding: "" },
  { id: "openSkills", group: "skills", label: "打开技能与插件目录", description: "打开技能与插件浏览视图。", action: "Open skills", defaultBinding: "" },
  { id: "manageTasks", group: "workspace", label: "管理定时任务", description: "打开自动化与定时任务管理面板。", action: "Manage automations", defaultBinding: "" },
  { id: "mcpSettings", group: "configure", label: "打开 MCP 设置", description: "直达设置中心 MCP 服务器配置页。", action: "MCP settings", defaultBinding: "" },
  { id: "personalitySettings", group: "configure", label: "打开个性化设置", description: "直达设置中心个性化与回复风格配置页。", action: "Personalization settings", defaultBinding: "Mod+Shift+I" },
  { id: "importExternalAgent", group: "configure", label: "导入外部智能体配置", description: "打开设置中心导入外部配置/智能体向导。", action: "Import external agent", defaultBinding: "" },
  { id: "openAvatarOverlay", group: "app", label: "显示迷你界面", description: "在任意位置显示迷你界面", action: "Show Mini", defaultBinding: "" },
  { id: "hideMiniOverlay", group: "app", label: "隐藏迷你界面", description: "隐藏迷你界面", action: "Hide Mini", defaultBinding: "" },
  { id: "wakeMiniOverlay", group: "app", label: "唤醒 Mini", description: "唤醒 Mini", action: "Wake Mini", defaultBinding: "" },
  { id: "tuckAwayMiniOverlay", group: "app", label: "收起 Mini", description: "收起 Mini", action: "Tuck away Mini", defaultBinding: "" },
  { id: "openPreview", label: "打开预览", description: "切换到代码工作区并显示预览。", action: "Open preview", defaultBinding: "", codeOnly: true },
  { id: "permissionMenu", label: "权限菜单", description: "在当前对话中打开权限选项。", action: "Permission menu", defaultBinding: "" },
  { id: "modelMenu", label: "模型菜单", description: "在当前对话中打开模型选项。", action: "Model menu", defaultBinding: "" },
  { id: "togglePlanMode", group: "thread", label: "切换计划模式", description: "在输入框中切换计划模式与默认模式（输入框内支持 Shift+Tab）。", action: "Toggle plan mode", defaultBinding: "" },
  { id: "toggleFastMode", group: "thread", nativeId: "composer.toggleFastMode", label: "切换快速模式", description: "切换模型的 Fast 速度档位。", action: "Toggle fast mode", defaultBinding: "" },
  { id: "increaseReasoningEffort", group: "thread", label: "提高推理强度", description: "将当前模型推理强度提高一档。", action: "Increase reasoning effort", defaultBinding: "" },
  { id: "decreaseReasoningEffort", group: "thread", label: "降低推理强度", description: "将当前模型推理强度降低一档。", action: "Decrease reasoning effort", defaultBinding: "" },
  { id: "cycleReasoningEffort", group: "thread", label: "轮换推理强度", description: "循环切换当前模型的推理强度档位。", action: "Cycle reasoning effort", defaultBinding: "" },
  { id: "openModelPicker", group: "thread", label: "打开模型选择器", description: "打开当前对话的模型选择器。", action: "Open model picker", defaultBinding: "Ctrl+Shift+M" },
  { id: "openRecentModels", group: "thread", label: "打开模型列表", description: "打开当前对话的模型选择列表。", action: "Open recent models", defaultBinding: "Alt+M" },
  { id: "openEnvironmentPicker", group: "thread", label: "打开环境选择器", description: "打开输入框的位置与环境选择器。", action: "Open environment picker", defaultBinding: "Mod+Alt+Shift+E" },
  { id: "openProjectPicker", group: "thread", label: "打开项目选择器", description: "在输入框中打开项目范围选择器。", action: "Open project picker", defaultBinding: "Mod+Alt+Shift+O" },
  { id: "toggleWorktreeMode", group: "thread", nativeId: "composer.toggleWorktreeMode", label: "切换隔离工作树", description: "在本地工作区与隔离工作树之间切换当前聊天。", action: "Toggle worktree mode", defaultBinding: "" },
  { id: "openGeneralSettings", label: "打开常规设置", description: "直接进入设置的常规页面。", action: "Open general settings", defaultBinding: "", codeOnly: true },
  { id: "terminal", group: "panels", nativeId: "toggleTerminal", label: "打开终端", description: "打开终端", action: "Open terminal", defaultBinding: "Ctrl+Backquote" },
  { id: "closePanel", label: "关闭当前面板", description: "关闭当前聚焦的面板，保留最后一个面板。", action: "Close focused panel", defaultBinding: "", codeOnly: true },
  { id: "leftSidebar", group: "panels", nativeId: "toggleSidebar", label: "切换侧栏", description: "显示或隐藏侧栏", action: "Toggle sidebar", defaultBinding: "Mod+Shift+S" },
  { id: "sideChat", label: "切换侧聊", description: "打开或收起右侧聊天。", action: "Toggle side chat", defaultBinding: "", codeOnly: true },
  { id: "saveFile", label: "保存文件", description: "保存当前编辑器文件。", action: "Save editor file", defaultBinding: "Mod+S", codeOnly: true },
  { id: "saveAllFiles", label: "保存全部文件", description: "保存所有已修改的编辑器文件。", action: "Save all editor files", defaultBinding: "Mod+Shift+S", codeOnly: true },
  { id: "closeEditor", label: "关闭编辑器标签", description: "关闭当前编辑器标签。", action: "Close editor tab", defaultBinding: "", codeOnly: true },
  { id: "nextConversation", group: "navigation", nativeId: "nextThread", label: "下一个侧栏项目", description: "切换到下一个侧栏项目", action: "Next sidebar item", defaultBinding: "Mod+Alt+BracketRight" },
  { id: "newWindow", label: "新建窗口", description: "新建窗口", action: "New Window", defaultBinding: "" },
  { id: "newProject", group: "workspace", label: "新建项目", description: "创建一个项目", action: "New project", defaultBinding: "" },
  { id: "openFolder", group: "workspace", label: "打开文件夹", description: "向 MiniCode 添加本地项目", action: "Open folder", defaultBinding: "Mod+O" },
  { id: "closeTab", label: "关闭标签页", description: "关闭标签页", action: "Close Tab", defaultBinding: "Mod+W" },
  { id: "closeWindow", group: "navigation", label: "关闭窗口", description: "关闭当前窗口", action: "Close window", defaultBinding: "Mod+W" },
  { id: "quit", label: "退出", description: "退出", action: "Quit", defaultBinding: "Mod+Q" },
  { id: "bottomPanel", group: "panels", nativeId: "toggleBottomPanel", label: "切换底部面板", description: "显示或隐藏底部面板", action: "Toggle bottom panel", defaultBinding: "Mod+J", codeOnly: true },
  { id: "pinnedSummary", group: "panels", nativeId: "togglePinnedSummary", label: "切换摘要", description: "切换摘要", action: "Toggle Pinned Summary", defaultBinding: "" },
  { id: "fileTree", group: "panels", nativeId: "toggleFileTreePanel", label: "切换导航面板", description: "显示或隐藏页面导航或代码查看器文件树", action: "Toggle navigation panel", defaultBinding: "Mod+Shift+E" },
  { id: "sidePanel", group: "panels", nativeId: "toggleSidePanel", label: "切换右侧栏", description: "切换右侧栏", action: "Toggle Changes Panel", defaultBinding: "Mod+Alt+B" },
  { id: "browserTab", group: "panels", nativeId: "newTab", label: "新建标签页", description: "打开新标签页", action: "New tab", defaultBinding: "Mod+T" },
  { id: "browserAddress", group: "navigation", nativeId: "focusBrowserAddressBar", label: "聚焦浏览器地址栏", description: "聚焦应用内浏览器地址栏", action: "Focus browser address bar", defaultBinding: "Mod+L" },
  { id: "goToLine", group: "navigation", label: "跳转到行", description: "在当前代码编辑器中跳转到指定行号。", action: "Go to line", defaultBinding: "Mod+L", codeOnly: true },
  { id: "browserReload", nativeId: "reloadBrowserPage", label: "重新加载浏览器页面", description: "重新加载浏览器页面", action: "Reload Browser Page", defaultBinding: "Mod+R" },
  { id: "browserHardReload", nativeId: "hardReloadBrowserPage", label: "强制重新加载浏览器页面", description: "强制重新加载浏览器页面", action: "Force Reload Browser Page", defaultBinding: "Mod+Shift+R" },
  { id: "browserBack", label: "浏览器后退", description: "浏览器后退", action: "Browser Back", defaultBinding: "Alt+ArrowLeft" },
  { id: "browserForward", label: "浏览器前进", description: "浏览器前进", action: "Browser Forward", defaultBinding: "Alt+ArrowRight" },
  { id: "find", label: "查找", description: "查找", action: "Find", defaultBinding: "Mod+F" },
  { id: "findNext", label: "下一个匹配项", description: "下一个匹配项", action: "Find Next", defaultBinding: "Mod+G" },
  { id: "findPrevious", label: "上一个匹配项", description: "上一个匹配项", action: "Find Previous", defaultBinding: "Shift+F3" },
  { id: "navigateBack", group: "navigation", label: "返回", description: "返回导航历史中的上一项", action: "Back", defaultBinding: "Mod+BracketLeft" },
  { id: "navigateForward", group: "navigation", label: "前进", description: "前进到导航历史中的下一项", action: "Forward", defaultBinding: "Mod+BracketRight" },
  { id: "previousConversation", group: "navigation", nativeId: "previousThread", label: "上一个侧栏项目", description: "切换到上一个侧栏项目", action: "Previous sidebar item", defaultBinding: "Mod+Alt+BracketLeft" },
  { id: "previousTab", group: "navigation", label: "上一个标签页", description: "切换到上一个标签页", action: "Previous tab", defaultBinding: "Mod+Shift+BracketLeft" },
  { id: "nextTab", group: "navigation", label: "下一个标签页", description: "切换到下一个标签页", action: "Next tab", defaultBinding: "Mod+Shift+BracketRight" },
  { id: "zoomIn", label: "放大", description: "放大", action: "Zoom In", defaultBinding: "Mod+Shift+Equal" },
  { id: "zoomOut", label: "缩小", description: "缩小", action: "Zoom Out", defaultBinding: "Mod+Minus" },
  { id: "zoomReset", label: "实际大小", description: "实际大小", action: "Actual Size", defaultBinding: "Mod+Digit0" },
  { id: "fullScreen", label: "切换全屏", description: "切换全屏", action: "Toggle Full Screen", defaultBinding: "F11" },
] as const;

export type ShortcutActionId = typeof SHORTCUT_DEFINITIONS[number]["id"];
export type ShortcutBindings = Record<ShortcutActionId, string[]>;

/** Cursor/VS Code aligned editor-local AI shortcuts (code mode). */
export const EDITOR_INLINE_AI_EDIT_SHORTCUT = "Mod+I";
export const EDITOR_ASK_SELECTION_SHORTCUT = "Mod+Shift+K";

const COMPOSER_SHORTCUT_EN_DESCRIPTIONS: Partial<Record<ShortcutActionId, string>> = {
  spotlightSearch: "Open Spotlight search across chats, actions, files, text, browser tabs, and skills.",
  goToLine: "Jump to a specific line number in the active code editor.",
  openReviewTab: "Open the workspace changes review tab in any mode.",
  toggleReviewTab: "Show or hide the workspace changes review tab in any mode.",
  toggleWorkspaceTabs: "Switch between Chat and tabs in full view, or show or hide tabs in split view",
  togglePlanMode: "Toggle plan mode in the composer (Shift+Tab inside composer).",
  toggleFastMode: "Toggle Fast speed tier for the active model.",
  increaseReasoningEffort: "Increase reasoning effort by one step.",
  decreaseReasoningEffort: "Decrease reasoning effort by one step.",
  cycleReasoningEffort: "Cycle through available reasoning effort levels.",
  openModelPicker: "Open the model picker for the active conversation.",
  openRecentModels: "Open the model picker list for the active conversation.",
  openEnvironmentPicker: "Open the location and environment picker in the composer.",
  openProjectPicker: "Open the project scope picker in the composer.",
  toggleWorktreeMode: "Switch the current chat between local workspace and isolated worktree.",
  temporaryChat: "Start a new temporary chat that is not persisted to history.",
  forkThread: "Branch a new chat from the current conversation.",
  nextThreadNeedingAttention: "Jump to the next chat awaiting approval, input, or unread updates.",
  clearAllUnreads: "Clear unread indicators across all chats and automations.",
  togglePriorityFilter: "Toggle the sidebar activity / priority view.",
  searchChatsPrevious: "Open chat switcher and cycle backwards.",
  previousRecentThread: "Switch to the previous recently visited chat (MRU).",
  nextRecentThread: "Switch to the next recently visited chat (MRU).",
  copyConversationPath: "Copy the full path identifier of the current conversation.",
  copyConversationMarkdown: "Copy the current chat as Markdown",
  "approval.approve": "Approve the active request",
  "approval.decline": "Decline the active request",
  "file.goToDefinition": "Open the definition of the selected file symbol",
  "file.findReferences": "Find usages of the selected file symbol",
  closeWindow: "Close the active window",
  keyboardShortcuts: "Customize keyboard shortcuts",
  "composer.queue": "Submit the current composer prompt as a queued message",
  "composer.steer": "Submit the current composer prompt as a steering message",
  stepWorkspaceLayout: "Cycle between full view, split view, hidden tabs, and side tabs.",
  showWorkspaceTabView: "Enter or exit full workspace tab view.",
  closeOtherTabs: "Close all open tabs except the active tab.",
  reopenClosedTab: "Reopen the most recently closed panel tab",
  editorNavigateBack: "Navigate backward in editor cursor location history.",
  editorNavigateForward: "Navigate forward in editor cursor location history.",
  focusMainChat: "Move focus back to the main chat composer.",
  focusSideChat: "Open and focus the side chat composer.",
  toggleChatFocus: "Switch focus between the main chat composer and the open side chat composer.",
  switchToMode1: "Switch workspace to Cowork mode.",
  switchToMode2: "Switch workspace to Code mode.",
  switchToMode3: "Switch workspace to Chat mode.",
  environmentAction1: "Run local environment action slot 1.",
  environmentAction2: "Run local environment action slot 2.",
  environmentAction3: "Run local environment action slot 3.",
  environmentAction4: "Run local environment action slot 4.",
  environmentAction5: "Run local environment action slot 5.",
  environmentAction6: "Run local environment action slot 6.",
  environmentAction7: "Run local environment action slot 7.",
  environmentAction8: "Run local environment action slot 8.",
  environmentAction9: "Run local environment action slot 9.",
  gitCommit: "Open Git commit or push workflow.",
  gitCreatePullRequest: "Create a Pull Request for the active branch.",
  gitCreateDraftPullRequest: "Create a draft Pull Request for the active branch.",
  gitCreateBranch: "Create and checkout a new Git branch.",
  gitMergePullRequest: "Merge the linked Pull Request.",
  gitOpenPullRequest: "Open the linked Pull Request on GitHub/GitLab.",
  gitToggleBlame: "Toggle inline Git blame annotations in the editor.",
  screenshotToCurrentChat: "Capture a screen region and attach it to the current chat.",
  screenshotToNewChat: "Capture a screen region and attach it to a new chat.",
  browserToggleAnnotationMode: "Toggle annotation mode in the embedded browser.",
  browserBookmarkPage: "Save or edit the current browser page in bookmarks",
  composerSubmit: "Send the current composer message",
  composerSubmitInBackground: "Submit the composer message in the background.",
  composerCaptureAppshot: "Capture a frontmost app snapshot into the composer.",
  composerAddPhotos: "Pick photos to attach to the composer.",
  composerAddFiles: "Pick files to attach to the composer.",
  composerToggleDictation: "Start or stop composer voice dictation.",
  composerStartVoiceMode: "Start or end voice chat.",
  toggleTraceRecording: "Start or stop diagnostic trace recording.",
  toggleDebugModal: "Open or close the developer debug and GPU tearing isolation panel.",
  forceReloadSkills: "Reload all skills from disk.",
  openSkills: "Open the skills and plugins catalog.",
  manageTasks: "Open scheduled automations and tasks.",
  mcpSettings: "Open MCP server settings.",
  personalitySettings: "Open personalization and tone settings.",
  importExternalAgent: "Open the external agent import wizard.",
  openAvatarOverlay: "Show Mini from anywhere",
  hideMiniOverlay: "Hide Mini",
  wakeMiniOverlay: "Wake Mini",
  tuckAwayMiniOverlay: "Tuck away Mini",
};

export const translateShortcutLabel = (
  definition: typeof SHORTCUT_DEFINITIONS[number],
  tr: Translate,
  locale?: string,
): string => {
  if (numberShortcutGroup(definition.id) || definition.id in COMPOSER_SHORTCUT_EN_DESCRIPTIONS) {
    return locale === "en-US" ? definition.action : definition.label;
  }
  return tr(definition.label as TranslationKey);
};

export const translateShortcutDescription = (
  definition: typeof SHORTCUT_DEFINITIONS[number],
  tr: Translate,
  locale?: string,
): string => {
  const numberGroup = numberShortcutGroup(definition.id);
  if (numberGroup) return locale === "en-US" ? sourceDefaults[`codex.commandDescription.${numberGroup.description}`] : definition.description;
  const enDesc = COMPOSER_SHORTCUT_EN_DESCRIPTIONS[definition.id];
  if (enDesc) {
    return locale === "en-US" ? enDesc : definition.description;
  }
  return tr(definition.description as TranslationKey);
};

const SECONDARY_SHORTCUTS: Partial<Record<ShortcutActionId, string[]>> = {
  newConversation: ["Mod+Shift+O"], leftSidebar: ["Mod+B"], closeTab: ["Mod+F4"],
  previousConversation: ["Mod+Alt+ArrowLeft"], nextConversation: ["Mod+Alt+ArrowRight"],
  zoomIn: ["Mod+Equal"], commandPalette: ["Mod+Shift+P"],
};
const isMacNavigatorPlatform = () => typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
const defaultFindPreviousBinding = () => isMacNavigatorPlatform() ? "Mod+Shift+G" : "Shift+F3";
export const defaultBrowserBackBinding = () => isMacNavigatorPlatform() ? "Mod+ArrowLeft" : "Alt+ArrowLeft";
export const defaultBrowserForwardBinding = () => isMacNavigatorPlatform() ? "Mod+ArrowRight" : "Alt+ArrowRight";

export const getDefaultShortcutBindings = (): ShortcutBindings => Object.fromEntries(
  SHORTCUT_DEFINITIONS.map((definition) => [definition.id,
    definition.id === "redoAppAction"
      ? isMacNavigatorPlatform() ? ["Mod+Shift+Z"] : ["Mod+Y", "Mod+Shift+Z"]
      : definition.id === "findPrevious" ? [defaultFindPreviousBinding()]
      // 897228, file.navigateBack uses Control (not Command) on macOS.
      : definition.id === "editorNavigateBack" && isMacNavigatorPlatform() ? ["Ctrl+Minus"]
      : definition.id === "browserBack" ? [defaultBrowserBackBinding()]
      : definition.id === "browserForward" ? [defaultBrowserForwardBinding()]
      // Codex 49173 (270627.66703f211d.js) platform defaults.
      : definition.id === "openAvatarOverlay"
        ? (isMacNavigatorPlatform() ? ["Alt+Space"] : ["Super+Alt+P"])
      : definition.id === "copyWorkingDirectory"
        ? isMacNavigatorPlatform() ? ["Mod+Shift+C", "Mod+Alt+Shift+C"] : ["Mod+Shift+C"]
      : definition.id === "composerToggleDictation"
        ? isMacNavigatorPlatform() ? ["Mod+Shift+D", "Ctrl+Shift+D"] : ["Mod+Shift+D"]
      : definition.id === "composerStartVoiceMode" ? (isMacNavigatorPlatform() ? ["Ctrl+Shift+V"] : [])
      : definition.id === "openRecentModels" ? [isMacNavigatorPlatform() ? "Ctrl+Mod+M" : "Alt+M"]
      // Codex electron only binds toggleChatFocus on macOS; elsewhere Command/Cmd+Slash owns shortcut help.
      : definition.id === "toggleChatFocus" ? (isMacNavigatorPlatform() ? ["Ctrl+Slash"] : [])
      : definition.id === "focusMainChat" ? (isMacNavigatorPlatform() ? [] : ["Alt+L"])
      : definition.id === "fullScreen" ? [isMacNavigatorPlatform() ? "Ctrl+Mod+F" : "F11"]
      // Codex 49173, 182679.3d3ec8027c.js (cbxg). Tab uses physical Control
      // even on macOS, where only the bracket keys use Command.
      : definition.id === "previousTab" ? [definition.defaultBinding, ...(isMacNavigatorPlatform() ? [] : ["Ctrl+PageUp"]), "Ctrl+Shift+Tab"]
      : definition.id === "nextTab" ? [definition.defaultBinding, ...(isMacNavigatorPlatform() ? [] : ["Ctrl+PageDown"]), "Ctrl+Tab"]
      : [...(definition.defaultBinding ? [definition.defaultBinding] : []), ...(SECONDARY_SHORTCUTS[definition.id] || [])]]),
) as ShortcutBindings;

export const DEFAULT_SHORTCUT_BINDINGS = getDefaultShortcutBindings();

export function shortcutDefaultsForTarget(target: PrimaryNumberShortcutTarget): ShortcutBindings {
  const defaults = { ...DEFAULT_SHORTCUT_BINDINGS };
  for (const group of NUMBER_SHORTCUT_GROUPS) group.commandIds.forEach((command, index) => {
    defaults[command] = [numberShortcutBinding(group, index + 1, target)];
  });
  return defaults;
}

export const isCodeShortcut = (action: ShortcutActionId): boolean => {
  const definition = SHORTCUT_DEFINITIONS.find(definition => definition.id === action)!;
  return "codeOnly" in definition && definition.codeOnly;
};

/** Desktop-shell-only shortcuts that cannot be intercepted or performed in Web/browser mode. */
export const DESKTOP_ONLY_SHORTCUT_ACTIONS = new Set<ShortcutActionId>([
  "newWindow",
  "quit",
  "fullScreen",
  "zoomIn",
  "zoomOut",
  "zoomReset",
]);

export const isDesktopOnlyShortcut = (action: ShortcutActionId): boolean =>
  DESKTOP_ONLY_SHORTCUT_ACTIONS.has(action) || !!numberShortcutGroup(action)?.target;

const ELECTRON_KEYS: Record<string, string> = {
  Backquote: "`", Backslash: "\\", BracketLeft: "[", BracketRight: "]", Comma: ",", Equal: "=", Minus: "-", Period: ".",
  Semicolon: ";", Slash: "/", ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down",
  NumpadAdd: "numadd", NumpadSubtract: "numsub", NumpadMultiply: "nummult", NumpadDivide: "numdiv", NumpadDecimal: "numdec", NumpadEnter: "Enter",
};

export const shortcutChords = (binding: string): string[] => binding.trim().split(/\s+/).filter(Boolean);

// Electron-only commands have one chord. Webview commands still route through
// the native menu when invoked, but their configured sequences belong to the renderer.
const SINGLE_CHORD_ACTIONS = new Set<ShortcutActionId>([
  "commandPalette", "globalSearch", "renameThread", "copyDeeplink", "copyWorkingDirectory", "composerSubmit",
  "newWindow", "closeTab", "browserToggleAnnotationMode", "browserBookmarkPage", "browserReload", "browserHardReload", "quit", "zoomIn", "zoomOut", "zoomReset", "fullScreen",
]);
export const allowsShortcutSequences = (action: ShortcutActionId): boolean => !SINGLE_CHORD_ACTIONS.has(action);

export const toElectronAccelerator = (binding: string): string | null => shortcutChords(binding).length === 1 ? binding.split("+").map(token =>
  token === "Mod" ? "CommandOrControl" : ELECTRON_KEYS[token]
    ?? (/^Digit\d$/.test(token) ? token.slice(5) : /^Numpad\d$/.test(token) ? `num${token.slice(6)}` : token),
).join("+") : null;

// Desktop 49173, Zdq9.e → SdMh.N and early-bootstrap-601 sO. These
// commands also run when a native browser guest owns keyboard focus.
export function supportsBrowserBinding(action: ShortcutActionId, binding: string): boolean {
  if (action !== "browserToggleAnnotationMode" && action !== "browserBookmarkPage") return true;
  const accelerator = toElectronAccelerator(binding);
  if (!accelerator || /\s/u.test(accelerator)) return false;
  const parts = accelerator.split("+").filter(Boolean);
  const primary = /^(?:CmdOrCtrl|CommandOrControl|Command|Cmd|Ctrl|Control|Alt|Option)$/i;
  const keys = parts.filter(part => !primary.test(part) && !/^shift$/i.test(part));
  return keys.length === 1 && (parts.some(part => primary.test(part)) || /^F(?:[1-9]|1\d|2[0-4])$/i.test(keys[0]));
}

const BINDING_FROM_ELECTRON_KEYS: Record<string, string> = {
  Left: "ArrowLeft", Right: "ArrowRight", Up: "ArrowUp", Down: "ArrowDown",
  "`": "Backquote", "\\": "Backslash", "[": "BracketLeft", "]": "BracketRight", ",": "Comma", "=": "Equal",
  "-": "Minus", ".": "Period", ";": "Semicolon", "/": "Slash",
  numadd: "NumpadAdd", numsub: "NumpadSubtract", nummult: "NumpadMultiply", numdiv: "NumpadDivide", numdec: "NumpadDecimal",
};

/** Convert an Electron accelerator registered in the main process back to a renderer shortcut binding. */
export const bindingFromElectronAccelerator = (accelerator: string | null | undefined): string => {
  const raw = String(accelerator ?? "").trim();
  if (!raw) return "";
  const mac = navigator.platform.startsWith("Mac");
  return raw.split("+").filter(Boolean).map((token) => {
    if (token === "CommandOrControl" || token === "CmdOrCtrl") return "Mod";
    if (token === "Command" || token === "Cmd" || token === "Super") return mac ? "Mod" : "Command";
    if (token === "Control") return "Ctrl";
    if (token === "Alt" || token === "Option") return "Alt";
    if (/^[0-9]$/.test(token)) return `Digit${token}`;
    return BINDING_FROM_ELECTRON_KEYS[token] ?? token;
  }).join("+");
};

export const nativeMenuAccelerators = (bindings: ShortcutBindings): Record<ShortcutActionId, string | null> =>
  Object.fromEntries(SHORTCUT_DEFINITIONS.map(definition => [definition.id,
    bindings[definition.id].map(toElectronAccelerator).find(accelerator => accelerator !== null) ?? null])) as Record<ShortcutActionId, string | null>;

export const nativeMenuBindings = (bindings: ShortcutBindings): Record<ShortcutActionId, string[]> =>
  Object.fromEntries(SHORTCUT_DEFINITIONS.map(definition => [definition.id,
    bindings[definition.id].map(toElectronAccelerator).filter((accelerator): accelerator is string => accelerator !== null)])) as Record<ShortcutActionId, string[]>;

export const nativeShortcutOverrides = (bindings: ShortcutBindings): ShortcutActionId[] =>
  SHORTCUT_DEFINITIONS.filter(definition => JSON.stringify(bindings[definition.id]) !== JSON.stringify(DEFAULT_SHORTCUT_BINDINGS[definition.id])).map(definition => definition.id);

export const hasNumberShortcutConflicts = (bindings: ShortcutBindings, primaryTarget: PrimaryNumberShortcutTarget, codeMode: boolean,
  overrideActions = nativeShortcutOverrides(bindings)): boolean => {
  const customBindings = overrideActions
    .filter(action => codeMode || !isCodeShortcut(action))
    .flatMap(action => bindings[action]);
  const modifiers = [
    { ctrlKey: true, metaKey: false, altKey: false },
    { ctrlKey: false, metaKey: true, altKey: false },
    { ctrlKey: false, metaKey: false, altKey: true },
  ];
  return Array.from({ length: 9 }, (_, index) => String(index + 1)).some(key => modifiers.some(modifier => {
    const event = { key, code: `Digit${key}`, shiftKey: false, ...modifier };
    return numberedShortcut(event, primaryTarget) !== null
      && customBindings.some(binding => shortcutsEqual(binding, shortcutFromEvent(event)!));
  }));
};

export const NATIVE_MENU_SHORTCUT_ACTIONS: readonly ShortcutActionId[] = [
  "undoAppAction", "redoAppAction",
  "commandPalette", "settings", "shortcutHelp", "newConversation", "temporaryChat", "globalSearch", "terminal", "leftSidebar",
  "newProjectlessTask", "copyLastCodeBlock", "deleteChat", "markThreadUnread", "openThreadInNewWindow",
  "renameThread", "toggleThreadPin", "archiveThread", "copyDeeplink", "copyWorkingDirectory", "openSideChat",
  "newWindow", "newProject", "openFolder", "closeTab", "quit", "bottomPanel", "pinnedSummary", "fileTree", "sidePanel",
  "browserTab", "browserAddress", "browserReload", "browserHardReload", "browserBack", "browserForward", "find", "findNext", "findPrevious",
  "navigateBack", "navigateForward", "previousConversation", "nextConversation", "previousTab", "nextTab", "zoomIn", "zoomOut", "zoomReset", "fullScreen",
];

export const nativeShortcutAction = (event: KeyboardEvent, bindings: ShortcutBindings, codeMode: boolean): ShortcutActionId | undefined =>
  NATIVE_MENU_SHORTCUT_ACTIONS.find(action => (codeMode || !isCodeShortcut(action)) && matchesShortcut(event, bindings[action]));

const MODIFIER_CODES = new Set(["ControlLeft", "ControlRight", "MetaLeft", "MetaRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight"]);
export const isModifierOnlyShortcutEvent = (event: Pick<KeyboardEvent, "code" | "key">): boolean =>
  MODIFIER_CODES.has(event.code) || ["Control", "Meta", "Alt", "AltGraph", "Shift"].includes(event.key);
const KEY_TOKENS: Record<string, string> = {
  "\\": "Backslash",
  ",": "Comma",
  ".": "Period",
  "=": "Equal",
  "+": "Equal",
  "-": "Minus",
  ";": "Semicolon",
  "/": "Slash",
  " ": "Space",
  "0": "Digit0",
};

const keyTokenFromEvent = (event: Pick<KeyboardEvent, "code" | "key">): string => {
  if (event.code.startsWith("Key")) return event.code.slice(3).toUpperCase();
  if (event.code.startsWith("Digit")) return event.code;
  if (event.code && !MODIFIER_CODES.has(event.code)) return event.code;
  if (KEY_TOKENS[event.key]) return KEY_TOKENS[event.key];
  if (event.key.length === 1) return event.key.toUpperCase();
  return event.key;
};

export const shortcutFromEvent = (
  event: Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): string | null => {
  if (isModifierOnlyShortcutEvent(event)) return null;
  const key = keyTokenFromEvent(event);
  if (!key) return null;
  const includeShift = event.shiftKey && !(key === "Equal" && event.key === "+");
  const mac = navigator.platform.startsWith("Mac");
  const modifiers = [
    event.ctrlKey ? mac ? "Ctrl" : "Mod" : "",
    event.metaKey ? mac ? "Mod" : "Command" : "",
    event.altKey ? "Alt" : "",
    includeShift ? "Shift" : "",
  ].filter(Boolean);
  return [...modifiers, key].join("+");
};

const resolvedChord = (binding: string): string => [...new Set(binding
  .split("+")
  .map(token => token === "Mod" ? navigator.platform.startsWith("Mac") ? "Command" : "Ctrl"
    : /^\d$/.test(token) ? `Digit${token}` : token))]
  .sort()
  .join("+");

const resolvedShortcut = (binding: string): string => shortcutChords(binding).map(resolvedChord).join(" ");

export const shortcutsEqual = (left: string, right: string): boolean => resolvedShortcut(left) === resolvedShortcut(right);

export const matchesShortcut = (event: KeyboardEvent, binding: string | readonly string[]): boolean => {
  if (typeof binding !== "string") return binding.some(chord => matchesShortcut(event, chord));
  if (shortcutChords(binding).length !== 1) return false;
  const chord = shortcutFromEvent(event);
  return chord !== null && shortcutsEqual(chord, binding);
};

const KEY_LABELS: Record<string, string> = {
  Backslash: "\\",
  Comma: ",",
  Period: ".",
  Equal: "+",
  Minus: "-",
  Semicolon: ";",
  Slash: "/",
  Space: "Space",
  Tab: "Tab",
  Backquote: "`",
  BracketLeft: "[",
  BracketRight: "]",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

export const formatShortcut = (binding: string | readonly string[]): string => {
  if (typeof binding !== "string") return binding.map(formatShortcut).join(" / ");
  if (!binding) return "";
  if (shortcutChords(binding).length > 1) return shortcutChords(binding).map(formatShortcut).join(" ");
  return binding
    .split("+")
    .map((token) => token === "Mod" ? (navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl")
      : token === "Ctrl" ? (navigator.platform.startsWith("Mac") ? "⌃" : "Ctrl")
        : token === "Command" ? (navigator.platform.startsWith("Mac") ? "⌘" : navigator.platform.startsWith("Linux") ? "Super" : "Win")
          : token.startsWith("Digit") ? token.slice(5) : KEY_LABELS[token] ?? token)
    .join(" + ");
};

export const formatShortcutForDisplay = (binding: string | readonly string[]): string => {
  if (typeof binding !== "string") return binding.map(formatShortcutForDisplay).join(" / ");
  if (shortcutChords(binding).length > 1) return shortcutChords(binding).map(formatShortcutForDisplay).join(" ");
  const mac = navigator.platform.startsWith("Mac");
  const command = mac ? "Command" : navigator.platform.startsWith("Linux") ? "Super" : "Win";
  const modifiers = new Set<string>();
  const keys: string[] = [];
  for (const token of binding.split("+").filter(Boolean)) {
    if (token === "Mod") modifiers.add(mac ? "Command" : "Ctrl");
    else if (["Command", "Cmd", "Super"].includes(token)) modifiers.add(command);
    else if (["Ctrl", "Control"].includes(token)) modifiers.add("Ctrl");
    else if (["Alt", "Option"].includes(token)) modifiers.add("Alt");
    else if (token === "Shift") modifiers.add("Shift");
    else keys.push(/^Digit\d$/.test(token) ? token.slice(5)
      : token === "Enter" ? "⏎" : token === "Escape" ? "Esc" : KEY_LABELS[token] ?? token);
  }
  if (mac && keys.length === 1 && keys[0] === "/" && modifiers.has("Shift")) {
    modifiers.delete("Shift"); keys[0] = "?";
  }
  if (mac) {
    const glyphs: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Command: "⌘" };
    return ["Ctrl", "Alt", "Shift", "Command"].filter(token => modifiers.has(token)).map(token => glyphs[token]).join("") + keys.join("+");
  }
  return [...["Ctrl", "Alt", "Shift", "Super", "Win"].filter(token => modifiers.has(token)), ...keys].join("+");
};

export const shortcutPrefixesConflict = (left: string, right: string): boolean => {
  const leftChords = shortcutChords(left), rightChords = shortcutChords(right);
  const length = Math.min(leftChords.length, rightChords.length);
  return length > 0 && leftChords.slice(0, length).every((chord, index) => shortcutsEqual(chord, rightChords[index]));
};

// Codex 5-group context coexistence exemption matrix (400187.2ef54b8a93.js@1525661, aligned with desktop/preferences.js).
export const SHORTCUT_COEXISTENCE_GROUPS: readonly (readonly string[])[] = [
  ["closeTab", "closeWindow"],
  ["goToLine", "focusBrowserAddressBar", "browserAddress"],
  ["browser.bookmarkPage", "browserBookmarkPage", "presentation.duplicateSelection"],
  ["file.goToDefinition", "navigateForward"],
  ["composer.toggleDictation", "composerToggleDictation", "globalDictationHold", "globalDictationSingleTap"],
] as const;

export const canShortcutsCoexist = (actionA: string, actionB: string): boolean => {
  if (!actionA || !actionB || actionA === actionB) return true;
  if (
    (actionA === "globalDictationHold" && actionB === "globalDictationSingleTap")
    || (actionA === "globalDictationSingleTap" && actionB === "globalDictationHold")
  ) {
    return false;
  }
  if (
    ((actionA === "leftSidebar" || actionA === "toggleSidebar") && actionB === "saveAllFiles")
    || (actionA === "saveAllFiles" && (actionB === "leftSidebar" || actionB === "toggleSidebar"))
  ) {
    return true;
  }
  if (
    (actionA === "workspaceSearch" && actionB === "showWorkspaceTabView")
    || (actionA === "showWorkspaceTabView" && actionB === "workspaceSearch")
  ) {
    return true;
  }
  return SHORTCUT_COEXISTENCE_GROUPS.some((group) => group.includes(actionA) && group.includes(actionB));
};

export const shortcutActionsShareBinding = (left: ShortcutActionId, right: ShortcutActionId): boolean =>
  canShortcutsCoexist(left, right);

export const FIXED_SHORTCUT_ACTIONS = ["find", "findNext", "findPrevious"] as const;
const fixedShortcutBindings = (action: typeof FIXED_SHORTCUT_ACTIONS[number]) =>
  action === "findPrevious" ? [defaultFindPreviousBinding()] : DEFAULT_SHORTCUT_BINDINGS[action];
export const fixedShortcutConflict = (candidate: string) => FIXED_SHORTCUT_ACTIONS.find(action =>
  fixedShortcutBindings(action).some(binding => shortcutsEqual(binding, shortcutChords(candidate)[0] ?? "")));

export const findShortcutConflicts = (bindings: ShortcutBindings, actionId: ShortcutActionId, candidate: string,
  previousBinding?: string): { definition: typeof SHORTCUT_DEFINITIONS[number]; binding: string; reassignable: boolean }[] => {
  const fixed = fixedShortcutConflict(candidate);
  if (fixed) return [{ definition: SHORTCUT_DEFINITIONS.find(definition => definition.id === fixed)!,
    binding: fixedShortcutBindings(fixed)[0], reassignable: false }];
  return SHORTCUT_DEFINITIONS.flatMap(definition => {
    if (shortcutActionsShareBinding(actionId, definition.id) && actionId !== definition.id) return [];
    return bindings[definition.id].flatMap(binding => {
      if (definition.id === actionId && (binding === previousBinding || shortcutsEqual(binding, candidate))) return [];
      return shortcutPrefixesConflict(binding, candidate) ? [{ definition, binding,
        reassignable: definition.id !== actionId && shortcutsEqual(binding, candidate) }] : [];
    });
  });
};

export const findShortcutConflict = (
  bindings: ShortcutBindings,
  actionId: ShortcutActionId,
  candidate: string,
): typeof SHORTCUT_DEFINITIONS[number] | null => findShortcutConflicts(bindings, actionId, candidate)[0]?.definition ?? null;
