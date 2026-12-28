import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { ContextMenu } from "../components/ContextMenu";
import { pickWorkspaceDirectory } from "../desktop/runtime";
import { useI18n, type TranslationKey } from "../i18n";
import { Search } from "../lib/icons";
import { projectOwnsConversation, projectWorkspaceRoots } from "../lib/project-registry";
import { normalizeWorkspacePath, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { currentFileWorkspaceOwner } from "../protocol/file-workspace";
import { reviewPriorityFolders, useFileSearchReviewProjection } from "../chat/diff/review-file-projection";
import { fileContentSearchHostId, fileSearchNativePath, readFileSearchDirectory, searchFileContent, validFileContentSearchQuery,
  type FileContentSearchErrorCode, type FileContentSearchMatch } from "../protocol/file-content-search";
import { useAppStore } from "../stores";
import type { WorkspaceFileSearchTarget } from "../stores/types";
import { FileContentChevronIcon, FileContentHistoryIcon, FileContentMatchIcon } from "./file-content-search-icons";
import { fileContentSearchDisplay, fileContentSearchHistoryKey, useFileContentSearchHistory,
  type FileContentSearchDisplay, type FileContentSearchResult } from "./file-content-search-state";
import "./FileContentSearch.css";

const isImeComposing = (event: ReactKeyboardEvent<HTMLElement>): boolean =>
  event.nativeEvent.isComposing
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent.keyCode === 229
  || event.key === "Process";

const EMPTY_RESULT: FileContentSearchResult = { matches: [], loading: false, limited: false, error: null };
const ERROR_MESSAGES = {
  "invalid-file-mask": "files.search.invalidFileMask",
  "missing-ripgrep": "files.search.missingRipgrep",
  "unsupported-host": "files.search.unsupportedHost",
  "search-failed": "files.search.failed",
} satisfies Record<FileContentSearchErrorCode, TranslationKey>;

function basename(path: string): string {
  const native = fileSearchNativePath(path);
  return native.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || native;
}

function computeConflictingBasenames(matches: readonly FileContentSearchMatch[]): Set<string> {
  const firstPathByName = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const match of matches) {
    const filename = basename(match.relativePath);
    const existing = firstPathByName.get(filename);
    if (existing === undefined) {
      firstPathByName.set(filename, match.path);
    } else if (existing !== match.path) {
      conflicts.add(filename);
    }
  }
  return conflicts;
}

function resultFile(match: FileContentSearchMatch, conflictingBasenames: ReadonlySet<string>, roots: string[]): string {
  const filename = basename(match.relativePath);
  return conflictingBasenames.has(filename)
    ? `${roots.length > 1 ? `${basename(match.root)}/` : ""}${match.relativePath}`
    : filename;
}

function nearestProjectRoot(path: string, roots: string[], fallback: string): string {
  return roots.filter(root => workspacePathWithin(path, root))
    .sort((left, right) => normalizeWorkspacePath(right).length - normalizeWorkspacePath(left).length)[0] ?? fallback;
}

export function FileContentSearch({ target, onNavigate }: { target: WorkspaceFileSearchTarget; onNavigate?: () => void }) {
  const conversation = useAppStore(state => state.conversations.find(value => value.id === target.owner.conversationId));
  const projects = useAppStore(state => state.recentWorkspaces);
  const project = conversation ? projects.find(value => projectOwnsConversation(value, conversation)) : undefined;
  const projectRoots = target.projectRoots ?? (conversation?.worktreePath ? [conversation.worktreePath]
    : project ? projectWorkspaceRoots(project) : [target.root]).filter(Boolean);
  const identity = JSON.stringify([target.owner, target.root, projectRoots]);
  return <FileContentSearchScope key={identity} target={{ ...target, projectRoots }} projectName={project?.name} onNavigate={onNavigate} />;
}

function FileContentSearchScope({ target, projectName, onNavigate }: { target: WorkspaceFileSearchTarget; projectName?: string; onNavigate?: () => void }) {
  const { t } = useI18n();
  const hostId = fileContentSearchHostId(target.owner);
  const projectRoots = useMemo(() => (target.projectRoots ?? [target.root]).filter(Boolean), [target.projectRoots, target.root]);
  const historyKey = fileContentSearchHistoryKey(hostId, projectRoots);
  const history = useFileContentSearchHistory(state => state.groups.find(group => group.key === historyKey));
  const remember = useFileContentSearchHistory(state => state.remember);
  const fileMask = history?.fileMask ?? "";
  const [query, setQuery] = useState(target.initialQuery ?? "");
  const [directory, setDirectory] = useState<string | null>(() => projectRoots.length === 1
    && workspaceRootsEqual(projectRoots[0], target.root) ? null : target.root || null);
  const roots = useMemo(() => directory ? [directory] : projectRoots, [directory, projectRoots]);
  const owner = target.owner;
  const review = useFileSearchReviewProjection();
  const priorityFolders = useMemo(() => reviewPriorityFolders(review.owner, review.files, owner), [review.owner, review.files, owner]);
  const rootsKey = JSON.stringify([hostId, roots]);
  const valid = validFileContentSearchQuery(query);
  const effectiveQuery = valid ? query : "";
  const requestKey = JSON.stringify([effectiveQuery, fileMask, priorityFolders]);
  const [display, setDisplay] = useState<FileContentSearchDisplay | null>(null);
  const [loading, setLoading] = useState(false);
  const [rawError, setRawError] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [maskMenu, setMaskMenu] = useState<HTMLElement | null>(null);
  const [directoryMenu, setDirectoryMenu] = useState<HTMLElement | null>(null);
  const queryInput = useRef<HTMLInputElement>(null);
  const maskInput = useRef<HTMLInputElement>(null);
  const directoryButton = useRef<HTMLButtonElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const latestHistory = useRef({ query: effectiveQuery, fileMask });
  latestHistory.current = { query: effectiveQuery, fileMask };
  const resultsId = useId();
  const maskId = useId();
  const currentOwner = useAppStore(useShallow(state => currentFileWorkspaceOwner(state)));

  useEffect(() => {
    queryInput.current!.focus();
    return () => remember(historyKey, latestHistory.current.query, latestHistory.current.fileMask, true);
  }, [historyKey, remember]);

  useEffect(() => {
    const controller = new AbortController();
    const searching = Boolean(effectiveQuery.trim()) && roots.length > 0;
    let flushTimer: number | null = null;
    const cancelFlush = () => {
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }
    };
    const update = (result: FileContentSearchResult) => {
      if (controller.signal.aborted) return;
      setLoading(result.loading);
      setDisplay(previous => fileContentSearchDisplay(previous, { key: rootsKey, query: effectiveQuery, requestKey, result }));
    };
    setRawError(null);
    update({ ...EMPTY_RESULT, loading: searching });
    if (!searching) return () => controller.abort();
    const timer = window.setTimeout(() => {
      void (async () => {
        const matches: FileContentSearchMatch[] = [];
        let flushedCount = 0;
        const flushMatches = () => {
          flushTimer = null;
          if (controller.signal.aborted || flushedCount === matches.length) return;
          flushedCount = matches.length;
          update({ matches: [...matches], loading: true, limited: false, error: null });
        };
        try {
          for await (const event of searchFileContent(owner,
            { hostId, roots, query: effectiveQuery, fileMask, priorityFolders }, controller.signal)) {
            if (controller.signal.aborted) return;
            if (event.type === "match") {
              matches.push(event.match);
              if (flushedCount === 0) {
                flushMatches();
              } else if (flushTimer === null) {
                flushTimer = window.setTimeout(flushMatches, 32);
              }
            } else {
              cancelFlush();
              flushedCount = matches.length;
              update({ matches: [...matches], loading: false, limited: event.type === "done" && event.limited,
                error: event.type === "error" ? event.code : null });
            }
          }
        } catch (error) {
          cancelFlush();
          if (!controller.signal.aborted) {
            setRawError(error instanceof Error ? error.message : String(error));
            update({ ...EMPTY_RESULT, error: "search-failed" });
          }
        }
      })();
    }, 50);
    return () => {
      window.clearTimeout(timer);
      cancelFlush();
      controller.abort();
    };
  }, [owner, hostId, rootsKey, requestKey]);

  useEffect(() => { setActive(0); }, [query, fileMask, rootsKey]);
  const result = display?.key === rootsKey ? display.result : EMPTY_RESULT;
  const matches = result.matches;
  const conflictingBasenames = useMemo(() => computeConflictingBasenames(matches), [matches]);
  const showsHistory = valid && !effectiveQuery.trim();
  const queries = showsHistory ? history?.queries ?? [] : [];
  const itemCount = roots.length ? showsHistory ? queries.length : matches.length : 0;
  const selection = itemCount ? Math.min(active, itemCount - 1) : 0;
  useEffect(() => {
    results.current?.querySelector<HTMLElement>(`[data-search-index="${selection}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selection, itemCount]);

  const open = (index: number) => {
    if (showsHistory) { setQuery(queries[index]); queryInput.current!.focus(); return; }
    const match = matches[index];
    if (!match) return;
    remember(historyKey, effectiveQuery, fileMask, true);
    onNavigate?.();
    const root = nearestProjectRoot(match.path, projectRoots, match.root);
    const fileOwner = workspacePathWithin(match.path, owner.browserRoot) ? owner : { ...owner, browserRoot: root };
    useAppStore.getState().openWorkspaceFileTab(fileOwner, match.path, basename(match.relativePath), match.line,
      { workspaceRoot: root, column: match.column, transient: false, isPreview: false });
  };

  const pickDirectory = async () => {
    setPickerError(null);
    try {
      if (owner.environmentId || owner.executionCwd.startsWith("file:")) {
        const { showRemoteDirectoryPicker } = await import("../overlays/RemoteDirectoryPicker");
        const initial = fileSearchNativePath(directory ?? projectRoots[0] ?? owner.browserRoot);
        const uris = new Map<string, string>();
        const path = await showRemoteDirectoryPicker({ title: t("files.search.directory.dialogTitle"), initialDirectoryPath: initial,
          platform: /^[a-z]:[\\/]|^[\\/]{2}/i.test(initial) ? "win32" : "posix",
          listDirectory: async selected => {
            const result = await readFileSearchDirectory(owner, selected ?? initial);
            uris.set(result.directoryPath, result.pathUri);
            return result;
          } });
        if (path) setDirectory(uris.get(path)!);
      } else {
        const path = await pickWorkspaceDirectory();
        if (path) setDirectory(path);
      }
    } catch (error) {
      setPickerError(error instanceof Error ? error.message : String(error));
    } finally { directoryButton.current?.focus(); }
  };
  const originalDirectoryLabel = projectName ?? (projectRoots.length === 1
    ? t("files.search.directory.namedFolder", { folder: basename(projectRoots[0]) }) : t("files.search.directory.folders"));
  const directoryLabel = directory ? t("files.search.directory.folder", { folder: basename(directory) })
    : projectRoots.length ? originalDirectoryLabel : t("files.search.directory.choose");
  const directoryHasMenu = projectRoots.length > 0
    && hostId === fileContentSearchHostId(currentOwner);

  return <section className="mc-file-content-search" aria-label={t("files.search.title")}>
    <label className="mc-file-content-search-input"><Search size={16} aria-hidden="true" />
      <input ref={queryInput} className="command-palette-input" role="combobox" aria-label={t("files.search.title")}
        aria-expanded="true" aria-controls={resultsId} aria-autocomplete="list"
        aria-activedescendant={itemCount ? `${resultsId}-${selection}` : undefined}
        spellCheck={false} autoComplete="off" placeholder={t("files.search.title")} value={query}
        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (isImeComposing(event)) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setActive(value => itemCount ? (value + (event.key === "ArrowDown" ? 1 : -1) + itemCount) % itemCount : 0);
          } else if (event.key === "Home" && itemCount && !event.shiftKey) {
            event.preventDefault();
            setActive(0);
          } else if (event.key === "End" && itemCount && !event.shiftKey) {
            event.preventDefault();
            setActive(itemCount - 1);
          } else if (event.key === "Enter" && itemCount) { event.preventDefault(); open(selection); }
        }} />
    </label>
    <div className="mc-file-content-search-controls">
      <button ref={directoryButton} type="button" className="mc-file-content-search-directory"
        title={directory ? fileSearchNativePath(directory) : projectRoots.map(fileSearchNativePath).join("\n")} aria-haspopup={directoryHasMenu ? "menu" : "dialog"}
        aria-expanded={directoryHasMenu ? Boolean(directoryMenu) : undefined} onClick={event => {
          if (directoryHasMenu) setDirectoryMenu(event.currentTarget);
          else void pickDirectory();
        }}><span>{directoryLabel}</span>{directoryHasMenu && <FileContentChevronIcon size={16} />}</button>
      {roots.length > 0 && <div className="mc-file-content-search-masks">
        <input ref={maskInput} id={maskId} aria-label={t("files.search.fileTypesLabel")} placeholder={t("files.search.fileTypesPlaceholder")}
          maxLength={256} spellCheck={false} autoComplete="off" value={fileMask}
          onChange={event => remember(historyKey, undefined, event.target.value, false)}
          onBlur={() => remember(historyKey, undefined, fileMask, true)} onKeyDown={event => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter") {
              event.preventDefault(); event.stopPropagation(); remember(historyKey, undefined, fileMask, true); queryInput.current!.focus();
            } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.stopPropagation();
              if (event.key === "ArrowDown" && history?.masks.length) { event.preventDefault(); setMaskMenu(event.currentTarget); }
            }
          }} />
        {!!history?.masks.length && <button type="button" aria-label={t("files.search.previousFileTypes")} aria-haspopup="menu" aria-expanded={Boolean(maskMenu)}
          onClick={event => setMaskMenu(event.currentTarget)}><FileContentChevronIcon size={16} /></button>}
      </div>}
    </div>
    <div ref={results} id={resultsId} className="command-palette-listbox mc-file-content-search-results" role="listbox" aria-label={t("搜索结果")}>
      {loading && <span className="mc-file-content-search-progress" role="progressbar" aria-label={t("files.search.title")} />}
      {roots.length > 0 && <>
      {!valid && <p className="mc-file-content-search-message" role="alert">{t("files.search.queryInvalid")}</p>}
      {(pickerError || result.error) && <p className="mc-file-content-search-message" role="alert">{pickerError ?? rawError ?? t(ERROR_MESSAGES[result.error!])}</p>}
      {matches.map((match, index) => <button key={`${match.path}:${match.line}:${index}`} id={`${resultsId}-${index}`} data-search-index={index}
        type="button" className="mc-file-content-search-option mc-file-content-search-match" role="option" aria-selected={selection === index}
        aria-label={t("files.search.resultLocation", { path: fileSearchNativePath(match.path), line: match.line })} aria-description={match.preview} onMouseEnter={() => setActive(index)} onClick={() => open(index)}>
        <FileContentMatchIcon size={16} aria-hidden="true" />
        <span className="mc-file-content-search-preview">{match.matchRanges.map((range, rangeIndex) => <Fragment key={range.start}>
          {match.preview.slice(match.matchRanges[rangeIndex - 1]?.end ?? 0, range.start)}<mark>{match.preview.slice(range.start, range.end)}</mark>
        </Fragment>)}{match.preview.slice(match.matchRanges.at(-1)?.end ?? 0)}</span>
        <span className="mc-file-content-search-location"><span title={fileSearchNativePath(match.path)}>{resultFile(match, conflictingBasenames, roots)}</span><span>:{match.line}</span></span>
      </button>)}
      {queries.map((previous, index) => <button type="button" key={previous} id={`${resultsId}-${index}`} data-search-index={index}
        className="mc-file-content-search-option mc-file-content-search-history" role="option" aria-selected={selection === index}
        onMouseEnter={() => setActive(index)} onClick={() => open(index)}><FileContentHistoryIcon size={16} aria-hidden="true" /><span>{previous}</span></button>)}
      {showsHistory && !queries.length && <p className="mc-file-content-search-message">{t("files.search.emptyQueryPrompt")}</p>}
      {effectiveQuery.trim() && !loading && !result.error && !matches.length && <p className="mc-file-content-search-message">{t("files.search.empty")}</p>}
      {!loading && result.limited && <p className="mc-file-content-search-message mc-file-content-search-limit" role="status">{t("files.search.limitCompact")}</p>}
      </>}
    </div>
    {maskMenu && <ContextMenu position={{ x: 0, y: 0 }} anchor={maskMenu} returnFocusTo={maskInput.current!} align="end"
      ariaLabel={t("files.search.previousFileTypes")} onClose={() => setMaskMenu(null)} items={history!.masks.map(mask => ({ label: mask,
        onClick: () => remember(historyKey, undefined, mask, true) }))} />}
    {directoryMenu && <ContextMenu position={{ x: 0, y: 0 }} anchor={directoryMenu} returnFocusTo={directoryButton.current!} align="end"
      ariaLabel={t("files.search.directory.dialogTitle")} onClose={() => setDirectoryMenu(null)} items={[
        { label: originalDirectoryLabel, checked: directory === null, onClick: () => setDirectory(null) },
        { label: t("files.search.directory.choose"), onClick: () => { void pickDirectory(); } },
      ]} />}
  </section>;
}
