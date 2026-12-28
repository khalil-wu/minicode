import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CheckCircle2, Copy, ExternalLink, LoaderCircle, Plus, Puzzle, ShieldAlert, Wrench, X } from "../lib/icons";
import { BrandIcon } from "../components/BrandIcon";
import { useI18n } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useAppStore } from "../stores";
import {
  apiBase,
  authHeaders,
  errorMessageFromResponseText,
  fetchWithTimeout,
  pluginAssetResourceUrlWithToken,
} from "../protocol/api";
import { copyText } from "../lib/clipboard";
import { openSettings } from "../lib/settings-navigation";
import { pushToast } from "./ToastContainer";
import type { PluginEntry, PluginMarketplace } from "./PluginsTab";

export type InstallModalCatalogPlugin = {
  id: string;
  name: string;
  description?: string;
  category?: string;
  load_error?: string;
  interface?: {
    displayName?: string;
    shortDescription?: string;
    longDescription?: string;
    developerName?: string;
    category?: string;
    capabilities?: string[];
  };
  version?: string;
  longDescription?: string;
  capabilities?: string[];
  skills?: string | string[];
  mcpServers?: string | Record<string, unknown>;
  apps?: string | unknown[] | Record<string, unknown>;
  hooks?: string | unknown[] | Record<string, unknown>;
  iconUrl?: string;
  iconDarkUrl?: string;
  iconAsset?: string;
  iconDarkAsset?: string;
  iconVariant?: "composer" | "logo" | "logo-dark";
  iconVariants?: ("composer" | "logo" | "logo-dark")[];
  path?: string;
  mcp_server_names?: string[];
  skill_summaries?: { name: string; displayName?: string; description?: string }[];
  defaultPrompt?: string[];
  skill_count?: number;
  mcp_server_count?: number;
  app_count?: number;
  hook_count?: number;
};

type AppsRuntimeEntry = {
  id: string;
  name: string;
  runtime_name?: string;
  category?: string | null;
  enabled: boolean;
  callable: boolean;
  plugin_ids?: string[];
  plugin_names?: string[];
};

type AppsRuntimeSnapshot = {
  apps: AppsRuntimeEntry[];
  installed_ids: string[];
  disabled_ids: string[];
  route_available: boolean;
};

type PluginInstallModalProps =
  | {
      mode: "install";
      plugin: InstallModalCatalogPlugin;
      source: PluginMarketplace;
      workspaceRoot: string;
      installing: boolean;
      onConfirmInstall: (options: { computerUseEnabled: boolean }) => Promise<PluginEntry | null>;
      onOpenConnectors: () => void;
      onClose: () => void;
    }
  | {
      mode: "tools";
      plugin: PluginEntry;
      workspaceRoot: string;
      onOpenConnectors: () => void;
      onClose: () => void;
    };

const hasComputerUseCapability = (plugin: InstallModalCatalogPlugin): boolean => {
  const id = `${plugin.id} ${plugin.name}`.toLocaleLowerCase();
  if (id.includes("computer-use") || id.includes("computer_use")) return true;
  const caps = [...(plugin.capabilities ?? []), ...(plugin.interface?.capabilities ?? [])];
  return caps.some((cap) => /computer[-_\s]?use/i.test(cap));
};

const countDeclared = (value: unknown, explicitCount?: number): number => {
  if (typeof explicitCount === "number" && explicitCount > 0) return explicitCount;
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === "object") return Object.keys(value).length;
  if (typeof value === "string" && value.trim()) return 1;
  return 0;
};

export default function PluginInstallModal(props: PluginInstallModalProps) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const titleId = useId();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);

  const [step, setStep] = useState<"preview" | "connect">("preview");
  const [computerUseAccepted, setComputerUseAccepted] = useState(false);
  const [installedResult, setInstalledResult] = useState<PluginEntry | null>(null);
  const [appsSnapshot, setAppsSnapshot] = useState<AppsRuntimeSnapshot | null>(null);
  const [appsLoading, setAppsLoading] = useState(false);
  const [appsError, setAppsError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const appsAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      appsAbortRef.current?.abort();
      appsAbortRef.current = null;
    };
  }, []);

  const loadAppsSnapshot = async (workspaceRoot: string, signal?: AbortSignal) => {
    appsAbortRef.current?.abort();
    const controller = new AbortController();
    appsAbortRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const activeSignal = controller.signal;
    if (activeSignal.aborted || !mountedRef.current) {
      signal?.removeEventListener("abort", onExternalAbort);
      if (appsAbortRef.current === controller) appsAbortRef.current = null;
      return;
    }
    setAppsLoading(true);
    setAppsError("");
    try {
      const qs = new URLSearchParams({ workspace_root: workspaceRoot });
      const response = await fetchWithTimeout(`${apiBase()}/api/apps?${qs}`, {
        cache: "no-store",
        headers: authHeaders(),
        signal: activeSignal,
      });
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), isEn ? "Failed to load app connector status" : "无法读取应用连接状态"));
      }
      const payload = (await response.json()) as AppsRuntimeSnapshot;
      if (!activeSignal.aborted && appsAbortRef.current === controller && mountedRef.current) {
        setAppsSnapshot(payload);
      }
    } catch (error) {
      if (!activeSignal.aborted && appsAbortRef.current === controller && mountedRef.current) {
        setAppsError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (appsAbortRef.current === controller) {
        appsAbortRef.current = null;
        if (!activeSignal.aborted && mountedRef.current) {
          setAppsLoading(false);
        }
      }
    }
  };

  useEffect(() => {
    if (props.mode !== "tools") return;
    const controller = new AbortController();
    void loadAppsSnapshot(props.workspaceRoot, controller.signal);
    return () => controller.abort();
  }, [props.mode, props.workspaceRoot]);

  if (props.mode === "tools") {
    const { plugin, onOpenConnectors, onClose } = props;
    const pluginKey = plugin.id || plugin.name;
    const pluginDisplay = plugin.displayName || plugin.name;
    const declaredMcp = plugin.mcp_server_names ?? [];
    const pluginMcpPrefix = `plugin:${pluginKey}:`;
    const matchedMcp = mcpServers.filter(
      (server) =>
        (server.pluginId === pluginKey && declaredMcp.includes(server.pluginServerName || ""))
        || declaredMcp.some((name) => server.name === `${pluginMcpPrefix}${name}`),
    );
    const matchedApps = (appsSnapshot?.apps ?? []).filter(
      (app) => !app.plugin_ids?.length || app.plugin_ids.includes(pluginKey) || app.plugin_ids.includes(plugin.name),
    );
    const disabledAppIds = new Set(appsSnapshot?.disabled_ids ?? []);

    return createPortal(
      <div className="plugin-marketplace-backdrop" onClick={onClose}>
        <div
          ref={dialogRef}
          className="plugin-marketplace-dialog plugin-install-dialog plugin-install-dialog-tools"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-testid="plugin-app-tools-dialog"
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
        >
          <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Wrench size={18} aria-hidden="true" />
              <h2 id={titleId} style={{ margin: 0, fontSize: 16 }}>
                {isEn ? `Tools & events · ${pluginDisplay}` : `应用工具与权限诊断 · ${pluginDisplay}`}
              </h2>
            </div>
            <button type="button" className="plugin-marketplace-close" aria-label={t("关闭")} onClick={onClose}>
              <X size={16} />
            </button>
          </header>

          <div style={{ display: "grid", gap: 12, marginTop: 12, maxHeight: "60vh", overflowY: "auto" }}>
            {!plugin.enabled && (
              <div className="plugin-detail-issues" role="status" data-testid="plugin-tools-disabled-config-hint">
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <AlertTriangle size={14} aria-hidden="true" />
                  <strong>{isEn ? "Plugin is currently disabled in config.toml" : "此插件当前在 config.toml 中被停用"}</strong>
                </div>
                <code>{`[plugins."${pluginKey}"]\nenabled = true`}</code>
                <button
                  type="button"
                  className="skills-text-button"
                  onClick={() => {
                    void copyText(`plugins."${pluginKey}".enabled = true`, "config.toml");
                    pushToast(isEn ? "Copied config.toml key path" : "已复制 config.toml 配置键路径", "success");
                  }}
                >
                  <Copy size={13} aria-hidden="true" /> {isEn ? "Copy key path" : "复制配置键路径"}
                </button>
              </div>
            )}

            {appsLoading && <p aria-live="polite">{isEn ? "Checking app connectors and tools…" : "正在检测应用连接器与工具状态…"}</p>}
            {appsError && (
              <div className="plugin-marketplace-submit-error" role="alert">
                <code>{appsError}</code>
                <button type="button" className="settings-action-button" onClick={() => void loadAppsSnapshot(props.workspaceRoot)}>
                  {t("重试")}
                </button>
              </div>
            )}

            {matchedApps.length > 0 && (
              <section aria-label={isEn ? "App connectors" : "应用连接器"}>
                <h3 style={{ margin: "0 0 8px", fontSize: 13 }}>{isEn ? "App Connectors" : "应用连接器"}</h3>
                <div style={{ display: "grid", gap: 8 }}>
                  {matchedApps.map((app) => {
                    const isDisabled = !app.enabled || disabledAppIds.has(app.id);
                    const recoveryKey = `apps.${app.id}.enabled = true`;
                    return (
                      <div
                        key={app.id}
                        data-testid={`plugin-app-tool-row-${app.id}`}
                        style={{
                          border: "1px solid var(--border-subtle)",
                          borderRadius: 8,
                          padding: 10,
                          display: "grid",
                          gap: 6,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <strong>{app.runtime_name || app.name}</strong>
                          <span style={{ fontSize: 12, color: isDisabled ? "var(--status-warn)" : app.callable ? "var(--status-ok)" : "var(--text-muted)" }}>
                            {isDisabled
                              ? (isEn ? "Disabled by config" : "已由配置禁用")
                              : app.callable
                                ? (isEn ? "Ready & callable" : "已就绪可调用")
                                : (isEn ? "Not connected" : "尚未连接")}
                          </span>
                        </div>
                        {isDisabled && (
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                            <code data-testid={`plugin-app-recovery-key-${app.id}`} style={{ fontSize: 12 }}>
                              {recoveryKey}
                            </code>
                            <button
                              type="button"
                              className="skills-text-button"
                              onClick={() => {
                                void copyText(recoveryKey, "config.toml");
                                pushToast(isEn ? "Copied config.toml key path" : "已复制 config.toml 恢复键路径", "success");
                              }}
                            >
                              <Copy size={12} aria-hidden="true" /> {isEn ? "Copy config.toml path" : "复制恢复键路径"}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {declaredMcp.length > 0 && (
              <section aria-label={isEn ? "MCP Servers" : "MCP 服务器"}>
                <h3 style={{ margin: "0 0 8px", fontSize: 13 }}>{isEn ? "MCP Servers & Tools" : "MCP 服务器与工具"}</h3>
                <div style={{ display: "grid", gap: 6 }}>
                  {declaredMcp.map((serverName) => {
                    const live = matchedMcp.find(
                      (item) => item.pluginServerName === serverName || item.name === `${pluginMcpPrefix}${serverName}`,
                    );
                    const disabledByConfig = live?.enabled === false;
                    const mcpKey = `mcp_servers."${live?.name || `${pluginMcpPrefix}${serverName}`}".enabled = true`;
                    return (
                      <div
                        key={serverName}
                        style={{
                          border: "1px solid var(--border-subtle)",
                          borderRadius: 8,
                          padding: 10,
                          display: "grid",
                          gap: 4,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <strong>{serverName}</strong>
                          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                            {disabledByConfig
                              ? (isEn ? "Disabled" : "已停用")
                              : live?.phase === "auth_required" || live?.phase === "expired"
                                ? (isEn ? "Authentication required" : "需要登录授权")
                                : (live?.phase || live?.status) === "connected"
                                  ? (isEn ? "Connected" : "已连接")
                                  : (isEn ? "Not connected" : "尚未连接")}
                          </span>
                        </div>
                        {disabledByConfig && <code style={{ fontSize: 12 }}>{mcpKey}</code>}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {!appsLoading && matchedApps.length === 0 && declaredMcp.length === 0 && (
              <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>
                {isEn
                  ? "This plugin does not declare any external App Connectors or MCP servers."
                  : "此插件未声明外部应用连接器或 MCP 服务器。"}
              </p>
            )}
          </div>

          <footer style={{ justifyContent: "space-between", marginTop: 8 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
              <button
                type="button"
                className="settings-action-button"
                onClick={() => {
                  onClose();
                  openSettings("config");
                }}
              >
                {isEn ? "Open config.toml" : "打开 Agent 配置"}
              </button>
              <button
                type="button"
                className="settings-action-button"
                onClick={() => {
                  onClose();
                  onOpenConnectors();
                }}
              >
                <ExternalLink size={13} aria-hidden="true" /> {isEn ? "MCP & Connectors" : "MCP 与连接器设置"}
              </button>
            </div>
            <button type="button" className="plugin-primary-button" onClick={onClose}>
              {t("关闭")}
            </button>
          </footer>
        </div>
      </div>,
      document.body,
    );
  }

  // mode === "install"
  const { plugin, source, workspaceRoot, installing, onConfirmInstall, onOpenConnectors, onClose } = props;
  const displayName = plugin.interface?.displayName || plugin.name;
  const developer = plugin.interface?.developerName;
  const description = plugin.interface?.longDescription || plugin.longDescription || plugin.interface?.shortDescription || plugin.description || "";
  const capabilities = plugin.interface?.capabilities ?? plugin.capabilities ?? [];
  const needsComputerUseOptIn = hasComputerUseCapability(plugin);
  const skillCount = countDeclared(plugin.skill_summaries?.length ? plugin.skill_summaries : plugin.skills, plugin.skill_count);
  const mcpNames = plugin.mcp_server_names ?? (plugin.mcpServers && typeof plugin.mcpServers === "object" ? Object.keys(plugin.mcpServers) : []);
  const mcpCount = countDeclared(mcpNames.length ? mcpNames : plugin.mcpServers, plugin.mcp_server_count);
  const appCount = countDeclared(plugin.apps, plugin.app_count);
  const hookCount = countDeclared(plugin.hooks, plugin.hook_count);
  const busy = installing || submitting;

  const handleConfirm = async () => {
    if (busy || (needsComputerUseOptIn && !computerUseAccepted)) return;
    setSubmitting(true);
    try {
      const installed = await onConfirmInstall({ computerUseEnabled: computerUseAccepted });
      if (!mountedRef.current) return;
      if (!installed) {
        onClose();
        return;
      }
      const needsAppConnections = Boolean(
        installed.mcp_server_count
        || installed.mcp_server_names?.length
        || installed.app_count
        || mcpCount > 0
        || appCount > 0,
      );
      if (needsAppConnections) {
        setInstalledResult(installed);
        setStep("connect");
        void loadAppsSnapshot(workspaceRoot);
      } else {
        onClose();
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const requiredMcpNames = installedResult?.mcp_server_names?.length ? installedResult.mcp_server_names : mcpNames;
  const requiredApps = (appsSnapshot?.apps ?? []).filter(
    (app) => !installedResult || !app.plugin_ids?.length || app.plugin_ids.includes(installedResult.id || installedResult.name),
  );

  const subtitleText = [developer, plugin.version ? `v${plugin.version}` : "", source.interface?.displayName || source.name].filter(Boolean).join(" · ");
  const previewAsset = resolvedTheme === "dark" ? plugin.iconDarkAsset || plugin.iconAsset : plugin.iconAsset;
  const previewVariant = resolvedTheme === "dark" && plugin.iconVariants?.includes("logo-dark") ? "logo-dark" : plugin.iconVariant;
  const previewLocalIcon = plugin.path && previewVariant
    ? pluginAssetResourceUrlWithToken(plugin.path, previewVariant, undefined, workspaceRoot)
    : undefined;
  const previewIconUrl = resolvedTheme === "dark"
    ? plugin.iconDarkUrl || plugin.iconUrl || previewLocalIcon
    : plugin.iconUrl || previewLocalIcon;
  const hasPreviewIcon = Boolean(previewAsset || previewIconUrl);

  return createPortal(
    <div className="plugin-marketplace-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div
        ref={dialogRef}
        className={`plugin-marketplace-dialog plugin-install-dialog ${step === "connect" ? "plugin-install-dialog-connect" : "plugin-install-dialog-preview"}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={step === "connect" ? "plugin-install-connect-apps" : "plugin-install-modal"}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (!busy) onClose();
          }
        }}
      >
        {step === "preview" ? (
          <>
            {!busy && (
              <button type="button" className="plugin-marketplace-close" aria-label={t("关闭")} onClick={onClose}>
                <X size={16} />
              </button>
            )}
            <div className="plugin-install-preview-scroll">
              <header className="plugin-install-preview-header">
                <span className="plugin-install-preview-icon" aria-hidden="true">
                  {previewAsset ? (
                    <img
                      className="plugin-catalog-asset"
                      src={new URL(previewAsset, document.baseURI).href}
                      width={48}
                      height={48}
                      alt=""
                    />
                  ) : hasPreviewIcon ? (
                    <BrandIcon
                      value={displayName}
                      inferBrand={false}
                      fallback="plugin"
                      size={48}
                      fallbackIcon={<Puzzle size={32} />}
                      iconUrl={previewIconUrl}
                    />
                  ) : (
                    <Puzzle size={32} />
                  )}
                </span>
                <div className="plugin-install-preview-heading">
                  <h2 id={titleId}>{isEn ? `Install ${displayName}` : `安装插件 · ${displayName}`}</h2>
                  {subtitleText && <p>{subtitleText}</p>}
                </div>
              </header>

              {description && <p className="plugin-install-preview-description">{description}</p>}

              {capabilities.length > 0 && (
                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{isEn ? "Capabilities" : "声明能力"}</div>
                  <div className="plugin-install-preview-capabilities">
                    {capabilities.map((cap) => (
                      <span key={cap} className="plugin-install-preview-capability-chip">
                        {cap}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <details open className="plugin-install-includes" data-testid="plugin-install-included-items">
                <summary>{isEn ? "Includes" : "包含的组件"}</summary>
                <ul className="plugin-install-includes-list">
                  {skillCount > 0 && (
                    <li>
                      {isEn ? `Skills (${skillCount})` : `技能（${skillCount} 项）`}
                      {plugin.skill_summaries?.length ? `：${plugin.skill_summaries.slice(0, 3).map((s) => s.displayName || s.name).join("、")}` : ""}
                    </li>
                  )}
                  {mcpCount > 0 && (
                    <li>
                      {isEn ? `MCP Servers (${mcpCount})` : `MCP 服务器（${mcpCount} 项）`}
                      {mcpNames.length ? `：${mcpNames.join("、")}` : ""}
                    </li>
                  )}
                  {appCount > 0 && <li>{isEn ? `App Connectors (${appCount})` : `应用连接器（${appCount} 项）`}</li>}
                  {hookCount > 0 && <li>{isEn ? `Hooks (${hookCount})` : `自动化钩子（${hookCount} 项）`}</li>}
                  {skillCount === 0 && mcpCount === 0 && appCount === 0 && hookCount === 0 && (
                    <li>{isEn ? "Plugin manifest & runtime configuration" : "插件清单与运行时配置"}</li>
                  )}
                </ul>
              </details>

              {needsComputerUseOptIn && (
                <label className="plugin-install-computer-use-optin" data-testid="plugin-install-computer-use-optin">
                  <input
                    type="checkbox"
                    checked={computerUseAccepted}
                    onChange={(e) => setComputerUseAccepted(e.currentTarget.checked)}
                  />
                  <span>
                    <strong style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <ShieldAlert size={14} aria-hidden="true" />
                      {isEn ? "Allow Computer Use permissions" : "允许启用电脑操控（Computer Use）能力"}
                    </strong>
                    <br />
                    {isEn
                      ? "This plugin can capture your screen and control mouse/keyboard inputs when approved."
                      : "此插件具备屏幕捕获与键鼠自动化能力，仅在您明确允许并授权后生效。"}
                  </span>
                </label>
              )}
            </div>

            <footer className="plugin-install-preview-actions">
              <button
                type="button"
                className="plugin-primary-button"
                data-testid="plugin-install-confirm"
                disabled={busy || (needsComputerUseOptIn && !computerUseAccepted)}
                onClick={() => void handleConfirm()}
              >
                {busy ? <LoaderCircle size={15} className="settings-spin" /> : <Plus size={15} />}
                {busy ? t("安装中…") : (isEn ? "Confirm install" : "确认安装")}
              </button>
              {needsComputerUseOptIn && (
                <button
                  type="button"
                  className="plugin-primary-button"
                  data-testid="plugin-install-cancel"
                  disabled={busy}
                  onClick={onClose}
                >
                  {t("取消")}
                </button>
              )}
            </footer>
          </>
        ) : (
          <>
            {!busy && (
              <button type="button" className="plugin-marketplace-close" aria-label={t("关闭")} onClick={onClose}>
                <X size={16} />
              </button>
            )}
            <header className="plugin-install-connect-header">
              <CheckCircle2 size={28} aria-hidden="true" />
              <div className="plugin-install-connect-header-copy">
                <h2 id={titleId}>{isEn ? `Connect your apps to ${displayName}` : `连接你的应用到 ${displayName}`}</h2>
                <p>
                  {isEn
                    ? `${displayName} is installed. Connect the required apps or MCP servers below to finish setup.`
                    : `${displayName} 已安装完成。请连接以下必需的应用或 MCP 服务器以启用全部能力。`}
                </p>
              </div>
            </header>

            <div className="plugin-install-connect-body">
              {appsLoading && <p aria-live="polite" style={{ margin: 0 }}>{isEn ? "Checking connection status…" : "正在检测连接状态…"}</p>}
              {appsError && <div className="plugin-marketplace-submit-error" role="alert"><code>{appsError}</code></div>}

              <div style={{ display: "grid", gap: 8 }}>
                {requiredMcpNames.map((name) => {
                  const live = mcpServers.find(
                    (server) => server.pluginServerName === name || server.name === `plugin:${plugin.id}:${name}`,
                  );
                  const connected = (live?.phase || live?.status) === "connected";
                  return (
                    <div key={`mcp:${name}`} className="plugin-install-connect-row">
                      <div>
                        <strong style={{ fontSize: 13 }}>{name}</strong>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          {connected ? (isEn ? "Connected" : "已连接") : (isEn ? "Connection or login required" : "需要连接或登录")}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="settings-action-button"
                        onClick={() => {
                          onClose();
                          onOpenConnectors();
                        }}
                      >
                        {connected ? (isEn ? "Manage" : "管理") : (isEn ? "Connect" : "前往连接")}
                      </button>
                    </div>
                  );
                })}

                {requiredApps.map((app) => (
                  <div key={`app:${app.id}`} className="plugin-install-connect-row">
                    <div>
                      <strong style={{ fontSize: 13 }}>{app.runtime_name || app.name}</strong>
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        {app.callable ? (isEn ? "Connected" : "已连接") : (isEn ? "Setup required" : "待连接授权")}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="settings-action-button"
                      onClick={() => {
                        onClose();
                        onOpenConnectors();
                      }}
                    >
                      {isEn ? "Connect" : "前往连接"}
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <footer className="plugin-install-connect-footer">
              <button
                type="button"
                className="settings-action-button"
                onClick={() => {
                  onClose();
                  onOpenConnectors();
                }}
              >
                {isEn ? "Open Connectors" : "前往连接器设置"}
              </button>
              <button type="button" className="plugin-primary-button" onClick={onClose}>
                {isEn ? "Done" : "完成"}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
