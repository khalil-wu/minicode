import { useI18n } from "../i18n";
import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ClipboardCopy,
  Code2,
  Columns2,
  Crosshair,
  FileCode2,
  FileSearch,
  FoldVertical,
  GitCompare,
  History,
  Link,
  ListOrdered,
  MoreHorizontal,
  PencilLine,
  SaveAll,
  Search,
  Sparkles,
  UnfoldVertical,
  WrapText,
  Zap,
} from "../lib/icons";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import { EDITOR_INLINE_AI_EDIT_SHORTCUT, formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import "./EditorActions.css";

export type EditorAction = "find" | "replace" | "gotoLine" | "foldAll" | "unfoldAll" | "format" | "definition" | "references" | "rename";

const configuredShortcut = (bindings: readonly string[] | undefined): string => {
  const clean = (bindings ?? []).filter(Boolean);
  return clean.length ? formatShortcutForDisplay(clean) : "";
};

const withShortcut = (label: string, shortcut: string): string => (shortcut ? `${label} · ${shortcut}` : label);

export function EditorActions({ onAction, supportedActions, actionShortcuts, wordWrap, onToggleWordWrap, minimap, onToggleMinimap, showMinimap, columnSelection = false, onToggleColumnSelection, gitBlameInline = false, onToggleGitBlame, gitChangeCount = 0, onNextGitChange, onPrevGitChange, showMarkdownSplit = false, markdownSplit = false, onToggleMarkdownSplit, splitOpen = false, onToggleSplitEditor, canCompareSaved = false, onCompareSaved, onCompareClipboard, onCompareGitHead, onInlineAiEdit, onNextEditPrediction, onOpenTimeline, onCompileLatex, compilingLatex = false, readOnly, onSaveAll, dirtyCount, compact = false, hideFindButton = false, overflowItems = [] }: {
  onAction: (action: EditorAction) => void;
  supportedActions: EditorAction[];
  actionShortcuts?: Partial<Record<EditorAction, string>>;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
  minimap: boolean;
  onToggleMinimap: () => void;
  showMinimap: boolean;
  columnSelection?: boolean;
  onToggleColumnSelection?: () => void;
  gitBlameInline?: boolean;
  onToggleGitBlame?: () => void;
  gitChangeCount?: number;
  onNextGitChange?: () => void;
  onPrevGitChange?: () => void;
  showMarkdownSplit?: boolean;
  markdownSplit?: boolean;
  onToggleMarkdownSplit?: () => void;
  splitOpen?: boolean;
  onToggleSplitEditor?: () => void;
  canCompareSaved?: boolean;
  onCompareSaved?: () => void;
  onCompareClipboard?: () => void;
  onCompareGitHead?: () => void;
  onInlineAiEdit?: () => void;
  onNextEditPrediction?: () => void;
  onOpenTimeline?: () => void;
  onCompileLatex?: () => void;
  compilingLatex?: boolean;
  readOnly: boolean;
  onSaveAll: () => void;
  dirtyCount: number;
  compact?: boolean;
  hideFindButton?: boolean;
  overflowItems?: ContextMenuItem[];
}) {
  const { t: tr } = useI18n();
  const shortcutBindings = useAppStore((s) => s.shortcutBindings);
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const supports = (action: EditorAction) => supportedActions.includes(action);
  const platform = typeof navigator !== "undefined" ? navigator.platform : "";
  const isMac = platform.startsWith("Mac");
  const isLinux = platform.startsWith("Linux");
  const findShortcut = configuredShortcut(shortcutBindings.find);
  const saveAllShortcut = configuredShortcut(shortcutBindings.saveAllFiles);
  const gotoLineShortcut = actionShortcuts?.gotoLine ?? formatShortcutForDisplay("Ctrl+G");
  const wordWrapShortcut = formatShortcutForDisplay("Alt+Z");
  const replaceShortcut = actionShortcuts?.replace ?? formatShortcutForDisplay(isMac ? "Alt+Mod+F" : "Ctrl+H");
  const definitionShortcut = actionShortcuts?.definition ?? formatShortcutForDisplay("F12");
  const referencesShortcut = actionShortcuts?.references ?? formatShortcutForDisplay("Shift+F12");
  const renameShortcut = actionShortcuts?.rename ?? formatShortcutForDisplay("F2");
  const formatShortcut = actionShortcuts?.format ?? formatShortcutForDisplay(isLinux ? "Mod+Shift+I" : "Shift+Alt+F");
  const compactOverflowItems: ContextMenuItem[] = [
    ...overflowItems,
    ...(compact && supports("gotoLine")
      ? [{ label: tr("跳转到行"), icon: <ListOrdered size={15} />, shortcut: gotoLineShortcut || undefined, onClick: () => onAction("gotoLine") }]
      : []),
    ...(compact
      ? [{ label: tr("自动换行"), icon: <WrapText size={15} />, shortcut: wordWrapShortcut || undefined, checked: wordWrap, checkType: "checkbox" as const, onClick: onToggleWordWrap }]
      : []),
  ];
  const navigationGroup: ContextMenuItem[] = [
    ...compactOverflowItems,
    ...(supports("definition") ? [{ label: tr("转到定义"), icon: <Crosshair size={14} />, shortcut: definitionShortcut || undefined, onClick: () => onAction("definition") }] : []),
    ...(supports("references") ? [{ label: tr("查找所有引用"), icon: <Link size={14} />, shortcut: referencesShortcut || undefined, onClick: () => onAction("references") }] : []),
    ...(supports("rename") && !readOnly ? [{ label: tr("重命名符号"), icon: <PencilLine size={14} />, shortcut: renameShortcut || undefined, onClick: () => onAction("rename") }] : []),
  ];
  const editAndAiGroup: ContextMenuItem[] = [
    ...(hideFindButton && supports("find") ? [{ label: tr("查找"), icon: <Search size={14} />, shortcut: findShortcut || undefined, onClick: () => onAction("find") }] : []),
    ...(supports("replace") && !readOnly ? [{ label: tr("查找并替换"), icon: <FileSearch size={14} />, shortcut: replaceShortcut || undefined, onClick: () => onAction("replace") }] : []),
    ...(supports("format") && !readOnly ? [{ label: tr("格式化文档"), icon: <Code2 size={14} />, shortcut: formatShortcut || undefined, onClick: () => onAction("format") }] : []),
    ...(!readOnly && onInlineAiEdit ? [{ label: tr("行内 AI 编辑"), icon: <Sparkles size={14} />, shortcut: formatShortcutForDisplay(EDITOR_INLINE_AI_EDIT_SHORTCUT), onClick: onInlineAiEdit }] : []),
    ...(!readOnly && onNextEditPrediction ? [{ label: tr("下一步编辑预测"), icon: <Zap size={14} />, shortcut: formatShortcutForDisplay("Alt+Shift+E"), onClick: onNextEditPrediction }] : []),
    ...(supports("foldAll") ? [
      { label: tr("折叠所有区域"), icon: <FoldVertical size={14} />, onClick: () => onAction("foldAll") },
      { label: tr("展开所有区域"), icon: <UnfoldVertical size={14} />, onClick: () => onAction("unfoldAll") },
    ] : []),
  ];
  const compareAndSplitGroup: ContextMenuItem[] = [
    ...(onToggleSplitEditor ? [{ label: splitOpen ? tr("关闭拆分编辑器") : tr("在右侧拆分编辑器"), icon: <Columns2 size={14} />, onClick: onToggleSplitEditor }] : []),
    ...(onCompareSaved ? [{ label: tr("与已保存内容对比"), icon: <GitCompare size={14} />, disabled: !canCompareSaved, onClick: onCompareSaved }] : []),
    ...(onCompareClipboard ? [{ label: tr("与剪贴板对比"), icon: <ClipboardCopy size={14} />, onClick: onCompareClipboard }] : []),
    ...(onCompareGitHead ? [{ label: tr("与 Git HEAD 对比"), icon: <GitCompare size={14} />, onClick: onCompareGitHead }] : []),
    ...(gitChangeCount > 0 && onPrevGitChange ? [{ label: tr("上一处 Git 变更"), icon: <ArrowUp size={14} />, onClick: onPrevGitChange }] : []),
    ...(gitChangeCount > 0 && onNextGitChange ? [{ label: tr("下一处 Git 变更"), icon: <ArrowDown size={14} />, onClick: onNextGitChange }] : []),
  ];
  const viewOptionsGroup: ContextMenuItem[] = [
    ...(showMinimap ? [{ label: tr("显示代码缩略图"), checked: minimap, checkType: "checkbox" as const, onClick: onToggleMinimap }] : []),
    ...(onToggleColumnSelection ? [{ label: tr("列选择模式"), checked: columnSelection, checkType: "checkbox" as const, onClick: onToggleColumnSelection }] : []),
    ...(onToggleGitBlame ? [{ label: tr("显示行内 Git Blame"), checked: gitBlameInline, checkType: "checkbox" as const, onClick: onToggleGitBlame }] : []),
    ...(showMarkdownSplit && onToggleMarkdownSplit ? [{ label: tr("分栏预览"), checked: markdownSplit, checkType: "checkbox" as const, onClick: onToggleMarkdownSplit }] : []),
  ];
  const fileGroup: ContextMenuItem[] = [
    { label: tr("保存全部（{v0}）", { v0: dirtyCount }), icon: <SaveAll size={14} />, shortcut: saveAllShortcut || undefined, disabled: dirtyCount === 0, onClick: onSaveAll },
    ...(onOpenTimeline ? [{ label: tr("本地时间线"), icon: <History size={14} />, onClick: onOpenTimeline }] : []),
    ...(onCompileLatex ? [{ label: compilingLatex ? tr("正在编译 LaTeX...") : tr("编译 LaTeX (PDF)"), icon: <FileCode2 size={14} />, disabled: compilingLatex, onClick: onCompileLatex }] : []),
  ];
  const menuGroups = [fileGroup, navigationGroup, editAndAiGroup, compareAndSplitGroup, viewOptionsGroup].filter((group) => group.length > 0);
  const menuItems: ContextMenuItem[] = menuGroups.flatMap((group, idx) => (idx > 0 ? [{ label: "", separator: true }, ...group] : group));
  return <div className="mc-editor-actions" role="toolbar" aria-label={tr("编辑器操作")}>
    {!hideFindButton && supports("find") && <button type="button" aria-label={tr("查找")} title={withShortcut(tr("查找"), findShortcut)} onClick={() => onAction("find")}><Search size={15} /></button>}
    {!compact && supports("gotoLine") && <button type="button" aria-label={tr("跳转到行")} title={withShortcut(tr("跳转到行"), gotoLineShortcut)} onClick={() => onAction("gotoLine")}><ListOrdered size={15} /></button>}
    {!compact && <button type="button" aria-label={tr("自动换行")} title={withShortcut(tr("自动换行"), wordWrapShortcut)} aria-pressed={wordWrap} onClick={onToggleWordWrap}><WrapText size={15} /></button>}
    {onToggleSplitEditor && (
      <button
        type="button"
        aria-label={tr("在右侧拆分编辑器")}
        title={splitOpen ? tr("关闭拆分编辑器") : tr("在右侧拆分编辑器")}
        aria-pressed={splitOpen}
        onClick={onToggleSplitEditor}
      >
        <Columns2 size={15} />
      </button>
    )}
    <button type="button" aria-label={tr("更多编辑器操作")} title={tr("更多编辑器操作")} aria-haspopup="menu" aria-expanded={Boolean(menuAnchor)} onClick={(event) => {
      const target = event.currentTarget;
      setMenuAnchor((current) => (current ? null : target));
    }}><MoreHorizontal size={15} /></button>
    {menuAnchor && <ContextMenu className="mc-editor-menu-surface" position={{ x: 0, y: 0 }} anchor={menuAnchor} returnFocusTo={menuAnchor} side="bottom" align="end" onClose={() => setMenuAnchor(null)} items={menuItems} />}
  </div>;
}
