export interface WhatsNewEntry {
  version: string;
  date: string;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  highlightsZh: readonly string[];
  highlightsEn: readonly string[];
}

export const MINICODE_CURRENT_VERSION = "0.2.4";

export const MINICODE_CHANGELOG: readonly WhatsNewEntry[] = [
  {
    version: "0.2.4",
    date: "2026-12-05",
    titleZh: "代码模式顶栏 Command Center 与深度工作流对齐",
    titleEn: "Code mode Command Center and deep workflow parity",
    summaryZh: "新增代码模式居中 Command Center 搜索框、右侧 AI 对话历史切换与更完善的浏览器/Hook 诊断能力。",
    summaryEn: "Adds centered Command Center in Code mode, chat history switching in the AI pane header, and structured Hook/Browser diagnostics.",
    highlightsZh: [
      "代码模式顶栏支持居中 Command Center 快捷检索（文件、> 命令、@ 符号、# 项目符号、: 行号）与编辑器历史前后跳转。",
      "右侧 AI 面板头与编辑器标签栏 35px 齐平，支持直接新建会话与历史会话下拉切换。",
      "消息气泡 Hook 统计升级为结构化 Runs/Blocked/Failed 诊断弹窗，支持 14 类事件与分类输出查看。",
      "内置浏览器设置支持三态书签栏显示、展开逐类清除浏览数据与完整站点权限管理。",
    ],
    highlightsEn: [
      "Centered Command Center in Code mode titlebar (files, > commands, @ symbols, # workspace symbols, : line) wired to editor navigation history.",
      "Right AI chat header aligned to 35px with direct New Chat (+) and recent chat history switcher.",
      "Structured Hook Stats dialog with Runs/Blocked/Failed summary cards and categorized hook outputs.",
      "Tri-state bookmarks bar visibility, expandable per-category clear browsing data, and full site permission controls.",
    ],
  },
  {
    version: "0.2.3",
    date: "2026-12-04",
    titleZh: "会话队列控制、行内评审与多审批队列升级",
    titleEn: "Queue controls, batch diff review, and multi-approval navigation",
    summaryZh: "支持暂停/恢复待发消息队列、批量 Diff 评审提交与多审批队列 1 / N 切换。",
    summaryEn: "Adds pause/resume queued follow-ups, batch diff review submission, and 1 / N multi-approval queue navigation.",
    highlightsZh: [
      "待发队列新增暂停横幅、断连未确认提示、失败重试与消息预览弹窗。",
      "支持从会话列表拖拽或一键引用聊天上下文至输入框，并扩展 /local、/worktree、/chat、/ide 上下文命令。",
      "Diff 审查支持即时评论与批量评审切换，大文件自动提供编辑器直达入口。",
    ],
    highlightsEn: [
      "Queued follow-ups gain pause banner, offline unconfirmed badges, retry, and preview modal.",
      "Reference chats directly into the composer via dedicated handle or /local, /worktree, /chat, and /ide commands.",
      "Diff review supports immediate vs batch review comments and large-file editor jump.",
    ],
  },
  {
    version: "0.2.2",
    date: "2026-12-02",
    titleZh: "语音听写、浏览器扩展管理与终端任务隔离",
    titleEn: "Voice dictation, browser extensions, and terminal task isolation",
    summaryZh: "新增内置浏览器扩展管理器、语音听写输入以及跨项目终端与任务会话隔离。",
    summaryEn: "Introduces built-in browser extensions manager, voice dictation, and workspace-isolated terminal tasks.",
    highlightsZh: [
      "支持在设置中管理内置浏览器扩展程序的启用、固定与移除。",
      "支持通过快捷键唤起语音听写并直接流式写入输入框。",
      "侧栏新增置顶排序与跨自定义分组拖拽整理会话。",
    ],
    highlightsEn: [
      "Manage built-in browser extensions directly inside Browser settings.",
      "Stream voice dictation straight into the active composer or prompt input.",
      "Pin ordering and cross-section drag-and-drop thread organization in the sidebar.",
    ],
  },
  {
    version: "0.2.1",
    date: "2026-11-28",
    titleZh: "Git Worktree 隔离执行与本地插件市场",
    titleEn: "Git Worktree isolation and local plugin marketplace",
    summaryZh: "支持一键在隔离 Git Worktree 中并行开发，并统一管理技能与 MCP 插件。",
    summaryEn: "Run isolated Git Worktree sessions in parallel and manage skills and MCP plugins from one catalog.",
    highlightsZh: [
      "支持本地工作区与隔离 Worktree 之间无损移交会话上下文。",
      "统一插件与技能目录支持按工作区启用并即时同步至命令面板。",
    ],
    highlightsEn: [
      "Hand off active conversations seamlessly between local checkout and isolated worktrees.",
      "Unified plugin and skill catalog with instant command palette synchronization.",
    ],
  },
];

export const MINICODE_QUICKSTART_GUIDE: ReadonlyArray<{
  titleZh: string;
  titleEn: string;
  bodyZh: string;
  bodyEn: string;
}> = [
  {
    titleZh: "1. 选择项目并在协作 / 代码模式间切换",
    titleEn: "1. Open a workspace and switch between Cowork and Code modes",
    bodyZh: "在顶栏或侧栏打开本地项目目录；需要专注阅读与编辑代码时切换到代码模式，右侧保留 AI 对话与顶部 Command Center 快捷检索。",
    bodyEn: "Open a local project folder from the sidebar or header. Switch to Code mode for full editor + terminal + Command Center with the AI chat pane docked on the right.",
  },
  {
    titleZh: "2. 使用斜杠命令与 @ 引用精准提供上下文",
    titleEn: "2. Use slash commands and @ mentions for precise context",
    bodyZh: "在输入框输入 / 浏览命令（含 /local、/worktree、/chat、/ide、/project、/plan），输入 @ 引用文件或符号，或直接拖入文件与历史会话。",
    bodyEn: "Type / in the composer for commands (/local, /worktree, /chat, /ide, /project, /plan), @ to mention files or symbols, or drag files and threads directly into the composer.",
  },
  {
    titleZh: "3. 安全审阅 Diff、管理钩子与定时任务",
    titleEn: "3. Review diffs safely, configure hooks, and schedule automations",
    bodyZh: "在变更面板逐行添加本地评论或批量提交评审；在「设置 -> 钩子」审查并信任生命周期 Hook，在「已安排」中自动化周期巡检。",
    bodyEn: "Add inline or batched review comments in the Diff panel, review lifecycle hooks in Settings -> Hooks, and schedule recurring tasks in Automations.",
  },
];

const LAST_SEEN_VERSION_KEY = "minicode.whatsNew.lastSeenVersion.v1";
const DISMISSED_BANNER_VERSION_KEY = "minicode.whatsNew.bannerDismissedVersion.v1";
const WHATS_NEW_UPDATED_EVENT = "minicode:whats-new-updated";

function notifyWhatsNewUpdated(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WHATS_NEW_UPDATED_EVENT));
  }
}

export function subscribeWhatsNew(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(WHATS_NEW_UPDATED_EVENT, listener);
  return () => window.removeEventListener(WHATS_NEW_UPDATED_EVENT, listener);
}

export function getLatestChangelogEntry(): WhatsNewEntry {
  return MINICODE_CHANGELOG[0];
}

export function getRecentChangelogEntries(limit = 3): readonly WhatsNewEntry[] {
  return MINICODE_CHANGELOG.slice(0, Math.max(1, limit));
}

export function getLastSeenWhatsNewVersion(): string | null {
  try {
    return localStorage.getItem(LAST_SEEN_VERSION_KEY);
  } catch {
    return null;
  }
}

export function isChangelogEntryUnread(version: string, lastSeen = getLastSeenWhatsNewVersion()): boolean {
  if (!lastSeen) return version === getLatestChangelogEntry().version;
  return compareVersions(version, lastSeen) > 0;
}

export function hasUnreadWhatsNew(): boolean {
  return isChangelogEntryUnread(getLatestChangelogEntry().version);
}

export function markWhatsNewSeen(version: string = getLatestChangelogEntry().version): void {
  try {
    localStorage.setItem(LAST_SEEN_VERSION_KEY, version);
  } catch {}
  notifyWhatsNewUpdated();
}

export function shouldShowPostUpgradeBanner(currentVersion: string = MINICODE_CURRENT_VERSION): boolean {
  try {
    const dismissed = localStorage.getItem(DISMISSED_BANNER_VERSION_KEY);
    if (dismissed === currentVersion) return false;
    const lastSeen = localStorage.getItem(LAST_SEEN_VERSION_KEY);
    if (!lastSeen) return false;
    return compareVersions(currentVersion, lastSeen) > 0;
  } catch {
    return false;
  }
}

export function dismissPostUpgradeBanner(currentVersion: string = MINICODE_CURRENT_VERSION): void {
  try {
    localStorage.setItem(DISMISSED_BANNER_VERSION_KEY, currentVersion);
    localStorage.setItem(LAST_SEEN_VERSION_KEY, currentVersion);
  } catch {}
  notifyWhatsNewUpdated();
}

export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function formatChangelogDate(isoDate: string, locale: string): string {
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return isoDate;
  try {
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(parsed));
  } catch {
    return isoDate;
  }
}
