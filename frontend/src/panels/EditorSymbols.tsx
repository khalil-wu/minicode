import { useI18n } from "../i18n";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { isCancellationError } from "monaco-editor/base/common/errors.js";
import { Search, X } from "../lib/icons";
import { useAppStore } from "../stores";
import { EditorLanguageDisabledError, editorLanguageDisabledMessage } from "./editor-language-disabled";
import { openSettings } from "../lib/settings-navigation";
import { workspaceFilePathsEqual, workspacePathWithin, workspacePathsEqual } from "../lib/workspace-path";
import { isDependencyIndexPath } from "./workspace-model-index";
import { documentSymbols } from "./editor-native-services";
import { editorLanguageServerFamily, isEditorLanguageServerSupported, requestWorkspaceSymbols } from "./editor-language-client";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { SymbolKindIcon } from "./EditorBreadcrumbs";

interface SymbolRow {
  name: string;
  detail: string;
  path: string;
  line: number;
  column: number;
  depth: number;
  kind?: number;
}

const isImeComposing = (event: KeyboardEvent<HTMLElement>): boolean =>
  Boolean(event.nativeEvent?.isComposing)
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent?.keyCode === 229
  || event.key === "Process";

export function EditorSymbols({ monaco, workspaceRoot, path, project, sourceFiles, initialQuery = "", onClose }: {
  monaco: typeof Monaco; workspaceRoot: string; path: string; project: boolean; initialQuery?: string; onClose: () => void;
  sourceFiles: () => Array<{ uri: Monaco.Uri; content: string }>;
}) {
  const { t: tr } = useI18n();
  const [query, setQuery] = useState(initialQuery);
  useEffect(() => {
    setQuery(initialQuery);
    setSelected(0);
  }, [initialQuery]);
  const [rows, setRows] = useState<SymbolRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [workspaceRows, setWorkspaceRows] = useState<SymbolRow[]>([]);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<unknown>(null);
  const [selected, setSelected] = useState(0);
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setRows([]);
    setError(null);
    setLoading(true);
    const cancellation = new monaco.CancellationTokenSource();
    const load = async () => {
      const models = monaco.editor.getModels().filter((model) => model.uri.scheme === "file" && workspacePathWithin(model.uri.fsPath, workspaceRoot)
        && !isDependencyIndexPath(model.uri.fsPath) && (project || workspacePathsEqual(model.uri.fsPath, monaco.Uri.parse(path).fsPath)));
      const files = new Map((project ? sourceFiles() : []).map((file) => [file.uri.toString(), file]));
      for (const model of models) files.set(model.uri.toString(), { uri: model.uri, content: model.getValue(undefined, true) });
      const result: SymbolRow[] = [];
      for (const file of files.values()) {
        if (cancellation.token.isCancellationRequested) break;
        const existing = monaco.editor.getModel(file.uri);
        const model = existing ?? monaco.editor.createModel(file.content,
          /\.[cm]?tsx?$/i.test(file.uri.path) ? "typescript" : "javascript", file.uri);
        const flatten = (symbols: Monaco.languages.DocumentSymbol[], depth = 0): SymbolRow[] => symbols.flatMap((symbol) => [
          { name: symbol.name, detail: symbol.detail, path: model.uri.fsPath, line: symbol.selectionRange.startLineNumber, column: symbol.selectionRange.startColumn, depth, kind: symbol.kind },
          ...flatten(symbol.children ?? [], depth + 1),
        ]);
        try { result.push(...flatten(await documentSymbols(model, cancellation.token))); }
        finally {
          const open = useAppStore.getState().editorTabs.some((tab) => workspaceFilePathsEqual(tab.path, file.uri.fsPath, workspaceRoot));
          if (!existing && !open && model.getValue(undefined, true) === file.content) model.dispose();
        }
      }
      if (!cancellation.token.isCancellationRequested) setRows(result);
    };
    void load().catch((reason) => { if (!cancellation.token.isCancellationRequested) setError(reason); })
      .finally(() => { if (!cancellation.token.isCancellationRequested) setLoading(false); });
    return () => cancellation.dispose(true);
  }, [monaco, workspaceRoot, path, project, sourceFiles]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!project || !trimmed) {
      setWorkspaceRows([]);
      setWorkspaceError(null);
      setWorkspaceLoading(false);
      return;
    }
    const representatives = new Map<string, Monaco.editor.ITextModel>();
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme !== "file" || !workspacePathWithin(model.uri.fsPath, workspaceRoot) || isDependencyIndexPath(model.uri.fsPath)) continue;
      const language = model.getLanguageId();
      if (!isEditorLanguageServerSupported(monaco, language)) continue;
      const family = editorLanguageServerFamily(language);
      if (!representatives.has(family)) representatives.set(family, model);
    }
    if (representatives.size === 0) {
      setWorkspaceRows([]);
      setWorkspaceError(null);
      setWorkspaceLoading(false);
      return;
    }
    const cancellation = new monaco.CancellationTokenSource();
    setWorkspaceRows([]);
    setWorkspaceError(null);
    setWorkspaceLoading(true);
    const loadWorkspace = async () => {
      const collected: SymbolRow[] = [];
      let firstError: unknown = null;
      for (const model of representatives.values()) {
        if (cancellation.token.isCancellationRequested) break;
        try {
          const items = await requestWorkspaceSymbols(monaco, model, trimmed, cancellation.token);
          for (const item of items) {
            if (!workspacePathWithin(item.path, workspaceRoot) || isDependencyIndexPath(item.path)) continue;
            collected.push({ ...item, depth: 0 });
          }
        } catch (reason) {
          if (cancellation.token.isCancellationRequested || isCancellationError(reason)) return;
          if (!firstError) firstError = reason;
        }
      }
      if (!cancellation.token.isCancellationRequested) {
        setWorkspaceRows(collected);
        setWorkspaceError(collected.length === 0 ? firstError : null);
      }
    };
    void loadWorkspace().finally(() => {
      if (!cancellation.token.isCancellationRequested) setWorkspaceLoading(false);
    });
    return () => cancellation.dispose(true);
  }, [monaco, workspaceRoot, project, query]);

  const matches = useMemo(() => {
    const lowerQuery = query.toLocaleLowerCase();
    const documentMatches = rows.filter((row) => (row.name + " " + (project ? row.path : "")).toLocaleLowerCase().includes(lowerQuery));
    if (!project || !query.trim() || workspaceRows.length === 0) return documentMatches;
    const merged = [...documentMatches];
    for (const candidate of workspaceRows) {
      const duplicate = merged.some(
        (existing) => existing.name === candidate.name
          && existing.line === candidate.line
          && existing.column === candidate.column
          && workspaceFilePathsEqual(existing.path, candidate.path, workspaceRoot),
      );
      if (!duplicate) merged.push(candidate);
    }
    return merged;
  }, [rows, workspaceRows, project, query, workspaceRoot]);
  const isLoading = loading || workspaceLoading;
  const displayError = error ?? (matches.length === 0 ? workspaceError : null);
  const workspacePrefixLength = workspaceRoot.replace(/[\\/]+$/, "").length + 1;
  const open = (row: SymbolRow) => { useAppStore.getState().openEditorFile(row.path, undefined, { line: row.line, column: row.column, exact: true }); onClose(); };
  useEffect(() => { list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [selected]);
  return createPortal(<div className="mc-symbol-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={dialog} className="mc-symbol-picker" role="dialog" aria-modal="true" aria-label={project ? tr("项目符号") : tr("文件大纲")} onKeyDown={(event) => {
      if (isImeComposing(event)) {
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); onClose(); }
      else if (event.target !== search.current) return;
      else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setSelected((value) => Math.max(0, Math.min(matches.length - 1, value + (event.key === "ArrowDown" ? 1 : -1)))); }
      else if (event.key === "Enter" && matches[selected]) { event.preventDefault(); open(matches[selected]); }
    }}>
      <div className="mc-symbol-search"><Search size={16} /><input ref={search} autoFocus value={query} onChange={(event) => { setQuery(event.target.value); setSelected(0); }} aria-label={tr("搜索符号")} placeholder={project ? tr("搜索项目符号…") : tr("跳转到符号…")} /><button type="button" aria-label={tr("关闭大纲")} onClick={onClose}><X size={16} /></button></div>
      <div className="mc-symbol-results" ref={list} role="listbox" aria-label={tr("符号")}>
        {matches.map((row, index) => <button type="button" role="option" aria-selected={index === selected} key={row.path + ":" + row.line + ":" + index} onClick={() => open(row)} style={{ paddingLeft: 10 + (project ? 0 : row.depth * 14) }}>
          <SymbolKindIcon kind={row.kind} size={14} /><span className="mc-symbol-row-copy"><strong>{row.name}</strong><small>{project ? row.path.slice(workspacePrefixLength) : row.detail}</small></span><small>{row.line}</small></button>)}
        {isLoading && <p role="status">{tr("读取语言服务符号…")}</p>}
        {displayError instanceof EditorLanguageDisabledError ? <div role="status">
          <p>{editorLanguageDisabledMessage(displayError, tr)}</p>
          <button type="button" onClick={() => {
            onClose();
            openSettings("codeReview");
          }}>{tr("代码导航")}</button>
        </div> : Boolean(displayError) && <p role="alert">{String(displayError)}</p>}
        {!isLoading && !displayError && !matches.length && <p>{tr("没有匹配的符号。")}</p>}
      </div>
      <footer>{project ? tr("已索引源码与打开的文档") : tr("当前文件")}<span>{tr("↑↓ 选择 · Enter 跳转 · Esc 关闭")}</span></footer>
    </section>
  </div>, document.body);
}
