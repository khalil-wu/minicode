import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, LoaderCircle, Trash2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { isImeComposingEvent, useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import type { PluginEntry, PluginMarketplace } from "./PluginsTab";
import { MarketplaceIcon } from "./MarketplaceIcon";

export const marketplaceName = (source: PluginMarketplace) => source.interface?.displayName || source.name;
const isGit = (source: PluginMarketplace) => ["git", "github"].includes(source.source.source);

export interface MarketplaceLoadError {
  marketplacePath: string;
  message: string;
}

export function MarketplaceSettings({ marketplaces, search, loading, error, partialErrors, busy, upgrading, onRetry, onUpgrade, onRemove }: {
  marketplaces: PluginMarketplace[]; search: string; loading: boolean; error: string;
  partialErrors?: MarketplaceLoadError[]; busy: boolean;
  upgrading?: string; onRetry: () => void; onUpgrade: (source: PluginMarketplace) => void; onRemove: (source: PluginMarketplace) => void;
}) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const query = search.trim().toLocaleLowerCase();
  const visibleMarketplaces = marketplaces.filter(source => !source.isBuiltIn && source.isConfigured !== false);
  const sources = visibleMarketplaces.filter(source => `${source.name} ${marketplaceName(source)} ${source.materialized_path || ""}`.toLocaleLowerCase().includes(query));
  const derivedPartialErrors: MarketplaceLoadError[] = partialErrors ?? visibleMarketplaces
    .filter(source => Boolean(source.error))
    .map(source => ({ marketplacePath: source.materialized_path || marketplaceName(source), message: source.error! }));
  const shownPartialErrors = derivedPartialErrors.slice(0, 3);
  const hiddenPartialErrorCount = derivedPartialErrors.length - shownPartialErrors.length;
  return <section className="plugin-marketplace-settings" aria-label={t("插件市场")}>
    {loading && marketplaces.length === 0 && <div className="settings-mcp-empty">{formatMessage({ id: "skills.appsPage.marketplace.loading", defaultMessage: "Loading marketplaces…" })}</div>}
    {error && <div className="plugin-load-error" role="alert"><div><strong>{formatMessage({ id: "skills.appsPage.marketplace.loadError.title", defaultMessage: "Unable to load marketplaces" })}</strong><code>{error}</code></div><button type="button" disabled={loading} onClick={onRetry}>{formatMessage({ id: "skills.appsPage.marketplace.loadError.retry", defaultMessage: isEn ? "Retry" : "重试" })}</button></div>}
    {!error && derivedPartialErrors.length > 0 && <div className="plugin-load-error plugin-partial-load-error" role="alert" data-testid="marketplace-partial-load-error">
      <div>
        <strong>{formatMessage({ id: "skills.appsPage.marketplace.partialLoadError.title", defaultMessage: isEn ? "Some marketplaces could not be loaded" : "部分插件市场无法加载" })}</strong>
        <div className="plugin-partial-load-error-list">
          {shownPartialErrors.map((entry, index) => <div key={`${entry.marketplacePath}:${index}`} className="plugin-partial-load-error-item">
            <code className="plugin-partial-load-error-path">{entry.marketplacePath}</code>
            <span>{entry.message}</span>
          </div>)}
          {hiddenPartialErrorCount > 0 && <div className="plugin-partial-load-error-more">
            {formatMessage(
              {
                id: "skills.appsPage.marketplace.partialLoadError.more",
                defaultMessage: isEn
                  ? "{count, plural, one {# more marketplace could not be loaded} other {# more marketplaces could not be loaded}}"
                  : "还有 {count} 个插件市场无法加载",
              },
              { count: hiddenPartialErrorCount },
            )}
          </div>}
        </div>
      </div>
      <button type="button" disabled={loading || busy} onClick={onRetry}>{formatMessage({ id: "skills.appsPage.marketplace.partialLoadError.retry", defaultMessage: isEn ? "Retry" : "重试" })}</button>
    </div>}
    {!error && sources.map(source => {
      const canUpgrade = isGit(source);
      const isUpgradingThis = upgrading === source.name && canUpgrade;
      const actionsDisabled = busy || Boolean(upgrading);
      return <article className="plugin-marketplace-row" key={source.name}>
      <MarketplaceIcon />
      <div className="plugin-marketplace-copy"><strong>{marketplaceName(source)}</strong><span>{formatMessage({ id: "skills.appsPage.marketplace.pluginCount", defaultMessage: "{count, plural, one {# plugin} other {# plugins}}" }, { count: source.plugins.length })}</span>
        {source.materialized_path && <span className="plugin-marketplace-path" title={source.materialized_path}>{source.materialized_path}</span>}
        {source.error && <code>{source.error}</code>}
      </div>
      {source.canManage !== false && <><button type="button" className="settings-action-button" disabled={actionsDisabled || !canUpgrade}
        title={canUpgrade ? formatMessage({ id: "skills.appsPage.marketplace.upgrade", defaultMessage: isEn ? "Upgrade marketplace" : "升级插件市场" }) : formatMessage({ id: "skills.appsPage.marketplace.upgrade.localDisabled", defaultMessage: "Only Git marketplaces can be upgraded" })}
        aria-busy={isUpgradingThis || undefined} aria-label={t("升级插件市场 {name}", { name: marketplaceName(source) })} onClick={() => onUpgrade(source)}>{isUpgradingThis && <LoaderCircle size={13} className="settings-spin" />}{t("升级")}</button>
      <button type="button" className="settings-icon-button" disabled={actionsDisabled} title={formatMessage({ id: "skills.appsPage.marketplace.remove", defaultMessage: isEn ? "Remove marketplace" : "移除插件市场" })}
        aria-label={t("移除插件市场 {name}", { name: marketplaceName(source) })} onClick={() => onRemove(source)}><Trash2 size={16} /></button></>}
    </article>;
    })}
    {!loading && !error && sources.length === 0 && <div className="settings-mcp-empty">{t("没有找到插件市场")}</div>}
  </section>;
}

export function MarketplaceRemoveDialog({ active = true, marketplace, onLoadInstalled, onUninstall, onRefreshRuntime, onRemove, onClose }: {
  active?: boolean;
  marketplace: PluginMarketplace; onLoadInstalled: (marketplace: string, signal: AbortSignal) => Promise<PluginEntry[]>;
  onUninstall: (plugin: PluginEntry) => Promise<string[]>; onRefreshRuntime: () => Promise<void>;
  onRemove: () => Promise<void>; onClose: () => void;
}) {
  const { t, formatMessage } = useI18n();
  const dialog = useFocusTrap(active);
  useWorkbenchFocusGuard(active);
  const loadInstalled = useRef(onLoadInstalled).current;
  const [plugins, setPlugins] = useState<PluginEntry[]>();
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [completed, setCompleted] = useState(0);
  const [running, setRunning] = useState(false);
  const [runtimePending, setRuntimePending] = useState(false);
  const loadController = useRef<AbortController>();
  const removalController = useRef<AbortController>();
  const load = async () => {
    loadController.current?.abort();
    const controller = new AbortController(); loadController.current = controller;
    setLoadError(""); setPlugins(undefined);
    try {
      const inventory = await loadInstalled(marketplace.name, controller.signal);
      if (!controller.signal.aborted) setPlugins(inventory);
    } catch (cause) {
      if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const loadedTarget = useRef<{ name: string; fn: typeof onLoadInstalled } | null>(null);
  useEscapeKey(() => { if (!running) onClose(); }, active, dialog);
  useEffect(() => {
    if (!active) return;
    const loaded = loadedTarget.current;
    if (loaded && loaded.name === marketplace.name && loaded.fn === loadInstalled) return;
    loadedTarget.current = { name: marketplace.name, fn: loadInstalled };
    void load();
  }, [active, marketplace.name, loadInstalled]);
  useEffect(() => () => { loadController.current?.abort(); removalController.current?.abort(); }, []);
  const remove = async () => {
    if (!active || running || plugins === undefined || Boolean(loadError)) return;
    const controller = new AbortController(); removalController.current = controller;
    setRunning(true); setError("");
    let done = completed;
    try {
      if (runtimePending) { await onRefreshRuntime(); controller.signal.throwIfAborted(); setRuntimePending(false); }
      for (const plugin of plugins!.slice(done)) {
        const errors = await onUninstall(plugin);
        controller.signal.throwIfAborted();
        done += 1; setCompleted(done);
        if (errors.length) { setRuntimePending(true); throw new Error(errors.join("\n")); }
      }
      await onRemove(); controller.signal.throwIfAborted(); onClose();
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (!controller.signal.aborted) setRunning(false); }
  };
  if (!active) return null;
  return createPortal(<div className="plugin-marketplace-backdrop" ref={dialog} onClick={() => { if (!running) onClose(); }}>
    <form className="plugin-marketplace-dialog plugin-marketplace-remove" role="dialog" aria-modal="true" aria-labelledby="marketplace-remove-title"
      onClick={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); void remove(); }}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isImeComposingEvent(event)) { event.stopPropagation(); return; }
        event.preventDefault(); event.stopPropagation(); if (active && !running) onClose();
      }}>
      <header><h2 id="marketplace-remove-title">{t("移除“{name}”？", { name: marketplaceName(marketplace) })}</h2></header>
      {!running && <button type="button" className="plugin-marketplace-close" aria-label={t("关闭")} onClick={onClose}><X size={16} /></button>}
      {loadError ? <div className="plugin-marketplace-submit-error" role="alert"><p>{formatMessage({ id: "skills.appsPage.marketplace.removeDialog.pluginsError", defaultMessage: "Unable to load installed plugins" })}</p><code>{loadError}</code><button type="button" className="settings-action-button" onClick={() => void load()}>{t("重试")}</button></div>
        : plugins === undefined ? <div role="status">{formatMessage({ id: "skills.appsPage.marketplace.removeDialog.loadingPlugins", defaultMessage: "Loading installed plugins…" })}</div>
        : plugins.length === 0 ? <p>{t("除非再次添加此插件市场，否则其中的插件将不会出现或可供安装。")}</p>
        : <><p>{t("以下插件将被卸载，只有再次添加此插件市场后才能重新安装。")}</p>
          <ul className="plugin-marketplace-removal-list" aria-live="polite">{plugins.map((plugin, index) => <li key={plugin.id || plugin.name}>
            <span>{plugin.displayName || plugin.name}</span>{index < completed ? <span><Check size={14} />{formatMessage({ id: "skills.appsPage.marketplace.removeDialog.uninstalled", defaultMessage: "Uninstalled" })}</span>
              : running && index === completed ? <span><LoaderCircle size={14} className="settings-spin" />{t("正在卸载")}</span> : null}
          </li>)}</ul></>}
      {error && <div className="plugin-marketplace-submit-error" role="alert"><p>{runtimePending ? t("插件已卸载，运行时尚未完成刷新。重试以继续。")
        : completed < (plugins?.length || 0) ? t("无法卸载 {name}。重试以继续。", { name: plugins![completed].displayName || plugins![completed].name }) : t("无法移除插件市场。重试以继续。")}</p><code>{error}</code></div>}
      <footer><button type="button" className="settings-action-button" disabled={running} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="plugin-primary-button" disabled={running || plugins === undefined || Boolean(loadError)}>{error ? t("重试") : plugins?.length ? formatMessage({ id: "skills.appsPage.marketplace.removeDialog.uninstallAndRemove", defaultMessage: "Uninstall & remove" }) : t("移除")}</button></footer>
    </form>
  </div>, document.body);
}
