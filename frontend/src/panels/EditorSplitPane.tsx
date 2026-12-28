import { useEffect, useRef, type ComponentType } from "react";
import type { EditorProps as MonacoEditorProps } from "@monaco-editor/react";
import type * as Monaco from "monaco-editor";
import { ArrowLeft, ChevronRight, FolderTree, RefreshCcw, X } from "../lib/icons";
import { fileGlyphColor, fileIcon } from "../lib/file-icons";
import { SelectMenu } from "../components/SelectMenu";
import { useI18n } from "../i18n";
import { basename } from "../lib/workspace-display";
import { normalizeWorkspacePath, normalizeWorkspaceRoot, workspacePathWithin } from "../lib/workspace-path";
import type { EditorTab } from "../stores/types";
import type { WorkbenchPreferences } from "../lib/workbench-preferences";
import { isPreviewableMediaPath } from "../lib/media-types";
import { editorModelUri } from "./monaco-language-services";
import { guessEditorLanguage } from "./editor-languages";
import { codeFontFamily } from "../lib/theme-fonts";
import { miniCodeCodeEditingOptions } from "./monaco-editor-features";

type PreparedMonacoProps = MonacoEditorProps & { fileLoading: boolean };

interface EditorSplitPaneProps {
  tabs: readonly EditorTab[];
  secondaryTab: EditorTab;
  editable: boolean;
  workingDirectory: string;
  primaryPath: string | null;
  active: boolean;
  monacoTheme: string;
  codeFontSize: number;
  preferences: WorkbenchPreferences;
  wordWrap: boolean;
  minimap: boolean;
  reducedMotion: boolean;
  MonacoEditorComponent: ComponentType<PreparedMonacoProps>;
  onSelectPath: (path: string) => void;
  onFocus: () => void;
  onSwap: () => void;
  onPromoteToPrimary?: () => void;
  onRevealInExplorer?: (path: string) => void;
  onClose: () => void;
  compact?: boolean;
  onChangeContent: (path: string, content: string) => void;
  onSaveTab: (tab: EditorTab) => void;
  onBlurSave?: (path: string) => void;
  onEditorChange?: (editor: Monaco.editor.IStandaloneCodeEditor | null) => void;
}

export function EditorSplitPane({
  tabs,
  secondaryTab,
  editable,
  workingDirectory,
  primaryPath: _primaryPath,
  active,
  monacoTheme,
  codeFontSize,
  preferences,
  wordWrap,
  minimap,
  reducedMotion,
  MonacoEditorComponent,
  onSelectPath,
  onFocus,
  onSwap,
  onPromoteToPrimary,
  onRevealInExplorer,
  onClose,
  compact = false,
  onChangeContent,
  onSaveTab,
  onBlurSave,
  onEditorChange,
}: EditorSplitPaneProps) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  // Share the canonical file:// ITextModel across split views (no synthetic #split URI)
  // so both groups share one undo stack and LSP always tracks a single document_id per file.
  const splitModelUri = editorModelUri(secondaryTab.path, workingDirectory);
  const splitDisplayPath = (() => {
    const normPath = normalizeWorkspacePath(secondaryTab.path);
    const normRoot = normalizeWorkspacePath(workingDirectory).replace(/\/+$/, "");
    if (normRoot && workspacePathWithin(normPath, normRoot)) {
      return normPath.slice(normRoot.length).replace(/^\/+/, "") || basename(secondaryTab.path);
    }
    return normPath.replace(/^\.\/+/, "") || basename(secondaryTab.path);
  })();
  const splitBreadcrumbParts = splitDisplayPath.split("/").filter(Boolean);
  const language = secondaryTab.language ?? guessEditorLanguage(secondaryTab.path);
  const supportedText = !secondaryTab.loading
    && !secondaryTab.error
    && !secondaryTab.largeFile
    && !isPreviewableMediaPath(secondaryTab.path)
    && editable;
  const secondaryPathRef = useRef(secondaryTab.path);
  secondaryPathRef.current = secondaryTab.path;
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onBlurSaveRef = useRef(onBlurSave);
  onBlurSaveRef.current = onBlurSave;
  const onEditorChangeRef = useRef(onEditorChange);
  onEditorChangeRef.current = onEditorChange;
  const disposablesRef = useRef<Monaco.IDisposable[]>([]);

  useEffect(() => () => {
    disposablesRef.current.forEach((d) => d?.dispose?.());
    disposablesRef.current = [];
    onEditorChangeRef.current?.(null);
  }, []);

  return (
    <section
      className="mc-editor-split-secondary"
      aria-label={tr("拆分编辑器")}
      data-active-group={active ? "true" : undefined}
      onMouseDown={onFocus}
      onKeyDownCapture={(event) => {
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          event.stopPropagation();
          onSaveTab(secondaryTab);
        }
      }}
    >
      <div className="mc-editor-split-header">
        <span
          className="mc-editor-split-file-icon"
          style={{ color: fileGlyphColor(secondaryTab.path) }}
          aria-hidden="true"
        >
          {fileIcon(secondaryTab.path, { size: 15 })}
        </span>
        <SelectMenu
          className="mc-editor-split-select"
          popoverClassName="mc-editor-select-popover"
          ariaLabel={tr("选择拆分编辑器文件")}
          value={secondaryTab.path}
          onValueChange={onSelectPath}
        >
          {tabs.map((tab) => {
            const tabDirty = !tab.readOnly && tab.content !== tab.original;
            return (
              <option key={tab.id} value={tab.path}>
                {tabDirty ? `• ${basename(tab.path)}` : basename(tab.path)}
              </option>
            );
          })}
        </SelectMenu>
        <div className="mc-editor-split-controls">
          {onRevealInExplorer && (
            <button
              type="button"
              className="mc-editor-split-action"
              aria-label={isEn ? "Reveal in Explorer" : "在资源管理器中定位"}
              title={isEn ? "Reveal in Explorer" : "在资源管理器中定位"}
              onClick={() => onRevealInExplorer(secondaryTab.path)}
            >
              <FolderTree size={13} aria-hidden="true" />
            </button>
          )}
          {onPromoteToPrimary && (
            <button
              type="button"
              className="mc-editor-split-action"
              aria-label={isEn ? "Open in primary group" : "移至主编辑区"}
              title={isEn ? "Open in primary group" : "移至主编辑区"}
              onClick={onPromoteToPrimary}
            >
              <ArrowLeft size={13} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="mc-editor-split-action"
            aria-label={tr("交换左右分栏")}
            title={tr("交换左右分栏")}
            onClick={onSwap}
          >
            <RefreshCcw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-editor-split-action"
            aria-label={tr("关闭拆分编辑器")}
            title={tr("关闭拆分编辑器")}
            onClick={onClose}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
      <nav className="mc-editor-split-breadcrumbs" aria-label={tr("文件路径")} title={splitDisplayPath}>
        <ol className="mc-editor-split-breadcrumb-list">
          {splitBreadcrumbParts.map((part, idx) => (
            <li key={`${idx}:${part}`} className="mc-editor-split-breadcrumb-seg">
              {idx > 0 && (
                <span className="mc-editor-breadcrumb-separator" aria-hidden="true">
                  <ChevronRight size={13} />
                </span>
              )}
              {idx === splitBreadcrumbParts.length - 1 && (
                <span
                  className="mc-editor-breadcrumb-file-icon"
                  style={{ color: fileGlyphColor(secondaryTab.path) }}
                  aria-hidden="true"
                >
                  {fileIcon(secondaryTab.path, { size: 14 })}
                </span>
              )}
              <span>{part}</span>
            </li>
          ))}
        </ol>
      </nav>
      <div className="mc-editor-split-body">
        {secondaryTab.loading ? (
          <div className="h-full grid place-items-center text-sm" style={{ color: "var(--text-muted)" }}>
            {tr("正在加载文件...")}
          </div>
        ) : secondaryTab.error ? (
          <div className="h-full grid place-items-center p-4 text-center text-sm" style={{ color: "var(--state-danger)" }}>
            {secondaryTab.error}
          </div>
        ) : !supportedText ? (
          <div className="h-full grid place-items-center p-4 text-center text-sm" style={{ color: "var(--text-muted)" }}>
            {tr("该文件类型暂不支持在拆分栏中预览")}
          </div>
        ) : (
          <MonacoEditorComponent
            key={normalizeWorkspaceRoot(workingDirectory)}
            fileLoading={secondaryTab.loading}
            keepCurrentModel={true}
            height="100%"
            language={language}
            theme={monacoTheme}
            path={splitModelUri}
            value={secondaryTab.content}
            onMount={(editor) => {
              onEditorChangeRef.current?.(editor);
              disposablesRef.current.forEach((d) => d?.dispose?.());
              disposablesRef.current = [
                editor.onDidFocusEditorWidget?.(() => onFocusRef.current()),
                editor.onDidBlurEditorWidget?.(() => onBlurSaveRef.current?.(secondaryPathRef.current)),
                editor.onDidDispose?.(() => onEditorChangeRef.current?.(null)),
              ].filter((d): d is Monaco.IDisposable => Boolean(d && typeof d.dispose === "function"));
            }}
            onChange={(value) => onChangeContent(secondaryPathRef.current, value ?? "")}
            options={{
              ...miniCodeCodeEditingOptions,
              automaticLayout: true,
              readOnly: Boolean(secondaryTab.readOnly),
              fontFamily: codeFontFamily(),
              fontSize: codeFontSize,
              lineHeight: Math.round(codeFontSize * (preferences.lineHeightRatio || 1.55)),
              minimap: {
                enabled: minimap && !compact,
                maxColumn: 80,
                showSlider: "mouseover",
                renderCharacters: false,
              },
              scrollBeyondLastLine: preferences.scrollBeyondLastLine,
              rulers: preferences.rulers,
              columnSelection: preferences.columnSelection,
              wordWrap: wordWrap ? "on" : "off",
              fontLigatures: preferences.fontLigatures,
              tabSize: preferences.tabSize,
              insertSpaces: preferences.insertSpaces,
              detectIndentation: preferences.detectIndentation,
              linkedEditing: preferences.linkedEditing,
              lineNumbers: preferences.lineNumbers ? "on" : "off",
              lineNumbersMinChars: 4,
              cursorBlinking: reducedMotion ? "solid" : "smooth",
              renderWhitespace: preferences.renderWhitespace,
              padding: { top: 6, bottom: 16 },
              smoothScrolling: !reducedMotion,
              stickyScroll: { enabled: preferences.stickyScroll, maxLineCount: 5 },
              scrollbar: {
                verticalScrollbarSize: 12,
                horizontalScrollbarSize: 12,
                useShadows: true,
                alwaysConsumeMouseWheel: false,
              },
              overviewRulerBorder: false,
            }}
          />
        )}
      </div>
    </section>
  );
}
