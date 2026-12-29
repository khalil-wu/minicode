import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { ActivityFilter } from "../lib/codex-source-icons";
import { ChevronDown, File, FolderOpen, Globe2, LoadingIndicator, MoreHorizontal, Pause, Play, Trash2, X } from "../lib/icons";
import {
  browserHistoryRemove, browserHistorySearch, desktop, isDesktop,
  type BrowserDownload, type BrowserHistoryVisit,
} from "../desktop/runtime";
import { openRightPanelFromSettings } from "../lib/settings-navigation";
import { openWebInBrowser } from "../chat/open-web-in-browser";
import { parseHttpUrl } from "../lib/network-target";
import { useAppStore } from "../stores";
import { ContextMenu } from "../components/ContextMenu";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import { pushToast } from "./ToastContainer";

type Navigation = {
  active: boolean;
  onBack: () => void;
  panelToolbar?: HTMLDivElement | null;
};
type VisitSource = "all" | "agent" | "other";
type LoadState = "pending" | "error" | "ready";

// 49173, webview.asar 560234.f01da82150.js CBcf.ex / eB both use sMZw.o(…, 200).
function useHistoryQuery() {
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    if (query === search) return;
    const timer = window.setTimeout(() => setSearch(query), 200);
    return () => window.clearTimeout(timer);
  }, [query, search]);
  return { query, setQuery, search };
}

function groupDays<T>(items: T[], timestamp: (item: T) => number) {
  const days = new Map<string, T[]>();
  for (const item of items) {
    const key = new Date(timestamp(item)).toDateString();
    const entries = days.get(key);
    if (entries) entries.push(item);
    else days.set(key, [item]);
  }
  return days;
}

function toggleDay(days: Set<string> | null, day: string, first?: string) {
  const next = new Set(days ?? (first ? [first] : []));
  if (next.has(day)) next.delete(day);
  else next.add(day);
  return next;
}

// 49173 T0yn.I → XYv8.u + fcHg.V. Browser always returns to browser-use.
// The arrows operate on the embedded settings page's own history.
export function BrowserSettingsToolbar({
  active, panelToolbar, onBack, current, backTestId, canGoBack = true, onForward, onBrowser = onBack, ancestor, searchTargetId,
}: Navigation & {
  current: string;
  backTestId?: string;
  canGoBack?: boolean;
  onForward?: () => void;
  onBrowser?: () => void;
  ancestor?: { label: string; onClick: () => void };
  searchTargetId?: string;
}) {
  const { t, formatMessage } = useI18n();
  if (!active) return null;
  const back = formatMessage({ id: "settings.browserUse.browserSettings.navigation.back" });
  const forward = formatMessage({ id: "settings.browserUse.browserSettings.navigation.forward" });
  const toolbar = <div className="settings-history-toolbar">
    <div className="settings-history-arrows">
      <button type="button" data-testid={backTestId} aria-label={back} title={back} disabled={!canGoBack} onClick={onBack}><SettingsSourceIcon icon="settingsBack" /></button>
      <button type="button" aria-label={forward} title={forward} disabled={!onForward} onClick={onForward}><SettingsSourceIcon icon="settingsBack" /></button>
    </div>
    <nav aria-label={formatMessage({ id: "toolbarBreadcrumb.label" })}>
      <button type="button" onClick={onBrowser}>{t("浏览器")}</button>
      <SettingsSourceIcon icon="browserCrumb" />
      {ancestor && <>
        <button type="button" onClick={ancestor.onClick}>{ancestor.label}</button>
        <SettingsSourceIcon icon="browserCrumb" />
      </>}
      <span aria-current="page">{searchTargetId
        ? <span id={searchTargetId} data-settings-search-entry={searchTargetId} tabIndex={-1}>{current}</span>
        : current}</span>
    </nav>
  </div>;
  return panelToolbar ? createPortal(toolbar, panelToolbar) : toolbar;
}

type HistoryPageProps = Navigation & ReturnType<typeof useHistoryQuery> & {
  kind: "download" | "browsing";
  source?: VisitSource;
  filter?: ReactNode;
  actions: ReactNode;
  loadState: LoadState;
  onRetry: () => void;
  empty: boolean;
  children: ReactNode;
};

function HistoryPage({
  kind, source, query, setQuery, search, loadState, onRetry, filter, actions, empty, children, ...navigation
}: HistoryPageProps) {
  const { formatMessage } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const downloads = kind === "download";
  const message = (name: string) => formatMessage({ id: `settings.browserUse.${kind}History.${name}` }, { source: source ?? "all" });
  const title = message("title");
  const searchLabel = message("search");
  const emptyKey = search.length > 0 ? "noResults" : downloads ? "empty" : "emptyBySource";
  return <section className={downloads ? "settings-browser-history settings-browser-download-history" : "settings-browser-history"} aria-label={title}>
    <BrowserSettingsToolbar {...navigation} current={message("breadcrumb.current")} />
    <header className="settings-page-heading">
      <div className="settings-page-heading-copy">
        <h1 id="browser-history-title">{title}</h1>
        {!downloads && <p data-settings-search-entry="browser-browsing-history" id="browser-browsing-history" tabIndex={-1}>
          {formatMessage({ id: "settings.browser.history.overview" })}
        </p>}
      </div>
    </header>
    <div className="settings-history-sticky">
      <div className="settings-search settings-history-query">
        <SettingsHotkeySourceIcon icon="search" size={18} />
        <input id={`browser-${kind}-history-search`} type="text" autoComplete="off" ref={input}
          aria-label={searchLabel} placeholder={searchLabel} value={query} onChange={event => setQuery(event.target.value)} />
        {query.length > 0 && <button type="button" className="settings-history-clear" aria-label={formatMessage({ id: "skills.pageSearchInput.clear" })}
          onClick={() => { input.current?.focus(); setQuery(""); }}><SettingsHotkeySourceIcon icon="clear" /></button>}
        {filter}
      </div>
    </div>
    <div className="settings-browser-history-section-heading">
      <h3>{message("allTime")}</h3>
      <div>{actions}</div>
    </div>
    {loadState === "pending" ? <div className="settings-history-loading" role="status"><LoadingIndicator size={16} />{message("loading")}</div>
      : loadState === "error" ? <div className="settings-row settings-history-retry" role="alert">
        <span>{message("loadError")}</span>
        <button type="button" className="settings-action-button" onClick={onRetry}>{message("retry")}</button>
      </div>
      : empty ? <div className="settings-history-empty">
        <SettingsSourceIcon icon={downloads ? "downloadHistory" : "browsingHistory"} size={32} />
        <div>{message(emptyKey)}</div>
        <p>{message(`${emptyKey}.description`)}</p>
      </div> : children}
  </section>;
}

export function BrowserHistorySettings({ onClear, ...navigation }: Navigation & { onClear: () => Promise<boolean> }) {
  const { t, locale, formatMessage } = useI18n();
  const { active } = navigation;
  const conversationId = useAppStore(state => state.conversationId);
  const pendingOwner = useAppStore(state => state.pendingConversationSwitchId);
  const [visits, setVisits] = useState<BrowserHistoryVisit[]>([]);
  const query = useHistoryQuery();
  const { search } = query;
  const [source, setSource] = useState<VisitSource>("all");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [loadState, setLoadState] = useState<LoadState>("pending");
  const [revision, setRevision] = useState(0);
  const [removing, setRemoving] = useState(false);
  const [clearingData, setClearingData] = useState(false);
  const clearTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreClearFocusRef = useRef(false);
  const [expandedDays, setExpandedDays] = useState<Set<string> | null>(null);
  const [collapsedMatches, setCollapsedMatches] = useState<Set<string> | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLButtonElement; gesture: "pointer" | "keyboard"; visit?: BrowserHistoryVisit } | null>(null);
  const message = (name: string, title?: string) => formatMessage({ id: `settings.browserUse.browsingHistory.${name}` }, { source, title: title ?? "" });
  const openMenu = (event: React.MouseEvent<HTMLButtonElement>, visit?: BrowserHistoryVisit) => {
    const anchor = event.currentTarget;
    const gesture = event.detail === 0 ? "keyboard" : "pointer";
    setMenu(current => current?.anchor === anchor ? null : { anchor, gesture, visit });
  };
  useEffect(() => {
    if (!clearingData && restoreClearFocusRef.current) {
      restoreClearFocusRef.current = false;
      clearTriggerRef.current?.focus();
    }
  }, [clearingData]);
  useEffect(() => {
    if (!active || pendingOwner || !isDesktop()) return;
    let mounted = true;
    setLoadState("pending");
    void browserHistorySearch({ text: search, source }).then(items => {
      if (!mounted) return;
      setVisits(items);
      setLoadState("ready");
    }).catch(() => { if (mounted) setLoadState("error"); });
    return () => { mounted = false; };
  }, [active, search, source, conversationId, pendingOwner, revision]);

  const reload = () => setRevision(current => current + 1);
  const removeEntries = async (ids: string[]) => {
    if (removing || !ids.length) return;
    setRemoving(true);
    try {
      await browserHistoryRemove(ids);
      setSelected(previous => {
        const next = new Set(previous);
        for (const id of ids) next.delete(id);
        return next;
      });
      reload();
    } catch {
      pushToast(message("actionError"), "error");
    } finally { setRemoving(false); }
  };
  const clear = async () => {
    if (clearingData) return;
    restoreClearFocusRef.current = document.activeElement === clearTriggerRef.current;
    setClearingData(true);
    try {
      if (await onClear()) {
        setSelected(new Set());
        reload();
      }
    } catch {
      pushToast(t("无法清除浏览数据"), "error");
    } finally { setClearingData(false); }
  };
  const groups = groupDays(visits, visit => visit.visitTime);
  const searching = search.trim().length > 0;
  const visibleSelected = visits.filter(visit => selected.has(visit.id)).map(visit => visit.id);
  const openVisit = (visit: BrowserHistoryVisit) => {
    if (openWebInBrowser(visit.url)) openRightPanelFromSettings("browser");
    else pushToast(t("请先选择一个对话，再打开内置浏览器页面。"), "error");
  };
  const filter = <button type="button" className="settings-browser-history-filter" disabled={removing}
    aria-label={message("sourceFilterWithValue")} aria-haspopup="menu" aria-expanded={Boolean(menu && !menu.visit)}
    onClick={event => openMenu(event)}>
    <ActivityFilter size={16} />
    {source !== "all" && <span>{message(`source.${source}`)}</span>}
  </button>;
  const actions = <>
    {loadState === "ready" && visibleSelected.length > 0 && <button type="button" className="settings-action-button"
      disabled={removing} onClick={() => void removeEntries(visibleSelected)}>{message("removeSelected")}</button>}
    <button ref={clearTriggerRef} type="button" className="settings-action-button" disabled={removing || clearingData || loadState !== "ready"}
      aria-busy={clearingData || undefined} onClick={() => void clear()}>{message("clearBrowsingData")}</button>
  </>;
  return <>
    <HistoryPage {...navigation} {...query} kind="browsing" source={source} filter={filter} actions={actions}
      setQuery={value => { query.setQuery(value); setCollapsedMatches(null); }}
      loadState={loadState} onRetry={reload} empty={groups.size === 0}>
      <div className="settings-browser-history-days">
        {[...groups].map(([day, entries], index) => {
          const expanded = searching ? !collapsedMatches?.has(day) : expandedDays?.has(day) ?? index === 0;
          const timestamp = entries[0].visitTime;
          const contentId = `browser-browsing-history-${timestamp}`;
          return <div key={day} className="settings-card settings-browser-history-day">
            <button type="button" className="settings-browser-history-day-toggle" aria-expanded={expanded}
              aria-controls={contentId} disabled={query.query !== search}
              onClick={() => {
                if (searching) setCollapsedMatches(current => toggleDay(current, day));
                else setExpandedDays(current => toggleDay(current, day, groups.keys().next().value));
              }}>
              <span>{new Date(timestamp).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" })}</span>
              <ChevronDown size={14} data-expanded={expanded} />
            </button>
            <div id={contentId} hidden={!expanded}>{entries.map(visit => {
              const url = parseHttpUrl(visit.url);
              const host = url?.hostname || visit.url;
              const title = visit.title || host;
              return <div key={visit.id} className="settings-row settings-browser-history-row">
                <div className="settings-browser-history-row-icons">
                  <input type="checkbox" disabled={removing} aria-label={message("selectPage", title)} checked={selected.has(visit.id)}
                    onChange={event => {
                      const checked = event.target.checked;
                      setSelected(current => {
                        const next = new Set(current);
                        if (checked) next.add(visit.id);
                        else next.delete(visit.id);
                        return next;
                      });
                    }} />
                  <Globe2 size={16} aria-hidden="true" />
                </div>
                <a className="settings-browser-history-page" href={url?.href} aria-label={message("openPage", title)}
                  aria-disabled={removing || !url} tabIndex={removing ? -1 : undefined}
                  onClick={event => { event.preventDefault(); if (!removing && url) openVisit(visit); }}>
                  <span>{title}</span><span>{host}</span>
                </a>
                <div className="settings-browser-history-row-trailing">
                  {visit.source === "agent" && <span className="settings-state-pill">{message("agentBadge")}</span>}
                  <time dateTime={new Date(visit.visitTime).toISOString()}>{new Date(visit.visitTime).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}</time>
                  <button type="button" disabled={removing} className="settings-browser-history-actions" aria-label={message("actions", title)}
                    aria-haspopup="menu" aria-expanded={menu?.visit?.id === visit.id} onClick={event => openMenu(event, visit)}>
                    <MoreHorizontal size={16} />
                  </button>
                </div>
              </div>;
            })}</div>
          </div>;
        })}
      </div>
    </HistoryPage>
    {menu && <ContextMenu key={menu.visit?.id ?? "source"} anchor={menu.anchor} align="end" compactDropdown={menu.gesture}
      className={menu.visit ? undefined : "settings-history-source-menu"}
      focusFirst={menu.gesture === "keyboard"} position={{ x: 0, y: 0 }} onClose={() => setMenu(null)} items={menu.visit ? [
        { label: message("open"), icon: <Globe2 size={15} />, onClick: () => openVisit(menu.visit!) },
        { label: message("remove"), icon: <Trash2 size={15} />, onClick: () => void removeEntries([menu.visit!.id]) },
      ] : (["all", "agent", "other"] as const).map(value => ({
        label: message(`source.${value}`), checkType: "radio", checked: source === value,
        leadingCheckIcon: <SettingsSourceIcon icon="radioCheck" size={18} />, iconWidth: 18,
        onClick: () => {
          if (value === source) return;
          setSource(value);
          setSelected(new Set());
          setExpandedDays(null);
          setCollapsedMatches(null);
        },
      }))} />}
  </>;
}

const isTerminal = (record: BrowserDownload) =>
  !record.canCancel && ["completed", "cancelled", "interrupted"].includes(record.state);

export function BrowserDownloadHistory(navigation: Navigation) {
  const { t, locale, formatMessage } = useI18n();
  const { active } = navigation;
  const [records, setRecords] = useState<BrowserDownload[]>([]);
  const query = useHistoryQuery();
  const { search } = query;
  const [loadState, setLoadState] = useState<LoadState>("pending");
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const [clearing, setClearing] = useState(false);
  const [expanded, setExpanded] = useState<{ keys: Set<string>; search: string } | null>(null);
  const message = (name: string, filename?: string) => formatMessage({ id: `settings.browserUse.downloadHistory.${name}` }, { filename: filename ?? "" });
  const platform = desktop()?.platformInfo?.platform;
  const revealLabel = formatMessage({ id: platform === "darwin" ? "downloads.popover.showInFinder" : platform === "win32" ? "downloads.popover.showInFileExplorer" : "downloads.popover.showInFileManager" });
  useEffect(() => {
    if (!active) return;
    const browser = desktop()!.embeddedBrowser;
    let acceptInitialRead = true;
    const apply = (items: BrowserDownload[]) => {
      setRecords(items);
      setLoadState("ready");
    };
    setLoadState("pending");
    const unsubscribe = browser.onDownloadsChanged(items => {
      acceptInitialRead = false;
      apply(items);
    });
    void browser.downloads().then(items => {
      if (acceptInitialRead) apply(items);
    }).catch(() => {
      if (acceptInitialRead) setLoadState("error");
    });
    return () => { acceptInitialRead = false; unsubscribe(); };
  }, [active, revision]);

  const act = async (action: "open" | "reveal" | "remove" | "pause" | "resume" | "cancel", id: string) => {
    if (pending.has(id)) return;
    setPending(current => new Set(current).add(id));
    try {
      const error = await desktop()!.embeddedBrowser.downloadAction({ action, id });
      if (error) pushToast(message("actionError"), "error");
    } catch {
      pushToast(message("actionError"), "error");
    } finally {
      setPending(current => { const next = new Set(current); next.delete(id); return next; });
    }
  };
  const clearAll = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      // The native manager clears historical records in one write and retains live items.
      const error = await desktop()!.embeddedBrowser.downloadAction({ action: "clear" });
      if (error) pushToast(message("clearError"), "error");
    } catch {
      pushToast(message("clearError"), "error");
    } finally { setClearing(false); }
  };
  const term = search.trim().toLocaleLowerCase();
  const matching = records.filter(record => `${record.filename} ${record.url}`.toLocaleLowerCase().includes(term))
    .sort((a, b) => b.startedAt - a.startedAt);
  const groups = groupDays(matching, record => record.startedAt);
  const actions = <button type="button" className="settings-action-button" aria-busy={clearing || undefined}
    disabled={clearing || loadState !== "ready" || !records.some(isTerminal)} onClick={() => void clearAll()}>
    {message("clearAll")}
  </button>;
  return <HistoryPage {...navigation} {...query} kind="download" actions={actions} loadState={loadState}
    onRetry={() => setRevision(current => current + 1)} empty={!matching.length}>
    <div className="settings-browser-history-days">{[...groups].map(([day, entries], index) => {
      const open = expanded?.search === search ? expanded.keys.has(day) : index === 0;
      const timestamp = entries[0].startedAt;
      const contentId = `browser-download-history-${timestamp}`;
      return <div className="settings-card settings-browser-history-day" key={day}>
        <button type="button" className="settings-browser-history-day-toggle" aria-expanded={open} aria-controls={contentId}
          onClick={() => setExpanded(current => ({
            search, keys: toggleDay(current?.search === search ? current.keys : null, day, groups.keys().next().value),
          }))}>
          <span>{new Date(timestamp).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" })}</span>
          <ChevronDown size={14} data-expanded={open} />
        </button>
        <div id={contentId} hidden={!open}>{entries.map(record => {
          const { id, filename, state, fileExists } = record;
          const busy = pending.has(id);
          const canOpen = state === "completed" && fileExists;
          const deleted = state === "completed" && !fileExists;
          const resume = state === "paused" && record.canResume;
          return <div className="settings-row settings-browser-download-row" key={id}>
            <File size={18} aria-hidden="true" />
            <button type="button" className="settings-browser-download-file" disabled={busy || !canOpen} title={record.path}
              aria-label={canOpen ? message("open", filename) : undefined} onClick={() => void act("open", id)}>
              <span data-deleted={deleted}>{filename}</span>
              {deleted && <small>{message("deleted")}</small>}
              {state !== "completed" && <small>{state === "progressing" ? `${record.receivedBytes} / ${record.totalBytes} ${t("字节")}`
                : state === "paused" ? t("已暂停") : state === "cancelled" ? t("已取消") : state === "interrupted" ? t("已中断") : state}</small>}
            </button>
            <time dateTime={new Date(record.startedAt).toISOString()}>{new Date(record.startedAt).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}</time>
            <div className="settings-browser-download-actions">
              {(record.canPause || resume) && <button type="button" className="settings-browser-history-actions" disabled={busy}
                aria-label={message(resume ? "resume" : "pause")} onClick={() => void act(resume ? "resume" : "pause", id)}>
                {resume ? <Play size={16} /> : <Pause size={16} />}
              </button>}
              {fileExists && <button type="button" className="settings-browser-history-actions" disabled={busy}
                aria-label={revealLabel} onClick={() => void act("reveal", id)}><FolderOpen size={16} /></button>}
              {(record.canCancel || isTerminal(record)) && <button type="button" className="settings-browser-history-actions" disabled={busy}
                aria-label={message(record.canCancel ? "cancel" : "remove")} onClick={() => void act(record.canCancel ? "cancel" : "remove", id)}>
                {busy ? <LoadingIndicator size={16} /> : <X size={16} />}
              </button>}
            </div>
          </div>;
        })}</div>
      </div>;
    })}</div>
  </HistoryPage>;
}
