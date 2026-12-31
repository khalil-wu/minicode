import { useI18n, type Translate } from "../i18n";
import { Archive, AtSign, BarChart3, Bot, Brain, Bug, ChevronRight, Code2, Cpu, DollarSign, Download, FileText, Folder,
  Gauge, GitBranch, Globe, History, Info, Layers, ListChecks, MessageCircle, MessageCirclePlus, Palette,
  PlugZap, Plugin, RefreshCw, Server, ShieldAlert, ShieldCheck, Skills, Smile, Target, Trash2, Zap } from "../lib/icons";
import { SourcePetIcon } from "../pets/SourcePetIcon";
import { chatFileIcon } from "../lib/chat-file-icons";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isDesktop, fsListTree, fsSearchFiles, type FsSearchResult } from "../desktop/runtime";
import { useAppStore } from "../stores";
import { listWorkspaceTree, searchWorkspaceFiles } from "../protocol/workspace";
import { fuzzyFilter, fuzzyScore } from "../lib/fuzzy-match";
import { buildRuntimeSlashArgMenuItems, buildRuntimeSlashMenuItems, isRuntimeSlashSkillPicker } from "../lib/runtime-commands";
import { mentionSearchCache, mentionTreeCache, type MentionFileItem } from "./mention-cache";
import { workspaceFilePathComparisonKey } from "../lib/workspace-path";
import { useComposerPlugins } from "./useComposerPlugins";
import { useCodeComposerMenuPosition } from "./useCodeComposerMenuPosition";
import { ComposerReferenceIcon } from "./ComposerReferenceIcon";
import { ComposerMentionIcon } from "./ComposerMentionIcon";
import { composerPluginReference, localizeComposerPluginDescription, type InlineComposerReference } from "./composer-references";
import { workspaceDisplayName } from "../lib/workspace-display";
import type { ConversationMeta, FileContextRef, McpServerStatus, SlashCommand, SubagentState } from "../stores/types";

const workbenchContextReference = (source: "problems" | "git" | "terminal" | "codebase", name: string) => ({
  kind: "workbench" as const,
  source,
  name,
  path: `workbench://${source}`,
});
import { browserOwnerId, readBrowserWorkbench } from "../stores/browser-workbench";
import { ContextUsageGlyph, projectContextUsage } from "../shell/UsageRing";
import { composerSuggestionMatcher, rankComposerSuggestions, type ComposerSuggestionCandidate, type ComposerSuggestionSection } from "./composer-suggestion-match";
import type { ComposerSuggestionSource } from "./RichComposerEditor";
import { appendComposerTokenAnchor } from "./input-selection";

export type ComposerMenuLeadingItem = {
  key: string;
  id: string;
  label: string;
  detail?: string;
  searchTerms?: string[];
  searchKeywords?: string[];
  icon?: ReactNode;
  disabled?: boolean;
} & ({ type: "action"; action: () => void } | { type: "submenu"; source: ComposerSuggestionSource });

interface Props {
  open: boolean;
  kind: "slash" | "mention" | "skill";
  filter?: string;
  onSelect: (value: string, reference?: InlineComposerReference) => void;
  onCompleteQuery?: (query: string, expectedToken: string) => void;
  placement?: "above" | "below";
  workspaceRoot?: string;
  ownerKey?: string;
  variant?: "add";
  codeAddTrigger?: React.RefObject<HTMLButtonElement>;
  source?: ComposerSuggestionSource | null;
  composing?: boolean;
  leadingItems?: ComposerMenuLeadingItem[];
  onLeadingItemSelect?: (item: ComposerMenuLeadingItem) => void;
  onEmptyChange?: (empty: boolean) => void;
}

type FileItem = MentionFileItem;

interface MenuItem {
  name: string;
  description: string;
  type?: "file" | "folder" | "plugin" | "skill" | "command" | "argument" | "conversation" | "workbench" | "agent" | "browser" | "mcp";
  disabled?: boolean;
  path?: string;
  section?: string;
  keywords?: string[];
  displayName?: string;
  icon?: string;
  sourceLevel?: string;
  active?: boolean;
  allowImplicitInvocation?: boolean;
  mcpDependencies?: string[];
  defaultPrompt?: string;
  skillPath?: string;
  marketplace?: string;
  reference?: InlineComposerReference;
  leading?: ComposerMenuLeadingItem;
  menuKey?: string;
  hasSubmenu?: boolean;
}

const MENTION_SEARCH_DEBOUNCE_MS = 150;
const MENTION_CACHE_LIMIT = 80;
const NO_CONVERSATIONS: ConversationMeta[] = [];
const NO_MENTIONS: FileContextRef[] = [];
const NO_SUBAGENTS: SubagentState[] = [];
const NO_MCP_SERVERS: McpServerStatus[] = [];
const MAX_BROWSER_TAB_CONTEXTS = 5;

const HIDDEN_VCS_OR_SYSTEM_NAMES = new Set([".git", ".hg", ".svn", ".ds_store", "node_modules", "__pycache__"]);

const CODEX_CORE_SLASH_ITEMS: ReadonlyArray<{
  name: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  keywords: string[];
  hasSubmenu?: boolean;
}> = [
  { name: "/mcp", labelZh: "MCP", labelEn: "MCP", descZh: "显示 MCP 服务器状态", descEn: "Show MCP server status", keywords: ["mcp", "connector", "连接器", "服务器"], hasSubmenu: true },
  { name: "/init", labelZh: "初始化", labelEn: "Init", descZh: "创建包含 MiniCode 指令的 AGENTS.md 文件", descEn: "Create an AGENTS.md file with MiniCode instructions", keywords: ["init", "agents", "初始化"] },
  { name: "/feedback", labelZh: "反馈", labelEn: "Feedback", descZh: "发送有关此聊天的反馈", descEn: "Send feedback about this chat", keywords: ["feedback", "反馈", "日志"] },
  { name: "/local", labelZh: "在本地处理", labelEn: "Work locally", descZh: "在本地运行此聊天", descEn: "Run this chat locally", keywords: ["local", "本地", "work"] },
  { name: "/worktree", labelZh: "工作树", labelEn: "Worktree", descZh: "在新的工作树中运行此聊天", descEn: "Run this chat in a new worktree", keywords: ["worktree", "工作树", "branch"] },
  { name: "/project", labelZh: "在项目中使用 Work", labelEn: "Work in a project", descZh: "为新聊天选择项目", descEn: "Choose project for new chats", keywords: ["work", "project", "项目"], hasSubmenu: true },
  { name: "/pet", labelZh: "智能伙伴", labelEn: "Companion", descZh: "唤醒或收起桌面智能伙伴", descEn: "Show or hide desktop companion", keywords: ["pet", "companion", "mini", "智能伙伴", "宠物"] },
  { name: "/status", labelZh: "状态", labelEn: "Status", descZh: "显示聊天 ID、上下文用量和速率限制", descEn: "Show chat ID, context usage, and rate limits", keywords: ["status", "状态", "usage", "速率"] },
  { name: "/goal", labelZh: "目标", labelEn: "Goal", descZh: "设置要持续追求的目标", descEn: "Set an ongoing goal to pursue", keywords: ["goal", "目标"] },
  { name: "/sketch", labelZh: "绘图", labelEn: "Sketch", descZh: "绘制草图", descEn: "Draw a sketch", keywords: ["sketch", "draw", "绘图", "草图"] },
  { name: "/chat", labelZh: "聊天", labelEn: "Chat", descZh: "不要在项目中工作", descEn: "Don't work in a project", keywords: ["chat", "聊天", "对话"] },
  { name: "/model", labelZh: "模型", labelEn: "Model", descZh: "", descEn: "", keywords: ["model", "模型"], hasSubmenu: true },
  { name: "/reasoning", labelZh: "推理", labelEn: "Reasoning", descZh: "", descEn: "", keywords: ["reasoning", "推理", "effort"], hasSubmenu: true },
  { name: "/speed", labelZh: "速度", labelEn: "Speed", descZh: "切换回复速度档位", descEn: "Switch response speed", keywords: ["speed", "fast", "速度", "快速"], hasSubmenu: true },
  { name: "/voice", labelZh: "语音", labelEn: "Voice", descZh: "开始语音聊天", descEn: "Start voice chat", keywords: ["voice", "语音", "realtime"], hasSubmenu: true },
  { name: "/plan", labelZh: "计划模式", labelEn: "Plan mode", descZh: "开启计划模式", descEn: "Turn plan mode on", keywords: ["plan", "计划", "计划模式"] },
];

const REASONING_EFFORT_LABEL_KEYS: Record<string, string> = {
  none: "composer.mode.local.reasoning.none.label",
  off: "composer.mode.local.reasoning.none.label",
  minimal: "composer.mode.local.reasoning.minimal.label",
  low: "composer.mode.local.reasoning.low.label.v2",
  medium: "composer.mode.local.reasoning.medium.label",
  high: "composer.mode.local.reasoning.high.label",
  xhigh: "composer.mode.local.reasoning.xhigh.label",
  ultra: "composer.mode.local.reasoning.ultra.label",
  max: "composer.mode.local.reasoning.max.label",
  persistent: "composer.mode.local.reasoning.persistent.label",
};

function stripMacPrivatePrefix(pathStr: string): string {
  if (pathStr.startsWith("/private/var/")) return pathStr.slice("/private".length);
  if (pathStr.startsWith("/private/tmp/")) return pathStr.slice("/private".length);
  if (pathStr.startsWith("/private/etc/")) return pathStr.slice("/private".length);
  return pathStr;
}

function normalizeComparableWorkspacePath(pathStr: string): string {
  const normalized = stripMacPrivatePrefix(pathStr.replace(/\\/g, "/").replace(/\/+$/, ""));
  // Normalize ~/foo and /Users/<user>/foo or /home/<user>/foo so tilde roots match absolute paths.
  return normalized.replace(/^~\//, "/").replace(/^\/(?:Users|home)\/[^/]+\//i, "/");
}

function relativeWorkspaceSubpath(rawPath: string, workspaceRoot: string): string {
  const normPath = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const normRoot = (workspaceRoot || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const cmpPath = stripMacPrivatePrefix(normPath);
  const cmpRoot = stripMacPrivatePrefix(normRoot);
  if (cmpRoot && (cmpPath === cmpRoot || cmpPath.toLowerCase() === cmpRoot.toLowerCase())) {
    return "";
  }
  if (cmpRoot && cmpPath.toLowerCase().startsWith(`${cmpRoot.toLowerCase()}/`)) {
    return cmpPath.slice(cmpRoot.length + 1);
  }
  if (normRoot) {
    const homeNormPath = normalizeComparableWorkspacePath(normPath);
    const homeNormRoot = normalizeComparableWorkspacePath(normRoot);
    if (homeNormRoot && homeNormPath.toLowerCase().startsWith(`${homeNormRoot.toLowerCase()}/`)) {
      return homeNormPath.slice(homeNormRoot.length + 1);
    }
  }
  // Managed worktree paths like ~/.codex/worktrees/<id>/... should strip up to the worktree root.
  const worktreeMatch = cmpPath.match(/\/\.codex\/worktrees\/[^/]+\/(.+)$/i);
  if (worktreeMatch?.[1]) {
    return worktreeMatch[1];
  }
  // If rawPath is already relative, return it cleanly; if it's an unmatched absolute
  // temp/host path, strip leading temp folders so raw host temp paths never leak.
  if (cmpRoot && (normPath.startsWith("/") || normPath.startsWith("~/") || /^[a-zA-Z]:\//.test(normPath))) {
    const rootBase = cmpRoot.split("/").filter(Boolean).pop();
    if (rootBase) {
      const marker = `/${rootBase}/`;
      const idx = cmpPath.toLowerCase().lastIndexOf(marker.toLowerCase());
      if (idx >= 0) return cmpPath.slice(idx + marker.length);
    }
  }
  return normPath;
}

function isHiddenTreeEntry(name: string, rawPath: string, workspaceRoot: string): boolean {
  const rel = relativeWorkspaceSubpath(rawPath || name, workspaceRoot);
  // Only inspect segments inside the workspace (never ancestor folders like ~/.codex/worktrees or /private/var).
  const isUnresolvedAbsolute = rel.startsWith("/") || rel.startsWith("~/") || /^[a-zA-Z]:\//.test(rel);
  const cleanName = (name || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const cleanRaw = (rawPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const fallbackBase = cleanName.split("/").filter(Boolean).pop() || cleanRaw.split("/").filter(Boolean).pop() || "";
  const segments = isUnresolvedAbsolute
    ? (fallbackBase ? [fallbackBase] : [])
    : (rel || cleanName).split("/").filter(Boolean);
  const base = (fallbackBase || segments[segments.length - 1] || "").trim();
  if (!base) return true;
  if (HIDDEN_VCS_OR_SYSTEM_NAMES.has(base.toLowerCase())) return true;
  if (segments.some((seg) => HIDDEN_VCS_OR_SYSTEM_NAMES.has(seg.toLowerCase()))) return true;
  return base.startsWith(".") || segments.some(seg => seg.startsWith("."));
}

function formatWorkspaceParentDirectory(rawPath: string, workspaceRoot: string): string {
  const rel = relativeWorkspaceSubpath(rawPath, workspaceRoot);
  if (!rel) return "";
  if (rel.startsWith("/") || /^[a-zA-Z]:\//.test(rel)) {
    // Never leak raw host temp/absolute paths in the @ mention row subtitle.
    return "";
  }
  const idx = rel.lastIndexOf("/");
  if (idx <= 0) return "";
  const parent = rel.slice(0, idx);
  if (parent.startsWith("/private/var/folders/") || parent.startsWith("/var/folders/") || parent.startsWith("/tmp/")) {
    return "";
  }
  return parent;
}

// JRie.G ranks the composer's file source before combining it with other sections.
const EXCLUDED_MENTION_PATH = /(?:^|\/)(?:\.(?:git|hg|next|pnpm-store|svn|turbo|yarn)|build|coverage|dist|node_modules)(?:\/|$)/;

function rankMentionFiles(files: FsSearchResult[], query: string, root: string, section: string): FileItem[] {
  const score = composerSuggestionMatcher(query);
  return files.map(file => {
    const path = relativeWorkspaceSubpath(file.path, root);
    const name = file.name || path.split("/").pop() || file.path;
    const folder = file.kind === "folder" || /[/\\]$/.test(file.path);
    const labelScore = score(name);
    return { file, path, name, folder, labelScore, fileHit: !folder && labelScore > 0 };
  }).filter(({ path, labelScore }) => !EXCLUDED_MENTION_PATH.test(path) && (labelScore > 0 || score(path) > 0))
    .sort((a, b) => Number(b.fileHit) - Number(a.fileHit) || b.labelScore - a.labelScore
      || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ file, folder, name }) => {
      const type = folder ? "folder" : "file";
      return { name, type, section, description: formatWorkspaceParentDirectory(file.path, root), path: type + ":" + file.path };
    });
}

const rememberMentionResults = (cache: Map<string, FileItem[]>, key: string, results: FileItem[]) => {
  if (!cache.has(key) && cache.size >= MENTION_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(key, results);
};

export const MenuOverlay = ({ open, kind, filter, onSelect, onCompleteQuery, placement = "above", workspaceRoot, ownerKey, variant, source, composing = false,
  leadingItems = [], onLeadingItemSelect, codeAddTrigger, onEmptyChange }: Props) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const [activeSelection, setActiveSelection] = useState({ scope: "", index: 0, key: null as string | null });
  const [mentionTab, setMentionTab] = useState<"all" | "files" | "threads">("all");
  const [fileState, setFileState] = useState({ key: "", items: [] as FileItem[], searching: false, error: "" });
  const listRef = useRef<HTMLDivElement>(null);
  const position = useCodeComposerMenuPosition(open ? codeAddTrigger : undefined, listRef, "add", placement);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const searchSequenceRef = useRef(0);
  const storeCommands = useAppStore((s) => s.slashCommands);
  const guardianOwner = useAppStore(s => s.conversationId ?? "");
  const appMode = useAppStore(s => s.appMode);
  const agentMode = useAppStore(s => s.agentMode);
  const effortLevel = useAppStore(s => s.effortLevel);
  const availableSkills = useAppStore((s) => s.availableSkills);
  const selectedSkills = useAppStore((s) => s.selectedSkills);
  const selectedMentions = useAppStore((s) => open && kind === "mention" ? s.selectedMentions : NO_MENTIONS);
  const subagents = useAppStore((s) => open && kind === "mention" && !source ? s.subagents : NO_SUBAGENTS);
  const mcpServers = useAppStore((s) => open && kind === "mention" && !source ? s.mcpServers : NO_MCP_SERVERS);
  const browserOwner = useAppStore((s) => open && kind === "mention" && !source ? browserOwnerId(s) : "");
  const workingDirectory = useAppStore((s) => workspaceRoot ?? s.workingDirectory);
  const conversations = useAppStore(s => open && kind === "mention" && (!source || source === "threads") ? s.conversations : NO_CONVERSATIONS);
  useEffect(() => {
    if (!open || source) setMentionTab("all");
  }, [open, source]);
  const pluginSourceOpen = open && kind === "mention" && (!source || source === "plugins");
  const { plugins: pluginResults, loading: pluginLoading, error: pluginLoadError, refresh: refreshPlugins } = useComposerPlugins(pluginSourceOpen, workingDirectory);
  const fileTreeVersion = useAppStore((s) => s.fileTreeVersion);
  const slashFilter = filter ?? "";
  const menuGap = placement === "above" ? 10 : 6;
  const skillKey = (path: string | undefined, name: string): string => path
    ? `path:${workspaceFilePathComparisonKey(path, workingDirectory)}`
    : `name:${name}`;
  const selectedSkillKeys = new Set(selectedSkills.map((skill) => skillKey(skill.path, skill.name)));

  // Native commands are registered by their current surface and host. Keep the
  // authoritative catalog (including custom prompts) and merge skills by id.
  const slashBaseItems: MenuItem[] = buildRuntimeSlashMenuItems(storeCommands).map((item) => {
    const command = storeCommands.find(command => (command.label?.startsWith("/") ? command.label : `/${command.command}`) === item.name);
    const native = command?.source === "builtin" ? CODEX_CORE_SLASH_ITEMS.find(entry => entry.name === item.name) : undefined;
    let description = native ? (isEn ? native.descEn : native.descZh) : item.description;
    if (native?.name === "/plan") {
      description = agentMode === "plan"
        ? formatMessage({ id: "composer.planSlashCommand.disableDescription" })
        : formatMessage({ id: "composer.planSlashCommand.enableDescription" });
    } else if (native?.name === "/reasoning") {
      const labelKey = REASONING_EFFORT_LABEL_KEYS[String(effortLevel || "").toLowerCase()];
      if (labelKey) description = formatMessage({ id: labelKey });
    }
    return {
      ...item,
      displayName: native ? (isEn ? native.labelEn : native.labelZh) : undefined,
      description,
      type: "command" as const,
      path: item.name,
      hasSubmenu: native?.hasSubmenu,
      section: command?.source && command.source !== "builtin" ? tr("命令") : undefined,
    };
  });
  const slashSkillItems: MenuItem[] = availableSkills
    .filter((skill) => skill.user_invocable !== false)
    .map((skill) => ({
      name: `/${skill.name}`,
      description: skill.short_description || skill.description || tr("技能"),
      type: "skill" as const,
      path: skill.path ? `skill-path:${encodeURIComponent(skill.path)}` : `skill-name:${encodeURIComponent(skill.name)}`,
      section: tr("技能"),
      displayName: skill.display_name,
      icon: skill.icon,
      sourceLevel: skill.source_level,
      active: Boolean(skill.active || selectedSkillKeys.has(skillKey(skill.path, skill.name))),
      allowImplicitInvocation: skill.allow_implicit_invocation,
      mcpDependencies: skill.mcp_dependencies,
      defaultPrompt: skill.default_prompt,
      skillPath: skill.path,
    }));
  const skillsPickerActive = kind === "slash" && isRuntimeSlashSkillPicker(slashFilter, storeCommands);
  const explicitSkillPickerActive = kind === "skill";

  // Argument stage: "/effort" or "/effort lo" with a local command that
  // declares args shows its argument completions instead of command matches.
  const slashArgItems = kind === "slash" && !skillsPickerActive
    ? buildRuntimeSlashArgMenuItems(slashFilter, storeCommands)?.map((item) => ({
        ...item,
        type: "argument" as const,
        section: tr("选项"),
        path: item.name,
      }))
    : null;

  const slashCommandItems = slashArgItems
    ? slashArgItems
    : skillsPickerActive
    ? fuzzyFilter(
        slashSkillItems,
        slashFilter.replace(/^\/skills?\s*/i, "").replace(/^\//, ""),
        (c) => [c.name, c.displayName, c.description, c.defaultPrompt, ...(c.mcpDependencies ?? [])].filter(Boolean).join(" "),
      )
    : slashFilter && slashFilter !== "/"
      ? filterSlashItems([...slashBaseItems, ...slashSkillItems], slashFilter.replace(/^\//, ""))
      : [...slashBaseItems, ...slashSkillItems];
  const slashItems = prioritizeExactSlashCommand(slashCommandItems, slashFilter);

  // Mention mode: extract query from @<query>
  const mentionQuery = kind === "mention" ? (variant === "add" ? filter ?? "" : (filter ?? "").replace(/^@/, "")).trim() : "";
  const mentionSearchQuery = stripLineAnchor(mentionQuery);
  const desktopMode = isDesktop();
  const cacheScope = JSON.stringify([desktopMode, locale, workingDirectory, fileTreeVersion, ownerKey ?? guardianOwner]);
  const fileResultKey = `${cacheScope}:${source ?? "root"}:${mentionSearchQuery}`;
  const fileResults = fileState.key === fileResultKey ? fileState.items : [];
  const searching = fileState.key === fileResultKey && fileState.searching;
  const fileSearchError = fileState.key === fileResultKey ? fileState.error : "";
  const updateFileState = (patch: Partial<Pick<typeof fileState, "items" | "searching" | "error">>) => setFileState(previous => ({
    ...(previous.key === fileResultKey ? previous : { key: fileResultKey, items: [], searching: false, error: "" }), ...patch,
  }));
  const setFileResults = (items: FileItem[]) => updateFileState({ items });
  const setSearching = (searching: boolean) => updateFileState({ searching });
  const setFileSearchError = (error: string) => updateFileState({ error });
  const explicitSkillItems: MenuItem[] = kind === "skill"
    ? fuzzyFilter(
        availableSkills.filter((skill) => skill.user_invocable !== false).map((skill) => ({
          name: `$${skill.name}`,
          description: skill.short_description || skill.description || tr("技能"),
          type: "skill" as const,
          path: skill.path ? `skill-path:${encodeURIComponent(skill.path)}` : `skill-name:${encodeURIComponent(skill.name)}`,
          section: tr("技能"),
          displayName: skill.display_name,
          icon: skill.icon,
          sourceLevel: skill.source_level,
          active: Boolean(skill.active || selectedSkillKeys.has(skillKey(skill.path, skill.name))),
          allowImplicitInvocation: skill.allow_implicit_invocation,
          mcpDependencies: skill.mcp_dependencies,
          defaultPrompt: skill.default_prompt,
          skillPath: skill.path,
        })),
        (filter ?? "").replace(/^\$/, ""),
        (skill) => [skill.name, skill.displayName, skill.description, skill.defaultPrompt, ...(skill.mcpDependencies ?? [])].filter(Boolean).join(" "),
      ).slice(0, 18)
    : [];

  const isRootAddMenu = variant === "add" && !mentionSearchQuery && !source;
  const mentionPluginItems: MenuItem[] = pluginSourceOpen
    ? pluginResults
          .filter((plugin) => plugin.enabled)
          .map((plugin) => {
            const reference = composerPluginReference(plugin, { computerUse: tr("电脑"), isEn });
            const localizedDesc = localizeComposerPluginDescription(plugin.shortDescription || plugin.description, isEn);
            const resolvedDesc = localizedDesc && localizedDesc.trim() !== reference.name.trim()
              ? localizedDesc
              : (!localizedDesc ? [
                  plugin.skill_count ? tr("{count} 个技能", { count: plugin.skill_count }) : "",
                  plugin.mcp_server_count ? tr("{count} 个 MCP 服务", { count: plugin.mcp_server_count }) : "",
                ].filter(Boolean).join(" · ") || "" : "");
            return {
            name: variant === "add" ? reference.name : `@${reference.name}`,
            displayName: reference.name,
            description: resolvedDesc,
            type: "plugin" as const,
            path: `plugin:${encodeURIComponent(plugin.id)}`,
            marketplace: plugin.marketplace,
            section: tr("插件"),
            keywords: [plugin.name, plugin.displayName || "", plugin.shortDescription || "", reference.name].filter(Boolean),
            reference,
            menuKey: plugin.id,
          }; })
    : [];
  const mentionConversationItems: MenuItem[] = kind === "mention" && !isRootAddMenu ? conversations
    .filter(conversation => conversation.id !== guardianOwner && !conversation.archived)
    .map(conversation => ({ name: conversation.title, description: conversation.workspaceRoot ? workspaceDisplayName(conversation.workspaceRoot) : "", type: "conversation" as const,
      section: tr("聊天"), path: `conversation:${conversation.id}`, reference: { kind: "url" as const, name: conversation.title,
        path: `minicode://conversation?conversation_id=${encodeURIComponent(conversation.id)}` } })) : [];
  const normalizedWorkbenchQuery = mentionSearchQuery.trim().toLowerCase();
  const allWorkbenchItems: MenuItem[] = [
    {
      name: variant === "add" ? "problems" : "@problems",
      displayName: "problems",
      description: tr("当前工作区诊断错误与警告"),
      type: "workbench",
      section: tr("工作台"),
      path: "workbench://problems",
      keywords: ["problems", "diagnostics", "errors", "warnings", "代码问题", "诊断"],
      reference: workbenchContextReference("problems", "problems"),
    },
    {
      name: variant === "add" ? "git" : "@git",
      displayName: "git",
      description: tr("当前 Git 分支与变更摘要"),
      type: "workbench",
      section: tr("工作台"),
      path: "workbench://git",
      keywords: ["git", "diff", "status", "branch", "变更", "分支"],
      reference: workbenchContextReference("git", "git"),
    },
    {
      name: variant === "add" ? "terminal" : "@terminal",
      displayName: "terminal",
      description: tr("当前活跃终端最近输出"),
      type: "workbench",
      section: tr("工作台"),
      path: "workbench://terminal",
      keywords: ["terminal", "shell", "output", "console", "终端", "输出"],
      reference: workbenchContextReference("terminal", "terminal"),
    },
    {
      name: variant === "add" ? "codebase" : "@codebase",
      displayName: "codebase",
      description: tr("按问题语义检索相关代码片段"),
      type: "workbench",
      section: tr("工作台"),
      path: "workbench://codebase",
      keywords: ["codebase", "semantic", "search", "index", "代码库", "语义检索"],
      reference: workbenchContextReference("codebase", "codebase"),
    },
  ];
  const explicitMentionPrefix = (filter ?? "").startsWith("@");
  const mentionWorkbenchItems: MenuItem[] = kind === "mention" && !source && !isRootAddMenu
    ? (normalizedWorkbenchQuery
        ? allWorkbenchItems.filter((item) =>
            [item.displayName ?? item.name, ...(item.keywords ?? [])]
              .some((term) => term.toLowerCase().includes(normalizedWorkbenchQuery)))
        : explicitMentionPrefix
          ? allWorkbenchItems
          : [])
    : [];

  const mentionLiveAgentItems: MenuItem[] = kind === "mention" && !source && variant !== "add"
    ? subagents
        .filter((agent) => !["done", "cancelled", "error"].includes(agent.status))
        .map((agent) => ({
          name: `@agent:${agent.role || agent.id}`,
          displayName: agent.role || agent.id,
          description: [agent.model, agent.summary || (agent.status === "running" ? (isEn ? "Running" : "运行中") : agent.status)].filter(Boolean).join(" · "),
          type: "agent" as const,
          section: isEn ? "Active agents" : "活跃子代理",
          path: `subagent:${encodeURIComponent(agent.id)}`,
          keywords: ["agent", "subagent", agent.role, agent.id, agent.model || ""].filter(Boolean),
          reference: {
            kind: "url" as const,
            name: `@agent:${agent.role || agent.id}`,
            path: `minicode://subagent/${encodeURIComponent(agent.id)}`,
          },
        }))
    : [];

  const mentionCustomAgentItems: MenuItem[] = kind === "mention" && !source && variant !== "add"
    ? storeCommands
        .filter((cmd) => cmd.kind === "agent" || cmd.source === "agent")
        .map((cmd) => ({
          name: `@${cmd.name}`,
          displayName: cmd.name,
          description: cmd.description || (isEn ? "Custom agent" : "自定义代理"),
          type: "agent" as const,
          section: isEn ? "Custom agents" : "自定义代理",
          path: `custom-agent:${encodeURIComponent(cmd.name)}`,
          keywords: ["agent", "custom", cmd.name, cmd.description || ""].filter(Boolean),
          reference: {
            kind: "url" as const,
            name: `@${cmd.name}`,
            path: `minicode://agent/${encodeURIComponent(cmd.name)}`,
          },
        }))
    : [];

  const attachedBrowserTabCount = selectedMentions.filter((m) => m.kind === "url" && m.path.startsWith("browser-tab://")).length;
  const browserTabLimitReached = attachedBrowserTabCount >= MAX_BROWSER_TAB_CONTEXTS;
  const mentionBrowserTabItems: MenuItem[] = (() => {
    if (kind !== "mention" || source || variant === "add" || !browserOwner) return [];
    const snapshot = readBrowserWorkbench(browserOwner);
    const tabs = (snapshot?.tabs ?? []).filter((tab) => Boolean(tab.url && tab.url !== "about:blank"));
    return tabs.map((tab) => ({
      name: tab.title || tab.url,
      displayName: tab.title || tab.url,
      description: browserTabLimitReached
        ? (isEn ? `Limit reached (${attachedBrowserTabCount}/${MAX_BROWSER_TAB_CONTEXTS})` : `已达上下文上限 (${attachedBrowserTabCount}/${MAX_BROWSER_TAB_CONTEXTS})`)
        : tab.url,
      type: "browser" as const,
      section: isEn ? `Browser tabs (${attachedBrowserTabCount}/${MAX_BROWSER_TAB_CONTEXTS})` : `已打开浏览器标签页 (${attachedBrowserTabCount}/${MAX_BROWSER_TAB_CONTEXTS})`,
      path: `browser-tab:${encodeURIComponent(tab.id)}`,
      keywords: ["browser", "tab", tab.title, tab.url],
      disabled: browserTabLimitReached,
      reference: {
        kind: "url" as const,
        name: tab.title || tab.url,
        path: `browser-tab://${encodeURIComponent(tab.id)}?url=${encodeURIComponent(tab.url)}`,
      },
    }));
  })();

  const mentionMcpServerItems: MenuItem[] = kind === "mention" && !source && variant !== "add"
    ? mcpServers
        .filter((srv) => srv.status === "connected" || srv.status === "starting" || srv.status === "reconnecting")
        .map((srv) => ({
          name: `@mcp:${srv.name}`,
          displayName: srv.title || srv.name,
          description: typeof srv.tools === "number"
            ? (isEn ? `${srv.tools} MCP tools` : `${srv.tools} 个 MCP 工具`)
            : (isEn ? "MCP server" : "MCP 服务器"),
          type: "mcp" as const,
          section: isEn ? "MCP servers" : "MCP 服务器",
          path: `mcp:${encodeURIComponent(srv.name)}`,
          keywords: ["mcp", "server", srv.name, srv.title || ""].filter(Boolean),
          reference: {
            kind: "url" as const,
            name: `MCP: ${srv.title || srv.name}`,
            path: `mcp://${encodeURIComponent(srv.name)}`,
          },
        }))
    : [];

  const selectionScope = `${open}:${kind}:${filter ?? ""}:${workingDirectory}:${ownerKey ?? guardianOwner}:${source ?? "root"}:${mentionTab}`;
  useEffect(() => {
    setActiveSelection({ scope: selectionScope, index: 0, key: null });
  }, [selectionScope]);

  // File search effect for @ mentions (root `+` menu stays clean until user types a filter or opens a source)
  useEffect(() => {
    if (!open || kind !== "mention" || isRootAddMenu || (source && source !== "files") || !workingDirectory.trim()) {
      searchSequenceRef.current += 1;
      setSearching(false);
      setFileSearchError("");
      return;
    }

    const searchId = ++searchSequenceRef.current;
    const invalidate = () => { searchSequenceRef.current += 1; };
    const root = workingDirectory || "";
    setFileSearchError("");
    setFileResults([]);

    if (!mentionSearchQuery) {
      const cacheKey = `${cacheScope}:tree`;
      const cached = mentionTreeCache.get(cacheKey);
      if (cached) {
        setFileResults(cached);
        setSearching(false);
        return invalidate;
      }
      setSearching(true);
      if (desktopMode && workingDirectory) {
        Promise.resolve(fsListTree(workingDirectory))
          .then((entries) => {
            if (searchId !== searchSequenceRef.current) return; // Stale result
            const results = (entries ?? [])
              .filter((entry) => !isHiddenTreeEntry(entry.name || "", entry.path || "", root))
              .slice(0, 8)
              .map((entry) => {
                const type = entry.isDirectory ? "folder" as const : "file" as const;
                return {
                  name: entry.name || entry.path,
                  description: formatWorkspaceParentDirectory(entry.path, root),
                  type,
                  section: tr("文件"),
                  path: `${type}:${entry.path}`,
                };
              });
            rememberMentionResults(mentionTreeCache, cacheKey, results);
            setFileResults(results);
          })
          .catch((error: unknown) => {
            if (searchId !== searchSequenceRef.current) return;
            setFileResults([]);
            setFileSearchError(error instanceof Error ? error.message : tr("无法读取工作区文件，请重试。"));
          })
          .finally(() => {
            if (searchId !== searchSequenceRef.current) return;
            setSearching(false);
          });
        return invalidate;
      }
      listWorkspaceTree(workingDirectory, ".")
        .then((tree) => {
          if (searchId !== searchSequenceRef.current) return; // Stale result
          const children = tree?.children ?? [];
          const results = children
            .filter((node) => !isHiddenTreeEntry(node.name || "", node.path || "", root))
            .slice(0, 8)
            .map((node) => ({
              name: node.name || node.path,
              description: formatWorkspaceParentDirectory(node.path, root),
              type: node.is_dir ? "folder" as const : "file" as const,
              section: tr("文件"),
              path: `${node.is_dir ? "folder" : "file"}:${node.path}`,
            }));
          rememberMentionResults(mentionTreeCache, cacheKey, results);
          setFileResults(results);
        })
        .catch((error: unknown) => {
          if (searchId !== searchSequenceRef.current) return;
          setFileResults([]);
          setFileSearchError(error instanceof Error ? error.message : tr("无法读取工作区文件，请重试。"));
        })
        .finally(() => {
          if (searchId !== searchSequenceRef.current) return;
          setSearching(false);
        });
      return invalidate;
    }

    // JRie.D keeps a bare ./ intact, but searches ./name as a relative path.
    const fileQuery = mentionSearchQuery.replace(/^\.\/(?=.)/, "");
    const cacheKey = `${cacheScope}:search:${fileQuery}`;
    const cached = mentionSearchCache.get(cacheKey);
    if (cached) {
      setFileResults(cached);
      setSearching(false);
      return invalidate;
    }

    setFileResults([]);
    setSearching(true);
    const timer = window.setTimeout(() => {
      if (searchId !== searchSequenceRef.current) return;

      const request = desktopMode
        ? fsSearchFiles(root, fileQuery, 10, "all")
        : searchWorkspaceFiles(root, fileQuery, 10, "all");
      request.then(files => {
        if (searchId !== searchSequenceRef.current) return;
        const results = rankMentionFiles(files, fileQuery, root, tr("文件"));
        rememberMentionResults(mentionSearchCache, cacheKey, results);
        setFileResults(results);
      }).catch((error: unknown) => {
        if (searchId !== searchSequenceRef.current) return;
        setFileResults([]);
        setFileSearchError(error instanceof Error ? error.message : tr("文件搜索失败，请重试。"));
      }).finally(() => {
        if (searchId !== searchSequenceRef.current) return;
        setSearching(false);
      });
    }, MENTION_SEARCH_DEBOUNCE_MS);

    return () => { window.clearTimeout(timer); invalidate(); };
  }, [open, kind, isRootAddMenu, mentionSearchQuery, workingDirectory, desktopMode, cacheScope, source]);

  const candidate = (item: MenuItem): ComposerSuggestionCandidate<MenuItem> => ({
    key: item.path ?? item.name, label: item.displayName ?? item.name.replace(/^@/, ""), detail: item.description,
    searchTerms: item.keywords, value: item,
  });
  const rankingContext = appMode === "cowork" && !source ? "work" : "code";
  // ziuA supplies the display path even when the query matches only a parent.
  // Keep ./ out of the shared IPC cache and restore it for the final scoring pass.
  const filePrefix = mentionSearchQuery.startsWith("./") && mentionSearchQuery.length > 2 ? "./" : "";
  const fileCandidates = fileResults.map(item => ({ ...candidate(item),
    searchTerms: [filePrefix + relativeWorkspaceSubpath(item.path.replace(/^(file|folder):/, ""), workingDirectory)],
  }));
  const allMentionSections: ComposerSuggestionSection<MenuItem>[] = [
    { id: "plugins", title: tr("插件"), showTitle: true, items: mentionPluginItems.map(candidate) },
    { id: "files", title: tr("文件"), showTitle: true, queryMatchMode: rankingContext === "work" ? "source-ranked" : undefined, items: fileCandidates },
    { id: "threads", title: tr("聊天"), showTitle: true, items: mentionConversationItems.map(candidate) },
    ...(mentionLiveAgentItems.length ? [{ id: "live-agents", title: isEn ? "Active agents" : "活跃子代理", showTitle: true, items: mentionLiveAgentItems.map(candidate) }] : []),
    ...(mentionCustomAgentItems.length ? [{ id: "custom-agents", title: isEn ? "Custom agents" : "自定义代理", showTitle: true, items: mentionCustomAgentItems.map(candidate) }] : []),
    ...(mentionBrowserTabItems.length ? [{ id: "browser-tabs", title: isEn ? `Browser tabs (${attachedBrowserTabCount}/${MAX_BROWSER_TAB_CONTEXTS})` : `已打开浏览器标签页 (${attachedBrowserTabCount}/${MAX_BROWSER_TAB_CONTEXTS})`, showTitle: true, items: mentionBrowserTabItems.map(candidate) }] : []),
    ...(mentionMcpServerItems.length ? [{ id: "mcp-servers", title: isEn ? "MCP servers" : "MCP 服务器", showTitle: true, items: mentionMcpServerItems.map(candidate) }] : []),
    ...(mentionWorkbenchItems.length ? [{ id: "workbench", title: tr("工作台"), showTitle: true, items: mentionWorkbenchItems.map(candidate) }] : []),
  ];
  const mentionSections = variant !== "add" && !source && mentionTab !== "all"
    ? allMentionSections.filter((section) => section.id === mentionTab)
    : allMentionSections;
  const leadingCandidates: ComposerSuggestionCandidate<MenuItem>[] = leadingItems.map(item => ({
    key: item.key, label: item.label, detail: item.detail, searchTerms: item.searchTerms, searchKeywords: item.searchKeywords, group: tr("添加"),
    value: { name: item.label, description: item.detail ?? "", leading: item, menuKey: item.id, path: item.key },
  }));
  const rankedMentionSections = rankComposerSuggestions(mentionSections, mentionSearchQuery, leadingCandidates, rankingContext,
    document.documentElement.lang || navigator.language, Boolean(source));
  const mentionItems = rankedMentionSections.flatMap(section => section.items.map(item => ({ ...item.value,
    section: section.showTitle === false ? undefined : section.title })));
  const items: MenuItem[] =
    kind === "slash"
      ? slashItems
      : kind === "skill"
        ? explicitSkillItems
      : mentionItems.slice(0, 18);
  const enabledIndices = items.flatMap((item, index) => (item.leading?.disabled || item.disabled) ? [] : [index]);
  const retainedIndex = activeSelection.key === null ? activeSelection.index
    : items.findIndex(item => (item.path ?? item.name) === activeSelection.key);
  // OOvA preserves a navigated item by key as asynchronous source sections change.
  const activeIndex = activeSelection.scope === selectionScope && enabledIndices.includes(retainedIndex)
    ? retainedIndex : enabledIndices[0] ?? -1;
  const searchingMentionItems = kind === "mention" && (searching || (pluginSourceOpen && pluginLoading));
  const noSelectableResults = enabledIndices.length === 0 && !searchingMentionItems;
  useEffect(() => {
    onEmptyChange?.(noSelectableResults);
  }, [noSelectableResults, onEmptyChange]);
  useEffect(() => () => { onEmptyChange?.(false); }, [onEmptyChange]);
  const setActiveIndex = (index: number) => setActiveSelection({ scope: selectionScope, index, key: items[index]?.path ?? items[index]?.name ?? null });
  const selectItem = (item: MenuItem) => {
    if (item.disabled) return;
    if (item.leading) { if (!item.leading.disabled) onLeadingItemSelect?.(item.leading); return; }
    if (item.reference) onSelect(item.path ?? item.name, item.reference);
    else if (variant === "add" && (item.type === "file" || item.type === "folder")) {
      const path = appendComposerTokenAnchor((item.path ?? item.name).replace(/^(file|folder):/, ""), mentionQuery);
      onSelect(item.path ?? item.name, { kind: item.type, path, name: path.split(/[/\\]/).filter(Boolean).pop() || path, workspaceRoot: workingDirectory });
    }
    else onSelect(item.path ?? item.name);
  };

  useEffect(() => {
    if (!open) return;
    itemRefs.current = itemRefs.current.slice(0, items.length);
    const activeItem = itemRefs.current[activeIndex];
    activeItem?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, items.length]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!open || composing || e.isComposing || e.keyCode === 229 || e.key === "Process") return;
      const owner = (codeAddTrigger?.current ?? listRef.current)?.closest(".composer-container, .user-cell-editor-shell, [data-completion-menu-owner]");
      const target = e.target instanceof Node ? e.target : null;
      if (owner) {
        if (!target || (!owner.contains(target) && !listRef.current?.contains(target))) return;
      } else if (
        target instanceof Element
        && target !== document.body
        && target !== document.documentElement
        && !listRef.current?.contains(target)
        && !(
          !target.closest(".user-cell-editor-shell")
          && Boolean(target.closest("[data-composer-input], .composer-textarea, .composer-rich-text"))
        )
        && !(
          listRef.current?.parentElement
          && listRef.current.parentElement !== document.body
          && listRef.current.parentElement !== document.documentElement
          && listRef.current.parentElement.contains(target)
        )
      ) {
        return;
      }
      if (e.key !== "Escape" && target instanceof Element && listRef.current?.contains(target)
        && target.closest("button, input, select, textarea")
        && !target.closest('[role="option"], [role="menuitem"]')) return;
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      // E9M9 → R2HH → OOvA leaves selectOnTab at its false default.
      if (variant === "add" && e.key === "Tab") return;
      // An empty root picker has category navigation. A typed query is handled by
      // Cew3 → uRwE as complete-query, falling back to insertion on ordinary items.
      if (e.key === "Tab" && kind === "mention" && !source && !mentionQuery) {
        e.preventDefault();
        e.stopPropagation();
        setMentionTab((current) => current === "all" ? "files" : current === "files" ? "threads" : "all");
        return;
      }
      if (enabledIndices.length === 0) {
        // With zero selectable results the menu must not consume Enter/Tab:
        // the editor submits or inserts as if no suggestion were open. Escape
        // still dismisses the empty menu.
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onSelect("");
        }
        return;
      }
      if (["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
        e.stopPropagation();
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const curPos = enabledIndices.indexOf(activeIndex);
        setActiveIndex(enabledIndices[curPos < 0 ? 0 : (curPos + 1) % enabledIndices.length]);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const curPos = enabledIndices.indexOf(activeIndex);
        setActiveIndex(enabledIndices[curPos < 0 ? enabledIndices.length - 1 : (curPos - 1 + enabledIndices.length) % enabledIndices.length]);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const selected = items[activeIndex];
        if (selected && !selected.disabled && !selected.leading?.disabled) {
          if (e.key === "Tab" && kind === "mention" && selected.type === "folder" && selected.path && onCompleteQuery) {
            const path = relativeWorkspaceSubpath(selected.path.replace(/^folder:/, ""), workingDirectory);
            if (path) onCompleteQuery(path + "/", filter ?? "");
            return;
          }
          selectItem(selected);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        onSelect("");
      }
    },
    [open, items, enabledIndices, activeIndex, onSelect, onCompleteQuery, filter, mentionQuery, workingDirectory, composing, selectionScope, onLeadingItemSelect, variant, kind, source, codeAddTrigger],
  );

  const handleKeyDownRef = useRef(handleKeyDown);
  handleKeyDownRef.current = handleKeyDown;

  useLayoutEffect(() => {
    const keyboardTarget = variant === "add" ? window : document;
    const listener: EventListener = (event) => handleKeyDownRef.current(event as KeyboardEvent);
    keyboardTarget.addEventListener("keydown", listener, true);
    return () => keyboardTarget.removeEventListener("keydown", listener, true);
  }, [variant]);

  if (!open) return null;

  return (
    <div
      style={codeAddTrigger ? {
        position: "fixed", ...position?.style, width: "max-content", maxWidth: position?.style.width,
        visibility: position ? undefined : "hidden", zIndex: "var(--z-dropdown)",
      } : {
        position: "absolute",
        bottom: placement === "above" ? `calc(100% + ${menuGap}px)` : undefined,
        top: placement === "below" ? `calc(100% + ${menuGap}px)` : undefined,
        left: 0,
        right: variant === "add" ? "auto" : 0,
        width: variant === "add" ? "max-content" : undefined,
        minWidth: variant === "add" ? "220px" : undefined,
        zIndex: "var(--z-dropdown)",
        maxWidth: variant === "add" ? "min(280px, calc(100vw - 32px))" : "calc(100vw - 32px)",
      }}
    >
      <div
        ref={listRef}
        role={variant === "add" ? "menu" : "listbox"}
        aria-label={variant === "add" ? tr("添加内容") : undefined}
        className={`composer-menu-list mc-dropdown-menu${variant === "add" ? " composer-add-menu" : ""}`}
        data-placement={codeAddTrigger ? position?.placement : placement}
        data-kind={kind}
        data-query={mentionQuery}
        data-source={source ?? "root"}
        data-ranking-context={rankingContext}
        data-skills-picker={skillsPickerActive || explicitSkillPickerActive ? "true" : "false"}
        style={codeAddTrigger ? { ...addMenuListStyle, minWidth: Math.min(220, position?.style.width ?? 220), maxWidth: "inherit", maxHeight: "inherit" }
          : variant === "add" ? addMenuListStyle : menuListStyle}
        onMouseDown={event => { if (event.target instanceof Element && event.target.closest('[role="menuitem"], [role="option"], [role="tab"]')) event.preventDefault(); }}
      >
        {kind === "mention" && variant !== "add" && !source && (
          <div
            role="tablist"
            aria-label={isEn ? "Mention category" : "提及分类"}
            data-testid="composer-mention-category-tabs"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              padding: "4px 6px 6px",
              marginBottom: 4,
              borderBottom: "1px solid var(--border-subtle)",
              fontSize: 11,
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {([
                { id: "all" as const, label: isEn ? "All" : "全部" },
                { id: "files" as const, label: isEn ? "Files" : "文件" },
                { id: "threads" as const, label: isEn ? "Chats" : "聊天" },
              ]).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={mentionTab === tab.id}
                  onClick={() => setMentionTab(tab.id)}
                  style={{
                    border: "1px solid transparent",
                    borderRadius: "var(--radius-sm, 5px)",
                    padding: "2px 7px",
                    fontSize: 11,
                    cursor: "pointer",
                    background: mentionTab === tab.id ? "var(--surface-active)" : "transparent",
                    color: mentionTab === tab.id ? "var(--text-primary)" : "var(--text-muted)",
                    fontWeight: mentionTab === tab.id ? 600 : 400,
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <span style={{ color: "var(--text-muted)", fontSize: 10 }}>
              {isEn ? "Press Tab to search" : "按 Tab 键搜索"}
            </span>
          </div>
        )}
        {fileSearchError && <div role="alert" style={emptyMenuStyle}>{fileSearchError}</div>}
        {pluginSourceOpen && pluginLoadError && (
          <div role="alert" style={{ ...emptyMenuStyle, display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ flex: 1, overflowWrap: "anywhere" }}>{tr("插件加载失败：")}{pluginLoadError}</span>
            <button type="button" onClick={refreshPlugins} title={tr("重试加载插件")} aria-label={tr("重试加载插件")} className="mc-icon-btn">
              <RefreshCw size={14} />
            </button>
          </div>
        )}
        {items.length === 0 ? (
          fileSearchError || (pluginSourceOpen && pluginLoadError) ? null : <div role="status" style={emptyMenuStyle}>
            {searching || (pluginSourceOpen && pluginLoading)
              ? tr("正在搜索…")
              : kind === "mention"
                  ? tr("未找到文件或插件")
                  : (skillsPickerActive || explicitSkillPickerActive)
                    ? formatMessage({ id: "composer.skillMentionList.noResults" })
                    : formatMessage({ id: "composer.slashCommands.noResults" })}
          </div>
        ) : (
          items.map((it, i) => {
            const showSection = i === 0 || items[i - 1]?.section !== it.section;
            const displayName = displayMenuName(it, skillsPickerActive || explicitSkillPickerActive);
            const sourceLabel = it.type === "skill" ? formatSourceLevel(it.sourceLevel, tr) : variant === "add" ? "" : it.marketplace ?? "";
            const skillPolicyLabel = it.type === "skill" ? formatSkillPolicy(it, tr) : "";
            const command = it.type === "command"
              ? storeCommands.find(command => (command.label?.startsWith("/") ? command.label : `/${command.command}`) === it.name)
              : undefined;
            const mentionFile = kind === "mention" && variant !== "add" && (it.type === "file" || it.type === "folder");
            const icon = mentionFile
              ? <ComposerMentionIcon name={it.name} folder={it.type === "folder"} />
              : renderMenuIcon(it, workingDirectory, command);
            const Row = variant === "add" ? "button" : "div";
            return (
              <div key={it.path ?? it.name}>
                {showSection && it.section && (
                  <div className="composer-menu-section-label" style={sectionLabelStyle}>
                    {it.section}
                  </div>
                )}
                <Row
                  ref={(el: HTMLButtonElement | HTMLDivElement | null) => { itemRefs.current[i] = el; }}
                  type={variant === "add" ? "button" : undefined}
                  role={variant === "add" ? "menuitem" : "option"}
                  disabled={variant === "add" ? Boolean(it.leading?.disabled || it.disabled) : undefined}
                  aria-disabled={(it.leading?.disabled || it.disabled) ? true : undefined}
                  aria-selected={variant === "add" ? undefined : i === activeIndex}
                  aria-current={variant === "add" && i === activeIndex ? true : undefined}
                  onMouseEnter={() => { if (!it.leading?.disabled && !it.disabled) setActiveIndex(i); }}
                  onMouseMove={() => { if (!it.leading?.disabled && !it.disabled) setActiveIndex(i); }}
                  onClick={() => selectItem(it)}
                  className="composer-menu-item"
                  data-active={i === activeIndex ? "true" : "false"}
                  data-add-menu-item={variant === "add" ? it.menuKey ?? it.path ?? it.name : undefined}
                  data-highlighted={variant === "add" && i === activeIndex || undefined}
                  data-item-type={it.leading?.type ?? it.type}
                  data-selected={it.active ? "true" : "false"}
                  data-command={command?.command}
                  style={menuItemStyle}
                >
                  {icon && <span className="composer-menu-icon" style={mentionFile ? mentionMenuIconStyle : menuIconStyle} aria-hidden="true">{icon}</span>}
                  <span style={menuBodyStyle}>
                    <span className="composer-menu-row-main" style={menuMainRowStyle}>
                      <span style={{
                        ...menuTitleRowStyle,
                        maxWidth: it.description ? (variant === "add" ? "65%" : "60%") : "100%",
                        flex: it.description ? (variant === "add" ? "0 1 auto" : "none") : "1 1 auto",
                      }}>
                        <span className="composer-menu-name" style={menuNameStyle}>{displayName}</span>
                        {it.active && <span style={activeBadgeStyle}>{tr("已启用")}</span>}
                      </span>
                      {it.description && <span className="composer-menu-description" style={menuDescriptionStyle}>{it.description}</span>}
                    </span>
                    {skillPolicyLabel && <span style={menuTriggerStyle}>{skillPolicyLabel}</span>}
                  </span>
                  {sourceLabel && <span style={sourceBadgeStyle}>{sourceLabel}</span>}
                  {it.hasSubmenu && (
                    <ChevronRight
                      size={14}
                      aria-hidden="true"
                      style={{ color: "var(--text-muted)", flexShrink: 0, marginLeft: 4 }}
                    />
                  )}
                </Row>
              </div>
            );
          })
        )}
        {variant === "add" && pluginSourceOpen && pluginLoading && items.length > 0 &&
          <div className="composer-add-status" role="status" style={emptyMenuStyle}>{tr("正在读取插件…")}</div>}
      </div>
    </div>
  );
};

const menuListStyle: React.CSSProperties = {
  width: "100%",
  padding: "6px",
  maxHeight: "min(296px, calc(100vh - 280px))",
  overflowY: "auto",
  overflowX: "hidden",
  overscrollBehavior: "contain",
  scrollPaddingBlock: "6px",
};

const addMenuListStyle: React.CSSProperties = {
  ...menuListStyle,
  width: "max-content",
  minWidth: "220px",
  maxWidth: "min(280px, calc(100vw - 32px))",
};

const emptyMenuStyle: React.CSSProperties = {
  padding: "8px 10px",
  color: "var(--text-muted)",
  fontSize: "var(--text-sm)",
};

const menuItemStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  width: "100%",
  maxWidth: "100%",
  boxSizing: "border-box",
  overflow: "hidden",
  minHeight: 0,
  border: 0,
  cursor: "pointer",
  color: "var(--text-primary)",
  minWidth: 0,
};

const menuIconStyle: React.CSSProperties = {
  width: "var(--mc-icon-md)",
  display: "inline-flex",
  justifyContent: "center",
  color: "var(--text-muted)",
  flexShrink: 0,
};

const mentionMenuIconStyle: React.CSSProperties = { ...menuIconStyle, color: "inherit" };

const menuBodyStyle: React.CSSProperties = {
  display: "block",
  flex: 1,
  minWidth: 0,
};

const menuMainRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--spacing-2)",
  minWidth: 0,
  width: "100%",
};

const menuTitleRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
};

const menuNameStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontFamily: "var(--font-ui)",
  fontWeight: "inherit",
};

const menuDescriptionStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "var(--mention-description, var(--text-muted))",
  fontSize: "inherit",
  lineHeight: "inherit",
  flex: "1 1 0%",
};

const menuTriggerStyle: React.CSSProperties = {
  display: "block",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "var(--text-muted)",
  fontSize: "var(--text-2xs)",
  lineHeight: 1.3,
  fontFamily: "var(--font-ui)",
};

const sectionLabelStyle: React.CSSProperties = {
  color: "var(--text-muted)",
  letterSpacing: 0,
};

const sourceBadgeStyle: React.CSSProperties = {
  justifySelf: "end",
  minWidth: 0,
  maxWidth: 86,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  padding: "2px 5px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 5px)",
  color: "var(--text-muted)",
  background: "var(--surface-page)",
  fontSize: "var(--text-2xs)",
  lineHeight: 1.25,
  fontFamily: "var(--font-ui)",
};

const activeBadgeStyle: React.CSSProperties = {
  flexShrink: 0,
  color: "var(--accent-primary)",
  fontSize: "var(--text-2xs)",
  fontFamily: "var(--font-ui)",
};

function renderMenuIcon(item: MenuItem, workspaceRoot: string, command?: SlashCommand) {
  if (item.leading) return item.leading.icon;
  if (item.type === "folder") return <Folder size={16} />;
  if (item.type === "file") return chatFileIcon(item.name || item.path || "file", { size: 16, className: "composer-context-icon-svg" });
  if (item.type === "agent") return <Bot size={15} />;
  if (item.type === "browser") return <Globe size={15} />;
  if (item.type === "mcp") return <Server size={15} />;
  if (item.type === "skill") return <ComposerReferenceIcon reference={{ kind: "skill", name: item.name, icon: item.icon }} workspaceRoot={workspaceRoot} size={16} />;
  if (item.reference) return <ComposerReferenceIcon reference={item.reference} workspaceRoot={workspaceRoot} size={16} />;
  if (item.type === "argument") return <AtSign size={14} />;
  if (item.type === "command") {
    if (command?.source && command.source !== "builtin") return <FileText size={16} />;
    const cmdName = (command?.command || item.name.replace(/^\//, "")).toLowerCase();
    if (cmdName === "pet") return <SourcePetIcon active={false} size={16} />;
    if (cmdName === "compact") return <CompactCommandIcon />;
    const Icon = commandIcons[cmdName];
    if (Icon) return <Icon size={16} />;
    if (command?.source && command.source !== "builtin") return <FileText size={16} />;
    return <FileText size={16} />;
  }
  if (command?.source && command.source !== "builtin") return <FileText size={16} />;
  if (command?.source !== "builtin") return null;
  if (command.command === "compact") return <CompactCommandIcon />;
  const Icon = commandIcons[command.command];
  return Icon ? <Icon size={16} /> : null;
}

const commandIcons: Record<string, typeof Archive> = {
  review: Bug, mcp: PlugZap, init: FileText, feedback: Smile, new: MessageCirclePlus,
  archive: Archive, unarchive: Archive, status: Gauge, model: Cpu,
  plan: ListChecks, effort: Brain, permissions: ShieldCheck, bypass: ShieldAlert, approve: ShieldCheck,
  skill: Skills, skills: Skills, plugins: Plugin, goal: Target, sketch: Palette, memory: Brain, memories: Brain, tasks: ListChecks,
  usage: BarChart3, context: Layers, cost: DollarSign, clear: Trash2, export: Download, help: Info, resume: History,
  local: Folder, worktree: GitBranch, project: Folder, chat: MessageCircle, ide: Code2, fast: Zap,
};

function CompactCommandIcon() {
  const contextUsage = useAppStore(state => state.contextUsage);
  return <ContextUsageGlyph percent={projectContextUsage(contextUsage)?.percent ?? null} />;
}

function displayMenuName(item: MenuItem, skillsPickerActive: boolean): string {
  if (skillsPickerActive && item.type === "skill") return item.displayName || item.name.replace(/^[/$]/, "");
  if (item.type === "command" && item.displayName) return item.displayName;
  return item.name;
}

function formatSkillPolicy(item: MenuItem, tr: Translate): string {
  const parts: string[] = [];
  if (item.allowImplicitInvocation === false) parts.push(tr("仅显式调用"));
  const mcp = (item.mcpDependencies ?? []).filter(Boolean);
  if (mcp.length > 0) parts.push(`MCP: ${mcp.slice(0, 2).join(", ")}`);
  return parts.join(" · ");
}

function formatSourceLevel(level: string | undefined, tr: Translate): string {
  const normalized = (level || "").replace(/-legacy$/i, "").toLowerCase();
  if (!normalized) return "";
  if (normalized === "global") return tr("个人");
  if (normalized === "builtin") return tr("内置");
  if (normalized === "project") return tr("项目");
  if (normalized === "user" || normalized === "personal") return tr("个人");
  return normalized;
}

function stripLineAnchor(value: string): string {
  return value.replace(/#L?\d+(?:-L?\d+)?$/i, "");
}

function filterSlashItems(items: MenuItem[], rawQuery: string): MenuItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return items;
  const scored = items.flatMap((item, index) => {
    if (item.type !== "command") {
      const skillScore = fuzzyScore(query, [item.name, item.displayName, item.description, item.defaultPrompt, ...(item.keywords ?? [])].filter(Boolean).join(" "));
      return skillScore === null ? [] : [{ item, index, score: skillScore }];
    }
    // Slash commands match on their command name/title; descriptions and
    // aliases only count as literal substrings so a typo like "/foo" never
    // selects "/fork" through scattered character matches.
    const nameTarget = [item.name, item.displayName, ...(item.keywords ?? [])].filter(Boolean).join(" ").toLowerCase();
    const detailTarget = [item.description, ...(item.keywords ?? [])].filter(Boolean).join(" ").toLowerCase();
    const nameScore = fuzzyScore(query, nameTarget);
    const substringHit = nameTarget.includes(query) || detailTarget.includes(query);
    if (nameScore === null && !substringHit) return [];
    return [{ item, index, score: (nameScore ?? 0) + (substringHit ? 4 : 0) }];
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(entry => entry.item);
}

function prioritizeExactSlashCommand(items: MenuItem[], filter: string): MenuItem[] {
  const exactName = filter.trim().toLowerCase();
  if (!/^\/[a-z0-9][a-z0-9._:-]*$/i.test(exactName)) return items;
  const exactIndex = items.findIndex((item) => (
    item.type === "command" && item.name.trim().toLowerCase() === exactName
  ));
  if (exactIndex <= 0) return items;
  return [items[exactIndex], ...items.slice(0, exactIndex), ...items.slice(exactIndex + 1)];
}
