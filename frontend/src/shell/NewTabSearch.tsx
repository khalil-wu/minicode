import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import { Search, Globe2, LoaderCircle } from "../lib/icons";
import { FileTreeIcon } from "../lib/file-tree-icons";
import { classifyBrowserInput, parseHttpUrl, parseLocalFileUrl } from "../lib/network-target";
import { registerAddressBarFocusHandler } from "../chat/open-web-in-browser";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { useAppStore } from "../stores";
import { fsSearchFiles, isDesktop } from "../desktop/runtime";
import { searchWorkspaceFiles } from "../protocol/workspace";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { isImeComposingEvent } from "../hooks/useFocusTrap";

export interface NewTabSearchFile { path: string; name: string }
export interface NewTabSearchOpenTab { id: string; title: string; icon?: ReactNode }
export interface NewTabSearchAction { id: string; title: string; icon?: ReactNode }

type SuggestionKind = "file" | "url" | "tab" | "action" | "search";
type Suggestion = {
  id: string;
  kind: SuggestionKind;
  title: string;
  icon?: ReactNode;
  ariaLabel?: string;
  trailing?: string;
  file?: NewTabSearchFile;
  url?: string;
  tabId?: string;
  actionId?: string;
};
type MatchKind = "exact" | "prefix" | "substring";
const MATCH_RANK: Record<MatchKind, number> = { exact: 0, prefix: 1, substring: 2 };
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** Codex 219529 eLmW.H: the workspace provider requires a word-boundary match (Intl.Segmenter). */
function hasWordBoundaryMatch(title: string, query: string, locale: string): boolean {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter(locale, { granularity: "word" });
    for (const segment of segmenter.segment(title)) {
      if (segment.isWordLike && title.startsWith(query, segment.index)) return true;
    }
    return false;
  }
  return true;
}

function matchSuggestionTitle(title: string, query: string, locale: string): MatchKind | null {
  const loweredTitle = title.toLocaleLowerCase(locale);
  const loweredQuery = query.toLocaleLowerCase(locale);
  if (!loweredQuery || !loweredTitle.includes(loweredQuery)) return null;
  if (!hasWordBoundaryMatch(loweredTitle, loweredQuery, locale)) return null;
  return loweredTitle === loweredQuery ? "exact" : loweredTitle.startsWith(loweredQuery) ? "prefix" : "substring";
}

/** Codex's new-tab address field uses the workspace file and browser owners. */
export function NewTabSearch({ active, onOpenFile, onOpenUrl, openTabs = [], onSwitchTab, actions = [], onSelectAction }: {
  active: boolean;
  onOpenFile: (file: NewTabSearchFile) => void;
  onOpenUrl: (url: string) => void;
  openTabs?: readonly NewTabSearchOpenTab[];
  onSwitchTab?: (id: string) => void;
  actions?: readonly NewTabSearchAction[];
  onSelectAction?: (id: string) => void;
}) {
  const { t, locale, formatMessage } = useI18n();
  const workspaceRoot = useAppStore(state => state.workingDirectory);
  const conversationId = useAppStore(state => state.conversationId);
  const pendingOwner = useAppStore(state => state.pendingConversationSwitchId);
  const filesEnabled = useAppStore(state => capabilityFeatureEnabled(state.runtimeCapabilities, "global_search", true));
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState(false);
  const [selection, setSelection] = useState(-1);
  const [response, setResponse] = useState<{ query: string; workspaceRoot: string; conversationId: string | null; files: NewTabSearchFile[] }>({ query: "", workspaceRoot: "", conversationId: null, files: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const requestedQuery = query.trim();
  const classified = classifyBrowserInput(requestedQuery);
  const explicitUrl = parseHttpUrl(requestedQuery) ?? parseLocalFileUrl(requestedQuery);
  const url = explicitUrl ?? (classified?.kind === "url" ? parseHttpUrl(classified.url) : null);
  const files = requestedQuery ? response.query === requestedQuery && response.conversationId === conversationId
    && workspaceRootsEqual(response.workspaceRoot, workspaceRoot) ? response.files : [] : [];
  const urlLikeQuery = URL_SCHEME.test(requestedQuery) || requestedQuery.toLocaleLowerCase(locale).startsWith("www.");
  const localQuery = requestedQuery && !explicitUrl && !urlLikeQuery ? requestedQuery : "";
  const localSuggestions: Array<{ suggestion: Suggestion; rank: number; existing: number; order: number }> = [];
  if (localQuery) {
    let order = 0;
    for (const tab of openTabs) {
      const match = matchSuggestionTitle(tab.title, localQuery, locale);
      if (!match) continue;
      localSuggestions.push({
        suggestion: {
          id: `tab:${tab.id}`, kind: "tab", title: tab.title,
          icon: tab.icon ?? <FileTreeIcon name={tab.title} size={16} />,
          trailing: formatMessage({ id: "thread.browser.switchToTab" }),
          ariaLabel: formatMessage({ id: "thread.browser.switchToNamedTab" }, { title: tab.title }),
          tabId: tab.id,
        },
        rank: MATCH_RANK[match], existing: 0, order: order++,
      });
    }
    for (const action of actions) {
      const match = matchSuggestionTitle(action.title, localQuery, locale);
      if (!match) continue;
      localSuggestions.push({
        suggestion: {
          id: `action:${action.id}`, kind: "action", title: action.title, icon: action.icon,
          actionId: action.id,
        },
        rank: MATCH_RANK[match], existing: 1, order: order++,
      });
    }
    localSuggestions.sort((left, right) => left.rank - right.rank || left.existing - right.existing || left.order - right.order);
  }
  const suggestions: Suggestion[] = [
    ...localSuggestions.map(item => item.suggestion),
    ...files.map(file => ({ id: file.path, kind: "file" as const, title: file.name, file, icon: <FileTreeIcon name={file.name} size={16} /> })),
    ...(url ? [{ id: url.href, kind: "url" as const, title: url.href, url: url.href, icon: <Globe2 size={16} /> }] : []),
    ...(classified?.kind === "search" ? [{
      id: `search:${requestedQuery}`, kind: "search" as const, title: formatMessage({ id: "thread.browser.searchForQuery" }, { query: requestedQuery }),
      url: classified.url, icon: <Search size={16} />,
    }] : []),
  ];
  if (explicitUrl && suggestions.length > 1) {
    const urlIndex = suggestions.findIndex(suggestion => suggestion.kind === "url");
    if (urlIndex > 0) suggestions.unshift(...suggestions.splice(urlIndex, 1));
  }
  const expanded = active && focused && !pendingOwner && (suggestions.length > 0 || loading || Boolean(error));
  const ownsSearch = () => {
    const state = useAppStore.getState();
    return active && !state.pendingConversationSwitchId && state.conversationId === conversationId
      && workspaceRootsEqual(state.workingDirectory, workspaceRoot);
  };
  useEffect(() => {
    setQuery(""); setFocused(false); setSelection(-1); setError("");
  }, [workspaceRoot, conversationId, pendingOwner]);
  useEffect(() => {
    if (!active) {
      setFocused(false);
      return;
    }
    if (pendingOwner) return;
    input.current?.focus({ preventScroll: true });
  }, [active, pendingOwner]);
  useEffect(() => {
    if (!active) return;
    return registerAddressBarFocusHandler(() => {
      const element = input.current;
      if (!element || !ownsSearch() || useAppStore.getState().rightStackTab !== "newtab") return false;
      element.focus({ preventScroll: true });
      element.select();
      setFocused(true);
      return true;
    });
  }, [active, conversationId, workspaceRoot]);
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setSelection(-1); setError(""); setLoading(false);
    if (!active || !focused || pendingOwner || !filesEnabled || !requestedQuery || !workspaceRoot || explicitUrl) return;
    setLoading(true);
    const timer = window.setTimeout(() => {
      const request = isDesktop()
        ? fsSearchFiles(workspaceRoot, requestedQuery, 8, "file", controller.signal)
        : searchWorkspaceFiles(workspaceRoot, requestedQuery, 8, "file", undefined, controller.signal);
      request.then(files => {
        if (!cancelled && ownsSearch()) { setResponse({ query: requestedQuery, workspaceRoot, conversationId, files }); setLoading(false); }
      }).catch(reason => {
        if (!cancelled && ownsSearch()) {
          setError(reason instanceof Error ? reason.message : t("文件搜索失败，请重试。")); setLoading(false);
        }
      });
    }, 150);
    return () => { cancelled = true; window.clearTimeout(timer); controller.abort(); };
  }, [active, focused, pendingOwner, filesEnabled, requestedQuery, workspaceRoot, conversationId, Boolean(explicitUrl), t]);
  const accept = (index: number) => {
    const suggestion = suggestions[index];
    if (!suggestion || !ownsSearch()) return;
    setFocused(false);
    if (suggestion.kind === "file" && suggestion.file) onOpenFile(suggestion.file);
    else if (suggestion.kind === "tab" && suggestion.tabId) onSwitchTab?.(suggestion.tabId);
    else if (suggestion.kind === "action" && suggestion.actionId) onSelectAction?.(suggestion.actionId);
    else if (suggestion.url) onOpenUrl(suggestion.url);
  };
  const commitQuery = () => {
    if (!ownsSearch()) return;
    if (selection >= 0 && suggestions[selection]) {
      accept(selection);
      return;
    }
    if (url) {
      setFocused(false);
      onOpenUrl(url.href);
      return;
    }
    if (classified?.kind === "search") {
      setFocused(false);
      onOpenUrl(classified.url);
    }
  };
  const searchPlaceholder = t("搜索文件或输入网址");
  return <div className="mc-new-tab-search" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
  }}>
    <div className="mc-new-tab-search-field" data-editing={focused || undefined}
      onClick={() => input.current?.focus({ preventScroll: true })}>
      <div className="mc-new-tab-search-inner">
        <Search size={16} className="mc-new-tab-search-icon" aria-hidden="true" />
        <div className="mc-new-tab-search-input-wrap">
          <input ref={input} type="text" role="combobox" autoComplete="off" spellCheck={false}
            aria-label={searchPlaceholder} placeholder={searchPlaceholder}
            aria-autocomplete="list" aria-expanded={expanded} aria-controls={expanded ? listId : undefined}
            aria-activedescendant={expanded && selection >= 0 && suggestions[selection] ? `${listId}-${selection}` : undefined}
            value={query} onFocus={() => setFocused(true)} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (isImeComposingEvent(event)) {
                if (event.key === "Escape") event.stopPropagation();
                return;
              }
              if (event.defaultPrevented) return;
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setFocused(false); input.current?.blur(); }
              else if (event.key === "Enter") { event.preventDefault(); commitQuery(); }
              else if (expanded && suggestions.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                setSelection(current => event.key === "ArrowDown"
                  ? (current < 0 ? 0 : (current + 1) % suggestions.length)
                  : (current < 0 ? suggestions.length - 1 : (current - 1 + suggestions.length) % suggestions.length));
              }
            }} />
        </div>
      </div>
    </div>
    {expanded && <div id={listId} role="listbox" className="mc-new-tab-search-results" aria-label={t("文件")}>
      {suggestions.map((suggestion, index) => <button key={suggestion.id} id={`${listId}-${index}`} type="button"
        role="option" aria-selected={selection === index} aria-label={suggestion.ariaLabel}
        onMouseDown={event => event.preventDefault()}
        onPointerMove={() => setSelection(index)} onClick={() => accept(index)}>
        {suggestion.icon ?? (suggestion.kind === "file" ? <FileTreeIcon name={suggestion.title} size={16} /> : <Globe2 size={16} />)}
        <span className="mc-new-tab-search-label">{suggestion.title}</span>
        {suggestion.trailing && <span className="mc-new-tab-search-hint">{suggestion.trailing}</span>}
      </button>)}
      {loading && <span className="mc-new-tab-search-status" role="status"><LoaderCircle size={16} className="animate-spin" /></span>}
      {error && <span className="mc-new-tab-search-status" role="alert">{error}</span>}
    </div>}
  </div>;
}
