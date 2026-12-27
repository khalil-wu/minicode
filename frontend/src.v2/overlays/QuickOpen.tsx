import { useI18n } from "../i18n";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fileIcon } from "../lib/file-icons";
import { X } from "../lib/icons";
import { useAppStore } from "../stores";
import { editorPathsEqual } from "../stores/shared-helpers";
import { isDesktop, fsSearchFiles } from "../desktop/runtime";
import { searchWorkspaceFiles } from "../protocol/workspace";
import { workspaceSearchEmptyReason } from "../protocol/workspace-owner";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { getPreviouslyFocusedElement, useFocusTrap } from "../hooks/useFocusTrap";
import { workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { isValidSpotlightReturnFocus, useSpotlightStore } from "./spotlight-store";
import {
  clearOverlayReturnFocus,
  getOverlayReturnFocus,
  handoffOverlayReturnFocus,
} from "./CommandPaletteHandoff";
import "./QuickOpen.css";
import "./UnifiedSearchDialog.css";

const fileNameOf = (path: string) => path.split(/[\\/]/).pop() || path;
const isAbsolutePathQuery = (value: string): boolean => {
  const trimmed = value.trim();
  return trimmed.startsWith("/")
    || trimmed === "~"
    || trimmed.startsWith("~/")
    || trimmed.startsWith("~\\")
    || /^[A-Za-z]:[\\/]/.test(trimmed)
    || trimmed.startsWith("\\\\");
};

type QuickOpenParsed =
  | { kind: "empty" }
  | { kind: "command"; filter: string }
  | { kind: "fileSymbol"; filter: string }
  | { kind: "projectSymbol"; filter: string }
  | { kind: "gotoLine"; line: number; column?: number }
  | { kind: "files"; searchQuery: string; location?: { line: number; column?: number } };

function parseQuickOpenQuery(rawQuery: string): QuickOpenParsed {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { kind: "empty" };
  if (trimmed.startsWith(">")) return { kind: "command", filter: trimmed.slice(1).trim() };
  if (trimmed.startsWith("@")) return { kind: "fileSymbol", filter: trimmed.slice(1).trim() };
  if (trimmed.startsWith("#")) return { kind: "projectSymbol", filter: trimmed.slice(1).trim() };
  const lineOnly = /^:(\d+)(?::(\d+))?$/.exec(trimmed);
  if (lineOnly) {
    return {
      kind: "gotoLine",
      line: Math.max(1, Number(lineOnly[1])),
      ...(lineOnly[2] ? { column: Math.max(1, Number(lineOnly[2])) } : {}),
    };
  }
  const fileWithLine = /^(.+?):(\d+)(?::(\d+))?$/.exec(trimmed);
  if (fileWithLine && !/^[A-Za-z]:$/.test(fileWithLine[1])) {
    const searchQuery = fileWithLine[1].trim();
    if (searchQuery) {
      return {
        kind: "files",
        searchQuery,
        location: {
          line: Math.max(1, Number(fileWithLine[2])),
          ...(fileWithLine[3] ? { column: Math.max(1, Number(fileWithLine[3])) } : {}),
        },
      };
    }
  }
  return { kind: "files", searchQuery: trimmed };
}

export const QuickOpen = () => {
  const { t: tr, locale } = useI18n();
  const appMode = useAppStore((s) => s.appMode);
  const visible = useAppStore((s) => s.quickOpenVisible);
  const storeResults = useAppStore((s) => s.quickOpenResults);
  const storeLoading = useAppStore((s) => s.quickOpenLoading);
  const editorTabs = useAppStore((s) => s.editorTabs);
  const closedEditorTabs = useAppStore((s) => s.closedEditorTabs);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const conversationId = useAppStore((s) => s.conversationId);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const enabled = capabilityFeatureEnabled(runtimeCapabilities, "global_search", true);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [searchError, setSearchError] = useState("");
  const [emptyReason, setEmptyReason] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const immediateSearchRef = useRef(false);
  const keyboardNavigatingRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const active = visible && enabled;
  const returnFocusRef = useRef<HTMLElement | null>(null);
  returnFocusRef.current = active && typeof document !== "undefined"
    ? isValidSpotlightReturnFocus(getOverlayReturnFocus("quickOpen"))
    : null;
  const dialogRef = useFocusTrap(active, returnFocusRef);
  const inertedWorkbenchChatRef = useRef<HTMLElement | null>(null);
  // Runs synchronously in commit before useFocusTrap's passive cleanup so a
  // stale #workbench-main-chat focus (captured directly or handed off from
  // CommandPalette) cannot be restored when QuickOpen closes while workbench
  // owns input.
  useLayoutEffect(() => {
    if (!active) return;
    return () => {
      const chat = document.getElementById("workbench-main-chat");
      if (chat && chat.dataset.inputSurface === "workbench" && !chat.inert) {
        chat.inert = true;
        inertedWorkbenchChatRef.current = chat;
      }
      if (returnFocusRef.current && !isValidSpotlightReturnFocus(returnFocusRef.current)) {
        returnFocusRef.current = null;
      }
    };
  }, [active]);
  // Declared after useFocusTrap so its cleanup runs immediately after
  // useFocusTrap finishes restoring focus.
  useEffect(() => {
    if (!active) return;
    return () => {
      returnFocusRef.current = null;
      const state = useAppStore.getState();
      if (!state.quickOpenVisible) clearOverlayReturnFocus("quickOpen");
      const chat = inertedWorkbenchChatRef.current;
      inertedWorkbenchChatRef.current = null;
      if (!chat || !chat.isConnected || chat.hidden) return;
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    };
  }, [active]);

  useEffect(() => {
    if (visible && !enabled) {
      useAppStore.setState({ quickOpenVisible: false, quickOpenResults: [], quickOpenLoading: false });
      return;
    }
    if (visible) {
      immediateSearchRef.current = false;
      keyboardNavigatingRef.current = false;
      lastPointerRef.current = null;
      setQuery("");
      setActiveIdx(0);
      setSearchError("");
      setEmptyReason(null);
      useAppStore.setState({ quickOpenResults: [], quickOpenLoading: false });
    }
  }, [visible, enabled]);

  useEffect(() => {
    let cancelled = false;
    const isCurrent = () => !cancelled
      && useAppStore.getState().quickOpenVisible
      && conversationId === useAppStore.getState().conversationId
      && workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory);
    const immediate = immediateSearchRef.current;
    immediateSearchRef.current = false;
    const parsed = parseQuickOpenQuery(query);
    const requestedQuery = parsed.kind === "files" ? parsed.searchQuery : "";
    setSearchError("");
    setEmptyReason(null);
    setActiveIdx(0);
    if (!visible || !enabled || !requestedQuery || !workingDirectory) {
      useAppStore.setState({ quickOpenResults: [], quickOpenLoading: false });
      return;
    }
    useAppStore.setState({ quickOpenResults: [], quickOpenLoading: true });
    const controller = new AbortController();
    const runSearch = () => {
      const request = isDesktop()
        ? fsSearchFiles(workingDirectory, requestedQuery, 20, "file", controller.signal)
        : searchWorkspaceFiles(workingDirectory, requestedQuery, 20, "file", undefined, controller.signal);
      request.then((results) => {
        if (isCurrent()) {
          const reason = workspaceSearchEmptyReason(results)
            ?? (results.length === 0 && isAbsolutePathQuery(requestedQuery) && !requestedQuery.startsWith("~") && !workspacePathWithin(requestedQuery, workingDirectory)
              ? "outside_workspace"
              : null);
          setEmptyReason(reason);
          useAppStore.setState({ quickOpenResults: results, quickOpenLoading: false });
        }
      }).catch((error: unknown) => {
        if (!isCurrent()) return;
        setEmptyReason(null);
        setSearchError(error instanceof Error ? error.message : tr("文件搜索失败，请重试。"));
        useAppStore.setState({ quickOpenResults: [], quickOpenLoading: false });
      });
    };
    const timer = immediate ? undefined : window.setTimeout(runSearch, 200);
    if (immediate) runSearch();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, workingDirectory, conversationId, visible, enabled, retryNonce]);

  const retrySearch = () => {
    if (!query.trim() || !workingDirectory || storeLoading) return;
    immediateSearchRef.current = true;
    setRetryNonce((value) => value + 1);
  };

  const close = () => {
    useAppStore.setState({ quickOpenVisible: false, quickOpenLoading: false });
  };

  const parsed = parseQuickOpenQuery(query);
  const openFile = (file: { path: string; name: string }) => {
    const location = parsed.kind === "files" ? parsed.location : undefined;
    useAppStore.getState().openEditorFile(file.path, file.name, { ...(location ?? {}), exact: true });
    close();
  };

  const runPrefixAction = () => {
    if (parsed.kind === "command") {
      const filter = parsed.filter;
      if (appMode === "code") {
        close();
        window.dispatchEvent(new CustomEvent("editor:open-commands", { detail: { query: filter } }));
      } else {
        const validTarget = isValidSpotlightReturnFocus(getOverlayReturnFocus("quickOpen"))
          ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement(dialogRef.current));
        handoffOverlayReturnFocus("commandPalette", validTarget);
        close();
        useAppStore.getState().openCommandPalette(filter);
      }
      return;
    }
    if (parsed.kind === "fileSymbol" || parsed.kind === "projectSymbol") {
      const mode = parsed.kind === "projectSymbol" ? "project" : "file";
      const filter = parsed.filter;
      close();
      window.dispatchEvent(new CustomEvent("editor:open-symbols", { detail: { mode, query: filter } }));
      return;
    }
    if (parsed.kind === "gotoLine") {
      const activePath = useAppStore.getState().activeTabPath;
      if (!activePath) return;
      useAppStore.getState().openEditorFile(activePath, undefined, { line: parsed.line, column: parsed.column, exact: true });
      close();
    }
  };

  const mentionFile = (file: { path: string; name: string }) => {
    useAppStore.getState().addSelectedMention({
      kind: "file",
      path: file.path,
      name: file.name,
    });
    close();
  };

  // Empty query lists currently open tabs (most recently activated first)
  // followed by recently closed files for this workspace (most recently closed first).
  const isPrefixCommand = parsed.kind === "command" || parsed.kind === "fileSymbol" || parsed.kind === "projectSymbol" || parsed.kind === "gotoLine";
  const showingOpenTabs = parsed.kind === "empty";
  type QuickOpenListItem = { path: string; name: string; section?: "open" | "closed" };
  const openTabResults: QuickOpenListItem[] = showingOpenTabs
    ? [...editorTabs]
        .sort((a, b) => (b.lastActivated ?? 0) - (a.lastActivated ?? 0))
        .map((tab) => ({ path: tab.path, name: fileNameOf(tab.path), section: "open" as const }))
    : [];
  const closedTabResults: QuickOpenListItem[] = showingOpenTabs
    ? (() => {
        const items: QuickOpenListItem[] = [];
        for (let idx = closedEditorTabs.length - 1; idx >= 0; idx -= 1) {
          const closedPath = closedEditorTabs[idx];
          if (!closedPath) continue;
          if (editorTabs.some((tab) => editorPathsEqual(tab.path, closedPath, workingDirectory))) continue;
          if (items.some((entry) => editorPathsEqual(entry.path, closedPath, workingDirectory))) continue;
          items.push({ path: closedPath, name: fileNameOf(closedPath), section: "closed" });
        }
        return items;
      })()
    : [];
  const results: QuickOpenListItem[] = showingOpenTabs
    ? [...openTabResults, ...closedTabResults]
    : parsed.kind === "files"
      ? storeResults
      : [];
  const hasRetryOption = !storeLoading && parsed.kind === "files" && results.length === 0 && Boolean(searchError);
  const emptyMessage = emptyReason === "outside_workspace"
    ? tr("路径超出当前工作区范围。")
    : emptyReason === "directory"
      ? tr("路径指向目录，请输入文件路径。")
      : tr("未找到文件。");

  useEffect(() => {
    resultsRef.current?.querySelector<HTMLElement>(`#qo-${activeIdx}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, results]);

  const handlePointerMoveOnList = (clientX: number, clientY: number): boolean => {
    const previous = lastPointerRef.current;
    const moved = previous !== null && (clientX !== previous.x || clientY !== previous.y);
    lastPointerRef.current = { x: clientX, y: clientY };
    if (moved) keyboardNavigatingRef.current = false;
    return moved;
  };

  if (!visible || !enabled) return null;

  return (
    <div
      className="overlay-backdrop unified-search-backdrop"
      data-code-quick-pick={appMode === "code" ? "true" : undefined}
      onClick={close}
    >
      <div
        ref={dialogRef}
        className="quick-open-surface unified-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tr("快速打开文件")}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
      >
        <div className="quick-open-header">
        <input
          ref={inputRef}
          className="quick-open-input"
          autoFocus
          value={query}
          onChange={(e) => { keyboardNavigatingRef.current = false; setQuery(e.target.value); }}
          role="combobox"
          aria-label={tr("搜索文件")}
          aria-expanded={results.length > 0 || hasRetryOption || isPrefixCommand}
          aria-controls="quick-open-results"
          aria-activedescendant={isPrefixCommand ? "qo-0" : results[activeIdx] ? `qo-${activeIdx}` : hasRetryOption ? "qo-retry" : undefined}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              keyboardNavigatingRef.current = true;
              setActiveIdx((i) => Math.max(0, Math.min(i + 1, results.length - 1)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              keyboardNavigatingRef.current = true;
              setActiveIdx((i) => Math.max(0, Math.min(i - 1, results.length - 1)));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (isPrefixCommand) {
                runPrefixAction();
                return;
              }
              if (hasRetryOption) {
                retrySearch();
                return;
              }
              if (results[activeIdx]) {
                if (e.shiftKey) mentionFile(results[activeIdx]);
                else openFile(results[activeIdx]);
              }
            }
          }}
          placeholder={locale === "en-US"
            ? "Search files, or type > commands, @ symbols, # workspace symbols, : line"
            : "搜索文件，或输入 > 命令、@ 符号、# 项目符号、: 行号"}
        />
        <button type="button" className="mc-icon-button mc-icon-button-compact" onClick={close} title={tr("关闭快速打开")} aria-label={tr("关闭快速打开")} style={{ width: 28, height: 28, flexShrink: 0, marginRight: 10 }}>
          <X size={16} />
        </button>
        </div>
        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {storeLoading
            ? tr("正在搜索…")
            : isPrefixCommand
              ? (locale === "en-US" ? "1 command action available" : "共 1 条快捷操作")
              : results.length === 0
                ? (searchError || (locale === "en-US" ? "No matching files" : "没有匹配文件"))
                : (locale === "en-US"
                  ? `${results.length} ${results.length === 1 ? "file" : "files"} available`
                  : `共 ${results.length} 个匹配文件`)}
        </div>
        <div ref={resultsRef} id="quick-open-results" className="quick-open-results" role="listbox"
          onMouseMove={(event) => { handlePointerMoveOnList(event.clientX, event.clientY); }}>
          {isPrefixCommand && (() => {
            const activeTabPath = useAppStore.getState().activeTabPath;
            const title = parsed.kind === "command"
              ? tr("切换到命令面板")
              : parsed.kind === "fileSymbol"
                ? tr("跳转到当前文件符号")
                : parsed.kind === "projectSymbol"
                  ? tr("搜索项目符号")
                  : parsed.column
                    ? tr("跳转到第 {v0} 行，第 {v1} 列", { v0: parsed.line, v1: parsed.column })
                    : tr("跳转到第 {v0} 行", { v0: parsed.line });
            const detail = parsed.kind === "gotoLine"
              ? (activeTabPath || tr("当前没有打开的文件"))
              : (parsed.filter || tr("支持 > 命令、@ 文件符号、# 项目符号、:行号"));
            const disabled = parsed.kind === "gotoLine" && !activeTabPath;
            return (
              <button
                id="qo-0"
                className="quick-open-option"
                role="option"
                type="button"
                tabIndex={-1}
                disabled={disabled}
                aria-selected="true"
                onClick={runPrefixAction}
              >
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span className="quick-open-option-name">{title}</span>
                  <span className="quick-open-option-path">{detail}</span>
                </span>
              </button>
            );
          })()}
          {storeLoading && (
            <div className="quick-open-state">
              {tr("正在搜索…")}</div>
          )}
          {!storeLoading && showingOpenTabs && results.length === 0 && (
            <div className="quick-open-state">
              {tr("输入关键词搜索工作区文件。")}</div>
          )}
          {!storeLoading && !showingOpenTabs && !isPrefixCommand && results.length === 0 && (
            searchError ? (
              <>
                <div className="quick-open-state" role="alert">
                  {searchError}
                </div>
                <button
                  id="qo-retry"
                  className="quick-open-option quick-open-retry-option"
                  role="option"
                  type="button"
                  tabIndex={-1}
                  aria-selected="true"
                  onClick={retrySearch}
                >
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span className="quick-open-option-name">{tr("重试搜索")}</span>
                    <span className="quick-open-option-path">{tr("按 Enter 或点击重新搜索")}</span>
                  </span>
                </button>
              </>
            ) : (
              <div className="quick-open-state">
                {emptyMessage}
              </div>
            )
          )}
          {results.map((file, i) => (
            <Fragment key={`${file.section ?? "search"}:${file.path}`}>
              {!storeLoading && showingOpenTabs && file.section && (i === 0 || results[i - 1]?.section !== file.section) && (
                <div aria-hidden="true" className="quick-open-group">
                  {file.section === "open" ? tr("打开的文件") : tr("最近关闭")}
                </div>
              )}
              <button
                id={`qo-${i}`}
                className="quick-open-option"
                role="option"
                type="button"
                tabIndex={-1}
                aria-selected={i === activeIdx}
                onClick={() => openFile(file)}
                onMouseMove={(event) => {
                  if (handlePointerMoveOnList(event.clientX, event.clientY) || !keyboardNavigatingRef.current) setActiveIdx(i);
                }}
                onMouseEnter={(event) => {
                  const previous = lastPointerRef.current;
                  const movedFromKnown = previous !== null && (event.clientX !== previous.x || event.clientY !== previous.y);
                  if (keyboardNavigatingRef.current && !movedFromKnown) return;
                  lastPointerRef.current = { x: event.clientX, y: event.clientY };
                  keyboardNavigatingRef.current = false;
                  setActiveIdx(i);
                }}
              >
                {fileIcon(file.path, { size: 18, className: "quick-open-file-icon" })}
                <span title={file.path} style={{ flex: 1, minWidth: 0 }}>
                  <span className="quick-open-option-name">{file.name}</span>
                  <span className="quick-open-option-path">
                    {file.path}
                  </span>
                </span>
              </button>
            </Fragment>
          ))}
        </div>
        <div
          aria-hidden="true"
          className="quick-open-footer"
        >
          <span><kbd className="mc-kbd">↑↓</kbd> {tr("导航")}</span>
          <span><kbd className="mc-kbd">↵</kbd> {tr("打开")}</span>
          <span><kbd className="mc-kbd">⇧↵</kbd> {tr("添加到上下文")}</span>
          <span><kbd className="mc-kbd">Esc</kbd> {tr("关闭")}</span>
        </div>
      </div>
    </div>
  );
};
