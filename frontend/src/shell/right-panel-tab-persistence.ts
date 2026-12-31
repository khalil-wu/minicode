import type { RightStackTab } from "../stores/types";

/** Per-scope right-panel workspace snapshot: open tabs, tab order, active tab and pinned routes. */
export const RIGHT_PANEL_TABS_STORAGE_KEY = "minicode:right-panel-tabs:v1";
/** Legacy pin-key list. Existing preferences and close confirmations keep using this key. */
export const RIGHT_PINNED_TABS_STORAGE_KEY = "minicode:right-pinned-tabs:v1";

export interface RightPanelPinnedTabRecord {
  key: string;
  panel: RightStackTab;
  nativeId?: string;
  title?: string;
  fileTabId?: string;
  path?: string;
  /** Owning right-panel scope key (`conversationId`, `home:<path>`, ...). */
  scope?: string;
  /** Codex UpVR tabKind: file | browser | terminal | sidechat | <panel id>. */
  tabKind?: string;
  /** Recoverable route for the source tab: file path, browser URL, or tab route key. */
  routePath?: string;
  routeSearch?: string;
  conversationId?: string | null;
  /** Cross-scope order in the sidebar pinned list. */
  order?: number;
  line?: number;
  column?: number;
}

export interface RightPanelScopeState {
  tabs: RightStackTab[];
  order: string[];
  active: RightStackTab | null;
  pins: RightPanelPinnedTabRecord[];
}

export type RightPanelTabsStore = Record<string, RightPanelScopeState>;

const STATIC_RIGHT_TABS = new Set<string>([
  "preview", "browser", "files", "terminal", "sidechat", "tasks", "diff", "plan",
  "goal", "subagents", "artifacts", "inspector", "diagnostics", "newtab",
]);

const RIGHT_TAB_PREFIXES = ["sources:", "mcp-app:", "automation:", "file:", "plan:"] as const;
const SHARED_TAB_PREFIXES = ["browser:", "terminal:", "sidechat:"] as const;

export function isRightStackTab(value: unknown): value is RightStackTab {
  return typeof value === "string"
    && (STATIC_RIGHT_TABS.has(value) || RIGHT_TAB_PREFIXES.some(prefix => value.startsWith(prefix)));
}

/** The right-panel panel that owns a shared strip key such as `browser:<id>` or `file:<id>`. */
export function panelForTabKey(key: string): RightStackTab | null {
  if (key.startsWith("browser:")) return "browser";
  if (key.startsWith("terminal:")) return "terminal";
  if (key.startsWith("sidechat:")) return "sidechat";
  return isRightStackTab(key) ? key : null;
}

export function nativeIdForTabKey(key: string): string | undefined {
  for (const prefix of SHARED_TAB_PREFIXES) {
    if (key.startsWith(prefix)) return key.slice(prefix.length) || undefined;
  }
  return undefined;
}

export function pinnedTabKind(panel: RightStackTab, key: string): string {
  if (key.startsWith("file:")) return "file";
  if (key.startsWith("browser:")) return "browser";
  if (key.startsWith("terminal:")) return "terminal";
  if (key.startsWith("sidechat:")) return "sidechat";
  return panel;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function sanitizePinnedTabRecord(value: unknown): RightPanelPinnedTabRecord | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<RightPanelPinnedTabRecord>;
  if (typeof raw.key !== "string" || !raw.key) return null;
  const panel = isRightStackTab(raw.panel) ? raw.panel : panelForTabKey(raw.key);
  if (!panel) return null;
  const record: RightPanelPinnedTabRecord = { key: raw.key, panel: panelForTabKey(raw.key) ?? panel };
  const nativeId = typeof raw.nativeId === "string" ? raw.nativeId : nativeIdForTabKey(raw.key);
  if (nativeId) record.nativeId = nativeId;
  if (typeof raw.title === "string" && raw.title) record.title = raw.title;
  if (typeof raw.scope === "string" && raw.scope) record.scope = raw.scope;
  if (typeof raw.tabKind === "string" && raw.tabKind) record.tabKind = raw.tabKind;
  if (typeof raw.routePath === "string" && raw.routePath) record.routePath = raw.routePath;
  if (typeof raw.routeSearch === "string" && raw.routeSearch) record.routeSearch = raw.routeSearch;
  if (typeof raw.conversationId === "string") record.conversationId = raw.conversationId || null;
  else if (raw.conversationId === null) record.conversationId = null;
  if (typeof raw.order === "number" && Number.isFinite(raw.order)) record.order = raw.order;
  if (typeof raw.line === "number" && Number.isFinite(raw.line)) record.line = raw.line;
  if (typeof raw.column === "number" && Number.isFinite(raw.column)) record.column = raw.column;
  if (raw.key.startsWith("file:")) {
    record.panel = raw.key as RightStackTab;
    record.fileTabId = typeof raw.fileTabId === "string" && raw.fileTabId ? raw.fileTabId : raw.key.slice(5);
    if (typeof raw.path === "string" && raw.path) record.path = raw.path;
  }
  return record;
}

export function sanitizeRightPanelScopeState(value: unknown): RightPanelScopeState | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<Record<keyof RightPanelScopeState, unknown>>;
  const tabs = Array.isArray(raw.tabs)
    ? [...new Set(raw.tabs.filter(isRightStackTab).map(tab => tab === "plan" ? "tasks" as const : tab))]
    : [];
  const order = isStringArray(raw.order) ? [...new Set(raw.order.filter(key => key.length > 0))] : [];
  const active = raw.active === "plan" ? "tasks" : isRightStackTab(raw.active) ? raw.active : null;
  const pins: RightPanelPinnedTabRecord[] = [];
  const seenPins = new Set<string>();
  if (Array.isArray(raw.pins)) {
    for (const item of raw.pins) {
      const record = sanitizePinnedTabRecord(item);
      if (!record || seenPins.has(record.key)) continue;
      seenPins.add(record.key);
      pins.push(record);
    }
  }
  return { tabs, order, active, pins };
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readLegacyPinnedTabKeys(): Record<string, string[]> {
  const store = storage();
  if (!store) return {};
  try {
    const raw = store.getItem(RIGHT_PINNED_TABS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string[]> = {};
    for (const [scope, keys] of Object.entries(parsed as Record<string, unknown>)) {
      if (isStringArray(keys)) result[scope] = [...new Set(keys)];
    }
    return result;
  } catch {
    return {};
  }
}

export function writeLegacyPinnedTabKeys(map: Record<string, string[]>): void {
  const store = storage();
  if (!store) return;
  try { store.setItem(RIGHT_PINNED_TABS_STORAGE_KEY, JSON.stringify(map)); } catch { /* ignore */ }
}

export function readRightPanelTabsStore(): RightPanelTabsStore {
  const store = storage();
  if (!store) return {};
  try {
    const raw = store.getItem(RIGHT_PANEL_TABS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: RightPanelTabsStore = {};
    for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
      const snapshot = sanitizeRightPanelScopeState(value);
      if (!snapshot) continue;
      // Older snapshots only stored pins per scope; backfill the owning scope
      // so the sidebar pinned list can reveal pins saved before this field existed.
      result[scope] = {
        ...snapshot,
        pins: snapshot.pins.map(pin => pin.scope ? pin : { ...pin, scope }),
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function readRightPanelScopeState(scope: string): RightPanelScopeState | undefined {
  return readRightPanelTabsStore()[scope];
}

export function writeRightPanelScopeState(scope: string, state: RightPanelScopeState): void {
  const store = storage();
  if (!store) return;
  const snapshot = sanitizeRightPanelScopeState(state);
  if (!snapshot) return;
  snapshot.pins = snapshot.pins.map(pin => ({ ...pin, scope }));
  try {
    const all = readRightPanelTabsStore();
    all[scope] = snapshot;
    store.setItem(RIGHT_PANEL_TABS_STORAGE_KEY, JSON.stringify(all));
  } catch { /* ignore */ }
}
