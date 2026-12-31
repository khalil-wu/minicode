import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useI18n } from "../i18n";
import { readLS, writeLS } from "../stores/shared-helpers";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { isInlineImageResourceUrl, withPreviewCacheBust } from "../lib/artifact-resource";
import { ContextMenu } from "../components/ContextMenu";
import { MoreHorizontal, ShortcutChecked, ShortcutUnchecked, Sliders } from "../lib/codex-source-icons";
import { GripVertical } from "../lib/icons";
import { threadMenuIcon } from "./sidebar-components";
import { FileTreeIcon } from "../lib/file-tree-icons";
import { NewTabSearch, type NewTabSearchAction, type NewTabSearchFile, type NewTabSearchOpenTab } from "./NewTabSearch";
import "./NewTabPage.css";

/** A right panel destination offered by the Codex "新标签页" page. */
export interface NewTabAction { id: string; title: string; icon: ReactNode; isDefaultShortcut?: boolean; keyboardShortcut?: string; menuOnly?: boolean; pluginInstalledAtMs?: number }
/** A file or image created in this chat, listed under Codex "在聊天中创建". */
export interface NewTabArtifact { artifactId: string; title: string; kind: string; mediaType?: string; url?: string; generated?: boolean }
/** Codex stores the full shortcut order plus the pinned subset (`workspace-new-tab-shortcut-orders`). */
export interface NewTabShortcutPrefs { order: string[]; pins: string[] }

const CLICKS_KEY = "minicode.newTab.clicks";
const PREFS_KEY = "minicode.newTab.pins";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// Codex 49173 TRnY.e: newly installed plugin badge stays visible for 14 days.
const NEW_PLUGIN_BADGE_MS = 12096e5;
// Codex default shortcut order (chat, review, terminal, then files); unknown actions follow.
const DEFAULT_ORDER = ["sidechat", "diff", "terminal", "files"];
const SHORTCUT_COUNT = 4;

function recentClicks(now: number): { id: string; at: number }[] {
  try {
    return (JSON.parse(readLS(CLICKS_KEY) ?? "[]") as { id: string; at: number }[]).filter(click => click.at > now - WEEK_MS);
  } catch {
    return [];
  }
}

/** Reads `{order, pins}`; a bare array from the earlier pins-only build migrates to `{order: [], pins}`. */
function readPrefs(): NewTabShortcutPrefs | null {
  try {
    const raw = JSON.parse(readLS(PREFS_KEY) ?? "null") as unknown;
    const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    if (Array.isArray(raw)) return { order: [], pins: ids(raw) };
    if (raw && typeof raw === "object") {
      const prefs = raw as { order?: unknown; pins?: unknown };
      return { order: ids(prefs.order), pins: ids(prefs.pins) };
    }
    return null;
  } catch {
    return null;
  }
}

function autoRanked(actions: NewTabAction[], now: number): NewTabAction[] {
  const counts = new Map<string, number>();
  for (const click of recentClicks(now)) counts.set(click.id, (counts.get(click.id) ?? 0) + 1);
  const rank = (action: NewTabAction) => action.isDefaultShortcut === false ? DEFAULT_ORDER.length + 1
    : DEFAULT_ORDER.includes(action.id) ? DEFAULT_ORDER.indexOf(action.id) : DEFAULT_ORDER.length;
  const seen = new Set<string>();
  return [...actions].filter(action => !action.menuOnly).sort((left, right) => (counts.get(right.id) ?? 0) - (counts.get(left.id) ?? 0) || rank(left) - rank(right))
    .filter(action => !seen.has(action.id) && seen.add(action.id));
}

/** Codex `orderedActions`: stored order first (mapped to actions), then every action by clicks/rank. */
export function newTabOrderedActions(actions: NewTabAction[], now: number, prefs: NewTabShortcutPrefs | null = null): NewTabAction[] {
  const byId = new Map(actions.filter(action => !action.menuOnly).map(action => [action.id, action]));
  const stored = (prefs?.order ?? []).flatMap(id => byId.get(id) ?? []);
  const seen = new Set(stored.map(action => action.id));
  return [...stored, ...autoRanked(actions, now).filter(action => !seen.has(action.id))];
}

/** Codex orders shortcuts by clicks in the last week, then by the default order; manual pins replace that choice. */
export function newTabShortcuts(actions: NewTabAction[], now: number, prefs: NewTabShortcutPrefs | null = null): NewTabAction[] {
  if (prefs) {
    const pinned = new Set(prefs.pins);
    return newTabOrderedActions(actions, now, prefs).filter(action => pinned.has(action.id));
  }
  return autoRanked(actions, now).slice(0, SHORTCUT_COUNT);
}

function nextRecentClickExpiry(now: number, prefs: NewTabShortcutPrefs | null, actions: NewTabAction[] = []): number {
  let nextExpiry = Infinity;
  if (prefs === null) {
    for (const click of recentClicks(now)) {
      const expiry = click.at + WEEK_MS;
      if (expiry > now && expiry < nextExpiry) nextExpiry = expiry;
    }
  }
  for (const action of actions) {
    if (typeof action.pluginInstalledAtMs !== "number") continue;
    const expiry = action.pluginInstalledAtMs + NEW_PLUGIN_BADGE_MS;
    if (expiry > now && expiry < nextExpiry) nextExpiry = expiry;
  }
  return nextExpiry;
}

function SortableShortcutCard({ action, pinned, onToggle, moveLabel }: {
  action: NewTabAction; pinned: boolean; onToggle: (id: string) => void; moveLabel: string;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: action.id });
  return <div ref={setNodeRef} className="mc-new-tab-sortable" data-dragging={isDragging || undefined}
    style={{ transform: CSS.Translate.toString(transform), transition }}>
    <button
      type="button"
      role="checkbox"
      aria-checked={pinned}
      aria-label={action.title}
      className="mc-new-tab-shortcut"
      onPointerDown={(event) => { listeners?.onPointerDown?.(event); }}
      onClick={() => onToggle(action.id)}
    >
      <span className="mc-new-tab-card">
        <span className="mc-new-tab-card-check" data-checked={pinned || undefined} aria-hidden="true">
          {pinned ? <ShortcutChecked size={16} /> : <ShortcutUnchecked size={16} />}
        </span>
        <span className="mc-new-tab-card-title">{action.title}</span>
      </span>
    </button>
    <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} aria-label={moveLabel}
      className="mc-new-tab-move"><GripVertical size={16} aria-hidden="true" /></button>
  </div>;
}

export function NewTabArtifactPreview({ artifact, compact = false }: { artifact: NewTabArtifact; compact?: boolean }) {
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useEffect(() => {
    setRetryAttempt(0);
    setFailedSrc(null);
  }, [artifact.artifactId, artifact.url]);

  const resolvedSrc = artifact.kind === "image" && artifact.url
    ? withPreviewCacheBust(artifact.url, retryAttempt)
    : "";

  if (!resolvedSrc || failedSrc === resolvedSrc) {
    return <FileTreeIcon name={artifact.title} size={compact ? 16 : 20} />;
  }

  return (
    <img
      src={resolvedSrc}
      alt=""
      referrerPolicy="no-referrer"
      width={compact ? 18 : undefined}
      height={compact ? 18 : undefined}
      onLoad={() => setFailedSrc(null)}
      onError={() => {
        if (retryAttempt < 1 && !isInlineImageResourceUrl(artifact.url)) {
          setRetryAttempt((attempt) => attempt + 1);
          return;
        }
        setFailedSrc(resolvedSrc);
      }}
    />
  );
}

export function NewTabPage({ actions, onSelect, artifacts = [], onOpenArtifact, active = true, onOpenFile, onOpenUrl,
  openTabs = [], onSwitchTab, searchActions, onSelectSearchAction }: {
  actions: NewTabAction[]; onSelect: (id: string) => void; artifacts?: NewTabArtifact[]; onOpenArtifact?: (artifact: NewTabArtifact) => void;
  active?: boolean; onOpenFile?: (file: NewTabSearchFile) => void; onOpenUrl?: (url: string) => void;
  openTabs?: readonly NewTabSearchOpenTab[]; onSwitchTab?: (id: string) => void;
  searchActions?: readonly NewTabSearchAction[]; onSelectSearchAction?: (id: string) => void;
}) {
  const { locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const [now, setNow] = useState(Date.now);
  const [prefs, setPrefs] = useState(readPrefs);
  const [customizing, setCustomizing] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const draggingRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const restoreTriggerFocusRef = useRef(false);
  const nextExpiry = nextRecentClickExpiry(now, prefs, actions);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const delay = Math.max(0, nextExpiry - Date.now());
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [nextExpiry, now]);
  useEffect(() => () => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
  }, []);
  const orderedActions = newTabOrderedActions(actions, now, prefs);
  const shortcuts = newTabShortcuts(actions, now, prefs);
  const pinned = new Set(prefs?.pins ?? shortcuts.map(action => action.id));
  const newPluginIds = new Set(
    actions
      .filter(action => typeof action.pluginInstalledAtMs === "number" && action.pluginInstalledAtMs + NEW_PLUGIN_BADGE_MS > now)
      .map(action => action.id),
  );
  const newPluginBadge = (
    <span className="mc-new-tab-new-badge" data-new-plugin-badge="true">
      <span className="mc-new-tab-sr-only">
        {formatMessage({ id: "threadWorkspace.newTab.newPluginBadge", defaultMessage: isEn ? "New" : "新" })}
      </span>
    </span>
  );
  const finishDrag = (suppressClick: boolean) => {
    if (suppressClick) {
      suppressNextClickRef.current = true;
      if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressNextClickRef.current = false;
        suppressClickTimerRef.current = null;
      }, 0);
    }
    draggingRef.current = false;
  };
  const exitCustomizing = (restoreFocus: boolean) => {
    draggingRef.current = false;
    restoreTriggerFocusRef.current = restoreFocus;
    setCustomizing(false);
  };
  useLayoutEffect(() => {
    if (!customizing && restoreTriggerFocusRef.current) {
      restoreTriggerFocusRef.current = false;
      trigger.current?.focus();
    }
  }, [customizing]);
  const savePrefs = (next: NewTabShortcutPrefs | null) => {
    if (next) writeLS(PREFS_KEY, JSON.stringify(next)); else localStorage.removeItem(PREFS_KEY);
    setPrefs(next);
  };
  const togglePin = (id: string) => {
    const next = new Set(pinned);
    if (next.has(id)) next.delete(id); else next.add(id);
    const order = orderedActions.map(action => action.id);
    savePrefs({ order, pins: order.filter(value => next.has(value)) });
  };
  const toggleCardPin = (id: string) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    togglePin(id);
  };
  const reorder = (order: string[]) => savePrefs({ order, pins: order.filter(value => pinned.has(value)) });
  const select = (action: NewTabAction) => {
    const at = Date.now();
    if (!action.menuOnly) {
      writeLS(CLICKS_KEY, JSON.stringify([...recentClicks(at), { id: action.id, at }]));
      setNow(at);
    }
    setMenu(null);
    onSelect(action.id);
  };
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = (event: DragEndEvent) => {
    finishDrag(draggingRef.current);
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const ids = orderedActions.map(action => action.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from >= 0 && to >= 0) reorder(arrayMove(ids, from, to));
  };
  const optionsLabel = formatMessage({ id: "threadWorkspace.newTab.shortcutOptions", defaultMessage: "More tools and shortcut options" });
  const customizeLabel = formatMessage({ id: "threadWorkspace.newTab.shortcuts.customize", defaultMessage: isEn ? "Customize" : "自定义" });
  const openHeadingLabel = formatMessage({ id: "threadWorkspace.newTab.shortcuts.heading", defaultMessage: isEn ? "Open" : "打开" });
  const doneLabel = formatMessage({ id: "threadWorkspace.newTab.shortcuts.done", defaultMessage: isEn ? "Done" : "完成" });
  const createdHeadingLabel = formatMessage({ id: "threadWorkspace.newTab.createdInChat.heading", defaultMessage: isEn ? "Suggested" : "在聊天中创建" });
  const generatedImageLabel = formatMessage({ id: "threadWorkspace.newTab.artifact.generatedImage", defaultMessage: isEn ? "Generated image" : "生成的图像" });
  const resetLabel = formatMessage({ id: "threadWorkspace.newTab.resetShortcuts", defaultMessage: isEn ? "Reset to default" : "恢复默认" });
  return <div className="mc-new-tab-page" data-new-tab-scroll-root>
    <div className="mc-new-tab-content">
      {onOpenFile && onOpenUrl && <NewTabSearch active={active} onOpenFile={onOpenFile} onOpenUrl={onOpenUrl}
        openTabs={openTabs} onSwitchTab={onSwitchTab}
        actions={searchActions ?? actions.filter(action => !action.menuOnly).map(({ id, title, icon }) => ({ id, title, icon }))}
        onSelectAction={id => {
          if (onSelectSearchAction) { onSelectSearchAction(id); return; }
          const action = actions.find(candidate => candidate.id === id);
          if (action) select(action); else onSelect(id);
        }} />}
      <section
        className="mc-new-tab-section"
        aria-labelledby="mc-new-tab-open"
        role={customizing ? "dialog" : undefined}
        onKeyDown={(event) => {
          if (!customizing) return;
          if (isImeComposingEvent(event)) {
            if (event.key === "Escape") event.stopPropagation();
            return;
          }
          if (event.defaultPrevented || event.key !== "Escape") return;
          if (draggingRef.current || (event.target instanceof Element && event.target.closest('[aria-pressed="true"]'))) return;
          event.preventDefault();
          event.stopPropagation();
          exitCustomizing(true);
        }}
      >
        <div className="mc-new-tab-section-header">
          <h3 id="mc-new-tab-open" className="mc-new-tab-heading">{customizing ? customizeLabel : openHeadingLabel}</h3>
          {customizing
            ? <button type="button" className="btn-ghost mc-new-tab-done" onClick={() => exitCustomizing(true)}>{doneLabel}</button>
            : <button ref={trigger} type="button" className="btn-ghost mc-icon-button" aria-label={optionsLabel} title={optionsLabel}
              aria-haspopup="menu" aria-expanded={Boolean(menu)} onClick={() => {
                const bounds = trigger.current!.getBoundingClientRect();
                setMenu(menu ? null : { x: bounds.right - 240, y: bounds.bottom + 4 });
              }}><MoreHorizontal size={16} aria-hidden="true" /></button>}
        </div>
        {customizing ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={() => { draggingRef.current = true; }}
            onDragCancel={() => { finishDrag(draggingRef.current); }}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={orderedActions.map(action => action.id)} strategy={rectSortingStrategy}>
              <div className="mc-new-tab-grid">
                {orderedActions.map(action => <SortableShortcutCard key={action.id} action={action}
                  pinned={pinned.has(action.id)} onToggle={toggleCardPin}
                  moveLabel={formatMessage({ id: "threadWorkspace.newTab.moveShortcut", defaultMessage: "Move {shortcut}" }, { shortcut: action.title })} />)}
              </div>
            </SortableContext>
          </DndContext>
        ) : (
          <div className="mc-new-tab-grid">
            {shortcuts.map(action => <button key={action.id} type="button" className="mc-new-tab-shortcut"
              title={action.title} onClick={() => select(action)}>
              <span className="mc-new-tab-card">
                <span className="mc-new-tab-card-icon" aria-hidden="true">{action.icon}</span>
                <span className="mc-new-tab-card-title">{action.title}</span>
              </span>
            </button>)}
          </div>
        )}
      </section>
      {artifacts.length > 0 && <section className="mc-new-tab-section" aria-labelledby="mc-new-tab-created">
        <h3 id="mc-new-tab-created" className="mc-new-tab-heading">{createdHeadingLabel}</h3>
        <div className="mc-new-tab-artifacts">
          {artifacts.map(artifact => <button key={artifact.artifactId} type="button" className="mc-new-tab-artifact" title={artifact.title}
            onClick={() => onOpenArtifact?.(artifact)}>
            <span className="mc-new-tab-artifact-preview" aria-hidden="true">
              <NewTabArtifactPreview artifact={artifact} />
            </span>
            <span className="mc-new-tab-artifact-caption">
              <span className="mc-new-tab-artifact-title">{artifact.title}</span>
              <span className="mc-new-tab-artifact-type">{artifact.generated ? generatedImageLabel : formatMessage({
                id: "threadWorkspace.newTab.artifact.fileType",
                defaultMessage: isEn
                  ? "{fileType, select, artifactDocument {Document} document {Document} image {Image} pdf {PDF} presentation {Presentation} spreadsheet {Spreadsheet} website {Website} other {File}}"
                  : "{fileType, select, artifactDocument {文档} document {文档} image {图像} pdf {PDF} presentation {演示文稿} spreadsheet {电子表格} website {网站} other {文件}}",
              }, { fileType: artifact.kind === "image" ? "image" : "file" })}</span>
            </span>
          </button>)}
        </div>
      </section>}
    </div>
    {menu && <ContextMenu position={menu} anchor={trigger.current!} align="end" ariaLabel={optionsLabel} returnFocusTo={trigger.current!}
      className="mc-new-tab-menu" style={{ width: 288 }} loopTab
      onClose={() => setMenu(null)} items={[
        ...actions.map(action => ({ label: action.title, content: <span className="mc-new-tab-menu-row">
          <button type="button" className="mc-new-tab-menu-open" onClick={() => select(action)}>{action.icon}<span>{action.title}</span>
            {newPluginIds.has(action.id) && newPluginBadge}
            {action.keyboardShortcut && <span className="mc-new-tab-menu-shortcut" aria-hidden="true">{action.keyboardShortcut}</span>}
          </button>
          {!action.menuOnly && <button type="button" className="mc-new-tab-menu-pin" aria-label={formatMessage({
            id: pinned.has(action.id) ? "threadWorkspace.newTab.shortcuts.unpin" : "threadWorkspace.newTab.shortcuts.pin",
            defaultMessage: pinned.has(action.id) ? "Unpin {tool}" : "Pin {tool}",
          }, { tool: action.title })}
            aria-pressed={pinned.has(action.id)} onClick={() => togglePin(action.id)}>{threadMenuIcon(pinned.has(action.id) ? "pin-row-filled" : "pin-row")}</button>
          }
        </span> })),
        { label: "", separator: true },
        { label: customizeLabel, icon: <Sliders size={16} />, onClick: () => { setMenu(null); setCustomizing(true); } },
        { label: resetLabel, disabled: prefs === null && recentClicks(now).length === 0,
          onClick: () => { localStorage.removeItem(CLICKS_KEY); savePrefs(null); setMenu(null); setNow(Date.now()); } },
      ]} />}
  </div>;
}
