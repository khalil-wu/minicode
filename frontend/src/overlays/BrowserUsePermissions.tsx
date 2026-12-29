import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { SelectMenu } from "../components/SelectMenu";
import { SourceNavigationAddProject as AddSiteIcon, SourceNavigationChevronLeft, SourceNavigationChevronRight } from "../components/SourceNavigationButton";
import { GoalClearIcon as ClearSiteIcon } from "../composer/goal-source-icons";
import { openExternal, embeddedBrowserValidateUseOrigin, type BrowserUsePermissionValue, type BrowserUseResource, type BrowserUseSettings, type BrowserUseSettingsMutation, type BrowserUseSitePermissionValue } from "../desktop/runtime";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n, type Translate } from "../i18n";
import { CircleAlert, LockKeyhole } from "../lib/icons";
import { useAppStore } from "../stores";
import { reducedMotionFor } from "../stores/shared-helpers";
import { BROWSER_PERMISSION_SETTINGS } from "./settings-search";
import { PermissionLock, PermissionShield } from "./BrowserPermissionIcons";
import type { BrowserExtensionSettings } from "../protocol/desktop-access-inputs";
import { CompactDialogClose, CompactDialogSavingIndicator, SidebarCompactDialog } from "../shell/SidebarCompactDialog";
import "../shell/SidebarRenameDialog.css";
import "./BrowserIntegrationTab.css";

type PermissionSettings = BrowserUseSettings | BrowserExtensionSettings["settings"];

function visibleBrowserUseResources(settings: PermissionSettings, backend: "iab" | "chrome"): BrowserUseResource[] {
  return backend === "iab" && settings.fullCdpAccessEnabled
    ? ["origin", "download", "upload", "fullCdp", "webMcp"]
    : ["origin", "download", "upload", "webMcp"];
}
const RESOURCE_LABELS = { origin: "浏览", download: "browser.permission.download", upload: "上传", fullCdp: "调试 / CDP", webMcp: "网站工具" } as const;
const EMPTY_VALUES: Record<BrowserUseResource, BrowserUseSitePermissionValue> = { origin: "default", download: "default", upload: "default", webMcp: "default", fullCdp: "default" };
// A false result means the owner already reported an error. Keep the draft
// open without duplicating its toast or showing raw IPC exceptions.
type SavePermissions = (mutation: BrowserUseSettingsMutation) => Promise<void | false>;

function permissionLabel(t: Translate, resource: BrowserUseResource, value: BrowserUseSitePermissionValue) {
  if (value === "default") return t("使用默认设置");
  if (value === "ask") return t("需要批准");
  if (resource === "webMcp") return value === "allow" ? t("已启用") : t("已禁用");
  if (value === "block") return t("阻止");
  return resource === "fullCdp" ? t("允许") : t("始终允许");
}

function PermissionSelect({ resource, value, defaultValue, site, form, disabled, label, onChange, extension, locked }: {
  resource: BrowserUseResource; value: BrowserUseSitePermissionValue; defaultValue: BrowserUsePermissionValue;
  site?: boolean; form?: boolean; disabled: boolean; label: string; onChange: (value: BrowserUseSitePermissionValue) => void;
  extension?: BrowserExtensionSettings["settings"]["extension"];
  locked?: boolean;
}) {
  const { t } = useI18n();
  const supportsAsk = resource !== "webMcp" && (!site || !extension);
  const atDefault = site && value === "default";
  const inherited = atDefault && !form;
  const unavailableAsk = site && defaultValue === "allow";
  const unavailable = resource === "webMcp" && extension?.tools === false;
  const reason = unavailable ? t("settings.browserUse.webMcp.unavailableDescription")
    : locked ? t("settings.browserUse.managed.explanation") : undefined;
  // 49173 yPJ0.ej opens G6yb menu commands. Site rows and the add
  // form share the small (180px) menu with colored status dots.
  const control = <SelectMenu ariaLabel={label} itemRole="menuitem" menuMaxHeight="viewport"
    menuCheckIcon={site ? "menuCheck" : "menuCheckMedium"}
    popoverClassName="settings-browser-permission-menu" popoverMargin={1} sideOffset={4}
    hideTriggerIcon={!reason} className={`settings-select settings-browser-permission-select${form ? " settings-browser-permission-select-form" : ""}${atDefault ? " settings-browser-permission-inherited" : ""}`} align="end" disabled={disabled || Boolean(reason)} value={value}
    renderOptionIcon={reason ? () => <PermissionLock size={12} aria-hidden="true" />
      : site ? option => <span className="settings-browser-permission-dot" data-permission={option} /> : undefined}
    selectedLabel={permissionLabel(t, resource, inherited ? defaultValue : value)} title={atDefault && !reason ? t("使用默认权限") : undefined} onValueChange={value => onChange(value as BrowserUseSitePermissionValue)}>
    {site && <option value="default">{t("使用默认设置")}</option>}
    {supportsAsk && <option value="ask" disabled={unavailableAsk} title={unavailableAsk ? t("先将默认设置从“始终允许”改为其他选项，再为单个网站要求批准") : undefined}>{t("需要批准")}</option>}
    <option value="allow" disabled={Boolean(extension && !site && resource !== "webMcp" && !extension.autoApprove)}>
      {permissionLabel(t, resource, "allow")}
    </option>
    {(site || !extension || resource === "webMcp") && <option value="block">{permissionLabel(t, resource, "block")}</option>}
  </SelectMenu>;
  // 49173 q4W8.H makes the reason available to keyboard users even when
  // the inner trigger cannot be focused.
  return reason ? <span role="button" className="settings-browser-permission-locked" aria-disabled="true"
    aria-label={reason} tabIndex={0} title={reason}>{control}</span> : control;
}

export function BrowserUsePermissions({ settings, active, saving, onChange, onManageSites, backend = "iab" }: {
  active: boolean; saving: boolean; onChange: SavePermissions; onManageSites?: () => void;
} & ({ backend?: "iab"; settings: BrowserUseSettings } | { backend: "chrome"; settings: BrowserExtensionSettings["settings"] })) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [error, setError] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [removeOrigin, setRemoveOrigin] = useState<string | null>(null);
  const removeSite = removeOrigin === null ? undefined : settings.sites.find(site => site.origin === removeOrigin);
  // wyJE.Q and yPJ0.eb share these rows with the Chrome backend, whose
  // host is Computer Use. The browser hash belongs to the in-app panel.
  const searchEntry = (key: keyof typeof BROWSER_PERMISSION_SETTINGS) => {
    if (backend !== "iab") return;
    const id = BROWSER_PERMISSION_SETTINGS[key].settingId;
    return { id, "data-settings-search-entry": id, tabIndex: -1 };
  };
  useEffect(() => {
    if (!active) setAddOpen(false);
    if (!active || !removeSite) setRemoveOrigin(null);
  }, [active, removeSite]);
  const save = async (mutation: BrowserUseSettingsMutation) => {
    setError("");
    try { await onChange(mutation); }
    catch (reason) { setError(String(reason)); }
  };
  const fullCdpApprovalValue: "alwaysAsk" | "allow" =
    settings.fullCdpApprovalMode === "neverAsk" || settings.defaults.fullCdp === "allow"
      ? "allow"
      : "alwaysAsk";
  const hasManagedRules = Boolean(
    settings.managedByPolicy
    || settings.fullCdpBlockedByPolicy
    || settings.sites.some((site) => site.managed)
    || settings.blockingRules?.some(rule => rule.managed
      && !(rule.resource === "webMcp" && "extension" in settings && !settings.extension.tools)),
  );
  const hasNetworkBlock = Boolean(
    settings.networkBlocked
    || settings.sites.some((site) => site.networkBlocked)
    || settings.blockingRules?.some((rule) => rule.networkBlocked),
  );
  return <>
    {backend === "iab" && "iabHistoryApprovalMode" in settings && <section className="settings-group settings-browser-group"><h3 className="settings-group-title">{t("浏览器权限")}</h3><div className="settings-card">
      <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("网站设置")}</div><div className="settings-row-description">{t("管理内置浏览器中的摄像头和麦克风权限")}</div></div><button type="button" className="settings-action-button" aria-label={t("管理网站设置")} onClick={onManageSites}>{t("管理")}</button></div>
      <div {...searchEntry("history")} className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("历史记录")}</div><div className="settings-row-description">{t("选择 MiniCode 是否可访问你的内置浏览器历史记录")}</div></div><SelectMenu ariaLabel={t("浏览器历史记录权限")} className="settings-select settings-select-regular" align="end" value={settings.iabHistoryApprovalMode} disabled={saving} onValueChange={value => void save({ operation: "preferences", iabHistoryApprovalMode: value as BrowserUseSettings["iabHistoryApprovalMode"] })}><option value="alwaysAsk">{t("始终询问")}</option><option value="neverAsk">{t("始终允许")}</option><option value="disabled">{t("禁用")}</option></SelectMenu></div>
      <LocalChromeHistoryRow mode={settings.chromeHistoryApprovalMode ?? "alwaysAsk"} saving={saving} onChange={save} />
      <div {...searchEntry("siteTools")} className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("默认使用网站工具")}</div><div className="settings-row-description">{t("允许 MiniCode 发现并调用网站提供的工具（包括 WebMCP），除非你为某个站点设置了其他权限")}</div></div><button type="button" className="settings-toggle" role="switch" aria-label={t("默认使用网站工具")} aria-checked={settings.webMcpEnabled} data-active={settings.webMcpEnabled} disabled={saving} onClick={() => void save({ operation: "preferences", webMcpEnabled: !settings.webMcpEnabled })}><span /></button></div>
    </div></section>}
    <section className="settings-group settings-browser-group settings-browser-site-permissions">
      <div {...searchEntry("websitePermissions")} className="settings-browser-group-heading">
        <div>
          <h3 className="settings-group-title">{t("网站权限")}</h3>
          <p className="settings-browser-permissions-description">{t("设置默认权限，并为特定网站添加例外规则")}</p>
        </div>
        <button type="button" className="settings-action-button" disabled={saving || Boolean(settings.managedByPolicy)} onClick={() => setAddOpen(true)}>
          <AddSiteIcon size={16} aria-hidden="true" />{t("添加")}
        </button>
      </div>
      {hasManagedRules && (
        <p className="settings-browser-permissions-footnote" data-testid="browser-use-managed-legend">
          <LockKeyhole size={12} aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 5 }} />
          {isEn ? "Locked items are managed by organization policy and cannot be changed here." : "带锁标记的权限由管理员策略托管，无法在此修改。"}
        </p>
      )}
      {hasNetworkBlock && (
        <p className="settings-browser-permissions-footnote" role="status" data-testid="browser-use-network-blocked">
          <CircleAlert size={12} aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 5 }} />
          {settings.networkBlockedReason
            || (isEn ? "Network rules currently block browser access to restricted domains." : "当前网络策略已阻断浏览器访问受限域名。")}
        </p>
      )}
      <PermissionsMatrix backend={backend} settings={settings} saving={saving} onChange={save} onRemove={setRemoveOrigin} />
      <p className="settings-browser-permissions-footnote">{t("此处仅显示设置了自定义权限的网站")}</p>
      {error && <p role="alert">{error}</p>}
    </section>
    {backend === "chrome" && "extension" in settings
      ? <ExtensionDetails settings={settings} saving={saving} save={save} />
      : <section className="settings-group settings-browser-group"><h3 className="settings-group-title">{t("开发者模式")}</h3><div className="settings-card"><div {...searchEntry("fullCdp")} className="settings-row settings-browser-full-cdp-row"><div className="settings-row-copy"><div className="settings-browser-risk"><CircleAlert size={16} aria-hidden="true" />{t("风险升高")}</div><div className="settings-row-title">{t("启用完整 CDP 访问权限")}</div><div className="settings-row-description">{t("允许 MiniCode 在已连接的 Browser Use 会话中使用完整的 Chrome DevTools Protocol（CDP）访问权限。完整 CDP 访问权限可让 MiniCode 检查并控制敏感的浏览器内部功能，可能使你的数据面临风险。")}</div>{settings.fullCdpBlockedByPolicy && <div className="settings-row-description" role="status" data-testid="browser-use-cdp-policy-blocked"><LockKeyhole size={12} aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 4 }} />{settings.fullCdpBlockedReason || (isEn ? "Full CDP access is blocked by administrator policy." : "完整 CDP 访问权限已被管理员策略禁用。")}</div>}</div><button type="button" className="settings-toggle" role="switch" aria-label={t("启用完整 CDP 访问权限")} aria-checked={settings.fullCdpAccessEnabled} data-active={settings.fullCdpAccessEnabled} disabled={saving || Boolean(settings.fullCdpBlockedByPolicy)} onClick={() => void save({ operation: "preferences", fullCdpAccessEnabled: !settings.fullCdpAccessEnabled })}><span /></button></div>{settings.fullCdpAccessEnabled && !settings.fullCdpBlockedByPolicy && <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{isEn ? "Full CDP approval" : "完整 CDP 审批"}</div><div className="settings-row-description">{isEn ? "Choose whether MiniCode asks for approval before using full CDP access" : "选择 MiniCode 在使用完整 CDP 访问权限前是否需要询问批准"}</div></div><SelectMenu ariaLabel={isEn ? "Full CDP approval mode" : "完整 CDP 审批模式"} className="settings-select settings-select-regular" align="end" value={fullCdpApprovalValue} disabled={saving} onValueChange={value => void save({ operation: "default", resource: "fullCdp", value: value === "allow" ? "allow" : "ask" })}><option value="alwaysAsk">{t("始终询问")}</option><option value="allow">{t("允许")}</option></SelectMenu></div>}</div></section>}
    {active && addOpen && <AddSiteDialog backend={backend} settings={settings} saving={saving} onChange={onChange} onClose={() => setAddOpen(false)} />}
    {active && removeSite && <RemoveSiteDialog key={removeSite.origin} origin={removeSite.origin}
      managed={Boolean(settings.managedByPolicy || removeSite.managed)} saving={saving} onChange={onChange} onClose={() => setRemoveOrigin(null)} />}
  </>;
}

// This control is consumed by the local history import and merged-history
// query. It is independent of the authenticated extension's history setting.
export function LocalChromeHistoryRow({ mode, saving, onChange, ariaLabel }: {
  mode: BrowserUseSettings["iabHistoryApprovalMode"]; saving: boolean; onChange: SavePermissions; ariaLabel?: string;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  return <div className="settings-row">
    <div className="settings-row-copy">
      <div className="settings-row-title">{isEn ? "Chrome history" : "Chrome 历史记录"}</div>
      <div className="settings-row-description">{isEn ? "Choose whether MiniCode can access your external Chrome browsing history" : "选择 MiniCode 是否可访问你的外部 Chrome 浏览历史记录"}</div>
    </div>
    <SelectMenu ariaLabel={ariaLabel ?? (isEn ? "Chrome history permission" : "Chrome 历史记录权限")}
      className="settings-select settings-select-regular" align="end" value={mode} disabled={saving}
      onValueChange={value => void onChange({ operation: "preferences", chromeHistoryApprovalMode: value as typeof mode })}>
      <option value="alwaysAsk">{t("始终询问")}</option>
      <option value="neverAsk">{t("始终允许")}</option>
      <option value="disabled">{t("禁用")}</option>
    </SelectMenu>
  </div>;
}

// 49173 SOMd.K / th4C.G. Full CDP is a single elevated-risk switch
// here, never an additional per-site column or a local approval mode.
function ExtensionDetails({ settings, saving, save }: {
  settings: BrowserExtensionSettings["settings"]; saving: boolean; save: SavePermissions;
}) {
  const { t } = useI18n();
  const { extension } = settings;
  const help = "https://help.openai.com/articles/20001423";
  return <section className="settings-group settings-browser-group">
    <div className="settings-card">
      <div className="settings-row" id="extension-history" tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{t("历史记录")}</div>
          <div className="settings-row-description">{t("settings.chromeExtension.history.description")}</div>
        </div>
        <SelectMenu ariaLabel={t("浏览器历史记录权限")} className="settings-select settings-select-regular" align="end"
          value={settings.chromeHistoryApprovalMode ?? "alwaysAsk"} disabled={saving || !extension.history}
          onValueChange={value => void save({ operation: "preferences", chromeHistoryApprovalMode: value as BrowserUseSettings["iabHistoryApprovalMode"] })}>
          <option value="neverAsk" disabled={!extension.autoApproveHistory}>{t("settings.chromeExtension.autoApprove")}</option>
          <option value="alwaysAsk">{t("始终询问")}</option>
          <option value="disabled">{t("settings.chromeExtension.neverAllow")}</option>
        </SelectMenu>
      </div>
      <div className="settings-row" id="extension-site-tools" tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{t("默认使用网站工具")}</div>
          <div className="settings-row-description">{t("settings.chromeExtension.siteTools.description")}{" "}
            <a href={help} onClick={event => { event.preventDefault(); void openExternal(help); }}>{t("了解更多")}</a>
          </div>
        </div>
        <button type="button" className="settings-toggle" role="switch" aria-label={t("默认使用网站工具")}
          aria-checked={settings.webMcpEnabled} data-active={settings.webMcpEnabled} disabled={saving || !extension.tools}
          onClick={() => void save({ operation: "preferences", webMcpEnabled: !settings.webMcpEnabled })}><span /></button>
      </div>
      <div className="settings-row settings-browser-full-cdp-row" id="extension-full-cdp" tabIndex={-1}>
        <div className="settings-row-copy">
          <div className="settings-row-title">{t("settings.chromeExtension.fullCdp")}</div>
          <div className="settings-browser-risk"><PermissionShield size={16} aria-hidden="true" />{t("settings.chromeExtension.elevatedRisk")}</div>
          <div className="settings-row-description">{t("settings.chromeExtension.fullCdp.description")}</div>
        </div>
        <button type="button" className="settings-toggle" role="switch" aria-label={t("settings.chromeExtension.fullCdp")}
          aria-checked={settings.fullCdpAccessEnabled} data-active={settings.fullCdpAccessEnabled}
          disabled={saving || settings.fullCdpBlockedByPolicy}
          onClick={() => void save({ operation: "preferences", fullCdpAccessEnabled: !settings.fullCdpAccessEnabled })}><span /></button>
      </div>
    </div>
  </section>;
}

// 49173 webview.asar, 774230.320b896925.js yPJ0.W / ev. The two
// backends can be mounted at once in the settings tab cache.
function PermissionsMatrix({ backend, settings, saving, onChange, onRemove }: {
  backend: "iab" | "chrome"; settings: PermissionSettings; saving: boolean; onChange: SavePermissions; onRemove: (origin: string) => void;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const table = useRef<HTMLTableElement>(null);
  const id = backend === "iab" ? "browser-use-site-permissions" : "chrome-browser-use-site-permissions";
  const reducedMotionPreference = useAppStore(state => state.reducedMotionPreference);
  const [pageSize, setPageSize] = useState(3);
  const [offset, setOffset] = useState(0);
  const resources = visibleBrowserUseResources(settings, backend);
  const extension = "extension" in settings ? settings.extension : undefined;
  const maxOffset = Math.max(0, resources.length - pageSize);
  const currentOffset = Math.min(offset, maxOffset);
  const ruleFor = (origin: string | undefined, resource: BrowserUseResource) =>
    settings.blockingRules?.find((rule) =>
      (!rule.origin || rule.origin === origin) && (!rule.resource || rule.resource === resource),
    );
  useEffect(() => {
    const target = table.current;
    if (!target) return;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width <= 0) continue;
        if (entry.target === target.tHead) {
          target.tHead.style.setProperty("--permissions-header-height", `${height}px`);
        } else {
          setPageSize(width < 584 ? 1 : width < 752 ? 2 : 3);
          target.style.setProperty("--permissions-table-height", `${height}px`);
        }
      }
    });
    observer.observe(target);
    if (target.tHead) observer.observe(target.tHead);
    return () => observer.disconnect();
  }, []);
  const scroll = () => {
    const target = table.current;
    if (!target) return;
    const range = target.scrollWidth - target.clientWidth;
    setOffset(range === 0 ? 0 : Math.round(Math.abs(target.scrollLeft) / range * maxOffset));
  };
  const page = (direction: -1 | 1) => {
    const target = table.current;
    if (!target || maxOffset === 0) return;
    const next = Math.max(0, Math.min(maxOffset, (direction === 1 ? Math.floor(currentOffset / pageSize) + 1 : Math.ceil(currentOffset / pageSize) - 1) * pageSize));
    const reducedMotion = reducedMotionFor(reducedMotionPreference);
    target.scrollTo({ left: (target.scrollWidth - target.clientWidth) / maxOffset * next
      * (getComputedStyle(target).direction === "rtl" ? -1 : 1), behavior: reducedMotion ? "instant" : "smooth" });
  };
  const style = {
    "--browser-site-column": pageSize === 1 ? "96px" : "192px",
    gridTemplateColumns: `var(--browser-site-column) repeat(${resources.length}, calc((100% - var(--browser-site-column) - 56px) / ${Math.min(pageSize, resources.length)})) 56px`,
  } as CSSProperties;
  return <div className="settings-browser-permissions-viewport">
    <table ref={table} className="settings-browser-permissions-table" aria-label={t("网站权限")} data-cdp-enabled={resources.includes("fullCdp") ? "true" : "false"} data-page-size={pageSize} style={style} onScroll={scroll}>
      <thead>
        <tr>
          <th scope="col">{t("网站或模式")}</th>
          {resources.map(resource => <th key={resource} id={`${id}-column-${resource}`} scope="col">
            <div className="settings-browser-permission-cell">{t(resource === "download" ? "下载" : RESOURCE_LABELS[resource])}</div>
          </th>)}
          <th scope="col">
            {maxOffset > 0 && <div className="settings-browser-permissions-pager">
              <button type="button" aria-label={t("上一组权限")} disabled={currentOffset === 0} onClick={() => page(-1)}>
                <SourceNavigationChevronLeft size={16} aria-hidden="true" />
              </button>
              <button type="button" aria-label={t("下一组权限")} disabled={currentOffset >= maxOffset} onClick={() => page(1)}>
                <SourceNavigationChevronRight size={16} aria-hidden="true" />
              </button>
            </div>}
            <span className="sr-only">{t("操作")}</span>
          </th>
        </tr>
        <tr>
          <td role="rowheader"><span id={`${id}-default`}>{t("默认")}</span></td>
          {resources.map(resource => {
            const rule = ruleFor(undefined, resource);
            const locked = Boolean(settings.managedByPolicy || rule?.managed || (resource === "fullCdp" && settings.fullCdpBlockedByPolicy));
            return <td key={resource} headers={`${id}-column-${resource}`}><div className="settings-browser-permission-cell">
              <PermissionSelect extension={extension} locked={locked && Boolean(extension)}
                resource={resource} value={settings.defaults[resource]} defaultValue={settings.defaults[resource]}
                disabled={saving || locked} label={t("默认{permission}权限", { permission: t(RESOURCE_LABELS[resource]) })}
                onChange={value => void onChange({ operation: "default", resource, value: value as BrowserUsePermissionValue })} />
            </div></td>;
          })}
          <td />
        </tr>
      </thead>
      <tbody>{settings.sites.map((site, index) => {
        const siteLocked = Boolean(settings.managedByPolicy || site.managed);
        const siteNote = site.blockedReason
          || (site.networkBlocked ? (isEn ? "Blocked by network rule" : "受网络规则阻断") : undefined)
          || (site.managed ? (isEn ? "Managed by policy" : "由策略托管") : undefined);
        return <tr key={site.origin} data-managed={siteLocked ? "true" : undefined}>
          <td role="rowheader" title={siteNote ? `${site.origin} — ${siteNote}` : site.origin}>
            <span id={`${id}-origin-${index}`} className="settings-browser-permissions-origin">{site.origin}</span>
            {siteNote && <span className="settings-browser-site-lock-note"><LockKeyhole size={11} aria-hidden="true" />{siteNote}</span>}
          </td>
          {resources.map(resource => {
            const rule = ruleFor(site.origin, resource);
            const cellLocked = Boolean(siteLocked || rule?.managed || rule?.networkBlocked || site.networkBlocked);
            // A denied origin overrides every resource. Keep its saved values
            // intact, so removing the block restores the previous choices.
            const unavailable = resource !== "origin" && site.values.origin === "block";
            return <td key={resource} headers={`${id}-column-${resource}`}><div className="settings-browser-permission-cell">
              {unavailable ? <span className="settings-browser-permission-unavailable" aria-hidden="true">—</span> :
                <PermissionSelect extension={extension} locked={cellLocked && Boolean(extension)}
                  resource={resource} value={site.values[resource]} defaultValue={settings.defaults[resource]}
                  site disabled={saving || cellLocked} label={t("{origin} 的{permission}权限", { origin: site.origin, permission: t(RESOURCE_LABELS[resource]) })}
                  onChange={value => void onChange({ operation: "site", origin: site.origin, values: { [resource]: value } })} />}
            </div></td>;
          })}
          <td>
            <button type="button" className="settings-browser-remove-site" aria-label={t("移除 {origin} 的自定义权限", { origin: site.origin })}
              disabled={saving || siteLocked} onClick={() => onRemove(site.origin)}>
              <ClearSiteIcon size={14} aria-hidden="true" />
            </button>
          </td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

// 49173 webview 774230 yPJ0.eP / eA → R9U2.l and xqfF.R.
// Share the compact dialog's height animation, focus and outside-press handling.
function PermissionDialog({ title, description, onClose, onSubmit, children, actions }: {
  title: string; description: string;
  onClose: () => void; onSubmit: () => void; children?: ReactNode; actions: ReactNode;
}) {
  const trap = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  // The 49173 dialog keeps Escape and its corner close available while
  // submitting. Closing the view does not cancel a dispatched write.
  return createPortal(<SidebarCompactDialog dialogRef={trap}
    title={title} subtitle={description} backdropClassName="settings-browser-permission-dialog"
    closeButton={<CompactDialogClose onClose={onClose} />} actions={actions}
    onClose={onClose} onSubmit={event => { event.preventDefault(); onSubmit(); }}>
    {children}
  </SidebarCompactDialog>, document.body);
}

// A native write can settle after leaving the tab or after another dialog
// opened. Only the instance that submitted it can close or report the result.
function usePermissionWrite(onChange: SavePermissions, onClose: () => void) {
  const pending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => () => { pending.current = false; }, []);
  const commit = async (mutation: BrowserUseSettingsMutation) => {
    if (pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setError("");
    try {
      const saved = await onChange(mutation);
      if (pending.current && saved !== false) onClose();
    } catch (reason) {
      if (pending.current) setError(String(reason));
    } finally {
      if (pending.current) setSubmitting(false);
      pending.current = false;
    }
  };
  return { commit, submitting, error, clearError: () => setError("") };
}

function AddSiteDialog({ backend, settings, saving, onChange, onClose }: {
  backend: "iab" | "chrome"; settings: PermissionSettings; saving: boolean; onChange: SavePermissions; onClose: () => void;
}) {
  const { t } = useI18n();
  const [origin, setOrigin] = useState("");
  const [validation, setValidation] = useState<{ canonicalOrigin: string | null; failed?: boolean } | null>(null);
  const [values, setValues] = useState(EMPTY_VALUES);
  const [moreOptions, setMoreOptions] = useState(false);
  const write = usePermissionWrite(onChange, onClose);
  useEffect(() => {
    if (!origin) return;
    if (backend === "chrome") {
      // SOMd.W accepts bare hosts and patterns. The in-app parser instead
      // normalizes HTTP(S) origins through its native permission owner.
      const valid = Array.from(origin).length <= 4096 && !/[\p{White_Space}\p{C}]/u.test(origin);
      setValidation({ canonicalOrigin: valid ? origin : null });
      return;
    }
    let current = true;
    const validate = async () => {
      try {
        const canonicalOrigin = await embeddedBrowserValidateUseOrigin(origin);
        if (!current) return;
        setValidation(canonicalOrigin === undefined
          ? { canonicalOrigin: null, failed: true }
          : { canonicalOrigin });
      } catch {
        if (current) setValidation({ canonicalOrigin: null, failed: true });
      }
    };
    void validate();
    return () => { current = false; };
  }, [backend, origin]);
  const canonicalOrigin = validation?.canonicalOrigin;
  const invalid = canonicalOrigin === null && !validation?.failed;
  const existing = canonicalOrigin ? settings.sites.find(site => site.origin === canonicalOrigin) : undefined;
  const resources = visibleBrowserUseResources(settings, backend);
  const extension = "extension" in settings ? settings.extension : undefined;
  // 49173 yPJ0.ew / eP sends changed resources for in-app additions.
  // Only SOMd (188643) opts into clearing existing Chrome rules on add.
  const changes: Partial<typeof values> = {};
  for (const resource of resources) {
    const value = values[resource];
    if (value !== "default" || (backend === "chrome" && existing && existing.values[resource] !== "default")) {
      changes[resource] = value;
    }
  }
  const hasChanges = Object.keys(changes).length > 0;
  const requiresUnavailableApproval = resources.some(resource => values[resource] === "ask" && settings.defaults[resource] === "allow");
  const busy = saving || write.submitting;
  const blocked = busy || settings.managedByPolicy || existing?.managed || existing?.networkBlocked;
  const restricted = (resource: BrowserUseResource) => extension && settings.blockingRules?.some(rule =>
    (!rule.origin || rule.origin === canonicalOrigin) && (!rule.resource || rule.resource === resource)
      && (rule.managed || rule.networkBlocked));
  const canSubmit = !blocked && Boolean(canonicalOrigin) && hasChanges && !requiresUnavailableApproval
    && !resources.some(resource => values[resource] !== "default" && restricted(resource));
  const error = validation?.failed ? t("无法加载网站权限") : write.error;
  const submit = () => {
    if (!canSubmit || !canonicalOrigin) return;
    void write.commit({ operation: "site", origin: canonicalOrigin, values: changes });
  };
  return <PermissionDialog title={t("添加网站权限")} description={t("选择 MiniCode 在网站上的访问权限")}
    onClose={onClose} onSubmit={submit} actions={<>
      {!moreOptions && resources.length > 1 && <button type="button"
        className="mc-sidebar-compact-button settings-browser-more-permissions" data-color="ghost" disabled={busy}
        onClick={event => {
          event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
          setMoreOptions(true);
        }}>{t("更多选项")}</button>}
      <button type="button" className="mc-sidebar-compact-button" data-color="outline" disabled={busy}
        onClick={onClose}>{t("取消")}</button>
      <button type="submit" className="mc-sidebar-compact-button" data-color="primary" disabled={!canSubmit}
        aria-busy={write.submitting}>{write.submitting && <CompactDialogSavingIndicator />}{t("添加")}</button>
    </>}>
    <fieldset className="mc-sidebar-compact-section settings-browser-permission-form" disabled={busy}>
      <label className="settings-browser-permission-field">
        <span>{t("网站")}</span>
        <input className="mc-sidebar-rename-input" autoFocus aria-label={t("网站")} aria-invalid={invalid} aria-describedby={invalid ? "browser-use-add-origin-error" : undefined}
          placeholder="https://example.com" value={origin} onChange={event => {
            setValidation(null);
            setOrigin(event.currentTarget.value);
            write.clearError();
          }} />
        {invalid && <span id="browser-use-add-origin-error" role="alert" className="settings-browser-invalid-origin">
          {t("请输入有效的网站来源，例如 https://example.com 或 https://*.example.com")}
        </span>}
      </label>
      {(moreOptions ? resources : ["origin"] as const).map(resource =>
        <div key={resource} className="settings-browser-permission-field">
          <span>{t(RESOURCE_LABELS[resource])}</span>
          <PermissionSelect extension={extension} resource={resource} value={values[resource]} defaultValue={settings.defaults[resource]} site form
            disabled={Boolean(blocked || restricted(resource))} label={t("网站的{permission}权限", { permission: t(RESOURCE_LABELS[resource]) })}
            onChange={value => setValues(current => ({ ...current, [resource]: value }))} />
        </div>)}
      {canonicalOrigin && !hasChanges && <p role="status" className="settings-browser-permission-note">
        {t("这些权限与默认设置相同，添加此网站不会产生任何变化")}
      </p>}
      {error && <p role="alert" className="settings-browser-invalid-origin">{error}</p>}
    </fieldset>
  </PermissionDialog>;
}

function RemoveSiteDialog({ origin, managed, saving, onChange, onClose }: {
  origin: string; managed: boolean; saving: boolean; onChange: SavePermissions; onClose: () => void;
}) {
  const { t } = useI18n();
  const write = usePermissionWrite(onChange, onClose);
  const busy = saving || write.submitting;
  return <PermissionDialog title={t("移除 {origin} 的自定义权限？", { origin })}
    description={t("这会将此网站的自定义权限恢复为默认设置")}
    onClose={onClose} onSubmit={() => { if (!managed && !busy) void write.commit({ operation: "remove", origin }); }}
    actions={<>
      <button type="button" className="mc-sidebar-compact-button" data-color="ghost" autoFocus disabled={busy}
        onClick={onClose}>{t("取消")}</button>
      <button type="submit" className="mc-sidebar-compact-button" data-color="danger" disabled={busy || managed}
        aria-busy={write.submitting}>{write.submitting && <CompactDialogSavingIndicator />}{t("移除")}</button>
    </>}>
    {write.error && <p role="alert" className="mc-sidebar-compact-section settings-browser-invalid-origin">{write.error}</p>}
  </PermissionDialog>;
}
