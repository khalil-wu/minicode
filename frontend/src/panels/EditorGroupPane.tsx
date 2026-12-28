import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type MouseEvent, type DragEvent } from "react";
import type { EditorProps } from "@monaco-editor/react";
import type * as Monaco from "monaco-editor";
import type { EditorTab } from "../stores/types";
import type { EditorGroup } from "./editor-group-model";
import { editorModelUri } from "./monaco-language-services";
import { guessEditorLanguage } from "./editor-languages";
import { editorEncodingLabel, editorTabHasChanges } from "../lib/editor-encoding";
import { fileGlyphColor, fileIcon } from "../lib/file-icons";
import { basename } from "../lib/workspace-display";
import { codeFontFamily } from "../lib/theme-fonts";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { publishWorkbenchEditorStatus } from "../shell/workbench-status-store";
import { miniCodeCodeEditingOptions } from "./monaco-editor-features";
import { EditorBreadcrumbs } from "./EditorBreadcrumbs";
const NativeGitMultiDiffTitle = lazy(() => import("./NativeGitMultiDiffTitle").then(module => ({ default: module.NativeGitMultiDiffTitle })));
import { EditorActions, type EditorAction } from "./EditorActions";
import type { WorkbenchPreferences } from "../lib/workbench-preferences";
import type { NativeCodeEditorGroupsService } from "./native-code-editor-groups-service";
import { X, Circle, Pin } from "../lib/icons";
import { pushToast } from "../overlays/ToastContainer";

export function EditorGroupPane({ group, tabs, workspace, active, theme, fontSize, wordWrap, preferences, editorGroups, Editor, beforeMount, saveStatus, errorCount, warningCount, onChangeEncoding, renderSpecial, onSaveAll, onContextMenu, onActivate, onSelect, onKeep, onUnstick, onClose, onCloseGroup, onSplit, onChange, onSave, onBlurSave, onEditor, draggedTabId, dropIndex, onDragStart, onDragEnd, onDragOver, onDragLeave, onDrop, onRestoreTransferredState }: {
  group: EditorGroup; tabs: readonly EditorTab[]; workspace: string; active: boolean; theme: string; fontSize: number; wordWrap: boolean; preferences: WorkbenchPreferences;
  editorGroups: NativeCodeEditorGroupsService;
  Editor: ComponentType<EditorProps & { fileLoading: boolean }>;
  beforeMount: NonNullable<EditorProps["beforeMount"]>;
  saveStatus: "idle" | "saved" | "error"; errorCount: number; warningCount: number; onChangeEncoding: () => void;
  renderSpecial: (tab: EditorTab) => ReactNode | undefined; onSaveAll: () => void;
  onContextMenu: (event: MouseEvent, tab: EditorTab) => void;
  onActivate: () => void; onSelect: (tab: EditorTab) => void; onKeep: (tabId: string) => void; onUnstick: (tabId: string) => void; onClose: (tab: EditorTab) => void; onCloseGroup: () => void;
  onSplit: (direction: "right" | "down") => void; onChange: (path: string, value: string) => void; onSave: (tab: EditorTab) => void;
  onBlurSave: (path: string) => void;
  onEditor: (editor: Monaco.editor.IStandaloneCodeEditor | null) => void;
  draggedTabId: string | null; dropIndex: number | null;
  onDragStart: (event: DragEvent<HTMLDivElement>, tab: EditorTab) => void; onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void; onDragLeave: (event: DragEvent<HTMLDivElement>) => void; onDrop: (event: DragEvent<HTMLDivElement>) => void;
  onRestoreTransferredState: (editor: Monaco.editor.IStandaloneCodeEditor) => void;
}) {
  const { t: tr, locale } = useI18n(); const isEn = locale === "en-US";
  const customCodeFont = useAppStore(state => state.appearanceThemes[state.resolvedTheme]?.fonts?.code);
  const input = group.inputs.map(item => ({ item, tab: tabs.find(tab => tab.id === item.tabId) })).filter((entry): entry is { item: typeof entry.item; tab: EditorTab } => Boolean(entry.tab));
  const current = tabs.find(tab => tab.id === group.active) ?? input[0]?.tab;
  const special = current ? renderSpecial(current) : undefined;
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const statusPickerRequest = useRef<AbortController | null>(null);
  useEffect(() => () => statusPickerRequest.current?.abort(), [active, current?.id, workspace]);
  const states = useRef(new Map<string, Monaco.editor.ICodeEditorViewState | null>());
  const callbacks = useRef({ onActivate, onEditor, onBlurSave, onRestoreTransferredState, current, active }); callbacks.current = { onActivate, onEditor, onBlurSave, onRestoreTransferredState, current, active };
  const tabList = useRef<HTMLDivElement>(null);
  const selectTab = (tab: EditorTab) => {
    if (current) states.current.set(current.id, editorRef.current?.saveViewState() ?? null);
    onSelect(tab);
  };
  useLayoutEffect(() => { if (editorRef.current) onRestoreTransferredState(editorRef.current); });
  const [cursor, setCursor] = useState({ lineNumber: 1, column: 1 });
  const runAction = (action: EditorAction) => {
    const ids: Record<EditorAction, string> = { find: "actions.find", replace: "editor.action.startFindReplaceAction", gotoLine: "editor.action.gotoLine", foldAll: "editor.foldAll", unfoldAll: "editor.unfoldAll", format: "editor.action.formatDocument", definition: "editor.action.revealDefinition", references: "editor.action.referenceSearch.trigger", rename: "editor.action.rename" };
    editorRef.current?.focus(); void editorRef.current?.getAction(ids[action])?.run();
  };
  useLayoutEffect(() => {
    if (!active || !current) return;
    publishWorkbenchEditorStatus({ fileName: basename(current.path), filePath: current.path,
      dirty: editorTabHasChanges(current), readOnly: Boolean(current.readOnly), draftRestored: current.draftRestored,
      sizeBytes: current.sizeBytes, cursorText: isEn ? `Ln ${cursor.lineNumber}, Col ${cursor.column}` : `第 ${cursor.lineNumber} 行，第 ${cursor.column} 列`,
      canGoToLine: special === undefined, onGoToLine: special === undefined ? () => runAction("gotoLine") : undefined,
      indentLabel: preferences.insertSpaces ? tr("Spaces: {v0}", { v0: preferences.tabSize }) : tr("Tabs: {v0}", { v0: preferences.tabSize }),
      encoding: special === undefined ? editorEncodingLabel(current.encoding) : "", onChangeEncoding: special === undefined ? onChangeEncoding : undefined, eol: special === undefined ? current.content.includes("\r\n") ? "CRLF" : "LF" : "",
      onToggleEol: current.readOnly || special !== undefined ? undefined : () => {
        statusPickerRequest.current?.abort();
        const controller = statusPickerRequest.current = new AbortController();
        void import("./native-code-editor-status").then(({ nativeCodeChangeEol }) =>
          nativeCodeChangeEol(editorRef.current ?? undefined, isEn, controller.signal,
            () => useAppStore.getState().editorTabs.some(tab => tab.id === current.id && !tab.readOnly)))
          .catch(reason => { if (!controller.signal.aborted) pushToast(reason instanceof Error ? reason.message : String(reason), "error"); })
          .finally(() => { if (statusPickerRequest.current === controller) statusPickerRequest.current = null; });
      },
      languageLabel: current.language ?? guessEditorLanguage(current.path), saveStatus, errorCount, warningCount,
      predictionLabel: "", predictionPending: false, predictionError: false,
    });
  }, [active, current, cursor, preferences, isEn, tr, saveStatus, errorCount, warningCount, onChangeEncoding]);
  useEffect(() => { if (active) editorRef.current?.focus(); }, [active]);
  useEffect(() => () => { callbacks.current.onEditor(null); }, []);
  return <section className={`mc-editor-split-secondary mc-editor-group-pane${group.locked ? " locked" : ""}`} data-active-group={active || undefined} aria-label={`${isEn ? "Editor Group" : "编辑器组"} ${group.id}`}
    onMouseDown={onActivate} onFocusCapture={onActivate} onKeyDownCapture={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && current) {
        if (event.key.toLowerCase() === "s") { event.preventDefault(); event.stopPropagation(); onSave(current); }
        else if (event.key.toLowerCase() === "w") { event.preventDefault(); event.stopPropagation(); onClose(current); }
      }
    }}>
    <div className="mc-editor-tabbar mc-editor-group-title">
      <div ref={tabList} className="mc-editor-tabs" role="tablist" aria-label={isEn ? "Group Files" : "组内文件"} style={{ flex: 1, minWidth: 0 }}
        onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
        {input.map(({ item, tab }, tabIndex) => {
          const tabLabel = tab.scmMultiDiffInput?.title ?? tab.gitGraphComparison?.title ?? tab.gitResourceInput?.title ?? basename(tab.path);
          const tabResourcePath = tab.gitResourceInput ? tab.gitResourceInput.side === "old" ? tab.gitResourceInput.file.old_path || tab.gitResourceInput.file.path : tab.gitResourceInput.file.path : tab.path;
          return <div className="editor-tab" key={tab.id} data-active={tab.id === current?.id || undefined} data-preview={!item.pinned || undefined} data-pinned={item.sticky || undefined}
          data-dragging={draggedTabId === tab.id || undefined} data-drop-before={dropIndex === tabIndex || undefined}
          data-drop-after={tabIndex === input.length - 1 && dropIndex === input.length || undefined}
          draggable onDragStart={event => onDragStart(event, tab)} onDragEnd={onDragEnd}
          onDoubleClick={() => onKeep(tab.id)} onContextMenu={event => onContextMenu(event, tab)} onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(tab); } }} title={tab.scmMultiDiffInput?.title ?? tab.gitGraphComparison?.title ?? tabResourcePath}>
          {tab.id === current?.id && <span className="mc-editor-connected-tab-fill" aria-hidden="true" />}
          <button role="tab" aria-selected={tab.id === current?.id} tabIndex={tab.id === current?.id ? 0 : -1} onClick={() => selectTab(tab)}
            onKeyUp={event => {
              if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault(); event.stopPropagation(); selectTab(tab); editorRef.current?.focus(); return;
              }
              const nextIndex = event.key === "ArrowRight" || event.key === "ArrowDown" ? tabIndex + 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp" ? tabIndex - 1
                : event.key === "Home" ? 0 : event.key === "End" ? input.length - 1 : -1;
              if (nextIndex < 0 || nextIndex >= input.length) return;
              event.preventDefault(); event.stopPropagation();
              selectTab(input[nextIndex].tab);
              tabList.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus();
            }} style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "inherit", background: "transparent", border: 0, minWidth: 0 }}>
            <span aria-hidden="true" style={{ color: fileGlyphColor(tabResourcePath) }}>{tab.scmMultiDiffInput ? <span className="codicon codicon-diff-multiple" /> : fileIcon(tabResourcePath, { size: 16, code: true })}</span>{tabLabel}
          </button>
          <button className="editor-tab-close" data-dirty={editorTabHasChanges(tab) || undefined} aria-label={item.sticky ? `${tr("取消固定标签")} ${tabLabel}` : tr("关闭 {v0}", { v0: tabLabel })} onClick={() => item.sticky ? onUnstick(tab.id) : onClose(tab)}>
            {editorTabHasChanges(tab) && <Circle className="editor-tab-dirty" size={9} fill="currentColor" aria-hidden="true" />}{item.sticky ? <Pin className="editor-tab-dismiss" size={14} aria-hidden="true" /> : <X className="editor-tab-dismiss" size={14} aria-hidden="true" />}
          </button>
        </div>; })}
      </div>
      <div className="mc-editor-title-actions">{current?.gitGraphComparison || current?.scmMultiDiffInput ? <Suspense fallback={null}><NativeGitMultiDiffTitle comparison={current.scmMultiDiffInput ?? current.gitGraphComparison!} onSplit={onSplit} editorGroups={editorGroups} /></Suspense> : <EditorActions compact hideFindButton onAction={runAction}
        supportedActions={special === undefined ? ["find", "replace", "gotoLine", "foldAll", "unfoldAll", "format", "definition", "references", "rename"] : []}
        wordWrap={wordWrap} onToggleWordWrap={() => useAppStore.getState().setWorkbenchPreferences({ wordWrap: !wordWrap })}
        minimap={preferences.minimap} showMinimap={special === undefined} onToggleMinimap={() => useAppStore.getState().setWorkbenchPreferences({ minimap: !preferences.minimap })}
        readOnly={Boolean(current?.readOnly)} dirtyCount={tabs.filter(editorTabHasChanges).length} onSaveAll={onSaveAll}
        onToggleSplitEditor={() => onSplit("right")} overflowItems={[
          { label: isEn ? "Split Editor Down" : "向下拆分编辑器", onClick: () => onSplit("down") },
          { label: isEn ? "Close Editor Group" : "关闭编辑器组", onClick: onCloseGroup },
        ]} />}</div>
    </div>
    {current && !current.scmMultiDiffInput && !current.gitGraphComparison && !current.gitResourceInput && <div className="mc-editor-toolbar"><EditorBreadcrumbs path={current.path} displayPath={current.path} workspaceRoot={workspace} owner={current.workspaceOwner} interactive /></div>}
    <div className="agent-edit-editor-host relative flex-1 min-h-0 flex flex-col">
    {current ? special ?? <Editor key={workspace} height="100%" fileLoading={current.loading} path={editorModelUri(current.path, workspace)} language={current.language ?? guessEditorLanguage(current.path)}
      theme={theme} value={current.content} keepCurrentModel saveViewState={false} onChange={value => onChange(current.path, value ?? "")}
      beforeMount={beforeMount}
      options={{ ...miniCodeCodeEditingOptions, readOnly: Boolean(current.readOnly), minimap: { enabled: preferences.minimap, maxColumn: 80, showSlider: "mouseover", renderCharacters: false }, fontFamily: customCodeFont ? codeFontFamily() : undefined, fontSize, lineHeight: preferences.lineHeightRatio ? Math.round(fontSize * preferences.lineHeightRatio) : 0, wordWrap: wordWrap ? "on" : "off", scrollBeyondLastLine: preferences.scrollBeyondLastLine, tabSize: preferences.tabSize, insertSpaces: preferences.insertSpaces,
        padding: { top: 0, bottom: 0 }, lineNumbersMinChars: 3, lineDecorationsWidth: 10, glyphMargin: true, lineNumbers: preferences.lineNumbers ? "on" : "off",
        rulers: preferences.rulers, columnSelection: preferences.columnSelection, fontLigatures: preferences.fontLigatures, detectIndentation: preferences.detectIndentation,
        linkedEditing: preferences.linkedEditing, inlayHints: { enabled: preferences.inlayHints ? "on" : "off" }, renderWhitespace: preferences.renderWhitespace,
        roundedSelection: false, renderLineHighlight: "all", stickyScroll: { enabled: preferences.stickyScroll, maxLineCount: 5 },
        scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12, useShadows: true, alwaysConsumeMouseWheel: false }, overviewRulerBorder: false, hideCursorInOverviewRuler: true }}
      onMount={editor => {
        editorRef.current = editor; callbacks.current.onEditor(editor);
        const focus = editor.onDidFocusEditorText?.(() => callbacks.current.onActivate());
        const blur = editor.onDidBlurEditorText?.(() => { const tab = callbacks.current.current; if (tab) callbacks.current.onBlurSave(tab.path); });
        const cursorChange = editor.onDidChangeCursorPosition?.(event => setCursor(event.position));
        const change = editor.onDidChangeModel(() => {
          const tab = callbacks.current.current; const state = tab && states.current.get(tab.id);
          if (state) queueMicrotask(() => { if (editorRef.current === editor) editor.restoreViewState(state); });
          callbacks.current.onRestoreTransferredState(editor);
        });
        callbacks.current.onRestoreTransferredState(editor);
        if (callbacks.current.active) editor.focus();
        editor.onDidDispose(() => { focus?.dispose(); blur?.dispose(); cursorChange?.dispose(); change?.dispose(); if (editorRef.current === editor) { editorRef.current = null; callbacks.current.onEditor(null); } });
      }} /> : <div>{tr("未打开文件")}</div>}
    </div>
  </section>;
}
