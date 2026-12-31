import { useI18n, type Translate } from "../i18n";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { lazy, Suspense } from "react";
import type { EditorProps as MonacoEditorProps } from "@monaco-editor/react";
import { ArrowLeft, ArrowRight, Braces, Check, ChevronDown, Circle, CircleAlert, CircleX, FileCode2, FileWarning, FolderTree, GitBranch, GitCompare, Image, LockKeyhole, MessageSquare, MoreHorizontal, Pin, RefreshCw, Sparkles, X } from "../lib/icons";
import { fileGlyphColor, fileIcon } from "../lib/file-icons";
import { defaultUrlTransform } from "react-markdown";
import { useAppStore, waitEditorDraftRecovery } from "../stores";
import type { CodeSelectionRange, EditorOpenRequest, EditorTab } from "../stores/types";
import { nativeTextFileWorkingCopies, hasNativeShortAutoSaveDelay, type NativeTextFileRevertResult } from "../stores/native-text-file-working-copies";
import { editorEncodingLabel, editorTabHasChanges, type EditorEncodingAction, type EditorEncodingId } from "../lib/editor-encoding";
import { EditorEncodingPicker } from "./EditorEncodingPicker";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
const NativeGitMultiDiffTitle = lazy(() => import("./NativeGitMultiDiffTitle").then(module => ({ default: module.NativeGitMultiDiffTitle })));
const NativeGitMultiDiff = lazy(() => import("./NativeGitMultiDiff").then(module => ({ default: module.NativeGitMultiDiff })));
const NativeScmMultiDiff = lazy(() => import("./NativeScmMultiDiff").then(module => ({ default: module.NativeScmMultiDiff })));
import { isNativeScmInputCurrent, nativeScmSaveOrRevert, nativeScmWorkingCopies } from "./native-scm-multi-diff-input";
const NativeGitResourceEditor = lazy(() => import("./NativeGitResourceEditor").then(module => ({ default: module.NativeGitResourceEditor })));
import { editorPathComparisonKey, editorPathsEqual, editorStateForWorkspace, editorWorkspaceKey, loadEditorViewState, persistEditorViewState, persistEditorTabs, programmaticScrollBehavior, restoreWorkspaceEditorDrafts, mergeRestoredEditorTabs, registerTrackedEditModelRenameListener, normalizeEditorPath, notifyTrackedEditModelBaseline } from "../stores/shared-helpers";
import { cachedEditorDrafts } from "../stores/editor-drafts";
import { ApiError, workspaceRawResourceUrlWithToken } from "../protocol/api";
import { renameWorkspaceOwner, workspaceFileOwner, workspaceHasConversation, workspaceRequestOwner, workspaceViewRoot, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import {
  EDITOR_ASK_SELECTION_SHORTCUT,
  EDITOR_INLINE_AI_EDIT_SHORTCUT,
  formatShortcutForDisplay,
  matchesShortcut,
} from "../lib/keyboard-shortcuts";
import {
  compareWriteWorkspaceFile,
  fetchWorkspaceGitStatus,
  readWorkspaceFile,
  searchWorkspaceFiles,
  type WorkspaceGitStatusResponse,
} from "../protocol/workspace";
import {
  collectWorkspaceProblems,
  publishWorkspaceDiagnosticCounts,
  useWorkspaceDiagnosticCounts,
  type WorkspaceProblem,
} from "./workspace-problems";
import { fsReadFileInfo, fsSearchFiles, isDesktop, registeredSettingsEditorOwner, revealPath } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { SelectMenu } from "../components/SelectMenu";
import {
  isWindowsLikeWorkspacePath,
  normalizeWorkspacePath,
  normalizeWorkspaceRoot,
  workspacePathWithin,
  workspacePathsEqual,
  workspaceRootsEqual,
} from "../lib/workspace-path";
import { isImagePath, isPdfPath, isPreviewableMediaPath } from "../lib/media-types";
import { formatBytes } from "../lib/format-bytes";
import { editorFileLimitReason } from "../lib/editor-file-policy";
import { withPreviewCacheBust } from "../lib/artifact-resource";
import {
  createMarkdownHeadingIdAssigner,
  decodeMarkdownFragment,
  markdownHeadingSlug,
} from "../lib/markdown";
import { editorTurnDiff, useAgentEditReview } from "./useAgentEditReview";
import { fetchWorkspaceGitHeadFile, toWorkspaceRelativePath, useGitGutterDecorations } from "./useGitGutterDecorations";
import { editorScmOwnerKey, readEditorScmComparison, type EditorScmOpenRequest, type EditorScmRequestWindow } from "./editor-scm-comparison";
import { useGitBlameDecoration } from "./useGitBlameDecoration";
import { useTestGutterDecorations } from "./useTestGutterDecorations";
import { useDebugGutterDecorations } from "./useDebugGutterDecorations";
import { useNextEditPrediction } from "./useNextEditPrediction";
import { detectTestFrameworkForPath } from "../lib/workspace-tests";
import { getActiveDebugSession, syncDebugBreakpoints, toggleDebugBreakpoint } from "../lib/workspace-debug";
import { HexBinaryViewer } from "./HexBinaryViewer";
import {
  applyInlineEditReplacement,
  EditorInlineEditBar,
  extractInlineEditContext,
  type InlineEditRange,
} from "./EditorInlineEditBar";
import { EditorInlineZone } from "./EditorInlineZone";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent } from "../lib/refresh-workspace-git-snapshot";
import { closeCommitEditor, commitEditorSession, readCommitEditorFile, saveCommitEditorFile } from "../protocol/commit-editor";
import { NativeEditorGroupGrid } from "./NativeEditorGroupGrid";
import { EditorGroupPane } from "./EditorGroupPane";
import { activateEditorGroup, closeGroupInput, inputGroupCount, lockEditorGroup, moveGroupInput, pinGroupInput, pinPreviewGroupInputs, reconcileEditorGroups, resizeEditorGroupLayout, resolveGroupForOpen, selectGroupInput, splitEditorGroup } from "./editor-group-model";
import { bindNativeCodeEditorGroupsService, NativeCodeEditorGroupsService, nativeCodeEditorGroupsServiceId, type NativeEditorCloseFilter, type NativeEditorCloseOptions } from "./native-code-editor-groups-service";
import { loadEditorGroups, persistEditorGroups } from "./editor-group-persistence";
import {
  applyConflictResolution,
  mergeConflictMonacoEdit,
  parseMergeConflicts,
  resolveAllMergeConflicts,
  type MergeConflictBlock,
  type MergeConflictChoice,
} from "./editor-merge-conflict";
import {
  applyEditorConfigToContent,
  getCachedEditorConfigForFile,
  invalidateWorkspaceEditorConfigCache,
  resolveEditorConfigForFile,
} from "./workspace-editor-config";
import { AgentEditReviewBar } from "../components/AgentEditReviewBar";
import { ImagePreviewWorkspace } from "../components/image-preview/ImagePreviewWorkspace";
import { openImagePreviewOverlay } from "../components/image-preview/image-preview-state";
import type { EditorTextSurface } from "./editor-text-surface";
import type { MarkdownEditorSession } from "./LiveMarkdownEditor";
import { EditorActions, type EditorAction } from "./EditorActions";
import { EditorBreadcrumbs, type BreadcrumbSymbol } from "./EditorBreadcrumbs";
import { FileTree } from "../shell/FileTree";
import { openWorkspaceGitView } from "../shell/code-sidebar-store";
import { publishWorkbenchEditorStatus, useWorkbenchStatusStore, type WorkbenchOutlineSymbol } from "../shell/workbench-status-store";
import { defineMiniCodeMonacoTheme, miniCodeMonacoThemeName } from "./monaco-theme";
import { configureMiniCodeMonacoWorkers, editorModelUri, loadMiniCodeLanguageServices, registerMiniCodeEditorOpener } from "./monaco-language-services";
import {
  captureMonacoUndoService,
  rebindMonacoModelUndoStack,
  renameDisposedMonacoModelHistory,
  renameMonacoModel,
  type MonacoUndoService,
} from "./monaco-model-rename";
import { useWorkspaceModelIndex } from "./useWorkspaceModelIndex";
import { isDependencyIndexPath } from "./workspace-model-index";
import { registerWorkspaceEditorSurface, retainsWorkspaceBufferEditModel } from "./apply-workspace-buffer-edits";
import { miniCodeCodeEditingOptions } from "./monaco-editor-features";
import { codeFontFamily, THEME_FONTS_READY } from "../lib/theme-fonts";
import "./EditorChrome.css";
import { shortcutBindingAllowedInContext } from "../lib/shortcut-context";
import { EditorNavigation, editorHistoryShortcuts } from "./editor-navigation";
import { formatEditorModel } from "./editor-native-services";
import {
  compileWorkspaceLatex,
  resolveLatexSourceLocation,
  type LatexSourceMap,
} from "../protocol/workspace-latex";
import { cancelInlinePrediction, hasNonEmptyEditorSelection, hasPendingInlinePrediction, registerInlinePredictionTabAcceptance, triggerInlinePrediction } from "./editor-inline-completion";
import { editorLanguages, guessEditorLanguage as guessLanguage, loadEditorLanguages } from "./editor-languages";
import { parseDelimitedTable } from "../lib/delimited-table";
import {
  closeSecondaryGroup,
  focusEditorGroup,
  INITIAL_EDITOR_SPLIT_STATE,
  openInSecondaryGroup,
  renameSplitGroupPath,
  swapSplitGroups,
  syncSplitStateWithTabs,
  type EditorSplitState,
} from "./editor-split-groups";
const LazyEditorSymbols = lazy(() => import("./EditorSymbols").then((module) => ({ default: module.EditorSymbols })));
const LazyFileTimelineModal = lazy(() => import("./FileTimelineModal").then((module) => ({ default: module.FileTimelineModal })));
const LazyEditorSplitPane = lazy(() => import("./EditorSplitPane").then((module) => ({ default: module.EditorSplitPane })));

const LazyMonacoEditor = lazy(async () => {
  configureMiniCodeMonacoWorkers();
  const monaco = await import("./monaco-runtime");
  const [reactMonaco] = await Promise.all([
    import("@monaco-editor/react"),
    import("monaco-editor/features/colorPicker/register.js"),
    loadMiniCodeLanguageServices(),
    loadEditorLanguages(),
  ]);
  reactMonaco.loader?.config?.({ monaco });
  return {
    default: function PreparedMonacoEditor({ fileLoading, ...props }: MonacoEditorProps & { fileLoading: boolean }) {
      return fileLoading ? <FileLoading /> : <reactMonaco.default {...props} />;
    },
  };
});

const LazyPdfPreview = lazy(() => import("./PdfAttachmentPreview").then((module) => ({ default: module.PdfAttachmentPreview })));
const LazyLiveMarkdownEditor = lazy(() => import("./LiveMarkdownEditor").then((module) => ({ default: module.LiveMarkdownEditor })));
const LazyMarkdownSplitPreview = lazy(() => import("./MarkdownSplitPreview").then((module) => ({ default: module.MarkdownSplitPreview })));
const LazyMonacoDiffView = lazy(() => import("../components/MonacoDiffView").then((module) => ({ default: module.MonacoDiffView })));

const MONACO_CONTEXT_MENU_ZH_LABELS: Readonly<Record<string, string>> = {
  "Go to Definition": "转到定义",
  "Go to Type Definition": "转到类型定义",
  "Go to Implementations": "转到实现",
  "Go to References": "转到引用",
  "Go to Symbol...": "转到符号…",
  "Go to Symbol…": "转到符号…",
  "Peek": "速览",
  "Peek Definition": "速览定义",
  "Peek Type Definition": "速览类型定义",
  "Peek Implementations": "速览实现",
  "Peek References": "速览引用",
  "Rename Symbol": "重命名符号",
  "Change All Occurrences": "更改所有匹配项",
  "Format Document": "格式化文档",
  "Format Document With...": "使用…格式化文档",
  "Format Selection": "格式化选定内容",
  "Refactor...": "重构…",
  "Refactor…": "重构…",
  "Source Action...": "源代码操作…",
  "Source Action…": "源代码操作…",
  "Quick Fix...": "快速修复…",
  "Quick Fix…": "快速修复…",
  "Cut": "剪切",
  "Copy": "复制",
  "Paste": "粘贴",
  "Select All": "全选",
  "Command Palette": "命令面板",
};

const MONACO_WIDGET_ZH_EXACT: Record<string, string> = {
  Find: "查找",
  Replace: "替换",
  "No results": "无结果",
  "No suggestions.": "无建议。",
  "Loading...": "正在加载…",
  Insert: "插入",
  "Show Less": "收起详情",
  "Show More": "展开详情",
  "Read More": "查看更多",
  "Read Less": "收起说明",
  "Learn More": "了解更多",
  "Know more": "了解更多",
  Explain: "说明",
};

const MONACO_WIDGET_ZH_PREFIXES: Array<[string, string]> = [
  ["Show Less (", "收起详情 ("],
  ["Show More (", "展开详情 ("],
  ["Read More (", "查看更多 ("],
  ["Read Less (", "收起说明 ("],
  ["Learn More (", "了解更多 ("],
  ["Insert (", "插入 ("],
  ["Explain (", "说明 ("],
  ["Match Case", "区分大小写"],
  ["Match Whole Word", "全字匹配"],
  ["Use Regular Expression", "使用正则表达式"],
  ["Preserve Case", "保留大小写"],
  ["Find in Selection", "在选定内容中查找"],
  ["Toggle Replace", "切换替换"],
  ["Previous Match", "上一个匹配项"],
  ["Next Match", "下一个匹配项"],
  ["Replace All", "全部替换"],
  ["Replace (", "替换 ("],
  ["Find (", "查找 ("],
  ["Close (", "关闭 ("],
];

function translateMonacoWidgetPhrase(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (MONACO_WIDGET_ZH_EXACT[trimmed]) return MONACO_WIDGET_ZH_EXACT[trimmed];
  for (const [prefix, zhPrefix] of MONACO_WIDGET_ZH_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return `${zhPrefix}${trimmed.slice(prefix.length)}`;
    }
  }
  const matchCount = /^(\d+)\s+of\s+(\d+)$/i.exec(trimmed);
  if (matchCount) {
    return `第 ${matchCount[1]} 项，共 ${matchCount[2]} 项`;
  }
  return null;
}

export function localizeMonacoWidgetsContainer(root: ParentNode, locale: string): number {
  if (locale === "en-US") return 0;
  let count = 0;
  const query = (sel: string): HTMLElement[] => [
    ...(root instanceof HTMLElement && root.matches(sel) ? [root] : []),
    ...Array.from(root.querySelectorAll<HTMLElement>(sel)),
  ];
  // Localize Find/Replace widget inputs, placeholders, matches count, and action labels.
  for (const input of query(".find-widget textarea.input, .find-widget input.input")) {
    const ph = input.getAttribute("placeholder");
    if (ph) {
      const translated = translateMonacoWidgetPhrase(ph);
      if (translated && translated !== ph) {
        input.setAttribute("placeholder", translated);
        count += 1;
      }
    }
    const aria = input.getAttribute("aria-label");
    if (aria) {
      const translated = translateMonacoWidgetPhrase(aria);
      if (translated && translated !== aria) {
        input.setAttribute("aria-label", translated);
        count += 1;
      }
    }
    const title = input.getAttribute("title");
    if (title) {
      const translated = translateMonacoWidgetPhrase(title);
      if (translated && translated !== title) {
        input.setAttribute("title", translated);
        count += 1;
      }
    }
  }
  for (const btn of query(".find-widget .button, .find-widget .monaco-custom-toggle")) {
    for (const attr of ["aria-label", "title"] as const) {
      const val = btn.getAttribute(attr);
      if (!val) continue;
      const translated = translateMonacoWidgetPhrase(val);
      if (translated && translated !== val) {
        btn.setAttribute(attr, translated);
        count += 1;
      }
    }
  }
  for (const countEl of query(".find-widget .matchesCount")) {
    const text = (countEl.textContent ?? "").trim();
    const translated = translateMonacoWidgetPhrase(text);
    if (translated && translated !== text) {
      countEl.textContent = translated;
      count += 1;
    }
  }
  // Localize Suggest (autocomplete) widget status bar footer hints and empty/loading messages.
  for (const label of query(".suggest-widget .suggest-status-bar .action-label, .suggest-status-bar .action-label, .suggest-widget .message")) {
    const text = (label.textContent ?? "").trim();
    const translated = translateMonacoWidgetPhrase(text);
    if (translated && translated !== text) {
      label.textContent = translated;
      count += 1;
    }
  }
  return count;
}

export function localizeMonacoContextMenuContainer(root: ParentNode, locale: string): number {
  if (locale === "en-US") return 0;
  const isInsideMenu =
    root instanceof Element && Boolean(root.closest(".monaco-menu, .monaco-menu-container, .context-view"));
  const selector = isInsideMenu
    ? ".action-label"
    : ".context-view .monaco-menu .action-label, .monaco-menu-container .action-label, .monaco-menu .action-label";
  const labels = [
    ...(root instanceof HTMLElement && root.matches(".action-label") && isInsideMenu ? [root] : []),
    ...Array.from(root.querySelectorAll<HTMLElement>(selector)),
  ];
  let count = 0;
  for (const el of labels) {
    const raw = (el.textContent ?? "").trim();
    const translated = MONACO_CONTEXT_MENU_ZH_LABELS[raw];
    if (!translated) continue;
    el.textContent = translated;
    if (el.getAttribute("aria-label") === raw) {
      el.setAttribute("aria-label", translated);
    }
    const anchor = el.closest<HTMLElement>(".action-menu-item");
    if (anchor && anchor.getAttribute("aria-label") === raw) {
      anchor.setAttribute("aria-label", translated);
    }
    count += 1;
  }
  return count;
}

type MonacoEditorInstance = EditorTextSurface;

type StatusTextModel = NonNullable<ReturnType<EditorTextSurface["getModel"]>> & {
  getCharacterCountInRange?: (range: CodeSelectionRange) => number;
  getLineContent?: (line: number) => string;
  getOptions?: () => { tabSize: number };
};
type StatusTextSurface = EditorTextSurface & {
  getSelections?: () => CodeSelectionRange[] | null;
  onDidChangeModelOptions?: (listener: () => void) => { dispose: () => void };
};

const countSelectedCharacters = (model: StatusTextModel, range: CodeSelectionRange): number => {
  if (model.getCharacterCountInRange) return model.getCharacterCountInRange(range);
  const text = model.getValueInRange(range);
  // Match the native model: surrogate pairs count once, while source EOLs
  // retain their actual length. Markdown exposes the same source ranges.
  let count = (text.match(/\r\n|\r|\n/g) ?? []).reduce((sum, eol) => sum + eol.length, 0);
  for (const line of text.split(/\r\n|\r|\n/)) {
    for (let offset = 0; offset < line.length; offset++) {
      count += 1;
      const code = line.charCodeAt(offset);
      if (code >= 0xd800 && code <= 0xdbff) offset += 1;
    }
  }
  return count;
};

const editorStatusColumn = (model: StatusTextModel, position: { lineNumber: number; column: number }, fallbackTabSize: number): number => {
  const line = model.getLineContent?.(position.lineNumber) ?? model.getValueInRange({
    startLineNumber: position.lineNumber, startColumn: 1,
    endLineNumber: position.lineNumber, endColumn: model.getLineMaxColumn(position.lineNumber),
  });
  const tabSize = model.getOptions?.().tabSize ?? fallbackTabSize;
  let column = 0;
  // VS Code CursorColumns.toStatusbarColumn uses code points, rather than
  // graphemes or glyph widths. The model's positions remain UTF-16 offsets.
  for (const character of line.substring(0, Math.min(position.column - 1, line.length))) {
    column = character === "\t" ? column + tabSize - column % tabSize : column + 1;
  }
  return column + 1;
};

const readEditorSelectionStatus = (editor: StatusTextSurface, tabSize: number) => {
  const candidate = editor.getModel() as (StatusTextModel & { isDisposed?(): boolean }) | null;
  const model = candidate?.isDisposed?.() ? null : candidate;
  const selection = editor.getSelection();
  const selections = editor.getSelections?.() ?? (selection ? [selection] : []);
  const position = editor.getPosition();
  return {
    selection: {
      modelPath: model?.uri.path ?? "",
      hasText: Boolean(model && selection && model.getValueInRange(selection).trim()),
      count: selections.length,
      characters: model ? selections.reduce((sum, range) => sum + countSelectedCharacters(model, range), 0) : 0,
    },
    cursor: { line: position?.lineNumber ?? 1, column: model && position ? editorStatusColumn(model, position, tabSize) : 1 },
  };
};

type EditorInsertEvent = CustomEvent<{ text: string; handled?: boolean }>;
type EditorTarget = Pick<EditorOpenRequest, "id" | "path" | "line" | "column" | "endLine" | "endColumn" | "preserveFocus"> & {
  tabId?: string;
  focusOwner?: HTMLElement;
};
type PendingEditorTarget = EditorTarget & {
  workspaceRoot: string;
  conversationId: string | null;
  sessionId?: string;
};
type SaveResult = { path: string; status: "saved" | "conflict" | "failed" | "ignored" };

const isDelimitedTablePath = (path: string): "csv" | "tsv" | null => {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "csv") return "csv";
  if (ext === "tsv") return "tsv";
  return null;
};

const editorLanguageName = (language: string, tr: Translate, filePath?: string) => {
  if (language === "plaintext") {
    const delimited = filePath ? isDelimitedTablePath(filePath) : null;
    if (delimited === "csv") return "CSV";
    if (delimited === "tsv") return "TSV";
    return tr("纯文本");
  }
  return editorLanguages.find(([id]) => id === language)?.[1] ?? language;
};

const basename = (path: string) => path.split(/[/\\]/).filter(Boolean).pop() ?? path;
const dirname = (path: string) => {
  const normalized = normalizeWorkspacePath(path);
  return normalized.slice(0, normalized.lastIndexOf("/") + 1);
};

const workspaceRelativePath = (path: string, workingDirectory: string): string => {
  const normalized = normalizeWorkspacePath(path);
  const root = normalizeWorkspacePath(workingDirectory);
  if (root && workspacePathWithin(normalized, root)) {
    return normalized.slice(root.length).replace(/^\/+/, "");
  }
  return normalized.replace(/^\.\/+/, "");
};

const resolveUnqualifiedEditorPath = async (path: string, workingDirectory: string, exactPath = false): Promise<string> => {
  const relative = workspaceRelativePath(path, workingDirectory);
  if (exactPath || !relative || relative.includes("/") || !workingDirectory.trim()) return relative || path;

  const query = basename(relative);
  const results = isDesktop()
    ? await fsSearchFiles(workingDirectory, query, 50, "file")
    : await searchWorkspaceFiles(workingDirectory, query, 50, "file");
  const compareName = (value: string): string =>
    isWindowsLikeWorkspacePath(workingDirectory) ? value.toLowerCase() : value;
  const exact = results.filter((result) => compareName(result.name) === compareName(query));
  if (exact.length !== 1) return relative;
  return workspaceRelativePath(exact[0].path, workingDirectory);
};

const UNSUPPORTED_EDITOR_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "tif",
  "tiff",
  "heic",
  "heif",
  "ico",
  "bmp",
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
  "zip",
  "gz",
  "tar",
  "7z",
  "exe",
  "dll",
  "bin",
  "ttf",
  "otf",
  "woff",
  "woff2",
]);

const isMarkdownPath = (path: string): boolean => {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext === "md" || ext === "mdx";
};

const isEditablePath = (path: string): boolean => {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return !UNSUPPORTED_EDITOR_EXTENSIONS.has(ext);
};

const toWorkspaceDisplayPath = (path: string, workingDirectory = ""): string => {
  const normalized = normalizeWorkspacePath(path);
  const root = normalizeWorkspacePath(workingDirectory);
  if (!normalized || !root) return normalized;
  if (workspacePathsEqual(normalized, root)) return ".";
  if (workspacePathWithin(normalized, root)) {
    return normalized.slice(root.length).replace(/^\/+/, "") || ".";
  }
  return normalized;
};

const rawFileUrl = (path: string, workingDirectory: string, version: number): string => {
  if (!path || /^(https?:|data:|blob:|mailto:|tel:|#)/i.test(path)) return path;
  const normalized = toWorkspaceDisplayPath(path, workingDirectory);
  const url = new URL(workspaceRawResourceUrlWithToken(normalized, workingDirectory, undefined, workspaceRequestOwner()));
  url.searchParams.set("version", String(version));
  return url.toString();
};

const useRawFileUrl = (path: string, workingDirectory: string, retryNonce = 0): string => {
  const version = useAppStore((state) => {
    for (let i = state.fileChanges.length - 1; i >= 0; i--) {
      const change = state.fileChanges[i];
      if (workspaceRootsEqual(change.workspaceRoot, workingDirectory)
        && editorPathsEqual(change.path, path, workingDirectory)) return change.sequence;
    }
    return 0;
  });
  return useMemo(() => withPreviewCacheBust(rawFileUrl(path, workingDirectory, version), retryNonce), [path, workingDirectory, version, retryNonce]);
};

const isAbsoluteLocalPath = (path: string): boolean =>
  /^[a-zA-Z]:(?:[\\/]|%5[cC]|%2[fF])/.test(path) || path.startsWith("/") || path.startsWith("\\");

const markdownUrlTransform = (url: string): string => {
  if (/^file:/i.test(url)) return URL.canParse(url) ? url : "";
  return isAbsoluteLocalPath(url) ? url : defaultUrlTransform(url);
};

const resolveWorkspaceAsset = (src: string, ownerPath: string, workingDirectory: string): { path: string; fragment: string } => {
  const trimmed = src.trim();
  if (!trimmed || /^(https?:|data:|blob:|mailto:|tel:|#)/i.test(trimmed)) return { path: trimmed, fragment: "" };
  const fragmentIndex = trimmed.indexOf("#");
  const fragment = fragmentIndex < 0 ? "" : trimmed.slice(fragmentIndex);
  let path = trimmed.split(/[?#]/, 1)[0];
  if (/^file:/i.test(path)) {
    const url = new URL(path);
    path = url.hostname && url.hostname !== "localhost" ? `//${url.hostname}${url.pathname}` : url.pathname.replace(/^\/([a-zA-Z]:\/)/, "$1");
  }
  // Decode the Markdown URL once. Tree/editor paths are already literal file
  // names, and a filename containing "%20" must not be decoded a second time.
  try {
    path = decodeURIComponent(path);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    // A malformed escape is literal filename text.
  }
  if (isAbsoluteLocalPath(path)) return { path: toWorkspaceDisplayPath(path, workingDirectory), fragment };
  const ownerDir = dirname(ownerPath);
  const base = ownerDir || workingDirectory || "";
  return { path: toWorkspaceDisplayPath(base ? `${base}/${path}` : path, workingDirectory), fragment };
};

const resolveDesktopFsPath = (path: string, workingDirectory: string): string => {
  if (!path.trim()) return "";
  if (isAbsoluteLocalPath(path) || !workingDirectory.trim()) return normalizeWorkspacePath(path);
  return normalizeWorkspacePath(`${workingDirectory}/${path}`);
};

interface FileSnapshot {
  workspaceOwner?: WorkspaceRequestOwner;
  content: string;
  contentHash?: string;
  encoding?: string;
  byteHash?: string;
  sizeBytes?: number;
  readOnly?: boolean;
}

const errorMessage = (tr: Translate, error: unknown): string =>
  error instanceof Error ? error.message : String(error || tr("无法读取文件。"));

const isLargeFileError = (message: string): boolean =>
  /too large|max supported size|above the .*limit|413/i.test(message);

const createMarkdownPreviewComponents = (
  ownerPath: string,
  workingDirectory: string,
  scopeId: string,
  headingId: ReturnType<typeof createMarkdownHeadingIdAssigner>,
) => {
  const heading = (level: 1 | 2 | 3) => (props: React.HTMLAttributes<HTMLHeadingElement> & {
    node?: { position?: { start?: { line?: number } } };
  }) => {
    const id = headingId(reactNodeText(props.children), props.node?.position?.start?.line);
    const Tag: "h1" | "h2" | "h3" = level === 1 ? "h1" : level === 2 ? "h2" : "h3";
    return <Tag {...props} id={id} style={{ scrollMarginTop: 16, ...props.style }} tabIndex={-1} />;
  };
  return {
  a: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => {
    const href = typeof props.href === "string" ? props.href : "";
    const asset = resolveWorkspaceAsset(href, ownerPath, workingDirectory);
    const resourceUrl = useRawFileUrl(asset.path, workingDirectory);
    if (href.startsWith("#")) {
      const target = `${scopeId}-${markdownHeadingSlug(decodeMarkdownFragment(href.slice(1)))}`;
      return (
        <a
          {...props}
          href={`#${target}`}
          className={[props.className, "live-md-link"].filter(Boolean).join(" ")}
          onClick={(event) => {
            event.preventDefault();
            const element = document.getElementById(target);
            element?.scrollIntoView({ behavior: programmaticScrollBehavior(useAppStore.getState()), block: "start" });
            element?.focus({ preventScroll: true });
          }}
        />
      );
    }
    return (
      <a
        {...props}
        href={href ? `${resourceUrl}${asset.fragment}` : props.href}
        target="_blank"
        rel="noreferrer"
        className={[props.className, "live-md-link"].filter(Boolean).join(" ")}
      />
    );
  },
  img: (props: React.ImgHTMLAttributes<HTMLImageElement>) => {
    const asset = resolveWorkspaceAsset(props.src ?? "", ownerPath, workingDirectory);
    const src = useRawFileUrl(asset.path, workingDirectory);
    return (
      <img
        {...props}
        src={`${src}${asset.fragment}`}
        loading="lazy"
        decoding="async"
        style={{
          maxWidth: "100%",
          maxHeight: 520,
          objectFit: "contain",
          display: "block",
          margin: "10px 0",
          borderRadius: "var(--radius-sm, 4px)",
          border: "1px solid var(--border-subtle)",
          background: "var(--surface-soft)",
          ...props.style,
        }}
      />
    );
  },
  pre: (props: React.HTMLAttributes<HTMLPreElement>) => <pre {...props} />,
  code: (props: React.HTMLAttributes<HTMLElement>) => <code {...props} />,
  table: (props: React.TableHTMLAttributes<HTMLTableElement>) => (
    <div className="live-md-table-scroll">
      <table {...props} />
    </div>
  ),
  th: (props: React.ThHTMLAttributes<HTMLTableCellElement>) => <th {...props} />,
  td: (props: React.TdHTMLAttributes<HTMLTableCellElement>) => <td {...props} />,
  h1: heading(1),
  h2: heading(2),
  h3: heading(3),
};
};

const reactNodeText = (node: React.ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(reactNodeText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return reactNodeText((node as React.ReactElement<{ children?: React.ReactNode }>).props.children);
  }
  return "";
};

const isOwnerOrPermissionWorkspaceError = (message: string): boolean =>
  /stale|not connected|not available|not trusted|permission|forbidden|required for executor|owner/i.test(message);

const resolveEditorWorkspaceOwner = (
  tabOwner: WorkspaceRequestOwner | undefined,
  path: string,
  workspaceRoot: string,
): WorkspaceRequestOwner | undefined => {
  const registeredOwner = registeredSettingsEditorOwner(path, workspaceRoot);
  if (registeredOwner) return registeredOwner;
  if (!tabOwner || tabOwner.conversation_id === "") return tabOwner;
  const currentOwner = workspaceRequestOwner();
  if (!currentOwner || !workspaceRootsEqual(workspaceViewRoot(), workspaceRoot)) return tabOwner;
  const conversation = useAppStore.getState().conversations.find((item) => item.id === currentOwner.conversation_id);
  const convRoot = conversation?.executionCwd || conversation?.worktreePath || conversation?.workspaceRoot;
  if (convRoot && !workspaceRootsEqual(convRoot, workspaceRoot)) return tabOwner;
  return {
    ...tabOwner,
    session_id: currentOwner.session_id,
    conversation_id: currentOwner.conversation_id,
  };
};

const editorScmContextKey = (): string => {
  const state = useAppStore.getState();
  const root = state.workingDirectory;
  const tab = state.editorTabs.find(value => editorPathsEqual(value.path, state.activeTabPath, root));
  return JSON.stringify([normalizeWorkspaceRoot(root), editorPathComparisonKey(state.activeTabPath ?? "", root),
    state.conversationId, tab?.id, editorScmOwnerKey(tab?.workspaceOwner),
    editorScmOwnerKey(tab ? resolveEditorWorkspaceOwner(tab.workspaceOwner, tab.path, root) : undefined),
    tab?.diskEncoding, tab?.encoding, tab?.encodingVersion, tab?.readOnly, tab?.error]);
};

const readFileSnapshot = async (path: string, workingDirectory: string, owner?: WorkspaceRequestOwner, encoding?: string): Promise<FileSnapshot | null> => {
  const commitFile = commitEditorSession(path, workingDirectory) ? await readCommitEditorFile(path, workingDirectory) : null;
  if (commitFile) return { content: commitFile.content, contentHash: commitFile.content_hash, byteHash: commitFile.byte_hash,
    encoding: commitFile.encoding, sizeBytes: commitFile.size_bytes, workspaceOwner: workspaceFileOwner(commitFile) };
  if (!isEditablePath(path)) return null;
  const registeredOwner = registeredSettingsEditorOwner(path, workingDirectory);
  const readOwner = registeredOwner ?? owner;
  if (isDesktop() && !readOwner && !workspaceHasConversation()) {
    const desktopFile = encoding
      ? await fsReadFileInfo(resolveDesktopFsPath(path, workingDirectory), { encoding })
      : await fsReadFileInfo(resolveDesktopFsPath(path, workingDirectory));
    if (desktopFile != null) {
      return {
        content: desktopFile.content,
        contentHash: desktopFile.contentHash ?? desktopFile.content_hash,
        encoding: desktopFile.encoding,
        byteHash: desktopFile.byte_hash,
        sizeBytes: desktopFile.sizeBytes ?? desktopFile.size_bytes,
        readOnly: desktopFile.readOnly ?? desktopFile.read_only ?? false,
      };
    }
  }
  const response = encoding ? await readWorkspaceFile(path, workingDirectory, undefined, readOwner, encoding)
    : await readWorkspaceFile(path, workingDirectory, undefined, readOwner);
  if (!response) return null;
  return {
    content: response.content,
    contentHash: response.content_hash,
    encoding: response.encoding,
    byteHash: response.byte_hash,
    sizeBytes: response.size_bytes ?? response.size,
    readOnly: response.read_only,
    workspaceOwner: registeredOwner ?? workspaceFileOwner(response),
  };
};

const samePendingFileRead = (left: EditorTab, right: EditorTab) => left.id === right.id
  && left.path === right.path && left.workspaceOwner === right.workspaceOwner
  && left.original === right.original && left.contentHash === right.contentHash
  && left.encoding === right.encoding && left.byteHash === right.byteHash && left.encodingVersion === right.encodingVersion
  && Boolean(left.recoveryPending) === Boolean(right.recoveryPending);

function findSymbolTrailAtPosition(
  symbols: readonly import("monaco-editor").languages.DocumentSymbol[],
  line: number,
  column: number,
): BreadcrumbSymbol[] {
  for (const sym of symbols) {
    const r = sym.range;
    if (!r) continue;
    const inRange = line >= r.startLineNumber && line <= r.endLineNumber
      && (line > r.startLineNumber || column >= r.startColumn)
      && (line < r.endLineNumber || column <= r.endColumn);
    if (!inRange) continue;
    const sel = sym.selectionRange ?? r;
    const entry: BreadcrumbSymbol = {
      name: sym.name,
      line: sel.startLineNumber,
      column: sel.startColumn,
      kind: sym.kind,
    };
    const childTrail = sym.children?.length ? findSymbolTrailAtPosition(sym.children, line, column) : [];
    return [entry, ...childTrail];
  }
  return [];
}

export const EditorPanel = ({ chrome = "full" }: { chrome?: "full" | "minimal" } = {}) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const explorerId = useId();
  const editorExplorerOpen = useAppStore((s) => s.editorExplorerOpen);
  const isCodeWorkbench = useAppStore((s) => s.appMode === "code");
  const setEditorExplorerOpen = useAppStore((s) => s.setEditorExplorerOpen);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const appearanceColors = useAppStore((s) => s.appearanceColors);
  const appearanceThemes = useAppStore((s) => s.appearanceThemes);
  const codeTextScale = useAppStore((s) => s.codeTextScale);
  const codeFontBase = useAppStore((s) => s.codeFontBase);
  const textScale = useAppStore((s) => s.textScale);
  const codeFontSize = Number((codeFontBase * codeTextScale).toFixed(12));
  const reducedMotion = useAppStore((s) => s.reducedMotion);
  const predictionUsage = useAppStore((s) => s.inlineCompletionUsage);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const projectIndex = useWorkspaceModelIndex(workingDirectory);
  const editorOpenRequests = useAppStore((s) => s.editorOpenRequests);
  const fileChanges = useAppStore((s) => s.fileChanges);
  const gitChanges = useAppStore((s) => s.gitChanges);
  const gitOverviewInvalidation = useAppStore((s) => s.gitOverviewInvalidation);
  const conversationId = useAppStore((s) => s.conversationId);
  const currentGitBranch = useAppStore((s) => (
    s.workspaceGit?.branch
    || s.conversations.find((item) => item.id === s.conversationId)?.gitBranch
    || ""
  ));
  const globalStatusBarMounted = useWorkbenchStatusStore((s) => s.globalStatusBarMounted);
  const turnDiff = useAppStore((s) => editorTurnDiff(s, s.activeTabPath ?? undefined, s.workingDirectory));
  const setDiffReviewState = useAppStore((s) => s.setDiffReviewState);
  const setRightStackTab = useAppStore((s) => s.setRightStackTab);
  const consumeEditorOpenRequest = useAppStore((s) => s.consumeEditorOpenRequest);
  const panelSlots = useAppStore((s) => s.panelSlots);
  const focusPanel = useAppStore((s) => s.focusPanel);
  const removePanel = useAppStore((s) => s.removePanel);
  const togglePanelMaximized = useAppStore((s) => s.togglePanelMaximized);

  const tabs = useAppStore((s) => s.editorTabs);
  const closedEditorTabs = useAppStore((s) => s.closedEditorTabs);
  const workspaceActiveTabPath = useAppStore((s) => s.activeTabPath);
  const [codeGroups, setCodeGroups] = useState(() => loadEditorGroups(workingDirectory, tabs, tabs.find(tab => editorPathsEqual(tab.path, workspaceActiveTabPath, workingDirectory))?.id ?? null));
  const groupEditors = useRef(new Map<string, import("monaco-editor").editor.IStandaloneCodeEditor>());
  const codeGroupsRef = useRef(codeGroups); codeGroupsRef.current = codeGroups;
  const nextGroupId = useRef(1);
  const groupWorkspace = useRef(workingDirectory);
  const groupRestored = useRef(cachedEditorDrafts(editorWorkspaceKey(workingDirectory)) !== undefined && !tabs.some(tab => tab.recoveryPending));
  const [groupRecoveryVersion, refreshGroupRecovery] = useState(0);
  const lastGroupInput = useRef(workspaceActiveTabPath);
  const primaryGroup = codeGroups.groups.find(group => group.id === "primary");
  const activeTabPath = isCodeWorkbench && codeGroups.groups.length > 1
    ? tabs.find(tab => tab.id === primaryGroup?.active)?.path ?? null : workspaceActiveTabPath;
  const openEditorTab = useAppStore((s) => s.openEditorTab);
  const closeEditorTab = useAppStore((s) => s.closeEditorTab);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const updateTabContent = useAppStore((s) => s.updateTabContent);
  const markTabLoaded = useAppStore((s) => s.markTabLoaded);
  const markTabSaved = useAppStore((s) => s.markTabSaved);
  const markTabExternalChanged = useAppStore((s) => s.markTabExternalChanged);
  const rebindEditorTabOwners = useAppStore((s) => s.rebindEditorTabOwners);
  const shortcutBindings = useAppStore((s) => s.shortcutBindings);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const quickOpenEnabled = capabilityFeatureEnabled(runtimeCapabilities, "global_search", true);
  const quickOpenShortcut = quickOpenEnabled
    ? formatShortcutForDisplay((shortcutBindings.globalSearch ?? []).filter(Boolean))
    : "";

  const statusOverflowId = useId();
  const statusWrapRef = useRef<HTMLDivElement>(null);
  const statusBarRef = useRef<HTMLDivElement>(null);
  const statusOverflowBtnRef = useRef<HTMLButtonElement>(null);
  const [statusBarWidth, setStatusBarWidth] = useState(0);
  const [statusOverflowMinWidth, setStatusOverflowMinWidth] = useState(0);
  const [statusOverflowOpen, setStatusOverflowOpen] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const compactStatus = statusBarWidth > 0
    && (statusBarWidth < 460 || (statusOverflowMinWidth > 0 && statusBarWidth < statusOverflowMinWidth));
  const compactStatusRef = useRef(compactStatus);
  compactStatusRef.current = compactStatus;
  useEffect(() => {
    if (!compactStatus) setStatusOverflowOpen(false);
  }, [compactStatus]);
  useEffect(() => {
    setStatusOverflowMinWidth(0);
  }, [workingDirectory, activeTabPath]);
  useLayoutEffect(() => {
    const el = statusBarRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth || Math.round(el.getBoundingClientRect().width);
      setStatusBarWidth(width);
      if (width <= 0) return;
      if (!compactStatusRef.current) {
        const scrollWidth = el.scrollWidth;
        if (scrollWidth > width + 1) {
          setStatusOverflowMinWidth((prev) => Math.max(prev, Math.ceil(scrollWidth) + 16));
        } else {
          setStatusOverflowMinWidth((prev) => (prev !== 0 ? 0 : prev));
        }
      }
    };
    measure();
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    resizeObserver?.observe(el);
    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
        if (!compactStatusRef.current) measure();
      })
      : null;
    mutationObserver?.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [editorExplorerOpen, activeTabPath, workingDirectory, compactStatus]);
  useEffect(() => {
    if (!statusOverflowOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && (statusWrapRef.current?.contains(target) || target.closest(".mc-select-menu, [role='listbox'], [role='menu']"))) return;
      setStatusOverflowOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const wrap = statusWrapRef.current;
      const target = event.target instanceof Element ? event.target : null;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      if (target?.closest(".mc-select-menu, [role='listbox'], [role='menu']")) return;
      const inWrap = (el: Element | null) => Boolean(el && wrap?.contains(el));
      const inExternalEditable = (el: Element | null) => Boolean(
        el && !inWrap(el)
        && el.closest(".monaco-editor, .agent-edit-editor-host, [data-testid='monaco-editor'], input, textarea, select, [contenteditable='true']"),
      );
      if (!inWrap(target) && (inExternalEditable(target) || inExternalEditable(active))) return;
      event.preventDefault();
      event.stopPropagation();
      setStatusOverflowOpen(false);
      queueMicrotask(() => statusOverflowBtnRef.current?.focus({ preventScroll: true }));
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [statusOverflowOpen]);
  useEffect(() => {
    const currentOwner = workspaceRequestOwner();
    if (!currentOwner || !workspaceRootsEqual(workspaceViewRoot(), workingDirectory)) return;
    const conv = useAppStore.getState().conversations.find((item) => item.id === currentOwner.conversation_id);
    const convRoot = conv?.executionCwd || conv?.worktreePath || conv?.workspaceRoot;
    if (convRoot && !workspaceRootsEqual(convRoot, workingDirectory)) return;
    if (!tabs.some((tab) => !tab.loading && tab.workspaceOwner && tab.workspaceOwner.conversation_id !== ""
      && (tab.workspaceOwner.session_id !== currentOwner.session_id || tab.workspaceOwner.conversation_id !== currentOwner.conversation_id))) {
      return;
    }
    rebindEditorTabOwners(workingDirectory, currentOwner);
  }, [conversationId, workingDirectory, tabs, rebindEditorTabOwners]);

  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const navigation = useMemo(() => new EditorNavigation(), [workingDirectory]);
  const shortcutKeymap = useAppStore(s => s.shortcutKeymap);
  const historyShortcuts = editorHistoryShortcuts(navigator.platform, shortcutBindings, shortcutKeymap);
  const historyBackShortcut = formatShortcutForDisplay(historyShortcuts.back);
  const historyForwardShortcut = formatShortcutForDisplay(historyShortcuts.forward);
  const navigating = useRef(false);
  const [, refreshNavigation] = useState(0);
  useEffect(() => registerTrackedEditModelRenameListener(({ workspaceRoot, oldPath, newPath }) => {
    if (!workspaceRootsEqual(workspaceRoot, workingDirectory)) return;
    navigation.renamePath(oldPath, newPath, workspaceRoot);
    refreshNavigation((version) => version + 1);
  }), [navigation, workingDirectory]);
  const [symbolMode, setSymbolMode] = useState<"file" | "project" | null>(null);
  const [symbolInitialQuery, setSymbolInitialQuery] = useState("");
  const [documentSymbolsState, setDocumentSymbolsState] = useState<import("monaco-editor").languages.DocumentSymbol[]>([]);
  const [compareView, setCompareView] = useState<{
    path: string;
    tabId: string;
    workspaceRoot: string;
    kind: "saved" | "clipboard" | "git-head" | "timeline" | "file-compare";
    title: string;
    original: string;
    modified: string;
    editable?: boolean;
    scmContext?: { scopeKey: string; epoch: number; requestSeq: number };
  } | null>(null);
  const compareRequestSeqRef = useRef(0);
  const gitComparisonEpochRef = useRef(0);
  const gitComparisonAbortRef = useRef<AbortController | null>(null);
  const pendingGitDiffRef = useRef<EditorScmOpenRequest | null>(null);
  const [gitDiffEventEpoch, setGitDiffEventEpoch] = useState(0);
  const pendingFileCompareRef = useRef<{ originalPath: string; modifiedPath: string; workspaceRoot: string } | null>(null);
  const [fileCompareEventEpoch, setFileCompareEventEpoch] = useState(0);
  useEffect(() => {
    let scopeKey = editorScmContextKey();
    const unsubscribe = useAppStore.subscribe(() => {
      const next = editorScmContextKey();
      if (next === scopeKey) return;
      scopeKey = next;
      gitComparisonEpochRef.current += 1;
      gitComparisonAbortRef.current?.abort();
      setCompareView(value => value?.scmContext ? null : value);
    });
    return () => { unsubscribe(); gitComparisonAbortRef.current?.abort(); };
  }, []);
  const [tablePreviewByTabId, setTablePreviewByTabId] = useState<Record<string, boolean>>({});
  const [compilingLatex, setCompilingLatex] = useState(false);
  const latexCompileSeqRef = useRef(0);
  const [latexCompileArtifacts, setLatexCompileArtifacts] = useState<
    Record<
      string,
      {
        compileId: string;
        workspaceRoot: string;
        mainTexRelativePath: string;
        pdfRelativePath: string;
        sourceMap: LatexSourceMap | null;
        compiledContent: string;
        status: "compiling" | "ready" | "error";
      }
    >
  >({});
  const inlineEditSeqRef = useRef(0);
  const [inlineEditSession, setInlineEditSession] = useState<{
    id: number;
    path: string;
    tabId: string;
    workspaceRoot: string;
    conversationId: string | null;
    workspaceOwner: EditorTab["workspaceOwner"];
    editor: MonacoEditorInstance;
    lineLabel: string;
    prefix: string;
    selectedText: string;
    suffix: string;
    range: InlineEditRange;
    modelVersionId?: number;
    anchorTop?: number;
  } | null>(null);
  const [predictionReady, setPredictionReady] = useState(false);
  useLayoutEffect(() => {
    if (!inlineEditSession) return;
    const session = inlineEditSession;
    const unsubscribe = useAppStore.subscribe(state => {
      const tab = state.editorTabs.find(candidate => candidate.id === session.tabId);
      if (!workspaceRootsEqual(state.workingDirectory, session.workspaceRoot) || state.conversationId !== session.conversationId
        || !tab || tab.workspaceOwner !== session.workspaceOwner || !editorPathsEqual(tab.path, session.path, session.workspaceRoot)) setInlineEditSession(null);
    });
    return unsubscribe;
  }, [inlineEditSession]);
  const [conflictIndex, setConflictIndex] = useState(0);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [encodingPicker, setEncodingPicker] = useState<{
    tabId: string; path: string; workspaceRoot: string; conversationId: string | null; owner?: WorkspaceRequestOwner;
  } | null>(null);
  const mergeConflictDecorationsRef = useRef<{ clear: () => void } | null>(null);
  const resolveConflictBlockRef = useRef<(block: MergeConflictBlock, choice: MergeConflictChoice) => void>(() => {});
  useEffect(() => { compareRequestSeqRef.current += 1; setSymbolMode(null); setSymbolInitialQuery(""); setDocumentSymbolsState([]); setCompareView(null); setInlineEditSession(null); setConflictIndex(0); setTimelineOpen(false); }, [workingDirectory, activeTabPath]);
  useEffect(() => { setInlineEditSession(null); }, [conversationId]);
  useEffect(() => {
    const onOpenSymbols = (event: Event) => {
      const detail = (event as CustomEvent<{ mode?: "file" | "project"; query?: string }>).detail;
      if (!useAppStore.getState().workingDirectory) return;
      setSymbolInitialQuery(typeof detail?.query === "string" ? detail.query : "");
      setSymbolMode(detail?.mode === "project" ? "project" : "file");
    };
    window.addEventListener("editor:open-symbols", onOpenSymbols);
    return () => window.removeEventListener("editor:open-symbols", onOpenSymbols);
  }, []);
  useEffect(() => {
    const consumePendingDetail = (detail?: EditorScmOpenRequest) => {
      if (!detail?.path || !detail.owner || Date.now() - detail.timestamp > 30_000
        || !workspaceRootsEqual(detail.workspaceRoot, detail.owner.workspaceRoot)
        || !isWorkspaceGitRefreshCurrent(detail.owner)) return;
      compareRequestSeqRef.current += 1;
      gitComparisonAbortRef.current?.abort();
      pendingGitDiffRef.current = detail;
      setGitDiffEventEpoch((epoch) => epoch + 1);
    };
    const pendingWindow = window as EditorScmRequestWindow;
    const pending = pendingWindow.__minicodePendingGitDiff;
    delete pendingWindow.__minicodePendingGitDiff;
    consumePendingDetail(pending);
    const onOpenGitDiff = (event: Event) => {
      const detail = (event as CustomEvent<EditorScmOpenRequest>).detail;
      if (pendingWindow.__minicodePendingGitDiff === detail) {
        delete pendingWindow.__minicodePendingGitDiff;
      }
      consumePendingDetail(detail);
    };
    window.addEventListener("editor:open-git-diff", onOpenGitDiff);
    return () => window.removeEventListener("editor:open-git-diff", onOpenGitDiff);
  }, []);
  useEffect(() => {
    const consumePendingCompare = (detail?: {
      originalPath?: string;
      modifiedPath?: string;
      workspaceRoot?: string;
      timestamp?: number;
    } | null) => {
      if (!detail?.originalPath || !detail?.modifiedPath) return false;
      if (typeof detail.timestamp === "number" && Date.now() - detail.timestamp > 30_000) return false;
      const targetRoot = detail.workspaceRoot || useAppStore.getState().workingDirectory;
      if (!targetRoot || !workspaceRootsEqual(targetRoot, workingDirectory)) return false;
      pendingFileCompareRef.current = {
        originalPath: detail.originalPath,
        modifiedPath: detail.modifiedPath,
        workspaceRoot: targetRoot,
      };
      setFileCompareEventEpoch((epoch) => epoch + 1);
      return true;
    };
    const pendingWindow = window as unknown as {
      __minicodePendingFileCompare?: {
        originalPath?: string;
        modifiedPath?: string;
        workspaceRoot?: string;
        timestamp?: number;
      };
    };
    if (pendingWindow.__minicodePendingFileCompare && consumePendingCompare(pendingWindow.__minicodePendingFileCompare)) {
      delete pendingWindow.__minicodePendingFileCompare;
    }
    const onCompareFiles = (event: Event) => {
      const detail = (event as CustomEvent<{
        originalPath?: string;
        modifiedPath?: string;
        workspaceRoot?: string;
        timestamp?: number;
      }>).detail;
      if (consumePendingCompare(detail) && pendingWindow.__minicodePendingFileCompare?.modifiedPath === detail?.modifiedPath) {
        delete pendingWindow.__minicodePendingFileCompare;
      }
    };
    window.addEventListener("editor:compare-files", onCompareFiles);
    return () => window.removeEventListener("editor:compare-files", onCompareFiles);
  }, [workingDirectory]);
  const navigateHistory = (direction: number) => {
    const location = navigation.go(direction);
    if (!location) return;
    navigating.current = true;
    useAppStore.getState().openEditorFile(location.path, undefined, { ...location, exact: true });
    refreshNavigation((version) => version + 1);
  };
  const [editorSelection, setEditorSelection] = useState({ modelPath: "", hasText: false, count: 0, characters: 0 });
  const refreshSelectionStatusRef = useRef<(() => void) | null>(null);
  const savingPathsRef = useRef(new Map<string, Promise<SaveResult>>());
  const queuedSaveMetaRef = useRef(new Map<string, { workspace: string; announce: boolean }>());
  const queuedSavePromiseRef = useRef(new Map<string, Promise<SaveResult>>());
  const pendingSaveWatchRef = useRef(new Map<string, {
    tab: EditorTab; workspace: string; owner?: WorkspaceRequestOwner; epoch: number; conversationId: string | null;
  }>());
  const [saveStatus, setSaveStatus] = useState<"idle" | "saved" | "error">("idle");
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; path: string; workspaceRoot: string; groupId?: string } | null>(null);
  const [overflowMenuAnchor, setOverflowMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [splitState, setSplitState] = useState<EditorSplitState>(INITIAL_EDITOR_SPLIT_STATE);
  const preferences = useAppStore((state) => state.workbenchPreferences);
  useEffect(() => {
    let cancelled = false;
    void waitEditorDraftRecovery().then(() => { if (!cancelled) refreshGroupRecovery(version => version + 1); }, () => {});
    return () => { cancelled = true; };
  }, [workingDirectory]);
  useLayoutEffect(() => {
    if (!isCodeWorkbench) return;
    if (groupWorkspace.current !== workingDirectory) {
      groupWorkspace.current = workingDirectory;
      groupRestored.current = false;
      lastGroupInput.current = workspaceActiveTabPath;
      groupEditors.current.clear();
    }
    if (!groupRestored.current) {
      if (cachedEditorDrafts(editorWorkspaceKey(workingDirectory)) === undefined || tabs.some(tab => tab.recoveryPending)) return;
      groupRestored.current = true;
      const restored = loadEditorGroups(workingDirectory, tabs, tabs.find(tab => editorPathsEqual(tab.path, workspaceActiveTabPath, workingDirectory))?.id ?? null);
      const next = preferences.previewTabs ? restored : pinPreviewGroupInputs(restored);
      codeGroupsRef.current = next;
      setCodeGroups(next);
      return;
    }
    const changed = lastGroupInput.current !== workspaceActiveTabPath;
    lastGroupInput.current = workspaceActiveTabPath;
    setCodeGroups(previous => {
      let next = reconcileEditorGroups(previous, tabs);
      for (const tab of tabs) if (!inputGroupCount(next, tab.id)) {
        const target = resolveGroupForOpen(next, tab.id);
        next = target.state;
        const previousActive = next.groups.find(group => group.id === target.groupId)?.active;
        const previousMru = next.groups.find(group => group.id === target.groupId)?.mru;
        next = selectGroupInput(next, target.groupId, tab, tabs, !tab.preview || !preferences.previewTabs);
        if (previousActive && !editorPathsEqual(tab.path, workspaceActiveTabPath, workingDirectory)) {
          next = { ...next, groups: next.groups.map(group => group.id === next.activeGroup
            ? { ...group, active: previousActive, mru: previousMru ?? group.mru } : group) };
        }
      }
      const active = tabs.find(tab => editorPathsEqual(tab.path, workspaceActiveTabPath, workingDirectory));
      if (active && changed) { const target = resolveGroupForOpen(next, active.id); next = selectGroupInput(target.state, target.groupId, active, tabs, !active.preview || !preferences.previewTabs); }
      return next;
    });
  }, [tabs, workspaceActiveTabPath, workingDirectory, isCodeWorkbench, groupRecoveryVersion, preferences.previewTabs]);
  const previousPreviewEnabled = useRef(preferences.previewTabs);
  useLayoutEffect(() => {
    const disabled = previousPreviewEnabled.current && !preferences.previewTabs;
    previousPreviewEnabled.current = preferences.previewTabs;
    if (!isCodeWorkbench || !disabled) return;
    const next = pinPreviewGroupInputs(codeGroupsRef.current);
    codeGroupsRef.current = next; setCodeGroups(next);
    for (const tab of useAppStore.getState().editorTabs) if (tab.preview) useAppStore.getState().keepEditorTab(tab.path);
  }, [isCodeWorkbench, preferences.previewTabs]);
  const groupInputIdentities = JSON.stringify(tabs.map(tab => [tab.id, tab.path]));
  useEffect(() => {
    if (!isCodeWorkbench || !groupRestored.current || groupWorkspace.current !== workingDirectory || codeGroupsRef.current !== codeGroups) return;
    persistEditorGroups(workingDirectory, codeGroups, tabs);
  }, [codeGroups, groupInputIdentities, workingDirectory, isCodeWorkbench, groupRecoveryVersion]);
  const activateCodeGroup = (groupId: string) => {
    const previous = codeGroupsRef.current;
    if (previous.activeGroup !== groupId) {
      // Store previews are file-scoped; retain a background group's input before
      // the next open request runs the ordinary preview replacement policy.
      for (const input of previous.groups.find(group => group.id === previous.activeGroup)?.inputs ?? []) {
        const tab = useAppStore.getState().editorTabs.find(tab => tab.id === input.tabId);
        if (tab?.preview) useAppStore.getState().keepEditorTab(tab.path);
      }
    }
    const group = previous.groups.find(group => group.id === groupId);
    if (!group || previous.activeGroup === groupId) return;
    codeGroupsRef.current = activateEditorGroup(previous, groupId);
    setCodeGroups(codeGroupsRef.current);
    const tab = useAppStore.getState().editorTabs.find(tab => tab.id === group.active);
    if (tab) { lastGroupInput.current = tab.path; setActiveTab(tab.path); }
  };
  const keepCodeGroupInput = (groupId: string, tabId: string, sticky?: boolean) => {
    const state = codeGroupsRef.current;
    const input = state.groups.find(group => group.id === groupId)?.inputs.find(input => input.tabId === tabId);
    if (!input) return;
    const next = pinGroupInput(state, groupId, tabId, sticky ?? input.sticky);
    codeGroupsRef.current = next;
    setCodeGroups(next);
    const tab = useAppStore.getState().editorTabs.find(tab => tab.id === tabId);
    if (tab) useAppStore.getState().keepEditorTab(tab.path);
  };
  const splitCodeGroup = (groupId = codeGroupsRef.current.activeGroup, direction: "right" | "down" = "right") => {
    const previous = codeGroupsRef.current;
    nextGroupId.current = Math.max(nextGroupId.current, ...previous.groups.map(group => Number(/^group-(\d+)$/.exec(group.id)?.[1] ?? 1)));
    const id = `group-${++nextGroupId.current}`;
    for (const input of previous.groups.find(group => group.id === groupId)?.inputs ?? []) {
      const tab = useAppStore.getState().editorTabs.find(tab => tab.id === input.tabId);
      if (tab?.preview) useAppStore.getState().keepEditorTab(tab.path);
    }
    const next = splitEditorGroup(previous, groupId, id, direction);
    codeGroupsRef.current = next;
    setCodeGroups(next);
  };
  const primaryGroupTabs = isCodeWorkbench && primaryGroup ? primaryGroup.inputs.map(input => tabs.find(tab => tab.id === input.tabId)).filter((tab): tab is EditorTab => Boolean(tab)) : tabs;
  const [draggingSplitSash, setDraggingSplitSash] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const [splitContainerWidth, setSplitContainerWidth] = useState(0);
  const splitSashCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    splitSashCleanupRef.current?.();
    splitSashCleanupRef.current = null;
  }, []);
  useLayoutEffect(() => {
    const el = splitContainerRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth || Math.round(el.getBoundingClientRect().width);
      setSplitContainerWidth((prev) => (prev === width ? prev : width));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [workingDirectory, editorExplorerOpen, tabs.length, Boolean(splitState.secondaryPath)]);
  // Align right split-pane dirty indicator ("file.ts •") with left tab bar convention.
  const tabListRef = useRef<HTMLDivElement>(null);
  const [tabOverflow, setTabOverflow] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const syncTabOverflow = useCallback(() => {
    const el = tabListRef.current;
    if (!el) {
      setTabOverflow((prev) => (prev.left || prev.right ? { left: false, right: false } : prev));
      return;
    }
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setTabOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  useEffect(() => {
    syncTabOverflow();
    const el = tabListRef.current;
    if (!el) return;
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncTabOverflow) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [tabs.length, syncTabOverflow]);
  const tabDirHints = useMemo(() => {
    const groups = new Map<string, Array<{ id: string; parts: string[] }>>();
    for (const tab of tabs) {
      const display = toWorkspaceDisplayPath(tab.path, workingDirectory).replace(/\\/g, "/");
      const parts = display.split("/").filter(Boolean);
      const name = parts[parts.length - 1] ?? basename(tab.path);
      const list = groups.get(name) ?? [];
      list.push({ id: tab.id, parts: parts.slice(0, -1) });
      groups.set(name, list);
    }
    const hints = new Map<string, string>();
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      for (const entry of list) {
        if (entry.parts.length === 0) continue;
        let depth = 1;
        while (depth < entry.parts.length) {
          const candidate = entry.parts.slice(-depth).join("/");
          const unique = list.every((other) => other.id === entry.id || other.parts.slice(-depth).join("/") !== candidate);
          if (unique) break;
          depth += 1;
        }
        hints.set(entry.id, entry.parts.slice(-depth).join("/"));
      }
    }
    return hints;
  }, [tabs, workingDirectory]);
  const pendingCloseTabsRef = useRef(new Map<string, Promise<boolean>>());
  const pendingHardRevertsRef = useRef(new Map<string, Promise<boolean>>());
  const draggedTabRef = useRef<{ id: string; workspaceRoot: string; groupId?: string } | null>(null);
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
  const [tabDropIndex, setTabDropIndex] = useState<number | null>(null);
  const [codeTabDrop, setCodeTabDrop] = useState<{ groupId: string; index: number } | null>(null);
  const transferredGroupViews = useRef(new Map<string, { tabId: string; viewState: unknown }>());
  const finishTabDrag = () => {
    draggedTabRef.current = null;
    setDraggedTabId(null);
    setTabDropIndex(null);
    setCodeTabDrop(null);
  };
  useEffect(() => { finishTabDrag(); transferredGroupViews.current.clear(); }, [workingDirectory]);
  const tabDropPosition = (clientX: number, list = tabListRef.current, groupId = "primary") => {
    const dragged = draggedTabRef.current;
    const state = useAppStore.getState();
    if (!dragged || !workspaceRootsEqual(dragged.workspaceRoot, state.workingDirectory)) return null;
    const fromIndex = isCodeWorkbench
      ? codeGroupsRef.current.groups.find(group => group.id === dragged.groupId)?.inputs.findIndex(input => input.tabId === dragged.id) ?? -1
      : state.editorTabs.findIndex((tab) => tab.id === dragged.id);
    if (fromIndex < 0 || !list || (isCodeWorkbench && !codeGroupsRef.current.groups.some(group => group.id === groupId))) return null;
    const rows = [...list.querySelectorAll<HTMLElement>(".editor-tab")];
    const beforeIndex = rows.findIndex((row) => {
      const rect = row.getBoundingClientRect();
      return clientX < rect.left + rect.width / 2;
    });
    const insertionIndex = beforeIndex < 0 ? rows.length : beforeIndex;
    if (isCodeWorkbench) {
      const sameGroup = dragged.groupId === groupId;
      const targetIndex = insertionIndex - (sameGroup && fromIndex < insertionIndex ? 1 : 0);
      return { dragged, targetIndex, indicatorIndex: insertionIndex };
    }
    const pinnedCount = state.editorTabs.filter((tab) => tab.pinned).length;
    const pinned = state.editorTabs[fromIndex].pinned;
    const firstIndex = pinned ? 0 : pinnedCount;
    const lastIndex = pinned ? pinnedCount - 1 : state.editorTabs.length - 1;
    const targetIndex = Math.max(firstIndex, Math.min(lastIndex, insertionIndex - (fromIndex < insertionIndex ? 1 : 0)));
    return { dragged, targetIndex, indicatorIndex: targetIndex >= fromIndex ? targetIndex + 1 : targetIndex };
  };
  const startTabDrag = (event: DragEvent<HTMLDivElement>, tab: EditorTab, groupId?: string) => {
    if ((event.target as Element).closest(".editor-tab-close")) { event.preventDefault(); return; }
    draggedTabRef.current = { id: tab.id, workspaceRoot: workingDirectory, groupId };
    setDraggedTabId(tab.id);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-minicode-editor-tab", tab.id);
    event.dataTransfer.setData("text/plain", toWorkspaceDisplayPath(tab.path, workingDirectory));
  };
  const dragOverGroup = (event: DragEvent<HTMLDivElement>, groupId = "primary") => {
    const position = tabDropPosition(event.clientX, event.currentTarget, groupId);
    if (!position) return;
    event.preventDefault(); event.dataTransfer.dropEffect = "move";
    if (isCodeWorkbench) setCodeTabDrop(previous => previous?.groupId === groupId && previous.index === position.indicatorIndex ? previous : { groupId, index: position.indicatorIndex });
    else setTabDropIndex(position.indicatorIndex);
    const list = event.currentTarget; const rect = list.getBoundingClientRect();
    if (event.clientX < rect.left + 24) list.scrollLeft -= 12;
    else if (event.clientX > rect.right - 24) list.scrollLeft += 12;
  };
  const leaveGroupDrag = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) { setTabDropIndex(null); setCodeTabDrop(null); }
  };
  const editorRef = useRef<MonacoEditorInstance | null>(null);
  const restoreTransferredGroupView = (groupId: string, editor: MonacoEditorInstance) => {
    const pending = transferredGroupViews.current.get(groupId);
    if (!pending) return;
    const tab = useAppStore.getState().editorTabs.find(tab => tab.id === pending.tabId);
    const model = editor.getModel(); const resource = model?.uri.path?.replace(/^\/(?=[A-Za-z]:\/)/, "");
    if (!tab || !model || !(editorPathsEqual(resource, tab.path, workingDirectory) || isMarkdownPath(tab.path) && resource === `/${tab.id}`)) return;
    transferredGroupViews.current.delete(groupId);
    queueMicrotask(() => {
      if (editor.getModel()?.uri.path !== model.uri.path) return;
      if (pending.viewState) editor.restoreViewState?.(pending.viewState);
      editor.focus();
    });
  };
  const dropGroupTab = (event: DragEvent<HTMLDivElement>, groupId = "primary") => {
    const position = tabDropPosition(event.clientX, event.currentTarget, groupId);
    if (!position) return;
    event.preventDefault();
    if (isCodeWorkbench && position.dragged.groupId) {
      const previous = codeGroupsRef.current;
      const source = previous.groups.find(group => group.id === position.dragged.groupId)!;
      const sourceEditor = source.id === "primary" ? editorRef.current : groupEditors.current.get(source.id);
      const viewState = source.active === position.dragged.id ? sourceEditor?.saveViewState?.() : undefined;
      const moved = moveGroupInput(previous, source.id, groupId, position.dragged.id, position.targetIndex);
      const next = source.id === groupId && moved.activeGroup !== groupId ? { ...moved, activeGroup: groupId } : moved;
      codeGroupsRef.current = next; setCodeGroups(next);
      const targetId = source.id === groupId ? groupId : next.activeGroup;
      const target = next.groups.find(group => group.id === targetId);
      const currentTab = useAppStore.getState().editorTabs.find(tab => tab.id === target?.active);
      if (source.id !== groupId) transferredGroupViews.current.set(targetId, { tabId: position.dragged.id, viewState });
      const tab = useAppStore.getState().editorTabs.find(tab => tab.id === position.dragged.id);
      if (tab && moved !== previous) useAppStore.getState().keepEditorTab(tab.path);
      if (currentTab) { lastGroupInput.current = currentTab.path; setActiveTab(currentTab.path); }
      const targetEditor = targetId === "primary" ? editorRef.current : groupEditors.current.get(targetId);
      if (targetEditor) restoreTransferredGroupView(targetId, targetEditor as unknown as MonacoEditorInstance);
    } else useAppStore.getState().moveEditorTab(position.dragged.id, position.targetIndex, position.dragged.workspaceRoot);
    finishTabDrag();
  };
  useLayoutEffect(() => { if (isCodeWorkbench && editorRef.current) restoreTransferredGroupView("primary", editorRef.current); });
  const persistReadingPositionRef = useRef(() => {});
  useEffect(() => {
    const persist = () => persistReadingPositionRef.current();
    window.addEventListener("pagehide", persist);
    return () => window.removeEventListener("pagehide", persist);
  }, []);
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null);
  const secondaryEditorRef = useRef<import("monaco-editor").editor.IStandaloneCodeEditor | null>(null);
  const monacoOpenerRef = useRef<{ dispose: () => void } | null>(null);
  const monacoUndoServiceRef = useRef<MonacoUndoService | null>(null);
  const monacoModelPaths = useRef(new Map<string, string>());
  const trackedMonacoModelsRef = useRef(new Map<string, { path: string; workspace: string; readOnly: boolean }>());
  const projectIndexRef = useRef(projectIndex);
  projectIndexRef.current = projectIndex;
  const pendingModelRename = useRef<{
    original: import("monaco-editor").editor.ITextModel;
    renamed: import("monaco-editor").editor.ITextModel;
    viewState: unknown;
  } | null>(null);
  const codeWordWrap = preferences.wordWrap;
  const [markdownWordWrapOverrides, setMarkdownWordWrapOverrides] = useState<Record<string, boolean>>({});
  const minimap = preferences.minimap;
  const setWordWrap = (change: (value: boolean) => boolean) => useAppStore.getState().setWorkbenchPreferences({ wordWrap: change(codeWordWrap) });
  const setMinimap = (change: (value: boolean) => boolean) => useAppStore.getState().setWorkbenchPreferences({ minimap: change(minimap) });
  const markdownSessions = useRef(new Map<string, MarkdownEditorSession>());
  useEffect(() => {
    const openTabIds = new Set(tabs.map((tab) => tab.id));
    for (const id of [...markdownSessions.current.keys()]) {
      if (!openTabIds.has(id)) markdownSessions.current.delete(id);
    }
    setMarkdownWordWrapOverrides((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => openTabIds.has(id))) return prev;
      const next: Record<string, boolean> = {};
      for (const id of keys) {
        if (openTabIds.has(id)) next[id] = prev[id];
      }
      return next;
    });
  }, [tabs, workingDirectory]);
  const [markdownSplitPreview, setMarkdownSplitPreview] = useState(false);
  useLayoutEffect(() => {
    const container = splitContainerRef.current;
    if (!container) return;
    const normalizeSplitDirtyLabels = () => {
      const labels = container.querySelectorAll<HTMLElement>(".mc-editor-split-header .mc-select-trigger-label");
      for (const label of labels) {
        const text = label.textContent ?? "";
        if (text.startsWith("• ")) {
          label.textContent = `${text.slice(2)} •`;
        }
      }
    };
    normalizeSplitDirtyLabels();
    if (typeof MutationObserver === "undefined") return;
    const mo = new MutationObserver(normalizeSplitDirtyLabels);
    mo.observe(container, { childList: true, subtree: true, characterData: true });
    return () => mo.disconnect();
  }, [splitState.secondaryPath, tabs]);
  const markdownSplitScrollRef = useRef<HTMLDivElement>(null);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [problemsSummary, setProblemsSummary] = useState({ errors: 0, warnings: 0, activeErrors: 0, activeWarnings: 0 });
  const [tabDiagnosticCounts, setTabDiagnosticCounts] = useState<Record<string, { errors: number; warnings: number }>>({});
  const workspaceDiagnosticCounts = useWorkspaceDiagnosticCounts(workingDirectory);
  const [bufferFormat, setBufferFormat] = useState<{ insertSpaces: boolean; tabSize: number; eol: "LF" | "CRLF" }>({
    insertSpaces: preferences.insertSpaces,
    tabSize: preferences.tabSize,
    eol: "LF",
  });
  const manualIndentOverridesRef = useRef(new Map<string, { insertSpaces: boolean; tabSize: number }>());
  useEffect(() => {
    if (manualIndentOverridesRef.current.size === 0) return;
    const openIds = new Set(tabs.map((tab) => tab.id));
    for (const id of manualIndentOverridesRef.current.keys()) {
      if (!openIds.has(id)) manualIndentOverridesRef.current.delete(id);
    }
  }, [tabs]);
  useEffect(() => {
    const monaco = monacoRef.current;
    let disposed = false;
    let scanTimer: number | null = null;
    let scanSeq = 0;

    const applyMarkerItems = (items: WorkspaceProblem[], publish: boolean) => {
      let errors = 0;
      let warnings = 0;
      let activeErrors = 0;
      let activeWarnings = 0;
      const byFileKey = new Map<string, { errors: number; warnings: number }>();
      for (const item of items) {
        const isError = item.severity === "error";
        const isWarning = item.severity === "warning";
        if (!isError && !isWarning) continue;
        if (isError) errors += 1;
        else warnings += 1;
        const normalizedPath = normalizeWorkspacePath(item.path);
        const fileKey = editorPathComparisonKey(normalizedPath, workingDirectory);
        if (fileKey) {
          const existing = byFileKey.get(fileKey);
          if (existing) {
            if (isError) existing.errors += 1;
            else existing.warnings += 1;
          } else {
            byFileKey.set(fileKey, { errors: isError ? 1 : 0, warnings: isError ? 0 : 1 });
          }
        }
        if (activeTabPath && editorPathsEqual(normalizedPath, activeTabPath, workingDirectory)) {
          if (isError) activeErrors += 1;
          else activeWarnings += 1;
        }
      }
      const nextByKey: Record<string, { errors: number; warnings: number }> = {};
      for (const [key, value] of byFileKey.entries()) {
        nextByKey[key] = value;
      }
      if (publish && workingDirectory) {
        publishWorkspaceDiagnosticCounts(workingDirectory, items);
      }
      setTabDiagnosticCounts((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(nextByKey);
        if (
          prevKeys.length === nextKeys.length
          && nextKeys.every((key) => prev[key]?.errors === nextByKey[key].errors && prev[key]?.warnings === nextByKey[key].warnings)
        ) {
          return prev;
        }
        return nextByKey;
      });
      setProblemsSummary((prev) => (
        prev.errors === errors && prev.warnings === warnings
        && prev.activeErrors === activeErrors && prev.activeWarnings === activeWarnings
          ? prev
          : { errors, warnings, activeErrors, activeWarnings }
      ));
    };

    const collectMarkerProblems = (): WorkspaceProblem[] => {
      if (!monaco?.editor?.getModelMarkers || !monaco?.MarkerSeverity || !workingDirectory) return [];
      const markers = monaco.editor.getModelMarkers({}) ?? [];
      const collected: WorkspaceProblem[] = [];
      for (let i = 0; i < markers.length; i += 1) {
        const marker = markers[i];
        if (marker.resource?.scheme !== "file" || !marker.resource?.fsPath) continue;
        if (!workspacePathWithin(marker.resource.fsPath, workingDirectory) || isDependencyIndexPath(marker.resource.fsPath)) continue;
        const isError = marker.severity === monaco.MarkerSeverity.Error;
        const isWarning = marker.severity === monaco.MarkerSeverity.Warning;
        if (!isError && !isWarning) continue;
        const normalizedPath = normalizeWorkspacePath(marker.resource.fsPath);
        collected.push({
          id: `${marker.owner}:${marker.resource.toString()}:${marker.startLineNumber}:${marker.startColumn}:${i}`,
          path: normalizedPath,
          uri: marker.resource.toString(),
          severity: isError ? "error" : "warning",
          source: marker.source || marker.owner,
          message: marker.message,
          range: {
            startLineNumber: marker.startLineNumber,
            startColumn: marker.startColumn,
            endLineNumber: marker.endLineNumber,
            endColumn: marker.endColumn,
          },
          modelVersion: 0,
          workerDiagnostic: false,
          start: 0,
          length: 0,
        });
      }
      return collected;
    };

    const scheduleWorkspaceScan = () => {
      if (
        !monaco
        || !workingDirectory
        || typeof monaco.editor?.getModels !== "function"
        || (projectIndex.status.phase !== "ready" && projectIndex.status.phase !== "partial")
      ) {
        return;
      }
      if (scanTimer !== null) window.clearTimeout(scanTimer);
      const currentSeq = ++scanSeq;
      scanTimer = window.setTimeout(() => {
        scanTimer = null;
        if (disposed || currentSeq !== scanSeq) return;
        const sources = projectIndexRef.current.sourceFiles();
        void collectWorkspaceProblems(monaco, workingDirectory, sources)
          .then((problems) => {
            if (disposed || currentSeq !== scanSeq || !workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) return;
            applyMarkerItems(problems, true);
          })
          .catch(() => {
            // Keep marker-based diagnostics intact if TypeScript worker is unavailable.
          });
      }, 240);
    };

    const compute = () => {
      if (!monaco?.editor?.getModelMarkers || !monaco?.MarkerSeverity || !workingDirectory) {
        setProblemsSummary((prev) => (prev.errors === 0 && prev.warnings === 0 && prev.activeErrors === 0 && prev.activeWarnings === 0
          ? prev
          : { errors: 0, warnings: 0, activeErrors: 0, activeWarnings: 0 }));
        setTabDiagnosticCounts((prev) => (Object.keys(prev).length === 0 ? prev : {}));
        return;
      }
      const markerItems = collectMarkerProblems();
      const canScanWorkspace = projectIndex.status.phase === "ready" || projectIndex.status.phase === "partial";
      applyMarkerItems(markerItems, markerItems.length > 0 || !canScanWorkspace);
      if (canScanWorkspace) {
        scheduleWorkspaceScan();
      }
    };

    compute();
    const subscription = monaco?.editor?.onDidChangeMarkers?.(() => compute());
    return () => {
      disposed = true;
      if (scanTimer !== null) window.clearTimeout(scanTimer);
      subscription?.dispose?.();
    };
  }, [workingDirectory, activeTabPath, editorEpoch, projectIndex.status.phase, projectIndex.status.sourceCount]);
  const pendingRevealRef = useRef<PendingEditorTarget | null>(null);
  useEffect(() => () => {
    pendingRevealRef.current = null;
    navigating.current = false;
  }, [workingDirectory, conversationId]);
  const loadEpochRef = useRef(new Map<string, number>());
  const loadingTabsRef = useRef(new Map<string, { tab: EditorTab; workspace: string }>());
  const openingRequestsRef = useRef(new WeakSet<EditorOpenRequest>());

  const pendingSaveWatchMatches = (pending: NonNullable<ReturnType<typeof pendingSaveWatchRef.current.get>>, tab: EditorTab) => {
    const expectedOwner = editorPathsEqual(pending.tab.path, tab.path, pending.workspace)
      ? pending.owner
      : renameWorkspaceOwner(pending.owner, normalizeEditorPath(pending.tab.path, pending.workspace), normalizeEditorPath(tab.path, pending.workspace));
    return editorScmOwnerKey(expectedOwner) === editorScmOwnerKey(resolveEditorWorkspaceOwner(tab.workspaceOwner, tab.path, pending.workspace));
  };
  const queueSaveWatchReconcile = (tab: EditorTab, workspace: string) => {
    pendingSaveWatchRef.current.set(tab.id, {
      tab, workspace, owner: resolveEditorWorkspaceOwner(tab.workspaceOwner, tab.path, workspace),
      epoch: loadEpochRef.current.get(tab.id) ?? 0, conversationId: useAppStore.getState().conversationId,
    });
  };
  useLayoutEffect(() => {
    // Invalidate a deferred event synchronously, including an owner/root A → B → A
    // transition that React could otherwise batch into a single render.
    const unsubscribe = useAppStore.subscribe((state) => {
      for (const [id, pending] of pendingSaveWatchRef.current) {
        const tab = state.editorTabs.find(candidate => candidate.id === id);
        if (!workspaceRootsEqual(state.workingDirectory, pending.workspace)
          || state.conversationId !== pending.conversationId || !tab || !pendingSaveWatchMatches(pending, tab)) {
          pendingSaveWatchRef.current.delete(id);
        }
      }
    });
    return () => { unsubscribe(); pendingSaveWatchRef.current.clear(); };
  }, []);

  const prevTabPathsByIdRef = useRef<Map<string, string>>(new Map());
  const splitSecondaryPathRef = useRef<string | null>(null);
  splitSecondaryPathRef.current = splitState.secondaryPath;

  useEffect(() => {
    prevTabPathsByIdRef.current = new Map();
    setSplitState(INITIAL_EDITOR_SPLIT_STATE);
  }, [workingDirectory]);

  useEffect(() => {
    const prevById = prevTabPathsByIdRef.current;
    const renames: Array<[string, string]> = [];
    const nextById = new Map<string, string>();
    for (const tab of tabs) {
      nextById.set(tab.id, tab.path);
      const oldPath = prevById.get(tab.id);
      if (oldPath && !editorPathsEqual(oldPath, tab.path, workingDirectory)) {
        renames.push([oldPath, tab.path]);
      }
    }
    prevTabPathsByIdRef.current = nextById;
    setSplitState((prev) => {
      let next = prev;
      for (const [oldPath, newPath] of renames) {
        next = renameSplitGroupPath(next, oldPath, newPath, workingDirectory);
      }
      return syncSplitStateWithTabs(next, tabs, activeTabPath, workingDirectory);
    });
  }, [tabs, activeTabPath, workingDirectory]);

  const secondaryTab = useMemo(
    () => (splitState.secondaryPath
      ? tabs.find((tab) => editorPathsEqual(tab.path, splitState.secondaryPath, workingDirectory)) ?? null
      : null),
    [splitState.secondaryPath, tabs, workingDirectory],
  );

  const toggleSplitEditor = () => {
    if (isCodeWorkbench) { splitCodeGroup(); return; }
    setSplitState((prev) => {
      if (prev.secondaryPath) return closeSecondaryGroup();
      if (!activeTab) return prev;
      const otherTab = tabs.find((tab) => !editorPathsEqual(tab.path, activeTab.path, workingDirectory));
      return openInSecondaryGroup(prev, (otherTab ?? activeTab).path, workingDirectory);
    });
  };

  const activeTab = tabs.find((tab) => editorPathsEqual(tab.path, activeTabPath, workingDirectory)) ?? null;
  const markdownScopeId = useMemo(
    () => `editor-markdown-${Math.abs(editorPathComparisonKey(activeTab?.path ?? "markdown", workingDirectory).split("").reduce((hash, char) => ((hash * 31) + char.charCodeAt(0)) | 0, 0))}`,
    [activeTab?.path, workingDirectory],
  );
  const markdownHeadingId = useMemo(
    () => createMarkdownHeadingIdAssigner(markdownScopeId),
    [markdownScopeId],
  );
  markdownHeadingId.reset();
  const editorSlot = panelSlots.find((slot) => slot.kind === "editor");
  const editorSlotId = editorSlot?.id ?? "editor";
  const chatSlot = panelSlots.find((slot) => slot.kind === "chat");
  const dirty = activeTab ? !activeTab.readOnly && editorTabHasChanges(activeTab) : false;
  const language = activeTab?.language ?? guessLanguage(activeTabPath ?? "");
  const monacoTheme = miniCodeMonacoThemeName(resolvedTheme);
  const canRenderMarkdown = Boolean(activeTab && isMarkdownPath(activeTab.path) && !activeTab.loading && !activeTab.error && !activeTab.largeFile);
  const activeDelimitedKind = activeTab ? isDelimitedTablePath(activeTab.path) : null;
  const canPreviewDelimitedTable = Boolean(!isCodeWorkbench && activeTab && activeDelimitedKind && !activeTab.loading && !activeTab.error && !activeTab.largeFile);
  const showingDelimitedTablePreview = Boolean(canPreviewDelimitedTable && activeTab && tablePreviewByTabId[activeTab.id]);
  useEffect(() => {
    const pending = pendingGitDiffRef.current;
    if (!pending) return;
    if (!isWorkspaceGitRefreshCurrent(pending.owner)) {
      pendingGitDiffRef.current = null;
      return;
    }
    if (!activeTab || activeTab.loading || !workspaceRootsEqual(pending.workspaceRoot, workingDirectory)
      || !editorPathsEqual(pending.path, activeTab.path, workingDirectory)) return;
    pendingGitDiffRef.current = null;
    const relativePath = toWorkspaceRelativePath(activeTab.path, workingDirectory);
    const targetTabId = activeTab.id;
    const targetPath = activeTab.path;
    const targetRoot = workingDirectory;
    const owner = resolveEditorWorkspaceOwner(activeTab.workspaceOwner, targetPath, targetRoot);
    const scopeKey = editorScmContextKey();
    const epoch = gitComparisonEpochRef.current;
    const requestSeq = ++compareRequestSeqRef.current;
    const controller = new AbortController();
    gitComparisonAbortRef.current?.abort();
    gitComparisonAbortRef.current = controller;
    const isCurrent = () => !controller.signal.aborted && compareRequestSeqRef.current === requestSeq
      && gitComparisonEpochRef.current === epoch && editorScmContextKey() === scopeKey
      && isWorkspaceGitRefreshCurrent(pending.owner);
    const openDiff = (result: Awaited<ReturnType<typeof readEditorScmComparison>>) => {
      if (!isCurrent()) return;
      const current = useAppStore.getState();
      if (!workspaceRootsEqual(current.workingDirectory, targetRoot)) return;
      const latestTab = current.editorTabs.find((tab) => tab.id === targetTabId && editorPathsEqual(tab.path, targetPath, targetRoot));
      if (!latestTab) return;
      setCompareView({
        path: latestTab.path,
        tabId: latestTab.id,
        workspaceRoot: targetRoot,
        kind: "git-head",
        title: `${basename(latestTab.path)} · ${pending.section === "staged" ? tr("已暂存") : tr("未暂存")}`,
        original: result.original,
        modified: result.modified ?? latestTab.content,
        editable: result.editable && !latestTab.readOnly && !latestTab.error,
        scmContext: { scopeKey, epoch, requestSeq },
      });
    };
    if (!relativePath) {
      pushToast(tr("无法定位文件：{v0}", { v0: targetPath }), "error", 3000);
      return;
    }
    void readEditorScmComparison(relativePath, targetRoot, pending.section, owner,
      activeTab.diskEncoding ?? activeTab.encoding, controller.signal)
      .then(openDiff)
      .catch(error => { if (isCurrent()) pushToast(errorMessage(tr, error), "error", 3000); });
  }, [activeTab, workingDirectory, conversationId, gitDiffEventEpoch, tr]);
  useEffect(() => {
    const pending = pendingFileCompareRef.current;
    if (!pending || !activeTab || activeTab.loading) return;
    if (!workspaceRootsEqual(pending.workspaceRoot, workingDirectory)) return;
    if (!editorPathsEqual(pending.modifiedPath, activeTab.path, workingDirectory)) return;
    pendingFileCompareRef.current = null;
    const targetTabId = activeTab.id;
    const targetPath = activeTab.path;
    const targetContent = activeTab.content;
    const targetRoot = workingDirectory;
    const targetReadOnly = Boolean(activeTab.readOnly);
    const originalPath = pending.originalPath;
    const requestSeq = ++compareRequestSeqRef.current;
    const openCompareWithOriginal = (originalText: string) => {
      if (compareRequestSeqRef.current !== requestSeq) return;
      const current = useAppStore.getState();
      if (!workspaceRootsEqual(current.workingDirectory, targetRoot)) return;
      const latestTab = current.editorTabs.find((tab) => tab.id === targetTabId && editorPathsEqual(tab.path, targetPath, targetRoot));
      if (!latestTab) return;
      setCompareView({
        path: latestTab.path,
        tabId: latestTab.id,
        workspaceRoot: targetRoot,
        kind: "file-compare",
        title: `${basename(originalPath)} ↔ ${basename(latestTab.path)}`,
        original: originalText,
        modified: latestTab.content ?? targetContent,
        editable: !targetReadOnly && !latestTab.readOnly,
      });
    };
    const openOriginalTab = useAppStore.getState().editorTabs.find(
      (tab) => !tab.loading && !tab.error && editorPathsEqual(tab.path, originalPath, targetRoot),
    );
    if (openOriginalTab) {
      openCompareWithOriginal(openOriginalTab.content);
      return;
    }
    void readFileSnapshot(originalPath, targetRoot)
      .then((snapshot) => {
        if (!snapshot) {
          pushToast(isEn ? `Unable to read "${basename(originalPath)}" for compare.` : `无法读取“${basename(originalPath)}”进行比较。`, "error", 3000);
          return;
        }
        openCompareWithOriginal(snapshot.content);
      })
      .catch((reason: unknown) => {
        if (compareRequestSeqRef.current !== requestSeq) return;
        pushToast(errorMessage(tr, reason), "error", 3000);
      });
  }, [activeTab, workingDirectory, fileCompareEventEpoch, isEn, tr]);
  // Markdown prose defaults to wrapping even when code files default to wordWrap: false,
  // while still honoring explicit per-document wrap toggles from the toolbar/menu.
  const markdownWordWrap = activeTab ? (markdownWordWrapOverrides[activeTab.id] ?? true) : true;
  const effectiveWordWrap = canRenderMarkdown ? markdownWordWrap : codeWordWrap;
  const toggleWordWrap = () => {
    if (canRenderMarkdown && activeTab) {
      setMarkdownWordWrapOverrides((prev) => ({
        ...prev,
        [activeTab.id]: !(prev[activeTab.id] ?? true),
      }));
      return;
    }
    setWordWrap((value) => !value);
  };
  const canAskAboutSelection = Boolean(activeTab && !activeTab.loading && !activeTab.error && !activeTab.largeFile
    && !isPreviewableMediaPath(activeTab.path));
  const showEditorToolbar = canRenderMarkdown || canAskAboutSelection;
  useEffect(() => {
    const monacoApi = monacoRef.current;
    const model = editorRef.current?.getModel?.() as import("monaco-editor").editor.ITextModel | null | undefined;
    if (
      !activeTab
      || canRenderMarkdown
      || isPreviewableMediaPath(activeTab.path)
      || !isEditablePath(activeTab.path)
      || activeTab.loading
      || activeTab.error
      || activeTab.largeFile
      || !monacoApi
      || typeof monacoApi.CancellationTokenSource !== "function"
      || !model
      || model.isDisposed?.()
    ) {
      setDocumentSymbolsState([]);
      return;
    }
    let cancelled = false;
    let cts: import("monaco-editor").CancellationTokenSource | null = null;
    const timer = window.setTimeout(() => {
      void import("./editor-native-services").then(async ({ documentSymbols }) => {
        if (cancelled || model.isDisposed?.()) return;
        cts = new monacoApi.CancellationTokenSource();
        const symbols = await documentSymbols(model, cts.token);
        if (!cancelled) setDocumentSymbolsState(symbols);
      }).catch(() => {
        if (!cancelled) setDocumentSymbolsState([]);
      });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      cts?.dispose(true);
    };
  }, [activeTab?.path, activeTab?.content, activeTab?.loading, activeTab?.error, activeTab?.largeFile, canRenderMarkdown, editorEpoch]);
  const breadcrumbSymbols = useMemo(
    () => findSymbolTrailAtPosition(documentSymbolsState, cursor.line, cursor.column),
    [documentSymbolsState, cursor.line, cursor.column],
  );
  const activeDisplayPath = activeTab ? toWorkspaceDisplayPath(activeTab.path, workingDirectory) : "";
  const activeMonacoUri = activeTab ? editorModelUri(activeTab.path, workingDirectory) : "";
  const activeModelPath = canRenderMarkdown ? `/${activeTab?.id}` : activeMonacoUri ? decodeURIComponent(new URL(activeMonacoUri).pathname) : "";
  const hasActiveSelection = canAskAboutSelection && editorSelection.hasText && editorSelection.modelPath === activeModelPath;
  const showSelectionAskFallback = (!isCodeWorkbench || canRenderMarkdown) && hasActiveSelection;
  const selectionStatus = editorSelection.count > 1
    ? editorSelection.characters
      ? tr("{v0} 个选区（已选择 {v1} 个字符）", { v0: editorSelection.count, v1: editorSelection.characters })
      : tr("{v0} 个选区", { v0: editorSelection.count })
    : editorSelection.characters
      ? tr("第 {v0} 行，第 {v1} 列（已选择 {v2} 个字符）", { v0: cursor.line, v1: cursor.column, v2: editorSelection.characters })
      : tr("第 {v0} 行，第 {v1} 列", { v0: cursor.line, v1: cursor.column });
  const statusEditor = editorSelection.modelPath === activeModelPath ? editorRef.current : null;
  const gotoLineAction = statusEditor?.getAction?.("editor.action.gotoLine") as { run: () => void; isSupported?: () => boolean } | null | undefined;
  const canGoToLine = showEditorToolbar && Boolean(gotoLineAction && (gotoLineAction.isSupported?.() ?? true));
  const markdownPreviewComponents = useMemo(
    () => createMarkdownPreviewComponents(activeTab?.path ?? "", workingDirectory, markdownScopeId, markdownHeadingId),
    [activeTab?.path, workingDirectory, markdownScopeId, markdownHeadingId],
  );
  const resolveMarkdownUrl = useMemo(() => (url: string) => {
    if (url.startsWith("#")) return `#${markdownScopeId}-${markdownHeadingSlug(decodeMarkdownFragment(url.slice(1)))}`;
    const asset = resolveWorkspaceAsset(url, activeTab?.path ?? "", workingDirectory);
    const version = fileChanges.slice().reverse().find((change) => workspaceRootsEqual(change.workspaceRoot, workingDirectory)
      && editorPathsEqual(change.path, asset.path, workingDirectory))?.sequence ?? 0;
    return `${rawFileUrl(asset.path, workingDirectory, version)}${asset.fragment}`;
  }, [activeTab?.path, workingDirectory, markdownScopeId, fileChanges]);
  const showEditorTabs = chrome === "full";
  const supportedEditorActions: EditorAction[] = canRenderMarkdown
    ? ["find", "replace", "gotoLine"]
    : ["find", "replace", "gotoLine", "foldAll", "unfoldAll", ...(["typescript", "javascript", "json", "html", "css", "scss", "less", "python", "yaml", "c", "cpp"].includes(language) ? ["format" as const] : []), ...(["typescript", "javascript", "python", "c", "cpp"].includes(language) ? ["definition", "references", "rename"] as const : [])];
  const supportedActionsKey = supportedEditorActions.join(",");
  const [markdownActionShortcuts, setMarkdownActionShortcuts] = useState<{
    tabId: string; workspaceRoot: string; shortcuts: Partial<Record<EditorAction, string>>;
  } | null>(null);
  const editorActionShortcuts = useMemo<Partial<Record<EditorAction, string>>>(() => {
    if (canRenderMarkdown) return markdownActionShortcuts && markdownActionShortcuts.tabId === activeTab?.id
      && workspaceRootsEqual(markdownActionShortcuts.workspaceRoot, workingDirectory)
      ? markdownActionShortcuts.shortcuts : { gotoLine: "", replace: "" };
    const service = (editorRef.current as unknown as {
      _standaloneKeybindingService?: { lookupKeybinding?: (commandId: string) => { getLabel?: () => string | null } | null | undefined };
    } | null)?._standaloneKeybindingService;
    if (!service?.lookupKeybinding) return {};
    const commandIds: Partial<Record<EditorAction, string>> = {
      gotoLine: "editor.action.gotoLine",
      replace: "editor.action.startFindReplaceAction",
      format: "editor.action.formatDocument",
      definition: "editor.action.revealDefinition",
      references: "editor.action.referenceSearch.trigger",
      rename: "editor.action.rename",
    };
    const next: Partial<Record<EditorAction, string>> = {};
    for (const [action, commandId] of Object.entries(commandIds) as Array<[EditorAction, string]>) {
      if (!supportedActionsKey.split(",").includes(action)) continue;
      const binding = service.lookupKeybinding(commandId);
      next[action] = binding?.getLabel?.() || "";
    }
    // Codex file.goToDefinition / file.findReferences own these chords; keep the
    // editor toolbar labels in sync with the user's rebindable shortcut catalog.
    next.definition = formatShortcutForDisplay(shortcutBindings["file.goToDefinition"]);
    next.references = formatShortcutForDisplay(shortcutBindings["file.findReferences"]);
    return next;
  }, [canRenderMarkdown, editorEpoch, activeTabPath, activeTab?.id, workingDirectory, supportedActionsKey, markdownActionShortcuts, shortcutBindings]);
  const gotoLineShortcut = editorActionShortcuts.gotoLine ?? formatShortcutForDisplay("Ctrl+G");
  const askSelectionShortcut = formatShortcutForDisplay(canRenderMarkdown ? "Mod+K" : EDITOR_ASK_SELECTION_SHORTCUT);
  const outlineShortcut = formatShortcutForDisplay("Mod+Shift+O");
  useEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const measure = () => setToolbarWidth(el.clientWidth || Math.round(el.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [showEditorToolbar, editorExplorerOpen, activeTabPath]);
  const compactToolbar = toolbarWidth > 0 && toolbarWidth < (showSelectionAskFallback ? 430 : 360);
  const veryCompactToolbar = toolbarWidth > 0 && toolbarWidth < (showSelectionAskFallback ? 300 : 250);
  const toolbarOverflowItems: ContextMenuItem[] = [
    ...(isCodeWorkbench || veryCompactToolbar ? [
      { label: tr("返回上一位置"), icon: <ArrowLeft size={14} />, shortcut: historyBackShortcut, disabled: navigation.index <= 0, onClick: () => navigateHistory(-1) },
      { label: tr("前进到下一位置"), icon: <ArrowRight size={14} />, shortcut: historyForwardShortcut, disabled: navigation.index >= navigation.entries.length - 1, onClick: () => navigateHistory(1) },
    ] : []),
    ...((isCodeWorkbench || compactToolbar) && !canRenderMarkdown ? [
      { label: tr("文件大纲"), icon: <Braces size={15} />, shortcut: outlineShortcut || undefined, onClick: () => setSymbolMode("file") },
      { label: tr("项目符号"), icon: <Braces size={15} />, shortcut: formatShortcutForDisplay("Mod+T") || undefined, onClick: () => setSymbolMode("project") },
    ] : []),
  ];
  useLayoutEffect(() => { refreshSelectionStatusRef.current?.(); }, [preferences.tabSize, editorEpoch, activeTabPath]);
  const runEditorAction = (action: EditorAction) => {
    const ids: Record<EditorAction, string> = {
      find: "actions.find", replace: "editor.action.startFindReplaceAction", gotoLine: "editor.action.gotoLine",
      foldAll: "editor.foldAll", unfoldAll: "editor.unfoldAll", format: "editor.action.formatDocument",
      definition: "editor.action.revealDefinition", references: "editor.action.referenceSearch.trigger", rename: "editor.action.rename",
    };
    editorRef.current?.focus();
    if (canRenderMarkdown) void editorRef.current?.getAction?.(ids[action])?.run();
    else editorRef.current?.trigger!("minicode.editor-action", ids[action], {});
  };

  useLayoutEffect(() => {
    if (!showEditorTabs || tabs.length === 0) return;
    const tabList = tabListRef.current;
    if (!tabList) return;
    const revealActive = () => {
      tabList.querySelector<HTMLElement>(".editor-tab[data-active]")
        ?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "auto" });
    };
    revealActive();
    const observer = new ResizeObserver(revealActive);
    observer.observe(tabList);
    return () => observer.disconnect();
  }, [activeTabPath, tabs.length, showEditorTabs]);

  useLayoutEffect(() => {
    if (monacoRef.current) defineMiniCodeMonacoTheme(monacoRef.current, resolvedTheme);
  }, [resolvedTheme, appearanceColors, appearanceThemes, isCodeWorkbench]);
  useEffect(() => {
    const update = () => {
      if (!monacoRef.current) return;
      monacoRef.current.editor.remeasureFonts();
    };
    window.addEventListener(THEME_FONTS_READY, update);
    return () => window.removeEventListener(THEME_FONTS_READY, update);
  }, []);
  useEffect(() => () => monacoOpenerRef.current?.dispose(), []);
  useLayoutEffect(() => {
    for (const tab of tabs) {
      if (isMarkdownPath(tab.path) || isPreviewableMediaPath(tab.path) || !isEditablePath(tab.path)) continue;
      const key = `${normalizeWorkspaceRoot(workingDirectory)}:${tab.id}`;
      const nextPath = editorModelUri(tab.path, workingDirectory);
      const previousPath = monacoModelPaths.current.get(key);
      const monaco = monacoRef.current;
      if (monaco && previousPath && previousPath !== nextPath) {
        const original = monaco.editor.getModel(monaco.Uri.parse(previousPath));
        if (original) {
          monacoUndoServiceRef.current = captureMonacoUndoService(original) ?? monacoUndoServiceRef.current;
          const active = editorRef.current?.getModel() === original;
          const secondaryAttached = secondaryEditorRef.current?.getModel?.() === original;
          const attachedGroups = [...groupEditors.current.values()].filter(editor => editor.getModel() === original)
            .map(editor => ({ editor, viewState: editor.saveViewState() }));
          const viewState = active ? editorRef.current?.saveViewState?.() : null;
          const renamed = renameMonacoModel(monaco, original, monaco.Uri.parse(nextPath));
          if (secondaryAttached) {
            secondaryEditorRef.current?.setModel?.(renamed);
          }
          for (const { editor, viewState: groupViewState } of attachedGroups) {
            editor.setModel(renamed);
            if (groupViewState) editor.restoreViewState(groupViewState);
          }
          const prevCanonical = monaco.Uri.parse(previousPath).toString();
          const nextCanonical = monaco.Uri.parse(nextPath).toString();
          trackedMonacoModelsRef.current.delete(previousPath);
          trackedMonacoModelsRef.current.delete(prevCanonical);
          trackedMonacoModelsRef.current.set(nextCanonical, { path: tab.path, workspace: workingDirectory, readOnly: Boolean(tab.readOnly) });
          if (active) pendingModelRename.current = { original, renamed, viewState };
          else original.dispose();
        } else {
          renameDisposedMonacoModelHistory(
            monaco,
            monaco.Uri.parse(previousPath),
            monaco.Uri.parse(nextPath),
            monacoUndoServiceRef.current,
          );
        }
      }
      monacoModelPaths.current.set(key, nextPath);
    }
  }, [tabs, workingDirectory, editorEpoch]);
  useEffect(() => {
    const monaco = monacoRef.current;
    const toCanonicalUri = (rawUri: string) => {
      try {
        return monaco?.Uri?.parse ? monaco.Uri.parse(rawUri).toString() : rawUri;
      } catch {
        return rawUri;
      }
    };
    const referencedUris = new Set<string>();
    for (const tab of tabs) {
      if (isMarkdownPath(tab.path) || isPreviewableMediaPath(tab.path) || !isEditablePath(tab.path)) continue;
      const uri = toCanonicalUri(editorModelUri(tab.path, workingDirectory));
      referencedUris.add(uri);
      trackedMonacoModelsRef.current.set(uri, {
        path: tab.path,
        workspace: workingDirectory,
        readOnly: Boolean(tab.readOnly),
      });
    }
    if (splitState.secondaryPath) {
      referencedUris.add(toCanonicalUri(editorModelUri(splitState.secondaryPath, workingDirectory)));
    }
    const primaryModel = editorRef.current?.getModel?.();
    const secondaryModel = secondaryEditorRef.current?.getModel?.();
    const primaryModelUri = primaryModel?.uri?.toString?.();
    if (primaryModelUri) referencedUris.add(primaryModelUri);
    const secondaryModelUri = secondaryModel?.uri?.toString?.();
    if (secondaryModelUri) referencedUris.add(secondaryModelUri);
    for (const editor of groupEditors.current.values()) {
      const uri = editor.getModel()?.uri.toString();
      if (uri) referencedUris.add(uri);
    }
    for (const [uri, meta] of Array.from(trackedMonacoModelsRef.current.entries())) {
      const canonical = toCanonicalUri(uri);
      if (referencedUris.has(uri) || referencedUris.has(canonical)) continue;
      const retainedByIndex = !meta.readOnly
        && (projectIndexRef.current.retainsModel(meta.path) || retainsWorkspaceBufferEditModel(meta.workspace, meta.path) || nativeTextFileWorkingCopies.retainsModel(meta.workspace, meta.path));
      if (!retainedByIndex && monaco?.editor?.getModel && monaco?.Uri?.parse) {
        const model = monaco.editor.getModel(monaco.Uri.parse(canonical));
        if (model && model !== primaryModel && model !== secondaryModel && !model.isDisposed?.()) {
          model.dispose();
        }
      }
      trackedMonacoModelsRef.current.delete(uri);
    }
  }, [tabs, splitState.secondaryPath, workingDirectory, editorEpoch]);
  useEffect(() => () => {
    const monaco = monacoRef.current;
    if (!monaco?.editor?.getModel || !monaco?.Uri?.parse) {
      trackedMonacoModelsRef.current.clear();
      return;
    }
    const primaryModel = editorRef.current?.getModel?.();
    const secondaryModel = secondaryEditorRef.current?.getModel?.();
    const attachedUris = new Set<string>();
    const primaryModelUri = primaryModel?.uri?.toString?.();
    if (primaryModelUri) attachedUris.add(primaryModelUri);
    const secondaryModelUri = secondaryModel?.uri?.toString?.();
    if (secondaryModelUri) attachedUris.add(secondaryModelUri);
    for (const editor of groupEditors.current.values()) {
      const uri = editor.getModel()?.uri.toString();
      if (uri) attachedUris.add(uri);
    }
    for (const [uri, meta] of Array.from(trackedMonacoModelsRef.current.entries())) {
      const canonical = monaco.Uri.parse(uri).toString();
      if (attachedUris.has(uri) || attachedUris.has(canonical)) continue;
      const retainedByIndex = !meta.readOnly
        && (projectIndexRef.current.retainsModel(meta.path) || retainsWorkspaceBufferEditModel(meta.workspace, meta.path) || nativeTextFileWorkingCopies.retainsModel(meta.workspace, meta.path));
      if (!retainedByIndex) {
        const model = monaco.editor.getModel(monaco.Uri.parse(canonical));
        if (model && model !== primaryModel && model !== secondaryModel && !model.isDisposed?.()) {
          model.dispose();
        }
      }
    }
    trackedMonacoModelsRef.current.clear();
  }, []);
  const activeGitChange = useMemo(() => {
    if (!activeTabPath) return null;
    const files = [
      ...gitChanges.workingTree,
      ...gitChanges.staged,
    ];
    return files.find((file) => editorPathsEqual(file.path, activeTabPath, workingDirectory) && file.patch) ?? null;
  }, [activeTabPath, workingDirectory, gitChanges.workingTree, gitChanges.staged]);

  const agentEditReview = useAgentEditReview({
    conversationId: turnDiff?.threadId ?? conversationId,
    editorRef,
    path: activeTab?.path,
    content: activeTab?.content,
    readOnly: activeTab?.readOnly,
    turnDiff,
    workingDirectory,
    editorEpoch,
  });

  const fileTreeVersion = useAppStore((state) => state.fileTreeVersion);
  useEffect(() => {
    invalidateWorkspaceEditorConfigCache(workingDirectory);
  }, [workingDirectory, fileTreeVersion]);

  useEffect(() => {
    const model = editorRef.current?.getModel?.() as { updateOptions?: (opts: { insertSpaces?: boolean; tabSize?: number; indentSize?: number }) => void; isDisposed?: () => boolean } | null | undefined;
    if (
      !activeTab
      || activeTab.readOnly
      || activeTab.loading
      || activeTab.error
      || activeTab.largeFile
      || !workingDirectory
      || !model
      || model.isDisposed?.()
      || typeof model.updateOptions !== "function"
      || manualIndentOverridesRef.current.has(activeTab.id)
    ) {
      return;
    }
    let cancelled = false;
    const targetTabId = activeTab.id;
    const targetPath = activeTab.path;
    const targetRoot = workingDirectory;
    void resolveEditorConfigForFile(targetRoot, targetPath).then((resolved) => {
      if (cancelled || model.isDisposed?.() || manualIndentOverridesRef.current.has(targetTabId)) return;
      const updates: { insertSpaces?: boolean; tabSize?: number; indentSize?: number } = {};
      if (resolved.indentStyle !== undefined) updates.insertSpaces = resolved.indentStyle === "space";
      const tabSize = resolved.indentSize ?? resolved.tabWidth;
      if (tabSize !== undefined) {
        updates.tabSize = tabSize;
        updates.indentSize = tabSize;
      }
      if (updates.insertSpaces !== undefined || updates.tabSize !== undefined) {
        model.updateOptions?.(updates);
      }
      if (resolved.endOfLine && typeof (model as { setEOL?: (eol: number) => void }).setEOL === "function") {
        const eolEnum = monacoRef.current?.editor?.EndOfLineSequence;
        const targetEol = resolved.endOfLine === "crlf" ? (eolEnum?.CRLF ?? 1) : (eolEnum?.LF ?? 0);
        (model as { setEOL?: (eol: number) => void }).setEOL?.(targetEol);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeTab?.id, activeTab?.path, activeTab?.readOnly, activeTab?.loading, activeTab?.error, activeTab?.largeFile, workingDirectory, editorEpoch, fileTreeVersion]);

  const activeGitGutterRefreshKey = useMemo(() => {
    const rel = activeTabPath ? editorPathComparisonKey(activeTabPath, workingDirectory) : "";
    const wt = rel
      ? gitChanges.workingTree.find((item) => editorPathComparisonKey(item.path, workingDirectory) === rel)
      : undefined;
    const st = rel
      ? gitChanges.staged.find((item) => editorPathComparisonKey(item.path, workingDirectory) === rel)
      : undefined;
    const untracked = rel
      ? gitChanges.untracked.some((item) => editorPathComparisonKey(item, workingDirectory) === rel)
      : false;
    const invVer = !gitOverviewInvalidation.workspaceRoot || workspaceRootsEqual(gitOverviewInvalidation.workspaceRoot, workingDirectory)
      ? gitOverviewInvalidation.version
      : 0;
    return `${invVer}\0${currentGitBranch}\0${fileTreeVersion}\0${wt ? `${wt.status}:${wt.additions}:${wt.deletions}` : ""}\0${st ? `${st.status}:${st.additions}:${st.deletions}` : ""}\0${untracked ? "1" : "0"}`;
  }, [
    activeTabPath,
    workingDirectory,
    gitChanges.workingTree,
    gitChanges.staged,
    gitChanges.untracked,
    gitOverviewInvalidation.workspaceRoot,
    gitOverviewInvalidation.version,
    currentGitBranch,
    fileTreeVersion,
  ]);

  const [workspaceGitStatus, setWorkspaceGitStatus] = useState<WorkspaceGitStatusResponse | null>(null);
  useEffect(() => {
    if (!workingDirectory) {
      setWorkspaceGitStatus(null);
      return;
    }
    let cancelled = false;
    const directory = workingDirectory;
    const captured = captureWorkspaceGitRefreshOwner(directory);
    const timer = window.setTimeout(() => {
      if (!isWorkspaceGitRefreshCurrent(captured)) return;
      void fetchWorkspaceGitStatus(directory, "", captured.owner)
        .then((res) => {
          if (cancelled || !isWorkspaceGitRefreshCurrent(captured)) return;
          if (res && !res.error) setWorkspaceGitStatus(res);
          else setWorkspaceGitStatus(null);
        })
        .catch(() => {
          if (!cancelled && isWorkspaceGitRefreshCurrent(captured)) {
            setWorkspaceGitStatus(null);
          }
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    workingDirectory,
    conversationId,
    fileTreeVersion,
    gitOverviewInvalidation.workspaceRoot,
    gitOverviewInvalidation.version,
    gitChanges.workingTree.length,
    gitChanges.staged.length,
    gitChanges.untracked.length,
    fileChanges.length,
  ]);

  const tabGitStatusByKey = useMemo(() => {
    const map = new Map<string, "M" | "A" | "D" | "U">();
    if (workspaceGitStatus && workspaceGitStatus.is_git_repo !== false) {
      for (const item of workspaceGitStatus.untracked ?? []) {
        const key = editorPathComparisonKey(item, workingDirectory);
        if (key) map.set(key, "U");
      }
      for (const item of workspaceGitStatus.staged ?? []) {
        const key = editorPathComparisonKey(item, workingDirectory);
        if (key) map.set(key, "M");
      }
      for (const item of workspaceGitStatus.modified ?? []) {
        const key = editorPathComparisonKey(item, workingDirectory);
        if (key) map.set(key, "M");
      }
    }
    for (const item of gitChanges.untracked) {
      const key = editorPathComparisonKey(item, workingDirectory);
      if (key) map.set(key, "U");
    }
    const toShortBadge = (raw?: string): "M" | "A" | "D" | "U" => {
      const upper = (raw || "").trim().toUpperCase();
      if (upper === "?" || upper === "??" || upper === "U" || upper === "UNTRACKED") return "U";
      if (upper.startsWith("A")) return "A";
      if (upper.startsWith("D")) return "D";
      return "M";
    };
    for (const item of gitChanges.staged) {
      const key = editorPathComparisonKey(item.path, workingDirectory);
      if (key) map.set(key, toShortBadge(item.status));
    }
    for (const item of gitChanges.workingTree) {
      const key = editorPathComparisonKey(item.path, workingDirectory);
      if (key) map.set(key, toShortBadge(item.status));
    }
    return map;
  }, [workingDirectory, workspaceGitStatus, gitChanges.workingTree, gitChanges.staged, gitChanges.untracked]);

  useEffect(() => {
    if (locale === "en-US" || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const applyLocalization = () => {
      localizeMonacoContextMenuContainer(document.body, locale);
      localizeMonacoWidgetsContainer(document.body, locale);
    };
    applyLocalization();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "characterData" && record.target.parentElement) {
          const parent = record.target.parentElement;
          if (parent.closest(".find-widget, .suggest-widget")) {
            localizeMonacoWidgetsContainer(parent.closest(".find-widget, .suggest-widget")!, locale);
          }
          continue;
        }
        if (record.addedNodes.length === 0) continue;
        const targetWidget = record.target instanceof HTMLElement
          ? record.target.closest(".find-widget, .suggest-widget, .suggest-status-bar")
          : null;
        if (targetWidget) {
          localizeMonacoWidgetsContainer(targetWidget, locale);
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (
            node.matches(".context-view, .monaco-menu-container, .monaco-menu, .monaco-action-bar, .action-item")
            || node.querySelector(".monaco-menu, .action-label")
          ) {
            localizeMonacoContextMenuContainer(node, locale);
          }
          const widgetHost = node.closest(".find-widget, .suggest-widget, .suggest-status-bar");
          if (widgetHost) {
            localizeMonacoWidgetsContainer(widgetHost, locale);
          } else if (
            node.matches(".find-widget, .suggest-widget, .suggest-status-bar, .matchesCount")
            || node.querySelector(".find-widget, .suggest-widget, .suggest-status-bar, .matchesCount")
          ) {
            localizeMonacoWidgetsContainer(node, locale);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [locale]);

  const gitGutter = useGitGutterDecorations({
    editorRef,
    path: activeTab?.path,
    content: activeTab?.content,
    readOnly: Boolean(activeTab?.readOnly),
    workingDirectory,
    owner: activeTab ? resolveEditorWorkspaceOwner(activeTab.workspaceOwner, activeTab.path, workingDirectory) : undefined,
    editorEpoch,
    refreshKey: activeGitGutterRefreshKey,
    enabled: Boolean(
      activeTab
      && !canRenderMarkdown
      && !isPreviewableMediaPath(activeTab.path)
      && isEditablePath(activeTab.path)
      && !activeTab.loading
      && !activeTab.error
      && !activeTab.largeFile,
    ),
    onApplyContent: activeTab ? (nextText) => updateTabContent(activeTab.path, nextText) : undefined,
  });

  useGitBlameDecoration({
    editorRef,
    path: activeTab?.path,
    readOnly: Boolean(activeTab?.readOnly),
    workingDirectory,
    owner: activeTab ? resolveEditorWorkspaceOwner(activeTab.workspaceOwner, activeTab.path, workingDirectory) : undefined,
    editorEpoch,
    refreshKey: `${activeTab?.original ?? ""}\0${fileTreeVersion}`,
    enabled: Boolean(
      preferences.gitBlameInline
      && activeTab
      && !canRenderMarkdown
      && !isPreviewableMediaPath(activeTab.path)
      && isEditablePath(activeTab.path)
      && !activeTab.loading
      && !activeTab.error
      && !activeTab.largeFile,
    ),
  });

  const isTestFile = Boolean(activeTab && detectTestFrameworkForPath(activeTab.path));

  useTestGutterDecorations({
    editorRef,
    path: activeTab?.path,
    content: activeTab?.content,
    readOnly: Boolean(activeTab?.readOnly),
    workingDirectory,
    editorEpoch,
    enabled: Boolean(
      activeTab
      && isTestFile
      && !canRenderMarkdown
      && !isPreviewableMediaPath(activeTab.path)
      && isEditablePath(activeTab.path)
      && !activeTab.loading
      && !activeTab.error
      && !activeTab.largeFile,
    ),
  });

  const nextEdit = useNextEditPrediction({
    editorRef,
    path: activeTab?.path,
    content: activeTab?.content,
    readOnly: Boolean(activeTab?.readOnly),
    workingDirectory,
    editorEpoch,
    enabled: Boolean(
      activeTab
      && !activeTab.readOnly
      && !canRenderMarkdown
      && !isPreviewableMediaPath(activeTab.path)
      && isEditablePath(activeTab.path)
      && !activeTab.loading
      && !activeTab.error
      && !activeTab.largeFile,
    ),
  });
  const nextEditRef = useRef(nextEdit);
  nextEditRef.current = nextEdit;

  const isDebugEditableFile = Boolean(
    activeTab
    && !activeTab.readOnly
    && !canRenderMarkdown
    && !isPreviewableMediaPath(activeTab.path)
    && isEditablePath(activeTab.path)
    && !activeTab.loading
    && !activeTab.error
    && !activeTab.largeFile,
  );

  useDebugGutterDecorations({
    editorRef,
    path: activeTab?.path,
    content: activeTab?.content,
    readOnly: Boolean(activeTab?.readOnly),
    workingDirectory,
    editorEpoch,
    enabled: isDebugEditableFile,
  });
  const toggleBreakpointRef = useRef<(() => void) | null>(null);
  toggleBreakpointRef.current = () => {
    if (!isDebugEditableFile || !activeTab?.path || !workingDirectory) return;
    const rel = toWorkspaceRelativePath(activeTab.path, workingDirectory);
    const line = editorRef.current?.getPosition?.()?.lineNumber;
    if (!rel || !line) return;
    const updated = toggleDebugBreakpoint(workingDirectory, rel, line);
    const currentSession = getActiveDebugSession(workingDirectory);
    if (currentSession && (currentSession.status === "paused" || currentSession.status === "running")) {
      void syncDebugBreakpoints(workingDirectory, currentSession.session_id, rel, updated).catch(() => {});
    }
  };

  useEffect(() => {
    setSaveStatus("idle");
  }, [activeTabPath, workingDirectory]);

  const mergeConflicts = useMemo<MergeConflictBlock[]>(() => {
    if (
      !activeTab
      || activeTab.loading
      || activeTab.error
      || activeTab.largeFile
      || canRenderMarkdown
      || !isEditablePath(activeTab.path)
      || !activeTab.content.includes("<<<<<<<")
    ) {
      return [];
    }
    return parseMergeConflicts(activeTab.content);
  }, [activeTab?.path, activeTab?.content, activeTab?.loading, activeTab?.error, activeTab?.largeFile, canRenderMarkdown]);

  const activeConflictIndex = mergeConflicts.length > 0
    ? Math.min(conflictIndex, mergeConflicts.length - 1)
    : 0;
  const activeConflict = mergeConflicts[activeConflictIndex] ?? null;

  const resolveConflictBlock = (block: MergeConflictBlock, choice: MergeConflictChoice) => {
    if (!activeTab || activeTab.readOnly) return;
    const editor = editorRef.current as unknown as {
      getModel?: () => { getValue?: () => string } | null;
      executeEdits?: (source: string, edits: Array<{ range: InlineEditRange; text: string; forceMoveMarkers?: boolean }>) => boolean;
      focus?: () => void;
    } | null;
    const currentText = editor?.getModel?.()?.getValue?.() ?? activeTab.content;
    const edit = mergeConflictMonacoEdit(currentText, block, choice);
    const applied = Boolean(editor?.executeEdits?.("minicode-merge-conflict", [
      { range: edit.range, text: edit.text, forceMoveMarkers: true },
    ]));
    if (!applied) {
      updateTabContent(activeTab.path, applyConflictResolution(currentText, block, choice));
    }
    editor?.focus?.();
  };
  resolveConflictBlockRef.current = resolveConflictBlock;

  const resolveAllConflicts = (choice: MergeConflictChoice) => {
    if (!activeTab || activeTab.readOnly || mergeConflicts.length === 0) return;
    const editor = editorRef.current as unknown as {
      getModel?: () => { getValue?: () => string } | null;
      executeEdits?: (source: string, edits: Array<{ range: InlineEditRange; text: string; forceMoveMarkers?: boolean }>) => boolean;
      focus?: () => void;
    } | null;
    const currentText = editor?.getModel?.()?.getValue?.() ?? activeTab.content;
    const nextText = resolveAllMergeConflicts(currentText, choice);
    const lines = currentText.split("\n");
    const lastLine = lines[lines.length - 1] ?? "";
    const lastLen = lastLine.endsWith("\r") ? lastLine.length - 1 : lastLine.length;
    const fullRange: InlineEditRange = {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: Math.max(1, lines.length),
      endColumn: lastLen + 1,
    };
    const applied = Boolean(editor?.executeEdits?.("minicode-merge-conflict-all", [
      { range: fullRange, text: nextText, forceMoveMarkers: true },
    ]));
    if (!applied) {
      updateTabContent(activeTab.path, nextText);
    }
    editor?.focus?.();
  };

  const jumpToConflict = (nextIdx: number) => {
    if (mergeConflicts.length === 0) return;
    const normalized = ((nextIdx % mergeConflicts.length) + mergeConflicts.length) % mergeConflicts.length;
    setConflictIndex(normalized);
    const block = mergeConflicts[normalized];
    const editor = editorRef.current as unknown as {
      revealLineInCenter?: (lineNumber: number) => void;
      setPosition?: (position: { lineNumber: number; column: number }) => void;
      focus?: () => void;
    } | null;
    editor?.revealLineInCenter?.(block.startLine);
    editor?.setPosition?.({ lineNumber: block.startLine, column: 1 });
    editor?.focus?.();
  };

  useEffect(() => {
    const editor = editorRef.current as unknown as {
      createDecorationsCollection?: (decorations: Array<{ range: InlineEditRange; options: { isWholeLine?: boolean; className?: string } }>) => { clear: () => void };
    } | null;
    mergeConflictDecorationsRef.current?.clear();
    mergeConflictDecorationsRef.current = null;
    if (!editor?.createDecorationsCollection || mergeConflicts.length === 0) return;

    const decorations: Array<{ range: InlineEditRange; options: { isWholeLine?: boolean; className?: string } }> = [];
    for (const block of mergeConflicts) {
      const currentBodyEnd = block.baseMarkerLine !== undefined ? block.baseMarkerLine - 1 : block.separatorLine - 1;
      decorations.push({
        range: { startLineNumber: block.startLine, startColumn: 1, endLineNumber: block.startLine, endColumn: 1 },
        options: { isWholeLine: true, className: "mc-merge-current-header" },
      });
      if (currentBodyEnd >= block.startLine + 1) {
        decorations.push({
          range: { startLineNumber: block.startLine + 1, startColumn: 1, endLineNumber: currentBodyEnd, endColumn: 1 },
          options: { isWholeLine: true, className: "mc-merge-current-body" },
        });
      }
      decorations.push({
        range: { startLineNumber: block.separatorLine, startColumn: 1, endLineNumber: block.separatorLine, endColumn: 1 },
        options: { isWholeLine: true, className: "mc-merge-separator" },
      });
      if (block.endLine - 1 >= block.separatorLine + 1) {
        decorations.push({
          range: { startLineNumber: block.separatorLine + 1, startColumn: 1, endLineNumber: block.endLine - 1, endColumn: 1 },
          options: { isWholeLine: true, className: "mc-merge-incoming-body" },
        });
      }
      decorations.push({
        range: { startLineNumber: block.endLine, startColumn: 1, endLineNumber: block.endLine, endColumn: 1 },
        options: { isWholeLine: true, className: "mc-merge-incoming-header" },
      });
    }
    mergeConflictDecorationsRef.current = editor.createDecorationsCollection(decorations);
    return () => {
      mergeConflictDecorationsRef.current?.clear();
      mergeConflictDecorationsRef.current = null;
    };
  }, [mergeConflicts, editorEpoch, activeTab?.path]);

  useEffect(() => {
    const monaco = monacoRef.current as unknown as {
      languages?: {
        registerCodeLensProvider?: (
          selector: string,
          provider: {
            provideCodeLenses: (model: { uri?: { toString?: () => string }; getValue?: () => string }) => {
              lenses: Array<{
                range: InlineEditRange;
                command?: { id: string; title: string; arguments?: unknown[] };
              }>;
              dispose: () => void;
            };
          },
        ) => { dispose: () => void };
      };
    } | null;
    const editor = editorRef.current as unknown as {
      addCommand?: (keybinding: number, handler: (_ctx: unknown, ...args: unknown[]) => void) => string | null;
      getModel?: () => { uri?: { toString?: () => string }; getValue?: () => string } | null;
    } | null;
    if (mergeConflicts.length === 0 || !activeTab || activeTab.readOnly || !monaco?.languages?.registerCodeLensProvider || !editor?.addCommand) {
      return;
    }
    const resolveCmdId = editor.addCommand(0, (_ctx, startLineArg, choiceArg) => {
      const targetStart = Number(startLineArg);
      const choice = choiceArg as MergeConflictChoice;
      const content = editor.getModel?.()?.getValue?.() ?? "";
      const block = parseMergeConflicts(content).find((item) => item.startLine === targetStart);
      if (block) resolveConflictBlockRef.current(block, choice);
    });
    if (!resolveCmdId) return;
    const activeUri = editor.getModel?.()?.uri?.toString?.();
    const registration = monaco.languages.registerCodeLensProvider("*", {
      provideCodeLenses(model) {
        if (activeUri && model.uri?.toString?.() !== activeUri) {
          return { lenses: [], dispose: () => {} };
        }
        const blocks = parseMergeConflicts(model.getValue?.() ?? "");
        const lenses: Array<{ range: InlineEditRange; command: { id: string; title: string; arguments: unknown[] } }> = [];
        for (const block of blocks) {
          const range = { startLineNumber: block.startLine, startColumn: 1, endLineNumber: block.startLine, endColumn: 1 };
          lenses.push(
            { range, command: { id: resolveCmdId, title: tr("采用当前更改"), arguments: [block.startLine, "current"] } },
            { range, command: { id: resolveCmdId, title: tr("采用传入更改"), arguments: [block.startLine, "incoming"] } },
            { range, command: { id: resolveCmdId, title: tr("保留双方更改"), arguments: [block.startLine, "both"] } },
          );
        }
        return { lenses, dispose: () => {} };
      },
    });
    return () => registration.dispose();
  }, [mergeConflicts.length > 0, editorEpoch, activeTab?.path, activeTab?.readOnly, tr]);

  useEffect(() => setCtxMenu(null), [workingDirectory]);

  useEffect(() => {
    if (saveStatus !== "saved") return;
    const timer = window.setTimeout(() => setSaveStatus("idle"), 1400);
    return () => window.clearTimeout(timer);
  }, [saveStatus]);

  // Consume open requests from other panels
  useEffect(() => {
    for (const request of editorOpenRequests) {
      if (openingRequestsRef.current.has(request)) continue;
      openingRequestsRef.current.add(request);
      void resolveUnqualifiedEditorPath(request.path, workingDirectory, request.exact).then((resolvedPath) => {
        const state = useAppStore.getState();
        if (!state.editorOpenRequests.includes(request)) return;
        const activate = state.activeEditorOpenRequestId === request.id;
        openEditorTab(resolvedPath, {
          activate: false,
          preview: request.preview,
          workspaceOwner: request.workspaceOwner,
          retryOnError: request.retryOnError,
        });
        if (activate) {
          handleSetActive(resolvedPath, { ...request, path: resolvedPath });
        }
        consumeEditorOpenRequest(request.id);
      }).catch((error: unknown) => {
        if (!useAppStore.getState().editorOpenRequests.includes(request)) return;
        consumeEditorOpenRequest(request.id);
        pushToast(tr("无法定位文件：{v0}", { v0: errorMessage(tr, error) }), "error", 5000);
      });
    }
  }, [editorOpenRequests, consumeEditorOpenRequest, openEditorTab, workingDirectory]);

  useEffect(() => {
    const pending = loadingTabsRef.current;
    for (const [id, read] of pending) {
      if (!workspaceRootsEqual(read.workspace, workingDirectory) || !tabs.some(tab => tab.id === id && tab.loading)
        && !(isCodeWorkbench && nativeTextFileWorkingCopies.findById(read.workspace, id)?.pendingResolve)) pending.delete(id);
    }
    for (const tab of tabs) {
      if (!tab.loading || tab.recoveryPending) continue;
      const read = pending.get(tab.id);
      // The pending read can establish a disk baseline without replacing edits.
      if (read && samePendingFileRead(read.tab, tab)) continue;
      pending.set(tab.id, { tab, workspace: workingDirectory });
      const loading = loadFileContent(tab);
      const copy = isCodeWorkbench && nativeTextFileWorkingCopies.findById(workingDirectory, tab.id);
      if (copy) nativeTextFileWorkingCopies.joinResolve(copy, loading);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, workingDirectory]);

  const applyFileSnapshot = (path: string, snapshot: FileSnapshot, preserveEdits = false) => {
    const warning = editorFileLimitReason(snapshot.content, snapshot.sizeBytes);
    markTabLoaded(path, warning ? "" : snapshot.content, null, snapshot.contentHash, {
      largeFile: Boolean(warning),
      loadWarning: warning,
      sizeBytes: snapshot.sizeBytes,
      readOnly: snapshot.readOnly,
      workspaceOwner: snapshot.workspaceOwner,
      encoding: snapshot.encoding,
      byteHash: snapshot.byteHash,
      preserveEdits,
    });
    return warning;
  };

  const loadFileContent = async (tab: EditorTab) => {
    if (tab.recoveryPending) return;
    const path = tab.path;
    const directory = workingDirectory;
    const epochKey = tab.id;
    // Automatic resolve follows the working-copy contract: a dirty or saving
    // buffer keeps its text, baseline and preferred codec. Draft recovery has
    // its own guarded adoption in markTabLoaded and still reads the disk side.
    if (!tab.draftRestorePending && (editorTabHasChanges(tab) || savingPathsRef.current.has(tab.id))) {
      const pendingEpoch = loadEpochRef.current.get(epochKey);
      useAppStore.setState((state) => {
        if (loadEpochRef.current.get(epochKey) !== pendingEpoch || !workspaceRootsEqual(directory, state.workingDirectory)) return {};
        const current = state.editorTabs.find(candidate => candidate.id === tab.id);
        if (!current?.loading || !samePendingFileRead(current, tab)) return {};
        return { editorTabs: state.editorTabs.map(candidate => candidate === current ? { ...candidate, loading: false } : candidate) };
      });
      return;
    }
    const epoch = (loadEpochRef.current.get(epochKey) ?? 0) + 1;
    loadEpochRef.current.set(epochKey, epoch);
    const commit = (callback: () => void) => {
      if (loadEpochRef.current.get(epochKey) !== epoch) return;
      if (!workspaceRootsEqual(directory, useAppStore.getState().workingDirectory)) return;
      const currentState = useAppStore.getState();
      const currentTab = currentState.editorTabs.find(entry => entry.id === tab.id) ?? (isCodeWorkbench ? nativeTextFileWorkingCopies.findById(directory, tab.id)?.tab : undefined);
      if (!currentTab?.loading || !samePendingFileRead(currentTab, tab)
        || savingPathsRef.current.has(tab.id)) return;
      // A clean initial read may acquire edits while it is pending. The store's
      // preserveEdits contract keeps those edits and establishes only the missing
      // disk baseline; an already resolved dirty buffer never starts this read.
      callback();
    };
    if (isImagePath(path) || isPdfPath(path) || !isEditablePath(path)) {
      commit(() => markTabLoaded(path, "", null, undefined, !isEditablePath(path) ? { readOnly: true } : undefined));
      return;
    }
    try {
      const requestOwner = resolveEditorWorkspaceOwner(tab.workspaceOwner, path, directory);
      const snapshot = await readFileSnapshot(path, directory, requestOwner, tab.diskEncoding ?? tab.encoding);
      if (snapshot != null) {
        commit(() => applyFileSnapshot(path, snapshot, true));
      } else {
        commit(() => markTabLoaded(path, "", `Could not read ${path}`, undefined, { preserveEdits: true }));
      }
    } catch (error) {
      const message = errorMessage(tr, error);
      if (isLargeFileError(message)) {
        commit(() => markTabLoaded(path, "", null, undefined, {
          largeFile: true,
          loadWarning: message,
          preserveEdits: true,
        }));
      } else {
        commit(() => markTabLoaded(path, "", message || `Could not read ${path}`, undefined, { preserveEdits: true }));
      }
    }
  };

  const revealEditorTarget = () => {
    const target = pendingRevealRef.current;
    if (!target) return false;
    const currentState = useAppStore.getState();
    if (target.conversationId !== currentState.conversationId
      || target.sessionId !== workspaceRequestOwner()?.session_id
      || !workspaceRootsEqual(target.workspaceRoot, currentState.workingDirectory)
      || !editorPathsEqual(target.path, currentState.activeTabPath, currentState.workingDirectory)
      || (target.focusOwner && (!target.focusOwner.isConnected || document.activeElement !== target.focusOwner))
      || (currentState.activeEditorOpenRequestId !== null && currentState.activeEditorOpenRequestId !== target.id)) {
      pendingRevealRef.current = null;
      navigating.current = false;
      return false;
    }
    const tab = currentState.editorTabs.find((item) => editorPathsEqual(item.path, target.path, currentState.workingDirectory));
    if (!tab || (target.tabId && tab.id !== target.tabId)) {
      pendingRevealRef.current = null;
      navigating.current = false;
      return false;
    }
    if (tab.loading || tab.error || tab.largeFile) return false;
    const editor = isCodeWorkbench && codeGroupsRef.current.activeGroup !== "primary"
      ? groupEditors.current.get(codeGroupsRef.current.activeGroup) as unknown as MonacoEditorInstance : editorRef.current;
    if (!editor) return false;
    const model = editor.getModel();
    const resource = model?.uri.path;
    const filePath = resource?.replace(/^\/(?=[A-Za-z]:\/)/, "");
    // A cached tab can activate before the wrapper switches its native model.
    if (isMarkdownPath(tab.path) ? resource !== `/${tab.id}`
      : !editorPathsEqual(filePath, tab.path, currentState.workingDirectory)) return false;
    if (target.line) {
      const lineNumber = Math.max(1, Math.floor(target.line));
      const column = Math.max(1, Math.floor(target.column ?? 1));
      if (target.endLine) {
        const endLineNumber = Math.min(target.endLine, model!.getLineCount());
        editor.setSelection?.({ startLineNumber: lineNumber, startColumn: column, endLineNumber,
          endColumn: target.endColumn ?? model!.getLineMaxColumn(endLineNumber) });
      } else editor.setPosition?.({ lineNumber, column });
      editor.revealPositionInCenter?.({ lineNumber, column });
      editor.revealLineInCenter?.(lineNumber);
    }
    if (!target.preserveFocus) editor.focus();
    refreshSelectionStatusRef.current?.();
    if (pendingRevealRef.current === target) {
      pendingRevealRef.current = null;
      navigating.current = false;
    }
    return true;
  };

  const handleSetActive = (path: string, target?: EditorTarget, explicitGroupId?: string) => {
    if (isCodeWorkbench) {
      const currentTabs = useAppStore.getState().editorTabs;
      const tab = currentTabs.find(tab => editorPathsEqual(tab.path, path, workingDirectory));
      if (tab) {
        const resolved = explicitGroupId ? { state: codeGroupsRef.current, groupId: explicitGroupId } : resolveGroupForOpen(codeGroupsRef.current, tab.id);
        codeGroupsRef.current = resolved.state;
        activateCodeGroup(resolved.groupId);
        const next = selectGroupInput(codeGroupsRef.current, resolved.groupId, tab, currentTabs, !tab.preview || !preferences.previewTabs);
        codeGroupsRef.current = next; setCodeGroups(next);
      }
    }
    if (activeTabPath && !editorPathsEqual(path, activeTabPath, workingDirectory)) {
      saveTabOnBlurRef.current(activeTabPath);
    }
    persistReadingPositionRef.current();
    if (target?.line && !navigating.current) {
      const position = editorRef.current?.getPosition();
      if (activeTabPath && position) navigation.record({ path: activeTabPath, line: position.lineNumber, column: position.column });
      navigation.record({ path, line: target.line, column: target.column ?? 1 }, true);
      navigating.current = true;
      refreshNavigation((version) => version + 1);
    } else if (!target?.line) {
      navigating.current = false;
    }
    const state = useAppStore.getState();
    pendingRevealRef.current = target ? {
      ...target, path, workspaceRoot: state.workingDirectory,
      conversationId: state.conversationId, sessionId: workspaceRequestOwner()?.session_id,
    } : null;
    setActiveTab(path);
    if (target) window.setTimeout(revealEditorTarget, 0);
  };

  useEffect(() => {
    if (!pendingRevealRef.current) return;
    const id = window.setTimeout(() => {
      revealEditorTarget();
    }, 0);
    return () => window.clearTimeout(id);
  }, [activeTabPath, workspaceActiveTabPath, tabs, activeTab?.loading, activeTab?.error, activeTab?.largeFile, editorEpoch]);

  const closeEditorPanel = () => {
    removePanel(editorSlotId);
  };

  const hideEditor = () => {
    if (chatSlot) focusPanel(chatSlot.id);
    else closeEditorPanel();
  };

  const saveTab = (tab: EditorTab, saveWorkspace: string, announce = false): Promise<SaveResult> => {
    if (tab.scmMultiDiffInput) {
      const input = tab.scmMultiDiffInput;
      if (!isNativeScmInputCurrent(input)) return Promise.resolve({ path: tab.path, status: "ignored" });
      const results: SaveResult[] = [];
      return nativeScmSaveOrRevert(input, async copy => {
        if (copy.isDirty()) results.push(await saveTabRef.current(copy.tab, copy.workspace, announce));
      }).then(current => ({ path: tab.path, status: !current ? "ignored" : results.find(result => result.status !== "saved")?.status ?? "saved" }));
    }
    const existing = savingPathsRef.current.get(tab.id);
    if (existing) {
      // Queue a follow-up save if edits happen while a save is already in flight
      // so rapid Cmd+S / auto-save never silently drops newer buffer changes.
      const prevQueued = queuedSaveMetaRef.current.get(tab.id);
      queuedSaveMetaRef.current.set(tab.id, {
        workspace: saveWorkspace,
        announce: Boolean(announce || prevQueued?.announce),
      });
      const existingFollowUp = queuedSavePromiseRef.current.get(tab.id);
      if (existingFollowUp) return existingFollowUp;
      const followUp = existing.then(async (firstResult): Promise<SaveResult> => {
        const queuedMeta = queuedSaveMetaRef.current.get(tab.id);
        queuedSaveMetaRef.current.delete(tab.id);
        queuedSavePromiseRef.current.delete(tab.id);
        if (!queuedMeta || firstResult.status === "conflict" || firstResult.status === "ignored") return firstResult;
        const latestState = useAppStore.getState();
        const latestWorkspace = workspaceRootsEqual(latestState.workingDirectory, queuedMeta.workspace)
          ? latestState : editorStateForWorkspace(queuedMeta.workspace);
        const latestTab = latestWorkspace.editorTabs.find((candidate) => candidate.id === tab.id) ?? nativeTextFileWorkingCopies.findById(queuedMeta.workspace, tab.id)?.tab;
        if (!latestTab || latestTab.readOnly || latestTab.loading || latestTab.error || latestTab.largeFile
          || !editorTabHasChanges(latestTab)) {
          return firstResult;
        }
        return saveTabRef.current(latestTab, queuedMeta.workspace, queuedMeta.announce);
      });
      queuedSavePromiseRef.current.set(tab.id, followUp);
      return followUp;
    }
    const request = (async (): Promise<SaveResult> => {
      const savePath = tab.path;
      let saveContent = tab.content;
      const saveOriginal = tab.original;
      const expectedHash = tab.contentHash ?? "";
      const expectedByteHash = tab.byteHash;
      const saveEncoding = tab.encoding ?? tab.diskEncoding;
      const sourceEncoding = tab.diskEncoding;
      const saveEncodingVersion = tab.encodingVersion ?? 0;
      const saveEpochKey = tab.id;
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, saveWorkspace)
        && editorPathsEqual(useAppStore.getState().activeTabPath, savePath, saveWorkspace)) setSaveStatus("idle");
      const saveEpoch = (loadEpochRef.current.get(saveEpochKey) ?? 0) + 1;
      loadEpochRef.current.set(saveEpochKey, saveEpoch);
      const saveOwner = resolveEditorWorkspaceOwner(tab.workspaceOwner, savePath, saveWorkspace);
      const ownsSaveFailure = (currentTab: EditorTab | undefined) => {
        const request = savingPathsRef.current.get(saveEpochKey), copy = nativeTextFileWorkingCopies.findById(saveWorkspace, saveEpochKey);
        const revertedSaved = request ? copy?.savedVersionAfterRevert(request, saveOriginal, tab.contentHash, expectedByteHash) : undefined;
        if (!currentTab || loadEpochRef.current.get(saveEpochKey) !== saveEpoch
          || currentTab.original !== saveOriginal && revertedSaved === undefined
          || (currentTab.contentHash ?? "") !== expectedHash || currentTab.byteHash !== expectedByteHash) return false;
        const currentOwner = resolveEditorWorkspaceOwner(currentTab.workspaceOwner, currentTab.path, saveWorkspace);
        return saveOwner?.session_id === currentOwner?.session_id && saveOwner?.conversation_id === currentOwner?.conversation_id
          && saveOwner?.environment_id === currentOwner?.environment_id;
      };
      try {
        if (useAppStore.getState().workbenchPreferences.formatOnSave && monacoRef.current) {
          const monaco = monacoRef.current;
          const model = monaco.editor.getModel(monaco.Uri.parse(editorModelUri(savePath, saveWorkspace)));
          if (model && !model.isDisposed?.()) {
            await formatEditorModel(monaco, model);
            if (model.isDisposed?.() || loadEpochRef.current.get(saveEpochKey) !== saveEpoch) {
              return { path: savePath, status: "ignored" };
            }
            const stateAfterFormat = useAppStore.getState();
            const wsAfterFormat = workspaceRootsEqual(stateAfterFormat.workingDirectory, saveWorkspace)
              ? stateAfterFormat : editorStateForWorkspace(saveWorkspace);
            const tabAfterFormat = wsAfterFormat.editorTabs.find((candidate) => candidate.id === saveEpochKey) ?? nativeTextFileWorkingCopies.findById(saveWorkspace, saveEpochKey)?.tab;
            if (!tabAfterFormat || tabAfterFormat.original !== saveOriginal || (tabAfterFormat.contentHash ?? "") !== expectedHash
              || tabAfterFormat.byteHash !== expectedByteHash) {
              return { path: tabAfterFormat?.path ?? savePath, status: "ignored" };
            }
            saveContent = model.getValue();
            useAppStore.getState().adoptEditorModelChanges([{ path: savePath, content: saveContent, original: saveOriginal, contentHash: expectedHash }], saveWorkspace);
          }
        }
        // Apply cached .editorconfig formatting rules (trim_trailing_whitespace, end_of_line, insert_final_newline)
        const resolvedCfg = getCachedEditorConfigForFile(saveWorkspace, savePath);
        const normalizedContent = applyEditorConfigToContent(saveContent, resolvedCfg);
        if (normalizedContent !== saveContent) {
          saveContent = normalizedContent;
          const monaco = monacoRef.current;
          const model = monaco?.editor.getModel(monaco.Uri.parse(editorModelUri(savePath, saveWorkspace)));
          if (model && !model.isDisposed?.()) {
            if (resolvedCfg.endOfLine && typeof model.setEOL === "function") {
              model.setEOL(
                resolvedCfg.endOfLine === "crlf"
                  ? monaco!.editor.EndOfLineSequence.CRLF
                  : monaco!.editor.EndOfLineSequence.LF,
              );
            }
            if (model.getValue() !== saveContent) {
              model.pushStackElement?.();
              model.applyEdits?.([{ range: model.getFullModelRange(), text: saveContent }]);
              model.pushStackElement?.();
            }
          }
          useAppStore.getState().adoptEditorModelChanges([{ path: savePath, content: saveContent, original: saveOriginal, contentHash: expectedHash }], saveWorkspace);
        }
        // Both single-file and project saves share the backend's guarded mutation
        // queue and acknowledge the exact submitted buffer, preserving newer edits.
        const result = commitEditorSession(savePath, saveWorkspace)
          ? (await saveCommitEditorFile(savePath, saveWorkspace, expectedHash, saveContent, { encoding: saveEncoding, sourceEncoding, expectedByteHash }))!
          : saveEncoding || sourceEncoding || expectedByteHash
          ? await compareWriteWorkspaceFile(savePath, expectedHash, saveContent, saveWorkspace, saveOwner, {
            encoding: saveEncoding, sourceEncoding, expectedByteHash,
          })
          : await compareWriteWorkspaceFile(savePath, expectedHash, saveContent, saveWorkspace, saveOwner);
        const state = useAppStore.getState();
        const workspace = workspaceRootsEqual(state.workingDirectory, saveWorkspace)
          ? state : editorStateForWorkspace(saveWorkspace);
        const currentTab = workspace.editorTabs.find((candidate) => candidate.id === saveEpochKey) ?? nativeTextFileWorkingCopies.findById(saveWorkspace, saveEpochKey)?.tab;
        const saveCopy = nativeTextFileWorkingCopies.findById(saveWorkspace, saveEpochKey);
        const savingRequest = savingPathsRef.current.get(saveEpochKey);
        const revertedSavedVersion = savingRequest ? saveCopy?.savedVersionAfterRevert(savingRequest, saveOriginal, tab.contentHash, expectedByteHash) : undefined;
        if (!currentTab || (currentTab.original !== saveOriginal && revertedSavedVersion === undefined) || (currentTab.contentHash ?? "") !== expectedHash
          || currentTab.byteHash !== expectedByteHash
          || loadEpochRef.current.get(saveEpochKey) !== saveEpoch) return { path: currentTab?.path ?? savePath, status: "ignored" };
        const currentOwner = resolveEditorWorkspaceOwner(currentTab.workspaceOwner, currentTab.path, saveWorkspace);
        if (saveOwner?.session_id !== currentOwner?.session_id
          || saveOwner?.conversation_id !== currentOwner?.conversation_id
          || saveOwner?.environment_id !== currentOwner?.environment_id) return { path: currentTab.path, status: "ignored" };
        const pathRenamed = !editorPathsEqual(currentTab.path, savePath, saveWorkspace);
        const ownerUriMoved = Boolean(
          saveOwner?.path_uri
          && currentOwner?.path_uri
          && saveOwner.path_uri !== currentOwner.path_uri,
        );
        const currentPath = currentTab.path;
        const isSecondaryVisible = Boolean(
          splitSecondaryPathRef.current
          && editorPathsEqual(splitSecondaryPathRef.current, currentPath, saveWorkspace),
        );
        const saveIsVisible = workspaceRootsEqual(state.workingDirectory, saveWorkspace)
          && (editorPathsEqual(state.activeTabPath, currentPath, saveWorkspace) || isSecondaryVisible);
        if (result.ok) {
          const nextSavedOwner = (pathRenamed || ownerUriMoved)
            ? (registeredSettingsEditorOwner(currentPath, saveWorkspace) ?? currentTab.workspaceOwner)
            : (registeredSettingsEditorOwner(currentPath, saveWorkspace) ?? workspaceFileOwner(result.file));
          if (currentTab.externalChanged && workspaceRootsEqual(state.workingDirectory, saveWorkspace)) {
            queueSaveWatchReconcile(currentTab, saveWorkspace);
          }
          const pendingWatch = pendingSaveWatchRef.current.get(tab.id);
          if (pendingWatch?.epoch === saveEpoch && pendingSaveWatchMatches(pendingWatch, currentTab)) {
            // The accepted save may supply the canonical owner for an initially
            // unqualified tab. Carry that same adoption into the deferred read.
            pendingWatch.tab = { ...currentTab, workspaceOwner: nextSavedOwner ?? currentTab.workspaceOwner };
            pendingWatch.owner = resolveEditorWorkspaceOwner(pendingWatch.tab.workspaceOwner, currentPath, saveWorkspace);
          }
          markTabSaved(
            currentPath,
            revertedSavedVersion ?? saveContent,
            result.file.content_hash,
            result.file.size_bytes ?? result.file.size,
            saveWorkspace,
            nextSavedOwner,
            result.file.encoding || saveEncoding ? {
              encoding: result.file.encoding ?? saveEncoding,
              byteHash: result.file.byte_hash,
              encodingVersion: saveEncodingVersion,
              diskContent: result.file.content,
            } : undefined,
          );
          setCompareView((prev) => (
            prev
            && prev.kind === "saved"
            && prev.tabId === tab.id
            && workspaceRootsEqual(prev.workspaceRoot, saveWorkspace)
            && editorPathsEqual(prev.path, currentPath, saveWorkspace)
              ? { ...prev, original: result.file.content }
              : prev
          ));
          if (saveIsVisible) {
            setSaveStatus("saved");
            if (announce) pushToast(tr("已保存 {v0}", { v0: basename(currentPath) }), "success", 1600);
          }
          return { path: currentPath, status: "saved" };
        }
        if (saveIsVisible) setSaveStatus("error");
        if (result.conflict) {
          markTabExternalChanged(currentPath, { workspaceRoot: saveWorkspace });
          if (announce && saveIsVisible) pushToast(tr("{v0} 已在磁盘上更改。为避免覆盖，已跳过保存。", { v0: basename(currentPath) }), "warning", 4200);
          return { path: currentPath, status: "conflict" };
        }
        if (announce && saveIsVisible) pushToast(result.message || tr("保存失败：{v0}", { v0: basename(currentPath) }), "error", 3500);
        return { path: currentPath, status: "failed" };
      } catch (error) {
        const current = useAppStore.getState();
        const workspace = workspaceRootsEqual(current.workingDirectory, saveWorkspace)
          ? current : editorStateForWorkspace(saveWorkspace);
        const currentTab = workspace.editorTabs.find((candidate) => candidate.id === saveEpochKey) ?? nativeTextFileWorkingCopies.findById(saveWorkspace, saveEpochKey)?.tab;
        if (!ownsSaveFailure(currentTab)) return { path: currentTab?.path ?? savePath, status: "ignored" };
        const isSecondaryVisible = Boolean(
          currentTab
          && splitSecondaryPathRef.current
          && editorPathsEqual(splitSecondaryPathRef.current, currentTab.path, saveWorkspace),
        );
        if (workspaceRootsEqual(current.workingDirectory, saveWorkspace)
          && currentTab
          && (editorPathsEqual(current.activeTabPath, currentTab.path, saveWorkspace) || isSecondaryVisible)) {
          setSaveStatus("error");
          if (announce) pushToast(tr("保存失败：{v0}", { v0: errorMessage(tr, error) }), "error", 3500);
        }
        return { path: currentTab?.path ?? savePath, status: "failed" };
      } finally {
        savingPathsRef.current.delete(saveEpochKey);
        const pendingWatch = pendingSaveWatchRef.current.get(saveEpochKey);
        pendingSaveWatchRef.current.delete(saveEpochKey);
        const state = useAppStore.getState();
        const currentTab = state.editorTabs.find(candidate => candidate.id === saveEpochKey);
        if (pendingWatch && currentTab && pendingWatch.epoch === saveEpoch
          && loadEpochRef.current.get(saveEpochKey) === saveEpoch
          && workspaceRootsEqual(state.workingDirectory, pendingWatch.workspace)
          && state.conversationId === pendingWatch.conversationId && pendingSaveWatchMatches(pendingWatch, currentTab)) {
          void reloadFileFromDisk(currentTab.path, { silent: true, preserveEdits: true });
        }
      }
    })();
    savingPathsRef.current.set(tab.id, request);
    const copy = nativeTextFileWorkingCopies.findById(saveWorkspace, tab.id);
    if (copy) nativeTextFileWorkingCopies.joinSave(copy, request);
    return request;
  };
  const saveTabRef = useRef(saveTab);
  saveTabRef.current = saveTab;
  const saveTabOnBlurRef = useRef<(targetPath?: string | null) => void>(() => {});
  saveTabOnBlurRef.current = (targetPath) => {
    const state = useAppStore.getState();
    if (state.workbenchPreferences.autoSave !== "onFocusChange" || !state.workingDirectory) return;
    const lookupPath = targetPath ?? state.activeTabPath;
    if (!lookupPath) return;
    const target = state.editorTabs.find((entry) => editorPathsEqual(entry.path, lookupPath, state.workingDirectory));
    if (!target || target.readOnly || target.loading || target.error || target.largeFile
      || target.externalChanged || !editorTabHasChanges(target)) return;
    void saveTabRef.current(target, state.workingDirectory, false);
  };
  useLayoutEffect(() => {
    if (!isCodeWorkbench) return;
    nativeTextFileWorkingCopies.bindHost({
      preferences: () => useAppStore.getState().workbenchPreferences,
      isOpened: copy => {
        const state = useAppStore.getState();
        return workspaceRootsEqual(state.workingDirectory, copy.workspace) && state.editorTabs.some(tab => tab.id === copy.tab.id
          || tab.scmMultiDiffInput && nativeScmWorkingCopies(tab.scmMultiDiffInput).includes(copy));
      },
      reopen: copy => {
        const state = useAppStore.getState();
        if (workspaceRootsEqual(state.workingDirectory, copy.workspace)) state.openEditorTab(copy.tab.path, { activate: false, preview: false });
      },
      save: copy => saveTabRef.current(copy.tab, copy.workspace, false),
      changed: copy => {
        const state = useAppStore.getState();
        const owner = workspaceRootsEqual(state.workingDirectory, copy.workspace) ? state : editorStateForWorkspace(copy.workspace);
        const tab = owner.editorTabs.find(tab => tab.id === copy.tab.id);
        if (tab && tab.content !== copy.tab.content && tab.original === copy.tab.original
          && workspaceRootsEqual(state.workingDirectory, copy.workspace)) state.updateTabContent(tab.path, copy.tab.content);
        const liveTab = useAppStore.getState().editorTabs.find(tab => tab.id === copy.tab.id);
        if (liveTab && liveTab.nativeDirty !== copy.tab.nativeDirty && liveTab.content === copy.tab.content && liveTab.original === copy.tab.original
          && workspaceRootsEqual(state.workingDirectory, copy.workspace)) {
          useAppStore.setState(current => ({ editorTabs: current.editorTabs.map(tab => tab.id === copy.tab.id ? { ...tab, nativeDirty: copy.tab.nativeDirty } : tab) }));
        }
        const latest = useAppStore.getState();
        const currentOwner = workspaceRootsEqual(latest.workingDirectory, copy.workspace) ? latest : editorStateForWorkspace(copy.workspace);
        persistEditorTabs(currentOwner.editorTabs, copy.workspace, currentOwner);
      },
    });
  }, [isCodeWorkbench]);
  useLayoutEffect(() => {
    if (!isCodeWorkbench) return;
    nativeTextFileWorkingCopies.observeOpenTabs(workingDirectory, tabs);
    const monaco = monacoRef.current;
    if (monaco) for (const copy of nativeTextFileWorkingCopies.workingCopies(workingDirectory)) {
      const model = monaco.editor.getModel(monaco.Uri.parse(editorModelUri(copy.tab.path, workingDirectory)));
      if (model && !model.isDisposed?.()) copy.attachModel(model);
    }
  }, [tabs, workingDirectory, editorEpoch, isCodeWorkbench]);
  useEffect(() => {
    if (!isCodeWorkbench) return;
    for (const copy of nativeTextFileWorkingCopies.workingCopies()) copy.scheduleAutoSave();
  }, [preferences.autoSave, preferences.autoSaveDelay, isCodeWorkbench]);

  const autoSaveTimersRef = useRef(
    new Map<string, { timerId: number; content: string; delay: number; workspace: string }>(),
  );
  useEffect(() => () => {
    for (const entry of autoSaveTimersRef.current.values()) {
      window.clearTimeout(entry.timerId);
    }
    autoSaveTimersRef.current.clear();
  }, []);
  useEffect(() => {
    const timers = autoSaveTimersRef.current;
    if (isCodeWorkbench || preferences.autoSave !== "afterDelay" || !workingDirectory) {
      for (const entry of timers.values()) window.clearTimeout(entry.timerId);
      timers.clear();
      return;
    }
    const delay = Math.max(200, Number(preferences.autoSaveDelay) || 1000);
    const activeDirtyIds = new Set<string>();
    for (const tab of tabs) {
      if (tab.readOnly || tab.loading || tab.error || tab.largeFile
        || tab.externalChanged || !editorTabHasChanges(tab)) continue;
      activeDirtyIds.add(tab.id);
      const existing = timers.get(tab.id);
      if (
        existing
        && existing.content === tab.content
        && existing.delay === delay
        && workspaceRootsEqual(existing.workspace, workingDirectory)
      ) {
        continue;
      }
      if (existing) window.clearTimeout(existing.timerId);
      const targetTabId = tab.id;
      const targetWorkspace = workingDirectory;
      const timerId = window.setTimeout(() => {
        timers.delete(targetTabId);
        const current = useAppStore.getState();
        if (!workspaceRootsEqual(current.workingDirectory, targetWorkspace)) return;
        const latest = current.editorTabs.find((entry) => entry.id === targetTabId);
        if (!latest || latest.readOnly || latest.loading || latest.error || latest.largeFile
          || latest.externalChanged || !editorTabHasChanges(latest)) return;
        void saveTabRef.current(latest, targetWorkspace, false);
      }, delay);
      timers.set(tab.id, { timerId, content: tab.content, delay, workspace: workingDirectory });
    }
    for (const [tabId, entry] of [...timers.entries()]) {
      if (!activeDirtyIds.has(tabId)) {
        window.clearTimeout(entry.timerId);
        timers.delete(tabId);
      }
    }
  }, [preferences.autoSave, preferences.autoSaveDelay, tabs, workingDirectory, isCodeWorkbench]);

  const saveTargetTab = async (targetTab: EditorTab | null) => {
    if (!targetTab) {
      pushToast(tr("当前未打开文件。"), "info", 1600);
      return;
    }
    if (targetTab.scmMultiDiffInput) { await saveTab(targetTab, workingDirectory, true); return; }
    if (targetTab.readOnly) {
      pushToast(tr("该文件由 MiniCode 生成，仅供只读查看。"), "info", 2400);
      return;
    }
    if (targetTab.largeFile) {
      pushToast(tr("{v0} 未加载到编辑器中。", { v0: basename(targetTab.path) }), "warning", 2400);
      return;
    }
    const targetDirty = !targetTab.readOnly && editorTabHasChanges(targetTab);
    if (!targetDirty) {
      if (activeTab && editorPathsEqual(activeTab.path, targetTab.path, workingDirectory)) {
        setSaveStatus("saved");
      }
      pushToast(tr("{v0} 已保存。", { v0: basename(targetTab.path) }), "info", 1400);
      return;
    }
    await saveTab(targetTab, workingDirectory, true);
  };

  const save = async () => {
    const group = isCodeWorkbench ? codeGroupsRef.current.groups.find(group => group.id === codeGroupsRef.current.activeGroup) : undefined;
    await saveTargetTab(group ? useAppStore.getState().editorTabs.find(tab => tab.id === group.active) ?? null : activeTab);
  };

  const saveAll = async () => {
    const snapshot = useAppStore.getState();
    const saveWorkspace = snapshot.workingDirectory;
    const dirtyTabs = [...new Map([...snapshot.editorTabs.filter(tab => !tab.scmMultiDiffInput),
      ...nativeTextFileWorkingCopies.workingCopies(saveWorkspace).map(copy => copy.tab)]
      .filter((tab) => !tab.readOnly && !tab.loading && !tab.error && !tab.largeFile && editorTabHasChanges(tab)).map(tab => [tab.id, tab])).values()];
    if (!dirtyTabs.length) {
      pushToast(tr("所有文件均已保存。"), "info", 1400);
      return;
    }
    const results: SaveResult[] = [];
    for (const requestedTab of dirtyTabs) {
      const pending = savingPathsRef.current.get(requestedTab.id);
      const settled = pending ? await pending : undefined;
      if (settled && settled.status !== "saved") {
        results.push(settled);
        continue;
      }
      const current = useAppStore.getState();
      const workspace = workspaceRootsEqual(current.workingDirectory, saveWorkspace)
        ? current : editorStateForWorkspace(saveWorkspace);
      // A preceding request may have awaited a rename or workspace switch. Save
      // the same buffer at its current path within the original workspace.
      const tab = workspace.editorTabs.find((candidate) => candidate.id === requestedTab.id) ?? nativeTextFileWorkingCopies.findById(saveWorkspace, requestedTab.id)?.tab;
      if (tab && editorTabHasChanges(tab)) results.push(await saveTab(tab, saveWorkspace));
      else if (settled) results.push(settled);
    }
    const saved = results.filter((result) => result.status === "saved").length;
    const conflicts = results.filter((result) => result.status === "conflict").map((result) => result.path);
    const failures = results.filter((result) => result.status === "failed").map((result) => result.path);
    const scope = workspaceRootsEqual(useAppStore.getState().workingDirectory, saveWorkspace) ? "" : `${saveWorkspace}：`;
    const summary = [
      tr("{v0}已保存 {v1} 个文件", { v0: scope, v1: saved }),
      conflicts.length ? tr("磁盘冲突：{v0}", { v0: conflicts.join("、") }) : "",
      failures.length ? tr("保存失败：{v0}", { v0: failures.join("、") }) : "",
    ].filter(Boolean).join("；");
    pushToast(summary, failures.length ? "error" : conflicts.length ? "warning" : saved ? "success" : "info", failures.length || conflicts.length ? 6000 : 1800);
  };

  const previousWorkspaceRef = useRef(workingDirectory);
  useEffect(() => {
    if (workspaceRootsEqual(previousWorkspaceRef.current, workingDirectory)) return;
    previousWorkspaceRef.current = workingDirectory;
    for (const tab of tabs) {
      if (tab.loading || isPreviewableMediaPath(tab.path)
        || savingPathsRef.current.has(tab.id)) continue;
      void reloadFileFromDisk(tab.path, { silent: true, preserveEdits: true });
    }
    // Reload cached buffers once when their workspace becomes visible again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workingDirectory]);

  useEffect(() => {
    if (!activeTab) {
      setBufferFormat({ insertSpaces: preferences.insertSpaces, tabSize: preferences.tabSize, eol: "LF" });
      return;
    }
    const monaco = monacoRef.current;
    const rawModel = (editorRef.current?.getModel?.() as import("monaco-editor").editor.ITextModel | null | undefined)
      ?? (monaco?.editor?.getModel && activeMonacoUri ? monaco.editor.getModel(monaco.Uri.parse(activeMonacoUri)) : null);
    const model = rawModel && !(rawModel as { isDisposed?: () => boolean }).isDisposed?.() ? rawModel : null;
    const manualOverride = manualIndentOverridesRef.current.get(activeTab.id);
    if (model && manualOverride && typeof model.updateOptions === "function") {
      const currentOpts = typeof model.getOptions === "function" ? model.getOptions() : undefined;
      if (
        !currentOpts
        || currentOpts.insertSpaces !== manualOverride.insertSpaces
        || currentOpts.tabSize !== manualOverride.tabSize
        || currentOpts.indentSize !== manualOverride.tabSize
      ) {
        model.updateOptions({
          insertSpaces: manualOverride.insertSpaces,
          tabSize: manualOverride.tabSize,
          indentSize: manualOverride.tabSize,
        });
      }
    }
    const sync = () => {
      const fallbackEol: "LF" | "CRLF" = (activeTab.content ?? "").includes("\r\n") ? "CRLF" : "LF";
      if (!model || typeof model.getOptions !== "function") {
        setBufferFormat({ insertSpaces: preferences.insertSpaces, tabSize: preferences.tabSize, eol: fallbackEol });
        return;
      }
      const opts = model.getOptions();
      const eolSeq = typeof model.getEndOfLineSequence === "function" ? model.getEndOfLineSequence() : undefined;
      const eol: "LF" | "CRLF" = eolSeq === 1 ? "CRLF" : eolSeq === 0 ? "LF" : fallbackEol;
      setBufferFormat({
        insertSpaces: typeof opts?.insertSpaces === "boolean" ? opts.insertSpaces : preferences.insertSpaces,
        tabSize: typeof opts?.tabSize === "number" ? opts.tabSize : preferences.tabSize,
        eol,
      });
    };
    sync();
    const optSub = model && typeof model.onDidChangeOptions === "function" ? model.onDidChangeOptions(sync) : undefined;
    const contentSub = model && typeof model.onDidChangeContent === "function" ? model.onDidChangeContent(sync) : undefined;
    return () => {
      optSub?.dispose?.();
      contentSub?.dispose?.();
    };
  }, [activeTab, activeMonacoUri, editorEpoch, preferences.insertSpaces, preferences.tabSize]);

  const reloadFileFromDisk = async (
    path: string,
    { silent = false, preserveEdits = false, encoding }: { silent?: boolean; preserveEdits?: boolean; encoding?: string } = {},
  ) => {
    const stateAtRequest = useAppStore.getState();
    const tabAtRequest = stateAtRequest.editorTabs.find((tab) => editorPathsEqual(tab.path, path, stateAtRequest.workingDirectory));
    if (!tabAtRequest) return;
    // Native text-file resolves join the existing resource resolve. A file
    // watcher must not advance the epoch and retire an explicit hard Revert.
    const reverting = isCodeWorkbench && preserveEdits ? pendingHardRevertsRef.current.get(tabAtRequest.id) : undefined;
    if (reverting) { await reverting; return; }
    const directory = stateAtRequest.workingDirectory;
    const epochKey = tabAtRequest.id;
    const epoch = (loadEpochRef.current.get(epochKey) ?? 0) + 1;
    loadEpochRef.current.set(epochKey, epoch);
    const canCommit = () => {
      if (loadEpochRef.current.get(epochKey) !== epoch) return false;
      const currentState = useAppStore.getState();
      if (!workspaceRootsEqual(currentState.workingDirectory, directory)) return false;
      const currentTab = currentState.editorTabs.find((tab) => editorPathsEqual(tab.path, path, currentState.workingDirectory));
      return Boolean(
        currentTab
        && currentTab.id === tabAtRequest.id
        && (preserveEdits || currentTab === tabAtRequest)
        && currentTab.original === tabAtRequest.original
        && currentTab.contentHash === tabAtRequest.contentHash
        && currentTab.byteHash === tabAtRequest.byteHash
        && currentTab.encodingVersion === tabAtRequest.encodingVersion
        && currentTab.workspaceOwner === tabAtRequest.workspaceOwner,
      );
    };
    try {
      const requestOwner = resolveEditorWorkspaceOwner(tabAtRequest.workspaceOwner, path, directory);
      const snapshot = await readFileSnapshot(path, directory, requestOwner, encoding ?? tabAtRequest.diskEncoding ?? tabAtRequest.encoding);
      if (snapshot == null) throw new Error(tr("无法读取 {v0}", { v0: path }));
      if (!canCommit()) return;
      const currentTab = useAppStore.getState().editorTabs.find((tab) => editorPathsEqual(tab.path, path, directory))!;
      const diskChanged = currentTab.byteHash && snapshot.byteHash
        ? currentTab.byteHash !== snapshot.byteHash
        : snapshot.content !== (currentTab.diskContent ?? currentTab.original);
      if (preserveEdits && !diskChanged) {
        if (currentTab.externalChanged) markTabExternalChanged(path, { changed: false });
        return;
      }
      if (preserveEdits && editorTabHasChanges(currentTab)) {
        markTabExternalChanged(path, { changed: diskChanged });
        setCompareView((prev) => (
          prev
          && prev.kind === "saved"
          && prev.tabId === currentTab.id
          && workspaceRootsEqual(prev.workspaceRoot, directory)
          && editorPathsEqual(prev.path, path, directory)
            ? { ...prev, original: snapshot.content }
            : prev
        ));
        return;
      }
      const warning = applyFileSnapshot(path, snapshot);
      setCompareView((prev) => (
        prev
        && !prev.scmContext
        && prev.tabId === currentTab.id
        && workspaceRootsEqual(prev.workspaceRoot, directory)
        && editorPathsEqual(prev.path, path, directory)
          ? {
              ...prev,
              original: prev.kind === "saved" ? snapshot.content : prev.original,
              modified: snapshot.content,
            }
          : prev
      ));
      if (!silent) pushToast(warning || tr("已从磁盘重新加载 {v0}。", { v0: basename(path) }), warning ? "warning" : "success", warning ? 3500 : 1800);
    } catch (error) {
      if (!canCommit()) return;
      const message = errorMessage(tr, error);
      const currentTab = useAppStore.getState().editorTabs.find((tab) => editorPathsEqual(tab.path, path, directory))!;
      if (isLargeFileError(message) && (!preserveEdits || !editorTabHasChanges(currentTab))) {
        markTabLoaded(path, "", null, undefined, { largeFile: true, loadWarning: message });
      } else if (!isOwnerOrPermissionWorkspaceError(message)) {
        markTabExternalChanged(path);
      }
      if (!silent) pushToast(message || tr("无法重新加载 {v0}。", { v0: basename(path) }), "error", 3500);
    }
  };

  const openEncodingPicker = () => {
    const state = useAppStore.getState();
    const tab = state.editorTabs.find(entry => editorPathsEqual(entry.path, state.activeTabPath, state.workingDirectory));
    if (!tab || tab.loading || tab.error || tab.largeFile || !isEditablePath(tab.path)) return;
    setEncodingPicker({ tabId: tab.id, path: tab.path, workspaceRoot: state.workingDirectory,
      conversationId: state.conversationId, owner: tab.workspaceOwner });
  };
  const changeEncoding = async (action: EditorEncodingAction, encoding: EditorEncodingId) => {
    const context = encodingPicker;
    setEncodingPicker(null);
    if (!context) return;
    const target = () => {
      const state = useAppStore.getState();
      if (!workspaceRootsEqual(state.workingDirectory, context.workspaceRoot) || state.conversationId !== context.conversationId) return undefined;
      return state.editorTabs.find(tab => tab.id === context.tabId && tab.workspaceOwner === context.owner
        && editorPathsEqual(tab.path, context.path, context.workspaceRoot));
    };
    const tab = target();
    if (!tab || tab.loading || tab.error || tab.largeFile) return;
    if (action === "save") {
      if (tab.readOnly) return;
      useAppStore.getState().setEditorTabEncoding(tab.path, encoding);
      const pending = target();
      if (pending) await saveTabRef.current(pending, context.workspaceRoot, false);
    } else {
      if (editorTabHasChanges(tab)) {
        const { showConfirm } = await import("../overlays/DialogService");
        const confirmed = await showConfirm({
          title: locale === "en-US" ? "Reopen with Encoding" : "通过编码重新打开",
          message: <>{locale === "en-US"
            ? "Do you want to revert the active text editor and reopen with a different encoding?"
            : "是否还原活动文本编辑器并使用其他编码重新打开？"}<br />{locale === "en-US"
            ? "This will discard any unsaved changes." : "这将放弃所有未保存的更改。"}</>,
          confirmLabel: locale === "en-US" ? "Discard Changes and Reopen" : "放弃更改并重新打开",
          cancelLabel: locale === "en-US" ? "Cancel" : "取消", initialFocus: "cancel",
        });
        if (!confirmed || target() !== tab) return;
      }
      if (target() !== tab) return;
      await reloadFileFromDisk(tab.path, { encoding, silent: true });
    }
    editorRef.current?.focus();
  };
  useEffect(() => {
    const selected = tabs.find(tab => editorPathsEqual(tab.path, workspaceActiveTabPath, workingDirectory));
    if (encodingPicker && (selected?.id !== encodingPicker.tabId
      || !workspaceRootsEqual(workingDirectory, encodingPicker.workspaceRoot)
      || conversationId !== encodingPicker.conversationId)) setEncodingPicker(null);
  }, [tabs, workspaceActiveTabPath, workingDirectory, conversationId, encodingPicker]);

  // External changes follow the same contract as established editors: clean
  // buffers track disk automatically; dirty buffers keep user edits and expose
  // an explicit reload decision. Events during saves are reconciled after the
  // acknowledgement; matching bytes identify a save echo without a time window.
  const lastFileChangeSeqByWorkspaceRef = useRef(new Map<string, number>());
  useEffect(() => {
    const workspaceKey = normalizeWorkspaceRoot(workingDirectory);
    if (!workspaceKey) return;
    const workspaceChanges = fileChanges.filter((change) => workspaceRootsEqual(change.workspaceRoot, workingDirectory));
    const latestSequence = workspaceChanges.at(-1)?.sequence ?? 0;
    const prevSequence = lastFileChangeSeqByWorkspaceRef.current.get(workspaceKey) ?? 0;
    if (latestSequence < prevSequence) {
      lastFileChangeSeqByWorkspaceRef.current.set(workspaceKey, latestSequence);
      return;
    }
    if (latestSequence === prevSequence) return;
    const newChanges = workspaceChanges.filter((change) => change.sequence > prevSequence);
    lastFileChangeSeqByWorkspaceRef.current.set(workspaceKey, latestSequence);
    const changedPaths = new Map(newChanges.map((change) => [editorPathComparisonKey(change.path, workingDirectory), change]));
    for (const change of changedPaths.values()) {
      const currentState = useAppStore.getState();
      if (!workspaceRootsEqual(currentState.workingDirectory, workingDirectory)) break;
      const isDeleteEvent = change.event === "delete" || change.event === "deleted";
      if (isDeleteEvent) {
        const changeKey = editorPathComparisonKey(change.path, currentState.workingDirectory);
        for (const candidate of currentState.editorTabs) {
          if (isImagePath(candidate.path) || isPdfPath(candidate.path)) continue;
          const tabKey = editorPathComparisonKey(candidate.path, currentState.workingDirectory);
          if (tabKey === changeKey || (changeKey && tabKey.startsWith(`${changeKey}/`))) {
            if (savingPathsRef.current.has(candidate.id)) queueSaveWatchReconcile(candidate, workingDirectory);
            markTabExternalChanged(candidate.path);
          }
        }
        continue;
      }
      const tab = currentState.editorTabs.find((candidate) =>
        editorPathsEqual(candidate.path, change.path, currentState.workingDirectory));
      if (!tab) continue;
      // Media viewers subscribe to the changed path through useRawFileUrl.
      if (isImagePath(tab.path) || isPdfPath(tab.path)) continue;
      if (savingPathsRef.current.has(tab.id)) {
        queueSaveWatchReconcile(tab, workingDirectory);
        continue;
      }
      if (tab.loading) {
        markTabExternalChanged(tab.path);
        continue;
      }
      void reloadFileFromDisk(tab.path, { silent: true, preserveEdits: true });
    }
    // reloadFileFromDisk intentionally reads the latest workingDirectory and
    // store snapshot; fileChanges + workingDirectory are the event fences.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileChanges, workingDirectory, markTabExternalChanged]);

  const revertTab = (requested: EditorTab, directory: string, announce = true): Promise<boolean> => {
    if (requested.scmMultiDiffInput) return nativeScmSaveOrRevert(requested.scmMultiDiffInput,
      copy => revertTabRef.current(copy.tab, copy.workspace, announce));
    const state = useAppStore.getState();
    if (!isCodeWorkbench || !workspaceRootsEqual(state.workingDirectory, directory)) return Promise.resolve(false);
    const tab = state.editorTabs.find(tab => tab.id === requested.id && editorPathsEqual(tab.path, requested.path, directory))
      ?? nativeTextFileWorkingCopies.findById(directory, requested.id)?.tab;
    const copy = tab && nativeTextFileWorkingCopies.findById(directory, tab.id);
    if (!tab || !copy || copy.isDisposed() || tab.loading || tab.recoveryPending) return Promise.resolve(false);
    const pending = pendingHardRevertsRef.current.get(tab.id);
    if (pending) return pending;
    if (copy.tab !== tab) copy.update(tab);
    // A running save makes native resolve return immediately. Keep that save's
    // ACK owner while updating the logical saved buffer version on Revert.
    const epoch = (loadEpochRef.current.get(tab.id) ?? 0) + (copy.pendingSave || savingPathsRef.current.has(tab.id) ? 0 : 1);
    loadEpochRef.current.set(tab.id, epoch);
    const previousResolve = copy.pendingResolve;
    const conversationId = state.conversationId, runtimeOwner = workspaceRequestOwner();
    const requestOwner = resolveEditorWorkspaceOwner(tab.workspaceOwner, tab.path, directory);
    const ownsResource = () => {
      const current = useAppStore.getState(), owner = workspaceRequestOwner();
      if (loadEpochRef.current.get(tab.id) !== epoch || !workspaceRootsEqual(current.workingDirectory, directory)
        || current.conversationId !== conversationId || owner?.session_id !== runtimeOwner?.session_id
        || owner?.conversation_id !== runtimeOwner?.conversation_id || owner?.environment_id !== runtimeOwner?.environment_id
        || copy.isDisposed() || nativeTextFileWorkingCopies.get(directory, tab.path) !== copy) return false;
      const latest = current.editorTabs.find(value => value.id === tab.id && editorPathsEqual(value.path, tab.path, directory)) ?? copy.tab;
      if (!latest || latest.original !== tab.original || latest.contentHash !== tab.contentHash || latest.byteHash !== tab.byteHash
        || editorScmOwnerKey(latest.workspaceOwner) !== editorScmOwnerKey(tab.workspaceOwner)
        || editorScmOwnerKey(resolveEditorWorkspaceOwner(latest.workspaceOwner, latest.path, directory)) !== editorScmOwnerKey(requestOwner)) return false;
      if (copy.tab !== latest) copy.update(latest);
      return true;
    };
    let resolvedFromDisk = false;
    const request = copy.revert(async (): Promise<NativeTextFileRevertResult> => {
      if (previousResolve) { try { await previousResolve; } catch { /* The manager still retries the forced resolve. */ } }
      if (!ownsResource()) return { status: "ignored" };
      // Installed model.resolve keeps dirty/newer buffers and a running save.
      if (copy.isDirty() || copy.pendingSave || savingPathsRef.current.has(tab.id)) return { status: "unchanged" };
      const version = copy.versionId, encodingVersion = copy.tab.encodingVersion;
      let snapshot: FileSnapshot | null;
      try { snapshot = await readFileSnapshot(tab.path, directory, requestOwner, tab.diskEncoding ?? tab.encoding); }
      catch (failure) {
        if (!ownsResource()) return { status: "ignored" };
        const fsError = failure as { fileOperationResult?: number; code?: string };
        // Electron serializes native fs errors into the invocation message;
        // preserve the provider's exact ENOENT -> EntryNotFound translation.
        if (failure instanceof ApiError && failure.status === 404 || fsError?.fileOperationResult === 1 || fsError?.code === "ENOENT"
          || failure instanceof Error && /\bENOENT:/.test(failure.message)) return { status: "missing" };
        copy.inOrphanMode = false;
        throw failure;
      }
      if (!ownsResource()) return { status: "ignored" };
      copy.inOrphanMode = false;
      if (copy.versionId !== version || copy.tab.encodingVersion !== encodingVersion) return { status: "unchanged" };
      if (!snapshot) throw new Error(tr("无法读取 {v0}", { v0: tab.path }));
      const warning = editorFileLimitReason(snapshot.content, snapshot.sizeBytes);
      if (warning) throw new Error(warning);
      resolvedFromDisk = true;
      return { status: "resolved", tab: {
        ...copy.tab, content: snapshot.content, original: snapshot.content, contentHash: snapshot.contentHash,
        diskContent: snapshot.content, byteHash: snapshot.byteHash, sizeBytes: snapshot.sizeBytes,
        encoding: snapshot.encoding ?? copy.tab.encoding, diskEncoding: snapshot.encoding ?? copy.tab.diskEncoding,
        encodingDirty: false, nativeDirty: undefined, workspaceOwner: snapshot.workspaceOwner ?? copy.tab.workspaceOwner,
        loading: false, error: null, loadWarning: null, largeFile: false, readOnly: Boolean(snapshot.readOnly),
        externalChanged: false, draftRestorePending: false, draftRestored: false, recoveryPending: false,
      } };
    }, next => {
      if (!ownsResource()) return false;
      useAppStore.setState(current => ({ editorTabs: current.editorTabs.map(value => value.id === tab.id ? next : value) }));
      if (resolvedFromDisk) {
        const model = monacoRef.current?.editor.getModel(monacoRef.current.Uri.parse(editorModelUri(tab.path, directory)));
        if (!useAppStore.getState().editorTabs.some(value => value.id === tab.id) && model && model.getValue() !== next.content) model.setValue(next.content);
        notifyTrackedEditModelBaseline({ workspaceRoot: directory, path: tab.path, original: next.diskContent ?? next.original, contentHash: next.contentHash, sizeBytes: next.sizeBytes });
        setCompareView(previous => previous && !previous.scmContext && previous.tabId === tab.id
          && workspaceRootsEqual(previous.workspaceRoot, directory) && editorPathsEqual(previous.path, tab.path, directory)
          ? { ...previous, original: previous.kind === "saved" ? next.content : previous.original, modified: next.content } : previous);
      }
      return true;
    }).catch(failure => {
      if (announce && ownsResource()) pushToast(errorMessage(tr, failure), "error", 3500);
      return false;
    }).finally(() => pendingHardRevertsRef.current.delete(tab.id));
    pendingHardRevertsRef.current.set(tab.id, request);
    nativeTextFileWorkingCopies.joinResolve(copy, request);
    return request;
  };
  const revertTabRef = useRef(revertTab);
  revertTabRef.current = revertTab;

  const openActiveFileDiff = () => {
    if (!activeTabPath || !activeGitChange?.patch) return;
    setDiffReviewState({
      requestId: `editor-diff-${activeTabPath}`,
      toolName: tr("文件改动"),
      diff: activeGitChange.patch,
      files: [{
        path: activeGitChange.path,
        patch: activeGitChange.patch,
        additions: activeGitChange.additions,
        deletions: activeGitChange.deletions,
      }],
      selectedPath: activeGitChange.path,
      status: "viewing",
      mode: "view",
      fileDecisions: {},
      lineComments: [],
    });
    setRightStackTab("diff");
  };

  const confirmCloseTab = (path: string, { allowPinned = false, expectedId }: { allowPinned?: boolean; expectedId?: string } = {}): Promise<boolean> => {
    const state = useAppStore.getState();
    if (!workspaceRootsEqual(state.workingDirectory, workingDirectory)) return Promise.resolve(false);
    const initialTab = state.editorTabs.find((tab) => editorPathsEqual(tab.path, path, workingDirectory));
    if (!initialTab) return Promise.resolve(true);
    if ((expectedId && initialTab.id !== expectedId) || (initialTab.pinned && !allowPinned)) return Promise.resolve(false);
    // MultiDiffEditorInput.closeHandler.showConfirm() is false. Dirty file
    // models retain their TextFile working-copy and backup after input close.
    if (initialTab.scmMultiDiffInput) return Promise.resolve(true);
    const pendingSave = !isCodeWorkbench && (queuedSavePromiseRef.current.get(initialTab.id) ?? savingPathsRef.current.get(initialTab.id));
    if (pendingSave) return pendingSave.then(result => {
      const current = useAppStore.getState(), tab = current.editorTabs.find(tab => tab.id === initialTab.id);
      if (!workspaceRootsEqual(current.workingDirectory, workingDirectory) || current.conversationId !== state.conversationId
        || !tab || result.status !== "saved" || editorTabHasChanges(tab) || tab.recoveryPending) return false;
      return commitEditorSession(tab.path, workingDirectory) ? closeCommitEditor(tab.path, workingDirectory) : true;
    });
    const saving = isCodeWorkbench && (nativeTextFileWorkingCopies.get(workingDirectory, initialTab.path)?.isSaving()
      ?? (editorTabHasChanges(initialTab) && !initialTab.error && hasNativeShortAutoSaveDelay(useAppStore.getState().workbenchPreferences)));
    if (!initialTab.recoveryPending && saving && !commitEditorSession(initialTab.path, workingDirectory)) return Promise.resolve(true);
    if (!initialTab.recoveryPending && !editorTabHasChanges(initialTab)) {
      if (!commitEditorSession(initialTab.path, workingDirectory)) return Promise.resolve(true);
      return closeCommitEditor(initialTab.path, workingDirectory);
    }
    const pending = pendingCloseTabsRef.current.get(initialTab.id);
    if (pending) return pending;
    const closeConversationId = state.conversationId;
    const runtimeOwner = workspaceRequestOwner();
    const closeScopeIsCurrent = () => {
      const current = useAppStore.getState();
      const currentOwner = workspaceRequestOwner();
      return workspaceRootsEqual(current.workingDirectory, workingDirectory)
        && current.conversationId === closeConversationId
        && currentOwner?.session_id === runtimeOwner?.session_id
        && currentOwner?.conversation_id === runtimeOwner?.conversation_id;
    };
    const request = (async () => {
      if (initialTab.recoveryPending) {
        let restored: EditorTab[];
        try { restored = await restoreWorkspaceEditorDrafts(workingDirectory); }
        catch { return false; } // Recovery reports its own error and retains the unknown draft.
        if (!closeScopeIsCurrent()) return false;
        const current = useAppStore.getState();
        if (!current.editorTabs.some(tab => tab.id === initialTab.id && editorPathsEqual(tab.path, path, workingDirectory))) return false;
        useAppStore.setState(next => ({ editorTabs: mergeRestoredEditorTabs(next.editorTabs, restored, workingDirectory) }));
      }
      const tab = useAppStore.getState().editorTabs.find((candidate) => candidate.id === initialTab.id);
      if (!tab || !closeScopeIsCurrent() || (tab.pinned && !allowPinned)) return false;
      if (editorTabHasChanges(tab)) {
        const canSave = !tab.readOnly && !tab.loading && !tab.error && !tab.largeFile && !isPreviewableMediaPath(tab.path);
        const { showChoice, showConfirm } = await import("../overlays/DialogService");
        const choice = canSave ? await showChoice({
          title: tr("要保存对 {v0} 的更改吗？", { v0: basename(tab.path) }),
          message: tr("如果不保存，更改将丢失。"),
          confirmLabel: tr("保存"), cancelLabel: tr("放弃"), dismissLabel: tr("取消"), initialFocus: "dismiss",
        }) : (await showConfirm({
          title: tr("放弃更改"), message: tr("确定放弃对 {v0} 的更改吗？", { v0: basename(tab.path) }),
          confirmLabel: tr("放弃"), danger: true,
        }) ? false : null);
        if (choice !== true && choice !== false) return false;
        const current = useAppStore.getState();
        if (!closeScopeIsCurrent() || !current.editorTabs.includes(tab) || (tab.pinned && !allowPinned)) return false;
        if (choice === true) {
          const result = await saveTab(tab, workingDirectory, true);
          const afterSave = useAppStore.getState();
          const savedTab = afterSave.editorTabs.find(candidate => candidate.id === tab.id);
          if (!closeScopeIsCurrent() || result.status !== "saved" || !savedTab
            || !editorPathsEqual(savedTab.path, result.path, workingDirectory)
            || editorTabHasChanges(savedTab) || (savedTab.pinned && !allowPinned)) {
            if (closeScopeIsCurrent() && !editorPathsEqual(afterSave.activeTabPath, tab.path, workingDirectory)) {
              if (result.status === "conflict") pushToast(tr("{v0} 已在磁盘上更改。为避免覆盖，已跳过保存。", { v0: basename(tab.path) }), "warning", 4200);
              else if (result.status === "failed") pushToast(tr("保存失败：{v0}", { v0: basename(tab.path) }), "error", 3500);
            }
            return false;
          }
          if (commitEditorSession(savedTab.path, workingDirectory) && !await closeCommitEditor(savedTab.path, workingDirectory)) return false;
          return true;
        }
        // Workbench confirmation reverts on Discard before the group performs
        // its close transaction. A later Cancel keeps every input open.
        if (isCodeWorkbench) {
          if (!await revertTabRef.current(tab, workingDirectory)) return false;
        } else useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(current => current === tab
          ? { ...current, content: current.original, encoding: current.diskEncoding ?? current.encoding, encodingDirty: false } : current) }));
      }
      if (commitEditorSession(tab.path, workingDirectory) && !await closeCommitEditor(tab.path, workingDirectory)) return false;
      return true;
    })().finally(() => pendingCloseTabsRef.current.delete(initialTab.id));
    pendingCloseTabsRef.current.set(initialTab.id, request);
    return request;
  };

  const handleCloseTab = async (path: string, options: { allowPinned?: boolean; expectedId?: string } = {}): Promise<boolean> => {
    const state = useAppStore.getState();
    const initial = state.editorTabs.find(tab => editorPathsEqual(tab.path, path, workingDirectory));
    if (!initial) return true;
    if (!workspaceRootsEqual(state.workingDirectory, workingDirectory) || options.expectedId && initial.id !== options.expectedId
      || initial.pinned && !options.allowPinned) return false;
    if (initial.scmMultiDiffInput) { closeEditorTab(initial.path); return true; }
    if (!initial.recoveryPending && !editorTabHasChanges(initial) && !savingPathsRef.current.has(initial.id)
      && !commitEditorSession(initial.path, workingDirectory)) { closeEditorTab(initial.path); return true; }
    if (!await confirmCloseTab(path, options)) return false;
    const current = useAppStore.getState();
    const tab = current.editorTabs.find(tab => tab.id === initial.id);
    if (!tab) return true;
    if (!workspaceRootsEqual(current.workingDirectory, workingDirectory) || current.conversationId !== state.conversationId
      || editorTabHasChanges(tab) && !nativeTextFileWorkingCopies.get(workingDirectory, tab.path)?.isSaving()) return false;
    closeEditorTab(tab.path); return true;
  };

  const closeCodeGroupInput = async (groupId: string, tab: EditorTab, allowSticky = false): Promise<boolean> => {
    const input = codeGroupsRef.current.groups.find(group => group.id === groupId)?.inputs.find(input => input.tabId === tab.id);
    if (!input || input.sticky && !allowSticky) return false;
    const root = workingDirectory;
    if (inputGroupCount(codeGroupsRef.current, tab.id) <= 1 && !await handleCloseTab(tab.path, { allowPinned: true, expectedId: tab.id })) return false;
    if (!workspaceRootsEqual(useAppStore.getState().workingDirectory, root)) return false;
    const next = closeGroupInput(codeGroupsRef.current, groupId, tab.id);
    codeGroupsRef.current = next;
    setCodeGroups(next);
    const active = next.groups.find(group => group.id === next.activeGroup)?.active;
    const nextTab = useAppStore.getState().editorTabs.find(tab => tab.id === active);
    if (nextTab) { lastGroupInput.current = nextTab.path; setActiveTab(nextTab.path); }
    return true;
  };
  const closeCodeGroup = (groupId: string) => closeCodeGroupEditors(groupId, {});

  const closeCodeGroupEditors = async (groupId: string, filter: NativeEditorCloseFilter, options?: NativeEditorCloseOptions, targetIds?: string[]): Promise<boolean> => {
    const state = useAppStore.getState(), group = codeGroupsRef.current.groups.find(group => group.id === groupId);
    if (!group) return true;
    const eligible = group.inputs.filter(input => (!filter.excludeSticky || !input.sticky) && (!targetIds || targetIds.includes(input.tabId))).map(input => input.tabId);
    const ids = [...new Set([...group.mru.filter(id => eligible.includes(id)), ...eligible])];
    const targets = ids.map(id => state.editorTabs.find(tab => tab.id === id)).filter((tab): tab is EditorTab => Boolean(tab && (!filter.savedOnly || !tab.recoveryPending && (!editorTabHasChanges(tab) || nativeTextFileWorkingCopies.get(workingDirectory, tab.path)?.isSaving()))));
    // EditorGroupView confirms its complete MRU target set before closing any
    // inactive input or the active input. Shared working copies need no prompt.
    for (const tab of targets) {
      if (inputGroupCount(codeGroupsRef.current, tab.id) <= 1 && !await confirmCloseTab(tab.path, { allowPinned: true, expectedId: tab.id })) return false;
      const current = useAppStore.getState();
      if (!workspaceRootsEqual(current.workingDirectory, workingDirectory) || current.conversationId !== state.conversationId) return false;
    }
    let next = codeGroupsRef.current;
    const currentTabs = useAppStore.getState().editorTabs;
    const closing = targets.flatMap(target => {
      const tab = currentTabs.find(tab => tab.id === target.id);
      return tab && next.groups.find(group => group.id === groupId)?.inputs.some(input => input.tabId === tab.id && (!filter.excludeSticky || !input.sticky)) ? [tab] : [];
    });
    // A buffer may change while a later confirmation is open. Validate the
    // complete accepted set once more before mutating any group input.
    if (closing.some(tab => !tab.scmMultiDiffInput && inputGroupCount(next, tab.id) <= 1 && (tab.recoveryPending || editorTabHasChanges(tab) && !nativeTextFileWorkingCopies.get(workingDirectory, tab.path)?.isSaving()))) return false;
    for (const tab of closing) next = closeGroupInput(next, groupId, tab.id);
    codeGroupsRef.current = next; setCodeGroups(next);
    for (const tab of closing) if (!inputGroupCount(next, tab.id)) closeEditorTab(tab.path);
    const active = next.groups.find(group => group.id === next.activeGroup)?.active;
    const selected = useAppStore.getState().editorTabs.find(tab => tab.id === active);
    if (selected && !options?.preserveFocus) { lastGroupInput.current = selected.path; setActiveTab(selected.path); }
    return true;
  };
  const codeWorkbenchRef = useRef<HTMLDivElement>(null);
  const nativeEditorGroupsRef = useRef<NativeCodeEditorGroupsService | undefined>(undefined);
  const nativeGroupOwner = {
    state: () => codeGroupsRef.current, tabs: () => useAppStore.getState().editorTabs, workspace: () => workingDirectory, locale: () => locale,
    isSaving: (tabId: string) => nativeTextFileWorkingCopies.findById(workingDirectory, tabId)?.isSaving() ?? false, activate: activateCodeGroup,
    open: (groupId: string, tabId: string, options?: NativeEditorCloseOptions) => {
      const tabs = useAppStore.getState().editorTabs, tab = tabs.find(tab => tab.id === tabId); if (!tab) return;
      const previous = codeGroupsRef.current;
      let next = selectGroupInput(previous, groupId, tab, tabs, !tab.preview || !preferences.previewTabs);
      if (options?.preserveFocus) next = { ...next, activeGroup: previous.activeGroup, groupMru: previous.groupMru };
      codeGroupsRef.current = next; setCodeGroups(next);
      if (!options?.preserveFocus) { lastGroupInput.current = tab.path; setActiveTab(tab.path); }
    },
    close: async (groupId: string, tabId: string, options?: NativeEditorCloseOptions) => {
      const tab = useAppStore.getState().editorTabs.find(tab => tab.id === tabId); if (!tab) return true;
      const focused = document.activeElement as HTMLElement | null;
      const closed = await closeCodeGroupInput(groupId, tab, true);
      if (options?.preserveFocus && focused?.isConnected) focused.focus();
      return closed;
    },
    closeEditors: closeCodeGroupEditors,
    lock: (groupId: string, locked: boolean) => { const next = lockEditorGroup(codeGroupsRef.current, groupId, locked); codeGroupsRef.current = next; setCodeGroups(next); },
  };
  const nativeEditorGroups = nativeEditorGroupsRef.current ??= new NativeCodeEditorGroupsService(nativeGroupOwner);
  nativeEditorGroups.owner = nativeGroupOwner;
  useLayoutEffect(() => {
    if (!isCodeWorkbench || !codeWorkbenchRef.current) return;
    const registration = bindNativeCodeEditorGroupsService(codeWorkbenchRef.current, nativeEditorGroups);
    return () => registration.dispose();
  }, [isCodeWorkbench, nativeEditorGroups]);
  useEffect(() => {
    if (!isCodeWorkbench) return;
    let cancelled = false;
    void import("./monaco-runtime").then(() => import("./NativeGitMultiDiffTitle")).then(module => {
      if (!cancelled) module.registerNativeEditorGroupCloseActions(locale);
    });
    return () => { cancelled = true; };
  }, [isCodeWorkbench, locale]);
  const openCodeCommandPalette = (query = "") => {
    const target = codeGroupsRef.current.activeGroup === "primary" ? editorRef.current
      : groupEditors.current.get(codeGroupsRef.current.activeGroup);
    void import("./NativeCodeQuickInput").then(module => module.nativeCodeCommandsQuickAccess(
      target as import("monaco-editor").editor.ICodeEditor | undefined, locale, query,
    ));
  };
  const openCodeCommandPaletteRef = useRef(openCodeCommandPalette);
  openCodeCommandPaletteRef.current = openCodeCommandPalette;
  useEffect(() => {
    if (!isCodeWorkbench) return;
    const listener = (event: Event) => openCodeCommandPaletteRef.current((event as CustomEvent<{ query?: string }>).detail?.query ?? "");
    window.addEventListener("editor:open-commands", listener);
    return () => window.removeEventListener("editor:open-commands", listener);
  }, [isCodeWorkbench]);
  useEffect(() => {
    if (!isCodeWorkbench) return;
    let cancelled = false, registration: { dispose(): void } | undefined;
    void import("./monaco-runtime").then(() => import("monaco-editor/platform/actions/common/actions.js")).then(({ Action2, registerAction2 }) => {
      if (cancelled) return;
      registration = registerAction2(class extends Action2 {
        constructor() { super({ id: "workbench.action.files.revert", title: { value: isEn ? "Revert File" : "还原文件", original: "Revert File" },
          category: { value: isEn ? "File" : "文件", original: "File" }, f1: true }); }
        async run(accessor: any) {
          const groups = accessor.get(nativeCodeEditorGroupsServiceId) as NativeCodeEditorGroupsService;
          const tab = groups.activeGroup?.activeEditor?.tab;
          if (!tab || tab.scmMultiDiffInput || tab.gitGraphComparison || tab.gitResourceInput) return false;
          return revertTabRef.current(tab, groups.owner.workspace());
        }
      });
    });
    return () => { cancelled = true; registration?.dispose(); };
  }, [isCodeWorkbench, isEn]);

  const handleCloseTabs = async (targets: EditorTab[]) => {
    for (const tab of targets) {
      if (!await handleCloseTab(tab.path, { expectedId: tab.id })) break;
    }
  };

  const askAboutSelection = (editor: MonacoEditorInstance) => {
    const state = useAppStore.getState();
    if (!workspaceRootsEqual(state.workingDirectory, workingDirectory)) return;
    const model = editor.getModel();
    const modelPath = model?.uri.path;
    const tab = state.editorTabs.find(candidate => modelPath === `/${candidate.id}`
      || modelPath === decodeURIComponent(new URL(editorModelUri(candidate.path, state.workingDirectory)).pathname));
    if (!model || !tab) return;
    const selection = editor.getSelection();
    const text = selection ? model.getValueInRange(selection) : "";
    if (!text.trim()) {
      pushToast(tr("请先选择一些代码。"), "warning");
      return;
    }
    state.openSideChatWithSelection(text, tab.path, {
      range: {
        startLineNumber: selection!.startLineNumber, startColumn: selection!.startColumn,
        endLineNumber: selection!.endLineNumber, endColumn: selection!.endColumn,
      },
      workspaceRoot: state.workingDirectory,
    });
  };

  const openInlineAiEdit = () => {
    const secondary = secondaryEditorRef.current;
    const editor = isCodeWorkbench && codeGroupsRef.current.activeGroup !== "primary"
      ? groupEditors.current.get(codeGroupsRef.current.activeGroup) as unknown as MonacoEditorInstance
      : secondary?.hasTextFocus?.() ? secondary as unknown as MonacoEditorInstance : editorRef.current;
    if (!editor) return false;
    const model = editor.getModel() as { uri: { path: string }; getValue?: () => string; getVersionId?: () => number } | null;
    const state = useAppStore.getState();
    const target = state.editorTabs.find(tab => model?.uri.path === decodeURIComponent(new URL(editorModelUri(tab.path, state.workingDirectory)).pathname));
    if (!target || target.readOnly || target.loading || target.error || isMarkdownPath(target.path) || !isEditablePath(target.path)) return false;
    const modelContent = model?.getValue?.() ?? target.content;
    const modelVersionId = typeof model?.getVersionId === "function" ? model.getVersionId() : undefined;
    const selection = editor?.getSelection?.() ?? null;
    const ctx = extractInlineEditContext(modelContent, selection);
    const lineLabel = ctx.range.startLineNumber === ctx.range.endLineNumber
      ? `L${ctx.range.startLineNumber}`
      : `L${ctx.range.startLineNumber}-L${ctx.range.endLineNumber}`;
    const editorLayout = editor as unknown as {
      getLayoutInfo?: () => { height?: number } | null;
      getScrolledVisiblePosition?: (pos: { lineNumber: number; column: number }) => { top?: number; height?: number } | null;
    } | null;
    const scrolled = editorLayout?.getScrolledVisiblePosition?.({ lineNumber: ctx.range.startLineNumber, column: 1 });
    const viewportHeight = editorLayout?.getLayoutInfo?.()?.height;
    const hasFiniteScroll = Boolean(scrolled && Number.isFinite(scrolled.top) && Number.isFinite(scrolled.height));
    const rawTop = hasFiniteScroll ? Math.round((scrolled!.top ?? 0) + (scrolled!.height ?? 0) + 6) : 12;
    const minReservedHeight = 160;
    const maxSafeTop = typeof viewportHeight === "number" && Number.isFinite(viewportHeight) && viewportHeight > 0
      ? Math.max(8, Math.min(260, Math.floor(viewportHeight - minReservedHeight)))
      : 260;
    const anchorTop = Math.max(8, Math.min(maxSafeTop, rawTop));
    inlineEditSeqRef.current += 1;
    setInlineEditSession({
      id: inlineEditSeqRef.current,
      path: target.path,
      tabId: target.id,
      workspaceRoot: state.workingDirectory,
      conversationId: state.conversationId,
      workspaceOwner: target.workspaceOwner,
      editor,
      lineLabel,
      prefix: ctx.prefix,
      selectedText: ctx.selected,
      suffix: ctx.suffix,
      range: ctx.range,
      modelVersionId,
      anchorTop,
    });
    return true;
  };

  const mountTextSurface = (editor: EditorTextSurface) => {
    const mountedEditor = editor;
    const mountedWorkspace = workingDirectory;
    let modelPath = activeTab!.path;
    let releaseSurface = registerWorkspaceEditorSurface(mountedWorkspace, modelPath, mountedEditor);
    let modelResource = mountedEditor.getModel()?.uri.path;
    let restoringReading = false;
    const releaseModelRenameListener = registerTrackedEditModelRenameListener(({ workspaceRoot, oldPath, newPath }) => {
      if (!workspaceRootsEqual(workspaceRoot, mountedWorkspace)) return;
      const source = normalizeEditorPath(oldPath, mountedWorkspace);
      const path = normalizeEditorPath(modelPath, mountedWorkspace);
      const sourceKey = editorPathComparisonKey(source, mountedWorkspace);
      const pathKey = editorPathComparisonKey(path, mountedWorkspace);
      if (pathKey === sourceKey || pathKey.startsWith(`${sourceKey}/`)) {
        // The layout status refresh can precede the wrapper's model switch.
        // Its cursor still belongs to this renamed buffer during that interval.
        modelPath = `${normalizeEditorPath(newPath, mountedWorkspace)}${path.slice(source.length)}`;
      }
    });
    const persistReadingPosition = () => {
      if (restoringReading || mountedEditor.getModel()?.uri.path !== modelResource) return;
      const reading = mountedEditor.saveViewState?.();
      if (reading) persistEditorViewState(mountedWorkspace, modelPath, { kind: isMarkdownPath(modelPath) ? "markdown" : "code", state: reading });
    };
    const restoreReadingPosition = () => {
      const state = useAppStore.getState();
      const workspace = workspaceRootsEqual(state.workingDirectory, mountedWorkspace) ? state : editorStateForWorkspace(mountedWorkspace);
      const resource = mountedEditor.getModel()?.uri.path;
      if (!resource) return;
      const filePath = resource.replace(/^\/(?=[A-Za-z]:\/)/, "");
      const tab = workspace.editorTabs.find((entry) => isMarkdownPath(entry.path)
        ? resource === `/${entry.id}` : editorPathsEqual(filePath, entry.path, mountedWorkspace));
      if (!tab) return;
      modelPath = tab.path;
      releaseSurface();
      releaseSurface = registerWorkspaceEditorSurface(mountedWorkspace, modelPath, mountedEditor);
      modelResource = resource;
      const reading = loadEditorViewState(mountedWorkspace, modelPath);
      // The wrapper restores in-memory state after setModel. Apply the
      // persisted state afterwards, before the existing source-link reveal.
      restoringReading = true;
      queueMicrotask(() => {
        if (editorRef.current === mountedEditor && mountedEditor.getModel()?.uri.path === resource && reading?.kind === (isMarkdownPath(modelPath) ? "markdown" : "code")) mountedEditor.restoreViewState?.(reading.state);
        restoringReading = false;
      });
    };
    persistReadingPositionRef.current = persistReadingPosition;
    editorRef.current = mountedEditor;
    setEditorEpoch((epoch) => epoch + 1);
    let activePredictionModel = mountedEditor.getModel() as ({ isDisposed?: () => boolean; onWillDispose?: (cb: () => void) => { dispose: () => void } } | null | undefined);
    let activePredictionModelDispose = activePredictionModel?.onWillDispose?.(() => {
      cancelInlinePrediction({ getModel: () => activePredictionModel });
    });
    editor.onDidDispose(() => {
      releaseModelRenameListener();
      activePredictionModelDispose?.dispose();
      cancelInlinePrediction({ getModel: () => activePredictionModel });
      releaseSurface();
      persistReadingPosition();
      if (editorRef.current === editor) {
        editorRef.current = null;
        refreshSelectionStatusRef.current = null;
        setEditorSelection({ modelPath: "", hasText: false, count: 0, characters: 0 });
      }
    });
    const syncSelection = () => {
      if (editorRef.current !== mountedEditor) return;
      const model = mountedEditor.getModel();
      const status = readEditorSelectionStatus(mountedEditor, useAppStore.getState().workbenchPreferences.tabSize);
      setEditorSelection(status.selection);
      setCursor(status.cursor);
      const position = mountedEditor.getPosition();
      if (position) {
        if (!restoringReading && !navigating.current && modelResource === model?.uri.path) {
          navigation.record({ path: modelPath, line: position.lineNumber, column: position.column });
          refreshNavigation((version) => version + 1);
        }
        agentEditReview.onCursorLine(position.lineNumber);
      }
    };
    refreshSelectionStatusRef.current = syncSelection;
    const modelOptionsChanged = (mountedEditor as StatusTextSurface).onDidChangeModelOptions?.(syncSelection);
    mountedEditor.onDidDispose(() => modelOptionsChanged?.dispose());
    mountedEditor.onDidChangeCursorSelection(() => {
      if (hasNonEmptyEditorSelection(mountedEditor as { getSelections?: () => Array<{ isEmpty: () => boolean }> | null; getSelection?: () => { isEmpty: () => boolean } | null })) {
        cancelInlinePrediction(mountedEditor as unknown as Parameters<typeof cancelInlinePrediction>[0]);
      }
      syncSelection();
      persistReadingPosition();
    });
    mountedEditor.onDidScrollChange?.(persistReadingPosition);
    const initialModel = mountedEditor.getModel();
    monacoUndoServiceRef.current = captureMonacoUndoService(initialModel ?? mountedEditor) ?? monacoUndoServiceRef.current;
    if (initialModel && "uri" in initialModel && initialModel.uri) {
      rebindMonacoModelUndoStack(initialModel as unknown as import("monaco-editor").editor.ITextModel, monacoUndoServiceRef.current);
    }
    mountedEditor.onDidChangeModel(() => {
      activePredictionModelDispose?.dispose();
      cancelInlinePrediction({ getModel: () => activePredictionModel });
      activePredictionModel = mountedEditor.getModel() as typeof activePredictionModel;
      monacoUndoServiceRef.current = captureMonacoUndoService(activePredictionModel ?? mountedEditor) ?? monacoUndoServiceRef.current;
      if (activePredictionModel && "uri" in activePredictionModel && (activePredictionModel as { uri?: unknown }).uri) {
        rebindMonacoModelUndoStack(activePredictionModel as unknown as import("monaco-editor").editor.ITextModel, monacoUndoServiceRef.current);
      }
      activePredictionModelDispose = activePredictionModel?.onWillDispose?.(() => {
        cancelInlinePrediction({ getModel: () => activePredictionModel });
      });
      const pending = pendingModelRename.current;
      if (pending && mountedEditor.getModel() === pending.renamed) {
        pendingModelRename.current = null;
        // The React Monaco wrapper restores path-keyed state after setModel.
        // Apply the renamed buffer's state after that wrapper finishes.
        queueMicrotask(() => {
          mountedEditor.restoreViewState?.(pending.viewState);
          pending.original.dispose();
        });
      }
      syncSelection();
      restoreReadingPosition();
      restoreTransferredGroupView("primary", mountedEditor);
      // Monaco restores the incoming model's saved position after setModel.
      queueMicrotask(() => {
        if (editorRef.current === mountedEditor) syncSelection();
      });
    });
    mountedEditor.onDidChangeModelContent(syncSelection);
    restoreReadingPosition();
    restoreTransferredGroupView("primary", mountedEditor);
    syncSelection();
    mountedEditor.addAction?.({
      id: "workbench.action.chat.attachSelection",
      label: isEn ? "Add Selection to Chat" : tr("添加到聊天"),
      precondition: "editorHasSelection",
      contextMenuGroupId: "1_chat",
      contextMenuOrder: 2,
      run: askAboutSelection,
    });
    editor.onDidChangeCursorPosition(syncSelection);
    window.setTimeout(() => { revealEditorTarget(); syncSelection(); }, 0);
  };

  useEffect(() => {
    const handleInsert = (event: Event) => {
      const detail = (event as EditorInsertEvent).detail;
      if (!detail?.text || !activeTab || activeTab.loading || activeTab.error || activeTab.largeFile || activeTab.readOnly) return;
      const editor = editorRef.current;
      if (!editor) return;
      const selection = editor.getSelection();
      if (!selection) return;
      editor.pushUndoStop?.();
      editor.executeEdits("chat-code-insert", [{
        range: selection,
        text: detail.text,
        forceMoveMarkers: true,
      }]);
      editor.pushUndoStop?.();
      editor.focus();
      detail.handled = true;
    };
    window.addEventListener("editor:insert-text", handleInsert);
    return () => window.removeEventListener("editor:insert-text", handleInsert);
  }, [activeTab]);

  // Keyboard shortcut listeners (Ctrl+S, Ctrl+W)
  const saveRef = useRef(save);
  const saveAllRef = useRef(saveAll);
  const closeTabRef = useRef(handleCloseTab);
  const closeGroupInputRef = useRef(closeCodeGroupInput); closeGroupInputRef.current = closeCodeGroupInput;
  const currentEditor = () => isCodeWorkbench && codeGroupsRef.current.activeGroup !== "primary"
    ? groupEditors.current.get(codeGroupsRef.current.activeGroup) : editorRef.current;
  const currentEditorRef = useRef(currentEditor); currentEditorRef.current = currentEditor;
  saveRef.current = save;
  saveAllRef.current = saveAll;
  closeTabRef.current = handleCloseTab;
  useEffect(() => {
    const handleSave = () => void saveRef.current();
    const handleSaveAll = () => void saveAllRef.current();
    const handleCloseTabEvent = (event: Event) => {
      const detail = event instanceof CustomEvent && event.detail && typeof event.detail === "object"
        ? (event.detail as {
          path?: string;
          allowPinned?: boolean;
          expectedId?: string;
          handled?: boolean;
          result?: Promise<boolean>;
        })
        : null;
      const activeGroup = isCodeWorkbench ? codeGroupsRef.current.groups.find(group => group.id === codeGroupsRef.current.activeGroup) : undefined;
      const groupTab = activeGroup && useAppStore.getState().editorTabs.find(tab => tab.id === activeGroup.active);
      const targetPath = detail?.path ?? groupTab?.path ?? activeTabPath;
      if (!targetPath) return;
      const promise = !detail?.path && activeGroup && groupTab ? closeGroupInputRef.current(activeGroup.id, groupTab) : closeTabRef.current(targetPath, {
        allowPinned: detail?.allowPinned,
        expectedId: detail?.expectedId,
      });
      if (detail) {
        detail.handled = true;
        detail.result = promise;
      }
    };
    const find = () => { void currentEditorRef.current()?.getAction?.("actions.find")?.run(); };
    const findNext = () => { void currentEditorRef.current()?.getAction?.("editor.action.nextMatchFindAction")?.run(); };
    const findPrevious = () => { void currentEditorRef.current()?.getAction?.("editor.action.previousMatchFindAction")?.run(); };
    const goToLine = () => { void currentEditorRef.current()?.getAction?.("editor.action.gotoLine")?.run(); };
    window.addEventListener("editor:save", handleSave);
    window.addEventListener("editor:save-all", handleSaveAll);
    window.addEventListener("editor:close-tab", handleCloseTabEvent);
    window.addEventListener("editor:find", find);
    window.addEventListener("editor:find-next", findNext);
    window.addEventListener("editor:find-previous", findPrevious);
    window.addEventListener("editor:goto-line", goToLine);
    return () => {
      window.removeEventListener("editor:save", handleSave);
      window.removeEventListener("editor:save-all", handleSaveAll);
      window.removeEventListener("editor:close-tab", handleCloseTabEvent);
      window.removeEventListener("editor:find", find);
      window.removeEventListener("editor:find-next", findNext);
      window.removeEventListener("editor:find-previous", findPrevious);
      window.removeEventListener("editor:goto-line", goToLine);
    };
  }, [activeTabPath]);

  const openCompareSavedForTab = (targetTab: EditorTab) => {
    const targetTabId = targetTab.id;
    const targetPath = targetTab.path;
    const targetRoot = workingDirectory;
    const requestOwner = resolveEditorWorkspaceOwner(targetTab.workspaceOwner, targetPath, targetRoot);
    const requestSeq = ++compareRequestSeqRef.current;
    void readFileSnapshot(targetPath, targetRoot, requestOwner, targetTab.diskEncoding ?? targetTab.encoding)
      .then((snapshot) => {
        if (compareRequestSeqRef.current !== requestSeq) return;
        const current = useAppStore.getState();
        if (!workspaceRootsEqual(current.workingDirectory, targetRoot)) return;
        const latestTab = current.editorTabs.find((tab) => tab.id === targetTabId && editorPathsEqual(tab.path, targetPath, targetRoot));
        if (!latestTab) return;
        if (snapshot == null) {
          pushToast(tr("无法读取磁盘上的已保存内容"), "error", 3000);
          return;
        }
        setCompareView({
          path: latestTab.path,
          tabId: latestTab.id,
          workspaceRoot: targetRoot,
          kind: "saved",
          title: tr("对比已保存内容"),
          original: snapshot.content,
          modified: latestTab.content,
          editable: !latestTab.readOnly,
        });
      })
      .catch((error) => {
        if (compareRequestSeqRef.current !== requestSeq) return;
        const current = useAppStore.getState();
        if (!workspaceRootsEqual(current.workingDirectory, targetRoot)) return;
        pushToast(errorMessage(tr, error) || tr("无法读取磁盘上的已保存内容"), "error", 3000);
      });
  };

  const revealTabInExplorer = (targetPath: string) => {
    const store = useAppStore.getState();
    store.setEditorExplorerOpen(true);
    store.requestFileTreeReveal(resolveDesktopFsPath(targetPath, workingDirectory));
  };

  const beginSplitSashDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const container = splitContainerRef.current;
    if (!container) return;
    event.preventDefault();
    splitSashCleanupRef.current?.();
    setDraggingSplitSash(true);
    const updateFromClientX = (clientX: number) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = (clientX - rect.left) / rect.width;
      setSplitRatio(Math.max(0.2, Math.min(0.8, ratio)));
    };
    const onMove = (moveEvent: PointerEvent) => {
      updateFromClientX(moveEvent.clientX);
    };
    const stop = () => {
      setDraggingSplitSash(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      splitSashCleanupRef.current = null;
    };
    splitSashCleanupRef.current = stop;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };

  const editorToolbarActions = <>
    {canPreviewDelimitedTable && activeTab && (
      <button
        type="button"
        data-testid="csv-table-preview-toggle"
        aria-pressed={showingDelimitedTablePreview}
        title={showingDelimitedTablePreview
          ? (isEn ? "View source" : "切换到源码视图")
          : (isEn ? "Table preview" : "切换到表格预览")}
        onClick={() => {
          const tabId = activeTab.id;
          setTablePreviewByTabId((prev) => ({ ...prev, [tabId]: !prev[tabId] }));
        }}
        style={{
          height: 22,
          padding: "0 8px",
          borderRadius: 4,
          border: "1px solid var(--mc-code-border-strong, var(--border-subtle))",
          background: showingDelimitedTablePreview ? "var(--accent-soft)" : "var(--surface-soft)",
          color: showingDelimitedTablePreview ? "var(--text-primary)" : "var(--text-secondary)",
          fontSize: 11,
          fontWeight: 500,
          lineHeight: "20px",
          whiteSpace: "nowrap",
          flexShrink: 0,
          cursor: "pointer",
        }}
      >
        {showingDelimitedTablePreview
          ? (isEn ? "Source" : "源码")
          : (isEn ? "Table Preview" : "表格预览")}
      </button>
    )}
    {showSelectionAskFallback && <button
      type="button"
      onClick={() => askAboutSelection(editorRef.current!)}
      title={`${tr("将当前所选代码带入侧边对话")} · ${askSelectionShortcut}`}
      className="mc-editor-selection-action"
    >
      <MessageSquare size={14} />
      {compactToolbar ? tr("提问") : `${tr("提问")} · ${askSelectionShortcut}`}
    </button>}
    {activeTab && commitEditorSession(activeTab.path, workingDirectory) && <>
      <button type="button" className="mc-icon-button mc-icon-button-compact" aria-label={isEn ? "Accept Commit Message" : "接受提交说明"}
        title={isEn ? "Accept Commit Message" : "接受提交说明"} onClick={() => void handleCloseTab(activeTab.path)}><Check size={16} /></button>
      <button type="button" className="mc-icon-button mc-icon-button-compact" aria-label={isEn ? "Discard Commit Message" : "放弃提交说明"}
        title={isEn ? "Discard Commit Message" : "放弃提交说明"} onClick={() => {
          const target = activeTab;
          void closeCommitEditor(target.path, workingDirectory, true).then(closed => { if (closed) closeEditorTab(target.path); });
        }}><X size={16} /></button>
    </>}
    <EditorActions
      onAction={runEditorAction}
      onSaveAll={() => void saveAll()}
      dirtyCount={tabs.filter((tab) => !tab.readOnly && !tab.loading && !tab.error && !tab.largeFile && editorTabHasChanges(tab)).length}
      supportedActions={supportedEditorActions}
      actionShortcuts={editorActionShortcuts}
      wordWrap={effectiveWordWrap}
      onToggleWordWrap={toggleWordWrap}
      minimap={minimap}
      onToggleMinimap={() => setMinimap((value) => !value)}
      showMinimap={!canRenderMarkdown}
      columnSelection={preferences.columnSelection}
      onToggleColumnSelection={() => useAppStore.getState().setWorkbenchPreferences({ columnSelection: !preferences.columnSelection })}
      gitBlameInline={preferences.gitBlameInline}
      onToggleGitBlame={() => useAppStore.getState().setWorkbenchPreferences({ gitBlameInline: !preferences.gitBlameInline })}
      compilingLatex={compilingLatex}
      onCompileLatex={activeTab && /\.tex$/i.test(activeTab.path) ? () => {
        if (!activeTab || !workingDirectory || compilingLatex) return;
        const relativePath = toWorkspaceRelativePath(activeTab.path, workingDirectory);
        if (!relativePath) return;
        setCompilingLatex(true);
        const compileSeq = ++latexCompileSeqRef.current;
        const targetTab = activeTab;
        const targetRoot = workingDirectory;
        const expectedPdfRel = relativePath.replace(/\.tex$/i, ".pdf");
        const artifactKey = (rootDir: string, pdfRel: string) =>
          `${rootDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}::${pdfRel.replace(/\\/g, "/").toLowerCase()}`;
        const pendingKey = artifactKey(targetRoot, expectedPdfRel);
        setLatexCompileArtifacts((prev) => ({
          ...prev,
          [pendingKey]: {
            compileId: `pending-${compileSeq}`,
            workspaceRoot: targetRoot,
            mainTexRelativePath: relativePath,
            pdfRelativePath: expectedPdfRel,
            sourceMap: null,
            compiledContent: targetTab.content,
            status: "compiling",
          },
        }));
        void (async () => {
          try {
            if (!targetTab.readOnly && editorTabHasChanges(targetTab)) {
              await saveTab(targetTab, targetRoot);
            }
            const compiledContent = targetTab.content;
            const res = await compileWorkspaceLatex(relativePath, targetRoot);
            if (latexCompileSeqRef.current !== compileSeq) return;
            if (!res.ok) {
              setLatexCompileArtifacts((prev) => ({
                ...prev,
                [pendingKey]: {
                  compileId: res.compile_id || `err-${compileSeq}`,
                  workspaceRoot: targetRoot,
                  mainTexRelativePath: relativePath,
                  pdfRelativePath: expectedPdfRel,
                  sourceMap: null,
                  compiledContent,
                  status: "error",
                },
              }));
              pushToast(res.error || tr("LaTeX 编译失败"), "error", 4500);
              return;
            }
            const finalPdfRel = (res.relative_pdf_path || expectedPdfRel).replace(/\\/g, "/");
            const finalKey = artifactKey(targetRoot, finalPdfRel);
            setLatexCompileArtifacts((prev) => ({
              ...prev,
              [finalKey]: {
                compileId: res.compile_id || `ok-${compileSeq}`,
                workspaceRoot: targetRoot,
                mainTexRelativePath: relativePath,
                pdfRelativePath: finalPdfRel,
                sourceMap: res.source_map ?? null,
                compiledContent,
                status: "ready",
              },
            }));
            pushToast(tr("LaTeX 编译成功（{v0}）", { v0: res.compiler || "tex" }), "success");
            if (res.relative_pdf_path) {
              useAppStore.getState().openEditorFile(res.relative_pdf_path, undefined, { exact: true, preview: false });
            }
          } catch (error) {
            if (latexCompileSeqRef.current === compileSeq) {
              setLatexCompileArtifacts((prev) => ({
                ...prev,
                [pendingKey]: {
                  compileId: `err-${compileSeq}`,
                  workspaceRoot: targetRoot,
                  mainTexRelativePath: relativePath,
                  pdfRelativePath: expectedPdfRel,
                  sourceMap: null,
                  compiledContent: targetTab.content,
                  status: "error",
                },
              }));
            }
            pushToast(error instanceof Error ? error.message : String(error), "error", 4500);
          } finally {
            setCompilingLatex(false);
          }
        })();
      } : undefined}
      showMarkdownSplit={canRenderMarkdown}
      markdownSplit={markdownSplitPreview}
      onToggleMarkdownSplit={() => setMarkdownSplitPreview((v) => !v)}
      splitOpen={!isCodeWorkbench && Boolean(secondaryTab)}
      onToggleSplitEditor={activeTab ? toggleSplitEditor : undefined}
      canCompareSaved={Boolean(activeTab && !activeTab.readOnly && (editorTabHasChanges(activeTab) || activeTab.externalChanged))}
      onCompareSaved={() => {
        if (activeTab) openCompareSavedForTab(activeTab);
      }}
      onCompareClipboard={() => {
        if (!activeTab) return;
        const targetTabId = activeTab.id;
        const targetPath = activeTab.path;
        const targetContent = activeTab.content;
        const targetRoot = workingDirectory;
        const targetReadOnly = Boolean(activeTab.readOnly);
        const requestSeq = ++compareRequestSeqRef.current;
        void navigator.clipboard.readText().then((text) => {
          if (compareRequestSeqRef.current !== requestSeq) return;
          const current = useAppStore.getState();
          if (!workspaceRootsEqual(current.workingDirectory, targetRoot)) return;
          const latestTab = current.editorTabs.find((tab) => tab.id === targetTabId && editorPathsEqual(tab.path, targetPath, targetRoot));
          if (!latestTab) return;
          setCompareView({
            path: latestTab.path,
            tabId: latestTab.id,
            workspaceRoot: targetRoot,
            kind: "clipboard",
            title: tr("对比剪贴板"),
            original: text,
            modified: latestTab.content ?? targetContent,
            editable: !targetReadOnly && !latestTab.readOnly,
          });
        }).catch(() => {
          if (compareRequestSeqRef.current !== requestSeq) return;
          pushToast(tr("无法读取剪贴板内容"), "error", 3000);
        });
      }}
      onCompareGitHead={() => {
        if (!activeTab || !workingDirectory) {
          pushToast(tr("无法读取 Git HEAD 基线"), "error", 3000);
          return;
        }
        const relativePath = toWorkspaceRelativePath(activeTab.path, workingDirectory);
        if (!relativePath) {
          pushToast(tr("无法读取 Git HEAD 基线"), "error", 3000);
          return;
        }
        const targetTabId = activeTab.id;
        const targetPath = activeTab.path;
        const targetContent = activeTab.content;
        const targetRoot = workingDirectory;
        const targetReadOnly = Boolean(activeTab.readOnly);
        const owner = resolveEditorWorkspaceOwner(activeTab.workspaceOwner, targetPath, targetRoot);
        const requestSeq = ++compareRequestSeqRef.current;
        void fetchWorkspaceGitHeadFile(relativePath, targetRoot, owner)
          .then((headText) => {
            if (compareRequestSeqRef.current !== requestSeq) return;
            if (headText === null) {
              pushToast(tr("无法读取 Git HEAD 基线"), "error", 3000);
              return;
            }
            const current = useAppStore.getState();
            if (!workspaceRootsEqual(current.workingDirectory, targetRoot)) return;
            const latestTab = current.editorTabs.find((tab) => tab.id === targetTabId && editorPathsEqual(tab.path, targetPath, targetRoot));
            if (!latestTab) return;
            setCompareView({
              path: latestTab.path,
              tabId: latestTab.id,
              workspaceRoot: targetRoot,
              kind: "git-head",
              title: tr("对比 Git HEAD"),
              original: headText,
              modified: latestTab.content ?? targetContent,
              editable: !targetReadOnly && !latestTab.readOnly,
            });
          })
          .catch(() => {
            if (compareRequestSeqRef.current !== requestSeq) return;
            pushToast(tr("无法读取 Git HEAD 基线"), "error", 3000);
          });
      }}
      readOnly={Boolean(activeTab?.readOnly)}
      gitChangeCount={gitGutter.hunks.length}
      onPrevGitChange={() => { gitGutter.navigateHunk("prev"); }}
      onNextGitChange={() => { gitGutter.navigateHunk("next"); }}
      onInlineAiEdit={!canRenderMarkdown && activeTab && !activeTab.readOnly && isEditablePath(activeTab.path) ? openInlineAiEdit : undefined}
      onNextEditPrediction={!canRenderMarkdown && activeTab && !activeTab.readOnly && isEditablePath(activeTab.path) ? () => { void nextEdit.trigger(); } : undefined}
      onOpenTimeline={activeTab && !activeTab.loading && !activeTab.error && !activeTab.largeFile && isEditablePath(activeTab.path) ? () => setTimelineOpen(true) : undefined}
      compact={isCodeWorkbench || compactToolbar}
      hideFindButton={isCodeWorkbench}
      overflowItems={toolbarOverflowItems}
    />
    {!isCodeWorkbench && !canRenderMarkdown && !compactToolbar && <button type="button" className="mc-editor-symbol-button" aria-label={tr("文件大纲")} title={tr("文件大纲 · {v0}（Shift 点击：项目符号）", { v0: outlineShortcut })} onClick={(event) => setSymbolMode(event.shiftKey ? "project" : "file")}><Braces size={15} /></button>}
  </>;

  const navigateHistoryRef = useRef(navigateHistory);
  navigateHistoryRef.current = navigateHistory;
  useEffect(() => {
    const onBack = () => navigateHistoryRef.current(-1);
    const onForward = () => navigateHistoryRef.current(1);
    window.addEventListener("editor:navigate-back", onBack);
    window.addEventListener("editor:navigate-forward", onForward);
    return () => {
      window.removeEventListener("editor:navigate-back", onBack);
      window.removeEventListener("editor:navigate-forward", onForward);
    };
  }, []);

  const outlineSymbols = useMemo<WorkbenchOutlineSymbol[]>(() => {
    if (!documentSymbolsState.length) return [];
    const flattened: WorkbenchOutlineSymbol[] = [];
    const walk = (nodes: import("monaco-editor").languages.DocumentSymbol[], depth: number, parentName?: string) => {
      for (const node of nodes) {
        const range = node.selectionRange ?? node.range;
        flattened.push({
          name: node.name,
          detail: node.detail || parentName || undefined,
          kind: Number(node.kind ?? 0),
          line: range?.startLineNumber ?? 1,
          column: range?.startColumn ?? 1,
          depth,
        });
        if (flattened.length >= 250) return;
        if (Array.isArray(node.children) && node.children.length > 0) {
          walk(node.children, Math.min(depth + 1, 6), node.name);
          if (flattened.length >= 250) return;
        }
      }
    };
    walk(documentSymbolsState, 0);
    return flattened;
  }, [documentSymbolsState]);

  const statusPickerRequest = useRef<AbortController | null>(null);
  useEffect(() => () => statusPickerRequest.current?.abort(), [activeTab?.id, workingDirectory]);
  const statusCallbacksRef = useRef<{
    onGoToLine: () => void;
    onToggleEol: () => void;
    onTriggerPrediction: () => void;
    onOpenDiff: () => void;
    onOpenTimeline: () => void;
    onChangeEncoding: () => void;
  }>({
    onGoToLine: () => {},
    onToggleEol: () => {},
    onTriggerPrediction: () => {},
    onOpenDiff: () => {},
    onOpenTimeline: () => {},
    onChangeEncoding: () => {},
  });
  statusCallbacksRef.current = {
    onGoToLine: () => runEditorAction("gotoLine"),
    onToggleEol: () => {
      if (!activeTab || activeTab.readOnly) return;
      if (isCodeWorkbench) {
        statusPickerRequest.current?.abort();
        const controller = statusPickerRequest.current = new AbortController();
        const targetId = activeTab.id;
        void import("./native-code-editor-status").then(({ nativeCodeChangeEol }) =>
          nativeCodeChangeEol(editorRef.current ?? undefined, isEn, controller.signal,
            () => useAppStore.getState().editorTabs.some(tab => tab.id === targetId && !tab.readOnly)))
          .catch(reason => { if (!controller.signal.aborted) pushToast(errorMessage(tr, reason), "error"); })
          .finally(() => { if (statusPickerRequest.current === controller) statusPickerRequest.current = null; });
        return;
      }
      const nextEol: "LF" | "CRLF" = bufferFormat.eol === "LF" ? "CRLF" : "LF";
      const monaco = monacoRef.current;
      const model = (editorRef.current?.getModel?.() as import("monaco-editor").editor.ITextModel | null | undefined)
        ?? (monaco?.editor?.getModel && activeMonacoUri ? monaco.editor.getModel(monaco.Uri.parse(activeMonacoUri)) : null);
      if (model && typeof model.pushEOL === "function" && !(model as { isDisposed?: () => boolean }).isDisposed?.()) {
        model.pushEOL(nextEol === "CRLF" ? 1 : 0);
      } else {
        const converted = (activeTab.content ?? "").replace(/\r\n|\r|\n/g, nextEol === "CRLF" ? "\r\n" : "\n");
        updateTabContent(activeTab.path, converted);
      }
      setBufferFormat((prev) => ({ ...prev, eol: nextEol }));
    },
    onTriggerPrediction: () => {
      const target = editorRef.current as unknown as import("monaco-editor").editor.IStandaloneCodeEditor | null;
      if (!target) return;
      target.focus();
      void target.getAction("minicode.predict")?.run();
    },
    onOpenDiff: () => openActiveFileDiff(),
    onOpenTimeline: () => setTimelineOpen(true),
    onChangeEncoding: openEncodingPicker,
  };

  useEffect(() => {
    if (!isCodeWorkbench || codeGroups.activeGroup !== "primary") return;
    const isCodeTextFile = Boolean(activeTab && !canRenderMarkdown && !isImagePath(activeTab.path) && !isPdfPath(activeTab.path));
    const canPredict = Boolean(isCodeTextFile && activeTab && !activeTab.readOnly && !activeTab.largeFile);
    const canOpenTimeline = Boolean(activeTab && !activeTab.loading && !activeTab.error && !activeTab.largeFile && isEditablePath(activeTab.path));
    publishWorkbenchEditorStatus({
      fileName: activeTabPath ? basename(activeTabPath) : "",
      filePath: activeTabPath ?? "",
      dirty,
      readOnly: Boolean(activeTab?.readOnly),
      draftRestored: Boolean(activeTab?.draftRestored),
      sizeBytes: activeTab?.sizeBytes,
      cursorText: showEditorToolbar ? selectionStatus : "",
      canGoToLine,
      onGoToLine: canGoToLine ? () => statusCallbacksRef.current.onGoToLine() : undefined,
      canGoBack: navigation.index > 0,
      canGoForward: navigation.index >= 0 && navigation.index < navigation.entries.length - 1,
      indentLabel: isCodeTextFile
        ? (bufferFormat.insertSpaces ? tr("Spaces: {v0}", { v0: bufferFormat.tabSize }) : tr("Tabs: {v0}", { v0: bufferFormat.tabSize }))
        : "",
      encoding: isCodeTextFile ? editorEncodingLabel(activeTab?.encoding) : "",
      onChangeEncoding: isCodeTextFile && !activeTab?.loading && !activeTab?.error && !activeTab?.largeFile
        ? () => statusCallbacksRef.current.onChangeEncoding() : undefined,
      eol: isCodeTextFile ? bufferFormat.eol : "",
      onToggleEol: isCodeTextFile && !activeTab?.readOnly ? () => statusCallbacksRef.current.onToggleEol() : undefined,
      languageLabel: activeTab ? editorLanguageName(language, tr, activeTab.path) : "",
      saveStatus,
      errorCount: problemsSummary.errors,
      warningCount: problemsSummary.warnings,
      diffAdditions: activeGitChange?.patch ? activeGitChange.additions : undefined,
      diffDeletions: activeGitChange?.patch ? activeGitChange.deletions : undefined,
      onOpenDiff: activeGitChange?.patch ? () => statusCallbacksRef.current.onOpenDiff() : undefined,
      onOpenTimeline: canOpenTimeline ? () => statusCallbacksRef.current.onOpenTimeline() : undefined,
      outlineSymbols,
      predictionLabel: canPredict
        ? (predictionUsage.pending ? tr("正在预测…") : predictionUsage.lastError ? tr("预测失败 · 重试") : preferences.aiEnabled ? tr("代码预测") : tr("开启预测"))
        : "",
      predictionPending: Boolean(!predictionReady || predictionUsage.pending),
      predictionError: Boolean(predictionUsage.lastError),
      onTriggerPrediction: canPredict ? () => statusCallbacksRef.current.onTriggerPrediction() : undefined,
    });
  }, [
    isCodeWorkbench,
    globalStatusBarMounted,
    codeGroups.activeGroup,
    activeTab,
    activeTabPath,
    dirty,
    canRenderMarkdown,
    showEditorToolbar,
    selectionStatus,
    canGoToLine,
    navigation.index,
    navigation.entries.length,
    bufferFormat.insertSpaces,
    bufferFormat.tabSize,
    bufferFormat.eol,
    language,
    saveStatus,
    problemsSummary.errors,
    problemsSummary.warnings,
    activeGitChange?.patch,
    activeGitChange?.additions,
    activeGitChange?.deletions,
    outlineSymbols,
    predictionUsage.pending,
    predictionUsage.lastError,
    preferences.aiEnabled,
    predictionReady,
    tr,
  ]);
  useEffect(() => () => publishWorkbenchEditorStatus(null), []);
  const prepareMonaco: NonNullable<MonacoEditorProps["beforeMount"]> = monaco => {
    monacoRef.current = monaco;
    projectIndex.initialize(monaco);
    defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme);
    monacoOpenerRef.current?.dispose();
    monacoOpenerRef.current = registerMiniCodeEditorOpener(monaco, (path, label, target) => useAppStore.getState().openEditorFile(path, label, target));
  };

  return (
    <div ref={codeWorkbenchRef} className="mc-editor-panel flex-1 min-h-0 flex flex-col" data-workbench={isCodeWorkbench ? "code" : undefined}>
      <div className="mc-editor-workspace">
        <aside id={explorerId} className="mc-editor-explorer" aria-label={tr("项目文件")} style={{ display: editorExplorerOpen ? "flex" : "none" }}>
          <FileTree />
        </aside>
        <div className="mc-editor-document" onKeyDown={(event) => {
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.key === "Process") return;
          const matchesHistory = (keys: string[], action: "editorNavigateBack" | "editorNavigateForward") =>
            keys.some(key => matchesShortcut(event.nativeEvent, key) && shortcutBindingAllowedInContext(event.nativeEvent, key, action));
          const direction = matchesHistory(historyShortcuts.back, "editorNavigateBack") ? -1
            : matchesHistory(historyShortcuts.forward, "editorNavigateForward") ? 1 : 0;
          if (!direction || navigation.index + direction < 0 || navigation.index + direction >= navigation.entries.length) return;
          event.preventDefault(); event.stopPropagation(); navigateHistory(direction);
        }} onKeyDownCapture={(event) => {
      if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229
        && matchesShortcut(event.nativeEvent, canRenderMarkdown && !secondaryEditorRef.current?.hasTextFocus?.() ? "Mod+K" : EDITOR_INLINE_AI_EDIT_SHORTCUT)) {
        if ((!canRenderMarkdown || secondaryEditorRef.current?.hasTextFocus?.()) && openInlineAiEdit()) {
          event.preventDefault(); event.stopPropagation();
        } else if (hasActiveSelection && editorRef.current) {
          event.preventDefault(); event.stopPropagation(); askAboutSelection(editorRef.current);
        }
      } else if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229
        && matchesShortcut(event.nativeEvent, EDITOR_ASK_SELECTION_SHORTCUT)
        && !isCodeWorkbench && !canRenderMarkdown && hasActiveSelection && editorRef.current) {
        event.preventDefault(); event.stopPropagation(); askAboutSelection(editorRef.current);
      } else if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229
        && supportedEditorActions.includes("definition")
        && (matchesShortcut(event.nativeEvent, shortcutBindings["file.goToDefinition"])
          || matchesShortcut(event.nativeEvent, shortcutBindings["file.findReferences"]))) {
        event.preventDefault();
        event.stopPropagation();
        runEditorAction(matchesShortcut(event.nativeEvent, shortcutBindings["file.goToDefinition"]) ? "definition" : "references");
      } else if (
        !event.defaultPrevented && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229
        && (
          ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && (event.code === "KeyP" || event.key.toLowerCase() === "p"))
          || (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === "F1")
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (isCodeWorkbench) openCodeCommandPaletteRef.current();
        else useAppStore.getState().openCommandPalette(">");
      } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "t") {
        event.preventDefault(); event.stopPropagation(); useAppStore.getState().reopenClosedEditorTab();
      } else if ((event.ctrlKey || event.metaKey) && (((event.key.toLowerCase() === "t") && !event.shiftKey && !event.altKey) || (event.shiftKey && event.key.toLowerCase() === "o")) && !canRenderMarkdown) {
        event.preventDefault(); event.stopPropagation(); setSymbolMode(event.key.toLowerCase() === "t" ? "project" : "file");
      } else if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === "KeyZ") {
        event.preventDefault();
        event.stopPropagation();
        setWordWrap((value) => !value);
      } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key === "\\" && activeTab) {
        event.preventDefault();
        event.stopPropagation();
        toggleSplitEditor();
      }
        }}>
      {encodingPicker && <EditorEncodingPicker currentEncoding={tabs.find(tab => tab.id === encodingPicker.tabId)?.encoding} readOnly={Boolean(tabs.find(tab => tab.id === encodingPicker.tabId)?.readOnly)}
        onPick={(action, encoding) => { void changeEncoding(action, encoding); }} onClose={() => setEncodingPicker(null)} />}
      {symbolMode && monacoRef.current && <Suspense fallback={null}><LazyEditorSymbols monaco={monacoRef.current} workspaceRoot={workingDirectory} path={activeMonacoUri} project={symbolMode === "project"} sourceFiles={projectIndex.sourceFiles} initialQuery={symbolInitialQuery} onClose={() => { setSymbolMode(null); setSymbolInitialQuery(""); }} /></Suspense>}
      {timelineOpen && activeTab && workingDirectory && (
        <Suspense fallback={null}>
          <LazyFileTimelineModal
            filePath={activeTab.path}
            workingDirectory={workingDirectory}
            owner={resolveEditorWorkspaceOwner(activeTab.workspaceOwner, activeTab.path, workingDirectory)}
            readOnly={Boolean(activeTab.readOnly)}
            onCompareWithCurrent={(snapshotContent, label) => {
              setCompareView({
                path: activeTab.path,
                tabId: activeTab.id,
                workspaceRoot: workingDirectory,
                kind: "timeline",
                title: `${tr("对比时间线")} · ${label}`,
                original: snapshotContent,
                modified: activeTab.content,
                editable: !activeTab.readOnly,
              });
              setTimelineOpen(false);
            }}
            onRestoreSnapshot={(snapshotContent) => {
              if (activeTab.readOnly) return;
              const editor = editorRef.current as unknown as {
                getModel?: () => { getValue?: () => string } | null;
                pushUndoStop?: () => boolean | void;
                executeEdits?: (source: string, edits: Array<{ range: InlineEditRange; text: string; forceMoveMarkers?: boolean }>) => boolean;
                focus?: () => void;
              } | null;
              const currentText = editor?.getModel?.()?.getValue?.() ?? activeTab.content;
              const lines = currentText.split("\n");
              const lastLine = lines[lines.length - 1] ?? "";
              const lastLen = lastLine.endsWith("\r") ? lastLine.length - 1 : lastLine.length;
              const fullRange: InlineEditRange = {
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: Math.max(1, lines.length),
                endColumn: lastLen + 1,
              };
              editor?.pushUndoStop?.();
              const applied = Boolean(editor?.executeEdits?.("minicode-timeline-restore", [
                { range: fullRange, text: snapshotContent, forceMoveMarkers: true },
              ]));
              editor?.pushUndoStop?.();
              if (!applied) {
                updateTabContent(activeTab.path, snapshotContent);
              }
              setTimelineOpen(false);
              editor?.focus?.();
            }}
            onClose={() => {
              setTimelineOpen(false);
              editorRef.current?.focus?.();
            }}
          />
        </Suspense>
      )}
      {activeTab?.externalChanged && !isPreviewableMediaPath(activeTab.path) && (
        <div
          className="min-h-9 px-3 py-1.5 flex items-center gap-2 border-b"
          style={{ borderColor: "var(--state-warning)", background: "var(--surface-soft)", color: "var(--text-secondary)", fontSize: "var(--text-xs)" }}
        >
          <FileWarning size={15} style={{ color: "var(--state-warning)" }} />
          <span className="flex-1 min-w-0">{tr("该文件已在磁盘上更改。")}</span>
          <button
            type="button"
            onClick={() => { void (isCodeWorkbench ? revertTabRef.current(activeTab, workingDirectory) : reloadFileFromDisk(activeTab.path)); }}
            className="inline-flex items-center gap-1.5 px-2 py-1 border rounded-[4px] cursor-pointer"
            style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
            title={tr("放弃编辑器中的更改并从磁盘重新加载")}
          >
            <RefreshCw size={13} />
            {tr("重新加载")}</button>
        </div>
      )}

      {(() => {
        const primaryHeaderChrome = (
          <>
        {(!isCodeWorkbench || tabs.length > 0) && (
        <div ref={isCodeWorkbench ? toolbarRef : undefined} className="mc-editor-tabbar">
          {!isCodeWorkbench && <button
            type="button"
            className="mc-editor-explorer-toggle"
            aria-label={editorExplorerOpen ? tr("收起项目文件") : tr("展开项目文件")}
            title={editorExplorerOpen ? tr("收起项目文件") : tr("展开项目文件")}
            aria-expanded={editorExplorerOpen}
            aria-controls={explorerId}
            onClick={() => setEditorExplorerOpen(!editorExplorerOpen)}
          ><FolderTree size={16} aria-hidden="true" /></button>}
      {showEditorTabs && primaryGroupTabs.length > 0 && (
        <div ref={tabListRef} role="tablist" aria-label={tr("打开的文件")} className="mc-editor-tabs"
          data-overflow-left={tabOverflow.left || undefined}
          data-overflow-right={tabOverflow.right || undefined}
          onScroll={syncTabOverflow}
          onWheel={(event) => {
            const el = event.currentTarget;
            if (el.scrollWidth <= el.clientWidth) return;
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
              event.preventDefault();
              el.scrollLeft += event.deltaY;
              syncTabOverflow();
            }
          }}
          onDragOver={event => dragOverGroup(event)} onDragLeave={leaveGroupDrag} onDrop={event => dropGroupTab(event)}>
          {primaryGroupTabs.map((tab, tabIndex) => {
            const tabDirty = editorTabHasChanges(tab);
            const tabLabel = tab.scmMultiDiffInput?.title ?? tab.gitGraphComparison?.title ?? tab.gitResourceInput?.title ?? basename(tab.path);
            const tabResourcePath = tab.gitResourceInput ? tab.gitResourceInput.side === "old" ? tab.gitResourceInput.file.old_path || tab.gitResourceInput.file.path : tab.gitResourceInput.file.path : tab.path;
            const tabTitle = tab.scmMultiDiffInput?.title ?? tab.gitGraphComparison?.title ?? tabResourcePath;
            const groupInput = isCodeWorkbench ? primaryGroup?.inputs.find(input => input.tabId === tab.id) : undefined;
            const tabSticky = groupInput ? groupInput.sticky : Boolean(tab.pinned);
            const tabPreview = groupInput ? !groupInput.pinned : Boolean(tab.preview);
            const active = editorPathsEqual(tab.path, activeTabPath, workingDirectory);
            const dirHint = tab.scmMultiDiffInput ? undefined : tabDirHints.get(tab.id);
            const tabComparisonKey = editorPathComparisonKey(tab.path, workingDirectory);
            const tabDiag = tabComparisonKey
              ? (tabDiagnosticCounts[tabComparisonKey] ?? workspaceDiagnosticCounts.get(tabComparisonKey))
              : undefined;
            const tabErrorCount = tabDiag?.errors ?? 0;
            const tabWarningCount = tabDiag?.warnings ?? 0;
            const tabGitBadge = tabComparisonKey ? tabGitStatusByKey.get(tabComparisonKey) : undefined;
            const tabDiagnosticSeverity = tabErrorCount > 0 ? "error" : tabWarningCount > 0 ? "warning" : undefined;
            return (
              <div
                key={tab.id}
                role="presentation"
                className="editor-tab"
                data-active={active || undefined}
                data-preview={tabPreview || undefined}
                data-pinned={tabSticky || undefined}
                data-diagnostic={tabDiagnosticSeverity}
                data-git-status={tabGitBadge}
                data-dragging={draggedTabId === tab.id && (!isCodeWorkbench || draggedTabRef.current?.groupId === "primary") || undefined}
                data-drop-before={(isCodeWorkbench ? codeTabDrop?.groupId === "primary" && codeTabDrop.index === tabIndex : tabDropIndex === tabIndex) || undefined}
                data-drop-after={tabIndex === primaryGroupTabs.length - 1 && (isCodeWorkbench ? codeTabDrop?.groupId === "primary" && codeTabDrop.index === primaryGroupTabs.length : tabDropIndex === primaryGroupTabs.length) || undefined}
                draggable
                onDragStart={event => startTabDrag(event, tab, isCodeWorkbench ? "primary" : undefined)}
                onDragEnd={finishTabDrag}
                onDoubleClick={() => isCodeWorkbench ? keepCodeGroupInput("primary", tab.id) : useAppStore.getState().keepEditorTab(tab.path)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtxMenu({ x: e.clientX, y: e.clientY, path: tab.path, workspaceRoot: workingDirectory, groupId: isCodeWorkbench ? "primary" : undefined });
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  void (isCodeWorkbench ? closeCodeGroupInput("primary", tab) : handleCloseTab(tab.path));
                }}
                title={tabTitle}
              >
                {isCodeWorkbench && active && <span className="mc-editor-connected-tab-fill" aria-hidden="true" />}
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={tabLabel}
                  aria-description={tabDirty ? tr("{v0}，未保存", { v0: tabTitle }) : tabTitle}
                  tabIndex={active ? 0 : -1}
                  onClick={(event) => handleSetActive(tab.path, { id: tab.id, path: tab.path, tabId: tab.id, focusOwner: event.currentTarget }, "primary")}
                  onKeyDown={(event) => {
                    if (isCodeWorkbench) return;
                    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
                    const nextIndex = event.key === "ArrowRight" ? tabIndex + 1
                      : event.key === "ArrowLeft" ? tabIndex - 1
                      : event.key === "Home" ? 0 : event.key === "End" ? primaryGroupTabs.length - 1 : -1;
                    if (nextIndex < 0 || nextIndex >= primaryGroupTabs.length) return;
                    event.preventDefault();
                    handleSetActive(primaryGroupTabs[nextIndex].path, undefined, "primary");
                    tabListRef.current!.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex].focus();
                  }}
                  onKeyUp={event => {
                    if (!isCodeWorkbench || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault(); event.stopPropagation();
                      handleSetActive(tab.path, { id: tab.id, path: tab.path, tabId: tab.id }, "primary");
                      return;
                    }
                    const nextIndex = event.key === "ArrowRight" || event.key === "ArrowDown" ? tabIndex + 1
                      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? tabIndex - 1
                      : event.key === "Home" ? 0 : event.key === "End" ? primaryGroupTabs.length - 1 : -1;
                    if (nextIndex < 0 || nextIndex >= primaryGroupTabs.length) return;
                    event.preventDefault(); event.stopPropagation();
                    handleSetActive(primaryGroupTabs[nextIndex].path, undefined, "primary");
                    tabListRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus();
                  }}
                  className="min-w-0 flex-1 inline-flex items-center gap-1.5 border-0 bg-transparent p-0 cursor-pointer"
                  style={{ color: "inherit", fontFamily: "inherit" }}
                  title={tabTitle}
                >
                  <span className="editor-tab-file-icon shrink-0" style={{ color: fileGlyphColor(tabResourcePath) }} aria-hidden="true">
                    {tab.scmMultiDiffInput ? <span className="codicon codicon-diff-multiple" /> : fileIcon(tabResourcePath, { size: 16, className: "editor-tab-file-icon-svg", code: isCodeWorkbench })}
                  </span>
                <span className="overflow-hidden text-ellipsis whitespace-nowrap">
                  {tabLabel}
                </span>
                {dirHint && <span className="editor-tab-dir">{dirHint}</span>}
                {(tabErrorCount > 0 || tabWarningCount > 0) && (
                  <span
                    className="editor-tab-diag-badge"
                    data-severity={tabErrorCount > 0 ? "error" : "warning"}
                    aria-hidden="true"
                  >
                    {tabErrorCount > 0 ? tabErrorCount : tabWarningCount}
                  </span>
                )}
                {tabGitBadge && (
                  <span
                    className="editor-tab-git-badge"
                    data-status={tabGitBadge}
                    aria-hidden="true"
                  >
                    {tabGitBadge}
                  </span>
                )}
                </button>
                <button
                  type="button"
                  className="editor-tab-close"
                  data-dirty={tabDirty || undefined}
                  tabIndex={active ? 0 : -1}
                  title={tabSticky ? tr("取消固定标签") : tabDirty ? tr("未保存 · 关闭标签页") : tr("关闭标签页")}
                  aria-label={tabSticky ? `${tr("取消固定标签")} ${tabLabel}` : tr("关闭 {v0}", { v0: tabLabel })}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (tabSticky) { if (isCodeWorkbench) keepCodeGroupInput("primary", tab.id, false); else useAppStore.getState().pinEditorTab(tab.path, false); }
                    else void (isCodeWorkbench ? closeCodeGroupInput("primary", tab) : handleCloseTab(tab.path));
                  }}
                >
                  {tabDirty && <Circle className="editor-tab-dirty" size={9} fill="currentColor" aria-hidden="true" />}
                  {tabSticky ? <Pin className="editor-tab-dismiss" size={14} aria-hidden="true" /> : <X className="editor-tab-dismiss" size={14} aria-hidden="true" />}
                </button>
              </div>
            );
          })}
        </div>
      )}
          {isCodeWorkbench && (showEditorToolbar || activeTab?.gitGraphComparison || activeTab?.scmMultiDiffInput) && (
            <div className="mc-editor-title-actions" data-compact={compactToolbar ? (veryCompactToolbar ? "tight" : "true") : undefined}>
              {tabs.length > 1 && (tabOverflow.left || tabOverflow.right) && (
                <button
                  type="button"
                  className="mc-editor-tabs-overflow-btn"
                  data-testid="editor-tabs-overflow-trigger"
                  aria-label={isEn ? "Show opened editors" : "显示已打开的编辑器"}
                  title={isEn ? `Show opened editors (${tabs.length})` : `显示已打开的编辑器（${tabs.length}）`}
                  aria-haspopup="menu"
                  aria-expanded={Boolean(overflowMenuAnchor)}
                  onClick={(event) => {
                    const target = event.currentTarget;
                    setOverflowMenuAnchor((current) => (current ? null : target));
                  }}
                >
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              )}
              {activeTab?.gitGraphComparison || activeTab?.scmMultiDiffInput ? <Suspense fallback={null}><NativeGitMultiDiffTitle comparison={activeTab.scmMultiDiffInput ?? activeTab.gitGraphComparison!} onSplit={direction => splitCodeGroup("primary", direction)} editorGroups={nativeEditorGroups} /></Suspense> : editorToolbarActions}
            </div>
          )}
        </div>
        )}
      {showEditorToolbar && !activeTab?.scmMultiDiffInput && !activeTab?.gitGraphComparison && !activeTab?.gitResourceInput && (
        <div ref={isCodeWorkbench ? undefined : toolbarRef} className="mc-editor-toolbar" data-compact={compactToolbar ? (veryCompactToolbar ? "tight" : "true") : undefined}>
          {!isCodeWorkbench && !veryCompactToolbar && (
            <div className="mc-editor-actions" role="toolbar" aria-label={tr("代码导航")}>
              <button type="button" aria-label={tr("返回上一位置")} title={historyBackShortcut ? `${tr("返回上一位置")} · ${historyBackShortcut}` : tr("返回上一位置")} disabled={navigation.index <= 0} onClick={() => navigateHistory(-1)}><ArrowLeft size={14} /></button>
              <button type="button" aria-label={tr("前进到下一位置")} title={historyForwardShortcut ? `${tr("前进到下一位置")} · ${historyForwardShortcut}` : tr("前进到下一位置")} disabled={navigation.index >= navigation.entries.length - 1} onClick={() => navigateHistory(1)}><ArrowRight size={14} /></button>
            </div>
          )}
          <EditorBreadcrumbs path={activeTab!.path} displayPath={activeDisplayPath} workspaceRoot={workingDirectory}
            owner={resolveEditorWorkspaceOwner(activeTab!.workspaceOwner, activeTab!.path, workingDirectory)} interactive={isCodeWorkbench}
            symbols={breadcrumbSymbols}
            allSymbols={outlineSymbols}
            onSelectSymbol={(sym) => {
              const ed = editorRef.current;
              if (!ed) return;
              ed.setPosition?.({ lineNumber: sym.line, column: sym.column });
              ed.revealLineInCenter?.(sym.line);
              ed.focus();
            }} />
          {!isCodeWorkbench && editorToolbarActions}
        </div>
      )}
          </>
        );
        const primaryPane = (
      <div className="mc-editor-primary-pane flex-1 min-h-0 overflow-hidden flex flex-col relative">
        {mergeConflicts.length > 0 && activeTab && !activeTab.readOnly && (
          <div
            role="region"
            aria-label={tr("合并冲突")}
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b"
            style={{ borderColor: "var(--border-subtle)", background: "var(--surface-soft)", fontSize: "var(--text-xs)" }}
          >
            <div className="flex items-center gap-2">
              <span className="font-medium" style={{ color: "var(--state-warning, var(--text-primary))" }}>
                {tr("检测到 {count} 处合并冲突", { count: mergeConflicts.length })}
              </span>
              <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                {`${activeConflictIndex + 1}/${mergeConflicts.length}`}
              </span>
              <button
                type="button"
                aria-label={tr("上一处冲突")}
                title={tr("上一处冲突")}
                className="px-1.5 py-0.5 border rounded-[4px] cursor-pointer"
                style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
                onClick={() => jumpToConflict(activeConflictIndex - 1)}
              >
                <ArrowLeft size={12} />
              </button>
              <button
                type="button"
                aria-label={tr("下一处冲突")}
                title={tr("下一处冲突")}
                className="px-1.5 py-0.5 border rounded-[4px] cursor-pointer"
                style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
                onClick={() => jumpToConflict(activeConflictIndex + 1)}
              >
                <ArrowRight size={12} />
              </button>
            </div>
            {activeConflict && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className="px-2 py-0.5 border rounded-[4px] cursor-pointer"
                  style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
                  onClick={() => resolveConflictBlock(activeConflict, "current")}
                >
                  {tr("采用当前更改")}
                </button>
                <button
                  type="button"
                  className="px-2 py-0.5 border rounded-[4px] cursor-pointer"
                  style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
                  onClick={() => resolveConflictBlock(activeConflict, "incoming")}
                >
                  {tr("采用传入更改")}
                </button>
                <button
                  type="button"
                  className="px-2 py-0.5 border rounded-[4px] cursor-pointer"
                  style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
                  onClick={() => resolveConflictBlock(activeConflict, "both")}
                >
                  {tr("保留双方更改")}
                </button>
                {mergeConflicts.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="px-2 py-0.5 border rounded-[4px] cursor-pointer"
                      style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-secondary)" }}
                      onClick={() => resolveAllConflicts("current")}
                    >
                      {tr("全部采用当前")}
                    </button>
                    <button
                      type="button"
                      className="px-2 py-0.5 border rounded-[4px] cursor-pointer"
                      style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-secondary)" }}
                      onClick={() => resolveAllConflicts("incoming")}
                    >
                      {tr("全部采用传入")}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
        {inlineEditSession && workspaceRootsEqual(inlineEditSession.workspaceRoot, workingDirectory) && inlineEditSession.conversationId === conversationId && (() => {
          const session = inlineEditSession;
          const content = (
          <EditorInlineEditBar
            key={inlineEditSession.id}
            workingDirectory={session.workspaceRoot}
            filePath={session.path}
            selectedText={inlineEditSession.selectedText}
            prefix={inlineEditSession.prefix}
            suffix={inlineEditSession.suffix}
            lineLabel={inlineEditSession.lineLabel}
            anchorTop={inlineEditSession.anchorTop}
            onApply={(replacement) => {
              const state = useAppStore.getState();
              const target = state.editorTabs.find(tab => tab.id === session.tabId);
              if (!workspaceRootsEqual(state.workingDirectory, session.workspaceRoot) || state.conversationId !== session.conversationId
                || !target || target.readOnly || target.workspaceOwner !== session.workspaceOwner || !editorPathsEqual(target.path, session.path, session.workspaceRoot)) {
                setInlineEditSession(null); return;
              }
              const editor = session.editor as unknown as {
                getModel?: () => { getValue?: () => string; getVersionId?: () => number } | null;
                pushUndoStop?: () => unknown;
                executeEdits?: (source: string, edits: Array<{ range: InlineEditRange; text: string; forceMoveMarkers?: boolean }>) => boolean;
                focus?: () => void;
              } | null;
              const currentModel = editor?.getModel?.();
              if (session.editor.getModel()?.uri.path !== decodeURIComponent(new URL(editorModelUri(target.path, session.workspaceRoot)).pathname)) {
                setInlineEditSession(null); return;
              }
              const currentContent = currentModel?.getValue?.() ?? target.content;
              const versionChanged = inlineEditSession.modelVersionId !== undefined
                && typeof currentModel?.getVersionId === "function"
                && currentModel.getVersionId() !== inlineEditSession.modelVersionId;
              const currentSlice = extractInlineEditContext(currentContent, inlineEditSession.range).selected;
              if (versionChanged && currentSlice !== inlineEditSession.selectedText) {
                pushToast(tr("editor.inlineEdit.staleRange"), "error");
                setInlineEditSession(null);
                session.editor.focus?.();
                return;
              }
              if (inlineEditSession.modelVersionId === undefined && currentSlice !== inlineEditSession.selectedText) {
                pushToast(tr("editor.inlineEdit.staleRange"), "error");
                setInlineEditSession(null);
                session.editor.focus?.();
                return;
              }
              editor?.pushUndoStop?.();
              const applied = Boolean(editor?.executeEdits?.("minicode-inline-edit", [
                { range: inlineEditSession.range, text: replacement, forceMoveMarkers: true },
              ]));
              editor?.pushUndoStop?.();
              if (!applied && !target.readOnly) {
                updateTabContent(
                  target.path,
                  applyInlineEditReplacement(target.content, inlineEditSession.range, replacement),
                );
              }
              setInlineEditSession(null);
              session.editor.focus?.();
            }}
            onClose={() => {
              setInlineEditSession(null);
              session.editor.focus?.();
            }}
          />);
          const native = session.editor as unknown as import("monaco-editor").editor.IStandaloneCodeEditor;
          return isCodeWorkbench && typeof native.changeViewZones === "function"
            ? <EditorInlineZone key={session.id} editor={native} range={session.range}>{content}</EditorInlineZone>
            : content;
        })()}
        {compareView && activeTab && compareView.tabId === activeTab.id && workspaceRootsEqual(compareView.workspaceRoot, workingDirectory) && editorPathsEqual(compareView.path, activeTab.path, workingDirectory)
          && (!compareView.scmContext || (compareView.scmContext.scopeKey === editorScmContextKey()
            && compareView.scmContext.epoch === gitComparisonEpochRef.current && compareView.scmContext.requestSeq === compareRequestSeqRef.current)) && (
          <div
            role="region"
            aria-label={compareView.title}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.defaultPrevented && !isImeComposingEvent(event)) {
                event.preventDefault();
                event.stopPropagation();
                compareRequestSeqRef.current += 1;
                gitComparisonAbortRef.current?.abort();
                setCompareView(null);
                editorRef.current?.focus();
              }
            }}
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 20,
              display: "flex",
              flexDirection: "column",
              background: "var(--surface-base)",
            }}
          >
            <div className="flex items-center justify-between px-3 py-1.5 border-b" style={{ borderColor: "var(--border-subtle)", background: "var(--surface-soft)", fontSize: "var(--text-xs)" }}>
              <span>{compareView.title}</span>
              <button
                type="button"
                className="inline-flex items-center gap-1 px-2 py-0.5 border rounded-[4px] cursor-pointer"
                style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
                onClick={() => {
                  compareRequestSeqRef.current += 1;
                  gitComparisonAbortRef.current?.abort();
                  setCompareView(null);
                  editorRef.current?.focus();
                }}
              >
                <X size={12} />
                {tr("关闭对比")}
              </button>
            </div>
            <div className="flex-1 min-h-0">
              <Suspense fallback={<EditorLoading />}>
                <LazyMonacoDiffView
                  patch=""
                  originalContent={compareView.original}
                  modifiedContent={compareView.editable ? activeTab.content : compareView.modified}
                  filePath={activeTab.path}
                  language={language}
                  headerLabel={compareView.title}
                  presentation={isCodeWorkbench ? "editor" : "card"}
                  height="100%"
                  readOnly={!compareView.editable}
                  modifiedModelPath={compareView.editable && !canRenderMarkdown ? activeMonacoUri : undefined}
                  onChangeModified={compareView.editable ? (() => {
                    const targetTabId = activeTab.id;
                    const targetPath = activeTab.path;
                    const targetWorkspace = workingDirectory;
                    const scmContext = compareView.scmContext;
                    return (nextValue: string) => {
                      if (scmContext && (scmContext.scopeKey !== editorScmContextKey()
                        || scmContext.epoch !== gitComparisonEpochRef.current || scmContext.requestSeq !== compareRequestSeqRef.current)) return;
                      const state = useAppStore.getState();
                      if (!workspaceRootsEqual(state.workingDirectory, targetWorkspace)) return;
                      const currentTab = state.editorTabs.find((tab) => tab.id === targetTabId);
                      if (!currentTab || currentTab.readOnly || !editorPathsEqual(currentTab.path, targetPath, targetWorkspace)) return;
                      if (currentTab.content === nextValue) return;
                      updateTabContent(currentTab.path, nextValue);
                    };
                  })() : undefined}
                />
              </Suspense>
            </div>
          </div>
        )}
        {activeTab ? (
          activeTab.scmMultiDiffInput ? <Suspense fallback={<EditorLoading />}><NativeScmMultiDiff input={activeTab.scmMultiDiffInput} beforeMount={prepareMonaco} /></Suspense> : activeTab.gitGraphComparison ? <Suspense fallback={<EditorLoading />}><NativeGitMultiDiff comparison={activeTab.gitGraphComparison} /></Suspense> : activeTab.gitResourceInput ? <Suspense fallback={<EditorLoading />}><NativeGitResourceEditor input={activeTab.gitResourceInput} /></Suspense> : activeTab.loading && (isMarkdownPath(activeTab.path) || isPreviewableMediaPath(activeTab.path) || !isEditablePath(activeTab.path)) ? (
            <FileLoading />
          ) : !activeTab.loading && activeTab.error ? (
            <FileLoadErrorNotice path={activeTab.path} error={activeTab.error} onClose={() => closeEditorTab(activeTab.path)} onRetry={() => {
              useAppStore.setState((state) => ({
                editorTabs: state.editorTabs.map((tab) => editorPathsEqual(tab.path, activeTab.path, state.workingDirectory)
                  ? { ...tab, loading: true, error: null }
                  : tab),
              }));
            }} />
          ) : isImagePath(activeTab.path) ? (
            <ImageViewer path={activeTab.path} workingDirectory={workingDirectory} />
          ) : isPdfPath(activeTab.path) ? (
            (() => {
            const pdfRel = workingDirectory ? toWorkspaceRelativePath(activeTab.path, workingDirectory) : "";
            const key = workingDirectory && pdfRel
              ? `${workingDirectory.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}::${pdfRel.replace(/\\/g, "/").toLowerCase()}`
              : "";
            const artifact = key ? latexCompileArtifacts[key] : undefined;
            const trackedFiles = new Set<string>(
              artifact?.sourceMap
                ? [artifact.mainTexRelativePath, ...(artifact.sourceMap.files ?? [])].map((f) => f.replace(/\\/g, "/").toLowerCase())
                : [],
            );
            const hasStaleSource = (currentTabs: typeof tabs): boolean => {
              if (!artifact) return true;
              for (const t of currentTabs) {
                const rel = toWorkspaceRelativePath(t.path, artifact.workspaceRoot)?.replace(/\\/g, "/").toLowerCase();
                if (!rel || !trackedFiles.has(rel)) continue;
                if (!t.readOnly && editorTabHasChanges(t)) return true;
                if (rel === artifact.mainTexRelativePath.replace(/\\/g, "/").toLowerCase() && t.content !== artifact.compiledContent) {
                  return true;
                }
              }
              return false;
            };
            const canNavigateSource = Boolean(
              !compilingLatex
              && artifact
              && artifact.status === "ready"
              && artifact.sourceMap
              && workspaceRootsEqual(artifact.workspaceRoot, workingDirectory)
              && !hasStaleSource(tabs),
            );
            const handleLatexSourceClick = canNavigateSource && artifact?.sourceMap
              ? (pageNumber: number, xPt: number, yPt: number) => {
                  const latestState = useAppStore.getState();
                  if (!workspaceRootsEqual(artifact.workspaceRoot, latestState.workingDirectory)) return;
                  if (hasStaleSource(latestState.editorTabs)) return;
                  const located = resolveLatexSourceLocation(artifact.sourceMap, pageNumber, xPt, yPt);
                  if (!located) return;
                  latestState.openEditorFile(located.path, undefined, { line: located.line, exact: true, preview: false });
                }
              : undefined;
            return (
              <PdfViewer
                path={activeTab.path}
                workingDirectory={workingDirectory}
                onSourceClick={handleLatexSourceClick}
                sourceClickRequiresModifier={Boolean(secondaryTab)}
              />
            );
          })()
          ) : !isEditablePath(activeTab.path) ? (
            <HexBinaryViewer
              path={activeTab.path}
              workingDirectory={workingDirectory}
              owner={resolveEditorWorkspaceOwner(activeTab.workspaceOwner, activeTab.path, workingDirectory)}
            />
          ) : !activeTab.loading && activeTab.largeFile ? (
            <LargeFileNotice tab={activeTab} />
          ) : canRenderMarkdown ? (
            <div className="agent-edit-editor-host relative flex-1 min-h-0 flex flex-col">
              <div className={markdownSplitPreview ? "mc-md-split-pane" : "flex-1 min-h-0 flex flex-col"}>
                <div
                  className={markdownSplitPreview ? "mc-md-split-editor" : "flex-1 min-h-0 flex flex-col"}
                  onScrollCapture={(event) => {
                    if (!markdownSplitPreview || !markdownSplitScrollRef.current) return;
                    const src = event.target as HTMLElement | null;
                    if (!src || src.scrollHeight <= src.clientHeight) return;
                    const ratio = src.scrollTop / (src.scrollHeight - src.clientHeight);
                    const dst = markdownSplitScrollRef.current;
                    if (dst.scrollHeight > dst.clientHeight) {
                      dst.scrollTop = ratio * (dst.scrollHeight - dst.clientHeight);
                    }
                  }}
                >
                  <Suspense fallback={<EditorLoading />}>
                    <LazyLiveMarkdownEditor
                      documentId={activeTab.id}
                      sessions={markdownSessions.current}
                      value={activeTab.content}
                      readOnly={Boolean(activeTab.readOnly)}
                      textScale={textScale}
                      codeFontSize={codeFontSize}
                      fonts={appearanceThemes[resolvedTheme]?.fonts}
                      wordWrap={markdownWordWrap}
                      tabSize={preferences.tabSize}
                      insertSpaces={preferences.insertSpaces}
                      scopeId={markdownScopeId}
                      components={markdownPreviewComponents}
                      urlTransform={markdownUrlTransform}
                      resolveUrl={resolveMarkdownUrl}
                      onChange={(value) => updateTabContent(activeTab.path, value)}
                      onMount={mountTextSurface}
                      onActionShortcuts={(shortcuts) => {
                        if (!shortcuts) {
                          setMarkdownActionShortcuts((current) => current?.tabId === activeTab.id
                            && workspaceRootsEqual(current.workspaceRoot, workingDirectory) ? null : current);
                          return;
                        }
                        const current = useAppStore.getState();
                        const tab = current.editorTabs.find((tab) => tab.id === activeTab.id);
                        if (!workspaceRootsEqual(current.workingDirectory, workingDirectory) || !tab
                          || !editorPathsEqual(tab.path, current.activeTabPath, workingDirectory)) return;
                        setMarkdownActionShortcuts({ tabId: activeTab.id, workspaceRoot: workingDirectory, shortcuts });
                      }}
                      bufferTransactions={activeTab.pendingBufferTransactions}
                      onConsumeBufferTransactions={() => useAppStore.getState().consumeEditorBufferTransactions(activeTab.path, workingDirectory)}
                    />
                  </Suspense>
                </div>
                {markdownSplitPreview && (
                  <Suspense fallback={<EditorLoading />}>
                    <LazyMarkdownSplitPreview
                      content={activeTab.content}
                      components={markdownPreviewComponents}
                      urlTransform={markdownUrlTransform}
                      scrollRef={markdownSplitScrollRef}
                    />
                  </Suspense>
                )}
              </div>
              <AgentEditReviewBar
                total={agentEditReview.total}
                currentIndex={agentEditReview.currentIndex}
                currentLine={agentEditReview.currentLine}
                onReveal={agentEditReview.reveal}
                onPrev={agentEditReview.prev}
                onNext={agentEditReview.next}
                onKeep={agentEditReview.keep}
                onUndo={agentEditReview.undo}
                onKeepAll={agentEditReview.keepAll}
              />
            </div>
          ) : showingDelimitedTablePreview && activeDelimitedKind ? (
            <DelimitedTablePreview
              content={activeTab.content}
              kind={activeDelimitedKind}
              locale={locale}
            />
          ) : (
            <div className="agent-edit-editor-host relative flex-1 min-h-0 flex flex-col">
            <Suspense fallback={activeTab.loading ? <FileLoading /> : <EditorLoading />}>
              <LazyMonacoEditor
                key={normalizeWorkspaceRoot(workingDirectory)}
                fileLoading={activeTab.loading}
                height="100%"
                language={language}
                theme={monacoTheme}
                beforeMount={prepareMonaco}
                path={activeMonacoUri}
                keepCurrentModel={true}
                loading={<EditorLoading />}
                value={activeTab.content}
                onChange={(value) => {
                  if (!projectIndex.ownsModel(activeTab.path)) updateTabContent(activeTab.path, value ?? "");
                }}
                onMount={(editor) => {
                  editor.getContribution("editor.contrib.inlineCompletionsController");
                  monacoUndoServiceRef.current = captureMonacoUndoService(editor) ?? monacoUndoServiceRef.current;
                  mountTextSurface(editor as MonacoEditorInstance);
                  const tabAcceptance = registerInlinePredictionTabAcceptance(monacoRef.current!, editor, tr("接受代码预测"));
                  setPredictionReady(true);
                  const keyDownSubscription = editor.onKeyDown?.((event) => {
                    const hasModifier = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
                    if (!hasModifier && (nextEditRef.current.prediction || nextEditRef.current.loading || nextEditRef.current.hasPending?.())) {
                      if (nextEditRef.current.prediction && (event.browserEvent?.key === "Tab" || event.keyCode === monacoRef.current?.KeyCode.Tab)) {
                        event.preventDefault();
                        event.stopPropagation();
                        nextEditRef.current.accept();
                        return;
                      }
                      if (event.browserEvent?.key === "Escape" || event.keyCode === monacoRef.current?.KeyCode.Escape) {
                        event.preventDefault();
                        event.stopPropagation();
                        nextEditRef.current.dismiss();
                        return;
                      }
                    }
                    if ((event.browserEvent?.key === "Escape" || event.keyCode === monacoRef.current?.KeyCode.Escape)
                      && !hasModifier
                      && hasPendingInlinePrediction(editor.getModel?.())) {
                      cancelInlinePrediction(editor);
                    }
                  });
                  const blurSubscription = (editor as unknown as { onDidBlurEditorText?: (cb: () => void) => { dispose: () => void } }).onDidBlurEditorText?.(() => {
                    saveTabOnBlurRef.current();
                  });
                  editor.onDidDispose(() => {
                    blurSubscription?.dispose();
                    tabAcceptance?.dispose();
                    keyDownSubscription?.dispose();
                    setPredictionReady(false);
                  });
                  editor.addAction({
                    id: "workbench.action.showCommands",
                    label: locale === "en-US" ? "Show All Commands" : "显示所有命令",
                    keybindings: [
                      monacoRef.current!.KeyMod.CtrlCmd | monacoRef.current!.KeyMod.Shift | monacoRef.current!.KeyCode.KeyP,
                      monacoRef.current!.KeyCode.F1,
                    ],
                    run: () => {
                      if (isCodeWorkbench) openCodeCommandPaletteRef.current();
                      else useAppStore.getState().openCommandPalette(">");
                    },
                  });
                  if (isCodeWorkbench) {
                    // The shipped editor context menu uses this real standalone
                    // command. Give Code mode the same workbench QuickInput host.
                    let disposed = false;
                    let command: { dispose(): void } | undefined;
                    void import("monaco-editor/platform/commands/common/commands.js").then(({ CommandsRegistry }) => {
                      if (!disposed) command = CommandsRegistry.registerCommand("editor.action.quickCommand", () => openCodeCommandPaletteRef.current());
                    });
                    editor.onDidDispose(() => { disposed = true; command?.dispose(); });
                  }
                  editor.addAction({ id: "minicode.predict", label: tr("代码预测"),
                    keybindings: [monacoRef.current!.KeyMod.Alt | monacoRef.current!.KeyCode.Backslash],
                    run: (target) => { triggerInlinePrediction(target); },
                  });
                  editor.addAction({
                    id: "minicode.editor.nextEditPrediction",
                    label: tr("下一步编辑预测"),
                    keybindings: [monacoRef.current!.KeyMod.Alt | monacoRef.current!.KeyMod.Shift | monacoRef.current!.KeyCode.KeyE],
                    run: () => { void nextEditRef.current.trigger(); },
                  });
                  editor.addAction({
                    id: "minicode.debug.toggleBreakpoint",
                    label: tr("切换断点"),
                    keybindings: [monacoRef.current!.KeyCode.F9],
                    run: () => { toggleBreakpointRef.current?.(); },
                  });
                }}
                options={{
                  ...miniCodeCodeEditingOptions,
                  fixedOverflowWidgets: true,
                  colorDecorators: true,
                  defaultColorDecorators: language === "css" || language === "scss" || language === "less" ? "auto" : "always",
                  inlineSuggest: { enabled: preferences.aiEnabled, showToolbar: "onHover" },
                  automaticLayout: true,
                  readOnly: Boolean(activeTab.readOnly),
                  fontFamily: isCodeWorkbench && !appearanceThemes[resolvedTheme]?.fonts?.code ? undefined : codeFontFamily(),
                  fontSize: codeFontSize,
                  lineHeight: isCodeWorkbench && !preferences.lineHeightRatio ? 0 : Math.round(codeFontSize * (preferences.lineHeightRatio || 1.55)),
                  minimap: {
                    enabled: minimap && !compactToolbar && (!secondaryTab || (splitContainerWidth > 0 && splitContainerWidth * splitRatio >= 520)),
                    maxColumn: 80,
                    showSlider: "mouseover",
                    renderCharacters: false,
                  },
                  scrollBeyondLastLine: preferences.scrollBeyondLastLine,
                  rulers: preferences.rulers,
                  columnSelection: preferences.columnSelection,
                  wordWrap: codeWordWrap ? "on" : "off",
                  fontLigatures: preferences.fontLigatures,
                  tabSize: preferences.tabSize,
                  insertSpaces: preferences.insertSpaces,
                  detectIndentation: preferences.detectIndentation,
                  linkedEditing: preferences.linkedEditing,
                  inlayHints: { enabled: preferences.inlayHints ? "on" : "off" },
                  lineNumbers: preferences.lineNumbers ? "on" : "off",
                  cursorBlinking: reducedMotion ? "solid" : "smooth",
                  cursorSmoothCaretAnimation: reducedMotion ? "off" : "on",
                  renderLineHighlight: "all",
                  renderWhitespace: preferences.renderWhitespace,
                  roundedSelection: false,
                  padding: { top: isCodeWorkbench ? 0 : 4, bottom: isCodeWorkbench ? 0 : 16 },
                  lineNumbersMinChars: isCodeWorkbench ? 3 : 4,
                  lineDecorationsWidth: isCodeWorkbench ? 10 : 12,
                  renderFinalNewline: "dimmed",
                  folding: true,
                  glyphMargin: isCodeWorkbench || agentEditReview.total > 0 || isTestFile || isDebugEditableFile,
                  bracketPairColorization: { enabled: true },
                  guides: { indentation: true, bracketPairs: true },
                  smoothScrolling: !reducedMotion,
                  stickyScroll: { enabled: preferences.stickyScroll, maxLineCount: 5 },
                  scrollbar: {
                    verticalScrollbarSize: 12,
                    horizontalScrollbarSize: 12,
                    useShadows: true,
                    alwaysConsumeMouseWheel: false,
                  },
                  overviewRulerBorder: false,
                  hideCursorInOverviewRuler: true,
                }}
              />
            </Suspense>
            {!activeTab.loading && <AgentEditReviewBar
              total={agentEditReview.total}
              currentIndex={agentEditReview.currentIndex}
              currentLine={agentEditReview.currentLine}
              onReveal={agentEditReview.reveal}
              onPrev={agentEditReview.prev}
              onNext={agentEditReview.next}
              onKeep={agentEditReview.keep}
              onUndo={agentEditReview.undo}
              onKeepAll={agentEditReview.keepAll}
            />}
            {!activeTab.loading && nextEdit.prediction && (
              <div className="mc-next-edit-banner" role="status" aria-live="polite">
                <div className="mc-next-edit-header">
                  <span className="mc-next-edit-badge">
                    L{nextEdit.prediction.startLine}–L{nextEdit.prediction.endLine}
                  </span>
                  <span className="mc-next-edit-reason">
                    {nextEdit.prediction.reason || (nextEdit.prediction.replacement === "" ? tr("删除行") : tr("跨行改写"))}
                  </span>
                  <div className="mc-next-edit-actions">
                    <button type="button" className="mc-next-edit-btn-accept" onClick={nextEdit.accept}>
                      {tr("接受 (Tab)")}
                    </button>
                    <button type="button" className="mc-next-edit-btn-dismiss" onClick={nextEdit.dismiss}>
                      {tr("忽略 (Esc)")}
                    </button>
                  </div>
                </div>
                <div className="mc-next-edit-diff">
                  {nextEdit.prediction.originalText.split(/\r?\n/).map((ln, idx) => (
                    <div key={`del-${idx}`} className="mc-next-edit-diff-del">- {ln}</div>
                  ))}
                  {nextEdit.prediction.replacement !== "" && nextEdit.prediction.replacement.split(/\r?\n/).map((ln, idx) => (
                    <div key={`add-${idx}`} className="mc-next-edit-diff-add">+ {ln}</div>
                  ))}
                </div>
              </div>
            )}
            {!activeTab.loading && !nextEdit.prediction && gitGutter.activeHunk && (
              <div className="mc-next-edit-banner" role="region" aria-label={tr("与 Git HEAD 对比")}>
                <div className="mc-next-edit-header">
                  <span className="mc-next-edit-badge">
                    L{gitGutter.activeHunk.startLine}–L{gitGutter.activeHunk.endLine}
                  </span>
                  <span className="mc-next-edit-reason">
                    {gitGutter.activeHunk.kind === "add"
                      ? tr("新增行")
                      : gitGutter.activeHunk.kind === "delete"
                        ? tr("已删除行")
                        : tr("修改行")}
                  </span>
                  <div className="mc-next-edit-actions">
                    {gitGutter.hunks.length > 1 && (
                      <>
                        <button type="button" className="mc-next-edit-btn-dismiss" onClick={() => { gitGutter.navigateHunk("prev"); }}>
                          {tr("上一处")}
                        </button>
                        <button type="button" className="mc-next-edit-btn-dismiss" onClick={() => { gitGutter.navigateHunk("next"); }}>
                          {tr("下一处")}
                        </button>
                      </>
                    )}
                    {!activeTab.readOnly && gitGutter.activeHunk.revertable !== false && (
                      <button type="button" className="mc-next-edit-btn-accept" onClick={() => { gitGutter.revertHunk(); }}>
                        {tr("还原此更改")}
                      </button>
                    )}
                    <button type="button" className="mc-next-edit-btn-dismiss" onClick={gitGutter.closeHunk}>
                      {tr("关闭")}
                    </button>
                  </div>
                </div>
                <div className="mc-next-edit-diff">
                  {gitGutter.activeHunk.originalLines.map((ln, idx) => (
                    <div key={`git-del-${idx}`} className="mc-next-edit-diff-del">- {ln}</div>
                  ))}
                  {gitGutter.activeHunk.modifiedLines.map((ln, idx) => (
                    <div key={`git-add-${idx}`} className="mc-next-edit-diff-add">+ {ln}</div>
                  ))}
                </div>
              </div>
            )}
            </div>
          )
        ) : (
          <div className="mc-editor-watermark" data-testid="editor-empty-watermark">
            <div className="mc-editor-watermark-brand">
              <span className="editor-empty-file-icon mc-editor-watermark-logo" aria-hidden="true">
                <FileCode2 size={44} strokeWidth={1.25} className="editor-empty-file-icon-svg" />
              </span>
              <div className="mc-editor-watermark-title">{tr("未打开文件")}</div>
            </div>
            <div className="mc-editor-watermark-grid" role="group" aria-label={isEn ? "Editor shortcuts" : "编辑器快捷操作"}>
              {[
                {
                  id: "command-palette",
                  label: isEn ? "Show All Commands" : "显示所有命令",
                  shortcut: formatShortcutForDisplay((shortcutBindings.commandPalette ?? ["Mod+K"]).filter(Boolean)),
                  run: () => useAppStore.getState().toggleCommandPalette(),
                },
                ...(quickOpenEnabled ? [{
                  id: "quick-open",
                  label: isEn ? "Go to File" : "转到文件",
                  shortcut: quickOpenShortcut,
                  run: () => useAppStore.getState().toggleQuickOpen(),
                }] : []),
                {
                  id: "workspace-search",
                  label: isEn ? "Find in Files" : "在文件中查找",
                  shortcut: formatShortcutForDisplay((shortcutBindings.workspaceSearch ?? ["Mod+Shift+F"]).filter(Boolean)),
                  run: () => useAppStore.getState().openWorkspaceSearch(),
                },
                {
                  id: "toggle-terminal",
                  label: isEn ? "Toggle Terminal" : "切换终端",
                  shortcut: formatShortcutForDisplay((shortcutBindings.terminal ?? ["Ctrl+Backquote"]).filter(Boolean)),
                  run: () => useAppStore.getState().toggleTerminal(),
                },
                {
                  id: "toggle-chat",
                  label: isEn ? "Toggle AI Chat" : "切换 AI 聊天",
                  shortcut: formatShortcutForDisplay((shortcutBindings.sidePanel ?? ["Mod+Alt+B"]).filter(Boolean)),
                  run: () => useAppStore.getState().toggleRightPanel(),
                },
              ].map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className="mc-editor-watermark-row"
                  data-watermark-action={entry.id}
                  onClick={entry.run}
                >
                  <span className="mc-editor-watermark-label">{entry.label}</span>
                  <span className="mc-editor-watermark-keys">
                    {entry.shortcut && <kbd className="mc-editor-watermark-kbd">{entry.shortcut}</kbd>}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
        );
        return <NativeEditorGroupGrid scope={workingDirectory} layout={isCodeWorkbench ? codeGroups.layout : { group: "primary" }} groups={isCodeWorkbench ? codeGroups.groups.map(group => group.id) : ["primary"]}
          onSizes={(branch, sizes) => setCodeGroups(state => resizeEditorGroupLayout(state, branch, sizes))} renderGroup={groupId => {
          if (isCodeWorkbench && groupId !== "primary") {
          const group = codeGroups.groups.find(group => group.id === groupId)!;
          return <EditorGroupPane group={group} tabs={tabs} workspace={workingDirectory} active={codeGroups.activeGroup === groupId}
            theme={monacoTheme} fontSize={codeFontSize} wordWrap={codeWordWrap} preferences={preferences} editorGroups={nativeEditorGroups} Editor={LazyMonacoEditor}
            beforeMount={prepareMonaco}
            saveStatus={saveStatus} errorCount={problemsSummary.errors} warningCount={problemsSummary.warnings}
            onChangeEncoding={openEncodingPicker} onSaveAll={() => { void saveAll(); }}
            onContextMenu={(event, tab) => { event.preventDefault(); setCtxMenu({ x: event.clientX, y: event.clientY, path: tab.path, workspaceRoot: workingDirectory, groupId }); }}
            renderSpecial={tab => {
              if (tab.scmMultiDiffInput) return <Suspense fallback={<EditorLoading />}><NativeScmMultiDiff input={tab.scmMultiDiffInput} beforeMount={prepareMonaco} /></Suspense>;
              if (tab.gitGraphComparison) return <Suspense fallback={<EditorLoading />}><NativeGitMultiDiff comparison={tab.gitGraphComparison} /></Suspense>;
              if (tab.gitResourceInput) return <Suspense fallback={<EditorLoading />}><NativeGitResourceEditor input={tab.gitResourceInput} /></Suspense>;
              if (tab.loading) return undefined;
              if (tab.error) return <FileLoadErrorNotice path={tab.path} error={tab.error} onClose={() => { void closeCodeGroupInput(groupId, tab); }} onRetry={() => {
                useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(item => item.id === tab.id ? { ...item, loading: true, error: null } : item) }));
              }} />;
              if (isImagePath(tab.path)) return <ImageViewer path={tab.path} workingDirectory={workingDirectory} />;
              if (isPdfPath(tab.path)) return <PdfViewer path={tab.path} workingDirectory={workingDirectory} />;
              if (!isEditablePath(tab.path)) return <HexBinaryViewer path={tab.path} workingDirectory={workingDirectory} owner={resolveEditorWorkspaceOwner(tab.workspaceOwner, tab.path, workingDirectory)} />;
              if (tab.largeFile) return <LargeFileNotice tab={tab} />;
              return undefined;
            }}
            onActivate={() => activateCodeGroup(groupId)}
            draggedTabId={draggedTabRef.current?.groupId === groupId ? draggedTabId : null}
            dropIndex={codeTabDrop?.groupId === groupId ? codeTabDrop.index : null}
            onDragStart={(event, tab) => startTabDrag(event, tab, groupId)} onDragEnd={finishTabDrag}
            onDragOver={event => dragOverGroup(event, groupId)} onDragLeave={leaveGroupDrag} onDrop={event => dropGroupTab(event, groupId)}
            onRestoreTransferredState={editor => restoreTransferredGroupView(groupId, editor as unknown as MonacoEditorInstance)}
            onSelect={tab => {
              const next = selectGroupInput(codeGroupsRef.current, groupId, tab, tabs, !tab.preview);
              codeGroupsRef.current = next; setCodeGroups(next); lastGroupInput.current = tab.path; setActiveTab(tab.path);
            }}
            onKeep={tabId => keepCodeGroupInput(groupId, tabId)} onUnstick={tabId => keepCodeGroupInput(groupId, tabId, false)}
            onClose={tab => { void closeCodeGroupInput(groupId, tab); }} onCloseGroup={() => { void closeCodeGroup(groupId); }}
            onSplit={direction => splitCodeGroup(groupId, direction)}
            onChange={(path, value) => { if (!projectIndex.ownsModel(path)) updateTabContent(path, value); }} onSave={tab => { void saveTargetTab(tab); }}
            onBlurSave={path => saveTabOnBlurRef.current(path)}
            onEditor={editor => { if (editor) groupEditors.current.set(groupId, editor); else groupEditors.current.delete(groupId); }} />;
          }
          return (
          <div
            ref={splitContainerRef}
            className="mc-editor-split-container"
            data-split-open={!isCodeWorkbench && secondaryTab ? "true" : "false"}
            data-active-editor-group={isCodeWorkbench ? codeGroups.activeGroup : secondaryTab ? splitState.activeGroup : "primary"}
          >
            <div
              key="primary-editor-group"
              className="mc-editor-split-primary"
              style={!isCodeWorkbench && secondaryTab ? { flex: `0 0 ${(splitRatio * 100).toFixed(2)}%` } : undefined}
              data-active-group={isCodeWorkbench ? codeGroups.activeGroup === "primary" || undefined : secondaryTab && splitState.activeGroup === "primary" ? "true" : undefined}
              onMouseDown={isCodeWorkbench ? () => activateCodeGroup("primary") : secondaryTab ? () => setSplitState((prev) => focusEditorGroup(prev, "primary")) : undefined}
              onFocusCapture={isCodeWorkbench ? () => activateCodeGroup("primary") : undefined}
            >
              {primaryHeaderChrome}
              {primaryPane}
            </div>
            {!isCodeWorkbench && secondaryTab && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={isEn ? "Resize split editor" : "调整分屏宽度"}
                aria-valuemin={20}
                aria-valuemax={80}
                aria-valuenow={Math.round(splitRatio * 100)}
                tabIndex={0}
                className="mc-editor-split-sash"
                data-testid="editor-split-sash"
                data-dragging={draggingSplitSash ? "true" : undefined}
                title={isEn ? "Drag to resize split · Double-click to reset 50/50" : "拖动调整分屏比例 · 双击重置为 50/50"}
                onPointerDown={beginSplitSashDrag}
                onDoubleClick={() => setSplitRatio(0.5)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft") {
                    event.preventDefault();
                    setSplitRatio((prev) => Math.max(0.2, Number((prev - 0.05).toFixed(2))));
                  } else if (event.key === "ArrowRight") {
                    event.preventDefault();
                    setSplitRatio((prev) => Math.min(0.8, Number((prev + 0.05).toFixed(2))));
                  } else if (event.key === "Home") {
                    event.preventDefault();
                    setSplitRatio(0.2);
                  } else if (event.key === "End") {
                    event.preventDefault();
                    setSplitRatio(0.8);
                  } else if (event.key === "Enter" || event.key === "0") {
                    event.preventDefault();
                    setSplitRatio(0.5);
                  }
                }}
              />
            )}
            {!isCodeWorkbench && secondaryTab && (
              <Suspense fallback={<EditorLoading />}>
                <LazyEditorSplitPane
                  key="secondary-editor-group"
                  tabs={tabs}
                  secondaryTab={secondaryTab}
                  editable={isEditablePath(secondaryTab.path)}
                  workingDirectory={workingDirectory}
                  primaryPath={activeTabPath}
                  active={splitState.activeGroup === "secondary"}
                  monacoTheme={monacoTheme}
                  codeFontSize={codeFontSize}
                  preferences={preferences}
                  wordWrap={codeWordWrap}
                  minimap={minimap && !compactToolbar && splitContainerWidth > 0 && splitContainerWidth * (1 - splitRatio) >= 520}
                  compact={compactToolbar}
                  reducedMotion={reducedMotion}
                  MonacoEditorComponent={LazyMonacoEditor}
                  onSelectPath={(path) => setSplitState((prev) => openInSecondaryGroup(prev, path, workingDirectory))}
                  onFocus={() => setSplitState((prev) => focusEditorGroup(prev, "secondary"))}
                  onSwap={() => {
                    const swapped = swapSplitGroups(splitState, activeTabPath, workingDirectory);
                    setSplitState(swapped.split);
                    if (swapped.nextPrimaryPath) setActiveTab(swapped.nextPrimaryPath);
                  }}
                  onPromoteToPrimary={() => {
                    setActiveTab(secondaryTab.path);
                    setSplitState(closeSecondaryGroup());
                  }}
                  onRevealInExplorer={(path) => revealTabInExplorer(path)}
                  onClose={() => setSplitState(closeSecondaryGroup())}
                  onChangeContent={(path, content) => updateTabContent(path, content)}
                  onSaveTab={(tab) => { void saveTargetTab(tab); }}
                  onBlurSave={(path) => { saveTabOnBlurRef.current(path); }}
                  onEditorChange={(editor) => { secondaryEditorRef.current = editor; }}
                />
              </Suspense>
            )}
          </div>
        );
        }} />;
      })()}

      {(() => {
        const secondaryStatus = (
          <>
            {activeTab?.sizeBytes != null && <span className="mc-editor-status-size">{formatBytes(activeTab.sizeBytes)}</span>}
            {activeTab?.draftRestored && <span title={activeTab.loadWarning || tr("未保存正文已从本机草稿恢复")}>{tr("已恢复草稿")}</span>}
            {activeTab?.readOnly && (
              <span className="inline-flex items-center gap-1" title={isEn ? "Read-only" : tr("只读")}>
                <LockKeyhole size={14} /> {tr("只读")}</span>
            )}
            {activeTab && !canRenderMarkdown && !isImagePath(activeTab.path) && !isPdfPath(activeTab.path) && (
              <>
                <SelectMenu
                  className="mc-editor-indent-select"
                  popoverClassName="mc-editor-select-popover"
                  ariaLabel={tr("缩进模式与宽度")}
                  title={bufferFormat.insertSpaces ? tr("Spaces: {v0}", { v0: bufferFormat.tabSize }) : tr("Tabs: {v0}", { v0: bufferFormat.tabSize })}
                  align="end"
                  value={`${bufferFormat.insertSpaces ? "spaces" : "tabs"}:${bufferFormat.tabSize}`}
                  onValueChange={(value) => {
                    const [mode, rawSize] = value.split(":");
                    const insertSpaces = mode !== "tabs";
                    const tabSize = Number(rawSize) || 4;
                    manualIndentOverridesRef.current.set(activeTab.id, { insertSpaces, tabSize });
                    const monaco = monacoRef.current;
                    const model = (editorRef.current?.getModel?.() as import("monaco-editor").editor.ITextModel | null | undefined)
                      ?? (monaco?.editor?.getModel && activeMonacoUri ? monaco.editor.getModel(monaco.Uri.parse(activeMonacoUri)) : null);
                    if (model && typeof model.updateOptions === "function" && !(model as { isDisposed?: () => boolean }).isDisposed?.()) {
                      model.updateOptions({ insertSpaces, tabSize, indentSize: tabSize });
                    }
                    setBufferFormat((prev) => ({ ...prev, insertSpaces, tabSize }));
                  }}
                >
                  {[2, 4, 8].map((size) => <option key={`spaces:${size}`} value={`spaces:${size}`}>{tr("Spaces: {v0}", { v0: size })}</option>)}
                  {[2, 4, 8].map((size) => <option key={`tabs:${size}`} value={`tabs:${size}`}>{tr("Tabs: {v0}", { v0: size })}</option>)}
                </SelectMenu>
                <button type="button" className="mc-editor-status-encoding" title={tr("文件编码")}
                  aria-haspopup="dialog" onClick={openEncodingPicker}>{editorEncodingLabel(activeTab.encoding)}</button>
                {activeTab.readOnly ? (
                  <span className="mc-editor-status-eol">{bufferFormat.eol}</span>
                ) : (
                  <button
                    type="button"
                    className="mc-editor-status-eol"
                    title={tr("行尾序列：点击切换为 {v0}", { v0: bufferFormat.eol === "LF" ? "CRLF" : "LF" })}
                    aria-label={tr("行尾序列：点击切换为 {v0}", { v0: bufferFormat.eol === "LF" ? "CRLF" : "LF" })}
                    onClick={() => {
                      const nextEol: "LF" | "CRLF" = bufferFormat.eol === "LF" ? "CRLF" : "LF";
                      const monaco = monacoRef.current;
                      const model = (editorRef.current?.getModel?.() as import("monaco-editor").editor.ITextModel | null | undefined)
                        ?? (monaco?.editor?.getModel && activeMonacoUri ? monaco.editor.getModel(monaco.Uri.parse(activeMonacoUri)) : null);
                      if (model && typeof model.pushEOL === "function" && !(model as { isDisposed?: () => boolean }).isDisposed?.()) {
                        model.pushEOL(nextEol === "CRLF" ? 1 : 0);
                      } else {
                        const converted = (activeTab.content ?? "").replace(/\r\n|\r|\n/g, nextEol === "CRLF" ? "\r\n" : "\n");
                        updateTabContent(activeTab.path, converted);
                      }
                      setBufferFormat((prev) => ({ ...prev, eol: nextEol }));
                    }}
                  >
                    {bufferFormat.eol}
                  </button>
                )}
              </>
            )}
            {activeTab && canAskAboutSelection && !canRenderMarkdown ? (
              <SelectMenu
                className="mc-editor-language-select"
                popoverClassName="mc-editor-select-popover"
                ariaLabel={tr("文件语言")}
                title={tr("更改文件语言模式；纯文本不会显示语法颜色")}
                align="end"
                value={activeTab.language ?? "auto"}
                onValueChange={(value) => useAppStore.getState().setEditorTabLanguage(activeTab.path, value === "auto" ? undefined : value)}
              >
                <option value="auto">{tr("自动 ·") + " "}{editorLanguageName(guessLanguage(activeTab.path), tr, activeTab.path)}</option>
                {editorLanguages.map(([id, name]) => <option key={id} value={id}>{id === "plaintext" ? tr("纯文本") : name}</option>)}
              </SelectMenu>
            ) : <span>{editorLanguageName(language, tr, activeTab?.path)}</span>}
            {activeTab && !canRenderMarkdown && !isImagePath(activeTab.path) && !isPdfPath(activeTab.path) && !activeTab.readOnly && !activeTab.largeFile && <button
              type="button" className="mc-editor-prediction-status" data-error={Boolean(predictionUsage.lastError)}
              aria-label={preferences.aiEnabled ? tr("触发代码预测") : tr("开启代码预测")}
              title={predictionUsage.lastError || tr("暂停输入自动预测。Alt + \\ 手动触发，Tab 接受，Esc 取消。")}
              disabled={!predictionReady || predictionUsage.pending}
              onClick={() => {
                setStatusOverflowOpen(false);
                const target = editorRef.current as unknown as import("monaco-editor").editor.IStandaloneCodeEditor;
                target.focus();
                void target.getAction("minicode.predict")!.run();
              }}><Sparkles size={12} /><span>{predictionUsage.pending ? tr("正在预测…") : predictionUsage.lastError ? tr("预测失败 · 重试") : preferences.aiEnabled ? tr("代码预测") : tr("开启预测")}</span></button>}
            {activeGitChange?.patch && (
              <button
                type="button"
                onClick={openActiveFileDiff}
                className="mc-editor-status-diff"
              >
                <GitCompare size={14} />
                Diff
                <span style={{ color: "var(--diff-added-foreground)" }}>+{activeGitChange.additions}</span>
                <span style={{ color: "var(--diff-removed-foreground)" }}>-{activeGitChange.deletions}</span>
              </button>
            )}
            {showEditorToolbar && projectIndex.status.phase !== "idle" && <button
              type="button"
              className="mc-editor-index-status"
              data-phase={projectIndex.status.phase}
              onClick={projectIndex.refresh}
              disabled={projectIndex.status.phase === "loading"}
              title={projectIndex.status.issues.length
                ? projectIndex.status.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n")
                : tr("TS/JS 项目索引，编辑缓冲区优先；点击重新索引项目与依赖类型")}
            >{projectIndex.status.phase === "loading" ? tr("正在索引…")
              : projectIndex.status.phase === "error" ? tr("索引失败 · 重试")
              : projectIndex.status.phase === "partial" ? tr("索引有缺项 · {v0}", { v0: projectIndex.status.issues.length })
              : tr("项目索引 · {v0} 个源码", { v0: projectIndex.status.sourceCount })}</button>}
          </>
        );
        if (isCodeWorkbench && globalStatusBarMounted) return null;
        return (
          <div ref={statusWrapRef} className="mc-editor-status-wrap">
            {compactStatus && statusOverflowOpen && (
              <div
                id={statusOverflowId}
                role="dialog"
                aria-label={tr("编辑器状态选项")}
                className="mc-editor-status-overflow-popover"
              >
                {secondaryStatus}
              </div>
            )}
            <div ref={statusBarRef} title={activeTabPath ?? ""} className="mc-editor-status">
              <div className="mc-editor-status-left">
                {workingDirectory && currentGitBranch && (
                  <button
                    type="button"
                    className="mc-editor-status-branch"
                    aria-label={tr("当前 Git 分支：{v0} · 点击打开 Git 面板", { v0: currentGitBranch })}
                    title={tr("当前 Git 分支：{v0} · 点击打开 Git 面板", { v0: currentGitBranch })}
                    onClick={() => {
                      setStatusOverflowOpen(false);
                      openWorkspaceGitView();
                    }}
                  >
                    <GitBranch size={12} aria-hidden="true" />
                    <span>{currentGitBranch}</span>
                  </button>
                )}
                {workingDirectory && (() => {
                  const problemTitle = activeTabPath && (problemsSummary.activeErrors > 0 || problemsSummary.activeWarnings > 0)
                    ? tr("工作区：{v0} 错误 · {v1} 警告（当前文件：{v2} 错误 · {v3} 警告）· 点击打开问题面板", {
                      v0: problemsSummary.errors,
                      v1: problemsSummary.warnings,
                      v2: problemsSummary.activeErrors,
                      v3: problemsSummary.activeWarnings,
                    })
                    : tr("工作区：{v0} 错误 · {v1} 警告 · 点击打开问题面板", {
                      v0: problemsSummary.errors,
                      v1: problemsSummary.warnings,
                    });
                  return (
                    <button
                      type="button"
                      className="mc-editor-status-problems"
                      data-has-errors={problemsSummary.errors > 0 || undefined}
                      data-has-warnings={problemsSummary.warnings > 0 || undefined}
                      aria-label={problemTitle}
                      title={problemTitle}
                      onClick={() => {
                        setStatusOverflowOpen(false);
                        useAppStore.getState().openBottomTab("problems");
                      }}
                    >
                      <span className="mc-editor-status-problems-item" data-severity="error">
                        <CircleX size={12} aria-hidden="true" />
                        <span>{problemsSummary.errors}</span>
                      </span>
                      <span className="mc-editor-status-problems-item" data-severity="warning">
                        <CircleAlert size={12} aria-hidden="true" />
                        <span>{problemsSummary.warnings}</span>
                      </span>
                    </button>
                  );
                })()}
                <span className="mc-editor-status-file" data-dirty={dirty || undefined}>
                  {activeTabPath ? basename(activeTabPath) : tr("未打开文件")}{dirty ? tr(" · 已修改") : ""}
                </span>
              </div>
              <div className="mc-editor-status-right">
                {!compactStatus && secondaryStatus}
                {saveStatus === "saved" && <span className="mc-editor-status-save" style={{ color: "var(--state-success)" }}>{tr("已保存")}</span>}
                {saveStatus === "error" && <span className="mc-editor-status-save" style={{ color: "var(--state-danger)" }}>{tr("保存失败")}</span>}
                {compactStatus && (
                  <button
                    ref={statusOverflowBtnRef}
                    type="button"
                    className="mc-editor-status-more"
                    aria-label={tr("更多编辑器状态选项")}
                    title={tr("更多编辑器状态选项")}
                    aria-haspopup="dialog"
                    aria-expanded={statusOverflowOpen}
                    aria-controls={statusOverflowOpen ? statusOverflowId : undefined}
                    onClick={() => setStatusOverflowOpen((open) => !open)}
                  >
                    <MoreHorizontal size={14} aria-hidden="true" />
                  </button>
                )}
                {showEditorToolbar && (canGoToLine ? <button type="button" className="mc-editor-status-cursor"
                  title={`${selectionStatus} · ${tr("跳转到行/列")}${gotoLineShortcut ? ` · ${gotoLineShortcut}` : ""}`}
                  aria-label={`${selectionStatus} · ${tr("跳转到行/列")}`} onClick={() => runEditorAction("gotoLine")}>{selectionStatus}</button>
                  : <span className="mc-editor-status-cursor" title={selectionStatus}>{selectionStatus}</span>)}
              </div>
            </div>
          </div>
        );
      })()}
        </div>
      </div>

      {overflowMenuAnchor && (
        <ContextMenu
          className="mc-editor-menu-surface"
          position={{ x: 0, y: 0 }}
          anchor={overflowMenuAnchor}
          returnFocusTo={overflowMenuAnchor}
          side="bottom"
          align="end"
          onClose={() => setOverflowMenuAnchor(null)}
          items={[
            ...tabs.map((tab) => {
              const tabDirty = !tab.readOnly && editorTabHasChanges(tab);
              const isActive = editorPathsEqual(tab.path, activeTabPath, workingDirectory);
              const dirHint = tab.scmMultiDiffInput ? undefined : tabDirHints.get(tab.id);
              return {
                label: `${tabDirty ? "• " : ""}${basename(tab.path)}${dirHint ? ` — ${dirHint}` : ""}`,
                icon: (
                  <span style={{ color: fileGlyphColor(tab.path), display: "inline-flex" }}>
                    {fileIcon(tab.path, { size: 14 })}
                  </span>
                ),
                checked: isActive,
                checkType: "radio" as const,
                onClick: () => handleSetActive(tab.path),
              };
            }),
            { separator: true, label: "" },
            {
              label: tr("关闭已保存标签"),
              onClick: () => { void handleCloseTabs(useAppStore.getState().editorTabs.filter((tab) => !tab.pinned && !editorTabHasChanges(tab))); },
            },
            {
              label: tr("关闭所有标签页"),
              onClick: () => { void handleCloseTabs(useAppStore.getState().editorTabs.filter((tab) => !tab.pinned)); },
            },
          ]}
        />
      )}

      {ctxMenu && workspaceRootsEqual(ctxMenu.workspaceRoot, workingDirectory) && (() => {
        const contextTabs = isCodeWorkbench && ctxMenu.groupId ? (codeGroups.groups.find(group => group.id === ctxMenu.groupId)?.inputs ?? [])
          .flatMap(input => tabs.filter(tab => tab.id === input.tabId)) : tabs;
        const ctxIndex = contextTabs.findIndex((tab) => editorPathsEqual(tab.path, ctxMenu.path, workingDirectory));
        const ctxTab = ctxIndex >= 0 ? contextTabs[ctxIndex] : undefined;
        const closeContextTabs = async (targets: EditorTab[]) => {
          if (!isCodeWorkbench || !ctxMenu.groupId) { await handleCloseTabs(targets); return; }
          await closeCodeGroupEditors(ctxMenu.groupId, { excludeSticky: true }, undefined, targets.map(tab => tab.id));
        };
        const contextGroup = isCodeWorkbench && ctxMenu.groupId ? codeGroups.groups.find(group => group.id === ctxMenu.groupId) : undefined;
        const contextInput = ctxTab && contextGroup?.inputs.find(input => input.tabId === ctxTab.id);
        const isContextSticky = (tab: EditorTab) => contextGroup ? Boolean(contextGroup.inputs.find(input => input.tabId === tab.id)?.sticky) : Boolean(tab.pinned);
        const canKeepTab = contextInput ? !contextInput.pinned : Boolean(ctxTab?.preview);
        const canCloseOtherTabs = contextTabs.some((tab) => !isContextSticky(tab) && !editorPathsEqual(tab.path, ctxMenu.path, workingDirectory));
        const canCloseTabsToRight = ctxIndex >= 0 && contextTabs.slice(ctxIndex + 1).some((tab) => !isContextSticky(tab));
        const canCompareCtxSaved = Boolean(ctxTab && !ctxTab.readOnly && (editorTabHasChanges(ctxTab) || ctxTab.externalChanged));
        const closeTabShortcut = formatShortcutForDisplay((shortcutBindings.closeTab ?? ["Mod+W"]).filter(Boolean));
        const copyPathShortcut = formatShortcutForDisplay("Alt+Mod+C");
        const copyRelPathShortcut = formatShortcutForDisplay("Shift+Alt+Mod+C");
        const splitShortcut = formatShortcutForDisplay("Mod+Backslash");
        const reopenShortcut = formatShortcutForDisplay("Mod+Shift+T");
        return (
        <ContextMenu
          className="mc-editor-menu-surface"
          position={{ x: ctxMenu.x, y: ctxMenu.y }}
          onClose={() => setCtxMenu(null)}
          items={[
            {
              label: tr("关闭标签页"),
              shortcut: closeTabShortcut || undefined,
              onClick: () => isCodeWorkbench && ctxMenu.groupId && ctxTab ? closeCodeGroupInput(ctxMenu.groupId, ctxTab, true) : handleCloseTab(ctxMenu.path, { allowPinned: true }),
            },
            {
              label: tr("关闭其他标签页"),
              disabled: !canCloseOtherTabs,
              onClick: () => {
                const state = useAppStore.getState();
                state.keepEditorTab(ctxMenu.path);
                const targets = contextTabs.filter((tab) => !isContextSticky(tab) && !editorPathsEqual(tab.path, ctxMenu.path, workingDirectory));
                void closeContextTabs(targets);
              },
            },
            {
              label: tr("关闭右侧标签页"),
              disabled: !canCloseTabsToRight,
              onClick: () => {
                const state = useAppStore.getState();
                if (state.activeTabPath) state.keepEditorTab(state.activeTabPath);
                if (ctxIndex >= 0) void closeContextTabs(contextTabs.slice(ctxIndex + 1).filter((tab) => !isContextSticky(tab)));
              },
            },
            { label: tr("关闭已保存标签"), onClick: () => { void closeContextTabs(contextTabs.filter((tab) => !isContextSticky(tab) && (!editorTabHasChanges(tab) || isCodeWorkbench && nativeTextFileWorkingCopies.get(workingDirectory, tab.path)?.isSaving()))); } },
            { label: tr("关闭所有标签页"), onClick: () => { void closeContextTabs(contextTabs.filter((tab) => !isContextSticky(tab))); } },
            { separator: true, label: "" },
            {
              label: tr("复制文件路径"),
              shortcut: copyPathShortcut || undefined,
              onClick: () => {
                const absolutePath = resolveDesktopFsPath(ctxMenu.path, workingDirectory);
                void navigator.clipboard.writeText(absolutePath).then(
                  () => pushToast(tr("文件路径已复制。"), "success", 1600),
                  (error) => pushToast(tr("复制文件路径失败：{v0}", { v0: errorMessage(tr, error) }), "error", 3000),
                );
              },
            },
            {
              label: tr("复制相对路径"),
              shortcut: copyRelPathShortcut || undefined,
              onClick: () => {
                const relativePath = normalizeEditorPath(ctxMenu.path, workingDirectory);
                void navigator.clipboard.writeText(relativePath).then(
                  () => pushToast(tr("相对路径已复制。"), "success", 1600),
                  (error) => pushToast(tr("复制相对路径失败：{v0}", { v0: errorMessage(tr, error) }), "error", 3000),
                );
              },
            },
            {
              label: isEn ? "Reveal in Explorer" : "在资源管理器中定位",
              onClick: () => revealTabInExplorer(ctxMenu.path),
            },
            // Revealing a path needs an OS shell; in browser mode the entry did
            // nothing at all, so it is not offered there.
            ...(isDesktop() ? [{
              label: tr("在文件管理器中显示"),
              onClick: () => { void revealPath(resolveDesktopFsPath(ctxMenu.path, workingDirectory)); },
            }] : []),
            { separator: true, label: "" },
            {
              label: ctxTab && isContextSticky(ctxTab) ? tr("取消固定标签") : tr("固定标签"),
              onClick: () => {
                if (contextGroup && ctxTab) keepCodeGroupInput(contextGroup.id, ctxTab.id, !isContextSticky(ctxTab));
                else useAppStore.getState().pinEditorTab(ctxMenu.path, !ctxTab?.pinned);
              },
            },
            { label: tr("保留标签"), disabled: !canKeepTab, onClick: () => { if (contextGroup && ctxTab) keepCodeGroupInput(contextGroup.id, ctxTab.id); else useAppStore.getState().keepEditorTab(ctxMenu.path); } },
            {
              label: tr("在右侧拆分打开"),
              shortcut: splitShortcut || undefined,
              onClick: () => {
                if (isCodeWorkbench && ctxTab) {
                  handleSetActive(ctxTab.path, undefined, ctxMenu.groupId ?? "primary");
                  splitCodeGroup(ctxMenu.groupId ?? "primary");
                } else setSplitState((prev) => openInSecondaryGroup(prev, ctxMenu.path, workingDirectory));
              },
            },
            {
              label: tr("与已保存内容对比"),
              disabled: !canCompareCtxSaved,
              onClick: () => {
                if (!ctxTab) return;
                handleSetActive(ctxTab.path);
                openCompareSavedForTab(ctxTab);
              },
            },
            {
              label: isEn ? "Reopen Closed Editor" : "重新打开已关闭的标签",
              shortcut: reopenShortcut || undefined,
              disabled: closedEditorTabs.length === 0,
              onClick: () => { useAppStore.getState().reopenClosedEditorTab(); },
            },
          ]}
        />
        );
      })()}
    </div>
  );
};

const FileLoading = () => {
  const { t: tr } = useI18n();
  return (
    <div className="h-full grid place-items-center" style={{ color: "var(--text-muted)" }}>
      {tr("正在加载文件...")}</div>
  );
};

const EditorLoading = () => {
  const { t: tr } = useI18n();
  return (
  <div className="h-full grid place-items-center" style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>
    {tr("正在加载编辑器...")}</div>
);
};

const LargeFileNotice = ({ tab }: { tab: { path: string; loadWarning?: string | null; sizeBytes?: number } }) => {
  const { t: tr } = useI18n();
  return (
  <div className="h-full flex flex-col items-center justify-center gap-[9px] p-6 text-center" style={{ color: "var(--text-muted)", background: "var(--surface-base)" }}>
    <FileWarning size={28} style={{ color: "var(--state-warning)" }} />
    <div className="font-bold" style={{ color: "var(--text-primary)" }}>{tr("文件未加载到编辑器")}</div>
    <div className="max-w-[520px] leading-[1.5]" style={{ color: "var(--text-secondary)", fontSize: "var(--text-sm)" }}>
      {tab.loadWarning || tr("该文件过大，无法在编辑器中安全呈现。")}
    </div>
    <div className="max-w-[520px] overflow-hidden text-ellipsis whitespace-nowrap" style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)" }}>
      {basename(tab.path)}{tab.sizeBytes != null ? ` - ${formatBytes(tab.sizeBytes)}` : ""}
    </div>
  </div>
);
};

const FileLoadErrorNotice = ({ path, error, onRetry, onClose }: { path: string; error: string; onRetry: () => void; onClose: () => void }) => {
  const { t: tr } = useI18n();
  const missing = /ENOENT|no such file or directory|not found/i.test(error);
  return (
    <div className="h-full flex flex-col items-center justify-center gap-[9px] p-6 text-center" style={{ color: "var(--text-muted)", background: "var(--surface-base)" }}>
      <FileWarning size={28} style={{ color: "var(--state-warning)" }} />
      <div className="font-bold" style={{ color: "var(--text-primary)" }}>{missing ? tr("文件不存在或已移动") : tr("无法加载文件")}</div>
      <div className="max-w-[560px] leading-[1.5]" style={{ color: "var(--text-secondary)", fontSize: "var(--text-sm)" }}>
        {missing ? tr("当前路径没有这个文件。请检查文件位置，或关闭这个标签。") : tr("读取失败。请重试，或查看技术详情。")}
      </div>
      <div className="max-w-[560px] overflow-hidden text-ellipsis whitespace-nowrap" style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)" }}>
        {path}
      </div>
      <div className="flex gap-2">
        <button type="button" onClick={onRetry} className="inline-flex items-center h-[30px] px-2.5 border rounded-[4px] cursor-pointer font-semibold" style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)", fontSize: "var(--text-xs)" }}>{tr("重试")}</button>
        <button type="button" onClick={onClose} className="inline-flex items-center h-[30px] px-2.5 border rounded-[4px] cursor-pointer" style={{ borderColor: "var(--border-subtle)", background: "transparent", color: "var(--text-secondary)", fontSize: "var(--text-xs)" }}>{tr("关闭标签")}</button>
      </div>
      <details className="max-w-[560px] text-left" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>
        <summary className="cursor-pointer">{tr("技术详情")}</summary>
        <div className="mt-2 break-all" style={{ fontFamily: "var(--font-mono)" }}>{error}</div>
      </details>
    </div>
  );
};

const ImageViewer = ({ path, workingDirectory }: { path: string; workingDirectory: string }) => {
  const { t: tr } = useI18n();
  const [retryNonce, setRetryNonce] = useState(0);
  const imgSrc = useRawFileUrl(path, workingDirectory, retryNonce);
  const [failed, setFailed] = useState(false);

  useEffect(() => setFailed(false), [imgSrc]);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden" style={{ background: "var(--surface-base)" }}>
      {failed ? (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 p-6" style={{ color: "var(--text-muted)" }}>
          <Image size={32} />
          <span style={{ fontSize: "var(--text-sm)" }}>{tr("无法显示图片")}</span>
          <span style={{ fontSize: "var(--text-sm)", fontFamily: "var(--font-ui)" }}>{basename(path)}</span>
          <button type="button" className="btn-secondary" onClick={() => setRetryNonce((value) => value + 1)}>{tr("重试图片预览")}</button>
        </div>
      ) : (
        <ImagePreviewWorkspace
          presentation="panel"
          item={{
            id: path,
            src: imgSrc,
            alt: basename(path),
            title: basename(path),
            filePath: path,
            workspaceRoot: workingDirectory,
            source: "workspace",
          }}
          onError={() => setFailed(true)}
          onOpenOverlay={() =>
            openImagePreviewOverlay({
              ownerId: `editor:${path}`,
              initialIndex: 0,
              items: [
                {
                  id: path,
                  src: imgSrc,
                  alt: basename(path),
                  title: basename(path),
                  filePath: path,
                  workspaceRoot: workingDirectory,
                  source: "workspace",
                },
              ],
            })
          }
        />
      )}
    </div>
  );
};

const PdfViewer = ({
  path,
  workingDirectory,
  onSourceClick,
  sourceClickRequiresModifier = false,
}: {
  path: string;
  workingDirectory: string;
  onSourceClick?: (pageNumber: number, xPt: number, yPt: number) => void;
  sourceClickRequiresModifier?: boolean;
}) => {
  const [retryNonce, setRetryNonce] = useState(0);
  const src = useRawFileUrl(path, workingDirectory, retryNonce);
  return (
    <Suspense fallback={<EditorLoading />}>
      <LazyPdfPreview
        url={src}
        name={basename(path)}
        filePath={path}
        onRetry={() => setRetryNonce((value) => value + 1)}
        onSourceClick={onSourceClick}
        sourceClickRequiresModifier={sourceClickRequiresModifier}
      />
    </Suspense>
  );
};

const DelimitedTablePreview = ({
  content,
  kind,
  locale,
}: {
  content: string;
  kind: "csv" | "tsv";
  locale: string;
}) => {
  const isEn = locale === "en-US";
  const delimiter = kind === "tsv" ? "\t" : ",";
  const table = useMemo(() => parseDelimitedTable(content, delimiter), [content, delimiter]);
  const header = table.headers;
  const bodyRows = table.rows;
  const columnCount = Math.max(header.length, ...bodyRows.map((row) => row.length), 0);

  if ((header.length === 0 && bodyRows.length === 0) || columnCount === 0) {
    return (
      <div
        data-testid="csv-table-preview"
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          placeItems: "center",
          background: "var(--mc-code-editor-bg, var(--surface-base))",
          color: "var(--text-muted)",
          fontSize: "var(--text-xs, 12px)",
        }}
      >
        {isEn ? "Empty table" : "表格内容为空"}
      </div>
    );
  }

  return (
    <div
      data-testid="csv-table-preview"
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        background: "var(--mc-code-editor-bg, var(--surface-base))",
        color: "var(--text-primary)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          padding: "4px 12px",
          borderBottom: "1px solid var(--mc-code-border, var(--border-subtle))",
          background: "var(--mc-code-sidebar-bg, var(--surface-soft))",
          color: "var(--text-muted)",
          fontSize: 11,
          display: "flex",
          alignItems: "center",
          gap: 10,
        }}
      >
        <strong style={{ color: "var(--text-secondary)", fontWeight: 600 }}>{kind.toUpperCase()}</strong>
        <span>
          {isEn
            ? `${bodyRows.length} rows · ${columnCount} columns`
            : `${bodyRows.length} 行 · ${columnCount} 列`}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            fontSize: 12,
            fontFamily: "var(--font-ui)",
            color: "var(--text-primary)",
          }}
        >
          <thead>
            <tr>
              <th
                style={{
                  position: "sticky",
                  top: 0,
                  zIndex: 1,
                  width: 40,
                  padding: "6px 8px",
                  textAlign: "right",
                  borderBottom: "1px solid var(--mc-code-border-strong, var(--border-subtle))",
                  borderRight: "1px solid var(--mc-code-border, var(--border-subtle))",
                  background: "var(--mc-code-sidebar-bg, var(--surface-soft))",
                  color: "var(--text-muted)",
                  fontWeight: 500,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                #
              </th>
              {Array.from({ length: columnCount }, (_, colIndex) => {
                const rawHeader = header[colIndex] ?? "";
                const displayHeader = rawHeader.length > 0 ? rawHeader : `Column ${colIndex + 1}`;
                return (
                  <th
                    key={`head-${colIndex}`}
                    style={{
                      position: "sticky",
                      top: 0,
                      zIndex: 1,
                      padding: "6px 10px",
                      textAlign: "left",
                      whiteSpace: "nowrap",
                      borderBottom: "1px solid var(--mc-code-border-strong, var(--border-subtle))",
                      borderRight: "1px solid var(--mc-code-border, var(--border-subtle))",
                      background: "var(--mc-code-sidebar-bg, var(--surface-soft))",
                      color: "var(--text-primary)",
                      fontWeight: 600,
                    }}
                  >
                    {displayHeader}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {bodyRows.map((row, rowIndex) => (
              <tr
                key={`row-${rowIndex}`}
                style={{
                  background: rowIndex % 2 === 1 ? "color-mix(in oklab, var(--text-primary) 2.5%, transparent)" : "transparent",
                }}
              >
                <td
                  style={{
                    padding: "5px 8px",
                    textAlign: "right",
                    borderBottom: "1px solid var(--mc-code-border, var(--border-subtle))",
                    borderRight: "1px solid var(--mc-code-border, var(--border-subtle))",
                    color: "var(--text-muted)",
                    fontFamily: "var(--font-mono)",
                    fontSize: 11,
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {rowIndex + 1}
                </td>
                {Array.from({ length: columnCount }, (_, colIndex) => (
                  <td
                    key={`cell-${rowIndex}-${colIndex}`}
                    style={{
                      padding: "5px 10px",
                      borderBottom: "1px solid var(--mc-code-border, var(--border-subtle))",
                      borderRight: "1px solid var(--mc-code-border, var(--border-subtle))",
                      color: "var(--text-primary)",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                    }}
                  >
                    {row[colIndex] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
