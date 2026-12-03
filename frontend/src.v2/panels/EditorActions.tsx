import { useI18n } from "../i18n";
import { useState } from "react";
import { FoldVertical, ListOrdered, MoreHorizontal, SaveAll, Search, UnfoldVertical, WrapText } from "../lib/icons";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import "./EditorActions.css";

export type EditorAction = "find" | "replace" | "gotoLine" | "foldAll" | "unfoldAll" | "format" | "definition" | "references" | "rename";

const configuredShortcut = (bindings: readonly string[] | undefined): string => {
  const clean = (bindings ?? []).filter(Boolean);
  return clean.length ? formatShortcutForDisplay(clean) : "";
};

const withShortcut = (label: string, shortcut: string): string => (shortcut ? `${label} · ${shortcut}` : label);

export function EditorActions({ onAction, supportedActions, actionShortcuts, wordWrap, onToggleWordWrap, minimap, onToggleMinimap, showMinimap, columnSelection = false, onToggleColumnSelection, gitBlameInline = false, onToggleGitBlame, gitChangeCount = 0, onNextGitChange, onPrevGitChange, showMarkdownSplit = false, markdownSplit = false, onToggleMarkdownSplit, splitOpen = false, onToggleSplitEditor, canCompareSaved = false, onCompareSaved, onCompareClipboard, onCompareGitHead, onInlineAiEdit, onNextEditPrediction, onOpenTimeline, onCompileLatex, compilingLatex = false, readOnly, onSaveAll, dirtyCount, compact = false, overflowItems = [] }: {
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
  return <div className="mc-editor-actions" role="toolbar" aria-label={tr("编辑器操作")}>
    {supports("find") && <button type="button" aria-label={tr("查找")} title={withShortcut(tr("查找"), findShortcut)} onClick={() => onAction("find")}><Search size={15} /></button>}
    {!compact && supports("gotoLine") && <button type="button" aria-label={tr("跳转到行")} title={withShortcut(tr("跳转到行"), gotoLineShortcut)} onClick={() => onAction("gotoLine")}><ListOrdered size={15} /></button>}
    {!compact && <button type="button" aria-label={tr("自动换行")} title={withShortcut(tr("自动换行"), wordWrapShortcut)} aria-pressed={wordWrap} onClick={onToggleWordWrap}><WrapText size={15} /></button>}
    <button type="button" aria-label={tr("更多编辑器操作")} title={tr("更多编辑器操作")} aria-haspopup="menu" aria-expanded={Boolean(menuAnchor)} onClick={(event) => {
      const target = event.currentTarget;
      setMenuAnchor((current) => (current ? null : target));
    }}><MoreHorizontal size={15} /></button>
    {menuAnchor && <ContextMenu className="mc-editor-menu-surface" position={{ x: 0, y: 0 }} anchor={menuAnchor} returnFocusTo={menuAnchor} side="bottom" align="end" onClose={() => setMenuAnchor(null)} items={[
      ...(compactOverflowItems.length > 0 ? [...compactOverflowItems, { label: "", separator: true }] : []),
      { label: tr("保存全部（{v0}）", { v0: dirtyCount }), icon: <SaveAll size={15} />, shortcut: saveAllShortcut || undefined, disabled: dirtyCount === 0, onClick: onSaveAll },
      ...(supports("definition") ? [{ label: tr("转到定义"), shortcut: definitionShortcut || undefined, onClick: () => onAction("definition") }] : []),
      ...(supports("references") ? [{ label: tr("查找所有引用"), shortcut: referencesShortcut || undefined, onClick: () => onAction("references") }] : []),
      ...(supports("rename") && !readOnly ? [{ label: tr("重命名符号"), shortcut: renameShortcut || undefined, onClick: () => onAction("rename") }] : []),
      ...(supports("replace") && !readOnly ? [{ label: tr("查找并替换"), shortcut: replaceShortcut || undefined, onClick: () => onAction("replace") }] : []),
      ...(supports("foldAll") ? [{ label: tr("折叠所有区域"), icon: <FoldVertical size={15} />, onClick: () => onAction("foldAll") }, { label: tr("展开所有区域"), icon: <UnfoldVertical size={15} />, onClick: () => onAction("unfoldAll") }] : []),
      ...(supports("format") && !readOnly ? [{ label: tr("格式化文档"), shortcut: formatShortcut || undefined, onClick: () => onAction("format") }] : []),
      ...(!readOnly && onInlineAiEdit ? [{ label: tr("行内 AI 编辑"), onClick: onInlineAiEdit }] : []),
      ...(!readOnly && onNextEditPrediction ? [{ label: tr("下一步编辑预测"), shortcut: formatShortcutForDisplay("Alt+Shift+E"), onClick: onNextEditPrediction }] : []),
      ...(showMinimap ? [{ label: tr("显示代码缩略图"), checked: minimap, checkType: "checkbox" as const, onClick: onToggleMinimap }] : []),
      ...(onToggleColumnSelection ? [{ label: tr("列选择模式"), checked: columnSelection, checkType: "checkbox" as const, onClick: onToggleColumnSelection }] : []),
      ...(onToggleGitBlame ? [{ label: tr("显示行内 Git Blame"), checked: gitBlameInline, checkType: "checkbox" as const, onClick: onToggleGitBlame }] : []),
      ...(showMarkdownSplit && onToggleMarkdownSplit ? [{ label: tr("分栏预览"), checked: markdownSplit, checkType: "checkbox" as const, onClick: onToggleMarkdownSplit }] : []),
      ...(onToggleSplitEditor ? [{ label: splitOpen ? tr("关闭拆分编辑器") : tr("在右侧拆分编辑器"), onClick: onToggleSplitEditor }] : []),
      ...(onCompareSaved ? [{ label: tr("与已保存内容对比"), disabled: !canCompareSaved, onClick: onCompareSaved }] : []),
      ...(onCompareClipboard ? [{ label: tr("与剪贴板对比"), onClick: onCompareClipboard }] : []),
      ...(onCompareGitHead ? [{ label: tr("与 Git HEAD 对比"), onClick: onCompareGitHead }] : []),
      ...(gitChangeCount > 0 && onPrevGitChange ? [{ label: tr("上一处 Git 变更"), onClick: onPrevGitChange }] : []),
      ...(gitChangeCount > 0 && onNextGitChange ? [{ label: tr("下一处 Git 变更"), onClick: onNextGitChange }] : []),
      ...(onCompileLatex ? [{ label: compilingLatex ? tr("正在编译 LaTeX...") : tr("编译 LaTeX (PDF)"), disabled: compilingLatex, onClick: onCompileLatex }] : []),
      ...(onOpenTimeline ? [{ label: tr("本地时间线"), onClick: onOpenTimeline }] : []),
    ]} />}
  </div>;
}
