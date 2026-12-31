import type { Tab } from "./settings-shared";
import type { TranslationKey, useI18n } from "../i18n";
import { createNativeTextMatcher } from "../lib/native-text-matcher";
import { notificationSoundOptions } from "../desktop/notification-sounds";
import { browserSiteEntries, browserSiteSearchCategory } from "./browser-site-navigation";

export type SettingsSearchPlatform = "darwin" | "win32" | "linux";
export type SettingsOptionMeta = {
  settingId?: string;
  platforms?: readonly SettingsSearchPlatform[];
  requiresBottomPanel?: boolean;
  requiresTranslucency?: boolean;
  featureFlag?: "agent_editor";
  enTitle?: string;
  enDescription?: string;
  titleId?: string;
  titleValues?: Record<string, string>;
  descriptionId?: string;
  descriptionValues?: Record<string, string>;
  keywordsId?: TranslationKey;
  choices?: (platform?: string) => readonly { value: string; labelId: string }[];
};
type SettingsOption = {
  tab: Tab;
  title: string;
  description: string;
  keywords: string;
} & SettingsOptionMeta;
type OptionEntry =
  | [TranslationKey, TranslationKey, string]
  | [TranslationKey, TranslationKey, string, SettingsOptionMeta]
  | [string, string, string, SettingsOptionMeta & { enTitle: string; enDescription: string }];
const options = (tab: Tab, entries: OptionEntry[]): SettingsOption[] =>
  entries.map(([title, description, keywords, meta]) => ({ tab, title, description, keywords, ...meta }));

// 139892.6783df5362.js, VqFf.z is shared by the catalog and sPQ7.F's group heading.
export const VIEWER_FILES_SETTING = {
  tab: "fileTypeHandlers", settingId: "file-handlers-files", titleId: "settings.viewers.files",
  descriptionId: "settings.viewers.filesDescription", title: "文件", enTitle: "Files",
  description: "选择一个插件，用于打开特定扩展名的文件。", enDescription: "Choose a plugin to open files with a particular extension.",
  keywords: "viewers file type handlers extensions plugin 查看器 文件类型 扩展名 插件 处理程序",
} as const satisfies SettingsOption;

// 323384.df36200833.js, GocZ.GI and GocZ.k8. Search includes every choice,
// while the filter in fwVb only matches the currently selected shortcut.
export const EXTERNAL_BROWSER_SHORTCUT_SETTING = {
  tab: "shortcuts", settingId: "keyboard-shortcut-external-browser-link",
  titleId: "settings.keyboardShortcuts.externalBrowserLinkShortcut.title",
  descriptionId: "settings.keyboardShortcuts.externalBrowserLinkShortcut.description",
  title: "在默认浏览器中打开网页链接", description: "按住指定按键并点击网页链接，即可在系统默认浏览器中打开该链接",
  keywords: "external browser link modifier click Ctrl Alt Shift 修饰键 单击",
  choices: () => (["unassigned", "primary", "alt", "primaryShift"] as const).map(value => ({
    value, labelId: "settings.keyboardShortcuts.externalBrowserLinkShortcut." + value,
  })),
} as const satisfies SettingsOption;

// Source ID from SN7i.b -> pO0d.GC -> AWNZ.ic; never derive this from a title.
// T2DM.w, 950469.a065d71f99.js. The same entry anchors the row and search.
export const SPEED_SETTING = {
  tab: "general", settingId: "general-speed", titleId: "settings.agent.speed.label", title: "速度", enTitle: "Speed",
  descriptionId: "settings.agent.speed.description", description: "选择 MiniCode 在聊天、子智能体和压缩中的运行速度",
  enDescription: "Choose how quickly MiniCode runs across chats, subagents, and compaction", keywords: "",
} as const satisfies SettingsOption;

// 950469.01942da596.js shares these IDs between the catalog and the row.
export const APPEARANCE_SETTING_IDS = {
  spellCheck: "general-composer-spell-check",
  diffMarkers: "appearance-diff-markers",
  separateModes: "appearance-separate-modes",
  // 950469.01942da596.js dsv6 / 210604.3d30f3a878.js dsv6.
  highContrast: "accessibility-high-contrast",
} as const;

// 86746.29b39dbf81.js X / 766753.fa071afa4d.js: Voice section search entries.
export const VOICE_SETTING_IDS = {
  realtimeVoice: "voice-realtime-voice",
  screenContext: "voice-screen-context",
  realtimeHotkey: "voice-realtime-hotkey",
  playbackDucking: "voice-playback-ducking",
} as const;

// 193643.a83ed1265d.js, Hu5Z.B / Hu5Z.f. Mini mode registers the
// collection, creator, shortcut, visibility choices and selected pet size.
export const PET_SETTINGS = {
  collection: { tab: "pets", settingId: "pets-collection", titleId: "settings.mini.pets.title",
    title: "我的智能伙伴", enTitle: "My pets", description: "", enDescription: "", keywords: "" },
  create: { tab: "pets", settingId: "pets-create-mini", titleId: "settings.mini.pets.create.accessibleLabel",
    title: "创建智能伙伴", enTitle: "Create pet", description: "", enDescription: "", keywords: "" },
  // openAvatarOverlay in 182679.594c9523ce.js uses the command title from 210604.3d30f3a878.js.
  shortcut: { tab: "pets", settingId: "pets-mini-shortcut", titleId: "codex.command.showMiniOverlay",
    title: "显示迷你界面", enTitle: "Show Mini", description: "", enDescription: "", keywords: "" },
  visibility: { tab: "pets", settingId: "pets-visibility", titleId: "settings.pets.visibility",
    title: "可见性", enTitle: "Visibility", descriptionId: "settings.pets.visibility.description",
    description: "选择让 Mini 常驻桌面还是按需显示", enDescription: "Choose whether your Mini stays on your desktop or appears on demand", keywords: "",
    choices: () => [{ value: "on-demand", labelId: "settings.pets.visibility.onDemand" },
      { value: "always-visible", labelId: "settings.pets.visibility.alwaysVisible" }] },
  size: { tab: "pets", settingId: "pets-size", titleId: "settings.pets.size", title: "智能伙伴大小", enTitle: "Pet size",
    descriptionId: "settings.pets.size.description", description: "调整智能伙伴大小", enDescription: "Adjust the size of your pet", keywords: "" },
} as const satisfies Record<string, SettingsOption>;

export const AVAILABLE_REASONING_SETTING_ID = "general-available-reasoning-efforts";
export const AUTO_ARCHIVE_SETTING_ID = "general-auto-archive";
// 49173 webview.asar 950469.k7qQ.J / PHk2.I.
export const GENERAL_PLUGINS_SETTING = {
  tab: "general", settingId: "general-plugins", titleId: "settings.general.plugins.label",
  title: "插件", enTitle: "Plugins", descriptionId: "settings.general.plugins.description",
  description: "允许 MiniCode 使用已安装的插件", enDescription: "Allow MiniCode to use your connected plugins",
  keywords: "plugins enable feature 启用 插件",
} as const satisfies SettingsOption;
// 49173 webview.asar 950469.Cp5G supplies the same description values to search and se.
export const ROLLOUT_COMPRESSION_SETTING = {
  tab: "general", settingId: "general-rollout-compression", titleId: "settings.general.rolloutCompression.label",
  title: "压缩本地保存的聊天历史记录", enTitle: "Compress local chat history",
  descriptionId: "settings.general.rolloutCompression.description", descriptionValues: { appName: "MiniCode" },
  description: "压缩较早的本地聊天历史记录，以节省磁盘空间。重启 {appName} 后更改生效。",
  enDescription: "Save disk space by compressing older local chat history. Restart {appName} to apply changes.",
  keywords: "compress local history storage 压缩 历史 记录",
} as const satisfies SettingsOption;
// 49173, 950469.eu0d.H / 509236.EFBB.P. The product name stays untranslated.
export const PERSISTENT_MODE_SETTING = {
  tab: "general", settingId: "general-persistent-mode",
  titleId: "composer.persistentTip.title.withNames", titleValues: { persistentName: "Persistent" },
  title: "Persistent 模式", enTitle: "Persistent mode",
  descriptionId: "settings.general.persistentMode.description",
  description: "持续处理长时间运行的任务。你可能会更快达到使用限额。",
  enDescription: "Keep working on long-running tasks. You may reach your usage limits sooner.",
  keywords: "Persistent mode",
} as const satisfies SettingsOption;
// iV9M.cp and iV9M.dT identify the rows rendered by ZjnI via pO0d.GC.
export const NOTIFICATION_SETTINGS = {
  turnMode: {
    tab: "notifications", settingId: "notifications-turn-completion-notifications",
    titleId: "notifications.turnMode.label", title: "轮次完成通知", enTitle: "Turn completion notifications",
    choices: () => [
      { value: "never", labelId: "notifications.turnMode.off" },
      { value: "onlyWhenUnfocused", labelId: "notifications.turnMode.unfocused" },
      { value: "always", labelId: "notifications.turnMode.always" },
    ],
    description: "设置 MiniCode 完成后何时提醒你", keywords: "notifications turn completion finish alert 轮次 完成 通知 提醒",
  },
  permissions: {
    tab: "notifications", settingId: "notifications-permission-notifications",
    titleId: "notifications.permissions.label", title: "启用权限通知", enTitle: "Enable permission notifications",
    descriptionId: "notifications.permissions.threadDescription", description: "当对话串需要你批准时显示提醒",
    enDescription: "Show alerts when a thread needs your approval", keywords: "notifications permission approval alert 启用 权限 通知 提醒",
  },
  questions: {
    tab: "notifications", settingId: "notifications-question-notifications",
    titleId: "notifications.questions.label", title: "启用问题通知", enTitle: "Enable question notifications",
    descriptionId: "notifications.questions.threadDescription", description: "当对话串中有人提问时显示提醒",
    enDescription: "Show alerts when a thread asks a question", keywords: "notifications question prompt alert 启用 问题 通知 提醒",
  },
  dot: {
    tab: "notifications", settingId: "notifications-dot-notifications",
    titleId: "notifications.dot.label", title: "启用 dot 通知", enTitle: "Enable dot notifications",
    descriptionId: "notifications.dot.messagesAndRequestsDescription", description: "当 dot 向你发送消息或需要你提供意见时显示提醒",
    enDescription: "Show alerts when a dot messages you or needs your input", keywords: "notifications dot alert message input 启用 dot 通知 提醒",
  },
  sound: {
    tab: "notifications", settingId: "notifications-notification-sound",
    titleId: "notifications.sound.label", title: "通知提示音", enTitle: "Notification sound",
    choices: notificationSoundOptions,
    descriptionId: "notifications.sound.description", description: "任务完成、请求权限和提问时的提示音",
    enDescription: "Sound for task completion, permission requests, and questions", keywords: "notifications sound audio custom wav chime 通知 提示音 声音",
  },
} as const satisfies Record<string, SettingsOption>;

// 26.1212.21740, 751531.405da9ab0e.js FMyD.e and EYQD.$. IgyW.eN
// registers the local-only row separately from the account and AGENTS.md rows.
export const PERSONALIZATION_SETTING_IDS = {
  enable: "personalization-enable-codex-memories",
  toolAssisted: "personalization-tool-assisted-codex-memories",
  reset: "personalization-reset-codex-memories",
  localInstructions: "personalization-codex-local-instructions",
} as const;

export function isPersonalizationMemorySetting(settingId?: string): boolean {
  return settingId === PERSONALIZATION_SETTING_IDS.enable
    || settingId === PERSONALIZATION_SETTING_IDS.toolAssisted
    || settingId === PERSONALIZATION_SETTING_IDS.reset;
}

export function isPersonalizationMemorySearchSettingAvailable(settingId: string | undefined, hostMemoryReady: boolean): boolean {
  return !isPersonalizationMemorySetting(settingId) || hostMemoryReady;
}

// Codex 26.1209.41427, 736060.734847ecf3.js: wX1B.wY / Yf. The search
// catalog and pO0d.GC rows use the same IDs, titles and descriptions.
export const STORAGE_SETTINGS = {
  cleanup: {
    tab: "storage", settingId: "storage-clean-up-old-chats", keywords: "",
    titleId: "settings.storage.cleanup.title", title: "清理旧聊天", enTitle: "Clean up old chats",
    descriptionId: "settings.storage.cleanup.description", description: "永久删除前，请先查看聊天及其子智能体",
    enDescription: "Review chats and their subagents before permanently deleting them",
  },
  worktrees: {
    tab: "storage", settingId: "storage-manage-worktrees", keywords: "",
    titleId: "settings.storage.worktreeManagement", title: "管理工作树", enTitle: "Manage worktrees",
    descriptionId: "settings.storage.worktreeDescription", description: "查看工作副本，并选择要保留的旧工作树数量",
    enDescription: "Review working copies and choose how many old worktrees to keep",
  },
  archivedChats: {
    tab: "storage", settingId: "storage-archived-chats", keywords: "",
    titleId: "settings.storage.archiveManagement", title: "已归档的聊天", enTitle: "Archived chats",
    descriptionId: "settings.storage.archiveDescription", description: "恢复或删除单个已归档的聊天",
    enDescription: "Restore or delete individual archived chats",
  },
} as const satisfies Record<string, SettingsOption>;

type SettingsLanguage = ReturnType<typeof useI18n>;

// 49173 gKLv.a / gKLv.z. Both web entries navigate to qAOP.l, while
// the local development URL row stays on the parent browser page.
export const BROWSER_LINK_SETTINGS = {
  openLinks: {
    tab: "browser", settingId: "browser-default-link-target",
    titleId: "settings.general.openLinkInTargetPreference.label", title: "网页 URL 和链接打开位置",
    enTitle: "Web URL and link open destination",
    descriptionId: "settings.browserUse.linkDestinations.description",
    // 49173 gKLv.T: zh-CN translates the title, but has no linkDestinations.* entries.
    description: "Choose where web links, pull requests, and extension links open.",
    enDescription: "Choose where web links, pull requests, and extension links open.",
    keywords: "Link open destinations url link external browser 网页 链接 打开位置",
  },
  webDefault: {
    tab: "browser", settingId: "browser-web-default",
    titleId: "settings.browserUse.linkDestinations.default", title: "Default", enTitle: "Default",
    descriptionId: "settings.browserUse.linkDestinations.defaultDescription",
    description: "Where web links open by default", enDescription: "Where web links open by default",
    keywords: "web URL MiniCode external 网页链接 默认浏览器",
    choices: () => [{ value: "external-browser", labelId: "settings.general.openLinkInTargetPreference.externalBrowser.label" }],
  },
  pluginLinks: {
    tab: "browser", settingId: "file-handlers-urls",
    titleId: "settings.browserUse.pluginLinks", title: "Supported by plugins", enTitle: "Supported by plugins",
    description: "", enDescription: "", keywords: "",
  },
  localUrls: {
    tab: "browser", settingId: "browser-local-url-target",
    titleId: "settings.browserUse.localUrlOpenTarget.label", title: "本地 URL 打开位置", enTitle: "Local URL open destination",
    descriptionId: "settings.browserUse.localUrlOpenTarget.description", description: "本地开发站点默认打开位置",
    enDescription: "Where local development sites open by default",
    keywords: "MiniCode local url localhost dev server open 站点 打开位置",
    choices: () => [{ value: "external-browser", labelId: "settings.browserUse.localUrlOpenTarget.externalBrowser.label" }],
  },
} as const satisfies Record<string, SettingsOption>;

// 49173 webview.asar 774230.320b896925.js StPM.c and 560234
// gKLv.g. Permission targets stay in the main browser section.
export const BROWSER_PERMISSION_SETTINGS = {
  history: {
    tab: "browser", settingId: "browser-history-access", title: "历史记录", enTitle: "History",
    description: "选择 MiniCode 是否可访问你的内置浏览器历史记录",
    enDescription: "Choose whether MiniCode can access your built-in browser history", keywords: "history approval",
  },
  siteTools: {
    tab: "browser", settingId: "browser-site-tools", title: "默认使用网站工具", enTitle: "Use site tools by default",
    description: "允许 MiniCode 发现并调用网站提供的工具（包括 WebMCP），除非你为某网站设置了其他权限",
    enDescription: "Allow MiniCode to discover and call tools provided by websites, including WebMCP, unless you set a different permission for a site",
    keywords: "site tools browser extension 网站 工具",
  },
  websitePermissions: {
    tab: "browser", settingId: "browser-website-permissions", title: "网站权限", enTitle: "Website permissions",
    description: "", enDescription: "", keywords: "site permissions defaults exceptions 网站 权限",
  },
  fullCdp: {
    tab: "browser", settingId: "browser-full-cdp", title: "启用完整 CDP 访问权限", enTitle: "Enable full CDP access",
    titleId: "settings.browserUse.fullCdp.label", description: "", enDescription: "", keywords: "cdp devtools developer mode 开发者 调试",
  },
} as const satisfies Record<string, SettingsOption>;

// 49173 gKLv.a entry IDs whose focus target lives inside T0yn.I.
export const BROWSER_TOOLBAR_TARGETS = {
  bookmarks: "browser-bookmarks",
  contacts: "browser-contact-info",
  passwords: "browser-password-manager",
  extensions: "browser-extension-manager",
  sites: "browser-site-settings",
  "link-destinations": BROWSER_LINK_SETTINGS.openLinks.settingId,
} as const;

export function browserToolbarSection(settingId?: string) {
  return (Object.keys(BROWSER_TOOLBAR_TARGETS) as Array<keyof typeof BROWSER_TOOLBAR_TARGETS>)
    .find(section => BROWSER_TOOLBAR_TARGETS[section] === settingId);
}

export function browserSectionForSearch(settingId?: string) {
  if (browserSiteSearchCategory(settingId)) return "sites";
  const toolbar = browserToolbarSection(settingId);
  if (toolbar) return toolbar;
  if (settingId === "browser-browsing-history") return "history";
  if (settingId === BROWSER_LINK_SETTINGS.webDefault.settingId
    || settingId === BROWSER_LINK_SETTINGS.pluginLinks.settingId) return "link-destinations";
  return "general";
}

export function translateSettingsOptionTitle(option: SettingsOption, { t, locale, formatMessage }: SettingsLanguage) {
  if (option.titleId) return formatMessage({ id: option.titleId, defaultMessage: locale === "zh-CN" ? option.title : option.enTitle }, option.titleValues);
  return option.enTitle !== undefined ? (locale === "en-US" ? option.enTitle : option.title) : t(option.title as TranslationKey);
}

export function translateSettingsOptionDescription(option: SettingsOption, { t, locale, formatMessage }: SettingsLanguage) {
  if (option.descriptionId) {
    const text = formatMessage({ id: option.descriptionId, defaultMessage: locale === "zh-CN" ? option.description : option.enDescription }, option.descriptionValues);
    if (option.settingId === SPEED_SETTING.settingId || option.settingId === GENERAL_PLUGINS_SETTING.settingId) return text.replaceAll("ChatGPT", "MiniCode");
    if (option.descriptionId === "settings.general.composer.plainTextMode.messageFormattingDescription"
      || option.descriptionId === "worktreePreference.creationDefaultHelp") return text.replaceAll("Codex", "MiniCode");
    return text;
  }
  return option.enDescription !== undefined ? (locale === "en-US" ? option.enDescription : option.description) : t(option.description as TranslationKey);
}

export function translateSettingsOptionKeywords(option: SettingsOption, { t }: SettingsLanguage) {
  return option.keywordsId ? t(option.keywordsId) : option.keywords;
}

export const SETTINGS_OPTIONS: SettingsOption[] = [
  SPEED_SETTING,
  ...options("appearance", [["编辑器", "配置编辑器与预览标签。", "workbench.editor workbench.editor.enablePreview editor preview tabs", { enTitle: "Editor", enDescription: "Configure editors and preview tabs." }]]),
  ...options("general", [
    ["默认权限", "默认情况下，MiniCode 可以读取和编辑其工作空间中的文件。需要时，它可以请求额外访问权限。", "default permissions workspace read edit 权限 默认"],
    ["完整访问权限", "当 MiniCode 以完整访问权限运行时，它无需你的批准即可编辑你电脑上的任何文件，并运行可访问网络的命令。这会显著增加数据丢失、泄露或意外行为的风险。", "full access danger bypass 完整 访问 权限"],
    ["项目外聊天文件夹", "在项目外发起的聊天，其数据的默认存储位置。", "projectless task folder directory 文件夹 项目外 聊天"],
    ["默认文件打开位置", "默认打开文件和文件夹的位置。", "default file open target editor finder 位置"],
    ["集成终端 Shell", "选择要在集成终端中打开的 Shell。", "integrated terminal shell powershell cmd wsl 集成终端", { platforms: ["win32"] }],
    ["应用语言", "选择菜单和控件的显示语言", "language app language locale 语言 English 简体中文 自动检测 auto detect", { enTitle: "App language", enDescription: "Choose the display language for menus and controls" }],
    ["在菜单栏中显示", "主窗口关闭后，仍在 macOS 菜单栏中保留 MiniCode。", "macOS tray menu bar 菜单栏 常驻", { platforms: ["darwin"] }],
    ["默认使用完整视图", "在新聊天中以完整视图打开内容标签页。", "full view content tabs 完整视图 内容 标签页"],
    ["登录时启动", "登录系统时启动 MiniCode。", "startup launch login auto start 启动 登录", { platforms: ["win32"] }],
    ["运行时防止系统休眠", "MiniCode 执行任务时保持电脑唤醒。", "prevent sleep awake power 任务运行时防止睡眠 保持唤醒 电源 睡眠 休眠 运行", { platforms: ["darwin", "linux"] }],
    ["自动归档不活跃的聊天", "将一段时间未活动的本地聊天归档", "auto archive inactive chats days 自动 归档 聊天 不活跃", {
      settingId: AUTO_ARCHIVE_SETTING_ID,
      titleId: "settings.general.autoArchive.label", descriptionId: "settings.general.autoArchive.description",
      enTitle: "Automatically archive inactive chats", enDescription: "Archive local chats after a period of inactivity",
    }],
    [ROLLOUT_COMPRESSION_SETTING.title, ROLLOUT_COMPRESSION_SETTING.description, ROLLOUT_COMPRESSION_SETTING.keywords, ROLLOUT_COMPRESSION_SETTING],
    ["可用推理级别", "选择要在模型选择器中显示的推理级别。可用级别因模型而异。", "reasoning effort levels low medium high xhigh 可用推理强度 推理 强度 级别", {
      settingId: AVAILABLE_REASONING_SETTING_ID,
      titleId: "settings.agent.modelFeatures.reasoningEfforts.label",
      descriptionId: "settings.agent.modelFeatures.reasoningEfforts.description",
      enTitle: "Available reasoning levels",
      enDescription: "Choose which reasoning levels appear in the model picker. Availability varies by model.",
    }],
    [PERSISTENT_MODE_SETTING.title, PERSISTENT_MODE_SETTING.description, PERSISTENT_MODE_SETTING.keywords, PERSISTENT_MODE_SETTING],
    ["打开源许可证", "捆绑依赖项的第三方声明", "open source licenses third party notices 开源 许可证 声明", {
      titleId: "settings.openSourceLicenses.rowLabel",
      descriptionId: "settings.openSourceLicenses.rowDescription",
      enTitle: "Open source licenses",
      enDescription: "Third-party notices for bundled dependencies",
    }],
    [GENERAL_PLUGINS_SETTING.title, GENERAL_PLUGINS_SETTING.description, GENERAL_PLUGINS_SETTING.keywords, GENERAL_PLUGINS_SETTING],
    ["显示上下文使用情况", "查看当前聊天距离上下文上限还有多少空间", "context window usage composer token 上下文 窗口 使用情况 显示上下文窗口使用情况", {
      titleId: "settings.general.contextUsageIndicator.label",
      descriptionId: "settings.composer.contextUsage.help",
      enTitle: "Show context usage",
      enDescription: "See how close the current chat is to its context limit",
    }],
    ["纯文本编辑器", "撰写消息和查看 MiniCode 提示词时，将代码、Markdown 和链接保留为纯文本", "plain text rich composer 纯文本输入 富文本 输入 代码 列表 链接", {
      titleId: "settings.general.composer.plainTextMode.label",
      descriptionId: "settings.general.composer.plainTextMode.messageFormattingDescription",
      enTitle: "Plain text composer",
      enDescription: "Keep code, Markdown, and links as literal text when writing messages and viewing your MiniCode prompts",
    }],
    ["发送消息", "选择按 Enter 时是发送提示词还是换行", "send enter shortcut 换行 输入 发送快捷键"],
    ["后续消息处理方式", "任务运行时发送新消息的方式。", "follow-up queue steer 跟进行为 队列 排队 引导 补充 消息"],
    ["弹出窗口快捷键", "为弹出窗口设置全局快捷键。不设置则保持关闭。", "popout window hotkey global shortcut 弹出 窗口 快捷键", { settingId: "general-popout-window-shortcut", enTitle: "Popout Window hotkey", enDescription: "Set a global shortcut for Popout Window. Leave unset to keep it off." }],
    ["默认使用独立聊天", "在任何项目外开始新聊天", "popout standalone projectless chat 独立 聊天 弹出窗口", { settingId: "general-popout-window-projectless", enTitle: "Default to standalone chat", enDescription: "Start new chats outside of any project" }],
    ["彩纸礼炮", "按你的要求，在应用内展示彩纸特效！", "confetti cannon toys 趣味 彩纸 特效"],
    ["启动界面", "选择启动应用时打开的内容", "start screen startup launch last item new chat 启动 界面 开始 上次 新聊天", {
      settingId: "general-start-screen",
      titleId: "settings.general.startScreen",
      descriptionId: "settings.general.startScreen.description",
      enTitle: "Start screen",
      enDescription: "Choose what opens when you start the app",
      choices: () => [
        { value: "last", labelId: "settings.general.startScreen.lastItem" },
        { value: "chat", labelId: "settings.general.startScreen.chat" },
      ],
    }],
    ["显示教育小贴士", "输入时获取应用功能小贴士", "educational tips onboarding 教学 提示 小贴士", {
      settingId: "general-composer-tips",
      titleId: "settings.general.educationalTips.label",
      descriptionId: "settings.composer.tips.help",
      enTitle: "Show educational tips",
      enDescription: "Get tips about app features while you write",
    }],
    ["定时任务建议", "在定时任务页的欢迎界面显示推荐的任务模板。", "scheduled task suggestions homepage welcome 定时任务 建议 首页 欢迎 模板", {
      settingId: "general-homepage-suggestions",
      enTitle: "Scheduled task suggestions",
      enDescription: "Show suggested task templates on the Scheduled tasks welcome page.",
    }],
    ["显示下一条消息预测", "基于对话与历史提示词预测并展示行内幽灵补全。", "predictions predicted next message ghost inline autocomplete 预测 下一条 消息 补全", {
      settingId: "general-show-predictions",
      enTitle: "Show predictions",
      enDescription: "Predict inline follow-up prompt completions from conversation history.",
    }],
    ["在空闲时更新应用", "在电脑空闲时重启应用，以安装更新", "idle updates auto install restart 空闲 更新 自动 重启", {
      settingId: "agent-automatic-idle-updates",
      titleId: "settings.general.autoInstallUpdates.label",
      descriptionId: "settings.general.autoInstallUpdates.description",
      enTitle: "Update app when idle",
      enDescription: "Restarts the app to install updates when your computer is idle",
    }],
    ["快速聊天全局热键", "在任意应用中全局唤起或隐藏 Mini 快速聊天浮层。", "quick chat hotkey global overlay 快速 聊天 热键 浮层", {
      settingId: "general-quick-chat-hotkey",
      enTitle: "Global Quick Chat hotkey",
      enDescription: "Summon or hide the Mini Quick Chat floating overlay from anywhere.",
    }],
    ["区域截图发送到当前对话", "框选屏幕区域并直接附加到当前对话输入框。", "region screenshot current chat hotkey capture 区域 截图 热键 当前 对话", {
      settingId: "general-region-screenshot-current-chat",
      enTitle: "Region screenshot to current chat",
      enDescription: "Capture a screen region and attach it to the active chat composer.",
    }],
    ["区域截图发送到新对话", "框选屏幕区域后新建对话草稿并自动附加截图。", "region screenshot new chat hotkey capture 区域 截图 热键 新 对话", {
      settingId: "general-region-screenshot-new-chat",
      enTitle: "Region screenshot to new chat",
      enDescription: "Capture a screen region, open a fresh chat draft, and attach the screenshot.",
    }],
    ["关于与进程任务管理器", "查看应用版本信息，或打开进程任务管理器监控各进程 CPU 与内存占用。", "about task manager process cpu memory help diagnostics 关于 任务管理器 进程 帮助", {
      settingId: "general-about-task-manager",
      enTitle: "About & Task Manager",
      enDescription: "Inspect build metadata or monitor real-time CPU and memory usage across processes.",
    }],
    ["性能与启动 Trace 录制", "录制运行时性能 Trace，或重启应用并录制启动耗时。", "performance startup trace record restart 性能 启动 trace 录制", {
      settingId: "general-performance-trace",
      enTitle: "Performance & Startup Trace",
      enDescription: "Capture a performance trace or restart to record startup timing.",
    }],
    ["发送反馈与本地诊断归档", "收集本地脱敏日志与诊断归档 ZIP，复制报告 ID 或前往 GitHub Issue 反馈。", "feedback diagnostics archive report issue github zip 反馈 诊断 归档 报告", {
      settingId: "general-send-feedback",
      enTitle: "Send Feedback & Diagnostics",
      enDescription: "Generate a redacted local diagnostics ZIP archive and report an issue.",
    }],
  ]),
  ...Object.values(NOTIFICATION_SETTINGS),
  ...options("appearance", [
    ["编辑器", "配置缩进、保存时格式化、标签及代码模板。", "大纲 符号 缩略图 自动换行 模板 代码补全"],
    ["AI 代码预测", "配置行内预测的模型和输出上限。", "inline 灰字 补全 tokens 模型"],
    ["主题", "使用系统、浅色或深色主题。", "暗色 外观"],
    ["字体", "选择应用界面的字体。", "界面 字体 font family 特殊 字体"],
    ["界面字体样式", "选择当前界面字体的实际字形。", "font style weight 字重 粗体 斜体"],
    ["内容字体", "选择对话正文的字体与实际字形。", "content font family style 阅读 Markdown"],
    ["代码字体", "选择等宽代码字体与实际字形。", "code font family style monospace 等宽 编辑器 终端"],
    ["界面字号", "调整 MiniCode 的基础字号", "字号 字体 px"],
    ["代码字体大小", "调整聊天和差异视图中代码使用的基础字号", "字号 代码 字体 px diff"],
    ["减少动态效果", "减少动画效果或匹配系统设置", "减少动画 动效 无动画 system on off"],
    ["高对比度模式", "让颜色较淡的文本、图标和控件更清晰易辨", "high contrast accessibility 高对比 对比度 系统 开启 关闭 system on off", { settingId: APPEARANCE_SETTING_IDS.highContrast, titleId: "settings.accessibility.highContrast.label", descriptionId: "settings.accessibility.highContrast.description", enTitle: "High contrast mode", enDescription: "Make muted text, icons, and controls easier to see" }],
    ["分别设置浅色和深色模式", "分别选择各自的主题、颜色和字体", "light dark separate 浅色 深色", { settingId: APPEARANCE_SETTING_IDS.separateModes }],
    // Installed LEaj.vx/L2: these entries target the existing AppearanceColors rows.
    ["强调色", "设置高亮显示和选中控件的颜色", ""],
    ["背景", "设置应用内容的背景颜色", ""],
    ["前景", "选择主要文本颜色", ""],
    ["对比度", "调整浅色或深色主题的对比度。", "contrast 主题 背景 前景"],
    ["半透明侧边栏", "让背景透过侧边栏显示", "", { requiresTranslucency: true, enTitle: "Translucent sidebar", enDescription: "Let the background show through the sidebar" }],
    ["差异标记", "使用颜色或 +/- 标记显示更改", "diff markers symbols 颜色 符号 更改", { settingId: APPEARANCE_SETTING_IDS.diffMarkers }],
    ["使用指针光标", "悬停交互元素时切换为指针光标", "pointer cursor mouse 鼠标 光标 手形"],
    ["拼写检查", "输入时自动为拼写错误的单词添加下划线", "spell check spelling 拼写 单词 下划线", { settingId: APPEARANCE_SETTING_IDS.spellCheck }],
    ["Dock 图标", "选择应用在 Dock 中使用的图标", "dock icon macOS 图标"],
    ["字体平滑", "使用 macOS 原生字体抗锯齿", "font smoothing antialiasing 字体 平滑"],
    ["页面全宽显示", "以全宽显示页面，仅影响你的视图", "full width pages expand chat content columns window 页面全宽 全宽 扩展 聊天 内容 区域 宽度 铺满", {
      settingId: "appearance-pages-full-width",
      titleId: "codex.space.page.settings.fullWidth.label",
      descriptionId: "codex.space.page.settings.fullWidth.description",
      enTitle: "Full width pages",
      enDescription: "Use the full page width, just for you",
    }],
    ["智能标点", "在输入时自动设置引号、破折号、省略号、箭头和数学符号的格式", "smart punctuation typographic quotes dashes ellipses arrows math 智能标点 标点 引号 破折号 省略号 排版", {
      settingId: "appearance-pages-smart-punctuation",
      titleId: "settings.appearance.pages.smartPunctuation.label",
      descriptionId: "settings.appearance.pages.smartPunctuation.description",
      enTitle: "Smart punctuation",
      enDescription: "Automatically format quotes, dashes, ellipses, arrows, and math symbols as you type",
    }],
  ]),
  ...options("voice", [
    ["麦克风", "选择用于听写的输入设备。", "语音 设备"],
    ["听写语言", "按录音语言识别，也可以指定常用语言。", "language speech recognition dictation 语言 听写 语音 中文 English"],
    ["最近录音", "下载、重试转录或删除最近 20 段本机录音。", "语音 转录 history recordings"],
    ["听写词典", "听写应能识别的词语或短语", "语音 dictionary 词汇"],
    ["听写快捷键", "按住即可进行语音输入，或连按两次启用免提模式", "dictation hold double tap global 免提"],
    ["单击听写快捷键", "按一次开始，再按一次结束", "dictation single tap toggle shortcut 快捷键 高级"],
    ["语音", "选择用于新语音聊天的语音", "voice chat realtime 语音聊天 音色 试听 preview", { settingId: VOICE_SETTING_IDS.realtimeVoice, titleId: "settings.general.realtimeVoice.voice.label", descriptionId: "settings.general.realtimeVoice.voice.description", enTitle: "Voice", enDescription: "Choose the voice for new voice chats" }],
    ["屏幕上下文", "当你提到屏幕上的内容时，允许 ChatGPT 查看你正在使用的应用。ChatGPT 首次需要访问时，macOS 会请求授权。", "screen context 屏幕 上下文 语音聊天", { settingId: VOICE_SETTING_IDS.screenContext, titleId: "settings.general.realtimeVoiceScreenContext.label", descriptionId: "settings.general.realtimeVoiceScreenContext.description", enTitle: "Screen context", enDescription: "Let ChatGPT see the app you’re using when you refer to what’s on screen. macOS asks for permission the first time ChatGPT needs access." }],
    ["语音聊天快捷键", "在桌面端任意位置启动语音聊天", "voice chat hotkey 快捷键 语音聊天", { settingId: VOICE_SETTING_IDS.realtimeHotkey, titleId: "settings.general.realtimeVoiceHotkey.label", descriptionId: "settings.general.realtimeVoiceHotkey.description", enTitle: "Voice chat hotkey", enDescription: "Start voice chat from anywhere on desktop" }],
    ["降低其他应用的音量", "语音输入时，自动调低其他应用的音量", "playback ducking pause 暂停 播放 降低音量 听写 语音 Spotify Apple Music", { settingId: VOICE_SETTING_IDS.playbackDucking, titleId: "settings.voice.dictationPlaybackDucking.label", descriptionId: "settings.voice.dictationPlaybackDucking.description", enTitle: "Lower other app audio", enDescription: "Lower the volume of other apps while dictating" }],
    ["始终显示实时转写文本", "从头显示听写的转录文本", "live transcription dictation transcript 实时 转写 文本 听写", {
      settingId: "voice-live-transcription",
      titleId: "settings.voice.alwaysShowLiveTranscription.label",
      descriptionId: "settings.voice.alwaysShowLiveTranscription.help",
      enTitle: "Always show live transcription",
      enDescription: "Show the transcript from the start of dictation",
    }],
    ["开始和停止时播放提示音", "", "dictation sounds start stop chimes 听写 提示音 开始 停止 语音输入提示音", {
      settingId: "voice-dictation-sounds",
      titleId: "settings.voice.dictation.startStopSounds",
      enTitle: "Play start and stop sounds",
      enDescription: "",
    }],
    ["输出扬声器", "选择用于语音播报与实时语音的输出设备。", "output speaker audio device voice playback 输出 扬声器 音频 设备 语音", {
      settingId: "voice-audio-output",
      enTitle: "Output speaker",
      enDescription: "Choose the audio output device for voice playback.",
    }],
  ]),
  ...options("computerUse", [
    ["始终允许的应用", "管理 MiniCode 如何使用电脑上的其他应用。", "computer use apps approvals always allow 电脑 应用 授权 始终允许"],
  ]),
  ...options("personalization", [
    // FMyD.e / EYQD.$: memory rows expose their localized title and
    // description only. Do not add aliases that the native catalog does not
    // register (for example "重置" or "INSTRUCTIONS.md").
    ["启用 MiniCode 记忆功能", "根据 {v0} 上的聊天创建记忆，并使用这些记忆为今后在 {v0} 上的聊天提供个性化体验", "", { settingId: PERSONALIZATION_SETTING_IDS.enable, keywordsId: "MiniCode memory" }],
    ["允许从使用工具的聊天中生成记忆", "从使用过 MCP 工具或网页搜索的聊天生成记忆", "", { settingId: PERSONALIZATION_SETTING_IDS.toolAssisted }],
    ["删除 MiniCode 记忆", "删除 {v0} 上的全部 MiniCode 记忆", "", { settingId: PERSONALIZATION_SETTING_IDS.reset }],
    // 26.1212.21740, settings.personalization.agents.fileDescription.
    // Keep the MiniCode product name while retaining the source description's
    // searchable "所选计算机" and AGENTS.md text.
    ["MiniCode 指令", "适用于所选计算机。编辑其 AGENTS.md 文件，为 MiniCode 设置指令。代码仓库的指令也可能适用。了解更多", "", { settingId: PERSONALIZATION_SETTING_IDS.localInstructions, enTitle: "MiniCode instructions", enDescription: "Applies on the selected computer. Edit its AGENTS.md file to set instructions for MiniCode. Repository instructions may also apply. Learn more" }],
  ]),
  ...options("provider", [
    ["听写模型", "配置服务商提供的音频转录模型。", "语音 转录 transcription dictation provider"],
    ["显示名称", "设置提供商在模型菜单中的名称。", "名称 提供商"],
    ["提供商类型", "选择接口提供商。", "OpenAI Anthropic 自定义"],
    ["接口地址", "配置模型接口的 Base URL。", "api url 服务"],
    ["API 密钥", "配置模型请求的认证凭据。", "api key token 密钥 认证"],
    ["API 格式", "选择 Responses、Chat 或 Anthropic 协议。", "协议 接口"],
    ["模型", "管理模型映射、默认模型和上下文窗口。", "模型 id 上下文"],
    ["OAuth 登录", "管理提供商的 OAuth 认证。", "登录 授权"],
    ["网络连接", "配置代理连接方式。", "代理 网络 proxy"],
    ["当前模型行为", "配置模型的推理和工具行为。", "工具 推理 instructions"],
    ["Responses 提示词缓存", "设置 Responses API 提示词缓存。", "缓存 cache retention"],
    ["Responses 推理摘要", "设置模型返回的可见推理摘要。", "reasoning 思考"],
    ["扩展思考 Token 预算", "设置 Anthropic 扩展思考预算。", "思考 预算 thinking"],
    ["请求最大输出 Token", "设置单次输出上限。", "token 输出 长度"],
    ["辅助模型", "选择轻量辅助任务的模型。", "small fast model"],
  ]),
  ...options("browser", [
    ["浏览器", "允许 MiniCode 控制内置浏览器", "网页 预览 控制"],
  ]),
  ...Object.values(BROWSER_LINK_SETTINGS),
  ...options("browser", [
    ["导入…", "", "browser import", {
      settingId: "browser-import-profile", titleId: "settings.browserUse.profileImport.open", enTitle: "Import…",
    }],
    ["显示完整 URL", "在地址栏中显示路径、查询参数和片段", "full url address bar query fragment 完整 网址", {
      settingId: "browser-show-full-url", titleId: "settings.browserUse.showFullUrl.label", enTitle: "Show full URL",
      enDescription: "Include the path, query, and fragment in the address bar",
    }],
    ["显示书签栏", "在浏览器标签页的地址栏下方显示已保存的书签。", "bookmarks bar", {
      settingId: "browser-bookmarks-bar",
      titleId: "browser.bookmarks.showBar", enTitle: "Show bookmarks bar",
      descriptionId: "browser.bookmarks.showBar.description", enDescription: "Show saved bookmarks below the address bar on browser tabs.",
    }],
    ["浏览数据", "清除应用内浏览器中的浏览历史记录、网站数据、缓存和下载历史记录", "下载 文件 网站 cookie 清理", {
      settingId: "browser-browsing-data", titleId: "settings.browserUse.browser.clearBrowsingData.label", enTitle: "Browsing data",
      enDescription: "Clear browsing history, site data, cache, and download history from the in-app browser",
    }],
    ["浏览历史记录", "查看和管理在内置浏览器中访问过的页面", "history 历史 网站", {
      settingId: "browser-browsing-history", enTitle: "Browsing history", enDescription: "View and manage pages visited in the built-in browser",
    }],
    ["书签", "查看和管理已保存的页面和文件夹", "bookmarks", {
      settingId: BROWSER_TOOLBAR_TARGETS.bookmarks, enTitle: "Bookmarks", enDescription: "View and manage saved pages and folders",
    }],
    ["批注截图", "截图可帮助 MiniCode 更好地理解和处理批注，但会增加套餐用量", "annotation screenshot browser 批注 截图", {
      settingId: "browser-annotation-screenshots", titleId: "settings.browserUse.browser.annotationScreenshots.label",
      enTitle: "Annotation screenshots", enDescription: "Screenshots help MiniCode better understand and address comments, but increase plan usage",
    }],
    ["密码管理器", "添加、删除和编辑已保存的密码", "passwords autofill 密码 管理器", {
      settingId: BROWSER_TOOLBAR_TARGETS.passwords, enTitle: "Password manager",
      descriptionId: "settings.browserUse.passwordManager.description", enDescription: "Add, delete, and edit saved passwords",
    }],
    ["联系信息", "添加、删除和编辑已保存的地址、电话号码和电子邮箱地址", "contacts autofill address email 联系 信息", {
      settingId: BROWSER_TOOLBAR_TARGETS.contacts, enTitle: "Contact info",
      descriptionId: "settings.browserUse.contactInfo.description", enDescription: "Add, delete, and edit saved addresses, phone numbers, and email addresses",
    }],
    ["扩展程序管理器", "安装、移除和配置浏览器扩展程序", "extension manager", {
      settingId: BROWSER_TOOLBAR_TARGETS.extensions, titleId: "settings.browserUse.extensions.label", enTitle: "Extension manager",
      descriptionId: "settings.browserUse.extensions.description", enDescription: "Install, remove, and configure browser extensions",
    }],
    ["下载位置", "系统下载文件夹", "download location downloads folder 位置 下载文件夹", {
      settingId: "browser-download-location",
      titleId: "settings.browserUse.downloads.location.downloadLocation", enTitle: "Download location",
      descriptionId: "settings.browserUse.downloads.location.system", enDescription: "System Downloads folder",
    }],
    ["下载前询问保存位置", "对在内置浏览器中发起的下载显示保存对话框", "download prompt save dialog 下载 询问", {
      settingId: "browser-prompt-for-download-location",
      titleId: "settings.browserUse.downloads.prompt.label", enTitle: "Ask where to save downloads",
      descriptionId: "settings.browserUse.downloads.prompt.description", enDescription: "Show a save dialog for downloads you start in the built-in browser",
    }],
    ["下载历史记录", "查看和管理从内置浏览器下载的文件", "downloads history files 下载 历史", {
      settingId: "browser-download-history",
      titleId: "settings.browserUse.downloads.history.label", enTitle: "Download history",
      descriptionId: "settings.browserUse.downloads.history.description", enDescription: "View and manage files downloaded from the built-in browser",
    }],
    ["网站设置", "管理内置浏览器中的摄像头和麦克风权限", "site settings permissions camera microphone popups pdf 网站 设置", {
      settingId: BROWSER_TOOLBAR_TARGETS.sites, enTitle: "Site settings", enDescription: "Control camera and microphone permissions in the built-in browser",
    }],
    ...browserSiteEntries.map(({ title, enTitle, settingId }): OptionEntry => [title, "", "", { settingId, enTitle, enDescription: "" }]),
  ]),
  ...Object.values(BROWSER_PERMISSION_SETTINGS),
  ...options("workspaceGit", [
    ["分支前缀", "MiniCode 创建新分支时使用的前缀", "git branch prefix"],
    ["Pull Request 合并方式", "选择 MiniCode 合并 Pull Request 的方式", "git merge squash"],
    ["始终强制推送", "从 MiniCode 推送时使用 --force-with-lease", "git push force"],
    ["创建草稿 Pull Request", "从 MiniCode 创建 PR 时默认使用草稿", "git draft pr"],
    ["提交指令", "添加到提交说明生成提示词中", "git commit instructions"],
    ["Pull Request 指令", "添加到 PR 标题和说明生成提示词中", "git pr instructions"],
    ["审查结果呈现方式", "尽可能在当前聊天中启动 /review，或启动单独的审查聊天", "review inline detached 审阅 独立"],
  ]),
  ...options("connectors", [
    ["MCP 服务", "管理服务连接、登录和能力目录。", "mcp 工具 服务 资源"],
    ["服务名称", "创建或编辑 MCP 服务配置。", "添加 命令 参数 地址"],
  ]),
  ...options("skills", [["技能", "查看技能来源、可调用性和当前选择。", "SKILL.md 工作流 技能 安装 目录"]]),
  ...options("shortcuts", [
    ["数字快捷键", "选择数字快捷键优先切换聊天或标签页。", "number shortcuts Ctrl Alt Command tabs chats 数字 标签 聊天"],
  ]),
  EXTERNAL_BROWSER_SHORTCUT_SETTING,
  ...options("plugins", [
    ["已安装插件", "查看能力包并管理启用状态。", "插件 安装 卸载"],
    ["插件来源", "添加或移除插件市场来源。", "github git 来源"],
  ]),
  VIEWER_FILES_SETTING,
  ...options("fileTypeHandlers", [
    ["URL", "选择用于打开特定来源链接的插件。", "viewers url origin deep link plugin 查看器 链接 来源 插件"],
  ]),
  ...options("advanced", [
    ["本地环境", "本地环境用于配置项目工作树的设置脚本和操作。", "environment setup cleanup actions 平台 工作树 设置脚本 清理脚本 操作"],
  ]),
  ...Object.values(PET_SETTINGS),
  ...options("import", [
    ["从其他 AI 应用导入", "将其他 AI 应用的设置、项目和聊天导入 MiniCode", "Claude Code Cursor 聊天 指令 设置 技能 插件 MCP agents hooks commands 记忆"],
    ["自动同步", "自动同步已连接来源中新增和更新的内容", "同步 导入 sync"],
  ]),
  ...options("config", [
    ["审批策略", "选择 MiniCode 何时请求批准", "approval policy 权限"],
    ["沙箱模式", "选择 MiniCode 运行命令时的权限范围", "sandbox mode 沙箱设置 权限 只读"],
    ["允许网络访问", "当沙盒设为工作空间写入时允许网络访问", "network sandbox 网络"],
    ["网页搜索", "选择 MiniCode 访问网络的方式", "web search internet live cached indexed 网页 搜索 联网"],
    ["回复详细程度", "选择 MiniCode 回复包含细节的详细程度", "verbosity low medium high"],
    ["推理摘要", "选择 MiniCode 总结其推理的方式", "reasoning summary"],
    ["权限配置档", "查看和编辑 [permissions] 权限配置档的读取、写入、拒绝和网络规则。", "permission profile permissions 权限 配置档 profile 网络 规则", {
      settingId: "agent-permission-profile",
      enTitle: "Permissions profile",
      enDescription: "Review read, write, deny, and network rules for configured permission profiles.",
    }],
    ["实验性质功能（测试版）", "启用或停用测试版实验性功能。", "experimental beta features 实验 测试版 功能 实验性", {
      settingId: "agent-experimental-features",
      enTitle: "Experimental features (Beta)",
      enDescription: "Enable or disable experimental features",
    }],
    ["请求用户输入", "允许 MiniCode 在计划模式之外提问。更改仅适用于新聊天", "request user input questions ask 请求 用户 输入 提问", {
      settingId: "agent-request-user-input",
      enTitle: "Request user input",
      enDescription: "Allow MiniCode to ask questions outside plan mode. Changes apply to new chats only.",
    }],
    ["配置范围", "", "config scope project user managed 配置范围 范围 项目 全局 用户 管理员", {
      settingId: "agent-config-scope",
      titleId: "settings.agent.configuration.scope.label",
      enTitle: "Configuration scope",
      enDescription: "",
    }],
    ["config.toml", "编辑配置以自定义智能体行为", "config.toml open config file configuration 配置文件 打开 配置 文件", {
      settingId: "agent-config-toml",
      titleId: "settings.agent.configuration.configToml",
      descriptionId: "settings.agent.configuration.configToml.description",
      enTitle: "config.toml",
      enDescription: "Edit your config to customize agent behavior",
    }],
    ["配置文件", "查看当前所选配置对应的 config.toml 文件", "config.toml open config file configuration 配置文件 打开 配置 文件", {
      settingId: "agent-open-config",
      titleId: "settings.agent.configuration.scope.fileTitle",
      descriptionId: "settings.agent.configuration.scope.fileDescription",
      enTitle: "Configuration file",
      enDescription: "View the config.toml file for the current selection",
    }],
  ]),
  ...options("codeReview", [
    ["代码审查服务提供商", "选择 GitHub 或 GitLab 作为代码审查提供商。", "code review provider github gitlab 服务提供商", {
      titleId: "settings.codeReview.provider.label", enTitle: "Review provider", enDescription: "Choose GitHub or GitLab as the review provider",
    }],
    ["审查实例", "选择 {hostname} 或已连接的实例", "review instance github gitlab hostname 实例", {
      enTitle: "Review instance", enDescription: "Choose {hostname} or a connected instance",
    }],
    ["审查链接的打开位置", "选择代码审查链接的打开位置。", "review links open browser settings provider 审查 链接 打开", {
      titleId: "settings.codeReview.githubLinks.label", enTitle: "Open review links in", enDescription: "Choose where Code Review links open",
    }],
    ["将代码审查中的链接复制为", "选择复制代码审查链接的格式。", "copy links provider chatgpt 链接 复制", {
      titleId: "settings.codeReview.copyLinkTarget.label", enTitle: "Copy links from Code Review as", enDescription: "Choose the format for copied Code Review links",
    }],
    ["默认折叠测试文件", "关闭此选项后，打开代码审查时会展开测试文件的差异。", "collapse test files diffs review 折叠 测试 文件 差异 代码审查", {
      settingId: "code-review-collapse-test-files",
      titleId: "codeReview.collapseTestFilesByDefault",
      descriptionId: "settings.codeReview.collapseTestFiles.description",
      enTitle: "Collapse test files by default",
      enDescription: "Turn off to see test diffs expanded when you open a review",
    }],
    ["审查说明", "适用于所有代码仓库，会添加到你在“代码审查”中发起的审查中", "review instructions 审查说明 指令", {
      titleId: "settings.codeReview.localInstructions.title", descriptionId: "settings.codeReview.localInstructions.description",
      enTitle: "Review instructions", enDescription: "Added to reviews you start in Code Review, across all repositories",
    }],
    ["启用代码导航", "在编辑器中启用跳转到定义、查找引用、悬停提示与语言服务器诊断。", "code navigation review lsp language server definition references 代码导航 代码审查 语言 定义 引用"],
    ["项目", "管理已保存项目与支持语言的代码导航范围。", "code navigation projects workspace 项目 代码导航"],
    ["settings.codeNavigation.languages", "管理已保存项目与支持语言的代码导航范围。", "code navigation languages python yaml c cpp 语言 代码导航"],
    ["已安装的服务器", "查看并控制内置或系统安装的语言服务器状态。", "installed language servers pyright clangd yaml 已安装 服务器 语言服务器"],
  ]),
  ...options("hooks", [["钩子", "管理来自配置和已启用插件的生命周期钩子。", "hooks lifecycle trusted command"]]),
  ...Object.values(STORAGE_SETTINGS),
  ...options("worktrees", [
    ["创建工作树以进行编辑", "Codex 可根据需要创建工作树，将修改与你的修改分开。", "worktree create edits preference ask always dirty never 工作树 创建 编辑 偏好 默认", {
      settingId: "worktree-creation-preference",
      titleId: "worktreePreference.creationLabel",
      descriptionId: "worktreePreference.creationDefaultHelp",
      enTitle: "Create worktrees for edits",
      enDescription: "Codex can create a worktree as needed to keep its edits separate from yours.",
      choices: () => [
        { value: "ask", labelId: "worktreePreference.ask" },
        { value: "always", labelId: "worktreePreference.always" },
        { value: "dirty", labelId: "worktreePreference.dirty" },
        { value: "never", labelId: "worktreePreference.never" },
      ],
    }],
    ["工作树根目录", "留空以使用默认位置", "worktree root 文件夹"],
    ["自动删除旧工作树", "先保存一份恢复快照", "worktree cleanup prune snapshot"],
    ["保留的工作树数量", "较旧的工作树会自动删除。已置顶或进行中的聊天所用的工作树会保留。", "worktree keep count retention cleanup"],
  ]),
  ...options("appshots", [
    ["快捷键", "同时按下两个 ⌘ 键", "appshot hotkey screenshot 快照 截图 Command Option Shift"],
    ["应用快照目标位置", "选择使用快捷键时将应用快照发送到哪里", "appshot destination automatic current new 快照 目标 当前 新聊天 自动"],
    ["可见时使用 Mini", "Mini 未显示时，应用快照会使用你选择的目标位置", "appshot mini visible 快照 Mini 可见"],
    ["播放音效", "截取窗口时播放提示音", "appshot sound audio 快照 音效 声音"],
  ]),
  // 905476.cfff78f9ec.js IgyW: "archived-chats" has no catalog entries.
  // Its own filter stays inside ArchivedTab, distinct from the storage row.
];

export type SearchableSettingsOption = {
  tab: Tab; title: string; sourceTitle: string; description: string; keywords: string; settingId?: string;
  optionLabels?: readonly string[];
};
export type SettingsSearchPanel = { tab: Tab; label: string; terms?: readonly string[] };
export type SettingsSearchResult = {
  tab: Tab;
  panelTab: Tab;
  panelLabel: string;
  label: string;
  target: { title: string; sourceTitle: string; settingId?: string } | null;
};

export function settingsPanelTab(tab: Tab): Tab {
  return ["plugins", "skills", "connectors", "marketplace"].includes(tab) ? "plugins"
    : tab === "features" ? "config" : tab;
}

/** 103493.DDOY.aM normalizes en dashes in the query and in each candidate. */
export function settingsEntryMatcher(query: string) {
  const match = createNativeTextMatcher(query.replaceAll("–", "-"));
  return (text: string) => match(text.replaceAll("–", "-"));
}

/** 610328.151e4d736b.js E0CP.e6: exact sections, DDOY.s9 entries, then partial sections. */
export function rankSettingsSearchResults(panels: readonly SettingsSearchPanel[], options: readonly SearchableSettingsOption[], query: string, locale?: string): SettingsSearchResult[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const normalized = trimmed.toLocaleLowerCase(locale);
  const pageScore = createNativeTextMatcher(trimmed);
  const queryScore = settingsEntryMatcher(trimmed);
  const panelByTab = new Map(panels.map(panel => [panel.tab, panel]));
  const destination = (tab: Tab) => {
    const panelTab = settingsPanelTab(tab);
    return { panelTab, panelLabel: (panelByTab.get(panelTab) ?? panelByTab.get(tab))!.label };
  };
  const seenEntries = new Set<string>();
  const entries = options.flatMap(option => {
    if (!panelByTab.has(option.tab)) return [];
    const score = queryScore(option.title);
    const descriptionMatches = option.description.toLocaleLowerCase(locale).includes(normalized);
    const keywordMatches = option.keywords.split(/\s+/).some(keyword => queryScore(keyword) > 0);
    // DDOY.s9 matches each localized choice in full and ranks by title only.
    if (score === 0 && !descriptionMatches && !keywordMatches && !option.optionLabels?.some(label => queryScore(label) > 0)) return [];
    const identity = JSON.stringify([option.tab, option.sourceTitle, option.settingId]);
    if (seenEntries.has(identity)) return [];
    seenEntries.add(identity);
    return [{
      tab: option.tab, ...destination(option.tab), label: option.title,
      target: { title: option.title, sourceTitle: option.sourceTitle, ...(option.settingId ? { settingId: option.settingId } : {}) }, score,
    }];
  }).sort((left, right) => right.score - left.score)
    .map(({ score: _score, ...entry }) => entry);

  const tokenScores = trimmed.split(/\s+/u).map(createNativeTextMatcher);
  const environmentPrefix = panels.some(panel => panel.tab === "advanced" && panel.label.toLocaleLowerCase(locale).startsWith(normalized));
  const environmentOrder = (tab: Tab) => tab === "advanced" || tab === "worktrees" ? 1 : 2;
  const pages = panels.flatMap(panel => {
    // Only the local models page has alternate entry labels. They name the
    // page itself, so keep the canonical display label and a null field target.
    const matchLabel = panel.tab === "provider"
      ? panel.terms?.find(term => term.toLocaleLowerCase(locale) === normalized) ?? panel.label
      : panel.label;
    const exact = matchLabel.toLocaleLowerCase(locale) === normalized;
    const sameEntry = entries.some(entry => entry.tab === panel.tab && entry.label === panel.label);
    if (sameEntry && (!exact || settingsPanelTab(panel.tab) !== panel.tab)) return [];
    const score = pageScore(matchLabel);
    const scores = tokenScores.map(match => match(matchLabel));
    if (score === 0 && scores.some(value => value <= 0)) return [];
    return [{
      tab: panel.tab, ...destination(panel.tab), label: panel.label, target: null, exact,
      score: score || scores.reduce((sum, value) => sum + value, 0), matchesWholeQuery: score > 0,
    }];
  }).sort((left, right) => {
    if (environmentPrefix) {
      const order = environmentOrder(left.tab) - environmentOrder(right.tab);
      if (order !== 0) return order;
    }
    return Number(right.exact) - Number(left.exact)
      || Number(right.matchesWholeQuery) - Number(left.matchesWholeQuery) || right.score - left.score;
  });
  const seenPages = new Set<Tab>();
  const exactPages: SettingsSearchResult[] = [];
  const partialPages: SettingsSearchResult[] = [];
  for (const { score: _score, matchesWholeQuery: _matchesWholeQuery, exact, ...page } of pages) {
    if (seenPages.has(page.panelTab)) continue;
    seenPages.add(page.panelTab);
    (exact ? exactPages : partialPages).push(page);
  }
  const controls = entries.filter(entry => !exactPages.some(page => page.tab === entry.tab && page.label === entry.label));
  return [...exactPages, ...controls, ...partialPages];
}
