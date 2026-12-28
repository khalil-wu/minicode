import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import { ArrowDown, ArrowLeft, ArrowUp, ChevronRight, Cookie, LockKeyhole, Minus, Plus, RotateCcw, Settings2, X } from "../lib/icons";
import { ContextMenu } from "../components/ContextMenu";
import { desktop, embeddedBrowserClearSiteData, embeddedBrowserGetSettings, embeddedBrowserSetSettings, onEmbeddedBrowserEvent, onEmbeddedBrowserSettingsChanged, type BrowserSiteCategory, type BrowserSiteDecision, type BrowserSitePolicy } from "../desktop/runtime";
import { openSettings } from "../lib/settings-navigation";
import { useAppStore } from "../stores";
import type { UISlice } from "../stores/types";
import { useI18n } from "../i18n";
import { pushToast } from "../overlays/ToastContainer";
import { clearBrowserData } from "../lib/browser-data";
import { SelectMenu } from "../components/SelectMenu";
import { BrowserDeviceExitIcon, BrowserDeviceRotateIcon } from "./browser-device-icons";
import {
  BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT,
  loadBookmarksBarVisibility,
  saveBookmarksBarVisibility,
  type BookmarksBarVisibility,
} from "./browserBookmarks";

export type BrowserDeviceViewport = { width: number; height: number; mobile: boolean; presetId?: string };
export const DEFAULT_DEVICE_VIEWPORT: BrowserDeviceViewport = { width: 390, height: 844, mobile: false, presetId: "responsive" };
export type BrowserDeviceBounds = { x: number; y: number; width: number; height: number };
export type BrowserDeviceLayout = { fitWidth: number; fitHeight: number; scale: number; stageBounds: BrowserDeviceBounds; visualBounds: BrowserDeviceBounds };
type DeviceResizeEdge = "left" | "right" | "bottom" | "bottom-left" | "bottom-right";
type DeviceResizeDrag = { edge: DeviceResizeEdge; startWidth: number; startHeight: number; startPointerX: number; startPointerY: number };

/** Device stage layout: 20px side grips and a 20px bottom gutter. */
export function browserDeviceLayout(stage: BrowserDeviceBounds, viewport: BrowserDeviceViewport): BrowserDeviceLayout {
  const fitWidth = Math.max(0, stage.width - 40), fitHeight = Math.max(0, stage.height - 20);
  const scale = Math.min(1, fitWidth / viewport.width, fitHeight / viewport.height);
  const width = Math.round(viewport.width * scale), height = Math.round(viewport.height * scale);
  return { fitWidth, fitHeight, scale, stageBounds: stage, visualBounds: {
    x: Math.round(stage.x + Math.max(20, (stage.width - width) / 2)), y: stage.y, width, height,
  } };
}

/** Side dragging expands about the centre; bottom dragging changes height only. */
export function resizeBrowserDeviceViewport(drag: DeviceResizeDrag, layout: BrowserDeviceLayout, pointerX: number, pointerY: number) {
  const widthChanges = drag.edge !== "bottom", heightChanges = drag.edge !== "left" && drag.edge !== "right";
  const direction = drag.edge === "left" || drag.edge === "bottom-left" ? -1 : 1;
  const fit = (raw: number, limit: number) => limit > 0 ? Math.min(raw, limit / layout.scale) : raw;
  return {
    width: widthChanges ? Math.min(4096, Math.max(240, Math.round(fit(drag.startWidth + (pointerX - drag.startPointerX) * direction * 2 / layout.scale, layout.fitWidth)))) : drag.startWidth,
    height: heightChanges ? Math.min(4096, Math.max(160, Math.round(fit(drag.startHeight + (pointerY - drag.startPointerY) / layout.scale, layout.fitHeight)))) : drag.startHeight,
  };
}

export function BrowserDeviceResizeHandles({ viewport, layout, onChange, onResizeActiveChange }: {
  viewport: BrowserDeviceViewport; layout: BrowserDeviceLayout; onChange: (viewport: BrowserDeviceViewport) => void; onResizeActiveChange: (active: boolean) => void;
}) {
  const { t } = useI18n();
  const drag = useRef<DeviceResizeDrag | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const frame = useRef<number | null>(null);
  const current = useRef({ viewport, layout, onChange, onResizeActiveChange });
  current.current = { viewport, layout, onChange, onResizeActiveChange };
  const flush = () => {
    frame.current = null;
    if (!drag.current || !pointer.current) return;
    const { viewport, layout, onChange } = current.current;
    const size = resizeBrowserDeviceViewport(drag.current, layout, pointer.current.x, pointer.current.y);
    pointer.current = null;
    onChange({ ...viewport, presetId: "responsive", ...size });
  };
  useEffect(() => () => {
    if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    if (drag.current) current.current.onResizeActiveChange(false);
    frame.current = null; drag.current = null; pointer.current = null;
  }, []);
  const start = (event: ReactPointerEvent<HTMLButtonElement>, edge: DeviceResizeEdge) => {
    event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { edge, startWidth: viewport.width, startHeight: viewport.height, startPointerX: event.clientX, startPointerY: event.clientY };
    current.current.onResizeActiveChange(true);
  };
  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!drag.current) return;
    pointer.current = { x: event.clientX, y: event.clientY };
    frame.current ??= window.requestAnimationFrame(flush);
  };
  const end = () => {
    if (frame.current !== null) { window.cancelAnimationFrame(frame.current); flush(); }
    if (drag.current) current.current.onResizeActiveChange(false);
    drag.current = null; pointer.current = null;
  };
  const handles = [
    ["left", "从左边缘调整设备视口"], ["right", "从右边缘调整设备视口"], ["bottom", "从下边缘调整设备视口"],
    ["bottom-left", "从左下角调整设备视口"], ["bottom-right", "从右下角调整设备视口"],
  ] as const;
  const rect = layout.visualBounds;
  return <div className="mc-browser-device-handles" style={{ left: rect.x - layout.stageBounds.x, top: rect.y - layout.stageBounds.y, width: rect.width, height: rect.height }}>
    {handles.map(([edge, label]) => <button type="button" key={edge} tabIndex={-1} aria-label={t(label)} className={`mc-browser-device-handle mc-browser-device-handle-${edge}`}
      onPointerDown={event => start(event, edge)} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
      {edge === "bottom-left" || edge === "bottom-right"
        ? <svg className="mc-browser-device-corner-grip" aria-hidden="true" fill="none" viewBox="0 0 20 20">
          <path d="M6 11.75L11.75 6" stroke="currentColor" strokeLinecap="round" strokeWidth="2.4" />
          <path d="M7 15.5L15.5 7" stroke="currentColor" strokeLinecap="round" strokeWidth="2.4" />
        </svg>
        : <span className="mc-browser-device-grip" aria-hidden="true"><i /><i /></span>}
    </button>)}
  </div>;
}
// Device emulation presets for the browser options menu.
const DEVICE_PRESETS = [
  ["responsive", "自适应", 390, 844], ["4k", "4K", 2560, 1440], ["laptop-l", "Laptop L", 1440, 900], ["laptop", "Laptop", 1024, 768],
  ["surface-pro-7", "Surface Pro 7", 912, 1368], ["ipad-air", "iPad Air", 820, 1180], ["ipad-mini", "iPad Mini", 768, 1024],
  ["surface-duo", "Surface Duo", 540, 720], ["iphone-15-pro-max", "iPhone 15 Pro Max", 430, 932], ["pixel-8", "Pixel 8", 412, 915],
  ["iphone-15-pro", "iPhone 15 Pro", 393, 852], ["samsung-galaxy-s24-ultra", "Samsung Galaxy S24 Ultra", 384, 824], ["iphone-se", "iPhone SE", 375, 667],
] as const;

export function BrowserDeviceToolbar({ conversationId, tabId, viewport, onChange, dimensionsRevision = 0 }: {
  conversationId: string; tabId: string; viewport: BrowserDeviceViewport; onChange: (viewport: BrowserDeviceViewport | null) => void; dimensionsRevision?: number;
}) {
  const { t } = useI18n();
  const [rotation, setRotation] = useState<number | null>(null);
  const [widthDraft, setWidthDraft] = useState<string | null>(null);
  const [heightDraft, setHeightDraft] = useState<string | null>(null);
  const clearDimensions = () => { setWidthDraft(null); setHeightDraft(null); };
  useEffect(clearDimensions, [dimensionsRevision]);
  // Codex 26.1218.51550, webview 175306 k/C. Only changed, clamped
  // dimensions switch a named device back to responsive mode.
  const dimensionInput = (axis: "width" | "height", label: string, draft: string | null, setDraft: (value: string | null) => void) => {
    const min = axis === "width" ? 240 : 160;
    const commit = (value: number) => {
      if (Number.isNaN(value)) return;
      const next = Math.min(4096, Math.max(min, Math.round(value)));
      if (viewport[axis] !== next) onChange({ ...viewport, presetId: "responsive", [axis]: next });
    };
    return <input type="number" aria-label={label} min={min} max={4096} value={draft ?? String(viewport[axis])}
      onChange={({ currentTarget }) => {
        setDraft(currentTarget.value);
        const value = currentTarget.valueAsNumber;
        if (value >= min && value <= 4096) commit(value);
      }}
      onBlur={({ currentTarget }) => { setDraft(null); commit(currentTarget.valueAsNumber); }}
      onKeyDown={event => { if (event.key === "Enter" && !isImeComposingEvent(event.nativeEvent)) event.currentTarget.blur(); }} />;
  };
  const [zoom, setZoom] = useState(100);
  useEffect(() => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand) return;
    void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action: "zoom" }))
      .then(result => { if (typeof result?.zoomFactor === "number") setZoom(Math.round(result.zoomFactor * 100)); })
      .catch(error => pushToast(String(error), "error"));
  }, [conversationId, tabId]);
  useEffect(() => onEmbeddedBrowserEvent(event => {
    if (event.id === tabId && event.conversationId === conversationId && event.zoomFactor !== undefined) setZoom(Math.round(event.zoomFactor * 100));
  }), [conversationId, tabId]);
  const applyZoom = (percent: number) => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand) return;
    void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action: "zoom", zoomFactor: percent / 100 }))
      .then(result => { if (typeof result?.zoomFactor === "number") setZoom(Math.round(result.zoomFactor * 100)); })
      .catch(error => pushToast(String(error), "error"));
  };
  const zoomLevels = [50, 75, 100, 125, 150, 200];
  if (!zoomLevels.includes(zoom)) zoomLevels.push(zoom);
  return <div className="mc-browser-viewport-controls" role="group" aria-label={t("设备工具栏")}>
    <label className="mc-browser-device-dimensions-label" htmlFor={`mc-browser-device-preset-${tabId}`}>{t("尺寸：")}</label>
    <select id={`mc-browser-device-preset-${tabId}`} className="mc-browser-device-preset" aria-label={t("设备视口")} value={viewport.presetId || "responsive"} onChange={event => {
      const id = event.currentTarget.value, preset = DEVICE_PRESETS.find(item => item[0] === id);
      if (!preset) return;
      clearDimensions();
      onChange({ ...viewport, presetId: id, ...(id === "responsive" ? {} : { width: preset[2], height: preset[3] }) });
      applyZoom(100);
      event.currentTarget.blur();
    }}>{DEVICE_PRESETS.map(([id, label]) => <option key={id} value={id}>{id === "responsive" ? t("自适应") : label}</option>)}</select>
    <div className="mc-browser-device-dimensions">
      {dimensionInput("width", t("视口宽度"), widthDraft, setWidthDraft)}
      <span>×</span>
      {dimensionInput("height", t("视口高度"), heightDraft, setHeightDraft)}
    </div>
    <button type="button" aria-label={t("旋转视口")} onClick={event => {
      const preset = DEVICE_PRESETS.find(item => item[0] === viewport.presetId);
      const matchesPreset = preset !== undefined && ((preset[2] === viewport.width && preset[3] === viewport.height) || (preset[2] === viewport.height && preset[3] === viewport.width));
      clearDimensions();
      if (!useAppStore.getState().reducedMotion) setRotation(current => (current ?? 0) + 1);
      onChange({ ...viewport, presetId: matchesPreset ? viewport.presetId : "responsive", width: Math.min(4096, Math.max(240, Math.round(viewport.height))), height: Math.min(4096, Math.max(160, Math.round(viewport.width))) });
      event.currentTarget.blur();
    }}>
      <span key={rotation ?? 0} className="mc-browser-device-rotate" data-animating={rotation !== null} onAnimationEnd={() => setRotation(null)}>
        <BrowserDeviceRotateIcon size={16} />
      </span>
    </button>
    <select className="mc-browser-device-zoom" aria-label={t("浏览器缩放")} value={String(zoom)} onChange={event => { applyZoom(Number(event.currentTarget.value)); event.currentTarget.blur(); }}>{zoomLevels.sort((a, b) => a - b).map(value => <option key={value} value={value}>{value}%</option>)}</select>
    <button type="button" className="mc-browser-device-exit" aria-label={t("退出设备工具栏模式")} onClick={event => { onChange(null); event.currentTarget.blur(); }}><BrowserDeviceExitIcon size={16} /></button>
  </div>;
}

export function BrowserSiteInfo({ conversationId, tabId, url, anchor, onClose }: { conversationId: string; tabId: string; url: string; anchor?: HTMLElement; onClose: () => void }) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const root = useRef<HTMLElement>(null);
  const [page, setPage] = useState<"home" | "connection" | "cookies" | "permissions">("home");
  const [site, setSite] = useState<{ origin?: string; hostname?: string; secure?: boolean; cookieCount?: number }>();
  const [policy, setPolicy] = useState<BrowserSitePolicy>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const settingsRevision = useRef(0);
  const [anchorTop, setAnchorTop] = useState<number>();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeAndRestoreFocus = useCallback(() => {
    onCloseRef.current();
    anchor?.focus({ preventScroll: true });
  }, [anchor]);
  useLayoutEffect(() => {
    const surface = root.current;
    if (!anchor || !surface) { setAnchorTop(undefined); return; }
    const place = () => {
      const parent = surface.offsetParent;
      if (!(parent instanceof HTMLElement)) { setAnchorTop(undefined); return; }
      setAnchorTop(anchor.getBoundingClientRect().bottom - parent.getBoundingClientRect().top - parent.clientTop + parent.scrollTop + 4);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    if (surface.offsetParent instanceof HTMLElement) observer.observe(surface.offsetParent);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [anchor]);
  useEffect(() => {
    let active = true;
    const revision = settingsRevision.current;
    const api = desktop()?.embeddedBrowser;
    if (api?.pageCommand && api?.getSitePolicy) {
      void Promise.all([api.pageCommand({ id: tabId, conversationId, action: "site-info" }), api.getSitePolicy()]).then(([info, permissions]) => {
        if (active) { setSite(info); if (settingsRevision.current === revision) setPolicy(permissions); }
      }).catch(reason => { if (active) setError(String(reason)); });
    }
    const unsubscribe = onEmbeddedBrowserSettingsChanged(() => {
      const current = ++settingsRevision.current;
      const liveApi = desktop()?.embeddedBrowser;
      if (!liveApi?.getSitePolicy) return;
      void Promise.resolve(liveApi.getSitePolicy()).then(next => { if (active && settingsRevision.current === current) setPolicy(next); }).catch(reason => { if (active) setError(String(reason)); });
    });
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && (root.current?.contains(target) || anchor?.contains(target))) return;
      if (target instanceof Element && target.closest('[role="listbox"], [role="menu"], .mc-select-menu')) return;
      onCloseRef.current();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[role="listbox"], [role="menu"], .mc-select-menu')) return;
      const active = document.activeElement instanceof Node ? document.activeElement : null;
      const inPopover = Boolean(
        (target instanceof Node && (root.current?.contains(target) || anchor?.contains(target)))
        || (active && (root.current?.contains(active) || anchor?.contains(active))),
      );
      const lostFocus = !active || active === document.body || active === document.documentElement;
      if (!inPopover && !lostFocus) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
      anchor?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { active = false; unsubscribe?.(); document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [conversationId, tabId, url, anchor]);
  const updatePermission = async (category: BrowserSiteCategory, setting: BrowserSiteDecision | "default") => {
    setSaving(true); setError("");
    const revision = settingsRevision.current;
    try {
      const api = desktop()?.embeddedBrowser;
      if (!api?.setSitePolicy || !site?.origin) {
        throw new Error(isEn ? "Site policy updates are unavailable in this runtime." : "当前环境不支持修改站点权限");
      }
      const saved = await api.setSitePolicy({ origin: site.origin, category, setting });
      if (settingsRevision.current === revision) setPolicy(saved);
    }
    catch (reason) { setError(String(reason)); }
    finally { setSaving(false); }
  };
  const clearSite = async () => {
    setSaving(true); setError("");
    try {
      await embeddedBrowserClearSiteData(conversationId, tabId);
      const nextPolicy = await desktop()?.embeddedBrowser?.getSitePolicy?.();
      if (nextPolicy) setPolicy(nextPolicy);
      setSite(current => ({ ...current, cookieCount: 0 }));
    }
    catch (reason) { setError(String(reason)); }
    finally { setSaving(false); }
  };
  const title = page === "home" ? site?.hostname || new URL(url).hostname : page === "connection" ? t("连接") : page === "cookies" ? t("Cookie 和网站数据") : t("网站设置");
  return <section ref={root} role="dialog" aria-label={t("站点信息")} className="mc-browser-site-info" style={anchorTop === undefined ? undefined : { top: anchorTop }}>
    <header>{page !== "home" && <button type="button" aria-label={t("返回")} onClick={() => setPage("home")}><ArrowLeft size={16} /></button>}<strong>{title}</strong><button type="button" aria-label={t("关闭")} onClick={closeAndRestoreFocus}><X size={16} /></button></header>
    {error && <p role="alert">{error}</p>}
    {site && page === "home" && <>
      <button type="button" onClick={() => setPage("connection")}><LockKeyhole size={16} /><span>{t(site.secure ? "连接安全" : "连接不安全")}</span><ChevronRight size={16} /></button>
      <button type="button" onClick={() => setPage("cookies")}><Cookie size={16} /><span>{t("Cookie 和网站数据")}</span><ChevronRight size={16} /></button>
      <button type="button" onClick={() => setPage("permissions")}><Settings2 size={16} /><span>{t("网站设置")}</span><ChevronRight size={16} /></button>
    </>}
    {site && page === "connection" && <div className="mc-browser-site-detail"><LockKeyhole size={20} /><strong>{t(site.secure ? "连接安全" : "连接不安全")}</strong><p>{t(site.secure ? "发送到此网站的信息通过 HTTPS 加密。" : "此网站未使用 HTTPS 加密连接。")}</p><span>{site.origin}</span></div>}
    {site && page === "cookies" && <div className="mc-browser-site-detail"><span>{site.origin}</span><p>{t("使用中的 Cookie：{count}", { count: site.cookieCount || 0 })}</p><button type="button" disabled={saving} onClick={() => void clearSite()}>{t("删除网站数据")}</button></div>}
    {page === "permissions" && policy && <div className="mc-browser-site-permissions">{policy.categories.filter(item => item.supportsSiteExceptions !== false && item.id !== "pdfDocuments").map(({ id, allowedSettings, defaultSettings }) => {
      const i18nLabels = {
        camera: "摄像头", microphone: "麦克风", geolocation: "位置", notifications: "通知",
        "clipboard-read": "读取剪贴板", automaticDownloads: "自动下载", usb: "USB 设备",
        javascript: "JavaScript", images: "图片", popups: "弹出式窗口和重定向", sound: "声音",
        pdfDocuments: "PDF 文档", insecureContent: "不安全内容", mediaKeySystem: "受保护内容 ID",
      } as const;
      const extendedLabels: Partial<Record<BrowserSiteCategory, { zh: string; en: string }>> = {
        localNetwork: { zh: "本地网络", en: "Local network" },
        loopbackNetwork: { zh: "设备上的应用", en: "Apps on this device" },
        cookies: { zh: "第三方 Cookie", en: "Third-party cookies" },
        ads: { zh: "侵入性广告", en: "Intrusive ads" },
        backgroundSync: { zh: "后台同步", en: "Background sync" },
        embeddedContent: { zh: "嵌入内容", en: "Embedded content" },
        federatedIdentityApi: { zh: "嵌入内容", en: "Embedded content" },
        handlers: { zh: "协议处理程序", en: "Protocol handlers" },
      };
      const decisions = {
        ask: "询问", allow: "允许", block: "阻止", "open-in-browser": "在浏览器中打开 PDF", download: "下载 PDF",
      } as const satisfies Record<BrowserSiteDecision, string>;
      const value = policy.sites.find(item => item.origin === site?.origin)?.settings[id] ?? "default";
      const fallbackDefault = policy.defaults[id] ?? defaultSettings[0] ?? allowedSettings[0] ?? "block";
      const labelText = id in i18nLabels
        ? t(i18nLabels[id as keyof typeof i18nLabels])
        : (extendedLabels[id] ? (isEn ? extendedLabels[id]!.en : extendedLabels[id]!.zh) : id);
      return <label key={id}><span>{labelText}</span><SelectMenu ariaLabel={labelText} value={value} disabled={saving} onValueChange={setting => void updatePermission(id, setting as BrowserSiteDecision | "default")}><option value="default">{t("默认设置：{setting}", { setting: t(decisions[fallbackDefault]) })}</option>{allowedSettings.map(setting => <option key={setting} value={setting}>{t(decisions[setting])}</option>)}</SelectMenu></label>;
    })}</div>}
  </section>;
}

export function BrowserPageActions({
  conversationId,
  tabId,
  url,
  position,
  anchor,
  onClose,
  viewportEnabled,
  onViewportChange,
  inspectorOpen = false,
  onInspectorToggle,
  audioMuted = false,
  onToggleAudioMute,
  annotationOpen = false,
  onToggleAnnotation,
  commentBubbleOpen = false,
  onToggleCommentBubble,
  designModeOpen = false,
  onToggleDesignMode,
  bookmarksBarMode: bookmarksBarModeProp,
  onBookmarksBarModeChange,
}: {
  conversationId: string;
  tabId: string;
  url: string;
  position: { x: number; y: number };
  anchor?: HTMLElement;
  onClose: () => void;
  viewportEnabled: boolean;
  onViewportChange: (enabled: boolean) => void;
  inspectorOpen?: boolean;
  onInspectorToggle?: () => void;
  audioMuted?: boolean;
  onToggleAudioMute?: () => void;
  annotationOpen?: boolean;
  onToggleAnnotation?: () => void;
  commentBubbleOpen?: boolean;
  onToggleCommentBubble?: () => void;
  designModeOpen?: boolean;
  onToggleDesignMode?: () => void;
  bookmarksBarMode?: BookmarksBarVisibility;
  onBookmarksBarModeChange?: (mode: BookmarksBarVisibility) => void;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [zoom, setZoom] = useState(1);
  const zoomRevision = useRef(0);
  const [alwaysShowDeviceToolbar, setAlwaysShowDeviceToolbar] = useState(false);
  const [localBookmarksBarMode, setLocalBookmarksBarMode] = useState<BookmarksBarVisibility>(() => bookmarksBarModeProp ?? loadBookmarksBarVisibility());
  const activeBookmarksBarMode = bookmarksBarModeProp ?? localBookmarksBarMode;
  useEffect(() => {
    const syncBar = () => setLocalBookmarksBarMode(loadBookmarksBarVisibility());
    window.addEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, syncBar);
    return () => window.removeEventListener(BROWSER_BOOKMARKS_BAR_MODE_UPDATED_EVENT, syncBar);
  }, []);
  const setBookmarksVisibility = (mode: BookmarksBarVisibility) => {
    saveBookmarksBarVisibility(mode);
    setLocalBookmarksBarMode(mode);
    onBookmarksBarModeChange?.(mode);
  };
  useEffect(() => {
    let active = true;
    const pending = embeddedBrowserGetSettings("");
    if (pending) {
      void Promise.resolve(pending)
        .then(settings => { if (active && settings) setAlwaysShowDeviceToolbar(Boolean(settings.deviceToolbarAlwaysOnNewTabs)); })
        .catch(error => { if (active) pushToast(String(error), "error"); });
    }
    const stop = onEmbeddedBrowserSettingsChanged(settings => setAlwaysShowDeviceToolbar(Boolean(settings.deviceToolbarAlwaysOnNewTabs)));
    return () => { active = false; stop?.(); };
  }, []);
  useEffect(() => {
    let active = true;
    const revision = ++zoomRevision.current;
    const unsubscribe = onEmbeddedBrowserEvent(event => {
      if (event.id !== tabId || event.conversationId !== conversationId || event.zoomFactor === undefined) return;
      ++zoomRevision.current;
      setZoom(event.zoomFactor);
    });
    const api = desktop()?.embeddedBrowser;
    if (url && api?.pageCommand) {
      void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action: "zoom" }))
        .then(result => { if (active && zoomRevision.current === revision && typeof result?.zoomFactor === "number") setZoom(result.zoomFactor); })
        .catch(error => pushToast(String(error), "error"));
    }
    return () => { active = false; unsubscribe?.(); };
  }, [conversationId, tabId, url]);
  const command = (action: "print" | "screenshot" | "copy-screenshot") => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand) {
      pushToast(isEn ? "Browser page action is unavailable in this runtime." : "当前运行环境不支持该浏览器页面操作。", "error");
      return;
    }
    void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action }))
      .then((res) => {
        if (action === "copy-screenshot") {
          if (res?.copied === false) {
            pushToast(res.error || (locale === "en-US" ? "Failed to copy page screenshot" : "复制页面截图失败"), "error");
          } else {
            pushToast(t("已复制到剪贴板"), "success");
          }
        }
      })
      .catch(error => pushToast(String(error), "error"));
  };
  const toggleDevTools = () => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand) {
      pushToast(isEn ? "Developer tools are unavailable in this runtime." : "当前运行环境不支持打开开发者工具。", "error");
      return;
    }
    void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action: "devtools", toggle: true }))
      .catch(error => pushToast(String(error), "error"));
  };
  const applyZoom = (value: number) => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.pageCommand) return;
    const revision = zoomRevision.current;
    void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action: "zoom", zoomFactor: value }))
      .then(result => { if (zoomRevision.current === revision && typeof result?.zoomFactor === "number") setZoom(result.zoomFactor); })
      .catch(error => pushToast(String(error), "error"));
  };
  const stepZoom = (direction: number) => {
    const levels = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500];
    const current = Math.round(zoom * 100);
    const next = direction > 0 ? levels.find(value => value > current) ?? 500
      : levels.filter(value => value < current).at(-1) ?? 25;
    applyZoom(next / 100);
  };
  const browserSettings = (section: UISlice["browserSettingsSection"] = "general") => {
    useAppStore.getState().setBrowserSettingsSection(section);
    openSettings("browser");
  };
  return <ContextMenu ariaLabel={t("浏览器选项")} position={position} anchor={anchor} returnFocusTo={anchor} onClose={onClose} items={[
    { label: t("在页面中查找"), disabled: !url, onClick: () => window.dispatchEvent(new CustomEvent("browser:find", { detail: tabId })) },
    { label: t("打印"), disabled: !url, onClick: () => command("print") },
    { label: "", separator: true },
    { label: t("缩放"), content: <div className="mc-browser-zoom-row"><span>{t("缩放")}</span><div>
      <button type="button" aria-label={t("缩小")} disabled={!url || zoom <= .25} onClick={() => stepZoom(-1)}><Minus size={14} /></button>
      <span>{Math.round(zoom * 100)}%</span><button type="button" aria-label={t("放大")} disabled={!url || zoom >= 5} onClick={() => stepZoom(1)}><Plus size={14} /></button>
    </div><button type="button" aria-label={t("重置")} disabled={!url || zoom === 1} onClick={() => applyZoom(1)}><RotateCcw size={14} /></button></div> },
    { label: "", separator: true },
    { label: t("设备工具栏"), submenu: [
      { label: t(viewportEnabled ? "隐藏设备工具栏" : "显示设备工具栏"), disabled: !url, onClick: () => onViewportChange(!viewportEnabled) },
      { label: t("始终在新标签页中显示"), checked: alwaysShowDeviceToolbar, checkType: "checkbox", onClick: () => {
        const pending = embeddedBrowserSetSettings({ deviceToolbarAlwaysOnNewTabs: !alwaysShowDeviceToolbar });
        if (pending) void Promise.resolve(pending).catch(error => pushToast(String(error), "error"));
      } },
    ] },
    { label: t("书签栏"), submenu: [
      { label: t("始终显示"), checked: activeBookmarksBarMode === "always", checkType: "radio", onClick: () => setBookmarksVisibility("always") },
      { label: t("仅新标签页"), checked: activeBookmarksBarMode === "new-tab", checkType: "radio", onClick: () => setBookmarksVisibility("new-tab") },
      { label: isEn ? "Hide bookmarks bar" : "隐藏书签栏", checked: activeBookmarksBarMode === "never", checkType: "radio", onClick: () => setBookmarksVisibility("never") },
    ] },
    { label: t("截取屏幕截图"), disabled: !url, onClick: () => command("screenshot") },
    { label: isEn ? "Copy screenshot" : "复制屏幕截图", disabled: !url, onClick: () => command("copy-screenshot") },
    ...(onToggleAudioMute ? [{ label: audioMuted ? (isEn ? "Unmute tab" : "取消静音标签页") : (isEn ? "Mute tab" : "静音标签页"), disabled: !url, onClick: onToggleAudioMute }] : []),
    ...(onToggleAnnotation ? [{ label: isEn ? "Comment on page" : "批注", checked: annotationOpen, checkType: "checkbox" as const, disabled: !url, onClick: onToggleAnnotation }] : []),
    ...(onToggleCommentBubble ? [{ label: isEn ? "Comment bubbles" : "页内评论气泡", checked: commentBubbleOpen, checkType: "checkbox" as const, disabled: !url, onClick: onToggleCommentBubble }] : []),
    ...(onToggleDesignMode ? [{ label: t("样式调优"), checked: designModeOpen, checkType: "checkbox" as const, disabled: !url, onClick: onToggleDesignMode }] : []),
    ...(onInspectorToggle ? [{ label: t("页面诊断"), checked: inspectorOpen, checkType: "checkbox" as const, disabled: !url, onClick: onInspectorToggle }] : []),
    { label: t("开发者工具"), disabled: !url, onClick: toggleDevTools },
    { label: "", separator: true },
    { label: t("密码和自动填充"), submenu: [
      { label: t("密码管理器"), onClick: () => browserSettings("passwords") },
      { label: t("联系信息"), onClick: () => browserSettings("contacts") },
    ] },
    { label: t("下载"), onClick: () => browserSettings("downloads") },
    { label: t("历史记录"), onClick: () => browserSettings("history") },
    { label: t("清除浏览数据"), onClick: () => { void clearBrowserData().catch(error => { console.error("[browser-data] clear_failed", error); pushToast(t("无法清除浏览数据"), "error"); }); } },
    { label: "", separator: true },
    { label: t("浏览器设置"), onClick: () => browserSettings() },
  ]} />;
}

const isImeKeyboardEvent = (event: ReactKeyboardEvent<HTMLElement>) => (
  event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.keyCode === 229
);

export type BrowserFindEventDetail =
  | string
  | {
      tabId?: string;
      conversationId?: string;
      query?: string;
      focus?: boolean;
      direction?: "next" | "prev";
      close?: boolean;
      externalHost?: boolean;
    };

export interface BrowserFindStateEventDetail {
  tabId: string;
  conversationId: string;
  matches: number;
  activeMatchOrdinal: number;
}

export function BrowserFindBar({
  conversationId,
  tabId,
  onRestorePageFocus,
}: {
  conversationId: string;
  tabId: string;
  onRestorePageFocus?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [result, setResult] = useState({ matches: 0, activeMatchOrdinal: 0 });
  const textRef = useRef(text);
  textRef.current = text;
  const request = useRef<number>();
  const lastResult = useRef<{ requestId: number; matches: number; activeMatchOrdinal: number }>();
  const input = useRef<HTMLInputElement>(null);
  const findNext = useRef<(forward: boolean) => void>();
  const findRef = useRef<(value: string, next?: boolean, forward?: boolean) => void>();
  const fallbackFocusFrame = useRef<number | null>(null);
  const focusAndSelect = () => {
    input.current?.focus();
    input.current?.select();
  };
  const publishFindState = (nextResult: { matches: number; activeMatchOrdinal: number }) => {
    setResult(nextResult);
    window.dispatchEvent(new CustomEvent<BrowserFindStateEventDetail>("browser:find-state", {
      detail: {
        tabId,
        conversationId,
        matches: nextResult.matches,
        activeMatchOrdinal: nextResult.activeMatchOrdinal,
      },
    }));
  };
  const find = (value: string, next = false, forward = true) => {
    if (!value) {
      request.current = undefined;
      publishFindState({ matches: 0, activeMatchOrdinal: 0 });
    }
    const embeddedBrowser = desktop()?.embeddedBrowser;
    if (!embeddedBrowser || typeof embeddedBrowser.pageCommand !== "function") return;
    // Electron starts a finding session with true; follow-up navigation uses false.
    void embeddedBrowser.pageCommand({ id: tabId, conversationId, action: "find", text: value, findNext: !next, forward })
      .then(reply => {
        if (!value) return;
        request.current = reply.requestId;
        if (lastResult.current?.requestId === request.current) publishFindState(lastResult.current!);
      }).catch(error => pushToast(String(error), "error"));
  };
  findRef.current = find;
  useEffect(() => {
    const openFind = (event: Event) => {
      const detail = (event as CustomEvent<BrowserFindEventDetail>).detail;
      if (typeof detail === "string") {
        if (detail === tabId) {
          setOpen(true);
          focusAndSelect();
        }
        return;
      }
      if (!detail || typeof detail !== "object") return;
      if (detail.tabId && detail.tabId !== tabId) return;
      if (detail.conversationId && detail.conversationId !== conversationId) return;
      if (detail.close) {
        setOpen(false);
        setText("");
        findRef.current?.("");
        return;
      }
      if (detail.externalHost) {
        setOpen(false);
        if (detail.direction) {
          const activeQuery = typeof detail.query === "string" ? detail.query : textRef.current;
          if (typeof detail.query === "string" && detail.query !== textRef.current) setText(detail.query);
          if (activeQuery) findRef.current?.(activeQuery, true, detail.direction === "next");
          else publishFindState({ matches: 0, activeMatchOrdinal: 0 });
          return;
        }
        if (typeof detail.query === "string") {
          setText(detail.query);
          findRef.current?.(detail.query, false, true);
        }
        return;
      }
      if (typeof detail.query === "string") {
        setText(detail.query);
        findRef.current?.(detail.query, false, true);
      }
      setOpen(true);
      if (detail.focus !== false) focusAndSelect();
    };
    window.addEventListener("browser:find", openFind);
    const unsubscribe = onEmbeddedBrowserEvent(event => {
      if (event.id !== tabId || event.conversationId !== conversationId) return;
      if (event.type === "find-request") {
        if (event.findDirection) findNext.current!(event.findDirection === "next");
        else {
          setOpen(true);
          focusAndSelect();
        }
      }
      if (event.type === "print-request") {
        const api = desktop()?.embeddedBrowser;
        if (api?.pageCommand) {
          void Promise.resolve(api.pageCommand({ id: tabId, conversationId, action: "print" })).catch(error => pushToast(String(error), "error"));
        }
      }
      if (event.type === "find-result" && event.findResult) {
        lastResult.current = event.findResult;
        if (event.findResult.requestId === request.current) publishFindState(event.findResult);
      }
    });
    return () => {
      window.removeEventListener("browser:find", openFind);
      unsubscribe?.();
      if (fallbackFocusFrame.current != null) {
        window.cancelAnimationFrame(fallbackFocusFrame.current);
        fallbackFocusFrame.current = null;
      }
    };
  }, [conversationId, tabId]);
  findNext.current = forward => {
    if (text) find(text, true, forward);
    else {
      setOpen(true);
      focusAndSelect();
    }
  };
  const close = () => {
    setOpen(false);
    find("");
    if (onRestorePageFocus) {
      onRestorePageFocus();
      return;
    }
    if (fallbackFocusFrame.current != null) window.cancelAnimationFrame(fallbackFocusFrame.current);
    const expectedOwner = conversationId;
    const expectedTabId = tabId;
    fallbackFocusFrame.current = window.requestAnimationFrame(() => {
      fallbackFocusFrame.current = null;
      if (document.activeElement && document.activeElement !== document.body) return;
      const runAction = desktop()?.embeddedBrowser?.runAction;
      if (typeof runAction === "function") {
        void Promise.resolve(runAction({ id: expectedTabId, conversationId: expectedOwner, action: "focus" })).catch(() => {});
      }
    });
  };
  useEffect(() => {
    if (open) {
      focusAndSelect();
      if (text) find(text);
    }
  }, [open]);
  if (!open) return null;
  return (
    <form
      className="mc-browser-find"
      onSubmit={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        if (isImeKeyboardEvent(event)) {
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <input
        ref={input}
        aria-label={t("在页面中查找")}
        value={text}
        onFocus={event => event.currentTarget.select()}
        onChange={event => { setText(event.target.value); find(event.target.value); }}
        onKeyDown={event => {
          if ((event.key === "Enter" || event.key === "Escape") && isImeKeyboardEvent(event)) {
            event.stopPropagation();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            if (text) find(text, true, !event.shiftKey);
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
      />
      <span>{result.activeMatchOrdinal}/{result.matches}</span>
      <button type="button" aria-label={t("上一个匹配项")} onClick={() => { if (text) find(text, true, false); }}><ArrowUp size={14} /></button>
      <button type="button" aria-label={t("下一个匹配项")} onClick={() => { if (text) find(text, true, true); }}><ArrowDown size={14} /></button>
      <button type="button" aria-label={t("关闭")} onClick={close}><X size={14} /></button>
    </form>
  );
}
