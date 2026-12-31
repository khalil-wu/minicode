import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { desktop, type RemoteDesktopConnection } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { openSettings } from "../lib/settings-navigation";
import "./WorkLocationMenu.css";

// Local-only MDxK.ep → zx49.P/ACoE.m + ZgGf.Ab/ms + MDxK.er/ev port.
// Source artwork, locale indexes and CSS assets are recorded in NOTICE.source-work-location.
const laptopPath = "M12.6625 2.475c1.025 0 1.8625 0.8375 1.8625 1.8625v5.8125c0.5 0.0375 0.85 0.4625 0.85 0.9375v0.85c0 0.9625-0.75 1.8-1.7375 1.8h-11.2875c-0.9875 0-1.7375-0.8375-1.7375-1.8v-0.85c0-0.475 0.3625-0.9125 0.8625-0.9375v-5.8125c0-1.025 0.8375-1.8625 1.8625-1.8625h9.325zM1.6625 11.9375c0 0.4375 0.3375 0.75 0.6875 0.75h11.2875c0.3625 0 0.6875-0.3125 0.6875-0.75v-0.75h-12.6625v0.75zM3.3375 3.525c-0.45 0-0.8125 0.3625-0.8125 0.8125v5.8h10.95v-5.8c0-0.45-0.3625-0.8125-0.8125-0.8125h-9.325z";
const chevronPath = "M11.625 6.3c0.2125-0.2125 0.5375-0.2125 0.75 0 0.2 0.2 0.2 0.5375 0 0.7375l-3.7625 3.7625c-0.3375 0.3375-0.8875 0.3375-1.225 0l-3.7625-3.7625c-0.2-0.2-0.2-0.5375 0-0.7375 0.2125-0.2125 0.5375-0.2125 0.75 0l3.625 3.625 3.625-3.625z";
const checkPath = "M11.5625 4.0375c0.1625-0.2375 0.4875-0.3125 0.725-0.1375 0.25 0.1625 0.3 0.4875 0.1375 0.725l-4.8875 7.1875c-0.2375 0.35-0.7375 0.4-1.0375 0.1l-2.875-2.875c-0.2-0.2125-0.2-0.5375 0-0.75 0.2125-0.2 0.5375-0.2 0.75 0l2.55 2.5625 4.6375-6.8125z";
const searchPath = "M7.33057 1.98535C10.2484 1.98535 12.6136 4.3508 12.6138 7.26855C12.6138 8.58031 12.1346 9.77942 11.3433 10.7031L13.9897 13.3496C14.1655 13.5253 14.1655 13.8106 13.9897 13.9863C13.814 14.1621 13.5288 14.1621 13.353 13.9863L10.7017 11.335C9.78678 12.0942 8.61243 12.5518 7.33057 12.5518C4.41281 12.5516 2.04736 10.1864 2.04736 7.26855C2.04754 4.35091 4.41292 1.98553 7.33057 1.98535ZM7.33057 2.88574C4.90998 2.88592 2.94793 4.84796 2.94775 7.26855C2.94775 9.68929 4.90987 11.6522 7.33057 11.6523C9.75141 11.6523 11.7144 9.6894 11.7144 7.26855C11.7142 4.84786 9.75131 2.88574 7.33057 2.88574Z";

function LaptopArtwork({ primary = false }: { primary?: boolean }) {
  const path = <path d={laptopPath} fillRule="evenodd" clipRule="evenodd" fill="currentColor" />;
  return <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" xmlns="http://www.w3.org/2000/svg" data-source-icon="laptop-light-16">
    {primary ? <g transform="translate(0.005127 -0.105957)">{path}</g> : path}
  </svg>;
}

// Original scu5.useFocusGuards/createFocusGuard, owned only while this source
// menu content is mounted. The shared pair is never borrowed from other menus.
let focusGuardOwners = 0;
let focusGuards: { start: HTMLSpanElement; end: HTMLSpanElement } | null = null;
function createFocusGuard() {
  const guard = document.createElement("span");
  guard.setAttribute("data-radix-focus-guard", "");
  guard.tabIndex = 0;
  guard.style.outline = "none";
  guard.style.opacity = "0";
  guard.style.position = "fixed";
  guard.style.pointerEvents = "none";
  return guard;
}
function useSourceFocusGuards(open: boolean) {
  useEffect(() => {
    if (!open) return;
    focusGuards ??= { start: createFocusGuard(), end: createFocusGuard() };
    const { start, end } = focusGuards, first = document.body.firstElementChild;
    const container = first?.hasAttribute("data-radix-focus-start")
      && (start.parentElement === first || !first.matches('[inert], [aria-hidden="true"]')) ? first : document.body;
    if (container.firstElementChild !== start) container.prepend(start);
    if (document.body.lastElementChild !== end) document.body.insertAdjacentElement("beforeend", end);
    focusGuardOwners++;
    return () => {
      if (focusGuardOwners === 1) { focusGuards?.start.remove(); focusGuards?.end.remove(); focusGuards = null; }
      focusGuardOwners = Math.max(0, focusGuardOwners - 1);
    };
  }, [open]);
}

type MenuPosition = { left: number; top: number; maxWidth: number; maxHeight: number; side: "top" | "bottom" };
export interface WorkLocationMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLocalSelected: () => void;
}

export function WorkLocationMenu({ open, onOpenChange, onLocalSelected }: WorkLocationMenuProps) {
  const { locale, formatMessage } = useI18n();
  // Exact zh-CN values from the original locale key/value arrays; other locales use
  // MiniCode's existing source-catalog loader and original English defaults.
  const message = (id: string, defaultMessage: string, chinese: string) => locale === "zh-CN"
    ? chinese : formatMessage({ id, defaultMessage });
  const label = message("composer.newTask.location", "Location", "位置");
  const local = message("composer.newTask.thisComputer", "This computer", "此计算机");
  const searchLabel = message("composer.newTask.searchLocations", "Search locations", "搜索位置");
  const placeholder = message("composer.newTask.searchCloudPlaceholder", "Work in", "工作位置");
  const workViaSsh = message("composer.newTask.workViaSsh", "Work via SSH", "通过 SSH 工作");
  const remoteGroup = message("composer.newTask.remoteGroup", "Remote", "远程");
  const sshGroup = message("composer.newTask.sshGroup", "SSH", "SSH");
  const manageSsh = message("composer.newTask.manageSsh", "Manage", "管理");
  const noMatchingSshHosts = message("composer.newTask.noMatchingSshHosts", "No matching SSH hosts", "未找到匹配的 SSH 主机");
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const triggerId = useId(), menuId = useId(), valueId = useId();
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [localTabStop, setLocalTabStop] = useState(false);
  const [connections, setConnections] = useState<RemoteDesktopConnection[]>([]);
  const fixedSearchSpace = query.trim() !== "";
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matchesLocal = local.toLocaleLowerCase().includes(normalizedQuery);
  const matchesWorkViaSsh = workViaSsh.toLocaleLowerCase().includes(normalizedQuery);
  const visibleConnections = connections.filter((connection) => {
    if (!normalizedQuery) return true;
    return `${connection.displayName} ${connection.kind} ${connection.alias || ""} ${connection.sshHost || ""} ${connection.distribution || ""}`
      .toLocaleLowerCase().includes(normalizedQuery);
  });
  useEffect(() => {
    if (!open) return;
    const api = desktop()?.connections;
    if (!api) { setConnections([]); return; }
    let active = true;
    void api.list().then((items) => { if (active && Array.isArray(items)) setConnections(items); }).catch(() => {});
    const unsubscribe = api.onChanged?.((items) => { if (active && Array.isArray(items)) setConnections(items); });
    return () => { active = false; unsubscribe?.(); };
  }, [open]);
  const close = (restoreFocus = true) => {
    setQuery("");
    onOpenChange(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  };
  const changeOpen = (next: boolean) => { setQuery(""); onOpenChange(next); };
  const selectLocal = () => { onLocalSelected(); close(); };

  useSourceFocusGuards(open);
  useEffect(() => { if (!open) { setQuery(""); setPosition(null); setLocalTabStop(false); } }, [open]);
  useEffect(() => { if (!matchesLocal) setLocalTabStop(false); }, [matchesLocal]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!trigger.current || !menu.current) return;
      const rect = trigger.current.getBoundingClientRect(), viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? window.innerWidth, height = viewport?.height ?? window.innerHeight;
      // ZgGf.Ab → nzx4: start alignment, 5px side offset, 6px collisions,
      // menu m-px, workspace min-width 260px and wide max-width container-sm.
      const maxWidth = Math.max(0, Math.min(384, width - 16));
      const menuWidth = Math.min(maxWidth, Math.max(260, menu.current.offsetWidth));
      const contentHeight = Math.max(menu.current.getBoundingClientRect().height, menu.current.scrollHeight);
      const above = rect.top - top - 12, below = top + height - rect.bottom - 12;
      const preferred = trigger.current.closest<HTMLElement>("[data-dropdown-overlay-side]")?.dataset.dropdownOverlaySide;
      let opensAbove = preferred === "top";
      if ((opensAbove ? above : below) < contentHeight && (opensAbove ? below : above) > (opensAbove ? above : below)) opensAbove = !opensAbove;
      const maxHeight = Math.max(0, Math.min(height - 16, opensAbove ? above : below));
      const menuHeight = Math.min(contentHeight, maxHeight);
      const next: MenuPosition = {
        left: Math.max(left + 6, Math.min(rect.left + 1, left + width - menuWidth - 6)),
        top: opensAbove ? rect.top - menuHeight - 5 : rect.bottom + 5,
        maxWidth, maxHeight, side: opensAbove ? "top" : "bottom",
      };
      setPosition(current => current && Object.keys(next).every(key => current[key as keyof MenuPosition] === next[key as keyof MenuPosition]) ? current : next);
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(trigger.current!); observer?.observe(menu.current!);
    const scroll = (event: Event) => { if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) place(); };
    window.addEventListener("resize", place); window.addEventListener("scroll", scroll, true);
    window.visualViewport?.addEventListener("resize", place); window.visualViewport?.addEventListener("scroll", place);
    return () => {
      observer?.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", scroll, true);
      window.visualViewport?.removeEventListener("resize", place); window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [open, fixedSearchSpace]);
  useLayoutEffect(() => { if (open && position) input.current?.focus({ preventScroll: true }); }, [open, position !== null]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !trigger.current?.contains(event.target) && !menu.current?.contains(event.target)) close(false);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
    };
    // uuyO.MenuRootContentNonModal → QEJB.useFocusOutside: native Tab from
    // the search input leaves this untrapped menu and dismisses without moving
    // focus back from the source guard or another outside control.
    const focusOutside = (event: FocusEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) close(false);
    };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape, true);
    document.addEventListener("focusin", focusOutside);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape, true); document.removeEventListener("focusin", focusOutside); };
  }, [open, onOpenChange]);

  const searchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // ZgGf.er and ms.SearchInput: stop propagation, select-all, then first/last
    // eligible item after the search input (both are the local row in this scope).
    event.stopPropagation();
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault(); event.currentTarget.select(); return;
    }
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && row.current) {
      row.current.focus(); event.preventDefault();
    }
  };
  const openSshSettings = () => {
    close(false);
    openSettings("connections");
  };
  const openRemoteConnection = (connection: RemoteDesktopConnection) => {
    const api = desktop()?.connections;
    if (!api) return;
    close(false);
    void api.open(connection.id).catch((error) => {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    });
  };
  const surface = open ? createPortal(<div className="work-location-popper" style={{
    transform: `translate(${(position?.left ?? 1) - 1}px, ${(position?.top ?? 1) - 1}px)`, visibility: position ? undefined : "hidden",
  }}><div ref={menu} id={menuId} role="menu" aria-orientation="vertical" aria-labelledby={triggerId}
    tabIndex={-1} className="work-location-menu" data-side={position?.side ?? "bottom"} data-align="start" data-state="open"
    style={{ maxWidth: position?.maxWidth, maxHeight: position?.maxHeight } as CSSProperties}
    onKeyDownCapture={event => {
      // ZgGf.ms.Content returns the first row to search on ArrowUp/Shift+Tab.
      if (event.key !== "ArrowUp" && !(event.key === "Tab" && event.shiftKey)) return;
      if (event.target instanceof HTMLElement && event.target.closest('[role="menuitem"]') === row.current) {
        input.current?.focus(); event.preventDefault(); event.stopPropagation();
      }
    }} onKeyDown={event => {
      // uuyO.MenuContentImpl blocks row Tab; SearchInput stops propagation so
      // its native Tab reaches the guards and outside-focus consumer instead.
      if (event.key === "Tab") event.preventDefault();
    }}>
    <div className="work-location-search">
      <span data-leading-icon-slot="menu" className="work-location-leading-icon work-location-search-icon">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" data-source-icon="search-legacy-16">
          <path fillRule="evenodd" clipRule="evenodd" d={searchPath} fill="currentColor" />
        </svg>
      </span>
      <input ref={input} aria-label={searchLabel} placeholder={placeholder} autoCorrect="off" autoCapitalize="none" spellCheck={false}
        value={query} onChange={event => setQuery(event.target.value)} onKeyDown={searchKeyDown} />
    </div>
    <div className="work-location-separator"><div /></div>
    <div className="work-location-section" data-search-space={fixedSearchSpace ? "fixed" : "unbounded"}>
      <div data-menu-preserve-search-focus="true">
        {matchesLocal && <div ref={row} role="menuitem" tabIndex={localTabStop ? 0 : -1} className="work-location-item" data-orientation="vertical"
          onFocus={() => setLocalTabStop(true)}
          onPointerMove={event => { if (event.pointerType !== "touch" && document.activeElement !== input.current) event.currentTarget.focus(); }}
          onClick={selectLocal} onKeyDown={event => {
            if (["ArrowDown", "ArrowUp", "Home", "End", "PageUp", "PageDown"].includes(event.key)) { event.preventDefault(); event.currentTarget.focus(); }
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectLocal(); }
          }}>
          <div data-menu-row-content="true" className="work-location-row">
            <span data-leading-icon-slot="menu" className="work-location-leading-icon work-location-item-icon"><LaptopArtwork /></span>
            <span className="work-location-item-label">{local}</span>
            <svg aria-hidden="true" className="work-location-check" height="16" viewBox="0 0 16 16" width="16" xmlns="http://www.w3.org/2000/svg" data-source-icon="checkmark-light-16"><path d={checkPath} fill="currentColor" /></svg>
          </div>
        </div>}
      </div>
    </div>
    {(matchesWorkViaSsh || visibleConnections.length > 0) && (
      <>
        <div className="work-location-separator"><div /></div>
        <div className="work-location-section" data-search-space="unbounded" data-testid="work-location-remote-section">
          <div className="work-location-section-label" style={{ fontSize: 10, fontWeight: 600, color: "var(--text-muted)", padding: "3px 8px 1px" }}>{remoteGroup}</div>
          {matchesWorkViaSsh && (
            <div role="menuitem" tabIndex={-1} className="work-location-item" data-orientation="vertical"
              onClick={openSshSettings} onKeyDown={event => {
                if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openSshSettings(); }
              }}>
              <div data-menu-row-content="true" className="work-location-row">
                <span data-leading-icon-slot="menu" className="work-location-leading-icon work-location-item-icon"><LaptopArtwork /></span>
                <span className="work-location-item-label">{workViaSsh}</span>
                <span style={{ marginLeft: "auto", fontSize: 10, color: "var(--text-muted)" }}>{sshGroup}</span>
              </div>
            </div>
          )}
          {visibleConnections.map((connection) => (
            <div key={connection.id} role="menuitem" tabIndex={-1} className="work-location-item" data-orientation="vertical"
              onClick={() => openRemoteConnection(connection)} onKeyDown={event => {
                if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openRemoteConnection(connection); }
              }}>
              <div data-menu-row-content="true" className="work-location-row">
                <span data-leading-icon-slot="menu" className="work-location-leading-icon work-location-item-icon"><LaptopArtwork /></span>
                <span className="work-location-item-label">{connection.displayName}</span>
                <span style={{ marginLeft: "auto", fontSize: 10, color: "var(--text-muted)" }}>
                  {connection.kind === "ssh" ? sshGroup : "WSL"}
                </span>
              </div>
            </div>
          ))}
          {normalizedQuery && visibleConnections.length === 0 && (
            <div className="work-location-empty" style={{ padding: "4px 8px", fontSize: 11, color: "var(--text-muted)" }}>{noMatchingSshHosts}</div>
          )}
          <div role="menuitem" tabIndex={-1} className="work-location-item" data-orientation="vertical" data-testid="work-location-manage-ssh"
            onClick={openSshSettings} onKeyDown={event => {
              if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openSshSettings(); }
            }}>
            <div data-menu-row-content="true" className="work-location-row">
              <span className="work-location-item-label" style={{ color: "var(--accent-primary)" }}>{manageSsh}</span>
            </div>
          </div>
        </div>
      </>
    )}
  </div></div>, document.body) : null;

  return <>
    <button ref={trigger} id={triggerId} type="button" className="composer-scope-location work-location-trigger" data-location-kind="local"
      aria-label={label} aria-describedby={valueId} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      data-state={open ? "open" : "closed"} onPointerDown={event => {
        // AWV5.DropdownMenuTrigger opens on primary pointer-down, keeping
        // search autofocus and the nonmodal outside-focus consumer in order.
        if (event.button === 0 && !event.ctrlKey) { changeOpen(!open); if (!open) event.preventDefault(); }
      }} onKeyDown={event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); changeOpen(!open); }
        if (event.key === "ArrowDown") { event.preventDefault(); changeOpen(true); }
      }}>
      <span className="work-location-label" data-composer-dropdown-foreground="primary" data-composer-dropdown-presentation="inline">
        <span className="work-location-label-icon" data-clear-selector-icon="true"><LaptopArtwork primary /></span>
        <span className="work-location-label-text"><span className="work-location-label-value"><span id={valueId} className="work-location-label-value-content">{local}</span></span></span>
        <svg aria-hidden="true" className="work-location-chevron" height="16" viewBox="0 0 16 16" width="16" xmlns="http://www.w3.org/2000/svg" data-source-icon="chevron-down-light-16"><path d={chevronPath} fill="currentColor" /></svg>
      </span>
    </button>
    {surface}
  </>;
}
