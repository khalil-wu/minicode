import { lazy, Suspense } from "react";
import { SelectMenu } from "../components/SelectMenu";
import type { DesktopPreferences, DesktopPreferencesPatch } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { BrowserSettingsToolbar } from "./BrowserHistorySettings";
import type { BrowserPluginLinkGroups } from "./BrowserPluginLinks";
import { BROWSER_LINK_SETTINGS } from "./settings-search";

type LinkPreferences = Pick<DesktopPreferences, "urlOpenTarget" | "localUrlOpenTarget">;
type UpdatePreference = (patch: DesktopPreferencesPatch) => void;

const BrowserPluginLinks = lazy(() =>
  import("./BrowserPluginLinks").then(module => ({ default: module.BrowserPluginLinks })),
);

// 49173 CBcf.ta and CBcf.tt use the same menu, including the order of the
// destinations. Only the web default is nested under qAOP.l.
function DestinationRow({ local = false, preferences, update }: {
  local?: boolean;
  preferences: LinkPreferences;
  update: UpdatePreference;
}) {
  const { formatMessage } = useI18n();
  const key = local ? "localUrlOpenTarget" : "urlOpenTarget";
  const entry = local ? BROWSER_LINK_SETTINGS.localUrls : BROWSER_LINK_SETTINGS.webDefault;
  const title = formatMessage({ id: entry.titleId });
  const externalLabelId = local
    ? "settings.browserUse.localUrlOpenTarget.externalBrowser.label"
    : "settings.general.openLinkInTargetPreference.externalBrowser.label";
  return <div className="settings-row" id={entry.settingId} data-settings-search-entry="" tabIndex={-1}>
    <div className="settings-row-copy">
      <div className="settings-row-title">{title}</div>
      <div className="settings-row-description">{formatMessage({ id: entry.descriptionId })}</div>
    </div>
    <div className="settings-row-control">
      <SelectMenu
        ariaLabel={title}
        className="settings-select settings-select-regular"
        itemRole="menuitem"
        align="end"
        menuWidth={220}
        sideOffset={5}
        popoverClassName="settings-browser-destination-menu"
        value={preferences[key]}
        onValueChange={value => {
          if (value === "in-app-browser" || value === "external-browser") {
            update(local ? { localUrlOpenTarget: value } : { urlOpenTarget: value });
          }
        }}
      >
        <option value="in-app-browser">MiniCode</option>
        <option value="external-browser">{formatMessage({ id: externalLabelId })}</option>
      </SelectMenu>
    </div>
  </div>;
}

export function BrowserLinkRows({ preferences, update, onManage }: {
  preferences: LinkPreferences;
  update: UpdatePreference;
  onManage: () => void;
}) {
  const { formatMessage } = useI18n();
  const { openLinks } = BROWSER_LINK_SETTINGS;
  const title = formatMessage({ id: openLinks.titleId });
  const manage = formatMessage({ id: "settings.browserUse.browserSettings.manage" });
  return <>
    <div className="settings-row" id={openLinks.settingId}>
      <div className="settings-row-copy">
        <div className="settings-row-title">{title}</div>
        <div className="settings-row-description">{formatMessage({ id: openLinks.descriptionId })}</div>
      </div>
      <div className="settings-row-control">
        <button type="button" className="settings-action-button" aria-label={`${title} ${manage}`} onClick={onManage}>{manage}</button>
      </div>
    </div>
    <DestinationRow local preferences={preferences} update={update} />
  </>;
}

export function BrowserLinkDestinations({ active, preferences, error, update, panelToolbar, pluginLinks, onBack }: {
  active: boolean;
  preferences: LinkPreferences | null;
  error: string;
  update: UpdatePreference;
  panelToolbar?: HTMLDivElement | null;
  pluginLinks?: BrowserPluginLinkGroups;
  onBack: () => void;
}) {
  const { formatMessage } = useI18n();
  const title = formatMessage({ id: "settings.browserUse.linkDestinations.title" });
  return <section className="settings-browser-destinations" aria-label={title}>
    <BrowserSettingsToolbar active={active} panelToolbar={panelToolbar} current={title} onBack={onBack} />
    <header className="settings-page-heading">
      <div className="settings-page-heading-copy">
        <h1 id={BROWSER_LINK_SETTINGS.openLinks.settingId} data-settings-search-entry="" tabIndex={-1}>{title}</h1>
      </div>
    </header>
    {error && <p role="alert">{error}</p>}
    {preferences && <div className="settings-card"><DestinationRow preferences={preferences} update={update} /></div>}
    {active && pluginLinks && pluginLinks.length > 0 &&
      <Suspense fallback={null}><BrowserPluginLinks groups={pluginLinks} /></Suspense>}
  </section>;
}
