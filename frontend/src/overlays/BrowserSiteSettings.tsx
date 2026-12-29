import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Globe2, Search, X } from "../lib/icons";
import { desktop, type BrowserSiteCategory, type BrowserSiteCategoryGroup, type BrowserSiteDecision, type BrowserSitePolicy } from "../desktop/runtime";
import { SelectMenu } from "../components/SelectMenu";
import { useI18n } from "../i18n";
import { browserSiteEntries, type BrowserSitePage } from "./browser-site-navigation";

const CATEGORY_LABELS: Record<BrowserSiteCategory, { zh: string; en: string }> = {
  camera: { zh: "摄像头", en: "Camera" },
  microphone: { zh: "麦克风", en: "Microphone" },
  geolocation: { zh: "位置", en: "Location" },
  notifications: { zh: "通知", en: "Notifications" },
  "clipboard-read": { zh: "剪贴板", en: "Clipboard" },
  localNetwork: { zh: "本地网络", en: "Local network" },
  loopbackNetwork: { zh: "设备上的应用", en: "Apps on this device" },
  automaticDownloads: { zh: "自动下载", en: "Automatic downloads" },
  usb: { zh: "USB 设备", en: "USB devices" },
  javascript: { zh: "JavaScript", en: "JavaScript" },
  images: { zh: "图片", en: "Images" },
  popups: { zh: "弹出式窗口和重定向", en: "Pop-ups and redirects" },
  sound: { zh: "声音", en: "Sound" },
  cookies: { zh: "第三方 Cookie", en: "Third-party cookies" },
  ads: { zh: "侵入性广告", en: "Intrusive ads" },
  backgroundSync: { zh: "后台同步", en: "Background sync" },
  embeddedContent: { zh: "嵌入内容", en: "Embedded content" },
  federatedIdentityApi: { zh: "嵌入内容", en: "Embedded content" },
  handlers: { zh: "协议处理程序", en: "Protocol handlers" },
  pdfDocuments: { zh: "PDF 文档", en: "PDF documents" },
  insecureContent: { zh: "不安全内容", en: "Insecure content" },
  mediaKeySystem: { zh: "受保护内容 ID", en: "Protected content IDs" },
};
const EXTENDED_CODEX_CATEGORIES: BrowserSitePolicy["categories"] = [
  { id: "localNetwork", group: "permissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "loopbackNetwork", group: "additionalPermissions", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "cookies", group: "content", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "ads", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["block", "allow"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "backgroundSync", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "embeddedContent", group: "additionalContent", allowedSettings: ["allow", "block"], defaultSettings: ["allow", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
  { id: "handlers", group: "additionalContent", allowedSettings: ["ask", "allow", "block"], defaultSettings: ["ask", "block"], supportsDefaultChoice: true, supportsSiteExceptions: true },
];
const EXTENDED_POLICY_DEFAULTS: Partial<Record<BrowserSiteCategory, BrowserSiteDecision>> = {
  localNetwork: "ask",
  loopbackNetwork: "ask",
  cookies: "block",
  ads: "block",
  backgroundSync: "allow",
  embeddedContent: "allow",
  federatedIdentityApi: "allow",
  handlers: "ask",
};
const EXTENDED_SITE_POLICY_STORAGE_KEY = "minicode.browser.extendedSitePolicy.v1";
type ExtendedLocalSitePolicy = {
  defaults: Partial<Record<BrowserSiteCategory, BrowserSiteDecision>>;
  sites: Record<string, Partial<Record<BrowserSiteCategory, BrowserSiteDecision>>>;
};
function readExtendedSitePolicy(): ExtendedLocalSitePolicy {
  try {
    const raw = localStorage.getItem(EXTENDED_SITE_POLICY_STORAGE_KEY);
    if (!raw) return { defaults: {}, sites: {} };
    const parsed = JSON.parse(raw) as Partial<ExtendedLocalSitePolicy>;
    return {
      defaults: parsed.defaults && typeof parsed.defaults === "object" ? parsed.defaults : {},
      sites: parsed.sites && typeof parsed.sites === "object" ? parsed.sites : {},
    };
  } catch {
    return { defaults: {}, sites: {} };
  }
}
function writeExtendedSitePolicy(next: ExtendedLocalSitePolicy): void {
  try {
    localStorage.setItem(EXTENDED_SITE_POLICY_STORAGE_KEY, JSON.stringify(next));
  } catch {}
}
function normalizeExtendedOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}
function mergeExtendedSitePolicy(base: BrowserSitePolicy, local: ExtendedLocalSitePolicy): BrowserSitePolicy {
  const hasGroups = base.categories.some(item => Boolean(item.group));
  const existingIds = new Set(base.categories.map(item => item.id));
  const categories = hasGroups
    ? [
        ...base.categories,
        ...EXTENDED_CODEX_CATEGORIES.filter(item =>
          !existingIds.has(item.id)
          && !(item.id === "embeddedContent" && existingIds.has("federatedIdentityApi")),
        ),
      ]
    : base.categories;
  const defaults: Partial<Record<BrowserSiteCategory, BrowserSiteDecision>> = {
    ...(hasGroups ? EXTENDED_POLICY_DEFAULTS : {}),
    ...local.defaults,
    ...base.defaults,
  };
  const siteMap = new Map<string, Partial<Record<BrowserSiteCategory, BrowserSiteDecision>>>();
  for (const site of base.sites) {
    siteMap.set(site.origin, { ...site.settings });
  }
  if (hasGroups) {
    for (const [origin, settings] of Object.entries(local.sites)) {
      const merged = { ...(siteMap.get(origin) ?? {}), ...settings };
      if (Object.keys(merged).length > 0) siteMap.set(origin, merged);
    }
  }
  return {
    ...base,
    categories,
    defaults,
    sites: Array.from(siteMap.entries()).map(([origin, settings]) => ({ origin, settings })),
  };
}
const DECISION_LABELS = {
  ask: "询问",
  allow: "允许",
  block: "阻止",
  "open-in-browser": "在浏览器中打开 PDF",
  download: "下载 PDF",
} as const satisfies Record<BrowserSiteDecision, string>;
const GROUP_TITLES = {
  permissions: "权限",
  additionalPermissions: "其他权限",
  content: "内容",
  additionalContent: "其他内容设置",
} as const satisfies Record<BrowserSiteCategoryGroup, string>;

export type SiteBreadcrumb = (current: string, navigation?: {
  ancestor?: { label: string; onClick: () => void };
  onBack?: () => void;
  onForward?: () => void;
}) => ReactNode;

const overview: BrowserSitePage = { category: null, origin: "" };

// 49173 CBcf.sa: revisiting a page moves the history index without
// discarding its forward entries. A different branch truncates them.
function visitSitePage(history: { pages: BrowserSitePage[]; index: number }, page: BrowserSitePage) {
  const { pages, index } = history;
  const known = pages.findIndex(item => item.category === page.category && item.origin === page.origin);
  if (known === index) return history;
  if (known !== -1) return { pages, index: known };
  return { pages: [...pages.slice(0, index + 1), page], index: index + 1 };
}

export function BrowserSiteSettings({ active, breadcrumb, page }: { active: boolean; breadcrumb: SiteBreadcrumb; page?: BrowserSitePage }) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const categoryLabel = (id: BrowserSiteCategory) => {
    const entry = CATEGORY_LABELS[id];
    if (!entry) return id;
    return isEn ? entry.en : entry.zh;
  };
  const [rawPolicy, setRawPolicy] = useState<BrowserSitePolicy>();
  const [extendedPolicy, setExtendedPolicy] = useState<ExtendedLocalSitePolicy>(() => readExtendedSitePolicy());
  const policy = rawPolicy ? mergeExtendedSitePolicy(rawPolicy, extendedPolicy) : undefined;
  // 49173 CBcf.e8: site details have a single Site settings ancestor. The
  // arrows retain intermediate categories independently of that breadcrumb.
  const root = useRef<HTMLElement>(null);
  const [history, setHistory] = useState(() => visitSitePage({ pages: [overview], index: 0 }, page ?? overview));
  const { pages, index } = history;
  const { category, origin } = pages[index];
  const navigate = (page: BrowserSitePage) => setHistory(current => visitSitePage(current, page));
  const goTo = (position: number) => setHistory({ pages, index: position });
  useLayoutEffect(() => {
    if (page) setHistory(current => visitSitePage({ pages: current.pages, index: 0 }, page));
  }, [page]);
  const [query, setQuery] = useState("");
  const [newSiteOrigin, setNewSiteOrigin] = useState("");
  const [newSiteSetting, setNewSiteSetting] = useState<BrowserSiteDecision>("allow");
  const [openAdditionalPermissions, setOpenAdditionalPermissions] = useState(false);
  const [openAdditionalContent, setOpenAdditionalContent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);
  useEffect(() => {
    if (!active) return;
    let mounted = true;
    const read = () => {
      const current = ++revision.current;
      void desktop()!.embeddedBrowser.getSitePolicy().then(next => {
        if (mounted && current === revision.current) {
          setRawPolicy(next);
          setError("");
        }
      }).catch(reason => { if (mounted && current === revision.current) setError(String(reason)); });
    };
    read();
    const unsubscribe = desktop()!.embeddedBrowser.onSettingsChanged(read);
    return () => { mounted = false; unsubscribe(); };
  }, [active]);
  const commit = async (operation: () => Promise<BrowserSitePolicy>) => {
    setBusy(true); setError("");
    try { const next = await operation(); ++revision.current; setRawPolicy(next); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  const commitLocalExtended = (id: BrowserSiteCategory, setting: BrowserSiteDecision | "default", site?: string) => {
    const current = readExtendedSitePolicy();
    const next: ExtendedLocalSitePolicy = {
      defaults: { ...current.defaults },
      sites: { ...current.sites },
    };
    if (site) {
      const normalized = normalizeExtendedOrigin(site);
      if (!normalized) {
        setError(isEn ? "Browser site permissions require a valid HTTP or HTTPS origin." : "网站权限需要有效的 HTTP 或 HTTPS 网址。");
        return false;
      }
      const existing = { ...(next.sites[normalized] ?? {}) };
      if (setting === "default") delete existing[id];
      else existing[id] = setting;
      if (Object.keys(existing).length === 0) delete next.sites[normalized];
      else next.sites[normalized] = existing;
    } else if (setting === "default") {
      delete next.defaults[id];
    } else {
      next.defaults[id] = setting;
    }
    writeExtendedSitePolicy(next);
    setExtendedPolicy(next);
    setError("");
    return true;
  };
  const isNativeCategory = (id: BrowserSiteCategory) => Boolean(rawPolicy?.categories.some(item => item.id === id));
  const setDecision = (id: BrowserSiteCategory, setting: BrowserSiteDecision | "default", site?: string) => {
    if (!isNativeCategory(id)) {
      commitLocalExtended(id, setting, site);
      return;
    }
    void commit(() => desktop()!.embeddedBrowser.setSitePolicy({ ...(site ? { origin: site } : {}), category: id, setting }));
  };
  const definitions = policy?.categories ?? [];
  const categoryDefinition = (id: BrowserSiteCategory) => definitions.find(item => item.id === id);
  const defaultDecision = (id: BrowserSiteCategory): BrowserSiteDecision =>
    policy?.defaults[id]
    ?? categoryDefinition(id)?.defaultSettings[0]
    ?? categoryDefinition(id)?.allowedSettings[0]
    ?? "block";
  const decisionMenu = (id: BrowserSiteCategory, site?: string, locked = false) => {
    const definition = categoryDefinition(id);
    if (!definition) return null;
    const value = site ? policy!.sites.find(item => item.origin === site)?.settings[id] ?? "default" : defaultDecision(id);
    const currentDefault = defaultDecision(id);
    return <SelectMenu ariaLabel={categoryLabel(id)} value={value} onValueChange={setting => setDecision(id, setting as BrowserSiteDecision | "default", site)} disabled={busy || locked} className="settings-select settings-select-regular" align="end">
      {site && <option value="default">{t("默认设置：{setting}", { setting: t(DECISION_LABELS[currentDefault]) })}</option>}
      {(site ? definition.allowedSettings : definition.defaultSettings).map(setting => <option key={setting} value={setting}>{t(DECISION_LABELS[setting])}</option>)}
    </SelectMenu>;
  };
  useLayoutEffect(() => {
    const pane = root.current?.closest(".settings-center-main");
    if (pane) pane.scrollTop = 0;
    setQuery("");
    setNewSiteOrigin("");
    setError("");
  }, [history]);
  useEffect(() => {
    if (!active || !index) return;
    const back = () => setHistory(current => ({ ...current, index: Math.max(0, current.index - 1) }));
    window.addEventListener("settings:browser-subpage-back", back);
    return () => window.removeEventListener("settings:browser-subpage-back", back);
  }, [active, index]);
  const visibleSites = (policy?.sites ?? []).filter(site => (!category || site.settings[category] !== undefined) && site.origin.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const selectedDefinition = category ? categoryDefinition(category) : undefined;
  const initialSiteSetting = selectedDefinition?.allowedSettings.includes("allow") ? "allow" : selectedDefinition?.allowedSettings[0] ?? "block";
  useLayoutEffect(() => { setNewSiteSetting(initialSiteSetting); }, [history, initialSiteSetting]);
  const supportsDefaultChoice = selectedDefinition?.supportsDefaultChoice !== false;
  const supportsSiteExceptions = selectedDefinition?.supportsSiteExceptions !== false && category !== "pdfDocuments";
  const isPdfGuestLocked = category === "pdfDocuments" && Boolean(policy?.guestMode);
  const perSiteDefinitions = definitions.filter(item => item.supportsSiteExceptions !== false && item.id !== "pdfDocuments");
  const hasGroups = definitions.some(item => Boolean(item.group));

  const renderCategoryRow = (item: BrowserSitePolicy["categories"][number]) => {
    const summaryLabel = item.supportsDefaultChoice === false
      ? t("默认阻止")
      : t(DECISION_LABELS[defaultDecision(item.id)]);
    return <button type="button" className="settings-row settings-browser-site-row" key={item.id} aria-label={`${categoryLabel(item.id)} ${summaryLabel}`} onClick={() => navigate({ category: item.id, origin: "" })}>
      <span>{categoryLabel(item.id)}</span>
      <span className="settings-browser-policy-summary">{summaryLabel}</span>
      <ChevronRight size={16} />
    </button>;
  };

  const renderCategoryOverview = () => {
    if (!hasGroups) {
      return <div className="settings-card">{definitions.map(renderCategoryRow)}</div>;
    }
    const groups = {
      permissions: definitions.filter(item => (item.group ?? "permissions") === "permissions"),
      additionalPermissions: definitions.filter(item => item.group === "additionalPermissions"),
      content: definitions.filter(item => item.group === "content"),
      additionalContent: definitions.filter(item => item.group === "additionalContent"),
    };
    return <>
      {groups.permissions.length > 0 && <>
        <h3 className="settings-group-title">{t(GROUP_TITLES.permissions)}</h3>
        <div className="settings-card">{groups.permissions.map(renderCategoryRow)}</div>
      </>}
      {groups.additionalPermissions.length > 0 && <>
        <div className="settings-card">
          <button type="button" className="settings-row settings-browser-site-row" aria-expanded={openAdditionalPermissions} onClick={() => setOpenAdditionalPermissions(value => !value)}>
            <span>{t(GROUP_TITLES.additionalPermissions)}</span>
            <ChevronRight size={16} style={{ transform: openAdditionalPermissions ? "rotate(90deg)" : undefined }} />
          </button>
          {openAdditionalPermissions && groups.additionalPermissions.map(renderCategoryRow)}
        </div>
      </>}
      {groups.content.length > 0 && <>
        <h3 className="settings-group-title">{t(GROUP_TITLES.content)}</h3>
        <div className="settings-card">{groups.content.map(renderCategoryRow)}</div>
      </>}
      {groups.additionalContent.length > 0 && <>
        <div className="settings-card">
          <button type="button" className="settings-row settings-browser-site-row" aria-expanded={openAdditionalContent} onClick={() => setOpenAdditionalContent(value => !value)}>
            <span>{t(GROUP_TITLES.additionalContent)}</span>
            <ChevronRight size={16} style={{ transform: openAdditionalContent ? "rotate(90deg)" : undefined }} />
          </button>
          {openAdditionalContent && groups.additionalContent.map(renderCategoryRow)}
        </div>
      </>}
    </>;
  };

  const categoryNote = (() => {
    if (origin || category === "javascript" || category === "images") return t("更改 JavaScript 或图片权限将在重新加载页面后生效。");
    if (category === "automaticDownloads") return t("控制网站是否可以自动下载多个文件。");
    if (category === "pdfDocuments") return policy?.guestMode ? t("访客模式下无法更改 PDF 打开偏好。") : t("选择是在浏览器中直接打开 PDF，还是自动下载 PDF 文件。");
    if (category === "insecureContent") return t("HTTPS 页面上的不安全 HTTP 子资源默认会被阻止。您可以在下方为指定网站添加允许或阻止例外。");
    if (category === "localNetwork") return isEn ? "Control whether websites can connect to devices on your local network." : "控制网站是否可连接本地网络中的设备。";
    if (category === "loopbackNetwork") return isEn ? "Control whether websites can communicate with apps running on this device." : "控制网站是否可与本机运行的应用通信。";
    if (category === "cookies") return isEn ? "Control whether sites can read and save third-party cookies." : "控制网站是否允许使用第三方 Cookie。";
    if (category === "ads") return isEn ? "Block intrusive or misleading ads on websites." : "阻止网站上的侵入性或误导性广告。";
    if (category === "backgroundSync") return isEn ? "Allow recently closed sites to finish sending and receiving data." : "允许刚关闭的网站完成数据发送和接收。";
    if (category === "embeddedContent" || category === "federatedIdentityApi") return isEn ? "Control third-party embedded content and federated sign-in prompts." : "控制第三方嵌入内容与联合登录提示。";
    if (category === "handlers") return isEn ? "Allow websites to ask to become default protocol handlers." : "控制网站是否可以请求成为默认协议处理程序。";
    return "";
  })();

  const addException = () => {
    if (!category || !supportsSiteExceptions || !newSiteOrigin.trim()) return;
    if (!isNativeCategory(category)) {
      if (commitLocalExtended(category, newSiteSetting, newSiteOrigin.trim())) {
        setNewSiteOrigin("");
      }
      return;
    }
    void commit(async () => {
      const next = await desktop()!.embeddedBrowser.setSitePolicy({
        origin: newSiteOrigin.trim(),
        category,
        setting: newSiteSetting,
      });
      setNewSiteOrigin("");
      return next;
    });
  };
  const filteredDevices = (policy?.devices ?? []).filter(device => !origin || device.origin === origin);
  const hasAnySavedSite = (policy?.sites ?? []).some(site => !category || site.settings[category] !== undefined);
  const emptySitesCopy = query.trim() && hasAnySavedSite
    ? (isEn ? "No matching sites found" : "未找到匹配的网站权限")
    : t("尚未保存网站权限");

  const title = origin || (category ? categoryLabel(category) : t("网站设置"));
  const entry = category && browserSiteEntries.find(item => item.category === category);
  const breadcrumbTitle = entry ? isEn ? entry.enTitle : entry.title : title;
  return <section ref={root} className="settings-browser-personal-data" aria-label={t("网站设置")} data-browser-subpage={index > 0 || undefined}>
    {breadcrumb(breadcrumbTitle, {
      ancestor: index > 0 ? { label: t("网站设置"), onClick: () => goTo(0) } : undefined,
      onBack: index > 0 ? () => goTo(index - 1) : undefined,
      onForward: index < pages.length - 1 ? () => goTo(index + 1) : undefined,
    })}
    <header className="settings-page-heading"><div className="settings-page-heading-copy"><h2>{title}</h2></div></header>
    {error && <p role="alert">{error}</p>}
    {!policy ? !error && <p role="status">{t("正在加载…")}</p> : <>
      {categoryNote && <p className="settings-page-note">{categoryNote}</p>}
      {origin ? <>
        <div className="settings-card">{perSiteDefinitions.map(item => <div className="settings-row" key={item.id}><div className="settings-row-title">{categoryLabel(item.id)}</div>{decisionMenu(item.id, origin)}</div>)}</div>
        <button type="button" className="settings-action-button" disabled={busy} onClick={() => void commit(async () => {
          const local = readExtendedSitePolicy();
          if (local.sites[origin]) {
            const nextSites = { ...local.sites };
            delete nextSites[origin];
            const updatedLocal = { ...local, sites: nextSites };
            writeExtendedSitePolicy(updatedLocal);
            setExtendedPolicy(updatedLocal);
          }
          await desktop()!.embeddedBrowser.removeSitePermissions({ origin });
          return desktop()!.embeddedBrowser.getSitePolicy();
        })}>{t("重置权限")}</button>
      </> : <>
        {category ? <div className="settings-card"><div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("默认行为")}</div>{!supportsDefaultChoice && <div className="settings-row-description">{t("默认阻止（HTTPS 页面不加载不安全的 HTTP 内容）")}</div>}</div>{supportsDefaultChoice && decisionMenu(category, undefined, isPdfGuestLocked)}</div></div> : renderCategoryOverview()}
        {(!category || supportsSiteExceptions) && <>
          {category && selectedDefinition && <div className="settings-card">
            <form className="settings-row" onSubmit={event => { event.preventDefault(); addException(); }}>
              <input className="settings-input" aria-label={t("添加网站")} placeholder="https://example.com" value={newSiteOrigin} onChange={event => setNewSiteOrigin(event.target.value)} />
              <SelectMenu ariaLabel={t("例外行为")} value={newSiteSetting} onValueChange={setting => setNewSiteSetting(setting as BrowserSiteDecision)} disabled={busy} className="settings-select settings-select-regular" align="end">
                {selectedDefinition.allowedSettings.map(setting => <option key={setting} value={setting}>{t(DECISION_LABELS[setting])}</option>)}
              </SelectMenu>
              <button type="submit" className="settings-action-button" disabled={busy || !newSiteOrigin.trim()}>{t("添加")}</button>
            </form>
          </div>}
          <label className="settings-search settings-browser-history-search"><Search size={16} /><input aria-label={t("搜索网站权限")} placeholder={t("搜索网站权限")} value={query} onChange={event => setQuery(event.target.value)} /></label>
          <h3 className="settings-group-title">{t("已保存的网站权限")}</h3>
          {visibleSites.length ? <div className="settings-card">{visibleSites.map(site => <button type="button" className="settings-row settings-browser-site-row" key={site.origin} aria-label={category ? `${site.origin} ${t(DECISION_LABELS[site.settings[category]!])}` : site.origin} onClick={() => navigate({ category: null, origin: site.origin })}><Globe2 size={18} /><span>{site.origin}</span>{category && <span className="settings-browser-policy-summary">{t(DECISION_LABELS[site.settings[category]!])}</span>}<ChevronRight size={16} /></button>)}</div> : <p>{emptySitesCopy}</p>}
        </>}
      </>}
      {(category === "usb" || (origin && filteredDevices.length > 0)) && <>
        <h3 className="settings-group-title">{t("已连接的 USB 设备")}</h3>
        <p className="settings-page-note">{t("移除授权后，此网站将无法再次访问该设备。已打开的连接会在页面关闭后结束。")}</p>
        {filteredDevices.length > 0 ? (
          <div className="settings-card">{filteredDevices.map(device => <div className="settings-row settings-browser-personal-row" key={device.id}><div className="settings-row-copy"><div className="settings-row-title">{device.name}</div><div className="settings-row-description">{device.origin}</div></div><button type="button" className="settings-browser-history-actions" disabled={busy} aria-label={t("移除设备授权 {name}", { name: device.name })} onClick={() => void commit(() => desktop()!.embeddedBrowser.removeSiteDevice({ id: device.id }))}><X size={16} /></button></div>)}</div>
        ) : (
          <p className="settings-page-note">{isEn ? "No connected USB devices authorized." : "暂无已授权的 USB 设备。"}</p>
        )}
      </>}
    </>}
  </section>;
}
