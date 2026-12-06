import { useEffect, useState } from "react";
import { Button, IconButton } from "../components/Button";
import { BrandIcon } from "../components/BrandIcon";
import { ChevronLeft, Globe, MessageSquare, Plus, Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import {
  defaultComputerUseMessagesPolicy,
  defaultComputerUseOfficePlugins,
  type MessagesDefaultPolicy,
  type MessagesPermissionRuleValue,
  type ComputerUseOfficePlugins,
} from "../lib/workbench-preferences";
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

type SubViewTarget = null | "messages" | "chrome" | "edge" | "safari" | string;

const EXTERNAL_BROWSERS = [
  { slug: "chrome", name: "Google Chrome" },
  { slug: "edge", name: "Microsoft Edge" },
  { slug: "safari", name: "Safari" },
] as const;

export function ComputerUseSettings({
  model,
  deepLinkSubpath,
  onClearDeepLink,
}: {
  model: ReturnType<typeof useComputerUseSettings>;
  deepLinkSubpath?: string | null;
  onClearDeepLink?: () => void;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const resolvedTheme = useAppStore(state => state.resolvedTheme);
  const prefs = useAppStore(state => state.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore(state => state.setWorkbenchPreferences);
  const clickSound = prefs.computerUseClickSound ?? "foreground";
  const lockedBackground = prefs.computerUseLockedBackground ?? false;
  const officePlugins = prefs.computerUseOfficePlugins ?? defaultComputerUseOfficePlugins;
  const messagesPolicy = prefs.computerUseMessagesPolicy ?? defaultComputerUseMessagesPolicy;
  const [subView, setSubView] = useState<SubViewTarget>(() => (deepLinkSubpath ? deepLinkSubpath : null));
  const [newRuleTarget, setNewRuleTarget] = useState("");
  const [newRuleAccess, setNewRuleAccess] = useState<MessagesPermissionRuleValue>("allow");

  useEffect(() => {
    if (deepLinkSubpath) {
      setSubView(deepLinkSubpath);
    }
  }, [deepLinkSubpath]);

  const data = model.data;
  const busy = model.loading || model.removing !== null || model.pluginPending !== null;
  const closeSubView = () => {
    setSubView(null);
    onClearDeepLink?.();
  };

  if (subView) {
    const normalizedSub = subView.toLowerCase();
    const isMessagesSub = normalizedSub === "messages";
    const browserMeta = EXTERNAL_BROWSERS.find((b) => b.slug === normalizedSub);
    const channelLabel = isMessagesSub
      ? "Messages"
      : browserMeta?.name || subView;

    const addRule = () => {
      const target = newRuleTarget.trim();
      if (!target) return;
      const scopeKey = isMessagesSub ? target : `${normalizedSub}:${target}`;
      const filtered = messagesPolicy.rules.filter((r) => r.contact !== scopeKey && r.id !== scopeKey);
      setWorkbenchPreferences({
        computerUseMessagesPolicy: {
          ...messagesPolicy,
          rules: [...filtered, { id: scopeKey, contact: scopeKey, read: newRuleAccess, send: newRuleAccess }],
        },
      });
      setNewRuleTarget("");
    };

    const removeRule = (id: string) => {
      setWorkbenchPreferences({
        computerUseMessagesPolicy: {
          ...messagesPolicy,
          rules: messagesPolicy.rules.filter((r) => r.id !== id),
        },
      });
    };

    const visibleRules = messagesPolicy.rules.filter((r) =>
      isMessagesSub ? !r.contact.includes(":") : r.contact.startsWith(`${normalizedSub}:`),
    );

    return (
      <div className="settings-computer-use" data-testid={`computer-use-subpage-${normalizedSub}`}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
          <button
            type="button"
            className="settings-action-button"
            data-testid="computer-use-subpage-back"
            onClick={closeSubView}
          >
            <ChevronLeft size={14} /> {isEn ? "Back" : "返回"}
          </button>
          <h3 className="settings-group-title" style={{ margin: 0 }}>
            {isEn ? `${channelLabel} conversation permissions` : `${channelLabel} 会话授权管理`}
          </h3>
        </div>

        <section className="settings-group">
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">{isEn ? "Default read access" : "默认读取权限"}</div>
                <div className="settings-row-description">
                  {isEn ? `Control whether MiniCode can read ${channelLabel} context.` : `控制 MiniCode 是否可读取 ${channelLabel} 内容。`}
                </div>
              </div>
              <select
                aria-label={isEn ? "Default read access" : "默认读取权限"}
                data-testid="computer-use-read-default"
                className="settings-select"
                value={messagesPolicy.readDefault}
                onChange={(e) =>
                  setWorkbenchPreferences({
                    computerUseMessagesPolicy: { ...messagesPolicy, readDefault: e.target.value as MessagesDefaultPolicy },
                  })
                }
              >
                <option value="ask">{isEn ? "Ask" : "每次询问"}</option>
                <option value="allow">{isEn ? "Allow" : "允许"}</option>
                <option value="allow_all">{isEn ? "Allow all" : "始终允许"}</option>
              </select>
            </div>

            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">{isEn ? "Default send / act access" : "默认发送 / 操作权限"}</div>
                <div className="settings-row-description">
                  {isEn ? `Control whether MiniCode can send or act in ${channelLabel}.` : `控制 MiniCode 是否可在 ${channelLabel} 中发送或执行交互。`}
                </div>
              </div>
              <select
                aria-label={isEn ? "Default send / act access" : "默认发送 / 操作权限"}
                data-testid="computer-use-send-default"
                className="settings-select"
                value={messagesPolicy.sendDefault}
                onChange={(e) =>
                  setWorkbenchPreferences({
                    computerUseMessagesPolicy: { ...messagesPolicy, sendDefault: e.target.value as MessagesDefaultPolicy },
                  })
                }
              >
                <option value="ask">{isEn ? "Ask" : "每次询问"}</option>
                <option value="allow">{isEn ? "Allow" : "允许"}</option>
                <option value="allow_all">{isEn ? "Allow all" : "始终允许"}</option>
              </select>
            </div>
          </div>
        </section>

        <section className="settings-group">
          <h4 className="settings-group-title">{isEn ? "Per-conversation exceptions" : "会话 / 域名粒度例外"}</h4>
          <div className="settings-card" style={{ padding: 12, display: "grid", gap: 10 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                type="text"
                data-testid="computer-use-rule-target-input"
                aria-label={isEn ? "Target contact, thread, or site" : "输入联系人、会话或站点"}
                placeholder={isMessagesSub ? (isEn ? "Contact or group name…" : "联系人或群聊名称…") : "example.com"}
                value={newRuleTarget}
                onChange={(e) => setNewRuleTarget(e.target.value)}
                style={{ flex: 1 }}
              />
              <select
                aria-label={isEn ? "Rule decision" : "例外策略"}
                value={newRuleAccess}
                onChange={(e) => setNewRuleAccess(e.target.value as MessagesPermissionRuleValue)}
                className="settings-select"
              >
                <option value="allow">{isEn ? "Allow" : "允许"}</option>
                <option value="ask">{isEn ? "Ask" : "询问"}</option>
                <option value="never">{isEn ? "Never" : "拒绝"}</option>
              </select>
              <button type="button" className="settings-action-button" data-testid="computer-use-add-rule" onClick={addRule}>
                <Plus size={14} /> {isEn ? "Add" : "添加"}
              </button>
            </div>
            {visibleRules.length === 0 ? (
              <span className="settings-note">{isEn ? "No conversation-specific rules yet." : "暂无会话级例外规则。"}</span>
            ) : (
              visibleRules.map((rule) => (
                <div key={rule.id} className="settings-row" style={{ padding: "6px 0" }}>
                  <div className="settings-row-copy">
                    <div className="settings-row-title">{rule.contact.replace(`${normalizedSub}:`, "")}</div>
                    <div className="settings-row-description">
                      {isEn ? `Read: ${rule.read} · Send: ${rule.send}` : `读取：${rule.read} · 发送：${rule.send}`}
                    </div>
                  </div>
                  <IconButton variant="danger" label={isEn ? `Delete ${rule.contact}` : `删除规则 ${rule.contact}`} onClick={() => removeRule(rule.id)}>
                    <Trash2 size={14} />
                  </IconButton>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    );
  }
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
    {(data.navigation_visible !== false && (data.controls.some((control) => control.installed) || Boolean((data.capabilities as { sound_mode?: boolean; locked_use?: boolean }).sound_mode || (data.capabilities as { sound_mode?: boolean; locked_use?: boolean }).locked_use))) && (
      <>
        <section className="settings-group" aria-labelledby="computer-use-behavior">
          <h3 className="settings-group-title" id="computer-use-behavior">{isEn ? "Interaction & Lock Screen" : "交互提示音与锁屏运行"}</h3>
          <div className="settings-card">
            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">{isEn ? "Click feedback sound" : "点击操作提示音"}</div>
                <div className="settings-row-description">
                  {isEn ? "Choose when MiniCode plays subtle click sounds during computer control." : "控制电脑操控执行点击动作时的提示音播放时机。"}
                </div>
              </div>
              <select
                aria-label={isEn ? "Click feedback sound" : "点击操作提示音"}
                data-testid="computer-use-click-sound"
                className="settings-select"
                value={clickSound}
                onChange={(e) => setWorkbenchPreferences({ computerUseClickSound: e.target.value as "foreground" | "all" | "none" })}
              >
                <option value="all">{isEn ? "Always" : "始终播放"}</option>
                <option value="foreground">{isEn ? "When active window" : "仅前台"}</option>
                <option value="none">{isEn ? "Off" : "关闭"}</option>
              </select>
            </div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">{isEn ? "Allow background use while screen locked" : "锁屏后台运行"}</div>
                <div className="settings-row-description">
                  {isEn ? "Allow scheduled or ongoing computer-use automation to continue on lock screen." : "允许电脑操控任务在屏幕锁定期间于后台安全继续执行。"}
                </div>
              </div>
              <button
                type="button"
                className="settings-toggle"
                role="switch"
                data-testid="computer-use-locked-background"
                aria-label={isEn ? "Allow background use while screen locked" : "锁屏后台运行"}
                aria-checked={lockedBackground}
                data-active={lockedBackground}
                onClick={() => setWorkbenchPreferences({ computerUseLockedBackground: !lockedBackground })}
              >
                <span />
              </button>
            </div>
          </div>
        </section>

        <section className="settings-group" aria-labelledby="computer-use-office">
          <h3 className="settings-group-title" id="computer-use-office">{isEn ? "Office Document Controls" : "Office 文档控制插件"}</h3>
          <div className="settings-card">
            {([
              { key: "excel", title: "Microsoft Excel" },
              { key: "powerpoint", title: "Microsoft PowerPoint" },
              { key: "word", title: "Microsoft Word" },
            ] as ReadonlyArray<{ key: keyof ComputerUseOfficePlugins; title: string }>).map((officeApp) => {
              const checked = Boolean(officePlugins[officeApp.key]);
              return (
                <div className="settings-row" key={officeApp.key}>
                  <div className="settings-row-copy">
                    <div className="settings-row-title">{officeApp.title}</div>
                    <div className="settings-row-description">
                      {isEn ? `Enable structured automation for ${officeApp.title}.` : `启用对 ${officeApp.title} 文档的结构化控制插件。`}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="settings-toggle"
                    role="switch"
                    data-testid={`computer-use-office-${officeApp.key}`}
                    aria-label={officeApp.title}
                    aria-checked={checked}
                    data-active={checked}
                    onClick={() =>
                      setWorkbenchPreferences({
                        computerUseOfficePlugins: { ...officePlugins, [officeApp.key]: !checked },
                      })
                    }
                  >
                    <span />
                  </button>
                </div>
              );
            })}
          </div>
        </section>

        <section className="settings-group" aria-labelledby="computer-use-channels">
          <h3 className="settings-group-title" id="computer-use-channels">{isEn ? "Browsers & Messages Access" : "外部浏览器与消息授权"}</h3>
          <div className="settings-card">
            {EXTERNAL_BROWSERS.map((browser) => (
              <div className="settings-row" key={browser.slug}>
                <div className="settings-row-copy" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Globe size={15} />
                  <div>
                    <div className="settings-row-title">{browser.name}</div>
                    <div className="settings-row-description">
                      {isEn ? `Session & site rules for ${browser.name}.` : `配置 ${browser.name} 读写授权与站点例外。`}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid={`computer-use-open-${browser.slug}`}
                  onClick={() => setSubView(browser.slug)}
                >
                  {isEn ? "Configure" : "配置权限"}
                </button>
              </div>
            ))}
            <div className="settings-row">
              <div className="settings-row-copy" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <MessageSquare size={15} />
                <div>
                  <div className="settings-row-title">Messages</div>
                  <div className="settings-row-description">
                    {isEn ? "Control read/send access per contact or conversation." : "配置原生 Messages 的读/发授权与联系人白名单。"}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="settings-action-button"
                data-testid="computer-use-open-messages"
                onClick={() => setSubView("messages")}
              >
                {isEn ? "Configure" : "配置权限"}
              </button>
            </div>
          </div>
        </section>
      </>
    )}
  </div>;
}
