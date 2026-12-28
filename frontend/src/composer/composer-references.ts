import type { FileContextRef, PluginContextRef, SkillContextRef, SkillInfo, WorkbenchContextRef } from "../stores/types";
import type { ComposerPlugin } from "./useComposerPlugins";
import type { ComposerSelection } from "./input-selection";
import { workspaceFilePathComparisonKey } from "../lib/workspace-path";

export type InlineComposerReference = FileContextRef | PluginContextRef | SkillContextRef | WorkbenchContextRef;
export interface ComposerReferenceInsertion { reference: InlineComposerReference; selection: ComposerSelection }

export const composerReferenceKey = (reference: InlineComposerReference) => reference.kind === "workbench"
  ? `workbench:${reference.source}`
  : `${reference.kind}:${reference.kind === "file" || reference.kind === "folder" || reference.kind === "skill"
    ? workspaceFilePathComparisonKey(reference.path ?? reference.name, "") : reference.path}`;

const ZH_PLUGIN_SHORT_DESCRIPTIONS: Record<string, string> = {
  "Create interactive visuals": "创建交互式可视化",
  "Control the in-app browser": "操控内置浏览器",
  "Control Chrome with MiniCode": "操控 Chrome 浏览器",
  "Cross-thread & desktop orchestration MCP": "跨对话与桌面编排工具",
  "Background local memory consolidation": "后台本地记忆整理",
  "Ask MiniCode about what you were doing recently": "查询近期桌面活动记录",
  "Work with open apps": "操控当前打开的应用",
  "Research and create DOCX files": "深度研究并生成 DOCX 文档",
  "Compile LaTeX with TeX tools": "使用 TeX 工具编译 LaTeX",
  "Read, search, and send with Messages on this Mac": "读取、搜索和发送信息",
  "/plan is now @Plan": "交互式方案构思与规划",
  "Record what I'm doing on my Mac and turn it into a Skill": "录制桌面操作并转化为技能",
  "System-managed Computer Use runtime": "系统托管电脑操控运行时",
};

const ZH_PLUGIN_DISPLAY_NAMES: Record<string, string> = {
  visualize: "创建交互式可视化",
  "computer-use": "电脑",
  "browser-use": "内置浏览器",
  "chrome-control": "Chrome 浏览器",
  "codex-app-tools": "桌面编排工具",
  "memory-consolidation": "记忆整理",
  "recent-activity": "近期活动",
  "open-apps": "已打开应用",
  "docx-research": "DOCX 研究与生成",
  "latex-tools": "LaTeX 工具",
  messages: "信息",
  plan: "计划",
  "skill-recorder": "技能录制",
};

export function localizeComposerPluginName(plugin: Pick<ComposerPlugin, "id" | "name" | "displayName" | "marketplace">, isEn: boolean): string {
  const fallback = plugin.displayName || plugin.name;
  if (isEn || plugin.marketplace !== "minicode-bundled"
    || !plugin.id.endsWith("@minicode-bundled")) return fallback;
  const baseId = String(plugin.id || "").split("@")[0].trim().toLowerCase();
  const baseName = String(plugin.name || "").trim().toLowerCase();
  const baseDisplay = String(plugin.displayName || "").trim().toLowerCase();
  return ZH_PLUGIN_DISPLAY_NAMES[baseId]
    ?? ZH_PLUGIN_DISPLAY_NAMES[baseName]
    ?? ZH_PLUGIN_DISPLAY_NAMES[baseDisplay]
    ?? fallback;
}

export function localizeComposerPluginDescription(raw: string | undefined, isEn: boolean): string | undefined {
  if (!raw) return raw;
  if (isEn) return raw;
  const trimmed = raw.trim();
  return ZH_PLUGIN_SHORT_DESCRIPTIONS[trimmed] ?? raw;
}

export const composerPluginReference = (plugin: ComposerPlugin, labels?: { computerUse: string; isEn?: boolean }): PluginContextRef => {
  const isEn = Boolean(labels?.isEn);
  const localizedName = plugin.id === "computer-use@minicode-bundled" && plugin.marketplace === "minicode-bundled" && labels
    ? labels.computerUse
    : localizeComposerPluginName(plugin, isEn);
  const localizedDesc = localizeComposerPluginDescription(plugin.shortDescription || plugin.description, isEn);
  return {
    kind: "plugin",
    name: localizedName,
    configName: plugin.id,
    path: `plugin://${plugin.id}`,
    description: localizedDesc && localizedDesc.trim() !== localizedName.trim() ? localizedDesc : undefined,
    pluginPath: plugin.path,
    iconUrl: plugin.path && plugin.iconVariant ? undefined : plugin.iconUrl,
    iconVariant: plugin.iconVariant,
    iconVariants: plugin.iconVariants,
  };
};

export const composerSkillReference = (skill: SkillInfo): SkillContextRef => ({
  kind: "skill", name: skill.name, path: skill.path, description: skill.description, sourceLevel: skill.source_level,
  displayName: skill.display_name, icon: skill.path ? undefined : skill.icon, iconVariant: skill.path && skill.icon ? "small" : undefined,
});

export function composerReferenceLabel(reference: InlineComposerReference): string {
  if (reference.kind === "workbench") return reference.name;
  if (reference.kind === "skill") return reference.displayName || reference.name;
  if (reference.kind !== "file" || !reference.range) return reference.name;
  const { startLineNumber, endLineNumber, endColumn } = reference.range;
  const end = endLineNumber > startLineNumber && endColumn === 1 ? endLineNumber - 1 : endLineNumber;
  return `${reference.name}:${startLineNumber}${end === startLineNumber ? "" : `–${end}`}`;
}

export function conversationIdFromReference(path: string): string | null {
  const codex = /^codex(?:-dev)?:\/\/threads\/([^/?#]+)/.exec(path);
  if (codex) {
    try {
      return decodeURIComponent(codex[1]);
    } catch {
      return null;
    }
  }
  if (path.startsWith("minicode://conversation?")) {
    try {
      return new URL(path).searchParams.get("conversation_id");
    } catch {
      return null;
    }
  }
  return null;
}

export function composerReferenceTextParts(text: string, references: InlineComposerReference[]): Array<string | InlineComposerReference> {
  const parts: Array<string | InlineComposerReference> = [];
  const tokens = references.map(reference => ({ reference, markdown: composerReferenceMarkdown(reference) }));
  let offset = 0;
  while (offset < text.length) {
    const matches = tokens.map(item => ({ ...item, index: text.indexOf(item.markdown, offset) }))
      .filter(item => item.index >= 0).sort((left, right) => left.index - right.index);
    const match = matches[0];
    if (!match) { parts.push(text.slice(offset)); break; }
    if (match.index > offset) parts.push(text.slice(offset, match.index));
    parts.push(match.reference);
    offset = match.index + match.markdown.length;
  }
  return parts;
}

export function composerReferenceMarkdown(reference: InlineComposerReference): string {
  const label = reference.kind === "skill" ? `$${reference.name}` : (reference.kind === "plugin" || reference.kind === "workbench") ? `@${reference.name}` : composerReferenceLabel(reference);
  const originalPath = reference.kind === "folder" && !/[\\/]$/.test(reference.path) ? `${reference.path}/` : reference.path ?? "";
  const path = reference.kind === "file" || reference.kind === "folder" || reference.kind === "skill" ? originalPath.replaceAll("\\", "/") : originalPath;
  return `[${label.replace(/[\\[\]]/g, "\\$&")}](${/[\s<>]/.test(path) ? `<${path}>` : path.replace(/[\\()]/g, "\\$&")})`;
}

export function composerReferenceFromLink(label: string, path: string): InlineComposerReference | null {
  if (path.startsWith("plugin://")) return { kind: "plugin", name: label.replace(/^@/, ""), configName: path.slice("plugin://".length), path };
  const workbenchMatch = /^workbench:\/\/(problems|git|terminal)$/.exec(path);
  if (workbenchMatch) {
    const source = workbenchMatch[1] as WorkbenchContextRef["source"];
    return { kind: "workbench", source, name: label.replace(/^@/, "") || source, path };
  }
  if (label.startsWith("$")) return { kind: "skill", name: label.slice(1), path: path || undefined };
  if (conversationIdFromReference(path)) return { kind: "url", name: label, path };
  if (/^(?:file:|[a-z]:[/\\]|\.{0,2}[/\\])/i.test(path) || (path && !path.startsWith("#") && !/^[a-z][a-z\d+.-]*:/i.test(path))) {
    let filePath = path;
    if (path.startsWith("file://")) {
      try {
        filePath = decodeURIComponent(new URL(path).pathname).replace(/^\/([a-z]:)/i, "$1");
      } catch {
        return null;
      }
    }
    return { kind: /[/\\]$/.test(filePath) ? "folder" : "file", name: label, path: filePath };
  }
  return null;
}
