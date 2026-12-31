import { describe, expect, it } from "vitest";
import { browserSectionForSearch, PERSISTENT_MODE_SETTING, translateSettingsOptionTitle } from "./settings-search";
import { browserSiteEntries, browserSitePageForRoute, browserSiteSearchCategory } from "./browser-site-navigation";
import { AVAILABLE_REASONING_SETTING_ID, NOTIFICATION_SETTINGS, PERSONALIZATION_SETTING_IDS, SETTINGS_OPTIONS, isPersonalizationMemorySetting, isPersonalizationMemorySearchSettingAvailable, rankSettingsSearchResults, translateSettingsOptionDescription, type SearchableSettingsOption, type SettingsSearchPanel } from "./settings-search";
import { formatSourceMessage, formatSourceRichMessage, translate } from "../i18n";

const catalog = SETTINGS_OPTIONS.map(option => ({ ...option, sourceTitle: option.title }));
const panels: SettingsSearchPanel[] = [
  { tab: "general", label: "常规" }, { tab: "appearance", label: "外观" },
  { tab: "provider", label: "模型与 API" }, { tab: "plugins", label: "插件" },
  { tab: "skills", label: "技能" }, { tab: "connectors", label: "MCP 服务器" },
  { tab: "marketplace", label: "插件市场" }, { tab: "advanced", label: "环境" },
  { tab: "worktrees", label: "Worktrees" },
];
const option = (tab: SearchableSettingsOption["tab"], title: string, description = "", keywords = ""): SearchableSettingsOption => ({ tab, title, sourceTitle: title, description, keywords });

describe("Native Settings search destinations", () => {
  it.each([
    ["历史记录", "browser-history-access", "History"],
    ["默认使用网站工具", "browser-site-tools", "Use site tools by default"],
    ["网站权限", "browser-website-permissions", "Website permissions"],
    ["启用完整 CDP 访问权限", "browser-full-cdp", "Enable full CDP access"],
  ])("keeps %s on the browser permission row instead of opening a site category", (title, settingId, enTitle) => {
    const matches = catalog.filter(entry => entry.tab === "browser" && entry.title === title);
    expect(matches).toMatchObject([{ settingId, enTitle }]);
    expect(browserSiteSearchCategory(settingId)).toBeUndefined();
    expect(browserSectionForSearch(settingId)).toBe("general");
  });

  it("routes the browser permission catalog to the matching local category", () => {
    const entries = catalog.filter(entry => entry.tab === "browser");
    expect(browserSiteEntries).toHaveLength(19);
    expect(new Set(browserSiteEntries.map(entry => entry.settingId)).size).toBe(19);
    for (const { settingId, path, category, title } of browserSiteEntries) {
      expect(entries.find(entry => entry.settingId === settingId)?.title).toBe(title);
      expect(browserSiteSearchCategory(settingId)).toBe(category);
      expect(browserSectionForSearch(settingId)).toBe("sites");
      expect(browserSitePageForRoute(path)).toEqual({ category, origin: "" });
    }
    expect(browserSiteSearchCategory("browser-site-clipboard")).toBe("clipboard-read");
    expect(browserSiteSearchCategory("browser-site-usb-devices")).toBe("usb");
    expect(browserSiteSearchCategory("browser-site-protected-content")).toBe("mediaKeySystem");
    expect(browserSitePageForRoute("third-party-cookies").category).toBe("cookies");
    expect(browserSitePageForRoute("protocol-handlers").category).toBe("handlers");
    expect(browserSitePageForRoute("camera", "https://fixture.invalid:7443/a?q=1#fragment")).toEqual({ category: null, origin: "https://fixture.invalid:7443" });
    for (const invalid of ["file:///example", "https://user:secret@fixture.invalid", "not a URL", "javascript:alert(1)"]) {
      expect(browserSitePageForRoute("unknown", invalid)).toEqual({ category: null, origin: "" });
    }
  });

  it.each([
    ["联系信息", "browser-contact-info", "contacts"],
    ["密码管理器", "browser-password-manager", "passwords"],
    ["扩展程序管理器", "browser-extension-manager", "extensions"],
    ["网站设置", "browser-site-settings", "sites"],
    ["书签", "browser-bookmarks", "bookmarks"],
    ["网页 URL 和链接打开位置", "browser-default-link-target", "link-destinations"],
  ])("routes %s to its browser subpage and focus anchor", (title, id, section) => {
    expect(catalog.find(entry => entry.tab === "browser" && entry.title === title)?.settingId).toBe(id);
    expect(browserSectionForSearch(id)).toBe(section);
  });

  it("places the page destination first when its title matches exactly", () => {
    const results = rankSettingsSearchResults(panels, catalog, " 外观 ");
    expect(results[0]).toEqual({ tab: "appearance", panelTab: "appearance", panelLabel: "外观", label: "外观", target: null });
  });

  it("distinguishes an exact Archived chats page from the same label under Device storage", () => {
    const sections: SettingsSearchPanel[] = [{ tab: "storage", label: "设备存储" }, { tab: "archived", label: "已归档的聊天" }];
    expect(rankSettingsSearchResults(sections, catalog, "已归档的聊天")).toMatchObject([
      { tab: "archived", target: null },
      { tab: "storage", target: { settingId: "storage-archived-chats" } },
    ]);
    expect(rankSettingsSearchResults(sections, catalog, "归档").map(result => result.tab)).toEqual(["storage", "archived"]);
    expect(rankSettingsSearchResults(sections, catalog, "存储")).toMatchObject([{ tab: "storage", target: null }]);
    expect(rankSettingsSearchResults(sections, catalog, "搜索已归档任务")).toEqual([]);
    expect(rankSettingsSearchResults(sections, catalog, "搜索已归档的聊天")).toEqual([]);
    expect(rankSettingsSearchResults(sections, catalog, "子智能体")).toMatchObject([{ target: { settingId: "storage-clean-up-old-chats" } }]);
  });

  it("replaces a duplicate row with its exact page while retaining a partial row's target", () => {
    const sections: SettingsSearchPanel[] = [{ tab: "browser", label: "Browser" }];
    const entries = [option("browser", "Browser"), option("browser", "Browser data")];
    expect(rankSettingsSearchResults(sections, entries, " browser ")).toMatchObject([
      { label: "Browser", target: null }, { label: "Browser data", target: { sourceTitle: "Browser data" } },
    ]);
    expect(rankSettingsSearchResults(sections, entries, "Brow").map(item => item.target?.title)).toEqual(["Browser", "Browser data"]);
  });

  it("folds en dashes in labels and keywords and matches descriptions using the selected locale", () => {
    const entries = [option("general", "A–B"), option("general", "Other", "", "A–B"), option("general", "Third", "A–B ISI")];
    expect(rankSettingsSearchResults(panels, entries, "A-B").map(result => result.label)).toEqual(["A–B", "Other"]);
    expect(rankSettingsSearchResults(panels, entries, "ısı", "tr-TR").map(result => result.label)).toEqual(["Third"]);
  });

  it("keeps each matching font control with its actual title and destination", () => {
    const broad = rankSettingsSearchResults(panels, catalog, "字号");
    expect(broad.map(result => result.label)).toEqual(["界面字号", "代码字体大小"]);
    expect(broad.map(result => result.target?.sourceTitle)).toEqual(["界面字号", "代码字体大小"]);
    expect(rankSettingsSearchResults(panels, catalog, "代码字体大小")).toEqual([
      { tab: "appearance", panelTab: "appearance", panelLabel: "外观", label: "代码字体大小", target: { title: "代码字体大小", sourceTitle: "代码字体大小" } },
    ]);
  });

  it("carries the original stable reasoning setting ID through the catalog result", () => {
    for (const query of ["可用推理级别", "可用推理强度", "推理 强度"]) {
      const result = rankSettingsSearchResults(panels, catalog, query).find(item => item.target?.sourceTitle === "可用推理级别");
      expect(result?.target).toEqual({ title: "可用推理级别", sourceTitle: "可用推理级别", settingId: AVAILABLE_REASONING_SETTING_ID });
    }
    const entry = catalog.find(item => item.settingId === AVAILABLE_REASONING_SETTING_ID);
    expect(entry?.description).toBe("选择要在模型选择器中显示的推理级别。可用级别因模型而异。");
    expect(entry?.enTitle).toBe("Available reasoning levels");
    expect(entry?.enDescription).toBe("Choose which reasoning levels appear in the model picker. Availability varies by model.");
    expect(entry?.titleId).toBe("settings.agent.modelFeatures.reasoningEfforts.label");
    expect(entry?.descriptionId).toBe("settings.agent.modelFeatures.reasoningEfforts.description");
  });

  it("anchors inactive chat auto-archive separately from the archive page", () => {
    const [result] = rankSettingsSearchResults(panels, catalog, "自动归档不活跃的聊天");
    expect(result).toMatchObject({ tab: "general", target: { settingId: "general-auto-archive" } });
  });

  it.each([
    ["跟进行为", "后续消息处理方式"], ["纯文本输入", "纯文本编辑器"], ["任务运行时防止睡眠", "运行时防止系统休眠"], ["发送快捷键", "发送消息"],
  ])("keeps the old General label %s as a search alias for %s", (query, title) => {
    expect(rankSettingsSearchResults(panels, catalog, query)).toContainEqual({
      tab: "general", panelTab: "general", panelLabel: "常规", label: title,
      target: { title, sourceTitle: title },
    });
  });

  it("marks only registered memory controls as dependent on the selected host memory state", () => {
    expect(isPersonalizationMemorySetting(PERSONALIZATION_SETTING_IDS.enable)).toBe(true);
    expect(isPersonalizationMemorySetting(PERSONALIZATION_SETTING_IDS.toolAssisted)).toBe(true);
    expect(isPersonalizationMemorySetting(PERSONALIZATION_SETTING_IDS.reset)).toBe(true);
    expect(isPersonalizationMemorySetting(PERSONALIZATION_SETTING_IDS.localInstructions)).toBe(false);
    expect(isPersonalizationMemorySetting(undefined)).toBe(false);
    expect(isPersonalizationMemorySearchSettingAvailable(PERSONALIZATION_SETTING_IDS.enable, false)).toBe(false);
    expect(isPersonalizationMemorySearchSettingAvailable(PERSONALIZATION_SETTING_IDS.enable, true)).toBe(true);
    expect(isPersonalizationMemorySearchSettingAvailable(PERSONALIZATION_SETTING_IDS.localInstructions, false)).toBe(true);
  });

  it("keeps personalization search terms on the native descriptions", () => {
    const personalization = [{ tab: "personalization" as const, label: "个性化" }];
    const result = (query: string) => rankSettingsSearchResults(personalization, SETTINGS_OPTIONS.map(option => ({ ...option, sourceTitle: option.title })), query);
    expect(result("所选计算机").map(item => item.target?.sourceTitle)).toEqual(["MiniCode 指令"]);
    expect(result("AGENTS.md").map(item => item.target?.sourceTitle)).toEqual(["MiniCode 指令"]);
    for (const query of ["自定义指令", "INSTRUCTIONS.md", "prompt", "规则", "重置"]) expect(result(query)).toEqual([]);
    expect(result("MCP").map(item => item.target?.sourceTitle)).toEqual(["允许从使用工具的聊天中生成记忆"]);
    expect(result("删除").map(item => item.target?.sourceTitle)).toEqual(["删除 MiniCode 记忆"]);
    expect(result("所选主机")).toEqual([]);
    expect(result("记忆").map(item => item.target?.sourceTitle)).toEqual([
      "删除 MiniCode 记忆", "允许从使用工具的聊天中生成记忆", "启用 MiniCode 记忆功能",
    ]);
    expect(SETTINGS_OPTIONS.find(option => option.settingId === PERSONALIZATION_SETTING_IDS.enable)?.keywordsId).toBe("MiniCode memory");
  });

  it("matches a whole description query without combining unrelated entries", () => {
    const groups = [option("general", "Alpha", "Beta gamma"), option("general", "Delta", "Epsilon")];
    expect(rankSettingsSearchResults([{ tab: "general", label: "General" }], groups, "beta gamma"))
      .toMatchObject([{ label: "Alpha", target: { sourceTitle: "Alpha" } }]);
    expect(rankSettingsSearchResults([{ tab: "general", label: "General" }], groups, "gamma epsilon")).toEqual([]);
  });

  it.each(["拼写检查", "Spell check"])("finds the localized Appearance spell check control for %s", title => {
    const localizedCatalog = catalog.map(option => option.sourceTitle === "拼写检查" ? { ...option, title } : option);
    expect(rankSettingsSearchResults(panels, localizedCatalog, title)).toContainEqual({
      tab: "appearance", panelTab: "appearance", panelLabel: "外观", label: title,
      target: { title, sourceTitle: "拼写检查", settingId: "general-composer-spell-check" },
    });
  });

  it.each(["强调色", "背景", "前景", "半透明侧边栏"])("finds the existing appearance color destination %s", title => {
    expect(rankSettingsSearchResults(panels, catalog, title)).toContainEqual({
      tab: "appearance", panelTab: "appearance", panelLabel: "外观", label: title,
      target: { title, sourceTitle: title },
    });
    expect(catalog.find(option => option.title === title)?.requiresTranslucency).toBe(title === "半透明侧边栏" ? true : undefined);
  });

  it("matches catalog titles by native camel initials", () => {
    expect(rankSettingsSearchResults([{ tab: "general", label: "General" }], [option("general", "FooBar")], "FB"))
      .toMatchObject([{ label: "FooBar", target: { sourceTitle: "FooBar" } }]);
    expect(rankSettingsSearchResults([{ tab: "general", label: "FooBar" }], [], "FB")).toMatchObject([{ label: "FooBar", target: null }]);
  });

  it("ranks title matches ahead of keyword matches and displays catalog titles", () => {
    const ordered: SettingsSearchPanel[] = [{ tab: "appearance", label: "Appearance" }, { tab: "general", label: "General" }];
    const entries = [option("appearance", "needle"), option("general", "Control", "", "needle")];
    expect(rankSettingsSearchResults(ordered, entries, "needle").map(result => result.label)).toEqual(["needle", "Control"]);
  });

  it("does not invent catalog entries from page-only keywords", () => {
    expect(rankSettingsSearchResults([{ tab: "general", label: "General", terms: ["permissions"] }], [], "permissions")).toEqual([]);
  });

  it("treats exact provider aliases as a single page destination without changing field ranking", () => {
    const pages: SettingsSearchPanel[] = [{ tab: "provider", label: "Models and accounts", terms: ["Add account", "API services"] }];
    const entries = [option("provider", "API key")];
    expect(rankSettingsSearchResults(pages, entries, " ADD ACCOUNT ", "en-US")).toEqual([
      { tab: "provider", panelTab: "provider", panelLabel: "Models and accounts", label: "Models and accounts", target: null },
    ]);
    expect(rankSettingsSearchResults(pages, entries, "API")).toMatchObject([{ target: { title: "API key" } }]);
    expect(rankSettingsSearchResults([], entries, "API services")).toEqual([]);
  });

  it("keeps distinct MCP controls and child destinations within the same containing page", () => {
    const matched = rankSettingsSearchResults(panels, catalog, "MCP");
    expect(matched.filter(result => result.panelTab === "plugins").map(result => [result.tab, result.label]))
      .toEqual([["connectors", "MCP 服务"], ["connectors", "服务名称"], ["connectors", "MCP 服务器"]]);
  });

  it("deduplicates repeated catalog identities, while retaining same labels in distinct sections", () => {
    const entries = [option("general", "Control"), option("general", "Control"), option("appearance", "Control")];
    expect(rankSettingsSearchResults(panels, entries, "Control").map(result => result.tab)).toEqual(["general", "appearance"]);
  });

  it("prioritizes local environments among page matches and treats whitespace as inactive search", () => {
    expect(rankSettingsSearchResults(panels, [], "环")[0].tab).toBe("advanced");
    expect(rankSettingsSearchResults(panels, catalog, " \t\n ")).toEqual([]);
    expect(rankSettingsSearchResults(panels, catalog, "no-setting-matches-987654")).toEqual([]);
  });

  it("matches aligned BrowserUse, Voice, and sandbox_mode descriptions from webview.asar", () => {
    const sandbox = catalog.find(entry => entry.tab === "config" && entry.title === "沙箱模式");
    expect(sandbox?.description).toBe("选择 MiniCode 运行命令时的权限范围");

    const browser = catalog.filter(entry => entry.tab === "browser");
    expect(browser.find(entry => entry.title === "浏览器")?.description).toBe("允许 MiniCode 控制内置浏览器");
    expect(browser.find(entry => entry.title === "网页 URL 和链接打开位置")?.settingId).toBe("browser-default-link-target");
    expect(browser.find(entry => entry.title === "Supported by plugins")?.settingId).toBe("file-handlers-urls");
    expect(browser.find(entry => entry.title === "Default")).toMatchObject({
      settingId: "browser-web-default", description: "Where web links open by default",
    });
    expect(browser.find(entry => entry.title === "本地 URL 打开位置")?.description).toBe("本地开发站点默认打开位置");
    expect(browser.find(entry => entry.title === "显示完整 URL")?.description).toBe("在地址栏中显示路径、查询参数和片段");
    expect(browser.find(entry => entry.title === "导入…")?.settingId).toBe("browser-import-profile");
    expect(browser.find(entry => entry.title === "显示完整 URL")?.settingId).toBe("browser-show-full-url");
    expect(browser.find(entry => entry.title === "浏览数据")?.settingId).toBe("browser-browsing-data");
    expect(browser.find(entry => entry.title === "批注截图")?.settingId).toBe("browser-annotation-screenshots");
    expect(browser.find(entry => entry.title === "书签")?.settingId).toBe("browser-bookmarks");
    expect(browser.find(entry => entry.title === "浏览历史记录")?.settingId).toBe("browser-browsing-history");
    expect(browser.find(entry => entry.title === "显示书签栏")?.settingId).toBe("browser-bookmarks-bar");
    expect(browser.find(entry => entry.title === "浏览数据")?.description).toBe("清除应用内浏览器中的浏览历史记录、网站数据、缓存和下载历史记录");
    expect(browser.find(entry => entry.title === "浏览历史记录")?.description).toBe("查看和管理在内置浏览器中访问过的页面");
    expect(browser.find(entry => entry.title === "下载位置")).toMatchObject({
      description: "系统下载文件夹", settingId: "browser-download-location",
    });
    expect(browser.find(entry => entry.title === "下载前询问保存位置")?.settingId).toBe("browser-prompt-for-download-location");
    expect(browser.find(entry => entry.title === "下载历史记录")?.settingId).toBe("browser-download-history");
    expect(browser.find(entry => entry.title === "批注截图")?.description).toBe("截图可帮助 MiniCode 更好地理解和处理批注，但会增加套餐用量");

    const voice = catalog.filter(entry => entry.tab === "voice");
    expect(voice.find(entry => entry.title === "听写快捷键")?.description).toBe("按住即可进行语音输入，或连按两次启用免提模式");
    expect(voice.find(entry => entry.title === "单击听写快捷键")?.description).toBe("按一次开始，再按一次结束");
    expect(voice.find(entry => entry.title === "听写词典")?.description).toBe("听写应能识别的词语或短语");

    const appshots = catalog.filter(entry => entry.tab === "appshots");
    expect(appshots.find(entry => entry.title === "播放音效")?.description).toBe("截取窗口时播放提示音");

    const worktreeRoot = catalog.find(entry => entry.tab === "worktrees" && entry.title === "工作树根目录");
    expect(worktreeRoot?.description).toBe("留空以使用默认位置");
  });

  it("matches aligned General licenses, context usage, plain text, and Personalization memory copy from webview.asar", () => {
    const licenses = catalog.find(entry => entry.tab === "general" && entry.title === "打开源许可证");
    expect(licenses).toMatchObject({
      titleId: "settings.openSourceLicenses.rowLabel",
      descriptionId: "settings.openSourceLicenses.rowDescription",
      description: "捆绑依赖项的第三方声明",
      enTitle: "Open source licenses",
      enDescription: "Third-party notices for bundled dependencies",
    });
    expect(rankSettingsSearchResults(panels, catalog, "开源许可证").map(item => item.target?.sourceTitle)).toContain("打开源许可证");

    const contextUsage = catalog.find(entry => entry.tab === "general" && entry.title === "显示上下文使用情况");
    expect(contextUsage).toMatchObject({
      titleId: "settings.general.contextUsageIndicator.label",
      descriptionId: "settings.composer.contextUsage.help",
      description: "查看当前聊天距离上下文上限还有多少空间",
      enTitle: "Show context usage",
      enDescription: "See how close the current chat is to its context limit",
    });
    expect(rankSettingsSearchResults(panels, catalog, "显示上下文窗口使用情况").map(item => item.target?.sourceTitle)).toContain("显示上下文使用情况");

    const plainText = catalog.find(entry => entry.tab === "general" && entry.title === "纯文本编辑器");
    expect(plainText).toMatchObject({
      titleId: "settings.general.composer.plainTextMode.label",
      descriptionId: "settings.general.composer.plainTextMode.messageFormattingDescription",
      description: "撰写消息和查看 MiniCode 提示词时，将代码、Markdown 和链接保留为纯文本",
      enTitle: "Plain text composer",
      enDescription: "Keep code, Markdown, and links as literal text when writing messages and viewing your MiniCode prompts",
    });
    const makeLanguage = (locale: "zh-CN" | "en-US") => ({
      locale,
      t: ((key: string, values?: Record<string, string | number>) => translate(locale, key as Parameters<typeof translate>[1], values)) as never,
      formatMessage: (descriptor: Parameters<typeof formatSourceMessage>[1], values?: Parameters<typeof formatSourceMessage>[2]) => formatSourceMessage(locale, descriptor, values),
      formatRichMessage: (descriptor: Parameters<typeof formatSourceRichMessage>[1], values?: Parameters<typeof formatSourceRichMessage>[2]) => formatSourceRichMessage(locale, descriptor, values),
    });
    expect(translateSettingsOptionDescription(plainText!, makeLanguage("zh-CN"))).toBe("撰写消息和查看 MiniCode 提示词时，将代码、Markdown 和链接保留为纯文本");
    expect(translateSettingsOptionDescription(plainText!, makeLanguage("en-US"))).toBe("Keep code, Markdown, and links as literal text when writing messages and viewing your MiniCode prompts");
    expect(translateSettingsOptionDescription(NOTIFICATION_SETTINGS.turnMode, makeLanguage("zh-CN"))).toBe("设置 MiniCode 完成后何时提醒你");
    expect(translateSettingsOptionDescription(NOTIFICATION_SETTINGS.turnMode, makeLanguage("en-US"))).toBe("Set when MiniCode alerts you that it's finished");
    const persistent = catalog.find(entry => entry.settingId === PERSISTENT_MODE_SETTING.settingId)!;
    expect(translateSettingsOptionTitle(persistent, makeLanguage("zh-CN"))).toBe("Persistent 模式");
    expect(translateSettingsOptionTitle(persistent, makeLanguage("en-US"))).toBe("Persistent mode");
    expect(translateSettingsOptionDescription(persistent, makeLanguage("zh-CN"))).toBe(PERSISTENT_MODE_SETTING.description);
    expect(translateSettingsOptionDescription(persistent, makeLanguage("en-US"))).toBe(PERSISTENT_MODE_SETTING.enDescription);
    const plugins = catalog.find(entry => entry.settingId === "general-plugins")!;
    expect(translateSettingsOptionTitle(plugins, makeLanguage("en-US"))).toBe("Plugins");
    expect(translateSettingsOptionDescription(plugins, makeLanguage("zh-CN"))).toBe("允许 MiniCode 使用已安装的插件");
    expect(translateSettingsOptionDescription(plugins, makeLanguage("en-US"))).toBe("Allow MiniCode to use your connected plugins");

    const compression = catalog.find(entry => entry.settingId === "general-rollout-compression")!;
    expect(translateSettingsOptionTitle(compression, makeLanguage("en-US"))).toBe("Compress local chat history");
    expect(translateSettingsOptionDescription(compression, makeLanguage("zh-CN"))).toBe("压缩较早的本地聊天历史记录，以节省磁盘空间。重启 MiniCode 后更改生效。");
    expect(translateSettingsOptionDescription(compression, makeLanguage("en-US"))).toBe("Save disk space by compressing older local chat history. Restart MiniCode to apply changes.");
    expect(translate("zh-CN", "录音已中断")).toBe("录音已中断");
    expect(translate("en-US", "录音已中断")).toBe("Recording interrupted");

    const openLinks = catalog.find(entry => entry.settingId === "browser-default-link-target")!;
    expect(translateSettingsOptionTitle(openLinks, makeLanguage("zh-CN"))).toBe("网页 URL 和链接打开位置");
    expect(translateSettingsOptionDescription(openLinks, makeLanguage("zh-CN"))).toBe("Choose where web links, pull requests, and extension links open.");
    expect(translateSettingsOptionDescription(openLinks, makeLanguage("en-US"))).toBe("Choose where web links, pull requests, and extension links open.");

    const enableMemory = catalog.find(entry => entry.settingId === PERSONALIZATION_SETTING_IDS.enable);
    expect(enableMemory?.description).toBe("根据 {v0} 上的聊天创建记忆，并使用这些记忆为今后在 {v0} 上的聊天提供个性化体验");
  });

  it("F93/F104/F172: registers the Codex high contrast, realtime voice, screen context and playback ducking destinations", () => {
    const highContrast = catalog.find(entry => entry.tab === "appearance" && entry.settingId === "accessibility-high-contrast");
    expect(highContrast).toMatchObject({
      title: "高对比度模式",
      description: "让颜色较淡的文本、图标和控件更清晰易辨",
      enTitle: "High contrast mode",
      enDescription: "Make muted text, icons, and controls easier to see",
      settingId: "accessibility-high-contrast",
    });
    expect(rankSettingsSearchResults(panels, catalog, "高对比度模式")).toContainEqual({
      tab: "appearance", panelTab: "appearance", panelLabel: "外观", label: "高对比度模式",
      target: { title: "高对比度模式", sourceTitle: "高对比度模式", settingId: "accessibility-high-contrast" },
    });

    const voice = catalog.find(entry => entry.tab === "voice" && entry.settingId === "voice-realtime-voice");
    expect(voice).toMatchObject({ title: "语音", description: "选择用于新语音聊天的语音", enTitle: "Voice", enDescription: "Choose the voice for new voice chats" });
    const screenContext = catalog.find(entry => entry.tab === "voice" && entry.settingId === "voice-screen-context");
    expect(screenContext).toMatchObject({
      title: "屏幕上下文",
      description: "当你提到屏幕上的内容时，允许 ChatGPT 查看你正在使用的应用。ChatGPT 首次需要访问时，macOS 会请求授权。",
      enTitle: "Screen context",
    });
    const hotkey = catalog.find(entry => entry.tab === "voice" && entry.settingId === "voice-realtime-hotkey");
    expect(hotkey).toMatchObject({ title: "语音聊天快捷键", description: "在桌面端任意位置启动语音聊天", enTitle: "Voice chat hotkey" });
    const ducking = catalog.find(entry => entry.tab === "voice" && entry.settingId === "voice-playback-ducking");
    expect(ducking).toMatchObject({ title: "降低其他应用的音量", description: "语音输入时，自动调低其他应用的音量", enTitle: "Lower other app audio" });
    const voicePanels: SettingsSearchPanel[] = [...panels, { tab: "voice", label: "语音" }];
    expect(rankSettingsSearchResults(voicePanels, catalog, "屏幕上下文").some(result => result.target?.settingId === "voice-screen-context")).toBe(true);
    expect(rankSettingsSearchResults(voicePanels, catalog, "voice-realtime-voice").some(result => result.target?.settingId === "voice-realtime-voice")).toBe(false);
    expect(rankSettingsSearchResults(voicePanels, catalog, "语音聊天快捷键").some(result => result.target?.settingId === "voice-realtime-hotkey")).toBe(true);
  });
});

describe("Codex 26.1218 settings catalog coverage (F102)", () => {
  const expectedIds = [
    "general-start-screen", "general-composer-tips", "general-homepage-suggestions", "general-show-predictions",
    "agent-automatic-idle-updates", "general-popout-window-shortcut", "general-popout-window-projectless",
    "general-quick-chat-hotkey", "general-region-screenshot-current-chat", "general-region-screenshot-new-chat",
    "general-about-task-manager", "general-performance-trace", "general-send-feedback",
    "appearance-pages-full-width", "appearance-pages-smart-punctuation",
    "voice-screen-context", "voice-realtime-hotkey", "voice-live-transcription", "voice-playback-ducking",
    "voice-dictation-sounds", "voice-audio-output",
    "agent-config-scope", "agent-config-toml", "agent-open-config",
    "code-review-collapse-test-files", "worktree-creation-preference",
  ];

  it("registers each anchored settings row once in the search catalog", () => {
    for (const settingId of expectedIds) {
      const matches = SETTINGS_OPTIONS.filter(option => option.settingId === settingId);
      expect(matches, settingId).toHaveLength(1);
    }
  });

  it("translates the new titles and descriptions from source messages", () => {
    const makeLanguage = (locale: "zh-CN" | "en-US") => ({
      locale,
      t: ((key: string, values?: Record<string, string | number>) => translate(locale, key as Parameters<typeof translate>[1], values)) as never,
      formatMessage: (descriptor: Parameters<typeof formatSourceMessage>[1], values?: Parameters<typeof formatSourceMessage>[2]) => formatSourceMessage(locale, descriptor, values),
      formatRichMessage: (descriptor: Parameters<typeof formatSourceRichMessage>[1], values?: Parameters<typeof formatSourceRichMessage>[2]) => formatSourceRichMessage(locale, descriptor, values),
    });
    const start = catalog.find(entry => entry.settingId === "general-start-screen")!;
    expect(translateSettingsOptionTitle(start, makeLanguage("zh-CN"))).toBe("启动界面");
    expect(translateSettingsOptionTitle(start, makeLanguage("en-US"))).toBe("Start screen");
    expect(translateSettingsOptionDescription(start, makeLanguage("zh-CN"))).toBe("选择启动应用时打开的内容");
    expect(translateSettingsOptionDescription(start, makeLanguage("en-US"))).toBe("Choose what opens when you start the app");
    const collapse = catalog.find(entry => entry.settingId === "code-review-collapse-test-files")!;
    expect(translateSettingsOptionTitle(collapse, makeLanguage("zh-CN"))).toBe("默认折叠测试文件");
    expect(translateSettingsOptionTitle(collapse, makeLanguage("en-US"))).toBe("Collapse test files by default");
    expect(translateSettingsOptionDescription(collapse, makeLanguage("en-US"))).toBe("Turn off to see test diffs expanded when you open a review");
    const worktree = catalog.find(entry => entry.settingId === "worktree-creation-preference")!;
    expect(translateSettingsOptionTitle(worktree, makeLanguage("en-US"))).toBe("Create worktrees for edits");
    expect(translateSettingsOptionDescription(worktree, makeLanguage("zh-CN"))).toBe("MiniCode 可根据需要创建工作树，将修改与你的修改分开。");
    expect(translateSettingsOptionDescription(worktree, makeLanguage("en-US"))).toBe("MiniCode can create a worktree as needed to keep its edits separate from yours.");
    const scope = catalog.find(entry => entry.settingId === "agent-config-scope")!;
    expect(translateSettingsOptionTitle(scope, makeLanguage("en-US"))).toBe("Configuration scope");
  });
});
