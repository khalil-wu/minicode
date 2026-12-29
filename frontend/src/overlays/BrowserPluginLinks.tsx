import { useMemo } from "react";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { usePluginViewerCatalog } from "../hooks/usePluginViewerCatalog";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { useI18n } from "../i18n";
import { pluginLinkGroups, type PluginUrlViewerServer } from "../lib/plugin-viewer-preferences";
import { FileViewerOptionIcon } from "./FileViewerOptionIcon";
import { pushToast } from "./ToastContainer";

// Settings must not disclose that a user has a URL association to an image host.
function inlineIcons(viewer: PluginUrlViewerServer) {
  const icons = Array.isArray(viewer.icons) ? viewer.icons : [viewer.icon];
  return icons.filter((icon): icon is NonNullable<typeof icon> => icon != null && typeof icon.src === "string"
    && /^data:image\/(png|webp|jpeg|gif);base64,/i.test(icon.src));
}

// 49173 FFAH.B → JqMS.K / JqMS.A. MiniCode has explicit origin bindings
// only. Keep them intact when a user switches off a plugin or it disappears.
export function BrowserPluginLinks() {
  const { formatMessage, t } = useI18n();
  const { preferences, pendingKeys, update } = useDesktopPreferences();
  const hostId = useSettingsHostStore(state => state.selectedHostId);
  const { catalog, isError } = usePluginViewerCatalog(hostId);
  const origins = preferences?.preferredUrlViewers;
  const groups = useMemo(() => origins && catalog.hostId === hostId && !isError
    ? pluginLinkGroups(catalog, origins)
    : [], [catalog, hostId, isError, origins]);
  if (!preferences || !groups.length) return null;
  const toggle = async (key: ReturnType<typeof pluginLinkGroups>[number]["key"], enabled: boolean) => {
    if (!await update({ [key]: enabled }, { silent: true })) pushToast(t("无法保存浏览器设置。"), "error");
  };
  return <section className="settings-group settings-browser-link-plugins">
    <h3 className="settings-group-title" id="file-handlers-urls" data-settings-search-entry="" tabIndex={-1}>
      {formatMessage({ id: "settings.browserUse.pluginLinks" })}
    </h3>
    <div className="settings-card">
      {groups.map(({ key, viewer, sites }) => {
        const enabled = preferences[key] !== false;
        const name = formatMessage({ id: "settings.browserUse.pluginLinks.name" }, { name: viewer.serverTitle || viewer.server });
        return <div key={key} className="settings-row">
          <div className="settings-row-copy">
            <FileViewerOptionIcon viewer={{ icons: inlineIcons(viewer) }} />
            <div className="settings-row-title">{name}<span>{sites.join(" ")}</span></div>
          </div>
          <div className="settings-row-control">
            <button
              type="button"
              className="settings-toggle"
              role="switch"
              aria-label={name}
              aria-checked={enabled}
              data-active={enabled}
              disabled={pendingKeys.has(key)}
              onClick={() => void toggle(key, !enabled)}
            ><span /></button>
          </div>
        </div>;
      })}
    </div>
  </section>;
}
