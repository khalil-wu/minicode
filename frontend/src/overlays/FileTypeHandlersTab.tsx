import { useId, useMemo, useState } from "react";
import { FileViewerOptionIcon } from "./FileViewerOptionIcon";
import { SelectMenu } from "../components/SelectMenu";
import { usePluginViewerCatalog } from "../hooks/usePluginViewerCatalog";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { useI18n } from "../i18n";
import { LoaderCircle, Trash2 } from "../lib/icons";
import {
  BUILT_IN_VIEWER_SELECTION,
  matchingFileViewers,
  matchingUrlServersForOrigin,
  pluginViewerIdentity,
  preferredViewerStorageKey,
  savedUrlOrigins,
  visibleViewerExtensionsForHost,
  type PluginFileViewer,
  type PluginUrlViewerServer,
  type PreferredViewersMap,
} from "../lib/plugin-viewer-preferences";
import {
  removePreferredUrlViewer,
  savePreferredFileViewer,
  savePreferredUrlViewer,
  usePluginViewerPreferences,
} from "../lib/plugin-viewer-store";
import { SettingsHostIcon } from "./SettingsHostIcon";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { VIEWER_FILES_SETTING } from "./settings-search";
import "./FileTypeHandlersTab.css";

function RetryButton({ pending, onRetry, describedBy }: {
  pending: boolean;
  onRetry: () => void;
  describedBy?: string;
}) {
  const { formatMessage } = useI18n();
  return (
    <button
      type="button"
      className="settings-action-button file-type-handlers-retry"
      aria-describedby={describedBy}
      aria-busy={pending || undefined}
      disabled={pending}
      onClick={onRetry}
    >
      {pending && <span className="settings-refresh-spinner"><SettingsSourceIcon icon="spinner" size={12} /></span>}
      {formatMessage({ id: "common.retry", defaultMessage: "Retry" })}
    </button>
  );
}

interface FileExtensionRowProps {
  hostId: string;
  extension: string;
  catalog: readonly PluginFileViewer[];
  preferredViewers: PreferredViewersMap;
}

function FileExtensionRow({
  hostId,
  extension,
  catalog,
  preferredViewers,
}: FileExtensionRowProps) {
  const { t: tr, formatMessage } = useI18n();
  const labelId = useId();
  const [attempt, setAttempt] = useState<{
    selection: string;
    pending: boolean;
    showRetry: boolean;
  } | null>(null);

  const probeFilename = `.${extension}`;
  const matching = useMemo(
    () =>
      matchingFileViewers(probeFilename, catalog).sort((a, b) =>
        a.title.localeCompare(b.title),
      ),
    [catalog, probeFilename],
  );

  // sPQ7.E displays the exact preference. Only the file opener walks shorter suffixes.
  const displayedSelection = attempt?.selection ?? preferredViewers[preferredViewerStorageKey(hostId, extension)];

  const selectedViewer =
    displayedSelection && displayedSelection !== BUILT_IN_VIEWER_SELECTION
      ? matching.find((viewer) => pluginViewerIdentity(viewer) === displayedSelection)
      : undefined;

  const selectedLabel =
    displayedSelection === BUILT_IN_VIEWER_SELECTION
      ? formatMessage({ id: "settings.fileTypeHandlers.default" })
      : selectedViewer?.title ?? formatMessage({ id: "settings.fileTypeHandlers.unset" });

  const selectValue =
    displayedSelection === BUILT_IN_VIEWER_SELECTION
      ? BUILT_IN_VIEWER_SELECTION
      : selectedViewer
        ? displayedSelection!
        : "";

  const commitSelection = async (selection: string, isRetry = false) => {
    const request = { selection, pending: true, showRetry: isRetry };
    setAttempt(request);
    try {
      await savePreferredFileViewer(hostId, extension, selection);
      setAttempt(current => current === request ? null : current);
    } catch {
      setAttempt(current => current === request ? { selection, pending: false, showRetry: true } : current);
    }
  };

  return (
    <div className="settings-row" data-file-viewer-extension={extension}>
      <div className="settings-row-copy">
        <div className="settings-row-title">
          <span id={labelId} className="file-type-handlers-ext">.{extension}</span>
        </div>
        {attempt?.showRetry && (
          <div className="settings-row-description">
            <span role="alert">{formatMessage({ id: "settings.fileTypeHandlers.saveFailed" })}</span>
          </div>
        )}
      </div>
      <div className="settings-row-control">
        {attempt?.showRetry && (
          <RetryButton
            describedBy={labelId}
            pending={attempt.pending}
            onRetry={() => void commitSelection(attempt.selection, true)}
          />
        )}
        <SelectMenu
          className="settings-select settings-select-regular"
          popoverClassName="file-type-handlers-menu"
          itemRole="menuitemradio"
          hideTriggerIcon
          renderOptionIcon={value => {
            const viewer = matching.find(option => pluginViewerIdentity(option) === value);
            return viewer ? <FileViewerOptionIcon viewer={viewer} /> : null;
          }}
          triggerChevron="regular"
          ariaLabel={tr("选择 .{v0} 文件的查看器", { v0: extension })}
          value={selectValue}
          selectedLabel={selectedLabel}
          align="end"
          sideOffset={4}
          popoverMargin={1}
          menuMaxHeight="viewport"
          onValueChange={(nextValue) => {
            if (!nextValue) return;
            void commitSelection(nextValue);
          }}
        >
          <option value={BUILT_IN_VIEWER_SELECTION}>{formatMessage({ id: "settings.fileTypeHandlers.default" })}</option>
          {matching.map((viewer) => {
            const identity = pluginViewerIdentity(viewer);
            return (
              <option key={identity} value={identity}>
                {viewer.title}
              </option>
            );
          })}
        </SelectMenu>
      </div>
    </div>
  );
}

interface UrlOriginRowProps {
  preferenceKey: string;
  origin: string;
  serverKey: string;
  urlViewers: readonly PluginUrlViewerServer[];
}

function UrlOriginRow({
  preferenceKey,
  origin,
  serverKey,
  urlViewers,
}: UrlOriginRowProps) {
  const { t: tr } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failedAction, setFailedAction] = useState<
    { kind: "save"; serverKey: string } | { kind: "remove" } | null
  >(null);

  const matchingServers = useMemo(
    () => matchingUrlServersForOrigin(origin, urlViewers),
    [origin, urlViewers],
  );

  const displayedServerKey =
    failedAction?.kind === "save" ? failedAction.serverKey : serverKey;
  const matchedTitle = matchingServers.get(displayedServerKey);
  const selectedLabel = matchedTitle ?? tr("不可用");

  const runSave = async (nextServerKey: string) => {
    setBusy(true);
    setFailedAction(null);
    try {
      await savePreferredUrlViewer(preferenceKey, nextServerKey);
    } catch {
      setFailedAction({ kind: "save", serverKey: nextServerKey });
    } finally {
      setBusy(false);
    }
  };

  const runRemove = async () => {
    setBusy(true);
    setFailedAction(null);
    try {
      await removePreferredUrlViewer(preferenceKey);
    } catch {
      setFailedAction({ kind: "remove" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="file-type-handlers-row" data-url-viewer-origin={origin}>
      <div className="file-type-handlers-row-main">
        <span className="file-type-handlers-origin">{origin}</span>
        <div className="file-type-handlers-controls">
          <SelectMenu
            className="settings-select file-type-handlers-select"
            ariaLabel={tr("选择 {v0} 的 URL 查看器", { v0: origin })}
            value={matchedTitle ? displayedServerKey : ""}
            selectedLabel={selectedLabel}
            align="end"
            menuWidth={220}
            sideOffset={6}
            disabled={busy || matchingServers.size === 0}
            onValueChange={(nextKey) => {
              if (!nextKey || nextKey === serverKey) return;
              void runSave(nextKey);
            }}
          >
            {Array.from(matchingServers.entries()).map(([key, title]) => (
              <option key={key} value={key}>
                {title}
              </option>
            ))}
          </SelectMenu>
          <button
            type="button"
            className="file-type-handlers-remove"
            aria-label={tr("移除 {v0} 的 URL 查看器", { v0: origin })}
            title={tr("移除 {v0} 的 URL 查看器", { v0: origin })}
            disabled={busy}
            onClick={() => {
              void runRemove();
            }}
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      {failedAction && (
        <div className="file-type-handlers-alert" role="alert">
          <span>{tr("无法保存你的文件处理程序偏好设置")}</span>
          <button
            type="button"
            className="settings-action-button"
            aria-busy={busy}
            disabled={busy}
            onClick={() => {
              if (failedAction.kind === "save") {
                void runSave(failedAction.serverKey);
              } else {
                void runRemove();
              }
            }}
          >
            {tr("重试")}
          </button>
        </div>
      )}
    </div>
  );
}

export const FileTypeHandlersTab = ({ active = true }: { active?: boolean }) => {
  const { t: tr, formatMessage } = useI18n();
  const { hosts, hostId, error: hostError, loadHosts, selectHost } = useSettingsHost(active);
  const { preferredViewers, preferredUrlViewers } = usePluginViewerPreferences();
  const catalogState = usePluginViewerCatalog(hostId, active);

  const extensions = useMemo(
    () =>
      visibleViewerExtensionsForHost(
        hostId,
        preferredViewers,
        catalogState.catalog.fileViewers,
      ),
    [catalogState.catalog.fileViewers, hostId, preferredViewers],
  );

  const urlEntries = useMemo(
    () => savedUrlOrigins(preferredUrlViewers),
    [preferredUrlViewers],
  );

  const showCatalogLoading =
    catalogState.isPending && catalogState.catalog.fileViewers.length === 0;
  const filesTitle = formatMessage({ id: VIEWER_FILES_SETTING.titleId });
  const showFilesSection =
    extensions.length > 0 || catalogState.isError || showCatalogLoading;
  const showUrlsSection = urlEntries.length > 0;

  return (
    <div className="file-type-handlers-tab" data-settings-file-type-handlers-host={hostId}>
      {hosts.length > 1 && (
        <div className="file-type-handlers-host-row">
          <span className="file-type-handlers-host-label">{tr("主机")}</span>
          <SelectMenu
            className="settings-select"
            ariaLabel={tr("选择查看器主机")}
            value={hostId}
            align="end"
            menuWidth={240}
            sideOffset={6}
            menuTitle={tr("主机")}
            optionListMaxHeight={160}
            disabled={!active}
            onOpen={() => {
              void loadHosts();
            }}
            onValueChange={selectHost}
            renderOptionIcon={(value) => {
              const found = hosts.find((h) => h.id === value);
              return found ? <SettingsHostIcon host={found} /> : null;
            }}
          >
            {hosts.map((host) => (
              <option key={host.id} value={host.id}>
                {host.kind === "local" ? tr("本地主机") : host.displayName}
              </option>
            ))}
          </SelectMenu>
        </div>
      )}

      {hostError && (
        <p role="alert" className="file-type-handlers-alert">
          {hostError}
        </p>
      )}

      {showFilesSection && (
        <section
          className="file-type-handlers-section"
          data-settings-section="file-type-handlers-files"
        >
          <div
            className="settings-section-heading"
            id={VIEWER_FILES_SETTING.settingId}
            data-settings-search-entry={VIEWER_FILES_SETTING.settingId}
            role="group"
            aria-label={filesTitle}
            tabIndex={-1}
          >
            <div className="settings-section-title">{filesTitle}</div>
            <p className="settings-section-description">{formatMessage({ id: VIEWER_FILES_SETTING.descriptionId })}</p>
          </div>
          <div className="settings-card">
            {extensions.map((extension) => (
              <FileExtensionRow
                key={`${hostId}\0${extension}`}
                hostId={hostId}
                extension={extension}
                catalog={catalogState.catalog.fileViewers}
                preferredViewers={preferredViewers}
              />
            ))}
          </div>
          {catalogState.isError ? (
            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">
                  <span role="alert">{formatMessage({ id: "settings.fileTypeHandlers.loadFailed" })}</span>
                </div>
              </div>
              <div className="settings-row-control">
                <RetryButton pending={catalogState.isFetching} onRetry={catalogState.refetch} />
              </div>
            </div>
          ) : showCatalogLoading ? (
            <div className="settings-row" role="status">
              <span className="file-type-handlers-loading">
                <LoaderCircle className="settings-spin" aria-hidden="true" />
                <span>{formatMessage({ id: "settings.fileTypeHandlers.loading" })}</span>
              </span>
            </div>
          ) : null}
        </section>
      )}

      {showUrlsSection && (
        <section
          className="file-type-handlers-section"
          data-settings-section="file-type-handlers-urls"
        >
          <header className="settings-section-heading-row">
            <div>
              <div className="settings-section-title">{tr("URL")}</div>
              <p className="settings-section-description">
                {tr("选择用于打开特定来源链接的插件。")}
              </p>
            </div>
          </header>
          <div className="settings-card">
            {urlEntries.map((entry) => (
              <UrlOriginRow
                key={entry.preferenceKey}
                preferenceKey={entry.preferenceKey}
                origin={entry.origin}
                serverKey={entry.serverKey}
                urlViewers={catalogState.catalog.urlViewers}
              />
            ))}
          </div>
        </section>
      )}

      {!showFilesSection && !showUrlsSection && (
        <div className="settings-card">
          <div className="file-type-handlers-empty">
            {tr("当前主机尚未配置或安装文件与 URL 查看器插件。")}
          </div>
        </div>
      )}
    </div>
  );
};
