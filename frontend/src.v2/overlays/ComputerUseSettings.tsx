import { Button, IconButton } from "../components/Button";
import { BrandIcon } from "../components/BrandIcon";
import { Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { pluginAssetResourceUrlWithToken } from "../protocol/api";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import type { useComputerUseSettings } from "../hooks/useComputerUseSettings";
import type { ComputerUseApprovedApp, ComputerUsePluginControl } from "../protocol/computer-use-settings";
import "./ComputerUseSettings.css";

const normalizeComputerUseAppSlug = (value: string): string => {
  const slug = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug === "google-chrome" ? "chrome" : slug;
};

export function ComputerUseSettings({ model }: { model: ReturnType<typeof useComputerUseSettings> }) {
  const { t } = useI18n();
  const resolvedTheme = useAppStore(state => state.resolvedTheme);
  const data = model.data;
  const busy = model.loading || model.removing !== null || model.pluginPending !== null;
  const pluginIcon = (control: ComputerUsePluginControl) => {
    const workspaceRoot = data?.owner.workspace_root || undefined;
    if (resolvedTheme === "dark" && control.plugin_path && control.icon_variants.includes("logo-dark")) {
      return pluginAssetResourceUrlWithToken(control.plugin_path, "logo-dark", undefined, workspaceRoot);
    }
    return control.icon_url
      || (control.plugin_path && control.icon_variant
        ? pluginAssetResourceUrlWithToken(control.plugin_path, control.icon_variant, undefined, workspaceRoot)
        : undefined);
  };
  const remove = async (app: ComputerUseApprovedApp) => {
    const removeOriginal = model.removeWithResult;
    await showConfirm({
      title: t("要从始终允许的应用中移除“{displayName}”吗？", { displayName: app.display_name }),
      message: t("MiniCode 将在下次电脑操作会话中询问是否使用“{displayName}”。", { displayName: app.display_name }),
      confirmLabel: t("移除"), cancelLabel: t("取消"), danger: true,
      onConfirm: async () => {
        const result = await removeOriginal(app, { surfaceError: false });
        if (result.ok) {
          pushToast(t("已移除允许的应用"), "success");
          return;
        }
        if (result.retired) return;
        return result.error || t("无法移除允许的应用。");
      },
    });
  };
  if (!data) return <p className="settings-note" role={model.error ? "alert" : "status"}>
    {model.error || (model.loading ? t("正在加载允许的应用…") : t("尚未连接"))}
  </p>;
  return <div className="settings-computer-use">
    {model.error && <p className="settings-note" role="alert">{model.error}</p>}
    {!data.available && data.reason && <p className="settings-note">{data.reason}</p>}
    <section className="settings-group" aria-labelledby="computer-use-control">
      <h3 className="settings-group-title" id="computer-use-control">{t("控制")}</h3>
      <div className="settings-card" aria-busy={busy}>
        {data.controls.length === 0 ? <div className="settings-row settings-computer-use-empty"><span className="settings-note">{t("电脑操控插件不可用")}</span></div>
          : data.controls.map(control => {
          const iconUrl = pluginIcon(control);
          const controlAppSlug = normalizeComputerUseAppSlug(control.id || control.display_name);
          return <div className="settings-row settings-computer-use-control" key={control.id} data-app-id={controlAppSlug} data-settings-anchor={controlAppSlug}>
          <button type="button" className="settings-computer-use-plugin-details" data-plugin-id={control.plugin_id} disabled={busy}
            aria-label={t("查看插件详情 {pluginName}", { pluginName: control.display_name })} onClick={() => model.openPluginDetails(control)}>
            <BrandIcon className="settings-computer-use-plugin-icon" value={control.display_name} inferBrand={false} fallback="plugin" size={40} iconUrl={iconUrl} />
            <span className="settings-row-copy"><span className="settings-row-title">{control.id === "any-app" ? t("任意应用") : control.display_name}</span>
              <span className="settings-row-description">{t("让 MiniCode 控制电脑上的应用。")}</span>
              {control.load_errors.length > 0 && <span className="settings-note" role="alert">{control.load_errors.join("；")}</span>}
            </span>
          </button>
          {control.installed ? <button type="button" className="settings-toggle" role="switch" aria-checked={control.enabled}
            aria-label={t("切换 {pluginName}", { pluginName: control.display_name })} data-active={control.enabled}
            title={t(control.enabled ? "停用 {pluginName}" : "启用 {pluginName}", { pluginName: control.display_name })}
            disabled={busy || !control.can_toggle} onClick={() => void model.updatePlugin(control, { action: "set_enabled", enabled: !control.enabled })}><span /></button>
            : <Button size="sm" className="settings-action-button" disabled={busy || !control.can_install} loading={model.pluginPending === control.id}
              aria-label={t("安装 {pluginName}", { pluginName: control.display_name })}
              onClick={() => void model.updatePlugin(control, { action: "install" })}>{t("安装")}</Button>}
        </div>; })}
      </div>
    </section>
    {data.capabilities.persistent_approvals && <section className="settings-group" aria-labelledby="computer-use-allowed-apps">
      <h3 className="settings-group-title" id="computer-use-allowed-apps">{t("始终允许的应用")}</h3>
      <div className="settings-card" aria-busy={busy}>
        {data.approved_apps!.length === 0 ? <div className="settings-row settings-computer-use-empty"><span className="settings-note">{t("暂无")}</span></div>
          : data.approved_apps!.map(app => {
            const appSlug = normalizeComputerUseAppSlug(app.app_id || app.display_name);
            const displaySlug = normalizeComputerUseAppSlug(app.display_name);
            return <div className="settings-row" key={app.app_id} data-app-id={displaySlug || appSlug} data-settings-anchor={appSlug}>
            <div className="settings-computer-use-app">
              {app.icon_data_url ? <img className="settings-computer-use-app-icon" alt="" draggable={false} src={app.icon_data_url} />
                : <span className="settings-computer-use-app-icon settings-computer-use-app-initial" aria-hidden="true">{app.display_name.slice(0, 1).toUpperCase()}</span>}
              <span className="settings-row-copy"><span className="settings-row-title">{app.display_name}</span><span className="settings-row-description">{t("MiniCode 可直接使用此应用，无需询问")}</span></span>
            </div>
            {data.capabilities.revoke_app_approval && <IconButton variant="danger" label={t("移除 {displayName}", { displayName: app.display_name })}
              disabled={busy} onClick={() => void remove(app)}><Trash2 size={16} /></IconButton>}
          </div>; })}
      </div>
    </section>}
  </div>;
}
