import { useI18n } from "../i18n";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type * as Monaco from "monaco-editor";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronRight, FoldVertical, MoreHorizontal, PreserveCase, Search, UnfoldVertical, X } from "../lib/icons";
import { fileGlyphColor, fileIcon } from "../lib/file-icons";
import "../../node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css";
import { useAppStore } from "../stores";
import { editorWorkspaceKey, normalizeEditorPath } from "../stores/shared-helpers";
import { normalizeWorkspacePath, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { searchWorkspaceText, selectedReplacementFiles, type WorkspaceSearchMatch, type WorkspaceSearchOptions, type WorkspaceSearchResult } from "../protocol/workspace-search";
import { applyWorkspaceBufferEdits } from "./apply-workspace-buffer-edits";
import { configureMiniCodeMonacoWorkers } from "./monaco-language-services";
import { loadMiniCodeEditorFeatures } from "./monaco-editor-features";
import { defineMiniCodeMonacoTheme, miniCodeMonacoThemeName } from "./monaco-theme";
import { guessLanguageFromPath } from "../lib/monaco-colorize";
import { useOwnedDiffModelCleanup } from "../components/useOwnedDiffModelCleanup";
import type { WorkspaceFileSearchTarget } from "../stores/types";
import { FileContentSearch } from "./FileContentSearch";
import { isUntrustedWorkspaceError, WorkspaceTrustCard } from "../shell/WorkspaceTrustCard";
import "./WorkspaceSearchPanel.css";

const NativeDiff = lazy(async () => {
  configureMiniCodeMonacoWorkers();
  const monaco = await import("./monaco-runtime");
  const [reactMonaco] = await Promise.all([
    import("@monaco-editor/react"),
    loadMiniCodeEditorFeatures(),
    import("monaco-editor/languages/definitions/typescript/register.js"), import("monaco-editor/languages/definitions/javascript/register.js"),
    import("monaco-editor/languages/definitions/css/register.js"), import("monaco-editor/languages/definitions/scss/register.js"), import("monaco-editor/languages/definitions/less/register.js"),
    import("monaco-editor/languages/definitions/html/register.js"), import("monaco-editor/languages/definitions/python/register.js"),
    import("monaco-editor/languages/definitions/yaml/register.js"), import("monaco-editor/languages/definitions/markdown/register.js"),
    import("monaco-editor/languages/features/json/register.js"),
  ]);
  reactMonaco.loader.config({ monaco });
  return { default: reactMonaco.DiffEditor };
});
type SearchSession = { options: WorkspaceSearchOptions; replacement: string; preserveCase: boolean; detailsExpanded: boolean; result: WorkspaceSearchResult | null; selected: Set<string> };
const sessions = new Map<string, SearchSession>();
const initialSession = (): SearchSession => ({ options: { query: "", regex: false, caseSensitive: false, wholeWord: false, include: "", exclude: "" }, replacement: "", preserveCase: false, detailsExpanded: false, result: null, selected: new Set() });

function ReplacementDiff({ file, theme, scale }: { file: { path: string; before: string; after: string }; theme: "light" | "dark"; scale: number }) {
  const monacoRef = useRef<typeof Monaco | null>(null);
  const isCodeWorkbench = useAppStore(state => state.appMode === "code");
  const appearanceColors = useAppStore(state => state.appearanceColors);
  const appearanceThemes = useAppStore(state => state.appearanceThemes);
  useLayoutEffect(() => {
    if (monacoRef.current) defineMiniCodeMonacoTheme(monacoRef.current, theme);
  }, [theme, appearanceColors, appearanceThemes, isCodeWorkbench]);
  const onMount = useOwnedDiffModelCleanup();
  return <NativeDiff height="100%" original={file.before} modified={file.after} language={guessLanguageFromPath(file.path)} theme={miniCodeMonacoThemeName(theme)}
    beforeMount={(monaco) => { monacoRef.current = monaco; defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme); }} onMount={onMount}
    options={{ readOnly: true, renderSideBySide: true, automaticLayout: true, minimap: { enabled: false }, scrollBeyondLastLine: false,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--editor-font-family").trim(), fontSize: Math.round(14 * scale), lineHeight: Math.round(22 * scale),
      fontLigatures: false, roundedSelection: false, renderLineHighlight: "all", renderValidationDecorations: "off", originalEditable: false, lineNumbers: "on", wordWrap: "on", padding: { top: 8 } }} />;
}

export function WorkspaceSearchPanel({ onNavigate, target }: { onNavigate?: () => void; target?: WorkspaceFileSearchTarget }) {
  const directory = useAppStore((state) => state.workingDirectory);
  if (target) return <FileContentSearch target={target} onNavigate={onNavigate} />;
  const key = editorWorkspaceKey(directory);
  return <SearchWorkspace key={key} sessionKey={key} workspace={directory} onNavigate={onNavigate} />;
}

function splitSearchPath(path: string): { name: string; dir: string } {
  const normalized = path.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return { name: normalized, dir: "" };
  return { name: normalized.slice(slash + 1), dir: normalized.slice(0, slash) };
}

function renderHighlightedSnippet(
  match: WorkspaceSearchMatch,
  fileContent: string,
  options: WorkspaceSearchOptions,
): ReactNode {
  const snippet = match.snippet;
  if (!snippet) return snippet;
  const rawMatch = match.length > 0 && match.offset >= 0 && match.offset + match.length <= fileContent.length
    ? fileContent.slice(match.offset, match.offset + match.length).split(/\r?\n/, 1)[0] ?? ""
    : "";
  const needle = rawMatch || (!options.regex ? options.query : "");
  if (!needle) return snippet;

  let start = -1;
  const colIndex = match.column - 1;
  if (colIndex >= 0 && colIndex + needle.length <= snippet.length) {
    const candidate = snippet.slice(colIndex, colIndex + needle.length);
    if (options.caseSensitive ? candidate === needle : candidate.toLocaleLowerCase() === needle.toLocaleLowerCase()) {
      start = colIndex;
    }
  }
  if (start < 0) {
    start = options.caseSensitive
      ? snippet.indexOf(needle)
      : snippet.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  }
  if (start < 0) return snippet;

  // Trim leading indentation when the match starts after it so narrow sidebars don't clip the keyword.
  const leadingWhitespace = snippet.match(/^\s+/)?.[0].length ?? 0;
  let visibleSnippet = snippet;
  let matchStart = start;
  if (leadingWhitespace > 0 && matchStart >= leadingWhitespace) {
    visibleSnippet = snippet.slice(leadingWhitespace);
    matchStart -= leadingWhitespace;
  }

  let leadingEllipsis = "";
  if (matchStart > 24) {
    const windowStart = Math.max(0, matchStart - 20);
    visibleSnippet = visibleSnippet.slice(windowStart);
    matchStart -= windowStart;
    leadingEllipsis = "…";
  }

  const matchEnd = matchStart + needle.length;
  const before = `${leadingEllipsis}${visibleSnippet.slice(0, matchStart)}`;
  const matched = visibleSnippet.slice(matchStart, matchEnd);
  const after = visibleSnippet.slice(matchEnd);
  return (
    <>
      {before && <span className="workspace-search-context-before">{before}</span>}
      <mark className="workspace-search-highlight workspace-search-match-highlight">{matched}</mark>
      {after && <span className="workspace-search-context-after">{after}</span>}
    </>
  );
}

function SearchWorkspace({ workspace, sessionKey: key, onNavigate }: { workspace: string; sessionKey: string; onNavigate?: () => void }) {
  const { t: tr } = useI18n();
  const [session, setSession] = useState(() => sessions.get(key) ?? initialSession());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(false);
  const [previewPath, setPreviewPath] = useState("");
  const [applied, setApplied] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());
  const queryInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const debounceTimer = useRef<number | null>(null);
  const autoSearchPending = useRef(false);
  const searchRef = useRef<() => Promise<void>>(async () => {});
  const dialog = useFocusTrap(preview);
  useWorkbenchFocusGuard(preview);
  const theme = useAppStore((state) => state.resolvedTheme);
  const codeTextScale = useAppStore((state) => state.codeTextScale);
  const clearDebounce = () => {
    if (debounceTimer.current !== null) {
      window.clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
  };
  useEffect(() => {
    queryInput.current?.focus();
    return () => {
      clearDebounce();
      request.current?.abort();
    };
  }, []);
  const update = (changes: Partial<SearchSession>) => setSession((current) => { const next = { ...current, ...changes }; sessions.set(key, next); return next; });
  const option = (changes: Partial<WorkspaceSearchOptions>) => {
    clearDebounce();
    request.current?.abort(); request.current = null;
    const nextOptions = { ...session.options, ...changes };
    autoSearchPending.current = Boolean(workspace && nextOptions.query.trim());
    update({ options: nextOptions, result: null, selected: new Set() });
    setBusy(false); setPreview(false); setApplied(false); setError("");
  };
  const files = session.result?.files ?? [];
  const replacements = selectedReplacementFiles(files, session.selected, session.replacement, session.options.regex, session.preserveCase).filter((file) => file.before !== file.after);
  const currentPreview = replacements.find((file) => file.path === previewPath) ?? replacements[0];
  const search = async () => {
    clearDebounce();
    autoSearchPending.current = false;
    if (!workspace || !session.options.query) return;
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    setBusy(true); setError(""); setApplied(false);
    const state = useAppStore.getState();
    const buffers = state.editorTabs.filter((tab) => !tab.loading && !tab.error && !tab.largeFile).filter((tab) => {
      const path = normalizeWorkspacePath(tab.path);
      return workspacePathWithin(path.startsWith("/") || /^[A-Za-z]:\//.test(path) ? path : `${workspace}/${path}`, workspace);
    }).map((tab) => ({ path: normalizeEditorPath(tab.path, workspace), content: tab.content, original: tab.original, content_hash: tab.contentHash ?? "", read_only: Boolean(tab.readOnly) }));
    try {
      const result = await searchWorkspaceText(workspace, session.options, buffers, controller.signal);
      if (controller.signal.aborted || !workspaceRootsEqual(workspace, useAppStore.getState().workingDirectory)) return;
      setCollapsedFiles(new Set());
      update({ result, selected: new Set(result.files.filter((file) => !file.read_only).flatMap((file) => file.matches.map((match) => match.id))) });
    } catch (caught) {
      if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : String(caught));
    } finally { if (request.current === controller) setBusy(false); }
  };
  searchRef.current = search;
  useEffect(() => {
    if (!autoSearchPending.current || !workspace || !session.options.query.trim()) return;
    clearDebounce();
    debounceTimer.current = window.setTimeout(() => {
      debounceTimer.current = null;
      if (autoSearchPending.current) {
        autoSearchPending.current = false;
        void searchRef.current();
      }
    }, 300);
    return clearDebounce;
  }, [
    workspace,
    session.options.query,
    session.options.caseSensitive,
    session.options.wholeWord,
    session.options.regex,
    session.options.include,
    session.options.exclude,
  ]);
  const toggleFileCollapsed = (filePath: string) => {
    setCollapsedFiles((current) => {
      const next = new Set(current);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };
  const allFilesCollapsed = files.length > 0 && files.every((file) => collapsedFiles.has(file.path));
  const toggleCollapseAll = () => {
    if (allFilesCollapsed) setCollapsedFiles(new Set());
    else setCollapsedFiles(new Set(files.map((file) => file.path)));
  };
  const dismissFile = (filePath: string) => {
    if (!session.result) return;
    const removed = session.result.files.find((f) => f.path === filePath);
    if (!removed) return;
    const nextFiles = session.result.files.filter((f) => f.path !== filePath);
    const nextSelected = new Set(session.selected);
    for (const m of removed.matches) nextSelected.delete(m.id);
    const matchCount = nextFiles.reduce((sum, f) => sum + f.matches.length, 0);
    update({ result: { ...session.result, files: nextFiles, match_count: matchCount }, selected: nextSelected });
  };
  const dismissMatch = (filePath: string, matchId: string) => {
    if (!session.result) return;
    const nextFiles = session.result.files
      .map((f) => (f.path === filePath ? { ...f, matches: f.matches.filter((m) => m.id !== matchId) } : f))
      .filter((f) => f.matches.length > 0);
    const nextSelected = new Set(session.selected);
    nextSelected.delete(matchId);
    const matchCount = nextFiles.reduce((sum, f) => sum + f.matches.length, 0);
    update({ result: { ...session.result, files: nextFiles, match_count: matchCount }, selected: nextSelected });
  };
  const { locale } = useI18n();
  const collapseAllLabel = allFilesCollapsed
    ? (locale === "en-US" ? "Expand all results" : "展开全部结果")
    : (locale === "en-US" ? "Collapse all results" : "折叠全部结果");
  const dismissLabel = locale === "en-US" ? "Dismiss" : "忽略";
  const select = (ids: string[], checked: boolean) => { const selected = new Set(session.selected); for (const id of ids) checked ? selected.add(id) : selected.delete(id); update({ selected }); setApplied(false); };
  const apply = async () => {
    setBusy(true); setError("");
    try { await applyWorkspaceBufferEdits(workspace, replacements, tr("项目内容替换")); update({ result: null, selected: new Set() }); setPreview(false); setApplied(true); onNavigate?.(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setBusy(false); }
  };
  const detailsVisible = session.detailsExpanded || Boolean(session.options.include || session.options.exclude);
  return <section className="workspace-search-panel" aria-label={tr("项目内容搜索")}>
    <header>
      <button type="button" className="mc-icon-button mc-icon-button-compact" aria-label={tr("返回项目文件")} onClick={() => useAppStore.getState().closeWorkspaceSearch()}><ArrowLeft size={14} /></button>
      <strong>{tr("项目内容搜索")}</strong>
      <div className="workspace-search-header-actions">
        {files.length > 0 && (
          <button type="button" className="workspace-search-details-toggle" aria-label={collapseAllLabel} title={collapseAllLabel} onClick={toggleCollapseAll}>
            {allFilesCollapsed ? <UnfoldVertical size={13} /> : <FoldVertical size={13} />}
          </button>
        )}
        <button type="button" className="workspace-search-details-toggle" aria-label={tr("切换搜索详情")} title={tr("切换搜索详情")} aria-expanded={detailsVisible} onClick={() => update({ detailsExpanded: !detailsVisible })}><MoreHorizontal size={14} /></button>
      </div>
    </header>
    <form className="workspace-search-form" onSubmit={(event) => { event.preventDefault(); void search(); }}>
      <div className="workspace-search-input">
        <input ref={queryInput} aria-label={tr("搜索项目内容")} placeholder={tr("查找文字或正则…")} value={session.options.query} onChange={(event) => option({ query: event.target.value })} />
        <div className="workspace-search-inline-options">{([
          ["caseSensitive", "Aa", tr("区分大小写")], ["wholeWord", "ab", tr("全词匹配")], ["regex", ".*", tr("正则表达式")],
        ] as const).map(([name, label, title]) => <button key={name} type="button" aria-label={title} title={title} aria-pressed={session.options[name]} onClick={() => option({ [name]: !session.options[name] })}>{label}</button>)}
          <button type="submit" className="workspace-search-submit-icon" aria-label={busy ? tr("搜索中…") : tr("搜索")} title={busy ? tr("搜索中…") : tr("搜索")} disabled={busy || !workspace || !session.options.query}><Search size={13} /></button>
        </div>
      </div>
      {detailsVisible && <div className="workspace-search-details">
        <input aria-label={tr("包含文件")} placeholder={tr("包含：src/**, **/*.ts")} value={session.options.include} onChange={(event) => option({ include: event.target.value })} />
        <input aria-label={tr("排除文件")} placeholder={tr("排除：**/*.test.*, generated/**")} value={session.options.exclude} onChange={(event) => option({ exclude: event.target.value })} />
      </div>}
      <details className="workspace-search-replace" open={replaceOpen}>
        <summary
          onClick={(event) => {
            event.preventDefault();
            setReplaceOpen((open) => !open);
          }}
        ><ChevronRight size={12} className="workspace-search-chevron" aria-hidden="true" />{tr("替换")}</summary>
        <div className="workspace-search-replacement-input"><input aria-label={tr("替换为")} placeholder={tr("替换为…")} value={session.replacement} onChange={(event) => { update({ replacement: event.target.value }); setApplied(false); }} /><button type="button" aria-label={tr("保留大小写")} title={tr("保留大小写")} aria-pressed={session.preserveCase} onClick={() => { update({ preserveCase: !session.preserveCase }); setApplied(false); }}><PreserveCase /></button></div>
        {session.options.regex && <small>{tr("支持 $1、$&、$<名称> 和 \\n")}</small>}
        <button type="button" disabled={busy || !replacements.length || applied} onClick={() => { setPreviewPath(replacements[0].path); setPreview(true); }}>{tr("预览选中替换 ·") + " "}{replacements.length} {tr("个文件")}</button>
      </details>
    </form>
    {error && (isUntrustedWorkspaceError(error)
      ? <WorkspaceTrustCard compact workspacePath={workspace} onTrusted={() => { setError(""); void search(); }} />
      : <p role="alert" className="workspace-search-error">{error}</p>)}
    {applied && <p role="status" className="workspace-search-notice">{tr("已修改编辑缓冲区。可在编辑器撤销；保存仍需手动。")}<button type="button" onClick={() => void search()}>{tr("重新搜索")}</button></p>}
    {session.result && <div className="workspace-search-count">{tr("已显示") + " "}{session.result.match_count} {tr("处匹配 ·")}{files.length} {tr("个文件")}{session.result.truncated && <strong> {tr("· 结果已截断，仅可替换显示的匹配")}</strong>}</div>}
    {!workspace && <p className="workspace-search-notice">{tr("打开项目后可搜索文件正文。")}</p>}
    <div className="workspace-search-results">{files.map((file) => {
      const collapsed = collapsedFiles.has(file.path);
      const { name: fileName, dir: fileDir } = splitSearchPath(file.path);
      return <section key={file.path} className="workspace-search-file" data-collapsed={collapsed || undefined}>
        <header>
          {replaceOpen && (
            <input
              type="checkbox"
              className="workspace-search-checkbox"
              aria-label={tr("选择 {v0} 的匹配", { v0: file.path })}
              disabled={file.read_only || applied}
              checked={file.matches.every((match) => session.selected.has(match.id))}
              onChange={(event) => select(file.matches.map((match) => match.id), event.target.checked)}
            />
          )}
          <button
            type="button"
            className="workspace-search-file-toggle"
            aria-expanded={!collapsed}
            title={file.path}
            onClick={() => toggleFileCollapsed(file.path)}
          >
            <ChevronRight size={12} className="workspace-search-file-chevron" aria-hidden="true" />
            <span className="workspace-search-file-icon" style={{ color: fileGlyphColor(file.path) }} aria-hidden="true">
              {fileIcon(file.path, { size: 15 })}
            </span>
            <strong>{fileName}</strong>
            {fileDir && <span className="workspace-search-file-dir">{fileDir}</span>}
          </button>
          {file.from_buffer && <small>{tr("缓冲区")}</small>}
          {file.read_only && <small>{tr("只读")}</small>}
          <span className="workspace-search-count-badge">{file.matches.length}</span>
          <button
            type="button"
            className="workspace-search-dismiss"
            aria-label={`${dismissLabel} ${file.path}`}
            title={dismissLabel}
            onClick={(event) => {
              event.stopPropagation();
              dismissFile(file.path);
            }}
          >
            <X size={11} aria-hidden="true" />
          </button>
        </header>
        {!collapsed && file.matches.map((match) => <div key={match.id} className="workspace-search-match">
          {replaceOpen && (
            <input
              type="checkbox"
              className="workspace-search-checkbox"
              aria-label={tr("选择 {v0} 第{v1}行第{v2}列", { v0: file.path, v1: match.line, v2: match.column })}
              disabled={file.read_only || applied}
              checked={session.selected.has(match.id)}
              onChange={(event) => select([match.id], event.target.checked)}
            />
          )}
          <button type="button" title={match.snippet} onClick={() => { useAppStore.getState().openEditorFile(file.path, undefined, { exact: true, line: match.line, column: match.column, endLine: match.end_line, endColumn: match.end_column }); onNavigate?.(); }}><span>{match.line}:{match.column}</span><code>{renderHighlightedSnippet(match, file.content, session.options)}</code></button>
          <button
            type="button"
            className="workspace-search-dismiss"
            aria-label={`${dismissLabel} ${file.path}:${match.line}`}
            title={dismissLabel}
            onClick={(event) => {
              event.stopPropagation();
              dismissMatch(file.path, match.id);
            }}
          >
            <X size={11} aria-hidden="true" />
          </button>
        </div>)}
      </section>;
    })}{session.result && files.length === 0 && <p className="workspace-search-notice">{tr("没有匹配项。")}</p>}</div>
    {!!session.result?.issues.length && <details className="workspace-search-issues"><summary>{session.result.issues.length} {tr("个文件未参与搜索")}</summary>{session.result.issues.map((issue) => <p key={issue.path}>{issue.path} · {issue.message}</p>)}</details>}
    {preview && createPortal(<div className="overlay-backdrop workspace-replacement-backdrop mc-editor-portal-scope"><section ref={dialog} className="workspace-replacement-dialog" role="dialog" aria-modal="true" aria-label={tr("项目替换预览")} onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented && !isImeComposingEvent(event)) { event.preventDefault(); event.stopPropagation(); setPreview(false); } }}>
      <header><strong>{tr("替换预览 ·") + " "}{replacements.length} {tr("个文件")}</strong><button type="button" className="mc-icon-button" aria-label={tr("关闭替换预览")} onClick={() => setPreview(false)}><X size={16} /></button></header>
      <div className="workspace-replacement-body"><nav aria-label={tr("待替换文件")}>{replacements.map((file) => <button key={file.path} type="button" aria-current={file === currentPreview ? "page" : undefined} onClick={() => setPreviewPath(file.path)}>{file.path}<small>{file.edits.length} {tr("处")}</small></button>)}</nav>
        <div className="workspace-replacement-diff">{currentPreview && <Suspense fallback={<p>{tr("正在载入差异…")}</p>}><ReplacementDiff file={currentPreview} theme={theme} scale={codeTextScale} /></Suspense>}</div></div>
      {error && (isUntrustedWorkspaceError(error)
      ? <WorkspaceTrustCard compact workspacePath={workspace} onTrusted={() => { setError(""); void search(); }} />
      : <p role="alert" className="workspace-search-error">{error}</p>)}<footer><span>{tr("仅应用选中的匹配；源文件保持未保存状态。")}</span><button type="button" onClick={() => setPreview(false)} disabled={busy}>{tr("取消")}</button><button type="button" onClick={() => void apply()} disabled={busy || !replacements.length}>{busy ? tr("正在应用…") : tr("应用到编辑缓冲区")}</button></footer>
    </section></div>, document.body)}
  </section>;
}
